/**
 * Contract: the model-call log stores each large JSON piece once in `model-calls.pieces`
 * and `readModelCallLog` rebuilds the exact lines the journal serialized, while logs
 * written before pieces existed read back unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendModelCallRecord,
	encodeModelCallRow,
	ModelCallPieceMissingError,
	ModelCallPieceReader,
	modelCallPiecesPath,
	readModelCallLog,
} from "@oh-my-pi/pi-coding-agent/session/model-call-pieces";

let dir: string;
let log: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "model-call-pieces-"));
	log = path.join(dir, "session", "model-calls.ndjson");
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const SYSTEM_PROMPT = "You are omp, a coding agent. Follow the repository rules exactly. 🚀 ".repeat(120);

const TOOLS = [
	{
		name: "read",
		description: "Read a file or directory from the workspace. ".repeat(20),
		parameters: {
			$defs: { path: { type: "string", description: "Workspace-relative path" } },
			type: "object",
			properties: { path: { $ref: "#/$defs/path" }, limit: { type: "integer", minimum: 1 } },
			required: ["path"],
		},
	},
	{
		name: "bash",
		description: "Run a shell command. ".repeat(30),
		parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
	},
];

const MESSAGES: unknown[] = [
	{ role: "user", content: `Fix the parser bug ✨ ${"in the tokenizer ".repeat(40)}`, timestamp: 1 },
	{
		role: "assistant",
		content: [
			{ type: "text", text: "Looking at the tokenizer first. ".repeat(30) },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/a.ts", big: 1e21, small: 0.1 } },
		],
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "call_1",
		// A lone surrogate survives JSON.stringify as an escape; integer-like keys reorder; `__proto__` is an own key.
		content: [{ type: "text", text: `lone \ud800 surrogate ${"source line\n".repeat(60)}` }],
		details: JSON.parse('{"__proto__":{"polluted":true},"b":1,"10":2,"a":3,"2":4}'),
		timestamp: 3,
	},
	{ role: "user", content: `Now add a test. ${"Cover the edge case. ".repeat(40)}`, timestamp: 4 },
];

/** Request rows the way the journal serializes them: each call repeats the prompt, tools and history. */
function requestRows(): string[] {
	return MESSAGES.map((_message, index) =>
		JSON.stringify({
			version: 2,
			key: `key-${index}`,
			requestId: `req-${index}`,
			phase: "request",
			model: { provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages" },
			context: { systemPrompt: [SYSTEM_PROMPT], messages: MESSAGES.slice(0, index + 1), tools: TOOLS },
		}),
	);
}

describe("model-call pieces", () => {
	it("rebuilds recorded calls byte for byte while storing shared pieces once", async () => {
		const rows = [
			...requestRows(),
			JSON.stringify({ version: 2, key: "small", phase: "payload", payload: { body: "p" } }),
			// Not reproducible by re-serializing (spacing, key order): must be stored as written.
			`{"key": "spaced", "order": {"b": 1, "1": 2}, "pad": "${"x".repeat(600)}"}`,
		];
		for (const row of rows) await appendModelCallRecord(log, row);

		expect(await Array.fromAsync(readModelCallLog(log))).toEqual(rows);
		const rawBytes = rows.reduce((total, row) => total + Buffer.byteLength(row) + 1, 0);
		const piecesText = await Bun.file(modelCallPiecesPath(log)).text();
		const storedBytes = Bun.file(log).size + Buffer.byteLength(piecesText);
		expect(storedBytes).toBeLessThan(rawBytes / 2);
		expect(piecesText.split(JSON.stringify(SYSTEM_PROMPT))).toHaveLength(2);
		expect(await Bun.file(log).text()).not.toContain(JSON.stringify(SYSTEM_PROMPT));
	});

	it("reads a log written without pieces exactly as stored", async () => {
		const lines = [
			JSON.stringify({ version: 2, key: "old", context: { systemPrompt: [SYSTEM_PROMPT] } }),
			'{"version":2,"key":"tiny"}',
		];
		await Bun.write(log, `${lines.join("\n")}\n`);

		expect(await Array.fromAsync(readModelCallLog(log))).toEqual(lines);
	});

	it("keeps rows whose own data looks like a reference unchanged", async () => {
		const row = JSON.stringify({ key: "nul", data: { "\u0000": "not a piece" }, pad: "y".repeat(800) });
		await appendModelCallRecord(log, row);

		expect(await Bun.file(log).text()).toBe(`${row}\n`);
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual([row]);
	});

	it("passes an unencoded row through even when its data is shaped like a reference", async () => {
		const row = JSON.stringify({ key: "literal", data: { "\u0000": "0123456789abcdef0123456789abcdef" } });
		await Bun.write(log, `${row}\n`);

		expect(await Array.fromAsync(readModelCallLog(log))).toEqual([row]);
	});

	it("reports rows whose pieces are gone and keeps reading the rest", async () => {
		const [big] = requestRows() as [string];
		const small = '{"version":2,"key":"after"}';
		await appendModelCallRecord(log, big);
		await appendModelCallRecord(log, small);
		await fs.rm(modelCallPiecesPath(log));

		await expect(Array.fromAsync(readModelCallLog(log))).rejects.toBeInstanceOf(ModelCallPieceMissingError);
		const missing: string[] = [];
		const lines = await Array.fromAsync(readModelCallLog(log, { onUnreadable: error => missing.push(error.hash) }));
		expect(lines).toEqual([small]);
		expect(missing).toHaveLength(1);
	});

	it("ignores a torn piece line left by a crash and rewrites the piece", async () => {
		const [row] = requestRows() as [string];
		const [[hash, piece]] = [...encodeModelCallRow(row).pieces] as [[string, string]];
		await Bun.write(modelCallPiecesPath(log), `${hash} ${piece.slice(0, piece.length >> 1)}`);
		await appendModelCallRecord(log, row);

		expect(await Array.fromAsync(readModelCallLog(log))).toEqual([row]);
	});

	it("rewrites pieces when the pieces file is deleted between appends", async () => {
		const [first, second] = requestRows() as [string, string];
		await appendModelCallRecord(log, first);
		await fs.rm(modelCallPiecesPath(log));
		await appendModelCallRecord(log, second);

		const lines = await Array.fromAsync(readModelCallLog(log, { onUnreadable: () => {} }));
		expect(lines).toEqual([second]);
	});

	it("counts a complete piece a crash left without its newline instead of storing it again", async () => {
		const [row] = requestRows() as [string];
		const [[hash, piece]] = [...encodeModelCallRow(row).pieces] as [[string, string]];
		await Bun.write(modelCallPiecesPath(log), `${hash} ${piece}`);
		await appendModelCallRecord(log, row);

		const lines = (await Bun.file(modelCallPiecesPath(log)).text()).split("\n");
		expect(lines.filter(line => line.startsWith(`${hash} `))).toHaveLength(1);
		expect(await Array.fromAsync(readModelCallLog(log))).toEqual([row]);
	});

	it("expands rows appended after a reader opened", async () => {
		const [first, second] = requestRows() as [string, string];
		await appendModelCallRecord(log, first);
		const reader = await ModelCallPieceReader.open(log);
		try {
			await appendModelCallRecord(log, second);
			const stored = (await Bun.file(log).text()).split("\n")[1]!;
			expect(stored).not.toBe(second);
			expect(await reader.expand(stored)).toBe(second);
		} finally {
			reader.close();
		}
	});

	it("indexes a piece whose line was still being written when the reader scanned", async () => {
		const [row] = requestRows() as [string];
		const { row: stored, pieces } = encodeModelCallRow(row);
		const piecesBytes = Buffer.from([...pieces].map(([hash, piece]) => `${hash} ${piece}\n`).join(""));
		const cut = piecesBytes.length - 10;
		await Bun.write(modelCallPiecesPath(log), piecesBytes.subarray(0, cut));
		await Bun.write(log, `${stored}\n`);
		const reader = await ModelCallPieceReader.open(log);
		try {
			await fs.appendFile(modelCallPiecesPath(log), piecesBytes.subarray(cut));
			expect(await reader.expand(stored)).toBe(row);
		} finally {
			reader.close();
		}
	});
});
