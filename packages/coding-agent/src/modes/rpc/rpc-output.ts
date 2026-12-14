import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

const READ_BYTES = 64 * 1024;
// Undelivered bytes on disk at each multiple of which a growing backlog is logged; the spool itself has no cap.
const DEFAULT_WARN_SPOOL_BYTES = 128 * 1024 * 1024;
// Appends move to a fresh spool file at this size, so delivered bytes are freed while a reader lags.
const DEFAULT_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLOSE_STALL_MS = 30_000;

export interface RpcOutputWriterOptions {
	/** Undelivered bytes on disk at each new multiple of which a warning is logged. Never fails the output. */
	warnSpoolBytes?: number;
	/** Spool file size at which appends move to a new file. */
	segmentBytes?: number;
	/** Once closing, how long delivery may make no progress before it fails. */
	closeStallMs?: number;
}

/**
 * One streamed increment of a content block. Increments of the same block concatenate, so while the reader lags
 * consecutive ones collapse into a single frame instead of queueing a full message snapshot per token.
 */
export interface RpcStreamDelta {
	/** The message stream the increment belongs to; increments of different streams never merge. */
	key: string;
	type: string;
	contentIndex: number;
	delta: string;
	/** Encodes this increment's frame carrying `delta` in place of its own. */
	encode(delta: string): Iterable<string>;
}

/**
 * A frame that fully supersedes the previous one of the same key, such as a tool's progress update. While the reader
 * lags only the latest one per key is kept, so the spool never stores a snapshot that a later one replaces.
 */
export interface RpcStreamSnapshot {
	/** The stream the snapshot belongs to; snapshots of different streams never replace each other. */
	key: string;
	/** Encodes this snapshot's frame; never called for a snapshot superseded while held. */
	encode(): Iterable<string>;
}

interface HeldFrame {
	/** Set for a held streamed increment; later increments of the same block merge into it. */
	increment?: { type: string; contentIndex: number; delta: string };
	encode(): Iterable<string>;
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
			key: `subagent:${payload.id}:message`,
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
	if (frame.type === "tool_execution_update" && typeof frame.toolCallId === "string") {
		return { key: `tool:${frame.toolCallId}`, encode: () => encode(frame) };
	}
	if (frame.type === "subagent_progress" && isRecord(frame.payload)) {
		const progress = frame.payload.progress;
		if (!isRecord(progress) || typeof progress.id !== "string") return undefined;
		return { key: `subagent:${progress.id}:progress`, encode: () => encode(frame) };
	}
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const update = frame.payload.event;
		if (!isRecord(update) || update.type !== "tool_execution_update" || typeof update.toolCallId !== "string")
			return undefined;
		return { key: `subagent:${frame.payload.id}:tool:${update.toolCallId}`, encode: () => encode(frame) };
	}
	return undefined;
}

/**
 * The stream key prefixes a frame written with {@link RpcOutputWriter.write} must follow: held increments and
 * snapshots of those streams are written before it. A tool's or message's own frames (such as its end) follow that
 * tool's or message's stream; a subagent's lifecycle frame follows every stream of that subagent.
 */
export function streamBarrierOf(frame: object): string[] {
	if (!isRecord(frame)) return [];
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const event = frame.payload.event;
		if (isRecord(event) && typeof event.toolCallId === "string")
			return [`subagent:${frame.payload.id}:tool:${event.toolCallId}`];
		return [`subagent:${frame.payload.id}:message`];
	}
	if (frame.type === "subagent_lifecycle" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		return [`subagent:${frame.payload.id}`];
	}
	const barriers: string[] = [];
	if (typeof frame.toolCallId === "string") barriers.push(`tool:${frame.toolCallId}`);
	if (typeof frame.messageId === "string") barriers.push(`message:${frame.messageId}`);
	return barriers;
}

interface Spool {
	dir: TempDir;
	file: BunFile;
	fd: number;
	read: number;
	written: number;
}

