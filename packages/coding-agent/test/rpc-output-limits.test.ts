import { afterEach, expect, it, mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { Writable } from "node:stream";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter, streamDeltaOf, streamSnapshotOf } from "../src/modes/rpc/rpc-output";
import { RpcOutputWriter as BaseRpcOutputWriter, streamDeltaOf as baseStreamDeltaOf } from "./fixtures/rpc-output-base";

/** Routes frames to the writer exactly as RPC mode routes session output. */
function rpcOutput(writer: RpcOutputWriter): (frame: object) => void {
	const encoder = new RpcFrameEncoder();
	const encode = (frame: object) => encoder.encodeFrames(frame);
	return frame => {
		const delta = streamDeltaOf(frame, encode);
		if (delta) {
			writer.writeDelta(delta);
			return;
		}
		const snapshot = streamSnapshotOf(frame, encode);
		if (snapshot) writer.writeSnapshot(snapshot);
		else writer.write(encode(frame), frame);
	};
}

/** Routes frames to the pre-PR writer exactly as RPC mode routed session output before this change. */
function baseRpcOutput(writer: BaseRpcOutputWriter): (frame: object) => void {
	const encoder = new RpcFrameEncoder();
	const encode = (frame: object) => encoder.encodeFrames(frame);
	return frame => {
		const delta = baseStreamDeltaOf(frame, encode);
		if (delta) writer.writeDelta(delta);
		else writer.write(encode(frame));
	};
}

interface DecodedFrame {
	type: string;
	toolCallId?: string;
	messageId?: string;
	assistantMessageEvent?: { type: string; contentIndex: number; delta: string };
	result?: { content: Array<{ text: string }> };
	data?: { blob: string };
	payload?: { id?: string; progress?: { id: string; step: number }; event?: DecodedFrame };
	partialResult?: { content: Array<{ text: string }> };
	message?: string;
}

/** A sink whose writes all report backpressure and complete only once the test resumes it. */
function manualSink() {
	const chunks: Buffer[] = [];
	const callbacks: Array<() => void> = [];
	let autoComplete = false;
	let watch: { marker: string; resolve: () => void } | undefined;
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			const bytes = Buffer.from(chunk);
			chunks.push(bytes);
			if (watch && bytes.includes(watch.marker)) watch.resolve();
			if (autoComplete) callback();
			else callbacks.push(callback);
		},
	});
	const resume = () => {
		autoComplete = true;
		for (const callback of callbacks.splice(0)) callback();
	};
	/** Completes the writes so far; later writes report backpressure and wait again. */
	const step = () => {
		for (const callback of callbacks.splice(0)) callback();
	};
	/** Resolves once a written chunk contains `marker`. */
	const written = (marker: string): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (chunks.some(chunk => chunk.includes(marker))) resolve();
		else watch = { marker, resolve };
		return promise;
	};
	return { sink, chunks, resume, step, written };
}

/** Decodes the complete frames delivered; a line cut short by a failed output is ignored. */
function decodeFrames(chunks: Buffer[]): DecodedFrame[] {
	const decoder = new RpcFrameDecoder();
	const lines = Buffer.concat(chunks).toString().split("\n");
	lines.pop();
	return lines.map(line => decoder.push(JSON.parse(line))).filter(frame => frame !== undefined) as DecodedFrame[];
}

afterEach(() => {
	mock.restore();
});

it("rejects overflow before a UTF-8 spool exceeds its byte budget and cleans up once", async () => {
	await using dir = await TempDir.create("rpc-output-budget-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const sink = new Writable({ highWaterMark: 1, write() {} });
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 5 });
	try {
		writer.write(["first", "éé\n"]);
		expect(fs.statSync(dir.join("output")).size).toBe(5);
		writer.write(["é", "must not be appended"]);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toContain("spool limit");
		expect(await Bun.file(dir.join("output")).exists()).toBe(false);
		await expect(writer.close()).rejects.toThrow("spool limit");
		writer.write(["after failure"]);
		expect(failures).toHaveLength(1);
	} finally {
		sink.destroy();
	}
});

