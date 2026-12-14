import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { Writable } from "node:stream";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter, streamBarrierOf, streamDeltaOf, streamSnapshotOf } from "../src/modes/rpc/rpc-output";

afterEach(() => {
	mock.restore();
});

interface ToolProgressFrame {
	type: string;
	partialResult?: { content: Array<{ text: string }> };
	payload?: { event: ToolProgressFrame };
}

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
		else writer.write(encode(frame), streamBarrierOf(frame));
	};
}

interface DecodedFrame {
	type: string;
	toolCallId?: string;
	messageId?: string;
	partialResult?: { content: Array<{ text: string }> };
	result?: { content: Array<{ text: string }> };
	payload?: { id?: string; progress?: { id: string; step: number }; event?: DecodedFrame };
	assistantMessageEvent?: { delta: string };
	data?: { seq: number };
	message?: string;
}

/** A sink whose writes all report backpressure and complete only when the test releases them. */
function manualSink() {
	const chunks: Buffer[] = [];
	const callbacks: Array<() => void> = [];
	const state = { autoComplete: false, wrote: Promise.withResolvers<void>() };
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			if (state.autoComplete) callback();
			else callbacks.push(callback);
			state.wrote.resolve();
		},
	});
	const completeAll = () => {
		state.autoComplete = true;
		for (const callback of callbacks.splice(0)) callback();
	};
	return { sink, chunks, callbacks, state, completeAll };
}

function decodeFrames(chunks: Buffer[]): DecodedFrame[] {
	const decoder = new RpcFrameDecoder();
	return Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => decoder.push(JSON.parse(line)))
		.filter(frame => frame !== undefined) as DecodedFrame[];
}

it("delivers a tool's newest held update and its large result behind a large backlog", async () => {
	const { sink, chunks, completeAll } = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error));
	const output = rpcOutput(writer);
	const update = (step: number) => ({
		type: "tool_execution_update",
		toolCallId: "t",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: String(step) }], details: { trace: "u".repeat(200 * 1024) } },
	});
	const result = { content: [{ type: "text", text: "r".repeat(100 * 1024) }] };
	try {
		// The reader has not read this 512 KiB response yet.
		output({ type: "response", command: "get_state", success: true, data: { blob: "b".repeat(512 * 1024) } });
		output({ type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: {} });
		output(update(0));
		output(update(1));
		output({ type: "tool_execution_end", toolCallId: "t", toolName: "bash", result, isError: false });
		completeAll();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	const frames = decodeFrames(chunks);
	expect(frames.map(frame => frame.type)).toEqual([
		"response",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
	]);
	expect(frames[2].partialResult?.content[0].text).toBe("1");
	expect(frames[3].result).toEqual(result);
});

it("keeps a held snapshot replaceable when the reader blocks again while held frames drain", async () => {
	const { sink, chunks, callbacks, state, completeAll } = manualSink();
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error));
	const output = rpcOutput(writer);
	const update = (toolCallId: string, step: number) => ({
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: `${toolCallId}${step}` }] },
	});
	const end = (toolCallId: string) => ({ type: "tool_execution_end", toolCallId, toolName: "bash", isError: false });
	try {
		output({ type: "ready" });
		output(update("A", 0));
		output(update("B", 0));
		// The reader drains, accepts exactly one held frame, then blocks again.
		state.wrote = Promise.withResolvers<void>();
		callbacks.shift()?.();
		await state.wrote.promise;
		output(update("B", 1));
		output(end("B"));
		output(end("A"));
		completeAll();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(decodeFrames(chunks)).toEqual([
		{ type: "ready" },
		update("A", 0),
		update("B", 1),
		end("B"),
		end("A"),
	] as DecodedFrame[]);
});

