/**
 * Rewrite an existing model-call log into the store-once format ({@link encodeModelCallRow}):
 * rows that repeat large pieces are stored with references and the pieces go to
 * `model-calls.pieces` once. The rewrite streams into a scratch directory beside the log,
 * is verified to rebuild byte-identical lines, and replaces the originals only when neither
 * changed during the run.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, readLines } from "@oh-my-pi/pi-utils";
import { MODEL_CALL_RECORDS_FILE } from "./model-call-journal";
import {
	ENCODED_ROW_MARKER,
	encodeModelCallRow,
	MODEL_CALL_PIECES_FILE,
	modelCallPiecesPath,
	readModelCallLog,
} from "./model-call-pieces";

const SCRATCH_PREFIX = ".model-calls-backfill-";
const SCRATCH_GLOB = new Bun.Glob(`**/${SCRATCH_PREFIX}*`);
const HASH_CHARS = 32;
const HASH_LINE_RE = /^[0-9a-f]{32} /;
const LF = 0x0a;
const WRITER_BUFFER_BYTES = 1 << 20;

export type ModelCallBackfillStatus = "converted" | "would-convert" | "unchanged" | "changed-during-run" | "mismatch";

export interface ModelCallBackfillResult {
	status: ModelCallBackfillStatus;
	/** Logical sizes; the pieces file counts 0 when absent. */
	logBytesBefore: number;
	piecesBytesBefore: number;
	/** Sizes of the rewritten files; equal to the before sizes when nothing was rewritten. */
	logBytesAfter: number;
	piecesBytesAfter: number;
	/** Bytes the log and pieces file allocate on disk (`blocks * 512`), before and after. */
	allocatedBefore: number;
	allocatedAfter: number;
	rows: number;
	/** Rows stored with piece references after the rewrite (already marked ones included). */
	encodedRows: number;
	/** First row (0-based) whose rebuilt text differs, or that could not be rebuilt; set with "mismatch". */
	mismatchRow?: number;
}

export interface ModelCallBackfillOptions {
	apply: boolean;
	/** Test seam: runs after verification, right before the originals are re-checked and replaced. */
	beforeSwap?: () => Promise<void>;
}

/** True for a path segment (or relative path) inside a backfill scratch directory. */
export function isModelCallBackfillScratchPath(name: string): boolean {
	return name.split(/[\\/]/).some(part => part.startsWith(SCRATCH_PREFIX));
}

/**
 * Count, and with `apply` remove, backfill scratch directories under `roots` last modified
 * before `olderThanMs`: a killed run left them behind. Newer ones may belong to a running backfill.
 */
export async function sweepModelCallBackfillScratch(
	roots: string[],
	apply: boolean,
	olderThanMs: number,
	errors: string[],
): Promise<number> {
	let found = 0;
	for (const root of roots) {
		const dirs: string[] = [];
		try {
			for await (const name of SCRATCH_GLOB.scan({ cwd: root, dot: true, onlyFiles: false })) {
				dirs.push(path.join(root, name));
			}
		} catch (error) {
			if (!isEnoent(error)) errors.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		for (const dir of dirs) {
			try {
				const stat = await fs.promises.lstat(dir);
				if (!stat.isDirectory() || stat.mtimeMs > olderThanMs) continue;
				found += 1;
				if (apply) await fs.promises.rm(dir, { recursive: true, force: true });
			} catch (error) {
				if (!isEnoent(error)) errors.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	return found;
}

async function statOrNull(file: string): Promise<fs.Stats | null> {
	try {
		return await fs.promises.stat(file);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

function allocated(stat: fs.Stats | null): number {
	return stat ? stat.blocks * 512 : 0;
}

function sameFile(before: fs.Stats | null, after: fs.Stats | null): boolean {
	if (!before || !after) return before === after;
	return before.size === after.size && before.mtimeMs === after.mtimeMs;
}

async function endsWithNewline(file: string, size: number): Promise<boolean> {
	if (size === 0) return false;
	const last = new Uint8Array(
		await Bun.file(file)
			.slice(size - 1, size)
			.arrayBuffer(),
	);
	return last[0] === LF;
}

/** Same address as the pieces writer: first 128 bits of SHA-256, hex. */
function pieceHash(bytes: Uint8Array): string {
	return Bun.CryptoHasher.hash("sha256", bytes, "hex").slice(0, HASH_CHARS);
}

/**
 * Compare the rebuilt lines of both logs. Returns the first differing row index, or
 * undefined when every line matches and both end together.
 */
async function firstMismatch(original: string, rewritten: string): Promise<number | undefined> {
	const left = readModelCallLog(original);
	const right = readModelCallLog(rewritten);
	let index = 0;
	try {
		while (true) {
			const [a, b] = await Promise.all([left.next(), right.next()]);
			if (a.done || b.done) return a.done && b.done ? undefined : index;
			if (a.value !== b.value) return index;
			index += 1;
		}
	} catch {
		return index;
	} finally {
		await Promise.allSettled([left.return(undefined), right.return(undefined)]);
	}
}

/**
 * Rewrite `logFile` and its pieces file into the store-once format. With `apply` false the
 * rewrite is built and verified in scratch, then discarded; the result reports its sizes.
 */
export async function backfillModelCallLog(
	logFile: string,
	options: ModelCallBackfillOptions,
): Promise<ModelCallBackfillResult> {
	const piecesFile = modelCallPiecesPath(logFile);
	const logStat = await fs.promises.stat(logFile);
	const logEndsWithNewline = await endsWithNewline(logFile, logStat.size);
	const piecesStat = await statOrNull(piecesFile);
	const result: ModelCallBackfillResult = {
		status: "unchanged",
		logBytesBefore: logStat.size,
		piecesBytesBefore: piecesStat?.size ?? 0,
		logBytesAfter: logStat.size,
		piecesBytesAfter: piecesStat?.size ?? 0,
		allocatedBefore: allocated(logStat) + allocated(piecesStat),
		allocatedAfter: allocated(logStat) + allocated(piecesStat),
		rows: 0,
		encodedRows: 0,
	};

	const scratchDir = await fs.promises.mkdtemp(path.join(path.dirname(logFile), SCRATCH_PREFIX));
	try {
		const scratchLog = path.join(scratchDir, MODEL_CALL_RECORDS_FILE);
		const scratchPieces = path.join(scratchDir, MODEL_CALL_PIECES_FILE);
		const written = new Set<string>();
		const piecesOut = Bun.file(scratchPieces).writer({ highWaterMark: WRITER_BUFFER_BYTES });
		const logOut = Bun.file(scratchLog).writer({ highWaterMark: WRITER_BUFFER_BYTES });
		let newlyEncoded = 0;
		try {
			// Existing pieces stay valid; copy them line by line (repairing a torn tail) and note their hashes.
			if (piecesStat) {
				const decoder = new TextDecoder();
				for await (const line of readLines(Bun.file(piecesFile).slice(0, piecesStat.size).stream())) {
					piecesOut.write(line);
					piecesOut.write("\n");
					if (line.byteLength <= HASH_CHARS + 1) continue;
					const head = decoder.decode(line.subarray(0, HASH_CHARS + 1));
					if (!HASH_LINE_RE.test(head)) continue;
					const hash = head.slice(0, HASH_CHARS);
					if (pieceHash(line.subarray(HASH_CHARS + 1)) === hash) written.add(hash);
				}
			}

			// Strict decoding: a row with invalid UTF-8 is copied as raw bytes, never re-encoded.
			const decoder = new TextDecoder("utf-8", { fatal: true });
			for await (const line of readLines(Bun.file(logFile).slice(0, logStat.size).stream())) {
				if (result.rows > 0) logOut.write("\n");
				result.rows += 1;
				let text: string;
				try {
					text = decoder.decode(line);
				} catch {
					logOut.write(line);
					continue;
				}
				if (text.startsWith(ENCODED_ROW_MARKER)) {
					result.encodedRows += 1;
					logOut.write(line);
					continue;
				}
				const { row, pieces } = encodeModelCallRow(text);
				if (pieces.size === 0) {
					logOut.write(line);
					continue;
				}
				for (const [hash, piece] of pieces) {
					if (written.has(hash)) continue;
					written.add(hash);
					piecesOut.write(`${hash} ${piece}\n`);
				}
				logOut.write(row);
				result.encodedRows += 1;
				newlyEncoded += 1;
			}
			if (logEndsWithNewline) logOut.write("\n");
		} finally {
			await Promise.all([piecesOut.end(), logOut.end()]);
		}

		if (newlyEncoded === 0) return result;

		const mismatchRow = await firstMismatch(logFile, scratchLog);
		const [scratchLogStat, scratchPiecesStat] = await Promise.all([
			fs.promises.stat(scratchLog),
			fs.promises.stat(scratchPieces),
		]);
		const sameTail = logEndsWithNewline === (await endsWithNewline(scratchLog, scratchLogStat.size));
		if (mismatchRow !== undefined || !sameTail) {
			// Rows appended mid-run also break the lockstep comparison; report those as a change, not a mismatch.
			const changed =
				!sameFile(logStat, await statOrNull(logFile)) || !sameFile(piecesStat, await statOrNull(piecesFile));
			result.status = changed ? "changed-during-run" : "mismatch";
			if (!changed) result.mismatchRow = mismatchRow ?? Math.max(0, result.rows - 1);
			return result;
		}

		result.logBytesAfter = scratchLogStat.size;
		result.piecesBytesAfter = scratchPiecesStat.size;
		result.allocatedAfter = allocated(scratchLogStat) + allocated(scratchPiecesStat);
		if (!options.apply) {
			result.status = "would-convert";
			return result;
		}

		await options.beforeSwap?.();
		if (!sameFile(logStat, await statOrNull(logFile)) || !sameFile(piecesStat, await statOrNull(piecesFile))) {
			result.logBytesAfter = result.logBytesBefore;
			result.piecesBytesAfter = result.piecesBytesBefore;
			result.allocatedAfter = result.allocatedBefore;
			result.status = "changed-during-run";
			return result;
		}
		// Pieces first: the new pieces file holds every old piece, so old rows stay readable in between.
		await fs.promises.rename(scratchPieces, piecesFile);
		await fs.promises.rename(scratchLog, logFile);
		const [finalLog, finalPieces] = await Promise.all([fs.promises.stat(logFile), fs.promises.stat(piecesFile)]);
		result.allocatedAfter = allocated(finalLog) + allocated(finalPieces);
		result.status = "converted";
		return result;
	} finally {
		await fs.promises.rm(scratchDir, { recursive: true, force: true });
	}
}
