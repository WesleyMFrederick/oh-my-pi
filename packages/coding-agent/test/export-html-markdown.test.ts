import { describe, expect, test } from "bun:test";
import type { Element } from "@oh-my-pi/pi-utils/dom";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

function renderMarkdown(source: string): Element {
	const { document } = renderExportViewer(
		[messageEntry("message-1", null, { role: "user", content: source })],
		"message-1",
	);
	const rendered = document.querySelector(".markdown-content");
	if (!rendered) throw new Error("Export viewer did not render Markdown content");
	return rendered;
}

describe("HTML export Markdown", () => {
	const image = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	};
	const imageSrc = `data:image/png;base64,${image.data}`;

	function renderMixedRows(attachment: typeof image): Element[] {
		const content = [{ type: "text", text: "**Review** this diagram" }, attachment];
		const user = messageEntry("user", null, { role: "user", content });
		const skill = {
			type: "custom_message",
			customType: "skill-prompt",
			id: "skill",
			parentId: user.id,
			timestamp: user.timestamp,
			display: true,
			content,
		};
		const { document } = renderExportViewer([user, skill], skill.id);
		return [user.id, skill.id].map(id => document.getElementById(`entry-${id}`)!);
	}

	test("renders attached images with Markdown in user messages and skill prompts", () => {
		const [user, skill] = renderMixedRows(image);
		const userMarkdown = user.querySelector(".message-images ~ .markdown-content");
		expect(userMarkdown?.textContent?.trim()).toBe("Review this diagram");
		expect(userMarkdown?.querySelector("strong")?.textContent).toBe("Review");
		expect(Array.from(user.querySelectorAll("img"), img => img.getAttribute("src"))).toEqual([imageSrc]);

		// Fork PR #4 renders custom_message blocks in array order rather than hoisting images above text.
		const skillMarkdown = skill.querySelector(".markdown-content");
		expect(skill.querySelector(".markdown-content ~ .message-images")).not.toBeNull();
		expect(skillMarkdown?.textContent?.trim()).toBe("Review this diagram");
		expect(skillMarkdown?.querySelector("strong")?.textContent).toBe("Review");
		expect(Array.from(skill.querySelectorAll("img"), img => img.getAttribute("src"))).toEqual([imageSrc]);
	});

	test("keeps quotes and ampersands safe in user images and drops non-base64 custom_message payloads", () => {
		const attachment = { ...image, data: '"A&amp;B"' };
		const [user, skill] = renderMixedRows(attachment);
		const img = user.querySelector(".message-images > img")!;
		expect(user.querySelectorAll("img")).toHaveLength(1);
		expect(img.parentElement!.childNodes).toHaveLength(1);
		expect(Array.from(img.attributes, attr => attr.name).sort()).toEqual(["class", "src"]);
		expect(img.getAttribute("src")).toBe(`data:${attachment.mimeType};base64,${attachment.data}`);

		// Fork PR #4 strictly validates base64 image data (/^[a-z0-9+/=\s]*$/i) in custom_message and omits invalid payloads.
		expect(skill.querySelectorAll("img")).toHaveLength(0);
		expect(skill.textContent).not.toContain(attachment.data);
	});

	test("renders image-only, text-only, and hidden custom messages", () => {
		const note = { type: "custom_message", customType: "note", display: true, timestamp: "2026-01-01T00:00:00Z" };
		const entries = [
			{ ...note, id: "image", parentId: null, content: [image] },
			{ ...note, id: "hidden", parentId: "image", display: false, content: [image] },
			{
				...note,
				id: "text",
				parentId: "hidden",
				content: [
					{ type: "text", text: "## Notes" },
					{ type: "text", text: "Second block" },
				],
			},
			{ ...note, id: "string", parentId: "text", content: "*Done*" },
		];
		const { document } = renderExportViewer(entries, "string");
		expect(document.querySelector("#entry-image img")?.getAttribute("src")).toBe(imageSrc);
		expect(document.getElementById("entry-image")?.textContent).not.toContain(image.data);
		// Fork PR #4 preserves display: false custom_message entries in exports labeled "hidden in terminal".
		expect(document.getElementById("entry-hidden")?.textContent).toContain("hidden in terminal");
		expect(document.querySelector("#entry-text h2")?.textContent).toBe("Notes");
		expect(document.querySelector("#entry-text p")?.textContent).toBe("Second block");
		expect(document.querySelector("#entry-string em")?.textContent).toBe("Done");
	});

	test("relabels stored compactions, handoffs and legacy idle markers in both the tree and transcript", () => {
		const details = { method: "spotlight", trigger: "cold-resume", tokensBefore: 900, tokensAfter: 500 };
		const timestamp = "2026-01-01T00:00:00.000Z";
		const entries = [
			{ type: "compaction", id: "legacy", parentId: null, timestamp, summary: "Old summary", tokensBefore: 1024 },
			{
				type: "compaction",
				id: "server",
				parentId: "legacy",
				timestamp,
				method: "remote",
				summary: "Server summary",
				tokensBefore: 2048,
			},
			{
				type: "custom_message",
				id: "handoff",
				parentId: "server",
				timestamp,
				customType: "handoff",
				display: true,
				content: "Continue here",
			},
			{
				type: "custom_message",
				id: "marker",
				parentId: "handoff",
				timestamp,
				customType: "idle-compaction-marker",
				display: true,
				content: "\uF017 stale label",
				details,
			},
			{
				type: "custom",
				id: "delta",
				parentId: "marker",
				timestamp,
				customType: "shake-delta-v1",
				data: { marker: { ...details, method: "shake", trigger: "idle-timer" } },
			},
		];
		const { document } = renderExportViewer(entries, "delta");
		for (const selector of ["#messages", "#tree-container"]) {
			const text = document.querySelector(selector)?.textContent;
			expect(text).toContain("📦 Compacted");
			expect(text).toContain("☁️ Server compacted");
			expect(text).toContain("🤝 Handed off");
			expect(text).toContain("Continue here");
			expect(text).toContain("🔦 Spotlit ❄️ · 900 → 500 tokens");
			expect(text).toContain("🫨 Shaken · while idle · 900 → 500 tokens");
			expect(text).not.toContain("stale label");
		}
		expect(document.querySelector("#messages")?.textContent).toContain("Server summary");
	});

	test("renders inline Markdown in ordered, unordered, and nested list items", () => {
		const rendered = renderMarkdown("**outside**\n\n- **bold** and *italic* and `code`\n  1. **nested**");
		expect(rendered.querySelector("p strong")?.textContent).toBe("outside");
		expect(rendered.querySelector("ul > li > strong")?.textContent).toBe("bold");
		expect(rendered.querySelector("ul > li > em")?.textContent).toBe("italic");
		expect(rendered.querySelector("ul > li > code")?.textContent).toBe("code");
		expect(rendered.querySelector("ol > li > strong")?.textContent).toBe("nested");
	});

	test("renders bold inline code before indented code blocks in ordered lists", () => {
		const item = (n: number, name: string) =>
			`${n}. **\`${name}\`** — description\n   \`\`\`json\n   { "crew": "..." }\n   \`\`\``;
		const rendered = renderMarkdown(`${item(1, "Crew Ship")}\n\n${item(2, "Hover Ship")}`);
		const names = [...rendered.querySelectorAll("ol > li > p > strong > code")].map(element => element.textContent);
		expect(names).toEqual(["Crew Ship", "Hover Ship"]);
	});

	test("renders a deep valid conversation tree without overflowing the call stack", () => {
		const entries = [messageEntry("message-0", null, { role: "user", content: "root" })];
		for (let i = 1; i < 30_000; i++)
			entries.push(messageEntry(`message-${i}`, `message-${i - 1}`, { role: "assistant", content: [] }, i));
		const { document } = renderExportViewer(entries, "message-0");
		expect(document.querySelectorAll(".tree-node").length).toBe(1);
		expect(document.querySelector(".tree-node.active")?.getAttribute("data-id")).toBe("message-0");
		expect(document.querySelector("#messages")?.textContent).toContain("root");
	});
});