it("keeps serving a reader that drains slower than output arrives, past the spool limit in total", async () => {
	const chunks: Buffer[] = [];
	const callbacks: Array<() => void> = [];
	let wrote = Promise.withResolvers<void>();
	let autoComplete = false;
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			if (autoComplete) callback();
			else callbacks.push(callback);
			wrote.resolve();
		},
	});
	const failures: Error[] = [];
	const block = 64 * 1024;
	const writer = new RpcOutputWriter(sink, error => failures.push(error), {
		maxSpoolBytes: 4 * block,
		segmentBytes: 2 * block,
	});
	// One 64 KiB read block per line: each drain delivers exactly one line.
	const lines = Array.from({ length: 16 }, (_, i) => `${String(i).padStart(4, "0")}${"x".repeat(block - 5)}\n`);
	try {
		// One line in flight and three spooled: the backlog never empties, yet never grows.
		writer.write(lines.slice(0, 4));
		for (const line of lines.slice(4)) {
			wrote = Promise.withResolvers<void>();
			callbacks.shift()?.();
			await wrote.promise;
			writer.write([line]);
		}
		expect(failures).toEqual([]);
		autoComplete = true;
		for (const callback of callbacks.splice(0)) callback();
		await writer.close();
		expect(Buffer.concat(chunks).toString()).toBe(lines.join(""));
		expect(failures).toEqual([]);
	} finally {
		sink.destroy();
	}
});

it("drops a tool's progress written while the reader lags, so a large response leaves room for the tool's end", async () => {
	const { sink, chunks, resume } = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 256 * 1024 });
	const output = rpcOutput(writer);
	const result = { content: [{ type: "text", text: "r".repeat(16 * 1024) }] };
	try {
		// The reader has stopped: everything after this frame waits.
		output({ type: "ready" });
		output({ type: "response", command: "get_state", success: true, data: { blob: "b".repeat(180 * 1024) } });
		output({
			type: "tool_execution_update",
			toolCallId: "T",
			toolName: "bash",
			partialResult: { content: [{ type: "text", text: "u".repeat(100 * 1024) }] },
		});
		output({ type: "tool_execution_end", toolCallId: "T", toolName: "bash", result, isError: false });
		resume();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	const frames = decodeFrames(chunks);
	expect(frames.map(frame => frame.type)).toEqual(["ready", "response", "tool_execution_end"]);
	expect(frames[2].result).toEqual(result);
});

/** Concatenated streamed text per message stream, content block and delta type, in delivery order. */
function deliveredText(frames: DecodedFrame[]): Record<string, string> {
	const text: Record<string, string> = {};
	for (const frame of frames) {
		const stream =
			frame.type === "message_update"
				? `message:${frame.messageId}`
				: frame.type === "subagent_event" && frame.payload?.event?.type === "message_update"
					? `subagent:${frame.payload.id}`
					: undefined;
		const event = stream === undefined ? undefined : (frame.payload?.event ?? frame).assistantMessageEvent;
		if (!event) continue;
		const key = `${stream}|${event.contentIndex}|${event.type}`;
		text[key] = (text[key] ?? "") + event.delta;
	}
	return text;
}

for (const blobKiB of [214, 180]) {
	it(`delivers a held text delta spooled before the next frame, and a ${blobKiB} KiB response still leaves room for the message end`, async () => {
		const { sink, chunks, resume, step, written } = manualSink();
		const spoolReads = trackSpoolReads();
		const failures: Error[] = [];
		const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 368 * 1024 });
		const output = rpcOutput(writer);
		const delta = "d".repeat(36 * 1024);
		// A real update carries the message so far twice: as `message` and as the event's `partial`.
		const message = { role: "assistant", content: [{ type: "text", text: `${"a".repeat(36 * 1024)}${delta}` }] };
		const result = { content: [{ type: "text", text: "r".repeat(16 * 1024) }] };
		try {
			// The reader has stopped: everything after this frame waits.
			output({ type: "ready" });
			output({ type: "message_start", messageId: "m", message: { role: "assistant", content: [] } });
			output({
				type: "message_update",
				messageId: "m",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
			});
			// The reader takes a little and stops again; the delta stays held behind it.
			step();
			await written('"type":"message_start"');
			// The notice spools the held delta ahead of it; the reader then catches up through the notice.
			output({ type: "notice", message: "still working" });
			while (!chunks.some(chunk => chunk.includes('"type":"notice"'))) {
				step();
				await spoolReads.settle();
			}
			output({
				type: "response",
				command: "get_state",
				success: true,
				data: { blob: "b".repeat(blobKiB * 1024) },
			});
			output({ type: "message_end", messageId: "m", message });
			output({ type: "tool_execution_end", toolCallId: "T", toolName: "bash", result, isError: false });
			expect(failures).toEqual([]);
			resume();
			await writer.close();
		} finally {
			sink.destroy();
		}
		expect(failures).toEqual([]);
		const frames = decodeFrames(chunks);
		expect(frames.map(frame => frame.type)).toEqual([
			"ready",
			"message_start",
			"message_update",
			"notice",
			"response",
			"message_end",
			"tool_execution_end",
		]);
		expect(deliveredText(frames)).toEqual({ "message:m|0|text_delta": delta });
		expect(frames[6].result).toEqual(result);
	});
}

