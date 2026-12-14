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
// Merged streamed-increment text held in memory while the reader lags; the oldest held increment drops past it.
const DEFAULT_MAX_HELD_BYTES = 8 * 1024 * 1024;

export interface RpcOutputWriterOptions {
	/** Maximum undelivered bytes held on disk. */
	maxSpoolBytes?: number;
	/** Spool file size at which appends move to a new file. */
	segmentBytes?: number;
	/** Once closing, how long delivery may make no progress before it fails. */
	closeStallMs?: number;
	/**
	 * Maximum merged `delta` text of held streamed increments, measured as string length. Held frames never count
	 * against `maxSpoolBytes`; past this budget the oldest held increments are dropped.
	 */
	maxHeldBytes?: number;
}

/**
 * One streamed increment of a content block. Increments of the same block concatenate, so while the reader lags
 * consecutive ones collapse into a single frame instead of queueing a full message snapshot per token. An increment
 * is droppable: it never reaches the spool. While the reader lags it is held in memory, and it is dropped if the reader
 * still lags when it must go out, or past the held budget; its stream's end frame carries the final message.
 */
export interface RpcStreamDelta {
	/** The message stream the increment belongs to; increments of different streams never merge. */
	key: string;
	/** The frame type a drop report counts the increment's bytes under. */
	frameType: string;
	type: string;
	contentIndex: number;
	delta: string;
	/** Encodes this increment's frame carrying `delta` in place of its own. */
	encode(delta: string): Iterable<string>;
}

/**
 * A frame that fully supersedes the previous one of the same key, such as a tool's progress update. Snapshots are
 * droppable and never spooled: while the reader lags only the latest one per key is held, and its stream's end drops it.
 */
export interface RpcStreamSnapshot {
	/** The stream the snapshot belongs to; snapshots of different streams never replace each other. */
	key: string;
	/** Encodes this snapshot's frame; never called for a snapshot superseded or dropped while held. */
	encode(): Iterable<string>;
}

interface HeldIncrement {
	frameType: string;
	type: string;
	contentIndex: number;
	delta: string;
}

