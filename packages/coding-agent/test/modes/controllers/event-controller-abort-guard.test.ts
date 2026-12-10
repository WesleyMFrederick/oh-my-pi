/**
 * `EventController`'s post-turn desktop notifications read the settled turn's outcome from the
 * `agent_end` event's own `messages`, never the mutable active context: a classifier refusal is
 * pruned from active context before `agent_end` fires, so reading it would drop the error toast or
 * pair a misleading "Complete" with an error/abort.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgAskNotify, cfgCompletionNotify, cfgErrorNotify } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { feed } from "../../helpers/tcodingagen17";
import { sessionEvents } from "../../helpers/ucodingagen14";

type StopReason = "stop" | "length" | "aborted" | "error";
type AgentEnd = Extract<AgentSessionEvent, { type: "agent_end" }>;

const originalWarp = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
let notify: Mock<typeof terminalSession.notifyTerminal>;

beforeAll(() => initTheme());

beforeEach(async () => {
	resetSettingsForTest();
	delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	await Settings.init({ inMemory: true, cwd: fs.mkdtempSync(path.join(os.tmpdir(), "omp-abortguard-")) });
	notify = vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	if (originalWarp === undefined) delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	else process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = originalWarp;
});

function message(stopReason: StopReason): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		stopReason,
		usage: { inputTokens: 0, outputTokens: 0 },
		timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

const agentEnd = (...reasons: StopReason[]): AgentEnd =>
	({ type: "agent_end", messages: reasons.map(message) }) as AgentEnd;
const retryStart = { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" };
const retryEnd = (success: boolean) => ({ type: "auto_retry_end", success, attempt: 1 });

/** A controller whose `viewSession` has no last assistant message (the refusal was pruned). */
function controller(notifications: { completion?: "on" | "off"; error?: "on" | "off" } = {}) {
	if (notifications.completion) cfgCompletionNotify.override(settings, notifications.completion);
	if (notifications.error) cfgErrorNotify.override(settings, notifications.error);
	const ctx = createInteractiveModeContext({
		sessionManager: { getSessionName: () => "test-session" },
		viewSession: { getLastAssistantMessage: () => undefined },
	});
	return new EventController(ctx);
}

const completeToast = expect.objectContaining({ body: "Complete", type: "completion" });
const errorToast = expect.objectContaining({ body: "Stopped with error", type: "error", title: "test-session" });