it("counts progress dropped while the reader lags by frame type in the spool-limit log, never as spooled bytes", async () => {
	const { sink } = manualSink();
	const error = spyOn(logger, "error").mockImplementation(() => {});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, failure => failures.push(failure), { maxSpoolBytes: 64 * 1024 });
	const output = rpcOutput(writer);
	const partialResult = { content: [{ type: "text", text: "u".repeat(1024) }] };
	try {
		// The reader has stopped: everything after this frame waits.
		output({ type: "ready" });
		output({ type: "tool_execution_update", toolCallId: "T", toolName: "bash", partialResult });
		output({
			type: "subagent_event",
			payload: { id: "S", event: { type: "tool_execution_update", toolCallId: "st", partialResult } },
		});
		output({ type: "subagent_progress", payload: { progress: { id: "S", step: 1 } } });
		output({ type: "notice", message: "still working" });
		output({ type: "response", command: "get_state", success: true, data: { blob: "b".repeat(128 * 1024) } });
		expect(failures).toHaveLength(1);
		await expect(writer.close()).rejects.toThrow("spool limit");
	} finally {
		sink.destroy();
	}
	const call = error.mock.calls.find(([message]) => message === "RPC output spool limit exceeded");
	const context = call?.[1] as
		| { appendedBytesByType: Record<string, number>; droppedFramesByType: Record<string, number> }
		| undefined;
	expect(context?.droppedFramesByType).toEqual({
		tool_execution_update: 1,
		"subagent_event:tool_execution_update": 1,
		subagent_progress: 1,
	});
	expect(context?.appendedBytesByType).toHaveProperty("notice");
	expect(context?.appendedBytesByType).not.toHaveProperty("tool_execution_update");
});

it("delivers a response and a tool result after progress the reader paused on, where the pre-PR writer does", async () => {
	const spoolReads = trackSpoolReads();
	const response = { type: "response", command: "get_state", success: true, data: { blob: "b".repeat(12 * 1024) } };
	const result = { content: [{ type: "text", text: "r".repeat(12 * 1024) }] };
	/** Pauses the reader on the tool's progress, then sends a must-deliver burst that nearly fills a 16 KiB spool. */
	const run = async (
		{ step, resume }: { step(): void; resume(): void },
		output: (frame: object) => void,
		close: () => Promise<void>,
	) => {
		// The reader has stopped: everything after this frame waits.
		output({ type: "ready" });
		output({ type: "tool_execution_start", toolCallId: "T", toolName: "bash", args: {} });
		output({
			type: "tool_execution_update",
			toolCallId: "T",
			toolName: "bash",
			partialResult: { content: [{ type: "text", text: "u".repeat(3 * 1024) }] },
		});
		output({ type: "notice", message: "still working" });
		step();
		await spoolReads.settle();
		step();
		await spoolReads.settle();
		output(response);
		output({ type: "tool_execution_end", toolCallId: "T", toolName: "bash", result, isError: false });
		resume();
		await close();
	};
	const options = { maxSpoolBytes: 16 * 1024 };
	const base = manualSink();
	const baseFailures: Error[] = [];
	const baseWriter = new BaseRpcOutputWriter(base.sink, error => baseFailures.push(error), options);
	const current = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(current.sink, error => failures.push(error), options);
	try {
		await run(base, baseRpcOutput(baseWriter), () => baseWriter.close());
		await run(current, rpcOutput(writer), () => writer.close().catch(() => {}));
	} finally {
		base.sink.destroy();
		current.sink.destroy();
	}
	const mustDeliver = (chunks: Buffer[]) =>
		decodeFrames(chunks).filter(frame => frame.type === "response" || frame.type === "tool_execution_end");
	expect(baseFailures).toEqual([]);
	expect(mustDeliver(base.chunks).map(frame => frame.type)).toEqual(["response", "tool_execution_end"]);
	expect(failures.map(failure => failure.message)).toEqual([]);
	const [deliveredResponse, end] = mustDeliver(current.chunks);
	expect(deliveredResponse?.data).toEqual(response.data);
	expect(end?.result).toEqual(result);
});

