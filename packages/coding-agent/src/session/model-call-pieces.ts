/**
 * Store-once encoding for the model-call log (`model-calls.ndjson`).
 *
 * Every call row repeats most of the previous one: the system prompt, the tool list and
 * all earlier messages. On write, each JSON value of {@link MIN_PIECE_CHARS} or more
 * (other than the row itself) is stored once, by hash, in the pieces file beside the log
 * (`model-calls.pieces`), and the row keeps a reference in its place. Pieces nest: a
 * messages array piece holds references to its message pieces.
 *
 * A reference is the JSON object `{"\u0000":"<hash>"}`. A row that holds references is
 * stored with the {@link ENCODED_ROW_MARKER} prefix, which no JSON row can start with.
 * Rebuilding a marked row is pure text substitution, so the rebuilt line is byte-identical
 * to the line the journal would have written without pieces. Unmarked rows (every row of
 * an older log, and rows kept as written) pass through untouched, even when their data
 * looks like a reference, so old logs stay readable as they are.
 *
 * Pieces file line: `<32 hex hash> <piece text>\n`, hash = first 128 bits of SHA-256 of
 * the piece text. Lines whose hash does not match their text (a torn write) are ignored;
 * a reader resumes scanning at an unterminated last line, so it sees that piece once its
 * write completes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type FileLockHandle, isEnoent, readLines, tryAcquireFileLock, withFileLock } from "@oh-my-pi/pi-utils";

export const MODEL_CALL_PIECES_FILE = "model-calls.pieces";

/** Values whose JSON text is shorter than this stay inline. */
export const MIN_PIECE_CHARS = 512;

/** Prefix of a stored row that references pieces; no serialized JSON row starts with it. */
export const ENCODED_ROW_MARKER = "~";

const HASH_CHARS = 32;
/** JSON text that starts a reference; outside a reference it can only open an object whose first key is NUL. */
const REF_OPEN = '{"\\u0000":"';
const REF_RE = /\{"\\u0000":"([0-9a-f]{32})"\}/g;
const HASH_LINE_RE = /^[0-9a-f]{32} /;

/** A row names a piece the pieces file does not hold. */
export class ModelCallPieceMissingError extends Error {
	constructor(
		readonly hash: string,
		readonly piecesFile: string,
	) {
		super(`Model-call piece ${hash} is missing from ${piecesFile}`);
		this.name = "ModelCallPieceMissingError";
	}
}

/** Pieces file beside `logFile`. */
export function modelCallPiecesPath(logFile: string): string {
	return path.join(path.dirname(logFile), MODEL_CALL_PIECES_FILE);
}

/** First 128 bits of SHA-256, hex; the piece's address. */
function pieceHash(text: string | Uint8Array): string {
	return Bun.CryptoHasher.hash("sha256", text, "hex").slice(0, HASH_CHARS);
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

/** Original JSON text of a value, and the text stored for it in its parent. */
type Encoded = [original: string, stored: string];

function encodeValue(value: unknown, pieces: Map<string, string>, root: boolean): Encoded {
	let original: string;
	let stored: string;
	if (Array.isArray(value)) {
		const originals: string[] = [];
		const storeds: string[] = [];
		for (const item of value) {
			const [o, s] = encodeValue(item, pieces, false);
			originals.push(o);
			storeds.push(s);
		}
		original = `[${originals.join(",")}]`;
		stored = `[${storeds.join(",")}]`;
	} else if (value !== null && typeof value === "object") {
		const originals: string[] = [];
		const storeds: string[] = [];
		for (const key of Object.keys(value)) {
			const name = `${JSON.stringify(key)}:`;
			const [o, s] = encodeValue((value as Record<string, unknown>)[key], pieces, false);
			originals.push(name + o);
			storeds.push(name + s);
		}
		original = `{${originals.join(",")}}`;
		stored = `{${storeds.join(",")}}`;
	} else {
		original = stored = JSON.stringify(value);
	}
	if (!root && original.length >= MIN_PIECE_CHARS) {
		const hash = pieceHash(stored);
		pieces.set(hash, stored);
		stored = `${REF_OPEN}${hash}"}`;
	}
	return [original, stored];
}

/**
 * Split one serialized row into its stored row and the pieces it references.
 * Returns the row unchanged with no pieces when it cannot be encoded losslessly.
 */
export function encodeModelCallRow(text: string): { row: string; pieces: Map<string, string> } {
	const pieces = new Map<string, string>();
	if (text.length < MIN_PIECE_CHARS || text.includes(REF_OPEN)) return { row: text, pieces };
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { row: text, pieces };
	}
	const [original, stored] = encodeValue(value, pieces, true);
	// Rebuild is the inverse of this split only when re-serializing reproduces the text.
	if (original !== text) return { row: text, pieces: new Map() };
	if (pieces.size === 0) return { row: text, pieces };
	return { row: `${ENCODED_ROW_MARKER}${stored}`, pieces };
}

