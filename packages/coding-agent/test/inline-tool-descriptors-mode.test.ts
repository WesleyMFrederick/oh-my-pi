import { expect, test } from "bun:test";
import { shouldInlineToolDescriptors } from "@oh-my-pi/pi-coding-agent/config/inline-tool-descriptors-mode";

test.each([
	["on", "claude-opus-4-8", "anthropic", true],
	["on", undefined, undefined, true],
	["off", "gemini-3-pro", "google-gemini-cli", false],
	["auto", "gemini-3-pro", "google-gemini-cli", true],
	["auto", "gemini-3.1-flash", "google-gemini-cli", true],
	// Namespaced/aggregator ids fold onto the gemini lineage too.
	["auto", "openrouter/google/gemini-3-pro", "openrouter", true],
	// Antigravity CLI keeps Gemini descriptions in provider schemas unless forced on.
	["auto", "gemini-3.8-flash", "antigravity-cli", false],
	["on", "gemini-3.8-flash", "antigravity-cli", true],
	["auto", "claude-opus-4-8", "anthropic", false],
	["auto", "gpt-5.4", "openai", false],
	["auto", undefined, undefined, false],
	[undefined, "gemini-3-pro", "google-gemini-cli", true],
	[undefined, "claude-opus-4-8", "anthropic", false],
] as const)("shouldInlineToolDescriptors(%p, %p, %p) is %p", (mode, model, provider, expected) => {
	expect(shouldInlineToolDescriptors(mode, model, provider)).toBe(expected);
});
