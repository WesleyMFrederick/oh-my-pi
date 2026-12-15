import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

const READ_BYTES = 64 * 1024;
// Undelivered bytes on disk; fits a maximum (64 MiB) v2 logical frame, about 87 MiB of chunk lines.
const DEFAULT_MAX_SPOOL_BYTES = 128 * 1024 * 1024;
// Appends move to a fresh spool file at this size, so delivered bytes are freed while a reader lags.
const DEFAULT_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLOSE_STALL_MS = 30_000;

export interface RpcOutputWriterOptions {
	/** Maximum undelivered bytes held on disk. */
	maxSpoolBytes?: number;
	/** Spool file size at which appends move to a new file. */
	segmentBytes?: number;
	/** Once closing, how long delivery may make no progress before it fails. */
	closeStallMs?: number;
}

/**
 * One streamed increment of a content block. Increments of the same block concatenate, so while the reader lags
 * consecutive ones collapse into a single frame instead of queueing a full message snapshot per token. Increments
 * are never dropped: clients append them to rebuild the message.
 */
export interface RpcStreamDelta {
	/** The message stream the increment belongs to; increments of different streams never merge. */
	key: string;
	/** The frame type the spool-limit report counts the increment's spooled bytes under. */
	frameType: string;
	type: string;
	contentIndex: number;
	delta: string;
	/** Encodes this increment's frame carrying `delta` in place of its own. */
	encode(delta: string): Iterable<string>;
}

/**
 * A frame that fully supersedes the previous one of the same key, such as a tool's progress update. Snapshots are
 * droppable: one written while output is backlogged is dropped, never held or spooled.
 */
export interface RpcStreamSnapshot {
	/** The stream the snapshot belongs to. */
	key: string;
	/** The frame type the spool-limit report counts a dropped snapshot under. */
	frameType: string;
	/** Encodes this snapshot's frame; never called for a dropped snapshot. */
	encode(): Iterable<string>;
}

interface HeldDelta {
	frameType: string;
	type: string;
	contentIndex: number;
	delta: string;
	lines: Iterable<string>;
}

function deltaEventOf(value: unknown): { type: string; contentIndex: number; delta: string } | undefined {
	if (!isRecord(value)) return undefined;
	const { type, contentIndex, delta } = value;
	if (type !== "text_delta" && type !== "thinking_delta" && type !== "toolcall_delta") return undefined;
	if (typeof contentIndex !== "number" || typeof delta !== "string") return undefined;
	return { type, contentIndex, delta };
}

/**
 * The streamed increment a session `message_update` or forwarded subagent `message_update` carries, or `undefined`
 * for any other frame. The returned `encode` rebuilds the same frame with a merged `delta`; every other field,
 * snapshots included, is this frame's.
 */
export function streamDeltaOf(frame: object, encode: (frame: object) => Iterable<string>): RpcStreamDelta | undefined {
	if (!isRecord(frame)) return undefined;
	if (frame.type === "message_update" && typeof frame.messageId === "string") {
		const event = frame.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `message:${frame.messageId}`,
			frameType: frameTypeOf(frame),
			...increment,
			encode: delta =>
				encode(delta === increment.delta ? frame : { ...frame, assistantMessageEvent: { ...event, delta } }),
		};
	}
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const payload = frame.payload;
		const update = payload.event;
		if (!isRecord(update) || update.type !== "message_update") return undefined;
		const event = update.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `subagent:${payload.id}`,
			frameType: frameTypeOf(frame),
			...increment,
			encode: delta =>
				encode(
					delta === increment.delta
						? frame
						: {
								...frame,
								payload: { ...payload, event: { ...update, assistantMessageEvent: { ...event, delta } } },
							},
				),
		};
	}
	return undefined;
}

/**
 * The superseding snapshot a session `tool_execution_update`, forwarded subagent `tool_execution_update`, or
 * `subagent_progress` carries, or `undefined` for any other frame. Each one holds the full progress of its tool or
 * subagent, so it replaces earlier ones.
 */
export function streamSnapshotOf(
	frame: object,
	encode: (frame: object) => Iterable<string>,
): RpcStreamSnapshot | undefined {
	if (!isRecord(frame)) return undefined;
	const snapshot = (key: string): RpcStreamSnapshot => ({
		key,
		frameType: frameTypeOf(frame),
		encode: () => encode(frame),
	});
	if (frame.type === "tool_execution_update" && typeof frame.toolCallId === "string") {
		return snapshot(`tool:${frame.toolCallId}`);
	}
	if (frame.type === "subagent_progress" && isRecord(frame.payload)) {
		const progress = frame.payload.progress;
		if (!isRecord(progress) || typeof progress.id !== "string") return undefined;
		return snapshot(`subagent:${progress.id}:progress`);
	}
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const update = frame.payload.event;
		if (!isRecord(update) || update.type !== "tool_execution_update" || typeof update.toolCallId !== "string")
			return undefined;
		return snapshot(`subagent:${frame.payload.id}:tool:${update.toolCallId}`);
	}
	return undefined;
}