describe("EventController notifications", () => {
	it.each<[string, StopReason[], number]>([
		["aborted", ["aborted"], 0],
		["error", ["error"], 0],
		["stop", ["stop"], 1],
		["no assistant message", [], 1],
	])("completion toast for %s", (_label, reasons, calls) => {
		controller({ completion: "on" }).sendCompletionNotification(agentEnd(...reasons));
		expect(notify).toHaveBeenCalledTimes(calls);
		if (calls) expect(notify).toHaveBeenCalledWith(completeToast);
	});

	it("skips the completion toast when completion.notify is off or the Warp CLI-agent protocol is active", () => {
		controller({ completion: "off" }).sendCompletionNotification(agentEnd("stop"));
		cfgCompletionNotify.override(settings, "on");
		process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = "1";
		controller().sendCompletionNotification(agentEnd("stop"));
		expect(notify).not.toHaveBeenCalled();
	});

	it.each<[string, StopReason[], number]>([
		["error", ["error"], 1],
		["last of several messages", ["stop", "error"], 1],
		["aborted", ["aborted"], 0],
		["stop", ["stop"], 0],
	])("error toast for %s", (_label, reasons, calls) => {
		controller({ error: "on" }).sendErrorNotification(agentEnd(...reasons));
		expect(notify).toHaveBeenCalledTimes(calls);
		if (calls) expect(notify).toHaveBeenCalledWith(errorToast);
	});

	it("honors error.notify=off without changing completion notifications", () => {
		controller({ error: "off", completion: "on" }).sendErrorNotification(agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
		controller().sendCompletionNotification(agentEnd("stop"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(completeToast);
	});

	it("fires only the error toast, never a paired 'Complete', for one error-ending turn", async () => {
		await feed(controller({ error: "on", completion: "on" }), agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(errorToast);
	});
});

const agentEndOf = (messages: AssistantMessage[]): AgentEnd => ({ type: "agent_end", messages }) as AgentEnd;

/** A context whose session manager records `completion-notification` entries on a real branch. */
function notifyContext() {
	return createInteractiveModeContext({
		sessionManager: { getSessionName: () => "test-session" },
		viewSession: { getLastAssistantMessage: () => undefined },
	});
}

describe("EventController — completion-notification custom entries", () => {
	const notification = {
		title: "Decision needed",
		body: "Choose the notification behavior",
		type: "ask",
		actions: "focus",
	} as const;

	it.each(["stop", "length"] as const)(
		"Given a matching complete final-message marker with %s stop reason, when the turn settles, then it replaces completion with one ask notification",
		async stopReason => {
			// Given
			cfgCompletionNotify.override(settings, "off");
			cfgAskNotify.override(settings, "on");
			const assistant: AssistantMessage = {
				...message(stopReason),
				content: [
					{ type: "text", text: "First line" },
					{ type: "thinking", thinking: "not displayed" },
					{ type: "text", text: "Last line" },
				],
			};
			const ctx = notifyContext();
			ctx.sessionManager.appendCustomEntry("completion-notification", {
				messageTimestamp: assistant.timestamp,
				messageText: "First line\nLast line",
				notification,
			});
			const controller = new EventController(ctx);

			// When
			await controller.handleEvent(agentEndOf([assistant]));

			// Then
			expect(notify.mock.calls).toEqual([[notification]]);
		},
	);

	it.each(["stop", "length"] as const)(
		"Given a matching marker with a tool call and %s stop reason, when the turn settles, then it cannot override completion",
		stopReason => {
			// Given
			cfgCompletionNotify.override(settings, "on");
			cfgAskNotify.override(settings, "on");
			const assistant: AssistantMessage = {
				...message(stopReason),
				content: [
					{ type: "text", text: "hello" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "example.ts" } },
				],
			};
			const ctx = notifyContext();
			ctx.sessionManager.appendCustomEntry("completion-notification", {
				messageTimestamp: assistant.timestamp,
				messageText: "hello",
				notification,
			});

			// When
			new EventController(ctx).sendCompletionNotification(agentEndOf([assistant]));

			// Then
			expect(notify.mock.calls).toEqual([
				[{ title: "test-session", body: "Complete", type: "completion", actions: "focus" }],
			]);
		},
	);

	it("Given ask notifications are off, when a matching marker settles, then it sends neither ask nor fallback completion", () => {
		// Given
		cfgCompletionNotify.override(settings, "on");
		cfgAskNotify.override(settings, "off");
		const assistant = message("stop");
		const ctx = notifyContext();
		ctx.sessionManager.appendCustomEntry("completion-notification", {
			messageTimestamp: assistant.timestamp,
			messageText: "hello",
			notification,
		});

		// When
		new EventController(ctx).sendCompletionNotification(agentEndOf([assistant]));

		// Then
		expect(notify).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "a previous assistant's timestamp", messageTimestamp: 1000, messageText: "hello" },
		{ name: "different text at the same timestamp", messageTimestamp: 1001, messageText: "old card" },
		{ name: "normalized rather than exact text", messageTimestamp: 1001, messageText: "hello\n" },
	])("Given a marker for $name, when the last assistant settles, then normal completion is retained", data => {
		// Given
		cfgCompletionNotify.override(settings, "on");
		cfgAskNotify.override(settings, "on");
		const previous = { ...message("stop"), timestamp: 1000 };
		const assistant = { ...message("stop"), timestamp: 1001 };
		const ctx = notifyContext();
		ctx.sessionManager.appendCustomEntry("completion-notification", {
			messageTimestamp: data.messageTimestamp,
			messageText: data.messageText,
			notification,
		});

		// When
		new EventController(ctx).sendCompletionNotification(agentEndOf([previous, assistant]));

		// Then
		expect(notify.mock.calls).toEqual([
			[{ title: "test-session", body: "Complete", type: "completion", actions: "focus" }],
		]);
	});

	it.each([
		{ name: "missing data", data: undefined },
		{ name: "null data", data: null },
		{ name: "a string timestamp", data: { messageTimestamp: "1001", messageText: "hello", notification } },
		{ name: "a non-finite timestamp", data: { messageTimestamp: Number.NaN, messageText: "hello", notification } },
		{ name: "missing message text", data: { messageTimestamp: 1001, notification } },
		{ name: "a null notification", data: { messageTimestamp: 1001, messageText: "hello", notification: null } },
		{
			name: "a non-string title",
			data: { messageTimestamp: 1001, messageText: "hello", notification: { ...notification, title: 42 } },
		},
		{
			name: "a missing body",
			data: {
				messageTimestamp: 1001,
				messageText: "hello",
				notification: { title: "Decision needed", type: "ask", actions: "focus" },
			},
		},
		{
			name: "a different notification type",
			data: { messageTimestamp: 1001, messageText: "hello", notification: { ...notification, type: "completion" } },
		},
		{
			name: "different actions",
			data: { messageTimestamp: 1001, messageText: "hello", notification: { ...notification, actions: "report" } },
		},
	])(
		"Given $name in a marker, when the turn settles, then malformed metadata cannot replace completion",
		({ data }) => {
			// Given
			cfgCompletionNotify.override(settings, "on");
			const assistant = { ...message("stop"), timestamp: 1001 };
			const ctx = notifyContext();
			ctx.sessionManager.appendCustomEntry("completion-notification", data);

			// When
			new EventController(ctx).sendCompletionNotification(agentEndOf([assistant]));

			// Then
			expect(notify.mock.calls).toEqual([
				[{ title: "test-session", body: "Complete", type: "completion", actions: "focus" }],
			]);
		},
	);

	it("Given several entries, when the turn settles, then the latest valid matching marker wins over newer stale or malformed entries", () => {
		// Given
		cfgAskNotify.override(settings, "on");
		const assistant = { ...message("stop"), timestamp: 1001 };
		const ctx = notifyContext();
		const data = { messageTimestamp: 1001, messageText: "hello", notification };
		ctx.sessionManager.appendCustomEntry("completion-notification", data);
		const latest = { ...notification, body: "Use the latest displayed question" };
		ctx.sessionManager.appendCustomEntry("completion-notification", { ...data, notification: latest });
		ctx.sessionManager.appendCustomEntry("completion-notification", { ...data, notification: null });
		ctx.sessionManager.appendCustomEntry("completion-notification", { ...data, messageTimestamp: 1000 });

		// When
		new EventController(ctx).sendCompletionNotification(agentEndOf([assistant]));

		// Then
		expect(notify.mock.calls).toEqual([[latest]]);
	});

	it("Given a notified decision turn, when a later turn has no marker, then it cannot reuse the prior ask payload", () => {
		// Given
		cfgCompletionNotify.override(settings, "on");
		cfgAskNotify.override(settings, "on");
		const assistant = { ...message("stop"), timestamp: 1001 };
		const ctx = notifyContext();
		ctx.sessionManager.appendCustomEntry("completion-notification", {
			messageTimestamp: 1001,
			messageText: "hello",
			notification,
		});
		const controller = new EventController(ctx);

		// When
		controller.sendCompletionNotification(agentEndOf([assistant]));
		controller.sendCompletionNotification(agentEndOf([{ ...assistant, timestamp: 1002 }]));

		// Then
		expect(notify.mock.calls).toEqual([
			[notification],
			[{ title: "test-session", body: "Complete", type: "completion", actions: "focus" }],
		]);
	});

	it.each(["aborted", "error", "nonterminal", "warp"] as const)(
		"Given a matching marker and a %s turn, when the real turn-end path runs, then existing notification gates still apply",
		async outcome => {
			// Given
			cfgCompletionNotify.override(settings, "on");
			cfgAskNotify.override(settings, "on");
			cfgErrorNotify.override(settings, "on");
			const assistant = message(outcome === "aborted" || outcome === "error" ? outcome : "stop");
			const ctx = notifyContext();
			ctx.sessionManager.appendCustomEntry("completion-notification", {
				messageTimestamp: assistant.timestamp,
				messageText: "hello",
				notification,
			});
			if (outcome === "warp") process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = "1";
			// A loop that stops while the run goes on arrives as `agent_pause`, never `agent_end`.
			const event: AgentSessionEvent =
				outcome === "nonterminal"
					? { type: "agent_pause", messages: [assistant], yielded: true, awaiting: false }
					: agentEndOf([assistant]);

			// When
			await new EventController(ctx).handleEvent(event);

			// Then
			expect(notify.mock.calls).toEqual(
				outcome === "error"
					? [[{ title: "test-session", body: "Stopped with error", type: "error", actions: "focus" }]]
					: [],
			);
		},
	);
});

describe("EventController error toast while auto-retry is pending", () => {
	it("keeps suppression when the next attempt starts before the failed agent_end settles", async () => {
		await feed(controller({ error: "on" }), retryStart, { type: "agent_start" }, agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
	});

	it("clears the retry latch when the view retargets to a session that is not retrying", async () => {
		const target = controller({ error: "on" });
		await feed(target, retryStart);
		target.resetTranscriptAnchors();
		await feed(target, agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("fires nothing when the retry recovers", async () => {
		await feed(
			controller({ error: "on", completion: "off" }),
			retryStart,
			agentEnd("error"),
			retryEnd(true),
			agentEnd("stop"),
		);
		expect(notify).not.toHaveBeenCalled();
	});

	it("suppresses every agent_end until auto_retry_end settles the lifecycle", async () => {
		// `AgentSession` coalesces mid-retry `agent_end`s, so only `auto_retry_end` says a retry settled.
		const target = controller({ error: "on", completion: "off" });
		await feed(target, retryStart, agentEnd("error"), agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
		await feed(target, retryEnd(false), agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(errorToast);
	});
});

describe("EventController terminal title across agent_pause", () => {
	const pause = (yielded: boolean) => ({ type: "agent_pause", messages: [message("stop")], yielded, awaiting: false });

	/** A controller subscribed to the main session; `send` emits events from it and lets their handling settle. */
	function spied(session?: object) {
		const title = vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		const events = sessionEvents();
		const ctx = createInteractiveModeContext({
			sessionManager: { getSessionName: () => "test-session" },
			viewSession: { getLastAssistantMessage: () => undefined },
			session: { ...session, subscribe: events.subscribe },
		});
		const activityEnd = vi.spyOn(ctx.statusLine, "markActivityEnd");
		const controller = new EventController(ctx);
		controller.subscribeToAgent();
		const send = async (event: object) => {
			events.emit(event as AgentSessionEvent);
			await controller.runSerialized(async () => {});
		};
		return { ctx, title, activityEnd, send };
	}

	it("keeps the working title and skips teardown at a pause, but flushes a deferred model switch and queued command output", async () => {
		const { ctx, title, activityEnd, send } = spied();
		const modelSwitch = vi.spyOn(ctx, "flushPendingModelSwitch");
		const commandOutput = vi.spyOn(ctx, "flushPendingCommandOutput");
		await send(pause(false));
		expect(title).not.toHaveBeenCalledWith("idle");
		expect(activityEnd).not.toHaveBeenCalled();
		expect(modelSwitch).toHaveBeenCalledTimes(1);
		expect(commandOutput).toHaveBeenCalledTimes(1);
	});

	it("keeps the working title at a yielded pause that queued input resumes", async () => {
		const { title, activityEnd, send } = spied({ queuedMessageCount: 1, isRunActive: true });
		await send(pause(true));
		expect(title).not.toHaveBeenCalledWith("idle");
		expect(activityEnd).not.toHaveBeenCalled();
	});

	it("transitions to idle and tears down on the terminal agent_end", async () => {
		const { title, activityEnd, send } = spied();
		await send(agentEnd("stop"));
		expect(title).toHaveBeenCalledWith("idle");
		expect(activityEnd).toHaveBeenCalledTimes(1);
	});
});
