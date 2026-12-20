import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { extractHttpStatusFromError } from "@oh-my-pi/pi-utils";

export type FallbackCause = { origin: "harness" | "provider" | "unknown"; kind: string; code?: string };

type Failure = {
	message: AssistantMessage;
	errorId: number;
	text: string;
	code?: string;
	status?: number;
	limit?: "quota" | "throttle";
};
type Rule = { origin: FallbackCause["origin"]; kind: string; matches: (failure: Failure) => boolean };

const QUOTA_CODE =
	/\b(?:usage[_ -]limit[_ -]reached|usage_not_included|organization_usage_limit_exceeded|enforced_spend_limit_reached|exceeded_current_quota_error|quota_exceeded|service[_-]?quota[_-]?exceeded[_-]?exception|arrearage|not_enough_balance|account_overdue|coding_plan_(?:hour|week|month)_quota_exceeded|(?:free|pro)_user_usage_limit|usage_pricing_required_changeable)\b/i;
const LONG_WINDOW_LIMIT =
	/\bfree[-_ ]models[-_ ]per[-_ ]day\b|\bused up your daily free allocation\b|\b(?:[rt]pd|daily|weekly|monthly|per[-_ ]day)\b[^\n]{0,40}\b(?:limit|quota)\b[^\n]{0,40}\b(?:exceed\w*|reach\w*|exhaust\w*)\b|\b(?:quota|limit)\s+(?:exceeded|reached|exhausted)[:\s]+[rt]pd\b/i;
const DAILY_LIMIT_REACHED =
	/\b(?:rate limit (?:exceeded|reached|exhausted)[^\n]{0,160}\b(?:[rt]pd|(?:tokens|requests) per day)|(?:exceeded|reached|exhausted)[^\n]{0,40}\b[rt]pd (?:rate )?limit)\b/i;
const THROTTLE_SIGNAL =
	/\b(?:turn_rate_limit_exceeded|rate[_ -]limit(?:[_ -](?:error|exceeded|reached)(?:_error)?)?|rate[_ -]limited|too[_ -]?many[_ -]?requests|request[_ -]limit[_ -]exceeded|throttl(?:ed|ing)(?:[_ -]?(?:error|exception))?|slot_busy|ramp_limit_exceeded|in_flight_budget_exhausted)\b/i;
// The shared parser also infers quota from account-rate wording and bare “exhausted”.
// In the model switch policy only use its quota verdict when the body actually names quota.
const QUOTA_DETAIL =
	/\b(?:quota|credits?|balance|QUOTA_EXHAUSTED|clinepass limit|free limit reached on model|exhausted your capacity)\b|google\.rpc\.QuotaFailure|使用|用量|限额|额度|配额|余额/iu;
const MODEL_FALLBACK_LIMIT_OPTIONS = { inferQuotaFromRetryDelay: false };
const MINUTE_WINDOW_BILLING_OPTIONS = { inferBillingFromInsufficientQuota: false };
const MINUTE_WINDOW =
	/\bx-ratelimit-remaining-requests:\s*0;\s*x-ratelimit-remaining-requests-day:\s*[1-9]\d*(?:; minute-reset-ms: (\d+))?\)/i;

/** Minute reset carried through OpenAI HTTP errors, independent of account-quota timing. */
export function extractMinuteThrottleResetMs(message: string): number | undefined {
	const reset = MINUTE_WINDOW.exec(message)?.[1];
	return reset === undefined ? undefined : Number(reset);
}

function classifyLimit(status: number | undefined, text: string): Failure["limit"] {
	// The upstream can use billing words for a short window or an in-flight spend throttle.
	if (AIError.isDashScopeTokenLimitText(text) || (status === 402 && /\bin_flight_budget_exhausted\b/i.test(text))) {
		return "throttle";
	}
	if (
		status === 402 ||
		/\bpayment required\b/i.test(text) ||
		QUOTA_CODE.test(text) ||
		LONG_WINDOW_LIMIT.test(text) ||
		DAILY_LIMIT_REACHED.test(text) ||
		/\b(?:you have reached your specified (?:workspace )?api usage limits|out of (?:extra )?usage|policy budget exceeded)\b/i.test(
			text,
		)
	) {
		return "quota";
	}
	if (status !== undefined && status !== 429 && status !== 403) return undefined;
	if (!text) return status === 429 ? "throttle" : undefined;
	// A positive daily remainder disambiguates the code, not an explicit billing diagnosis.
	if (status === 429 && MINUTE_WINDOW.test(text)) {
		return AIError.isBillingCapUsageLimit(status, text, MINUTE_WINDOW_BILLING_OPTIONS) ? "quota" : "throttle";
	}

	const reason = AIError.parseRateLimitReason(text, MODEL_FALLBACK_LIMIT_OPTIONS);
	if (
		AIError.isBillingCapUsageLimit(status, text) ||
		reason === "INSUFFICIENT_G1_CREDITS_BALANCE" ||
		(reason === "QUOTA_EXHAUSTED" && QUOTA_DETAIL.test(text)) ||
		((status === 403 || (status === undefined && /\bpermission_denied\b/i.test(text))) &&
			AIError.isAccountScopedCapText(text))
	) {
		return "quota";
	}
	if (
		status === 429 ||
		reason === "CONCURRENT_LIMIT" ||
		(reason === "RATE_LIMIT_EXCEEDED" && !/\bpresque\b/i.test(text)) ||
		THROTTLE_SIGNAL.test(text)
	) {
		return "throttle";
	}
	return undefined;
}