it("retains no progress written while the reader is stopped, so none is delivered once it resumes", async () => {
	const { sink, chunks, resume } = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error));
	const output = rpcOutput(writer);
	try {
		// The reader has stopped: everything after this frame waits.
		output({ type: "ready" });
		for (const toolCallId of ["A", "B", "C"]) {
			output({
				type: "tool_execution_update",
				toolCallId,
				toolName: "bash",
				partialResult: { content: [{ type: "text", text: toolCallId.repeat(4 * 1024) }] },
			});
		}
		resume();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(decodeFrames(chunks).map(frame => frame.type)).toEqual(["ready"]);
});

it("keeps a flood of tool and subagent progress off the spool while the reader is stopped", async () => {
	const { sink, chunks, resume } = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 1024 * 1024 });
	const output = rpcOutput(writer);
	const trace = "t".repeat(128 * 1024);
	const result = { content: [{ type: "text", text: "r".repeat(64 * 1024) }] };
	const toolUpdate = (toolCallId: string, step: number) => ({
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: String(step) }], details: { trace } },
	});
	const notices: string[] = [];
	let offered = 0;
	const emit = (frame: object) => {
		offered += JSON.stringify(frame).length;
		output(frame);
	};
	try {
		output({ type: "ready" });
		for (let step = 0; step < 10_000; step++) {
			emit(toolUpdate("T", step));
			if (step % 10 === 0) {
				emit({ type: "subagent_progress", payload: { progress: { id: "S", step } } });
				emit({ type: "subagent_event", payload: { id: "S", event: toolUpdate("st", step) } });
			}
			if (step % 100 === 0) {
				notices.push(`notice ${step}`);
				emit({ type: "notice", message: `notice ${step}` });
			}
		}
		emit({ type: "tool_execution_end", toolCallId: "T", toolName: "bash", result, isError: false });
		resume();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	const delivered = chunks.reduce((total, chunk) => total + chunk.length, 0);
	expect(offered).toBeGreaterThan(1024 * 1024 * 1024);
	expect(delivered).toBeLessThan(4 * 1024 * 1024);
	const frames = decodeFrames(chunks);
	// Progress from the stalled period, the subagent's included, is dropped rather than delivered after the drain.
	expect(frames.filter(frame => isDroppable(frame))).toEqual([]);
	expect(
		frames
			.filter(frame => frame.type === "notice" || frame.type === "tool_execution_end")
			.map(frame => frame.message ?? frame.type),
	).toEqual([...notices, "tool_execution_end"]);
	expect(frames.find(frame => frame.type === "tool_execution_end")?.result).toEqual(result);
});

it("fails close when a connected reader stops draining and removes its spool", async () => {
	await using dir = await TempDir.create("rpc-output-close-stall-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const sink = new Writable({ highWaterMark: 1, write() {} });
	const failures: Error[] = [];
	// Real timers: the deadline under test is the writer's own timer.
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { closeStallMs: 20 });
	writer.write(["first", "pending"]);
	const closing = writer.close().then(
		() => null,
		(error: Error) => error,
	);
	try {
		const result = await Promise.race([closing, Bun.sleep(500).then(() => "deadline missed")]);
		expect(result).toBeInstanceOf(Error);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toContain("no progress");
		expect(await Bun.file(dir.join("output")).exists()).toBe(false);
		await expect(writer.close()).rejects.toThrow("no progress");
	} finally {
		sink.destroy();
		await closing;
	}
});

