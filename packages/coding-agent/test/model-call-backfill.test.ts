/**
 * Contract: `backfillModelCallLog` rewrites an old model-call log into the store-once format
 * only when the rewrite rebuilds exactly the original lines, and never touches the originals
 * on a dry run, a concurrent write, or a rebuild mismatch.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { backfillModelCallLog } from "@oh-my-pi/pi-coding-agent/session/model-call-backfill";
import {
	appendModelCallRecord,
	ENCODED_ROW_MARKER,
	modelCallPiecesPath,
	readModelCallLog,
	tryLockModelCallLog,
} from "@oh-my-pi/pi-coding-agent/session/model-call-pieces";

let dir: string;
let log: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "model-call-backfill-"));
	log = path.join(dir, "session", "model-calls.ndjson");
	await fs.mkdir(path.dirname(log), { recursive: true });
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const SYSTEM_PROMPT = "You are omp, a coding agent. Follow the repository rules exactly. 🚀 ".repeat(120);
const TOOLS = [
	{ name: "read", description: "Read a file or directory from the workspace. ".repeat(20) },
	{ name: "bash", description: "Run a shell command. ".repeat(30) },
];
const MESSAGES: unknown[] = [
	{ role: "user", content: `Fix the parser bug ✨ ${"in the tokenizer ".repeat(40)}`, timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "Looking at the tokenizer first. ".repeat(30) }] },
	{ role: "user", content: `Now add a test. ${"Cover the edge case. ".repeat(40)}`, timestamp: 4 },
];

/** Request rows the way the journal serializes them: each call repeats the prompt, tools and history. */
function requestRows(label: string): string[] {
	return MESSAGES.map((_message, index) =>
		JSON.stringify({
			version: 2,
			key: `${label}-${index}`,
			phase: "request",
			context: { systemPrompt: [SYSTEM_PROMPT], messages: MESSAGES.slice(0, index + 1), tools: TOOLS },
		}),
	);
}

async function scratchDirs(): Promise<string[]> {
	return (await fs.readdir(path.dirname(log))).filter(name => name.startsWith(".model-calls-backfill-"));
}

async function snapshot(file: string): Promise<{ bytes: string; mtimeMs: number } | null> {
	try {
		return { bytes: await Bun.file(file).text(), mtimeMs: (await fs.stat(file)).mtimeMs };
	} catch {
		return null;
	}
}