interface HeldFrame {
	/** Set for a held streamed increment; later increments of the same block merge into it. Unset for a snapshot. */
	increment?: HeldIncrement;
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
			key: `subagent:${payload.id}:message`,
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
 * The stream key prefixes a frame written with {@link RpcOutputWriter.write} ends or follows: held increments of
 * those streams are written before it while the reader keeps up and dropped otherwise; held snapshots of them are
 * dropped. A tool's or message's own frames (such as its end) name that tool's or message's stream; a subagent's
 * lifecycle frame names every stream of that subagent.
 */
function streamBarrierOf(frame: object): string[] {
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

/** The type spool-limit and drop reports count a frame's bytes under. */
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
 * Synchronous event producers spill to disk while the RPC reader applies backpressure. Only must-deliver frames
 * ({@link write}) are spooled, and only their undelivered bytes count against the spool cap; exceeding it fails the
 * output. Droppable frames, streamed increments and superseding snapshots, never take spool space: while the reader
 * lags they are held in memory under their own budget, written directly once the reader keeps up, and dropped if it
 * still lags when they must go out (their stream's end frame carries the final state) or past the held budget.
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
	 * Latest merged increment or snapshot per stream, held back unencoded in memory while output is backlogged; never
	 * spooled. Each stays held across frames of other streams until the next frame of its own stream, a frame naming its
	 * stream as a barrier, the backlog draining (one at a time, while the reader keeps accepting), close, or the held
	 * budget dropping it as the oldest.
	 */
	readonly #held = new Map<string, HeldFrame>();
	/** Merged `delta` length of held increments; snapshots, one per stream and replaced rather than grown, count 0. */
	#heldBytes = 0;
	/** Bytes appended to the spool per frame type since the backlog last emptied; reported when the cap trips. */
	readonly #appendedBytesByType = new Map<string, number>();
	/** Merged `delta` length of held increments dropped per frame type since the backlog last emptied. */
	readonly #droppedBytesByType = new Map<string, number>();
	readonly #maxSpoolBytes: number;
	readonly #maxHeldBytes: number;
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
		this.#maxHeldBytes = options.maxHeldBytes ?? DEFAULT_MAX_HELD_BYTES;
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	/**
	 * Writes a must-deliver frame's lines, spooling them while the reader lags. First, held increments of the streams
	 * `frame` names as barriers are written directly if the reader keeps up and dropped otherwise, and held snapshots
	 * of them are dropped, so held frames never take spool space this frame needs; other held frames stay held. Order
	 * is kept within a stream and between a stream and its own frames (its end, its subagent's lifecycle); frames of
	 * different streams may be reordered.
	 */
	write(frames: Iterable<string>, frame?: object): void {
		if (this.#failure || this.#closing) return;
		try {
			if (frame) this.#releaseHeld(streamBarrierOf(frame));
			this.#emit(frames, frameTypeOf(frame));
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a streamed increment. While output is backlogged, consecutive increments of the same block merge into
	 * one frame held in memory (concatenated `delta`, latest snapshots); it never reaches the spool. The held frame
	 * goes out directly once the backlog drains, or before the next frame of its stream or a frame naming its stream
	 * as a barrier if the reader keeps up then; otherwise it is dropped, as are the oldest held increments past the
	 * held budget. Order is kept within a stream and against that stream's own frames; frames of different streams
	 * may be reordered.
	 */
	writeDelta(update: RpcStreamDelta): void {
		if (this.#failure || this.#closing) return;
		try {
			const held = this.#held.get(update.key);
			const increment = held?.increment;
			if (held && increment && increment.type === update.type && increment.contentIndex === update.contentIndex) {
				increment.delta += update.delta;
				this.#heldBytes += update.delta.length;
				// Superseded frames are dropped unencoded; nothing has been emitted from them.
				held.encode = () => update.encode(increment.delta);
				this.#trimHeld();
				return;
			}
			if (held) this.#release(update.key, held);
			if (this.#backlogged) {
				const { frameType, type, contentIndex, delta } = update;
				this.#held.set(update.key, {
					increment: { frameType, type, contentIndex, delta },
					encode: () => update.encode(delta),
				});
				this.#heldBytes += delta.length;
				this.#trimHeld();
			} else {
				this.#writeDirect(update.encode(update.delta));
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a superseding snapshot. It never reaches the spool: written directly when the reader keeps up, otherwise
	 * held as the latest of its stream until the backlog drains, or dropped once a frame naming its stream arrives.
	 */
	writeSnapshot(snapshot: RpcStreamSnapshot): void {
		if (this.#failure || this.#closing) return;
		try {
			if (this.#held.has(snapshot.key) || this.#backlogged) this.#held.set(snapshot.key, snapshot);
			else this.#writeDirect(snapshot.encode());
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

	/** Writes to the sink even once it blocks: the sink buffers the rest of this one frame, never the spool. */
	#writeDirect(frames: Iterable<string>): void {
		for (const line of frames) {
			if (this.#failure) return;
			this.#write(line);
		}
	}

	/**
	 * Stops holding a frame. A held increment is written whole and directly while the reader keeps up, so the sink
	 * buffers the rest of this one frame; otherwise it is dropped. Never spools, never fails the output for the spool
	 * cap. A snapshot is only removed; the caller writes it if it should go out.
	 */
	#release(key: string, held: HeldFrame): void {
		this.#held.delete(key);
		const increment = held.increment;
		if (!increment) return;
		this.#heldBytes -= increment.delta.length;
		if (this.#backlogged) this.#countDropped(increment, "reader still lagging");
		else this.#writeDirect(held.encode());
	}

	/** Drops the oldest held increments until held text fits the held budget. */
	#trimHeld(): void {
		for (const [key, held] of this.#held) {
			if (this.#heldBytes <= this.#maxHeldBytes) return;
			const increment = held.increment;
			if (!increment) continue;
			this.#held.delete(key);
			this.#heldBytes -= increment.delta.length;
			this.#countDropped(increment, "held budget exceeded");
		}
	}

	#countDropped(increment: HeldIncrement, reason: string): void {
		const { frameType: type, delta } = increment;
		this.#droppedBytesByType.set(type, (this.#droppedBytesByType.get(type) ?? 0) + delta.length);
		logger.warn("RPC output dropped a held stream frame", {
			type,
			reason,
			bytes: delta.length,
			heldBytes: this.#heldBytes,
			maxHeldBytes: this.#maxHeldBytes,
		});
	}

	/**
	 * Releases held increments and drops held snapshots in insertion order: every one, or those `barriers` name. An
	 * increment goes out directly only while the reader keeps up; otherwise it is dropped.
	 */
	#releaseHeld(barriers?: readonly string[]): void {
		for (const [key, held] of this.#held) {
			if (barriers && !barriers.some(barrier => key === barrier || key.startsWith(`${barrier}:`))) continue;
			this.#release(key, held);
		}
	}

	/**
	 * Writes held frames in insertion order while the reader keeps accepting them. Once it blocks again the rest stay
	 * held, still replaceable by newer frames of their streams, until the next drain.
	 */
	#releaseHeldWhileAccepting(): void {
		for (const [key, held] of this.#held) {
			if (this.#backlogged || this.#failure) return;
			this.#release(key, held);
			if (!held.increment) this.#writeDirect(held.encode());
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

	#append(line: string, type: string): void {
		const bytes = Buffer.from(line);
		// Check before allocating or writing: a frame over the limit is never partly spooled.
		if (bytes.length > this.#maxSpoolBytes - this.#unread) {
			logger.error("RPC output spool limit exceeded", {
				maxSpoolBytes: this.#maxSpoolBytes,
				unreadBytes: this.#unread,
				appendedBytesByType: Object.fromEntries(this.#appendedBytesByType),
				droppedBytesByType: Object.fromEntries(this.#droppedBytesByType),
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
			// The backlog drained: held frames must not wait for the next frame of their stream.
			if (!this.#backlogged && !this.#failure) {
				this.#droppedBytesByType.clear();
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
		this.#heldBytes = 0;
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
