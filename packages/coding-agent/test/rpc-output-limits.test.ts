import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import { Writable } from "node:stream";
import { TempDir } from "@oh-my-pi/pi-utils";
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

it("coalesces superseded tool progress snapshots while the reader lags instead of overflowing the spool", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			void Bun.sleep(1).then(() => callback());
		},
	});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 1024 * 1024 });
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
		// About 50 MB of snapshots in one synchronous burst, far over the 1 MiB spool limit.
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

it("keeps a tool's snapshots held across unrelated frames so the spool does not overflow before its result", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			void Bun.sleep(1).then(() => callback());
		},
	});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error), { maxSpoolBytes: 1024 * 1024 });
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
		// About 26 MB of snapshots, each followed by frames of other streams, far over the 1 MiB spool limit.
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