/** The type spool-limit reports count a frame under. */
function frameTypeOf(frame: object | undefined): string {
	if (!isRecord(frame) || typeof frame.type !== "string") return "unknown";
	const event = frame.type === "subagent_event" && isRecord(frame.payload) ? frame.payload.event : undefined;
	if (isRecord(event) && typeof event.type === "string") return `subagent_event:${event.type}`;
	return frame.type;
}

interface Spool {
	dir: TempDir;
	file: BunFile;
	fd: number;
	read: number;
	written: number;
}

/**
 * Synchronous event producers spill to disk while the RPC reader applies backpressure. Must-deliver frames and
 * streamed increments are spooled; superseding snapshots written while output is backlogged are dropped instead.
 */
export class RpcOutputWriter {
	/** Oldest first: the pump reads the head, appends go to the tail. */
	readonly #spools: Spool[] = [];
	#unread = 0;
	#blocked = false;
	#pumping = false;
	#pendingWrites = 0;
	#failure: Error | undefined;
	#closing = false;
	/** Latest merged increment per stream, encoded, held back while output is backlogged. */
	readonly #held = new Map<string, HeldDelta>();
	/** Bytes appended to the spool per frame type since the spool last emptied; reported when the cap trips. */
	readonly #appendedBytesByType = new Map<string, number>();
	/** Snapshots dropped per frame type since the backlog last drained; reported when the cap trips. */
	readonly #droppedFramesByType = new Map<string, number>();
	readonly #maxSpoolBytes: number;
	readonly #segmentBytes: number;
	readonly #closeStallMs: number;
	#closeTimer: NodeJS.Timeout | undefined;
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
		options: RpcOutputWriterOptions = {},
	) {
		this.#maxSpoolBytes = options.maxSpoolBytes ?? DEFAULT_MAX_SPOOL_BYTES;
		this.#segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
		this.#closeStallMs = options.closeStallMs ?? DEFAULT_CLOSE_STALL_MS;
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	/** Writes a must-deliver frame's lines; `frame` names the type the spool-limit report counts them under. */
	write(frames: Iterable<string>, frame?: object): void {
		if (this.#failure || this.#closing) return;
		try {
			this.#releaseHeld();
			this.#emit(frames, frameTypeOf(frame));
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a streamed increment. While output is backlogged, consecutive increments of the same block merge into
	 * one held frame (concatenated `delta`, latest snapshots) that is written before any other frame or once the
	 * backlog drains, so the spool never stores a full snapshot per token. Increments of different streams may be
	 * reordered relative to each other; order within a stream and against every other frame is kept.
	 */
	writeDelta(update: RpcStreamDelta): void {
		if (this.#failure || this.#closing) return;
		try {
			const held = this.#held.get(update.key);
			if (held && held.type === update.type && held.contentIndex === update.contentIndex) {
				held.delta += update.delta;
				// Superseded lines are dropped unread; nothing has been emitted from them.
				held.lines = update.encode(held.delta);
				return;
			}
			if (held) {
				this.#held.delete(update.key);
				this.#emit(held.lines, held.frameType);
			}
			if (this.#backlogged) {
				const { frameType, type, contentIndex, delta } = update;
				this.#held.set(update.key, { frameType, type, contentIndex, delta, lines: update.encode(delta) });
			} else {
				this.#emit(update.encode(update.delta), update.frameType);
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a superseding snapshot like {@link write} while the reader keeps up. While output is backlogged it is
	 * dropped unencoded instead: never held or spooled, since a later snapshot or its stream's end carries its state.
	 */
	writeSnapshot(snapshot: RpcStreamSnapshot): void {
		if (this.#failure || this.#closing) return;
		try {
			this.#releaseHeld();
			if (this.#backlogged) {
				const type = snapshot.frameType;
				this.#droppedFramesByType.set(type, (this.#droppedFramesByType.get(type) ?? 0) + 1);
			} else {
				this.#emit(snapshot.encode(), snapshot.frameType);
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#failure) throw this.#failure;
		try {
			this.#releaseHeld();
		} catch (error) {
			this.#fail(error);
		}
		if (this.#failure) throw this.#failure;
		if (this.#pendingWrites || this.#spools.length || this.#pumping) {
			if (!this.#completion) {
				this.#completion = Promise.withResolvers<void>();
				// Each completed write re-arms it: a slow reader finishes, one that stopped fails.
				this.#closeTimer = setTimeout(() => {
					this.#fail(new Error(`RPC output delivery made no progress for ${this.#closeStallMs}ms`));
				}, this.#closeStallMs);
			}
			await this.#completion.promise;
		}
		this.sink.off("drain", this.#onDrain);
		this.sink.off("error", this.#onError);
		this.sink.off("close", this.#onClose);
		process.off("exit", this.#onExit);
	}

	get #backlogged(): boolean {
		return this.#blocked || this.#pumping || this.#spools.length > 0;
	}

	#emit(frames: Iterable<string>, type: string): void {
		for (const line of frames) {
			// A write callback can fail the output mid-batch; nothing after that may be spooled.
			if (this.#failure) return;
			if (this.#backlogged) this.#append(line, type);
			else this.#write(line);
		}
	}

	#releaseHeld(): void {
		if (this.#held.size === 0) return;
		for (const held of this.#held.values()) this.#emit(held.lines, held.frameType);
		this.#held.clear();
	}

	#write(bytes: string | Uint8Array): void {
		this.#pendingWrites++;
		this.#blocked = !this.sink.write(bytes, error => {
			this.#pendingWrites--;
			if (error) {
				this.#fail(error);
				return;
			}
			this.#closeTimer?.refresh();
			this.#settle();
		});
	}

	#append(line: string, type: string): void {
		const bytes = Buffer.from(line);
		// Check before allocating or writing: a frame over the limit is never partly spooled.
		if (bytes.length > this.#maxSpoolBytes - this.#unread) {
			logger.error("RPC output spool limit exceeded", {
				maxSpoolBytes: this.#maxSpoolBytes,
				unreadBytes: this.#unread,
				appendedBytesByType: Object.fromEntries(this.#appendedBytesByType),
				droppedFramesByType: Object.fromEntries(this.#droppedFramesByType),
			});
			throw new Error(`RPC output spool limit of ${this.#maxSpoolBytes} undelivered bytes exceeded`);
		}
		let spool = this.#spools.at(-1);
		if (!spool || spool.written >= this.#segmentBytes) {
			const dir = TempDir.createSync("omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
			this.#spools.push(spool);
		}
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
			this.#unread += written;
		}
		this.#appendedBytesByType.set(type, (this.#appendedBytesByType.get(type) ?? 0) + bytes.length);
	}

	#onDrain = (): void => {
		this.#blocked = false;
		void this.#pump();
	};

	#onError = (error: Error): void => this.#fail(error);
	#onClose = (): void => this.#fail(new Error("RPC output closed before delivery completed"));
	#onExit = (): void => {
		try {
			this.#removeSpools();
		} catch (error) {
			logger.warn("RPC output spool cleanup failed", { error: String(error) });
		}
	};

	async #pump(): Promise<void> {
		if (this.#pumping || this.#failure) return;
		this.#pumping = true;
		try {
			while (this.#spools.length && !this.#blocked && !this.#failure) {
				const spool = this.#spools[0];
				const end = Math.min(spool.written, spool.read + READ_BYTES);
				const bytes = await spool.file.slice(spool.read, end).bytes();
				if (this.#failure) break;
				if (bytes.length !== end - spool.read) throw new Error("RPC output spool ended before delivery completed");
				this.#unread -= end - spool.read;
				spool.read = end;
				this.#write(bytes);
				if (spool.read === spool.written) this.#removeSpool(spool);
			}
		} catch (error) {
			this.#fail(error);
		} finally {
			this.#pumping = false;
			// The backlog drained: held increments must not wait for the next frame.
			if (!this.#backlogged && !this.#failure) {
				this.#droppedFramesByType.clear();
				try {
					this.#releaseHeld();
				} catch (error) {
					this.#fail(error);
				}
			}
			this.#settle();
		}
	}

	#removeSpool(spool: Spool): void {
		const index = this.#spools.indexOf(spool);
		if (index < 0) return;
		this.#spools.splice(index, 1);
		this.#unread -= spool.written - spool.read;
		if (!this.#spools.length) this.#appendedBytesByType.clear();
		try {
			fs.closeSync(spool.fd);
		} finally {
			spool.dir.removeSync();
		}
	}

	#removeSpools(): void {
		let failure: unknown;
		// Newest first: removal splices the array.
		for (let i = this.#spools.length - 1; i >= 0; i--) {
			try {
				this.#removeSpool(this.#spools[i]);
			} catch (error) {
				failure ??= error;
			}
		}
		if (failure !== undefined) throw failure;
	}

	#settle(): void {
		if (!this.#pendingWrites && !this.#spools.length && !this.#pumping && !this.#failure) {
			clearTimeout(this.#closeTimer);
			this.#closeTimer = undefined;
			this.#completion?.resolve();
		}
	}

	#fail(error: unknown): void {
		if (this.#failure) return;
		clearTimeout(this.#closeTimer);
		this.#closeTimer = undefined;
		this.#failure = toError(error);
		this.#held.clear();
		try {
			this.#removeSpools();
		} catch (cleanupError) {
			this.#failure = new AggregateError(
				[this.#failure, cleanupError],
				"RPC output failed and spool cleanup failed",
			);
		}
		this.#completion?.reject(this.#failure);
		process.off("exit", this.#onExit);
		this.onFailure(this.#failure);
	}
}
