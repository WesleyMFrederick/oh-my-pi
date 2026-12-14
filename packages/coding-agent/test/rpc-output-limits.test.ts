import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import { Writable } from "node:stream";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter, streamDeltaOf, streamSnapshotOf } from "../src/modes/rpc/rpc-output";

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

interface DecodedFrame {
	type: string;
	toolCallId?: string;
	result?: { content: Array<{ text: string }> };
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

function decodeFrames(chunks: Buffer[]): DecodedFrame[] {
	const decoder = new RpcFrameDecoder();
	return Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => decoder.push(JSON.parse(line)))
		.filter(frame => frame !== undefined) as DecodedFrame[];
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

it("drops a tool's held progress at its end instead of spooling it past the limit behind a large response", async () => {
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

it("drops a held text delta at its barrier instead of failing the output when the spool is nearly full", async () => {
	const { sink, chunks, resume, step, written } = manualSink();
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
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
		output({ type: "notice", message: "still working" });
		step();
		await written('"type":"notice"');
		output({ type: "response", command: "get_state", success: true, data: { blob: "b".repeat(214 * 1024) } });
		output({ type: "message_end", messageId: "m", message });
		output({ type: "tool_execution_end", toolCallId: "T", toolName: "bash", result, isError: false });
		expect(failures).toEqual([]);
		resume();
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	expect(warn).toHaveBeenCalledWith(
		"RPC output dropped a held stream frame at the spool limit",
		expect.objectContaining({ type: "message_update" }),
	);
	const frames = decodeFrames(chunks);
	expect(frames.map(frame => frame.type)).toEqual([
		"ready",
		"message_start",
		"notice",
		"response",
		"message_end",
		"tool_execution_end",
	]);
	expect(frames[5].result).toEqual(result);
});

it("counts a held subagent delta under subagent_event:message_update in the spool-limit log", async () => {
	const { sink } = manualSink();
	const error = spyOn(logger, "error").mockImplementation(() => {});
	const failures: Error[] = [];
	const writer = new RpcOutputWriter(sink, failure => failures.push(failure), { maxSpoolBytes: 64 * 1024 });
	const output = rpcOutput(writer);
	const text = "s".repeat(1024);
	try {
		// The reader has stopped: everything after this frame waits.
		output({ type: "ready" });
		output({
			type: "subagent_event",
			payload: {
				id: "S",
				event: {
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
				},
			},
		});
		// The subagent message's end writes its held delta to the spool first.
		output({
			type: "subagent_event",
			payload: {
				id: "S",
				event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
			},
		});
		output({ type: "response", command: "get_state", success: true, data: { blob: "b".repeat(128 * 1024) } });
		expect(failures).toHaveLength(1);
		await expect(writer.close()).rejects.toThrow("spool limit");
	} finally {
		sink.destroy();
	}
	const call = error.mock.calls.find(([message]) => message === "RPC output spool limit exceeded");
	const context = call?.[1] as { appendedBytesByType: Record<string, number> } | undefined;
	expect(context?.appendedBytesByType["subagent_event:message_update"]).toBeGreaterThan(0);
	expect(context?.appendedBytesByType).not.toHaveProperty("message_update");
});

it("keeps a flood of tool and subagent progress off the spool while the reader is stopped", async () => {
	const { sink, chunks, resume, written } = manualSink();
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
		// Close drops held snapshots: let the drain deliver them first. A failed output delivers nothing more.
		if (failures.length === 0) await written('{"type":"subagent_event"');
		await writer.close();
	} finally {
		sink.destroy();
	}
	expect(failures).toEqual([]);
	const delivered = chunks.reduce((total, chunk) => total + chunk.length, 0);
	expect(offered).toBeGreaterThan(1024 * 1024 * 1024);
	expect(delivered).toBeLessThan(4 * 1024 * 1024);
	const frames = decodeFrames(chunks);
	expect(frames.filter(frame => frame.type === "tool_execution_update")).toEqual([]);
	expect(
		frames
			.filter(frame => frame.type === "notice" || frame.type === "tool_execution_end")
			.map(frame => frame.message ?? frame.type),
	).toEqual([...notices, "tool_execution_end"]);
	expect(frames.find(frame => frame.type === "tool_execution_end")?.result).toEqual(result);
	// S never ended: its newest progress and newest tool update arrive once, after the backlog drains.
	expect(frames.slice(-2)).toEqual([
		{ type: "subagent_progress", payload: { progress: { id: "S", step: 9990 } } },
		{ type: "subagent_event", payload: { id: "S", event: toolUpdate("st", 9990) } },
	] as DecodedFrame[]);
	expect(frames.filter(frame => frame.type.startsWith("subagent_"))).toHaveLength(2);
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
