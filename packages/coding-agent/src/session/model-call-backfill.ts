/**
 * Rewrite an existing model-call log into the store-once format ({@link encodeModelCallRow}):
 * rows that repeat large pieces are stored with references and the pieces go to
 * `model-calls.pieces` once. The rewrite streams into a scratch directory beside the log,
 * is verified to rebuild byte-identical lines, and replaces the originals only when neither
 * changed during the run. The final check and both renames run under the log's write lock
 * ({@link tryLockModelCallLog}), which every journal append holds too.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, readLines } from "@oh-my-pi/pi-utils";
import type { FileSink } from "bun";
import { MODEL_CALL_RECORDS_FILE } from "./model-call-journal";
import {
	ENCODED_ROW_MARKER,
	encodeModelCallRow,
	MODEL_CALL_PIECES_FILE,
	modelCallPiecesPath,
	readModelCallLog,
	tryLockModelCallLog,
} from "./model-call-pieces";

const SCRATCH_PREFIX = ".model-calls-backfill-";
const SCRATCH_GLOB = new Bun.Glob(`**/${SCRATCH_PREFIX}*`);
/** Written into every scratch directory on creation; the sweep removes only directories holding it. */
const SCRATCH_OWNER_MARKER = ".omp-backfill-owner";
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
	/** Test seam: runs after verification, right before the write lock is taken for the final check and swap. */
	beforeSwap?: () => Promise<void>;
	/**
	 * Keeps the exact original bytes before they are replaced: called under the write lock after
	 * the final unchanged check, right before the renames, with `piecesFile` null when the log has
	 * none. If it throws, nothing is replaced and the error propagates.
	 */
	keepOriginal?: (logFile: string, piecesFile: string | null) => Promise<void>;
}

/** True for a file `name` (relative to `root`) inside a backfill scratch directory: one holding the owner marker. */
export async function isModelCallBackfillScratchPath(root: string, name: string): Promise<boolean> {
	const parts = name.split(/[\\/]/);
	for (let i = 0; i < parts.length - 1; i++) {
		if (!parts[i]!.startsWith(SCRATCH_PREFIX)) continue;
		if (await Bun.file(path.join(root, ...parts.slice(0, i + 1), SCRATCH_OWNER_MARKER)).exists()) return true;
	}
	return false;
}

/**
 * Count, and with `apply` remove, backfill scratch directories under `roots` that a killed
 * run left behind: only directories holding the owner marker and last modified before
 * `olderThanMs` (newer ones may belong to a running backfill).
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
				if (!(await Bun.file(path.join(dir, SCRATCH_OWNER_MARKER)).exists())) continue;
				found += 1;
				if (apply) await fs.promises.rm(dir, { recursive: true, force: true });
			} catch (error) {
				if (!isEnoent(error)) errors.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	return found;
}

async function statOrNull(file: string): Promise<fs.BigIntStats | null> {
	try {
		return await fs.promises.stat(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

function allocated(stat: fs.BigIntStats | null): number {
	return stat ? Number(stat.blocks) * 512 : 0;
}

/** Same file with the same bytes: same inode, size and nanosecond mtime (both absent counts as same). */
function sameFile(before: fs.BigIntStats | null, after: fs.BigIntStats | null): boolean {
	if (!before || !after) return before === after;
	return before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs;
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

/** Write to a buffered sink, waiting out backpressure so a failed flush surfaces here. */
async function write(sink: FileSink, chunk: string | Uint8Array): Promise<void> {
	const written = sink.write(chunk) as number | Promise<number>;
	if (typeof written !== "number") await written;
}

/** Same address as the pieces writer: first 128 bits of SHA-256, hex. */
function pieceHash(bytes: Uint8Array): string {
	return Bun.CryptoHasher.hash("sha256", bytes, "hex").slice(0, HASH_CHARS);
}

/** `source` passed through unchanged, feeding every chunk to `hasher` on the way. */
function hashing(source: ReadableStream<Uint8Array>, hasher: Bun.CryptoHasher): ReadableStream<Uint8Array> {
	return source.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				hasher.update(chunk);
				controller.enqueue(chunk);
			},
		}),
	);
}

/** SHA-256 of `file`'s bytes [0, size), streamed. */
async function hashPrefix(file: string, size: number): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(file).slice(0, size).stream()) hasher.update(chunk);
	return hasher.digest("hex");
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
	const logStat = await fs.promises.stat(logFile, { bigint: true });
	const logSize = Number(logStat.size);
	const logEndsWithNewline = await endsWithNewline(logFile, logSize);
	const piecesStat = await statOrNull(piecesFile);
	const result: ModelCallBackfillResult = {
		status: "unchanged",
		logBytesBefore: logSize,
		piecesBytesBefore: Number(piecesStat?.size ?? 0n),
		logBytesAfter: logSize,
		piecesBytesAfter: Number(piecesStat?.size ?? 0n),
		allocatedBefore: allocated(logStat) + allocated(piecesStat),
		allocatedAfter: allocated(logStat) + allocated(piecesStat),
		rows: 0,
		encodedRows: 0,
	};
	const keepOriginals = (status: ModelCallBackfillStatus): ModelCallBackfillResult => {
		result.logBytesAfter = result.logBytesBefore;
		result.piecesBytesAfter = result.piecesBytesBefore;
		result.allocatedAfter = result.allocatedBefore;
		result.status = status;
		return result;
	};

	const scratchDir = await fs.promises.mkdtemp(path.join(path.dirname(logFile), SCRATCH_PREFIX));
	try {
		await Bun.write(path.join(scratchDir, SCRATCH_OWNER_MARKER), "");
		const scratchLog = path.join(scratchDir, MODEL_CALL_RECORDS_FILE);
		const scratchPieces = path.join(scratchDir, MODEL_CALL_PIECES_FILE);
		const written = new Set<string>();
		const piecesOut = Bun.file(scratchPieces).writer({ highWaterMark: WRITER_BUFFER_BYTES });
		const logOut = Bun.file(scratchLog).writer({ highWaterMark: WRITER_BUFFER_BYTES });
		let newlyEncoded = 0;
		// The bytes the rewrite was built from; the swap re-hashes them under the write lock.
		const logHasher = new Bun.CryptoHasher("sha256");
		const piecesHasher = new Bun.CryptoHasher("sha256");
		try {
			// Existing pieces stay valid; copy them line by line (repairing a torn tail) and note their hashes.
			if (piecesStat) {
				const decoder = new TextDecoder();
				const source = hashing(Bun.file(piecesFile).slice(0, Number(piecesStat.size)).stream(), piecesHasher);
				for await (const line of readLines(source)) {
					await write(piecesOut, line);
					await write(piecesOut, "\n");
					if (line.byteLength <= HASH_CHARS + 1) continue;
					const head = decoder.decode(line.subarray(0, HASH_CHARS + 1));
					if (!HASH_LINE_RE.test(head)) continue;
					const hash = head.slice(0, HASH_CHARS);
					if (pieceHash(line.subarray(HASH_CHARS + 1)) === hash) written.add(hash);
				}
			}

			// Lossless decoding, so an encoded row re-encodes to the original bytes: fatal keeps invalid
			// UTF-8 out, and ignoreBOM keeps a leading byte-order mark in the text instead of dropping it.
			const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
			for await (const line of readLines(hashing(Bun.file(logFile).slice(0, logSize).stream(), logHasher))) {
				if (result.rows > 0) await write(logOut, "\n");
				result.rows += 1;
				// A row starting with a byte-order mark is never encoded: readers drop the mark, so
				// verification could not tell an encoded copy without it from the original.
				if (line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) {
					await write(logOut, line);
					continue;
				}
				let text: string;
				try {
					text = decoder.decode(line);
				} catch {
					await write(logOut, line);
					continue;
				}
				if (text.startsWith(ENCODED_ROW_MARKER)) {
					result.encodedRows += 1;
					await write(logOut, line);
					continue;
				}
				const { row, pieces } = encodeModelCallRow(text);
				if (pieces.size === 0) {
					await write(logOut, line);
					continue;
				}
				for (const [hash, piece] of pieces) {
					if (written.has(hash)) continue;
					written.add(hash);
					await write(piecesOut, `${hash} ${piece}\n`);
				}
				await write(logOut, row);
				result.encodedRows += 1;
				newlyEncoded += 1;
			}
			if (logEndsWithNewline) await write(logOut, "\n");
		} finally {
			await Promise.all([piecesOut.end(), logOut.end()]);
		}

		if (newlyEncoded === 0) return result;

		const mismatchRow = await firstMismatch(logFile, scratchLog);
		const [scratchLogStat, scratchPiecesStat] = await Promise.all([
			fs.promises.stat(scratchLog, { bigint: true }),
			fs.promises.stat(scratchPieces, { bigint: true }),
		]);
		const sameTail = logEndsWithNewline === (await endsWithNewline(scratchLog, Number(scratchLogStat.size)));
		if (mismatchRow !== undefined || !sameTail) {
			// Rows appended mid-run also break the lockstep comparison; report those as a change, not a mismatch.
			const changed =
				!sameFile(logStat, await statOrNull(logFile)) || !sameFile(piecesStat, await statOrNull(piecesFile));
			if (changed) return keepOriginals("changed-during-run");
			result.mismatchRow = mismatchRow ?? Math.max(0, result.rows - 1);
			return keepOriginals("mismatch");
		}

		result.logBytesAfter = Number(scratchLogStat.size);
		result.piecesBytesAfter = Number(scratchPiecesStat.size);
		result.allocatedAfter = allocated(scratchLogStat) + allocated(scratchPiecesStat);
		if (!options.apply) {
			result.status = "would-convert";
			return result;
		}

		await options.beforeSwap?.();
		// A journal append holds this lock across its piece and row writes, so neither can land
		// between the check and the renames. Busy means a write is in flight: the log is changing.
		const lock = await tryLockModelCallLog(logFile);
		if (!lock) return keepOriginals("changed-during-run");
		try {
			// Same inode, size and mtime, and the same bytes: an in-place rewrite can keep the first three.
			const unchanged =
				sameFile(logStat, await statOrNull(logFile)) &&
				sameFile(piecesStat, await statOrNull(piecesFile)) &&
				(await hashPrefix(logFile, logSize)) === logHasher.digest("hex") &&
				(!piecesStat || (await hashPrefix(piecesFile, Number(piecesStat.size))) === piecesHasher.digest("hex"));
			if (!unchanged) return keepOriginals("changed-during-run");
			await options.keepOriginal?.(logFile, piecesStat ? piecesFile : null);
			// Pieces first: the new pieces file holds every old piece, so old rows stay readable in between.
			await fs.promises.rename(scratchPieces, piecesFile);
			await fs.promises.rename(scratchLog, logFile);
		} finally {
			lock.release();
		}
		const [finalLog, finalPieces] = await Promise.all([statOrNull(logFile), statOrNull(piecesFile)]);
		result.allocatedAfter = allocated(finalLog) + allocated(finalPieces);
		result.status = "converted";
		return result;
	} finally {
		await fs.promises.rm(scratchDir, { recursive: true, force: true });
	}
}
