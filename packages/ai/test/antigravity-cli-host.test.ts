import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	type AgyConnection,
	agyEnv,
	geminiSafeSystemPrompt,
	AgyHost,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { PromptResponse, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: false,
});

/** A scripted agy: each prompt waits until the test ends it; cancel ends every open prompt. */
class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompt = Promise.withResolvers<PromiseWithResolvers<PromptResponse>>();
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	cancelled = false;
	#sessionId = "";
	#pending: PromiseWithResolvers<PromptResponse>[] = [];

	constructor(options: AgyTransportOptions) {
		this.options = options;
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: model.id,
				options: [{ value: model.id, name: model.id }],
			},
		];
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.#sessionId = crypto.randomUUID();
				return { sessionId: this.#sessionId, configOptions };
			},
			loadSession: async () => ({ configOptions }),
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions }),
			prompt: () => {
				const response = Promise.withResolvers<PromptResponse>();
				this.#pending.push(response);
				this.prompt.resolve(response);
				return response.promise;
			},
			cancel: async () => {
				this.cancelled = true;
				for (const response of this.#pending.splice(0)) response.resolve({ stopReason: "cancelled" });
			},
		};
	}

	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.#sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}

	close(): void {
		this.abort.abort();
		for (const response of this.#pending.splice(0)) response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** Runs one step on a fresh host; `script` drives agy once the prompt is open. */
async function failedStep(
	script: (fake: FakeAgy, response: PromiseWithResolvers<PromptResponse>) => void,
): Promise<{ fake: FakeAgy; result: AIError.FinalizeResult }> {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-host-test-"));
	const started = Promise.withResolvers<FakeAgy>();
	const host = new AgyHost(dir, {
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		startTransport: async input => {
			const fake = new FakeAgy(input);
			started.resolve(fake);
			return fake;
		},
	});
	cleanup.push(async () => {
		await host.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	const done = host.step(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] }, {}, writer);
	const fake = await started.promise;
	script(fake, await fake.prompt.promise);
	const error: unknown = await done.then(
		() => undefined,
		cause => cause,
	);
	const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
	return { fake, result };
}

describe("AgyHost rate-limit provenance", () => {
	it("Given agy ends the turn on its final quota notice, When the step fails, Then the 429 says agy's retries are spent", async () => {
		// Given agy ≥1.5.14 retried silently and ended the turn on one warning line
		// When
		const { result } = await failedStep((fake, response) => {
			fake.text("\n⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.\n");
			response.resolve({ stopReason: "end_turn" });
		});
		// Then
		expect(result.status).toBe(429);
		expect(AIError.is(result.id, AIError.Flag.RetriesExhausted)).toBe(true);
	});

	it("Given agy reports a first retry attempt, When the host cancels it early, Then the 429 does not claim retries are spent", async () => {
		// Given / When agy's own retry loop is cut short at its first notice
		const { fake, result } = await failedStep(fake => {
			fake.text("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.");
		});
		// Then
		expect(fake.cancelled).toBe(true);
		expect(result.status).toBe(429);
		expect(AIError.is(result.id, AIError.Flag.RetriesExhausted)).toBe(false);
	});
});

describe("agyEnv", () => {
	it("Given the parent env sets agy retries, When omp builds agy's env, Then agy retries are off and auto-update stays off", () => {
		// Given
		const parent = { PATH: "/usr/bin", AGY_CLI_MODEL_API_MAX_RETRIES: "5" };
		// When
		const env = agyEnv(parent);
		// Then
		expect(env.AGY_CLI_MODEL_API_MAX_RETRIES).toBe("0");
		expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
		expect(env.PATH).toBe("/usr/bin");
	});
});

describe("geminiSafeSystemPrompt", () => {
	it("Given a prompt with omp's identity sentence, When it is made Gemini-safe, Then only that sentence is reworded", () => {
		// Given
		const before = "# Header\n\n";
		const after = "\n\nRest of the prompt, with `omp` tools and omp's rules.\n";
		// When
		const result = geminiSafeSystemPrompt(`${before}You are omp's trusted coding assistant.${after}`);
		// Then
		expect(result).toBe(`${before}You are a trusted coding assistant.${after}`);
	});

	it("Given a prompt without the identity sentence, When it is made Gemini-safe, Then it is returned unchanged", () => {
		// Given
		const prompt = "You are a custom agent. omp's tools are available.";
		// When
		const result = geminiSafeSystemPrompt(prompt);
		// Then
		expect(result).toBe(prompt);
	});
});
