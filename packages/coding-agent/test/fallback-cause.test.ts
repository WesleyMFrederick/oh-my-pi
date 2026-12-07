import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { PROVIDER_REGISTRY } from "@oh-my-pi/pi-ai/registry";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { classifyFallbackCause } from "../src/session/fallback-cause";

describe("fallback causes", () => {
	it.each(PROVIDER_REGISTRY.map(({ id }) => id))(
		"applies the HTTP fallback policy to registered provider %s",
		provider => {
			const classify = (errorStatus: number) =>
				classifyFallbackCause({ provider, errorStatus } as AssistantMessage, AIError.Flag.UsageLimit);

			// The credential-rotation flag alone cannot establish exhaustion: it also covers opaque 429s.
			expect(classify(429)).toEqual({ origin: "harness", kind: "rate_limit" });
			expect(classify(402)).toEqual({ origin: "provider", kind: "usage_limit" });
		},
	);

	it.each([
		["mistral", 429, "Rate limit exceeded", "harness", "rate_limit"],
		[
			"mistral",
			429,
			"Rate limit exceeded (x-ratelimit-limit-req-minute: 0 — this plan grants no allowance for the model)",
			"provider",
			"usage_limit",
		],
		["azure", 429, "Requests have exceeded token rate limit", "harness", "rate_limit"],
		["openai", 429, "Organization usage limit reached", "provider", "usage_limit"],
		["openai", 429, "(code=organization_usage_limit_exceeded)", "provider", "usage_limit"],
		["openai", 429, "Account rate limit reached: requests per minute", "harness", "rate_limit"],
		["openai-codex", undefined, "Codex error event: slow down (code=rate_limit_exceeded)", "harness", "rate_limit"],
		["openai-codex", 429, "(code=usage_limit_reached)", "provider", "usage_limit"],
		["anthropic", 429, "This request would exceed your account rate limit", "harness", "rate_limit"],
		["anthropic", 429, "Monthly spend limit (type=rate_limit_error)", "provider", "usage_limit"],
		[
			"anthropic",
			429,
			'429 {"error":{"details":{"error_code":"enforced_spend_limit_reached"}}}',
			"provider",
			"usage_limit",
		],
		["anthropic", 400, "You have reached your specified workspace API usage limits", "provider", "usage_limit"],
		["amazon-bedrock", undefined, "ThrottlingException: Too many tokens", "harness", "rate_limit"],
		["amazon-bedrock", 400, "ServiceQuotaExceededException: Quota exceeded", "provider", "usage_limit"],
		["bedrock-mantle", 429, "Too many requests", "harness", "rate_limit"],
		[
			"alibaba-coding-plan",
			429,
			"Throttling.AllocationQuota: You exceeded your current quota, please check your plan and billing details. https://help.aliyun.com/zh/model-studio/error-code#token-limit (type=insufficient_quota)",
			"harness",
			"rate_limit",
		],
		["alibaba-token-plan", 429, "Free allocated quota exceeded", "provider", "usage_limit"],
		["moonshot", 429, "RPM limit reached (type=rate_limit_reached_error)", "harness", "rate_limit"],
		["moonshot", 429, "TPD limit reached (type=rate_limit_reached_error)", "provider", "usage_limit"],
		["moonshot", 429, "Token quota is insufficient (type=exceeded_current_quota_error)", "provider", "usage_limit"],
		["zhipu-coding-plan", 429, "并发请求数已达上限", "harness", "rate_limit"],
		["zhipu-coding-plan", 429, "已达到 5 小时的使用上限。 (type=1308)", "provider", "usage_limit"],
		["minimax-code-cn", 429, "当前已达到 Token Plan 用量上限。 (2067)", "provider", "usage_limit"],
		["openrouter", 429, "Rate limit exceeded: free-models-per-min", "harness", "rate_limit"],
		["openrouter", 429, "Rate limit exceeded: free-models-per-day", "provider", "usage_limit"],
		["openrouter", 402, '{"reason":"in_flight_budget_exhausted"}', "harness", "rate_limit"],
		["openrouter", 402, '{"limit_source":"openrouter_key_limit"}', "provider", "usage_limit"],
		["cloudflare-workers-ai", 429, "Capacity temporarily exceeded, please try again.", "harness", "rate_limit"],
		[
			"cloudflare-workers-ai",
			429,
			"You have used up your daily free allocation of 10,000 neurons.",
			"provider",
			"usage_limit",
		],
		["snowflake", 429, "too many requests", "harness", "rate_limit"],
		["snowflake", 402, "budget exceeded", "provider", "usage_limit"],
		["github-copilot", 403, "You have exceeded a secondary rate limit", "harness", "rate_limit"],
		["github-copilot", 403, '{"error":{"code":"quota_exceeded"}}', "provider", "usage_limit"],
		["deepseek", 402, "Insufficient Balance", "provider", "usage_limit"],
		["kiro", undefined, "ThrottlingException: Slow down", "harness", "rate_limit"],
		["cline-pass", 429, "Clinepass limit reached", "provider", "usage_limit"],
		["cursor", 429, "GENERIC_RATE_LIMIT_EXCEEDED: slow down", "harness", "rate_limit"],
		["cursor", 429, "USAGE_PRICING_REQUIRED: Your prepaid balance is used up", "provider", "usage_limit"],
		["devin", undefined, "Connect error resource_exhausted: too many concurrent requests", "harness", "rate_limit"],
		["devin", undefined, "permission_denied: Reached overall message rate limit", "provider", "usage_limit"],
		["xai-oauth", 403, "You have run out of credits", "provider", "usage_limit"],
		["openai", 429, "Request window exhausted", "harness", "rate_limit"],
		["xai", 429, "tpm exhausted (type=quota_exceeded_error)", "harness", "rate_limit"],
		["xai", 429, "Your plan quota is exhausted; the plan TPM is 1000", "provider", "usage_limit"],
		["novita", 429, "(code=TOKEN_LIMIT_EXCEEDED)", "harness", "rate_limit"],
		["novita", 403, "(code=NOT_ENOUGH_BALANCE)", "provider", "usage_limit"],
		["siliconflow-cn", 429, "Rate limit exceeded: RPM", "harness", "rate_limit"],
		["siliconflow-cn", 429, "Rate limit exceeded: RPD", "provider", "usage_limit"],
		["xiaomi-token-plan-ams", 429, "Your requests are too frequent.", "harness", "rate_limit"],
		["xiaomi-token-plan-ams", 429, "The quota of Token Plan has been exhausted.", "provider", "usage_limit"],
		["qianfan", 429, "(code=coding_plan_rate_limit_exceeded)", "harness", "rate_limit"],
		["qianfan", 429, "(code=coding_plan_hour_quota_exceeded)", "provider", "usage_limit"],
		["qianfan", 403, "Access denied due to overdue account (code=account_overdue)", "provider", "usage_limit"],
		["opencode-zen", 429, "Upstream request failed: Policy budget exceeded", "provider", "usage_limit"],
		["openai", 503, "Model capacity exhausted", "provider", "server_error"],
	] as const)("classifies %s (%s) %s as %s/%s", (provider, errorStatus, errorMessage, origin, kind) => {
		expect(classifyFallbackCause({ provider, errorStatus, errorMessage } as AssistantMessage, 0)).toMatchObject({
			origin,
			kind,
		});
	});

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
						{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "600s" },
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

	describe("a 429 throttle the provider's own client already retried", () => {
		const agy429 = (detail: string): AssistantMessage =>
			({
				provider: "antigravity-cli",
				errorStatus: 429,
				errorMessage: `Antigravity CLI rate limited: ${detail}`,
			}) as AssistantMessage;
		const throttle = agy429("RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.");
		const retried = AIError.create(AIError.Flag.Transient, AIError.Flag.UsageLimit, AIError.Flag.RetriesExhausted);

		it("Given the retries-exhausted flag, When classified, Then it is a provider rate limit", () => {
			// Given / When
			const cause = classifyFallbackCause(throttle, retried);
			// Then
			expect(cause).toEqual({ origin: "provider", kind: "rate_limit" });
		});

		it("Given no retries-exhausted flag, When classified, Then it stays a harness rate limit", () => {
			// Given / When
			const cause = classifyFallbackCause(throttle, AIError.create(AIError.Flag.Transient, AIError.Flag.UsageLimit));
			// Then
			expect(cause).toEqual({ origin: "harness", kind: "rate_limit" });
		});

		it("Given explicit quota evidence and the flag, When classified, Then the usage limit wins", () => {
			// Given
			const quota = agy429("RESOURCE_EXHAUSTED (code 429): quota_exceeded for this project.");
			// When
			const cause = classifyFallbackCause(quota, retried);
			// Then
			expect(cause).toEqual({ origin: "provider", kind: "usage_limit" });
		});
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

	async function classifyHttpFailure(
		provider: AssistantMessage["provider"],
		status: number,
		body: unknown,
		headers?: Record<string, string>,
	) {
		const api = "openai-completions";
		const error = await captureOpenAIHttpError(new Response(JSON.stringify(body), { status, headers }));
		const failure = await AIError.finalize(error, {
			api,
			provider,
			rawRequestDump: { api, provider, model: "test-model" },
			capturedErrorResponse: error.captured,
		});
		return classifyFallbackCause(
			{ provider, errorStatus: failure.status, errorMessage: failure.message } as AssistantMessage,
			failure.id,
		);
	}

	it.each([
		["0", "100", "harness", "rate_limit"],
		["10", "0", "provider", "usage_limit"],
	] as const)("classifies SambaNova 429 with %s RPM and %s RPD remaining as %s/%s", async (rpm, rpd, origin, kind) => {
		const cause = await classifyHttpFailure(
			"sambanova",
			429,
			{ error: { code: "insufficient_quota", message: "Rate limit exceeded" } },
			{ "x-ratelimit-remaining-requests": rpm, "x-ratelimit-remaining-requests-day": rpd },
		);
		expect(cause).toMatchObject({ origin, kind });
	});

	it.each([
		["groq", "Rate limit reached for model on tokens per day (TPD): Limit 100000, Used 99500, Requested 1000."],
		["moonshot", "request reached organization TPD rate limit"],
	] as const)(
		"allows fallback for %s when the exhaustion verb precedes the daily window",
		async (provider, message) => {
			const cause = await classifyHttpFailure(provider, 429, { error: { type: "rate_limit_error", message } });
			expect(cause).toMatchObject({ origin: "provider", kind: "usage_limit" });
		},
	);

	it.each(["FREE_USER_USAGE_LIMIT", "PRO_USER_USAGE_LIMIT", "USAGE_PRICING_REQUIRED_CHANGEABLE"])(
		"allows fallback for the Cursor plan gate %s",
		code => {
			const cause = classifyFallbackCause(
				{
					provider: "cursor",
					errorStatus: 429,
					errorMessage: `Cursor ${code}: Switch to a different model`,
				} as AssistantMessage,
				0,
			);
			expect(cause).toMatchObject({ origin: "provider", kind: "usage_limit" });
		},
	);

	it("keeps Copilot's finalized 403 secondary rate limit on the pinned model", async () => {
		const cause = await classifyHttpFailure(
			"github-copilot",
			403,
			{ message: "You have exceeded a secondary rate limit" },
			{ "retry-after": "1" },
		);
		expect(cause).toMatchObject({ origin: "harness", kind: "rate_limit" });
	});

	it("distinguishes Venice's finalized 402 authentication challenge from an exhausted balance", async () => {
		const challenge = await classifyHttpFailure(
			"venice",
			402,
			{ x402Version: 2, error: "Authentication required", accepts: [] },
			{ "payment-required": "challenge" },
		);
		expect(challenge).toMatchObject({ origin: "harness", kind: "authentication_required" });
		const balance = await classifyHttpFailure("venice", 402, {
			error: "Insufficient USD or Diem balance to complete request.",
		});
		expect(balance).toMatchObject({ origin: "provider", kind: "usage_limit" });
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
