import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as vm from "node:vm";
import { Element } from "@oh-my-pi/pi-utils/dom";
import type { SessionEntry } from "../src/session/session-entries";
import type { SubSession } from "../src/session/sub-sessions";
import { messageEntry, type RenderedViewer, renderExportViewer } from "./helpers/codingagen-18";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
let lastScrolledId: string | null = null;

beforeEach(() => {
	lastScrolledId = null;
	Object.defineProperty(Element.prototype, "scrollIntoView", {
		value(this: Element) {
			lastScrolledId = this.id || null;
		},
		configurable: true,
	});
});

afterEach(() => {
	if (originalScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
	else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

interface AssistantBlock {
	type: "text" | "thinking" | "image" | "toolCall";
	text?: string;
	thinking?: string;
	mimeType?: string;
	data?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

const text = (text: string): AssistantBlock => ({ type: "text", text });
const call = (id: string, name: string, args: Record<string, unknown>): AssistantBlock => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function openTextDisclosures(rendered: RenderedViewer): void {
	vm.runInContext(
		`document.querySelectorAll('details[data-model-text]').forEach(details => {
		details.open = true;
		details.dispatchEvent(new window.Event('toggle', { bubbles: true }));
	})`,
		rendered.context,
	);
}

/** Renders one assistant message; tool results chain after it (newest last, or reversed) when requested. */
function renderAssistant(
	content: AssistantBlock[],
	{
		stopReason = "stop",
		results = false,
		reversed = false,
	}: { stopReason?: string; results?: boolean; reversed?: boolean } = {},
): RenderedViewer {
	const calls = content.filter(block => block.type === "toolCall");
	const resultId = (index: number) => `result-${calls[index]!.id}`;
	const resultEntries = calls.map((block, index) => {
		const parentIndex = reversed ? index + 1 : index - 1;
		const parentId = parentIndex < 0 || parentIndex >= calls.length ? "assistant-1" : resultId(parentIndex);
		const message = {
			role: "toolResult",
			toolCallId: block.id,
			toolName: block.name,
			content: [{ type: "text", text: `${block.name} result` }],
			isError: false,
		};
		return messageEntry(resultId(index), parentId, message, index + 2);
	});
	const assistant = messageEntry("assistant-1", null, { role: "assistant", content, stopReason }, 1);
	if (!results) return renderExportViewer([assistant], "assistant-1", { immediateTimers: true });
	return renderExportViewer([assistant, ...resultEntries], resultId(reversed ? 0 : calls.length - 1), {
		immediateTimers: true,
	});
}

function toolName(element: Element, context: vm.Context): string {
	const key = element.getAttribute("data-key")!;
	const payload = vm.runInContext(`globalThis.__OMP_TOOL_VIEW_DATA.get(${JSON.stringify(key)})`, context) as {
		name: string;
	};
	return payload.name;
}

function renderedBlockOrder({ document, context }: RenderedViewer): string[] {
	const order: string[] = [];
	for (const child of Array.from(document.querySelector(".assistant-message")!.children)) {
		if (child.classList.contains("assistant-text") || child.classList.contains("error-text")) {
			order.push(child.textContent?.trim() ?? "");
		} else if (child.classList.contains("thinking-block")) {
			order.push(child.querySelector(".thinking-text")?.textContent?.trim() ?? "");
		} else if (child.classList.contains("message-images")) {
			order.push("image");
		} else if (child.tagName.toLowerCase() === "omp-tool-view") {
			order.push(toolName(child, context));
		}
	}
	return order;
}

const sidebar = ({ document }: RenderedViewer) =>
	Array.from(document.querySelectorAll("#tree-container .tree-content")).map(node => node.textContent?.trim() ?? "");
const rows = ({ document }: RenderedViewer) => Array.from(document.querySelectorAll("#tree-container .tree-node"));
const inPath = (rendered: RenderedViewer) => rows(rendered).map(row => row.classList.contains("in-path"));
const treeStatus = ({ document }: RenderedViewer) => document.getElementById("tree-status")?.textContent;

const INTERLEAVED: AssistantBlock[] = [
	text("before-read"),
	call("tool-1", "read", { path: "README.md" }),
	text("between-tools"),
	call("tool-2", "task", { agent: "ExploreCompletion", prompt: "Inspect completion handling" }),
	{ type: "thinking", thinking: "thinking-after-task" },
	{ type: "image", mimeType: "image/png", data: "aa" },
	text("final-answer"),
];

describe("HTML export assistant content ordering", () => {
	test("switches nested transcripts without leaking entries or cached cards with the same IDs", () => {
		const transcript = (label: string) =>
			[
				messageEntry("shared-entry", null, { role: "user", content: label }, 1),
				messageEntry(
					"answer",
					"shared-entry",
					{
						role: "assistant",
						content: [{ type: "text", text: `${label} response` }],
						model: "test-model",
						provider: "test",
						api: "openai-completions",
						stopReason: "stop",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
					2,
				),
			] as SessionEntry[];
		const sub = (key: string, parent: string | null): SubSession => ({
			agentId: key.split("/").at(-1)!,
			parent,
			header: null,
			entries: transcript(key),
			leafId: "answer",
			aborted: false,
			malformedRecords: 0,
		});
		const rendered = renderExportViewer(transcript("Main"), "answer", {
			subSessions: { Alpha: sub("Alpha", null), "Alpha/Child": sub("Alpha/Child", "Alpha") },
			immediateTimers: true,
		});
		const { document } = rendered;
		for (const [key, label] of [
			["Alpha", "Alpha"],
			["Alpha/Child", "Alpha/Child"],
			["", "Main"],
		]) {
			document.querySelector(`.session-link[data-session="${key}"]`)!.click();
			expect(document.querySelector("#messages .assistant-text")?.textContent?.trim()).toBe(`${label} response`);
			expect(sidebar(rendered)).toEqual([`user: ${label}`, `assistant: ${label} response`]);
			expect(document.querySelector('.session-link[aria-current="page"]')?.getAttribute("data-session")).toBe(key);
			rows(rendered)[0]!.click();
			expect(lastScrolledId).toBe("entry-shared-entry");
		}
	});

	test("preserves interleaved text, tool calls, thinking, images, and the terminal stop reason", () => {
		expect(renderedBlockOrder(renderAssistant(INTERLEAVED, { stopReason: "aborted" }))).toEqual([
			"before-read",
			"read",
			"between-tools",
			"task",
			"thinking-after-task",
			"image",
			"final-answer",
			"Aborted",
		]);
	});

	test("projects interleaved assistant blocks into pi-style sidebar timeline rows", () => {
		const rendered = renderAssistant(INTERLEAVED, { results: true });
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: README.md]",
			"assistant: between-tools",
			'[task: {"agent":"ExploreCompletion","prompt":"I...]',
			"assistant: final-answer",
		]);
		expect(treeStatus(rendered)).toBe("5 / 5 rows");
		rows(rendered)[2]!.click();
		expect(inPath(rendered)).toEqual([true, true, true, false, false]);
		for (const [i, block] of [0, 1, 2, 3, 6].entries()) {
			rows(rendered)[i]!.click();
			expect(lastScrolledId).toBe(`entry-assistant-1-block-${block}`);
		}
	});

	test("collapses projected sidebar assistant text the same way as other tree rows", () => {
		const rendered = renderAssistant(
			[text("first\nline"), call("tool-1", "read", { path: "one.ts" }), text("after")],
			{
				results: true,
			},
		);
		expect(sidebar(rendered)[0]).toBe("assistant: first line");
	});

	test("clicking a pi-style tool result row locates its assistant tool card", () => {
		const rendered = renderAssistant([text("before-tool"), call("tool-1", "read", { path: "one.ts" })], {
			results: true,
		});
		expect(rows(rendered)).toHaveLength(2);
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
		expect(
			rendered.document.getElementById("entry-assistant-1-block-1")?.classList.contains("highlight"),
		).toBeFalse();
	});

	test("keeps a pending tool call in the projected sidebar without a tool result", () => {
		const rendered = renderAssistant([
			text("before-tool"),
			call("tool-1", "read", { path: "pending.ts" }),
			text("after-tool"),
		]);
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "[read: pending.ts]", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("3 / 3 rows");
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
	});

	test("hides projected tool calls when the No-tools filter is active", () => {
		const rendered = renderAssistant(
			[text("before-tool"), call("tool-1", "read", { path: "hidden.ts" }), text("after-tool")],
			{
				results: true,
			},
		);
		rendered.document.querySelector('.filter-btn[data-filter="no-tools"]')!.click();
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("2 / 3 rows");
	});

	test("uses projected timeline order when tool result ancestry is reversed", () => {
		const rendered = renderAssistant(
			[
				text("before-read"),
				call("tool-1", "read", { path: "one.ts" }),
				text("after-read"),
				call("tool-2", "custom_tool", { op: "jobs" }),
				text("after-custom"),
			],
			{ results: true, reversed: true },
		);
		rows(rendered)[1]!.click();
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: one.ts]",
			"assistant: after-read",
			'[custom_tool: {"op":"jobs"}]',
			"assistant: after-custom",
		]);
		expect(inPath(rendered)).toEqual([true, true, false, false, false]);
	});

	test("rebuilds cached sidebar rows when navigation reprioritizes a sibling branch", () => {
		const rendered = renderExportViewer(
			[
				messageEntry(
					"root",
					null,
					{ role: "assistant", content: [{ type: "text", text: "root" }], stopReason: "stop" },
					1,
				),
				messageEntry("branch-a", "root", { role: "user", content: "branch-a" }, 2),
				messageEntry("branch-b", "root", { role: "user", content: "branch-b" }, 3),
			],
			"branch-a",
			{ immediateTimers: true },
		);
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-a", "user: branch-b"]);
		rows(rendered)[2]!.click();
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-b", "user: branch-a"]);
		expect(inPath(rendered)).toEqual([true, true, false]);
	});
});