it("delivers a lossless backlog far past the warning size in order and logs its growth", async () => {
	const warn = spyOn(logger, "warn");
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			setImmediate(callback);
		},
	});
	const failures: Error[] = [];
	const mib = 1024 * 1024;
	const writer = new RpcOutputWriter(sink, error => failures.push(error), {
		warnSpoolBytes: mib,
		segmentBytes: 256 * 1024,
	});
	const output = rpcOutput(writer);
	const frames = Array.from({ length: 64 }, (_, seq) => ({
		type: "response",
		command: "get_state",
		success: true,
		data: { seq, blob: "x".repeat(64 * 1024) },
	}));
	try {
		for (const frame of frames) output(frame);
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(decodeFrames(chunks)).toEqual(frames as DecodedFrame[]);
	const growth = warn.mock.calls.filter(([message]) => message === "RPC output backlog growing");
	// About 4 MiB spooled behind the first frame: one warning per MiB crossed, not one per frame.
	expect(growth.map(([, context]) => Math.floor(Number(context?.unreadBytes) / mib))).toEqual([1, 2, 3]);
});

it("delivers every lossless frame in order through a flood of mixed stream output to a slow reader", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			setImmediate(callback);
		},
	});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), {
		warnSpoolBytes: 1024 * 1024,
		segmentBytes: 512 * 1024,
	});
	const output = rpcOutput(writer);
	const toolTrace = "t".repeat(128 * 1024);
	const subagentTrace = "s".repeat(32 * 1024);
	const resultText = "r".repeat(64 * 1024);
	const responseBlob = "b".repeat(32 * 1024);
	const noticeText = "n".repeat(8 * 1024);
	const lossless: object[] = [];
	const sessionText = new Map<string, string>();
	const subagentTexts = new Map<string, string[]>();
	const newestToolStep = new Map<string, number>();
	const newestProgress = new Map<string, number>();
	let offered = 0;
	let losslessBytes = 0;
	const emit = (frame: object, isLossless: boolean) => {
		const size = JSON.stringify(frame).length;
		offered += size;
		if (isLossless) {
			losslessBytes += size;
			lossless.push(frame);
		}
		output(frame);
	};
	const toolUpdate = (toolCallId: string, step: number, trace: string) => ({
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: String(step) }], details: { trace } },
	});
	const delta = (delta: string) => ({ type: "text_delta", contentIndex: 0, delta });
	const rounds = 160;
	try {
		for (let r = 0; r < rounds; r++) {
			const tools = [0, 1, 2].map(k => `t${k}-${Math.floor(r / 8)}`);
			if (r % 8 === 0) {
				for (const id of tools) emit({ type: "tool_execution_start", toolCallId: id, toolName: "bash" }, true);
			}
			for (const id of tools) {
				newestToolStep.set(id, r);
				emit(toolUpdate(id, r, toolTrace), false);
			}
			const messageId = `m${Math.floor(r / 4)}`;
			for (let d = 0; d < 3; d++) {
				const text = `${r}.${d};`;
				sessionText.set(messageId, (sessionText.get(messageId) ?? "") + text);
				emit({ type: "message_update", messageId, assistantMessageEvent: delta(text) }, false);
			}
			const subagents = [0, 1].map(j => `s${j}-${Math.floor(r / 20)}`);
			for (const id of subagents) {
				newestProgress.set(id, r);
				emit({ type: "subagent_progress", payload: { progress: { id, step: r } } }, false);
				newestToolStep.set(`${id}/st`, r);
				emit({ type: "subagent_event", payload: { id, event: toolUpdate("st", r, subagentTrace) } }, false);
				const texts = subagentTexts.get(id) ?? [""];
				subagentTexts.set(id, texts);
				for (let d = 0; d < 2; d++) {
					const text = `${id}:${r}.${d};`;
					texts[texts.length - 1] += text;
					emit(
						{
							type: "subagent_event",
							payload: { id, event: { type: "message_update", assistantMessageEvent: delta(text) } },
						},
						false,
					);
				}
			}
			emit({ type: "response", command: "get_state", success: true, data: { seq: r, blob: responseBlob } }, true);
			emit({ type: "notice", message: `${r}:${noticeText}` }, true);
			if (r % 4 === 3) emit({ type: "message_end", messageId }, true);
			if (r % 8 === 7) {
				for (const id of tools) {
					const result = { content: [{ type: "text", text: `${id}:${resultText}` }] };
					emit({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result, isError: false }, true);
				}
			}
			for (const id of subagents) {
				if (r % 5 === 4) {
					emit({ type: "subagent_event", payload: { id, event: { type: "message_end" } } }, true);
					subagentTexts.get(id)?.push("");
				}
				if (r % 20 === 19) {
					emit(
						{ type: "subagent_event", payload: { id, event: { type: "tool_execution_end", toolCallId: "st" } } },
						true,
					);
					emit({ type: "subagent_lifecycle", payload: { id, status: "completed" } }, true);
				}
			}
			// Yield to the real sink and spool reads, so the reader drains and blocks again between bursts.
			await Bun.sleep(0);
		}
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(losslessBytes).toBeGreaterThan(8 * 1024 * 1024);
	expect(offered).toBeGreaterThan(64 * 1024 * 1024);

	const frames = decodeFrames(chunks);
	const isStream = (frame: DecodedFrame) =>
		frame.type === "tool_execution_update" ||
		frame.type === "message_update" ||
		frame.type === "subagent_progress" ||
		(frame.type === "subagent_event" &&
			(frame.payload?.event?.type === "tool_execution_update" || frame.payload?.event?.type === "message_update"));
	expect(frames.filter(frame => !isStream(frame))).toEqual(lossless as DecodedFrame[]);

	// Each tool's frames: increasing updates, the newest right before its end, nothing after the end.
	const toolFrames = new Map<string, DecodedFrame[]>();
	for (const frame of frames) {
		const event = frame.type === "subagent_event" ? frame.payload?.event : frame;
		if (event?.type !== "tool_execution_update" && event?.type !== "tool_execution_end") continue;
		const key = frame.type === "subagent_event" ? `${frame.payload?.id}/${event.toolCallId}` : `${event.toolCallId}`;
		toolFrames.set(key, [...(toolFrames.get(key) ?? []), event]);
	}
	expect([...toolFrames.keys()].sort()).toEqual([...newestToolStep.keys()].sort());
	for (const [key, events] of toolFrames) {
		expect(events.at(-1)?.type).toBe("tool_execution_end");
		expect(events.filter(event => event.type === "tool_execution_end")).toHaveLength(1);
		const steps = events.slice(0, -1).map(event => Number(event.partialResult?.content[0].text));
		expect(steps.at(-1)).toBe(newestToolStep.get(key));
		expect(steps.every((step, i) => i === 0 || step > steps[i - 1])).toBe(true);
	}

	// Merged deltas reproduce each message's text, and none follows its end.
	const deliveredSession = new Map<string, string>();
	const deliveredSubagent = new Map<string, string[]>();
	const endedMessages = new Set<string>();
	for (const frame of frames) {
		if (frame.type === "message_update") {
			const id = frame.messageId ?? "";
			expect(endedMessages.has(id)).toBe(false);
			deliveredSession.set(id, (deliveredSession.get(id) ?? "") + frame.assistantMessageEvent?.delta);
		} else if (frame.type === "message_end") {
			endedMessages.add(frame.messageId ?? "");
		} else if (frame.type === "subagent_event" && frame.payload?.id) {
			const texts = deliveredSubagent.get(frame.payload.id) ?? [""];
			deliveredSubagent.set(frame.payload.id, texts);
			if (frame.payload.event?.type === "message_update")
				texts[texts.length - 1] += frame.payload.event.assistantMessageEvent?.delta;
			else if (frame.payload.event?.type === "message_end") texts.push("");
		}
	}
	expect(deliveredSession).toEqual(sessionText);
	expect(deliveredSubagent).toEqual(subagentTexts);

	// Each subagent's newest progress precedes its lifecycle frame, and nothing of it follows.
	for (const [id, step] of newestProgress) {
		const lifecycle = frames.findIndex(frame => frame.type === "subagent_lifecycle" && frame.payload?.id === id);
		const progress = frames.findLastIndex(
			frame => frame.type === "subagent_progress" && frame.payload?.progress?.id === id,
		);
		expect(frames[progress].payload?.progress?.step).toBe(step);
		expect(progress).toBeLessThan(lifecycle);
		expect(frames.findLastIndex(frame => frame.payload?.id === id || frame.payload?.progress?.id === id)).toBe(
			lifecycle,
		);
	}
}, 15_000);