// ---------------------------------------------------------------------------
// Append
// ---------------------------------------------------------------------------

const checkedTails = new Map<string, Promise<void>>();

/** Start the next append on a new line when a crash left the file without a final newline. */
function repairTail(file: string): Promise<void> {
	const key = path.resolve(file);
	let pending = checkedTails.get(key);
	if (!pending) {
		pending = (async () => {
			try {
				const handle = await fs.promises.open(file, "r");
				try {
					const { size } = await handle.stat();
					if (size === 0) return;
					const last = new Uint8Array(1);
					await handle.read(last, 0, 1, size - 1);
					if (last[0] !== 0x0a) await fs.promises.appendFile(file, "\n");
				} finally {
					await handle.close();
				}
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		})();
		checkedTails.set(key, pending);
	}
	return pending;
}

async function appendLine(file: string, text: string): Promise<void> {
	try {
		await repairTail(file);
		await fs.promises.mkdir(path.dirname(file), { recursive: true });
		await fs.promises.appendFile(file, text);
	} catch (error) {
		checkedTails.delete(path.resolve(file));
		throw error;
	}
}

/** Pieces a writer knows are on disk (or on their way), for one pieces file identity. */
interface KnownPieces {
	ino: number;
	size: number;
	written: Map<string, Promise<void>>;
}

const knownByFile = new Map<string, Promise<KnownPieces>>();

async function statOrNull(file: string): Promise<fs.Stats | null> {
	try {
		return await fs.promises.stat(file);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * Report every intact piece line (hash and text byte range) between bytes `start` and `end`.
 * Returns where a later scan resumes: just past the last line that ended with a newline,
 * so an unterminated last line (a write still in flight) is scanned again in full.
 */
async function scanPieces(
	file: string,
	start: number,
	end: number,
	onPiece: (hash: string, offset: number, length: number) => void,
): Promise<number> {
	const decoder = new TextDecoder();
	let offset = start;
	let resume = start;
	try {
		for await (const line of readLines(Bun.file(file).slice(start, end).stream())) {
			const lineStart = offset;
			offset += line.byteLength + 1;
			if (offset > end) break;
			resume = offset;
			if (line.byteLength <= HASH_CHARS + 1) continue;
			const head = decoder.decode(line.subarray(0, HASH_CHARS + 1));
			if (!HASH_LINE_RE.test(head)) continue;
			const hash = head.slice(0, HASH_CHARS);
			const textBytes = line.subarray(HASH_CHARS + 1);
			if (pieceHash(textBytes) !== hash) continue;
			onPiece(hash, lineStart + HASH_CHARS + 1, textBytes.byteLength);
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return resume;
}

async function loadKnown(file: string): Promise<KnownPieces> {
	const stat = await statOrNull(file);
	const written = new Map<string, Promise<void>>();
	if (stat) await scanPieces(file, 0, stat.size, hash => written.set(hash, Promise.resolve()));
	return { ino: stat?.ino ?? -1, size: stat?.size ?? 0, written };
}

/** Known pieces for `file`, reloaded when the file was deleted, replaced or truncated under the writer. */
async function knownPieces(file: string): Promise<KnownPieces> {
	const key = path.resolve(file);
	const cached = knownByFile.get(key);
	if (cached) {
		const known = await cached;
		const stat = await statOrNull(file);
		const intact = stat
			? (known.ino === -1 || stat.ino === known.ino) && stat.size >= known.size
			: known.written.size === 0;
		if (intact) {
			if (stat) known.ino = stat.ino;
			return known;
		}
		if (knownByFile.get(key) === cached) knownByFile.delete(key);
	}
	let pending = knownByFile.get(key);
	if (!pending) {
		const loading = loadKnown(file);
		pending = loading;
		knownByFile.set(key, loading);
		loading.catch(() => {
			if (knownByFile.get(key) === loading) knownByFile.delete(key);
		});
	}
	return pending;
}

/** A journal append waits for the lock as long as it takes: an OS lock drops when its holder dies. */
const LOG_LOCK_OPTIONS = { retries: Number.POSITIVE_INFINITY, retryDelayMs: 10 };
const logWriteQueues = new Map<string, Promise<void>>();

/**
 * The path the log's lock is keyed on: the real path of its directory (created first, as the
 * lock lives beside the log) plus its name, so every spelling of one log contends for one lock.
 */
async function modelCallLogLockKey(logFile: string): Promise<string> {
	const dir = path.dirname(path.resolve(logFile));
	await fs.promises.mkdir(dir, { recursive: true });
	return path.join(await fs.promises.realpath(dir), path.basename(logFile));
}

/**
 * The log's cross-process write lock (an OS lock keyed on its canonical path), taken without
 * waiting; null while a journal append or a backfill swap holds it.
 */
export async function tryLockModelCallLog(logFile: string): Promise<FileLockHandle | null> {
	return tryAcquireFileLock(await modelCallLogLockKey(logFile));
}

/**
 * Run `fn` holding the log's write lock: appends in this process queue, other processes contend.
 * The wait has no deadline: every holder is bounded (one append, or a backfill swap's re-hash
 * and two renames), and the OS releases a dead holder's lock.
 */
async function withLogWriteLock(logFile: string, fn: () => Promise<void>): Promise<void> {
	const key = path.resolve(logFile);
	const previous = logWriteQueues.get(key) ?? Promise.resolve();
	const { promise: done, resolve } = Promise.withResolvers<void>();
	const tail = previous.then(() => done);
	logWriteQueues.set(key, tail);
	await previous;
	try {
		await withFileLock(await modelCallLogLockKey(logFile), fn, LOG_LOCK_OPTIONS);
	} finally {
		resolve();
		if (logWriteQueues.get(key) === tail) logWriteQueues.delete(key);
	}
}

/**
 * Append one serialized model-call row to `logFile`, storing its large pieces once in the
 * pieces file beside it. Pieces reach disk before the row that references them. Both writes
 * hold the log's write lock, so a backfill never swaps the files between them; a writer's
 * piece cache reloads when the swap replaced the pieces file (new inode).
 */
export async function appendModelCallRecord(logFile: string, text: string): Promise<void> {
	const { row, pieces } = encodeModelCallRow(text);
	await withLogWriteLock(logFile, async () => {
		if (pieces.size > 0) await appendPieces(modelCallPiecesPath(logFile), pieces);
		await appendLine(logFile, `${row}\n`);
	});
}

/** Append the pieces the pieces file does not hold yet; call under the log's write lock. */
async function appendPieces(piecesFile: string, pieces: Map<string, string>): Promise<void> {
	const known = await knownPieces(piecesFile);
	const waits: Promise<void>[] = [];
	const fresh: string[] = [];
	const freshHashes: string[] = [];
	for (const [hash, piece] of pieces) {
		const written = known.written.get(hash);
		if (written) {
			waits.push(written);
		} else {
			fresh.push(`${hash} ${piece}\n`);
			freshHashes.push(hash);
		}
	}
	if (fresh.length > 0) {
		const write = (async () => {
			await appendLine(piecesFile, fresh.join(""));
			const stat = await statOrNull(piecesFile);
			if (stat) {
				known.ino = stat.ino;
				known.size = Math.max(known.size, stat.size);
			}
		})();
		for (const hash of freshHashes) known.written.set(hash, write);
		write.catch(() => {
			for (const hash of freshHashes) if (known.written.get(hash) === write) known.written.delete(hash);
		});
		waits.push(write);
	}
	await Promise.all(waits);
}

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

/**
 * Rebuilds stored rows from one pieces file. Holds only the piece index (hash → byte
 * range) in memory; piece text is read from disk on demand, so memory does not grow
 * with the size of the rebuilt log.
 */
export class ModelCallPieceReader {
	readonly #file: string;
	readonly #index = new Map<string, [offset: number, length: number]>();
	#indexedTo = 0;
	#fd: number | undefined;

	private constructor(file: string) {
		this.#file = file;
	}

	/** Open the pieces file beside `logFile`; a missing file reads as an empty one. */
	static async open(logFile: string): Promise<ModelCallPieceReader> {
		const reader = new ModelCallPieceReader(modelCallPiecesPath(logFile));
		await reader.#extend();
		return reader;
	}

	/** Index pieces appended since the last scan (live sessions keep writing). */
	async #extend(): Promise<void> {
		const stat = await statOrNull(this.#file);
		if (!stat || stat.size <= this.#indexedTo) return;
		this.#indexedTo = await scanPieces(this.#file, this.#indexedTo, stat.size, (hash, offset, length) => {
			if (!this.#index.has(hash)) this.#index.set(hash, [offset, length]);
		});
	}

	#read(hash: string): string {
		const range = this.#index.get(hash);
		if (!range) throw new ModelCallPieceMissingError(hash, this.#file);
		this.#fd ??= fs.openSync(this.#file, "r");
		const buffer = Buffer.allocUnsafe(range[1]);
		fs.readSync(this.#fd, buffer, 0, range[1], range[0]);
		return buffer.toString("utf8");
	}

	#expandText(text: string): string {
		if (!text.includes(REF_OPEN)) return text;
		return text.replace(REF_RE, (_ref, hash: string) => this.#expandText(this.#read(hash)));
	}

	/**
	 * Rebuild one stored row (without its newline) to the exact line the journal serialized.
	 * Throws {@link ModelCallPieceMissingError} when a referenced piece is not on disk.
	 */
	async expand(row: string): Promise<string> {
		if (!row.startsWith(ENCODED_ROW_MARKER)) return row;
		const stored = row.slice(ENCODED_ROW_MARKER.length);
		try {
			return this.#expandText(stored);
		} catch (error) {
			if (!(error instanceof ModelCallPieceMissingError)) throw error;
			await this.#extend();
			return this.#expandText(stored);
		}
	}

	close(): void {
		if (this.#fd !== undefined) fs.closeSync(this.#fd);
		this.#fd = undefined;
	}
}

export interface ReadModelCallLogOptions {
	/** Skip a row whose pieces are missing and report it here; without it the error is thrown. */
	onUnreadable?: (error: ModelCallPieceMissingError, row: string) => void;
}

/**
 * Stream the rebuilt lines (without newlines) of `logFile`, in order. Memory stays flat:
 * one row at a time plus the piece index. A missing log yields nothing.
 */
export async function* readModelCallLog(logFile: string, options?: ReadModelCallLogOptions): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let reader: ModelCallPieceReader | undefined;
	const lines = readLines(Bun.file(logFile).stream());
	try {
		while (true) {
			let next: IteratorResult<Uint8Array>;
			try {
				next = await lines.next();
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
			if (next.done) return;
			const row = decoder.decode(next.value);
			if (!row.startsWith(ENCODED_ROW_MARKER)) {
				yield row;
				continue;
			}
			reader ??= await ModelCallPieceReader.open(logFile);
			let line: string;
			try {
				line = await reader.expand(row);
			} catch (error) {
				if (!(error instanceof ModelCallPieceMissingError) || !options?.onUnreadable) throw error;
				options.onUnreadable(error, row);
				continue;
			}
			yield line;
		}
	} finally {
		reader?.close();
	}
}
