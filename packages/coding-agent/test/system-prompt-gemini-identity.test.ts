import { describe, expect, it } from "bun:test";
import { OMP_IDENTITY_SENTENCE } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import systemPromptTemplate from "../src/prompts/system/system-prompt.md" with { type: "text" };

describe("default system prompt identity sentence", () => {
	it("Given the shipped default template, When the antigravity-cli provider rewords omp's identity, Then the template still holds the exact sentence it rewrites", () => {
		// Given
		const template = systemPromptTemplate;
		// When
		const containsSentence = template.includes(OMP_IDENTITY_SENTENCE);
		// Then
		expect(containsSentence).toBe(true);
	});
});