it("keeps serving a reader that drains slower than output arrives, across spool segments", async () => {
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
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { segmentBytes: 2 * block });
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

it("coalesces superseded tool progress snapshots while the reader lags instead of spooling each one", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			void Bun.sleep(1).then(() => callback());
		},
	});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error));
	const output = rpcOutput(writer);
	const trace = "x".repeat(64 * 1024);
	const update = (toolCallId: string, i: number) => ({
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: String(i) }], details: { trace } },
	});
	let closed: Error | undefined;
	try {
		output({ type: "ready" });
		output({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		// About 50 MB of snapshots in one synchronous burst.
		for (let i = 0; i < 400; i++) {
			output(update("c1", i));
			output({ type: "subagent_event", payload: { id: "a", event: update("s1", i) } });
		}
		output({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false });
		closed = await writer.close().then(
			() => undefined,
			(error: Error) => error,
		);
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(closed).toBeUndefined();
	const decoder = new RpcFrameDecoder();
	const frames = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => decoder.push(JSON.parse(line)))
		.filter(frame => frame !== undefined) as ToolProgressFrame[];
	expect(frames[0].type).toBe("ready");
	expect(frames[1].type).toBe("tool_execution_start");
	// The tool's end follows its own updates; the unrelated subagent stream may be written after it.
	expect(frames.findLastIndex(frame => frame.type === "tool_execution_update")).toBeLessThan(
		frames.findIndex(frame => frame.type === "tool_execution_end"),
	);
	const indexOf = (frame: ToolProgressFrame | undefined) => Number(frame?.partialResult?.content[0].text);
	const toolUpdates = frames.filter(frame => frame.type === "tool_execution_update").map(indexOf);
	const subagentUpdates = frames
		.filter(frame => frame.type === "subagent_event")
		.map(frame => indexOf(frame.payload?.event));
	expect(toolUpdates.at(-1)).toBe(399);
	expect(subagentUpdates.at(-1)).toBe(399);
	expect(toolUpdates.every((index, i) => i === 0 || index > toolUpdates[i - 1])).toBe(true);
	expect(toolUpdates.length).toBeLessThan(400);
});