describe("backfillModelCallLog", () => {
	it("converts an old-format log into a smaller one that reads back identically", async () => {
		const rows = [...requestRows("old"), '{"version":2,"key":"tiny"}'];
		await Bun.write(log, `${rows.join("\n")}\n`);
		const before = Bun.file(log).size;

		const result = await backfillModelCallLog(log, { apply: true });

		expect(result).toMatchObject({ status: "converted", rows: 4, encodedRows: 3, logBytesBefore: before });
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual(rows);
		expect(Bun.file(log).size).toBeLessThan(before);
		expect(result.logBytesAfter).toBe(Bun.file(log).size);
		expect(result.piecesBytesAfter).toBe(Bun.file(modelCallPiecesPath(log)).size);
		expect((await Bun.file(log).text()).endsWith("\n")).toBe(true);
		expect(await scratchDirs()).toEqual([]);
	});

	it("a dry run reports the sizes after conversion without touching the files", async () => {
		await Bun.write(log, `${requestRows("dry").join("\n")}\n`);
		const before = await snapshot(log);

		const result = await backfillModelCallLog(log, { apply: false });

		expect(result.status).toBe("would-convert");
		expect(result.logBytesAfter).toBeLessThan(result.logBytesBefore);
		expect(result.piecesBytesAfter).toBeGreaterThan(0);
		expect(await snapshot(log)).toEqual(before);
		expect(await snapshot(modelCallPiecesPath(log))).toBeNull();
		expect(await scratchDirs()).toEqual([]);
	});

	it("converts a mixed log without duplicating its existing pieces", async () => {
		const marked = requestRows("new");
		for (const row of marked) await appendModelCallRecord(log, row);
		// Old-format rows appended after: the system prompt and tools are already stored as pieces.
		const old = requestRows("old");
		await fs.appendFile(log, `${old.join("\n")}\n`);
		const rows = [...marked, ...old];

		const result = await backfillModelCallLog(log, { apply: true });

		expect(result).toMatchObject({ status: "converted", rows: 6, encodedRows: 6 });
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual(rows);
		const hashes = (await Bun.file(modelCallPiecesPath(log)).text())
			.split("\n")
			.filter(Boolean)
			.map(line => line.slice(0, 32));
		expect(new Set(hashes).size).toBe(hashes.length);
	});

	it("keeps a missing final newline", async () => {
		const rows = requestRows("tail");
		await Bun.write(log, rows.join("\n"));

		const result = await backfillModelCallLog(log, { apply: true });

		expect(result.status).toBe("converted");
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual(rows);
		expect((await Bun.file(log).text()).endsWith("\n")).toBe(false);
	});

	it("leaves the originals alone when the log changes before the swap", async () => {
		await Bun.write(log, `${requestRows("live").join("\n")}\n`);
		const late = '{"version":2,"key":"late"}\n';

		const result = await backfillModelCallLog(log, {
			apply: true,
			beforeSwap: () => fs.appendFile(log, late),
		});

		expect(result.status).toBe("changed-during-run");
		expect(await Bun.file(log).text()).toBe(`${requestRows("live").join("\n")}\n${late}`);
		expect(await snapshot(modelCallPiecesPath(log))).toBeNull();
		expect(await scratchDirs()).toEqual([]);
	});

	it("replaces nothing when keeping the originals fails, and surfaces the error", async () => {
		const [first, ...rest] = requestRows("keep");
		await appendModelCallRecord(log, first!);
		await fs.appendFile(log, `${rest.join("\n")}\n`);
		const pieces = modelCallPiecesPath(log);
		const [logBefore, piecesBefore] = await Promise.all([Bun.file(log).bytes(), Bun.file(pieces).bytes()]);
		const kept: Array<[string, string | null]> = [];

		const run = backfillModelCallLog(log, {
			apply: true,
			keepOriginal: async (logFile, piecesFile) => {
				kept.push([logFile, piecesFile]);
				throw new Error("keep dir full");
			},
		});

		await expect(run).rejects.toThrow("keep dir full");
		expect(kept).toEqual([[log, pieces]]);
		expect(await Bun.file(log).bytes()).toEqual(logBefore);
		expect(await Bun.file(pieces).bytes()).toEqual(piecesBefore);
		expect(await scratchDirs()).toEqual([]);
	});

	it("does not keep originals when the log changes before the swap", async () => {
		await Bun.write(log, `${requestRows("racing").join("\n")}\n`);
		const kept: string[] = [];

		const result = await backfillModelCallLog(log, {
			apply: true,
			beforeSwap: () => fs.appendFile(log, '{"version":2,"key":"late"}\n'),
			keepOriginal: async logFile => {
				kept.push(logFile);
			},
		});

		expect(result.status).toBe("changed-during-run");
		expect(kept).toEqual([]);
	});

	it("leaves the originals alone when the log is rewritten in place to the same size and mtime", async () => {
		const original = `${requestRows("same").join("\n")}\n`;
		await Bun.write(log, original);
		// A whole-millisecond mtime, so utimes can restore it exactly.
		const mtime = new Date(1_700_000_000_000);
		await fs.utimes(log, mtime, mtime);
		const rewritten = original.replace("same-0", "SAME-0");

		const result = await backfillModelCallLog(log, {
			apply: true,
			beforeSwap: async () => {
				const before = await fs.stat(log, { bigint: true });
				const handle = await fs.open(log, "r+");
				try {
					await handle.write(rewritten, 0);
				} finally {
					await handle.close();
				}
				await fs.utimes(log, mtime, mtime);
				const after = await fs.stat(log, { bigint: true });
				expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
			},
		});

		expect(result.status).toBe("changed-during-run");
		expect(await Bun.file(log).text()).toBe(rewritten);
		expect(await snapshot(modelCallPiecesPath(log))).toBeNull();
		expect(await scratchDirs()).toEqual([]);
	});

	it("keys the log's write lock on its real path, so a symlinked root contends with the real one", async () => {
		const link = path.join(dir, "link");
		await fs.symlink(dir, link);
		const viaLink = path.join(link, "session", "model-calls.ndjson");
		const lock = await tryLockModelCallLog(log);
		expect(lock).not.toBeNull();
		let appended = false;
		let pending: Promise<void>;
		try {
			expect(await tryLockModelCallLog(viaLink)).toBeNull();
			pending = appendModelCallRecord(viaLink, '{"version":2,"key":"waits"}').then(() => {
				appended = true;
			});
			// Real delay: the writer retries the OS lock on the platform clock, and staying blocked has no event to await.
			await Bun.sleep(50);
			expect(appended).toBe(false);
		} finally {
			lock!.release();
		}
		await pending;
		expect(await Bun.file(log).text()).toBe('{"version":2,"key":"waits"}\n');
	});

	it("reports a mismatch and leaves the log alone when a marked row's piece is missing", async () => {
		const broken = `${ENCODED_ROW_MARKER}{"key":"broken","data":{"\\u0000":"0123456789abcdef0123456789abcdef"}}`;
		await Bun.write(log, `${[...requestRows("ok"), broken].join("\n")}\n`);
		const before = await snapshot(log);

		const result = await backfillModelCallLog(log, { apply: true });

		expect(result).toMatchObject({ status: "mismatch", mismatchRow: 3 });
		expect(await snapshot(log)).toEqual(before);
		expect(await snapshot(modelCallPiecesPath(log))).toBeNull();
		expect(await scratchDirs()).toEqual([]);
	});

	it("lets a writer whose piece cache predates the swap append rows that read back", async () => {
		const [first, ...rest] = requestRows("warm");
		// Warm the writer's piece cache on the pre-swap pieces file, then add old-format rows.
		await appendModelCallRecord(log, first!);
		await fs.appendFile(log, `${rest.join("\n")}\n`);
		const late = JSON.stringify({
			version: 2,
			key: "late",
			context: { systemPrompt: [SYSTEM_PROMPT], note: "fresh piece ".repeat(80) },
		});

		const result = await backfillModelCallLog(log, { apply: true });
		await appendModelCallRecord(log, late);

		expect(result.status).toBe("converted");
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual([first, ...rest, late]);
		expect(
			(await Bun.file(log).text())
				.split("\n")
				.filter(Boolean)
				.every(row => row.startsWith("~")),
		).toBe(true);
	});

	it("copies a row that starts with a byte-order mark byte for byte", async () => {
		const [plain, ...others] = requestRows("bom");
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		await Bun.write(log, Buffer.concat([bom, Buffer.from(`${plain}\n${others.join("\n")}\n`)]));

		const result = await backfillModelCallLog(log, { apply: true });

		expect(result).toMatchObject({ status: "converted", rows: 3, encodedRows: 2 });
		const stored = Buffer.from(await Bun.file(log).arrayBuffer());
		expect(stored.subarray(0, bom.length + Buffer.byteLength(plain!) + 1)).toEqual(
			Buffer.concat([bom, Buffer.from(`${plain}\n`)]),
		);
	});
});