// Explicit quota evidence wins over throttle envelopes; broad usage flags do not.
const RULES: readonly Rule[] = [
	{ origin: "harness", kind: "steer_collision", matches: f => f.code === "unsupported_native_inflight_message" },
	{
		origin: "harness",
		kind: "authentication_required",
		matches: f => f.status === 402 && /\bauthentication required\b/i.test(f.text),
	},
	{ origin: "provider", kind: "usage_limit", matches: f => f.limit === "quota" },
	{ origin: "harness", kind: "rate_limit", matches: f => f.limit === "throttle" },
	{
		origin: "harness",
		kind: "connection_lifetime",
		matches: f =>
			f.code === "websocket_connection_limit_reached" || /websocket_connection_limit_reached/i.test(f.text),
	},
	{
		origin: "harness",
		kind: "abort",
		matches: f =>
			f.message.stopReason === "aborted" ||
			AIError.is(f.errorId, AIError.Flag.Abort) ||
			/\babort(?:ed)?\b/i.test(f.text),
	},
	{ origin: "harness", kind: "unknown_model", matches: f => f.status === 404 && /model|not found/i.test(f.text) },
	{
		origin: "provider",
		kind: "usage_limit",
		matches: f => AIError.is(f.errorId, AIError.Flag.UsageLimit),
	},
	{
		origin: "provider",
		kind: "model_capacity_limit",
		matches: f =>
			f.status === 413 ||
			AIError.is(f.errorId, AIError.Flag.PayloadRejected) ||
			/request_too_large|payload too large/i.test(f.text),
	},
	{
		origin: "provider",
		kind: "account_policy",
		matches: f =>
			AIError.is(f.errorId, AIError.Flag.AccountPolicy) ||
			/account.{0,40}(?:policy|permission)|policy.{0,40}account/i.test(f.text),
	},
	{
		origin: "provider",
		kind: "refusal",
		matches: f =>
			f.message.stopDetails?.type === "refusal" ||
			f.message.stopDetails?.type === "sensitive" ||
			/refus(?:al|ed|es)|content.filter|safety.classifier/i.test(f.text) ||
			AIError.is(f.errorId, AIError.Flag.ContentBlocked),
	},
	// Specific provider rejections keep their taxonomy even when returned as HTTP 400.
	// A 400 the classifier marks retriable (e.g. a decode-time NaN fault) replays fine; it is not a bad request.
	{ origin: "harness", kind: "request_invalid", matches: f => f.status === 400 && !AIError.retriable(f.errorId) },
	// Overflow wording outside a 400 (e.g. a local server's memory guard) is this model's capacity, not the request's.
	{
		origin: "provider",
		kind: "model_capacity_limit",
		matches: f => AIError.is(f.errorId, AIError.Flag.ContextOverflow),
	},
	// No connection reached this provider's endpoint at all; another endpoint is independent of it.
	{
		origin: "provider",
		kind: "endpoint_unreachable",
		matches: f => {
			const kind = AIError.classifyNetworkCause(f.text)?.kind;
			return kind === "refused" || kind === "unreachable";
		},
	},
	{ origin: "provider", kind: "overloaded", matches: f => f.status === 529 || /overload/i.test(f.text) },
	{
		origin: "provider",
		kind: "server_error",
		matches: f => f.status !== undefined && f.status >= 500 && f.status <= 599,
	},
	{ origin: "provider", kind: "capacity", matches: f => /\bcapacity\b/i.test(f.text) },
	{ origin: "provider", kind: "gateway_stream_truncated", matches: f => f.code === "upstream_stream_truncated" },
	{ origin: "unknown", kind: "idle_timeout", matches: f => /idle.timeout|timed out.*idle/i.test(f.text) },
	{ origin: "unknown", kind: "socket_closed", matches: f => /socket.*clos|connection.*clos/i.test(f.text) },
	{ origin: "unknown", kind: "connection_error", matches: f => /connection|network/i.test(f.text) },
];

export function classifyFallbackCause(message: AssistantMessage, errorId: number): FallbackCause {
	const text = message.errorClassificationMessage ?? message.errorMessage ?? "";
	const code = /\(code=([^\s)]+)\)/i.exec(text)?.[1] ?? /"code"\s*:\s*"([^"]+)"/i.exec(text)?.[1];
	const statusText = /^(?:Request failed:\s*)?\s*(\d{3})\b/i.exec(text)?.[1];
	const status =
		message.errorStatus ??
		extractHttpStatusFromError({ message: text }) ??
		(statusText === undefined ? undefined : Number(statusText));
	const failure: Failure = { message, errorId, text, code, status, limit: classifyLimit(status, text) };
	const rule = RULES.find(rule => rule.matches(failure));
	const cause: FallbackCause = { origin: rule?.origin ?? "unknown", kind: rule?.kind ?? "unclassified" };
	return code === undefined ? cause : { ...cause, code };
}