it("keeps a tool's snapshots held across unrelated frames and writes the newest before its result", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			void Bun.sleep(1).then(() => callback());
		},
	});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error));
	const output = rpcOutput(writer);
	const trace = "x".repeat(64 * 1024);
	const progress = (i: number) => ({
		type: "subagent_progress",
		payload: { index: 0, agent: "task", agentSource: "bundled", task: "t", progress: { id: "b", step: i } },
	});
	const result = { content: [{ type: "text", text: "done" }], details: { trace: "final" } };
	let closed: Error | undefined;
	try {
		output({ type: "ready" });
		output({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		// About 26 MB of snapshots, each followed by frames of other streams.
		for (let i = 0; i < 400; i++) {
			output({
				type: "tool_execution_update",
				toolCallId: "c1",
				toolName: "bash",
				partialResult: { content: [{ type: "text", text: String(i) }], details: { trace } },
			});
			output(progress(i));
			output({ type: "response", command: "get_state", success: true, data: { i } });
		}
		output({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result, isError: false });
		closed = await writer.close().then(
			() => undefined,
			(error: Error) => error,
		);
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(closed).toBeUndefined();
	const decoder = new RpcFrameDecoder();
	const frames = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => decoder.push(JSON.parse(line)))
		.filter(frame => frame !== undefined) as Array<ToolProgressFrame & { toolCallId?: string; result?: object }>;
	const end = frames.findIndex(frame => frame.type === "tool_execution_end");
	expect(frames[end].result).toEqual(result);
	const lastUpdate = frames.findLastIndex(frame => frame.type === "tool_execution_update");
	expect(frames[lastUpdate].partialResult?.content[0].text).toBe("399");
	expect(lastUpdate).toBeLessThan(end);
	expect(frames.filter(frame => frame.type === "response")).toHaveLength(400);
});