describe("HTML export retained content", () => {
	const root = {
		type: "message",
		id: "root",
		parentId: null,
		timestamp: "2026-01-01T00:00:01.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "root" }], stopReason: "stop" },
	};

	test("shows hidden HARNESS text, images and legacy notes safely without stored-entry metadata", () => {
		const attack = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
		const rendered = renderExportViewer(
			[
				root,
				{
					type: "custom_message",
					id: "hidden",
					parentId: "root",
					customType: "harness",
					display: false,
					content: [
						{ type: "text", text: `hidden first\nhidden second\n${attack}\n[unsafe](javascript:alert%281%29)` },
						{ type: "image", mimeType: "image/png", data: "YWJj" },
						{ type: "provider-extra", nested: { text: "unknown block retained" } },
					],
				},
				{
					type: "custom",
					id: "legacy",
					parentId: "hidden",
					customType: "decision-label",
					data: { notes: "legacy decision note\nsecond line" },
				},
				{
					type: "session_init",
					id: "init",
					parentId: "legacy",
					systemPrompt: "initial system",
					task: "initial task",
					tools: [{ parameters: { extra: "schema retained" } }],
				},
				{ type: "ttsr_injection", id: "injection", parentId: "init", content: "retained TTSR rule" },
				{ type: "session_reset", id: "reset", parentId: "injection", reason: "reset boundary" },
			],
			"reset",
			{ immediateTimers: true },
		);
		const messages = rendered.document.getElementById("messages")!;
		const hidden = messages.querySelector("#entry-hidden")!;
		expect(hidden.textContent).toContain("hidden in terminal");
		expect(hidden.textContent).toContain("hidden first");
		expect(hidden.textContent).toContain("hidden second");
		expect(hidden.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,YWJj");
		expect(hidden.querySelector("script")).toBeNull();
		expect(hidden.querySelector("[onerror]")).toBeNull();
		expect(hidden.querySelector('a[href^="javascript:"]')).toBeNull();
		expect(hidden.textContent).toContain(attack);
		for (const text of [
			"unknown block retained",
			"legacy decision note\nsecond line",
			"initial system",
			"initial task",
			"retained TTSR rule",
			"reset boundary",
		]) {
			expect(messages.textContent).toContain(text);
		}
		expect(messages.textContent).not.toContain("schema retained");
		expect(messages.textContent).not.toContain("Full stored entry");
	});

	test("loads complete tool result text on demand without raw provider fields or duplicate tool navigation", () => {
		const fullText = `${"output line\n".repeat(150)}last line beyond preview`;
		const rendered = renderExportViewer(
			[
				{
					...root,
					message: {
						role: "assistant",
						stopReason: "toolUse",
						content: [
							{ type: "text", text: "running" },
							{ type: "toolCall", id: "call", name: "read", arguments: { path: "large.txt" } },
						],
					},
				},
				{
					type: "message",
					id: "result",
					parentId: "root",
					message: {
						role: "toolResult",
						toolCallId: "call",
						toolName: "read",
						isError: true,
						content: [
							{ type: "text", text: fullText },
							{ type: "image", mimeType: "image/png", data: "YWJj" },
						],
						details: { providerField: "unrecognized tool detail" },
					},
				},
			],
			"result",
			{ immediateTimers: true },
		);
		const disclosure = rendered.document.querySelector(".assistant-message .audit-disclosure")!;
		expect(disclosure.querySelector("pre")).toBeNull();
		openTextDisclosures(rendered);
		expect(disclosure.textContent).toContain(fullText);
		expect(disclosure.textContent).not.toContain("unrecognized tool detail");
		expect(disclosure.textContent).not.toContain("YWJj");
		expect(rendered.document.querySelectorAll("omp-tool-view")).toHaveLength(1);
		expect(sidebar(rendered).filter(row => row === "[read: large.txt]")).toHaveLength(1);
	});

	test("loads sent text and LLM replies on demand without raw API fields or duplicate pre-hook inputs", () => {
		const model = { provider: "provider", id: "model", api: "api" };
		const phases = [
			{
				requestId: "first",
				phase: "request",
				context: {
					systemPrompt: "historical system\nsecond line",
					messages: [{ role: "developer", content: "request-only injection" }],
					tools: [{ parameters: { properties: { fullSchema: { description: "historical schema" } } } }],
				},
			},
			{
				requestId: "first",
				phase: "payload",
				payload: {
					instructions: "historical system\nsecond line",
					messages: [
						{ role: "developer", content: "request-only injection" },
						{ content: "effective post-hook payload" },
					],
					unknown: "provider extension",
					tools: [{ parameters: { properties: { fullSchema: { description: "historical schema" } } } }],
				},
			},
			{
				requestId: "first",
				phase: "response",
				message: { content: [{ type: "text", text: "raw first response" }], providerExtra: "raw response field" },
			},
			{
				requestId: "second",
				phase: "request",
				context: { systemPrompt: "different system", messages: [{ content: "second call input" }] },
			},
			{ requestId: "second", phase: "error", error: "second call failed" },
		];
		const rendered = renderExportViewer(
			[
				root,
				...phases.map((phase, index) => ({
					type: "custom",
					customType: "omp:model-call",
					id: `audit-${index}`,
					parentId: index === 0 ? "root" : `audit-${index - 1}`,
					data: { version: 1, model, ...phase },
				})),
			],
			"audit-4",
			{ immediateTimers: true },
		);
		const calls = rendered.document.querySelectorAll("#messages .model-call");
		expect(Array.from(calls).map(call => call.getAttribute("data-request-id"))).toEqual([
			"first",
			"first",
			"second",
			"second",
		]);
		expect(rendered.document.querySelectorAll(".model-call pre")).toHaveLength(0);
		openTextDisclosures(rendered);
		for (const text of ["historical system\nsecond line", "request-only injection", "effective post-hook payload"])
			expect(calls[0]!.textContent).toContain(text);
		expect(calls[1]!.textContent).toContain("raw first response");
		expect(calls[2]!.textContent).toContain("second call input");
		expect(calls[2]!.textContent).not.toContain("request-only injection");
		expect(calls[3]!.textContent).toContain("second call failed");
		for (const text of ["historical schema", "provider extension", "raw response field", "Full stored entry"])
			expect(rendered.document.getElementById("messages")!.textContent).not.toContain(text);
		expect(sidebar(rendered).filter(row => row.startsWith("LLM "))).toHaveLength(4);
	});

	test("shows original submissions, including images and unsafe text, as non-sent records", () => {
		const rendered = renderExportViewer(
			[
				root,
				{
					type: "custom",
					id: "sub",
					parentId: "root",
					customType: "omp:user-submission",
					data: {
						source: "interactive",
						text: "/drop <script>alert(1)</script>",
						images: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
					},
				},
			],
			"sub",
			{ immediateTimers: true },
		);
		const submission = rendered.document.querySelector("#messages #entry-sub")!;
		expect(submission.textContent).toContain("may have been handled or dropped");
		expect(submission.textContent).toContain("/drop <script>alert(1)</script>");
		expect(submission.querySelector("script")).toBeNull();
		expect(submission.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,YWJj");
		expect(sidebar(rendered)).toContain("submission: /drop <script>alert(1)</script>");
	});
});