/**
 * Synchronous event producers spill to disk while the RPC reader applies backpressure. The spool has no size cap, so
 * a slow reader never fails the output: every lossless frame is delivered in order, and superseded or mergeable
 * stream frames are coalesced while held. Only a spool I/O error, a closed or errored sink, or a reader that stops
 * draining during {@link close} fails it.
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
	/**
	 * Latest merged increment or snapshot per stream, held back unencoded while output is backlogged. Each stays held
	 * across frames of other streams until the next frame of its own stream, a lossless frame naming its stream as a
	 * barrier, the backlog draining (one at a time, while the reader keeps accepting), or close.
	 */
	readonly #held = new Map<string, HeldFrame>();
	readonly #warnSpoolBytes: number;
	/** Multiple of `#warnSpoolBytes` last logged; reset once the backlog drains. */
	#warnedLevel = 0;
	readonly #segmentBytes: number;
	readonly #closeStallMs: number;
	#closeTimer: NodeJS.Timeout | undefined;
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
		options: RpcOutputWriterOptions = {},
	) {
		this.#warnSpoolBytes = options.warnSpoolBytes ?? DEFAULT_WARN_SPOOL_BYTES;
		this.#segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
		this.#closeStallMs = options.closeStallMs ?? DEFAULT_CLOSE_STALL_MS;
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	/**
	 * Writes lossless frames. Held increments and snapshots whose key equals a barrier, or starts with a barrier and
	 * `:`, are written first; other held frames stay held. Order is kept within a stream and between a stream and its
	 * own lossless frames (its end, its subagent's lifecycle); frames of different streams may be reordered.
	 */
	write(frames: Iterable<string>, barriers: readonly string[] = []): void {
		if (this.#failure || this.#closing) return;
		try {
			if (barriers.length) this.#releaseHeld(barriers);
			this.#emit(frames);
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a streamed increment. While output is backlogged, consecutive increments of the same block merge into
	 * one held frame (concatenated `delta`, latest snapshots), so the spool never stores a full snapshot per token.
	 * The held frame is written before the next frame of its stream, before a lossless frame naming its stream as a
	 * barrier, or once the backlog drains. Order is kept within a stream and against that stream's own lossless
	 * frames; frames of different streams may be reordered.
	 */
	writeDelta(update: RpcStreamDelta): void {
		if (this.#failure || this.#closing) return;
		try {
			const held = this.#held.get(update.key);
			const increment = held?.increment;
			if (held && increment && increment.type === update.type && increment.contentIndex === update.contentIndex) {
				increment.delta += update.delta;
				// Superseded frames are dropped unencoded; nothing has been emitted from them.
				held.encode = () => update.encode(increment.delta);
				return;
			}
			if (held) {
				this.#held.delete(update.key);
				this.#emit(held.encode());
			}
			if (this.#backlogged) {
				const { type, contentIndex, delta } = update;
				this.#held.set(update.key, {
					increment: { type, contentIndex, delta },
					encode: () => update.encode(delta),
				});
			} else {
				this.#emit(update.encode(update.delta));
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a superseding snapshot. While output is backlogged only the latest snapshot per stream is held, and it is
	 * written before a lossless frame naming its stream as a barrier or once the backlog drains; superseded ones are
	 * never encoded. Order is kept within a stream and against that stream's own lossless frames; frames of different
	 * streams may be reordered.
	 */
	writeSnapshot(snapshot: RpcStreamSnapshot): void {
		if (this.#failure || this.#closing) return;
		try {
			if (this.#held.has(snapshot.key) || this.#backlogged) this.#held.set(snapshot.key, snapshot);
			else this.#emit(snapshot.encode());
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

	#emit(frames: Iterable<string>): void {
		for (const line of frames) {
			// A write callback can fail the output mid-batch; nothing after that may be spooled.
			if (this.#failure) return;
			if (this.#backlogged) this.#append(line);
			else this.#write(line);
		}
	}

	/** Writes held frames in insertion order: every one, or only those of the streams `barriers` name. */
	#releaseHeld(barriers?: readonly string[]): void {
		for (const [key, held] of this.#held) {
			if (barriers && !barriers.some(barrier => key === barrier || key.startsWith(`${barrier}:`))) continue;
			this.#held.delete(key);
			this.#emit(held.encode());
		}
	}

	/**
	 * Writes held frames in insertion order while the reader keeps accepting them. Once it blocks again the rest stay
	 * held, still replaceable by newer frames of their streams, until the next drain.
	 */
	#releaseHeldWhileAccepting(): void {
		for (const [key, held] of this.#held) {
			if (this.#backlogged || this.#failure) return;
			this.#held.delete(key);
			this.#emit(held.encode());
		}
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

	#append(line: string): void {
		const bytes = Buffer.from(line);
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
		const level = Math.floor(this.#unread / this.#warnSpoolBytes);
		if (level > this.#warnedLevel) {
			this.#warnedLevel = level;
			logger.warn("RPC output backlog growing", { unreadBytes: this.#unread });
		}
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
			// The backlog drained: held frames must not wait for the next frame of their stream.
			if (!this.#backlogged && !this.#failure) {
				try {
					this.#releaseHeldWhileAccepting();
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
		if (!this.#spools.length) this.#warnedLevel = 0;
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