it("lets close finish for a reader that keeps draining slowly past the stall deadline in total", async () => {
	const chunks: Buffer[] = [];
	let wrote = Promise.withResolvers<() => void>();
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			wrote.resolve(callback);
		},
	});
	const failures: Error[] = [];
	const closeStallMs = 100;
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { closeStallMs });
	// Lines over the 64 KiB read block: every one takes at least one separate write.
	const lines = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(70 * 1024)}\n`);
	const output = lines.join("");
	// The spool reads are real and take no time on this clock; only the reader's slowness counts toward the deadline.
	vi.useFakeTimers();
	try {
		writer.write(lines);
		const closing = writer.close();
		for (let drained = 0; drained < output.length;) {
			const acknowledge = await Promise.race([wrote.promise, closing]);
			if (!acknowledge) throw new Error("close finished before its output was drained");
			wrote = Promise.withResolvers();
			drained += chunks.at(-1)!.length;
			vi.advanceTimersByTime(closeStallMs - 1);
			acknowledge();
		}
		await closing;
		expect(Buffer.concat(chunks).toString()).toBe(output);
		expect(failures).toEqual([]);
	} finally {
		vi.useRealTimers();
		sink.destroy();
	}
});

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type OracleOp = { frame: object } | { reader: "step" | "stall" | "settle" };

/** A random session: streamed messages, subagents and tools interleaved with large responses and a lagging reader. */
function randomSession(seed: number): { cap: number; ops: OracleOp[] } {
	const random = mulberry32(seed);
	const int = (n: number) => Math.floor(random() * n);
	const pick = <T>(items: readonly T[]): T => items[int(items.length)];
	const cap = pick([64, 128, 256]) * 1024;
	const small = () => 1 + int(cap / 8);
	// Must-deliver frames sometimes come close to the cap.
	const large = () => 1 + (random() < 0.5 ? int(cap * 0.9) : int(cap / 4));
	const ops: OracleOp[] = [{ frame: { type: "ready" } }];
	const messages = new Map<string, { text: string; type: string; contentIndex: number }>();
	const subagents = new Map<string, string>();
	const tools = new Set<string>();
	let id = 0;
	const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
	const kinds = [
		"messageStart",
		"messageDelta",
		"messageDelta",
		"messageDelta",
		"messageEnd",
		"subagentStart",
		"subagentDelta",
		"subagentDelta",
		"subagentEnd",
		"subagentToolUpdate",
		"subagentProgress",
		"toolStart",
		"toolUpdate",
		"toolEnd",
		"response",
		"notice",
		"step",
		"step",
		"step",
		"stall",
		"settle",
		"settle",
		"progressBurst",
	] as const;
	const count = 20 + int(50);
	for (let i = 0; i < count; i++) {
		const kind = pick(kinds);
		const letter = String.fromCharCode(97 + int(26));
		switch (kind) {
			case "messageStart": {
				const messageId = `m${id++}`;
				messages.set(messageId, { text: "", type: "text_delta", contentIndex: 0 });
				ops.push({ frame: { type: "message_start", messageId, message: { role: "assistant", content: [] } } });
				break;
			}
			case "messageDelta": {
				if (!messages.size) break;
				const messageId = pick([...messages.keys()]);
				const message = messages.get(messageId)!;
				if (random() < 0.15) {
					message.type = pick(["text_delta", "thinking_delta"]);
					message.contentIndex++;
				}
				const delta = letter.repeat(small());
				message.text += delta;
				const snapshot = assistant(message.text);
				ops.push({
					frame: {
						type: "message_update",
						messageId,
						message: snapshot,
						assistantMessageEvent: {
							type: message.type,
							contentIndex: message.contentIndex,
							delta,
							partial: snapshot,
						},
					},
				});
				break;
			}
			case "messageEnd": {
				if (!messages.size) break;
				const messageId = pick([...messages.keys()]);
				ops.push({ frame: { type: "message_end", messageId, message: assistant(messages.get(messageId)!.text) } });
				messages.delete(messageId);
				break;
			}
			case "subagentStart": {
				const subagent = `s${id++}`;
				subagents.set(subagent, "");
				ops.push({ frame: { type: "subagent_lifecycle", payload: { id: subagent, phase: "start" } } });
				break;
			}
			case "subagentDelta": {
				if (!subagents.size) break;
				const subagent = pick([...subagents.keys()]);
				const delta = letter.repeat(small());
				subagents.set(subagent, subagents.get(subagent) + delta);
				ops.push({
					frame: {
						type: "subagent_event",
						payload: {
							id: subagent,
							event: {
								type: "message_update",
								assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
							},
						},
					},
				});
				break;
			}
			case "subagentEnd": {
				if (!subagents.size) break;
				const subagent = pick([...subagents.keys()]);
				ops.push({
					frame: {
						type: "subagent_event",
						payload: {
							id: subagent,
							event: { type: "message_end", message: assistant(subagents.get(subagent)!) },
						},
					},
				});
				if (random() < 0.5) {
					subagents.delete(subagent);
					ops.push({ frame: { type: "subagent_lifecycle", payload: { id: subagent, phase: "end" } } });
				} else {
					subagents.set(subagent, "");
				}
				break;
			}
			case "subagentToolUpdate": {
				if (!subagents.size) break;
				ops.push({
					frame: {
						type: "subagent_event",
						payload: {
							id: pick([...subagents.keys()]),
							event: {
								type: "tool_execution_update",
								toolCallId: "st",
								partialResult: { content: [{ type: "text", text: letter.repeat(small()) }] },
							},
						},
					},
				});
				break;
			}
			case "subagentProgress": {
				if (!subagents.size) break;
				ops.push({
					frame: {
						type: "subagent_progress",
						payload: { progress: { id: pick([...subagents.keys()]), step: i, note: letter.repeat(small()) } },
					},
				});
				break;
			}
			case "toolStart": {
				const toolCallId = `t${id++}`;
				tools.add(toolCallId);
				ops.push({ frame: { type: "tool_execution_start", toolCallId, toolName: "bash", args: {} } });
				break;
			}
			case "toolUpdate": {
				if (!tools.size) break;
				ops.push({
					frame: {
						type: "tool_execution_update",
						toolCallId: pick([...tools]),
						toolName: "bash",
						partialResult: { content: [{ type: "text", text: letter.repeat(small()) }] },
					},
				});
				break;
			}
			case "toolEnd": {
				if (!tools.size) break;
				const toolCallId = pick([...tools]);
				tools.delete(toolCallId);
				const result = { content: [{ type: "text", text: letter.repeat(large()) }] };
				ops.push({ frame: { type: "tool_execution_end", toolCallId, toolName: "bash", result, isError: false } });
				break;
			}
			case "response":
				ops.push({
					frame: { type: "response", command: "get_state", success: true, data: { blob: letter.repeat(large()) } },
				});
				break;
			case "notice":
				ops.push({ frame: { type: "notice", message: `notice ${i}` } });
				break;
			case "progressBurst": {
				// The reader pauses on a tool's progress, then a must-deliver burst nearly fills the spool.
				if (!tools.size) break;
				const toolCallId = pick([...tools]);
				ops.push(
					{
						frame: {
							type: "tool_execution_update",
							toolCallId,
							toolName: "bash",
							partialResult: { content: [{ type: "text", text: letter.repeat(small()) }] },
						},
					},
					{ frame: { type: "notice", message: `notice ${i}` } },
					{ reader: "step" },
					{ reader: "settle" },
					{ reader: "step" },
					{ reader: "settle" },
				);
				const nearCap = () => Math.floor(cap * (0.5 + random() * 0.4));
				ops.push({
					frame: {
						type: "response",
						command: "get_state",
						success: true,
						data: { blob: letter.repeat(nearCap()) },
					},
				});
				tools.delete(toolCallId);
				const result = { content: [{ type: "text", text: letter.repeat(nearCap()) }] };
				ops.push({ frame: { type: "tool_execution_end", toolCallId, toolName: "bash", result, isError: false } });
				break;
			}
			default:
				ops.push({ reader: kind });
		}
	}
	return { cap, ops };
}

/** Frames the writers may drop while the reader lags; every other frame must be delivered. */
function isDroppable(frame: DecodedFrame): boolean {
	const type = frame.type === "subagent_event" ? frame.payload?.event?.type : frame.type;
	return type === "message_update" || type === "tool_execution_update" || frame.type === "subagent_progress";
}

/**
 * Counts spool reads in flight, so a test can wait until every writer's pump has delivered what the reader accepts:
 * both writers read their spool through `Blob.prototype.bytes`.
 */
function trackSpoolReads(): { settle(): Promise<void> } {
	let reads = 0;
	const bytes = Blob.prototype.bytes;
	spyOn(Blob.prototype, "bytes").mockImplementation(function (this: Blob) {
		reads++;
		return bytes.call(this).finally(() => reads--);
	});
	return {
		async settle() {
			// A completed read resumes its pump one turn later; two quiet turns in a row mean every pump has stopped.
			for (let quiet = 0; quiet < 2;) {
				await Bun.sleep(0);
				quiet = reads ? 0 : quiet + 1;
			}
		},
	};
}

it("delivers every must-deliver frame the pre-PR writer delivered, over random sessions with a lagging reader", async () => {
	spyOn(logger, "warn").mockImplementation(() => {});
	spyOn(logger, "error").mockImplementation(() => {});
	const spoolReads = trackSpoolReads();
	const mismatches: string[] = [];
	for (let seed = 1; seed <= 200; seed++) {
		const { cap, ops } = randomSession(seed);
		const base = manualSink();
		const current = manualSink();
		const baseFailures: Error[] = [];
		const failures: Error[] = [];
		const options = { maxSpoolBytes: cap, closeStallMs: 5000 };
		const baseWriter = new BaseRpcOutputWriter(base.sink, error => baseFailures.push(error), options);
		const writer = new RpcOutputWriter(current.sink, error => failures.push(error), options);
		const baseOutput = baseRpcOutput(baseWriter);
		const output = rpcOutput(writer);
		// The op each writer failed at; `ops.length` for a failure while closing.
		let baseFailedAt = Number.POSITIVE_INFINITY;
		let failedAt = Number.POSITIVE_INFINITY;
		const noteFailures = (index: number) => {
			if (baseFailures.length) baseFailedAt = Math.min(baseFailedAt, index);
			if (failures.length) failedAt = Math.min(failedAt, index);
		};
		try {
			for (const [index, op] of ops.entries()) {
				if ("frame" in op) {
					baseOutput(op.frame);
					output(op.frame);
				} else if (op.reader === "step") {
					base.step();
					current.step();
				} else if (op.reader === "settle") {
					await spoolReads.settle();
				}
				noteFailures(index);
			}
			base.resume();
			current.resume();
			await Promise.all([baseWriter.close().catch(() => {}), writer.close().catch(() => {})]);
			noteFailures(ops.length);
		} finally {
			base.sink.destroy();
			current.sink.destroy();
		}
		if (failedAt < baseFailedAt) {
			mismatches.push(
				`seed ${seed}: failed at op ${failedAt} of ${ops.length}, where the pre-PR writer ${Number.isFinite(baseFailedAt) ? `failed later, at op ${baseFailedAt}` : "delivered everything"}: ${failures[0].message}`,
			);
			continue;
		}
		// Once both fail, what reached the reader depends on which bytes each had in flight when it failed.
		if (failures.length) continue;
		const baseFrames = decodeFrames(base.chunks);
		const currentFrames = decodeFrames(current.chunks);
		const expected = baseFrames.filter(frame => !isDroppable(frame));
		const delivered = currentFrames.filter(frame => !isDroppable(frame));
		const compared = baseFailures.length ? delivered.slice(0, expected.length) : delivered;
		if (!Bun.deepEquals(compared, expected)) {
			const types = (frames: DecodedFrame[]) => frames.map(frame => frame.type).join(",");
			mismatches.push(`seed ${seed}: delivered [${types(delivered)}], pre-PR writer [${types(expected)}]`);
			continue;
		}
		// Clients append streamed increments: the text they rebuild must match the pre-PR writer's.
		if (baseFailures.length) continue;
		const text = deliveredText(currentFrames);
		const baseText = deliveredText(baseFrames);
		if (!Bun.deepEquals(text, baseText)) {
			const streams = [...new Set([...Object.keys(text), ...Object.keys(baseText)])];
			const differing = streams.filter(stream => text[stream] !== baseText[stream]);
			mismatches.push(
				`seed ${seed}: streamed text differs for ${differing.map(stream => `${stream} (${text[stream]?.length ?? 0} vs ${baseText[stream]?.length ?? 0} chars)`).join(", ")}`,
			);
		}
	}
	expect(mismatches).toEqual([]);
});