it("coalesces a subagent's progress while the reader lags and writes the latest before its lifecycle end", async () => {
	const chunks: Buffer[] = [];
	// Every write reports backpressure and completes only after the synchronous event burst below.
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			queueMicrotask(() => callback());
		},
	});
	const writer = new RpcOutputWriter(sink, error => {
		throw error;
	});
	const output = rpcOutput(writer);
	const progress = (id: string, step: number) => ({
		type: "subagent_progress",
		payload: { index: 0, agent: "task", agentSource: "bundled", task: "t", progress: { id, step } },
	});
	const lifecycle = { type: "subagent_lifecycle", payload: { id: "a", status: "completed", index: 0 } };
	output({ type: "ready" });
	for (let step = 0; step < 50; step++) {
		output(progress("a", step));
		output({ type: "response", command: "get_state", success: true });
	}
	output(lifecycle);
	await writer.close();

	const frames = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(frames.filter(frame => frame.type === "subagent_progress")).toEqual([progress("a", 49)]);
	expect(frames.slice(-2)).toEqual([progress("a", 49), lifecycle]);
});

it("writes a held stream before its own end frame even when frames of other streams came in between", async () => {
	const chunks: Buffer[] = [];
	// Every write reports backpressure and completes only after the synchronous event burst below.
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			queueMicrotask(() => callback());
		},
	});
	const writer = new RpcOutputWriter(sink, error => {
		throw error;
	});
	const output = rpcOutput(writer);
	const subagentTool = (type: string, step: number) => ({
		type: "subagent_event",
		payload: { id: "a", event: { type, toolCallId: "s1", toolName: "bash", partialResult: { step } } },
	});
	const messageUpdate = (text: string, delta: string) => ({
		type: "message_update",
		messageId: "m1",
		message: { role: "assistant", content: [{ type: "text", text }] },
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
	});
	const response = { type: "response", command: "get_state", success: true };
	const messageEnd = { type: "message_end", messageId: "m1", message: { role: "assistant" } };
	output({ type: "ready" });
	let text = "";
	for (let step = 0; step < 3; step++) {
		text += String(step);
		output(subagentTool("tool_execution_update", step));
		output(messageUpdate(text, String(step)));
	}
	output(response);
	output(subagentTool("tool_execution_end", 3));
	output(response);
	output(messageEnd);
	await writer.close();

	const frames = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(frames).toEqual([
		{ type: "ready" },
		response,
		subagentTool("tool_execution_update", 2),
		subagentTool("tool_execution_end", 3),
		response,
		messageUpdate("012", "012"),
		messageEnd,
	]);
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
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			setTimeout(callback, 10);
		},
	});
	const failures: Error[] = [];
	// Real timers: the deadline under test is the writer's own timer, raced against real file reads.
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { closeStallMs: 100 });
	// Lines over the 64 KiB read block: every one takes at least one separate write.
	const lines = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(70 * 1024)}\n`);
	try {
		writer.write(lines);
		await writer.close();
		expect(Buffer.concat(chunks).toString()).toBe(lines.join(""));
		expect(failures).toEqual([]);
	} finally {
		sink.destroy();
	}
});
