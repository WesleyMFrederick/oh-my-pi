import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { classifyFallbackCause } from "../src/session/fallback-cause";

describe("fallback causes", () => {
	it.each([
		["openai", "429 Rate limit reached for gpt-4o: requests per minute", "harness", "rate_limit"],
		["openai", '429 {"error":{"code":"rate_limit_exceeded","message":"Too many requests"}}', "harness", "rate_limit"],
		["openai", '429 {"error":{"code":"insufficient_quota","message":"Quota exhausted"}}', "provider", "usage_limit"],
		[
			"anthropic",
			'429 {"error":{"type":"rate_limit_error","message":"usage_limit_reached"}}',
			"provider",
			"usage_limit",
		],
	] as const)("Given %s %s, When classified, Then %s/%s", (provider, errorMessage, origin, kind) => {
		// Given a provider diagnostic, including explicit quota evidence inside a rate-limit envelope.
		// When classification runs, then the specific evidence wins over the envelope.
		expect(classifyFallbackCause({ provider, errorMessage } as AssistantMessage, 0)).toMatchObject({ origin, kind });
	});

	it.each([
		["google", "google-generative-ai", "GenerateRequestsPerMinutePerProject", "harness", "rate_limit"],
		["google", "google-generative-ai", "GenerateRequestsPerDayPerProject", "provider", "usage_limit"],
		["google-vertex", "google-vertex", "GenerateRequestsPerMinutePerProject", "harness", "rate_limit"],
		["google-vertex", "google-vertex", "GenerateRequestsPerDayPerProject", "provider", "usage_limit"],
		["google-antigravity", "google-gemini-cli", "GenerateRequestsPerMinutePerProject", "harness", "rate_limit"],
		["google-antigravity", "google-gemini-cli", "GenerateRequestsPerDayPerProject", "provider", "usage_limit"],
		["google-gemini-cli", "google-gemini-cli", "GenerateRequestsPerMinutePerProject", "harness", "rate_limit"],
		["google-gemini-cli", "google-gemini-cli", "GenerateRequestsPerDayPerProject", "provider", "usage_limit"],
	] as const)(
		"classifies %s (%s) 429 RATE_LIMIT_EXCEEDED with %s as %s/%s",
		(provider, api, quotaId, origin, kind) => {
			const errorMessage = JSON.stringify({
				error: {
					code: 429,
					status: "RESOURCE_EXHAUSTED",
					details: [
						{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED" },
						{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
					],
				},
			});
			expect(
				classifyFallbackCause({ provider, api, errorStatus: 429, errorMessage } as AssistantMessage, 0),
			).toMatchObject({ origin, kind });
		},
	);

	it("Given a rate-limit response tagged as quota, When classified, Then harness overload wins", () => {
		const cause = classifyFallbackCause(
			{
				provider: "anthropic",
				errorMessage: 'Request failed: 429 {"error":{"type":"rate_limit_error"}}',
			} as AssistantMessage,
			AIError.Flag.UsageLimit,
		);
		expect(cause).toEqual({ origin: "harness", kind: "rate_limit" });
	});

	it("Given a real Codex HTTP turn limit, When finalized and classified, Then it remains a harness rate limit", async () => {
		// Given the provider's parsed HTTP representation, not a synthetic code= suffix.
		const error = await CodexApiError.fromResponse(
			new Response(
				JSON.stringify({
					error: {
						type: "rate_limit_error",
						code: "turn_rate_limit_exceeded",
						message: "Codex is at capacity, please try again later",
					},
				}),
				{ status: 429 },
			),
		);
		const failure = await AIError.finalize(error, { api: "openai-codex-responses", provider: "openai-codex" });

		// When the session classifies exactly the fields exposed by provider streams.
		const cause = classifyFallbackCause(
			{
				provider: "openai-codex",
				errorMessage: failure.message,
				errorStatus: failure.status,
				errorId: failure.id,
			} as AssistantMessage,
			failure.id,
		);

		// Then the capacity wording cannot turn a turn throttle into provider fallback.
		expect(cause).toMatchObject({ origin: "harness", kind: "rate_limit" });
	});

	it("Given a decorated error, When stable evidence exists, Then decoration does not change the cause", () => {
		const cause = classifyFallbackCause(
			{
				errorMessage: "Retry failed after aborting fallback",
				errorClassificationMessage: "503 Service Unavailable",
			} as AssistantMessage,
			0,
		);
		expect(cause).toEqual({ origin: "provider", kind: "server_error" });
	});

	const cases = [
		["request_too_large: image count exceeds the limit of 20", "provider", "model_capacity_limit"],
		[
			"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
			"harness",
			"steer_collision",
		],
		["Codex error event: at capacity (code=turn_rate_limit_exceeded)", "harness", "rate_limit"],
		[
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"account rate limit"}}',
			"harness",
			"rate_limit",
		],
		["Request was aborted", "harness", "abort"],
		["400 Unsupported value: reasoning 'none'", "harness", "request_invalid"],
		["404 Unknown model", "harness", "unknown_model"],
		["error (code=websocket_connection_limit_reached)", "harness", "connection_lifetime"],
		["Codex error event: usage limit (code=usage_limit_reached)", "provider", "usage_limit"],
		["503 Service Unavailable", "provider", "server_error"],
		["Request failed: 503 Hosted inference is temporarily unavailable", "provider", "server_error"],
		["Request failed: 400 Unsupported value: reasoning 'none'", "harness", "request_invalid"],
		["400 Invalid request: messages must alternate between user and assistant roles", "harness", "request_invalid"],
		["529 overloaded", "provider", "overloaded"],
		["server at capacity", "provider", "capacity"],
		["model refused the request", "provider", "refusal"],
		["account policy denied", "provider", "account_policy"],
		["connection error", "unknown", "connection_error"],
		["socket closed", "unknown", "socket_closed"],
		["idle timeout", "unknown", "idle_timeout"],
		["something unexpected", "unknown", "unclassified"],
	] as const;
	for (const [text, origin, kind] of cases) {
		it(`Given ${text}, When classified, Then it is ${origin}/${kind}`, () => {
			const cause = classifyFallbackCause({ errorMessage: text } as AssistantMessage, 0);
			expect(cause.origin).toBe(origin);
			expect(cause.kind).toBe(kind);
		});
	}
});
