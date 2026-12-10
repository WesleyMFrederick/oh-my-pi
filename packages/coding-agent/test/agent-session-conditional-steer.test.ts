import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ASYNC_INLINE_RESULT_MAX_CHARS } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { MODEL_MENTION_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import * as imageVisionFallback from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * Conditional steer: `steer(text, images, { onlyWhileAwaitingBackgroundWork: true })`
 * queues only while the run is paused waiting solely on background work (the
 * `agent_pause { awaiting: true }` state). A client uses it to deliver a queued user
 * message without racing a finished job's own wake: if the model is already resuming
 * (a job result is queued or its wake loop is running), the steer must be refused
 * atomically — `false`, nothing on the steering queue, no steering-arrival, no extra
 * loop — so the client keeps the message for the next turn instead of sending it twice
 * or out of order.
 *
 * Harness: the paused-awaiting setup of agent-session-todo-reminder-async-jobs.test.ts
 * (a gated AsyncJobManager job owned by "Main" plus an externally emitted text-only
 * stop), but with the session's REAL delivery sink so a finished job queues its result
 * and wakes the run, and a scripted mock model so every loop start is a counted model
 * call. Model calls block on `modelRelease` so tests can freeze the "wake loop running"
 * state without sleeps.
 */
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => {
	sharedAuthStorage.close();
});

const IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};

const CONDITIONAL = { onlyWhileAwaitingBackgroundWork: true } as const;

describe("AgentSession conditional steer (onlyWhileAwaitingBackgroundWork)", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let manager: AsyncJobManager;
	let mock: MockModel;
	let gates: Array<PromiseWithResolvers<string>>;
	let modelStarted: PromiseWithResolvers<void>;
	let modelRelease: PromiseWithResolvers<void>;
	let queueUpdates: Array<readonly string[]>;

	function textOnlyAssistantMessage(): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text: "started a background job; waiting for it" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	/** Register a job owned by this session that stays running until resolved (with `output`). */
	function registerGatedJob(): { resolve: (output?: string) => void } {
		const gate = Promise.withResolvers<string>();
		gates.push(gate);
		manager.register("bash", "gated background job", async () => await gate.promise, { ownerId: "Main" });
		return { resolve: (output = "background job finished") => gate.resolve(output) };
	}

	/** Pause the run awaiting a running owned job (`agent_pause { awaiting: true }`). */
	async function pauseAwaitingJob(): Promise<{ resolve: (output?: string) => void }> {
		const job = registerGatedJob();
		const msg = textOnlyAssistantMessage();
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [msg] });
		await session.waitForIdle();
		return job;
	}

	/** Whether any model call so far carried `text` in its context. */
	function modelSaw(text: string): boolean {
		return mock.calls.some(call => JSON.stringify(call.context.messages).includes(text));
	}

	/** Spy on the agent's steering push; a refused steer must never reach it (nor the arrival signal it precedes). */
	function spyOnSteeringPush(text: string) {
		const spy = vi.spyOn(session.agent, "steer");
		return () => spy.mock.calls.filter(([message]: [AgentMessage]) => JSON.stringify(message).includes(text));
	}

	function queuedSteering(text: string): string[] {
		return session.getQueuedMessages().steering.filter(entry => entry.includes(text));
	}

	function queueUpdatesMentioning(text: string): Array<readonly string[]> {
		return queueUpdates.filter(steering => steering.some(entry => entry.includes(text)));
	}

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-conditional-steer-");
		manager = new AsyncJobManager({});
		gates = [];
		modelStarted = Promise.withResolvers<void>();
		modelRelease = Promise.withResolvers<void>();
		queueUpdates = [];
		mock = createMockModel({
			handler: async () => {
				modelStarted.resolve();
				await modelRelease.promise;
				return { content: ["resumed"] };
			},
		});

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: sharedModelRegistry,
			agentId: "Main",
			asyncJobManager: manager,
		});
		// The session's own delivery sink stays registered: a finished job must queue its
		// result and wake the run, which is the race these tests pin.
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "queue_update") queueUpdates.push(event.steering);
		});
	});

	afterEach(async () => {
		modelRelease.resolve();
		for (const gate of gates) gate.resolve("done");
		await session.dispose();
		manager.cancelAll();
		await manager.dispose();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("queues and resumes the run while it is paused awaiting a running owned job", async () => {
		await pauseAwaitingJob();
		expect(session.isRunActive).toBe(true);
		expect(session.isAwaitingBackgroundWork).toBe(true);

		const queued = await session.steer("conditional while awaiting", undefined, CONDITIONAL);

		expect(queued).toBe(true);
		expect(queuedSteering("conditional while awaiting")).toHaveLength(1);
		// The queued steer resumes the paused run: the model sees it without the job finishing.
		modelRelease.resolve();
		await session.waitForIdle();
		expect(modelSaw("conditional while awaiting")).toBe(true);
	});

	it("refuses when the finished job's result is already queued to wake the run", async () => {
		const job = await pauseAwaitingJob();
		expect(session.isAwaitingBackgroundWork).toBe(true);
		const resultQueued = Promise.withResolvers<void>();
		const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			const receipt = enqueue(kind, entry);
			resultQueued.resolve();
			return receipt;
		});

		job.resolve();
		await withTimeout(resultQueued.promise, 5_000, "The job result was never queued");
		expect(session.isAwaitingBackgroundWork).toBe(false);
		const steeringPushes = spyOnSteeringPush("late conditional");

		const queued = await session.steer("late conditional", undefined, CONDITIONAL);

		expect(queued).toBe(false);
		expect(queuedSteering("late conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		expect(queueUpdatesMentioning("late conditional")).toEqual([]);
		// Only the job's own wake runs a loop, and it never carries the refused message.
		modelRelease.resolve();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(modelSaw("late conditional")).toBe(false);
	});

	it("refuses while the finished job's result is still being delivered by the job manager", async () => {
		// Seam: a result over the inline limit is spilled to an artifact before the session
		// queues it, so holding `allocateArtifactPath` freezes the delivery inside the job
		// manager: the job is done, but its result has not reached the session's queue yet.
		const allocationStarted = Promise.withResolvers<void>();
		const allocationRelease = Promise.withResolvers<void>();
		vi.spyOn(session.sessionManager, "allocateArtifactPath").mockImplementation(async () => {
			allocationStarted.resolve();
			await allocationRelease.promise;
			return {};
		});
		const job = await pauseAwaitingJob();
		expect(session.isAwaitingBackgroundWork).toBe(true);

		job.resolve("x".repeat(ASYNC_INLINE_RESULT_MAX_CHARS + 1));
		await withTimeout(allocationStarted.promise, 5_000, "The job result never started delivering");
		expect(session.isAwaitingBackgroundWork).toBe(false);
		const steeringPushes = spyOnSteeringPush("in-flight conditional");

		const queued = await session.steer("in-flight conditional", undefined, CONDITIONAL);

		expect(queued).toBe(false);
		expect(queuedSteering("in-flight conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		expect(queueUpdatesMentioning("in-flight conditional")).toEqual([]);
		// Only the delivered result wakes the run, and that loop never carries the refused message.
		allocationRelease.resolve();
		await withTimeout(modelStarted.promise, 5_000, "The job's wake loop never called the model");
		modelRelease.resolve();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(modelSaw("in-flight conditional")).toBe(false);
	});

	it("refuses while the finished job's wake loop is already running", async () => {
		const job = await pauseAwaitingJob();

		job.resolve();
		await withTimeout(modelStarted.promise, 5_000, "The job's wake loop never called the model");
		expect(session.isAwaitingBackgroundWork).toBe(false);
		const steeringPushes = spyOnSteeringPush("late conditional");

		const queued = await session.steer("late conditional", undefined, CONDITIONAL);

		expect(queued).toBe(false);
		expect(queuedSteering("late conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		expect(queueUpdatesMentioning("late conditional")).toEqual([]);
		modelRelease.resolve();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(modelSaw("late conditional")).toBe(false);
	});

	it("re-checks after image preparation: a job finishing during normalization refuses the steer", async () => {
		// Seam: `normalizeModelContextImages` (utils/image-loading) is the image-normalization
		// step `#queueUserMessage` awaits before pushing onto the steering queue. Spying on the
		// module export holds image-bearing calls on a gate, so the job can finish and its wake
		// loop start while this steer is mid-preparation. (The bundled model accepts images, so
		// no vision-description call follows; normalization is the only await held.) A check
		// made only at entry would pass here; the contract requires it at enqueue time.
		const normalizationStarted = Promise.withResolvers<void>();
		const normalizationRelease = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizationStarted.resolve();
			await normalizationRelease.promise;
			return images;
		});
		const job = await pauseAwaitingJob();
		expect(session.isAwaitingBackgroundWork).toBe(true);
		const steeringPushes = spyOnSteeringPush("image conditional");

		const steering = session.steer("image conditional", [IMAGE], CONDITIONAL);
		await withTimeout(normalizationStarted.promise, 5_000, "Image normalization never started");
		job.resolve();
		await withTimeout(modelStarted.promise, 5_000, "The job's wake loop never called the model");
		normalizationRelease.resolve();
		const queued = await steering;

		expect(queued).toBe(false);
		expect(queuedSteering("image conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		expect(queueUpdatesMentioning("image conditional")).toEqual([]);
		modelRelease.resolve();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(modelSaw("image conditional")).toBe(false);
	});

	it("registers no ^model mention when a steer is refused after image preparation", async () => {
		// Mention expansion records each new mention (a journal entry and a delegate agent);
		// a refused conditional steer must leave neither behind.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		vi.spyOn(sharedModelRegistry, "getAvailable").mockReturnValue([model]);
		const normalizationStarted = Promise.withResolvers<void>();
		const normalizationRelease = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizationStarted.resolve();
			await normalizationRelease.promise;
			return images;
		});
		const job = await pauseAwaitingJob();

		const steering = session.steer("delegate to ^anthropic/claude-sonnet-4-5", [IMAGE], CONDITIONAL);
		await withTimeout(normalizationStarted.promise, 5_000, "Image normalization never started");
		job.resolve();
		await withTimeout(modelStarted.promise, 5_000, "The job's wake loop never called the model");
		normalizationRelease.resolve();

		expect(await steering).toBe(false);
		expect(session.modelMentions).toEqual([]);
		expect(
			session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom" && entry.customType === MODEL_MENTION_ENTRY_TYPE),
		).toEqual([]);

		// Once admitted, a conditional steer still expands and records its mention.
		modelRelease.resolve();
		await session.waitForIdle();
		await pauseAwaitingJob();
		expect(await session.steer("delegate to ^anthropic/claude-sonnet-4-5", undefined, CONDITIONAL)).toBe(true);
		expect(session.modelMentions.map(mention => mention.agent)).toEqual(["m1"]);
		await session.waitForIdle();
		expect(modelSaw("delegate to")).toBe(true);
		expect(modelSaw("^anthropic/claude-sonnet-4-5")).toBe(false);
	});

	it("skips the vision description once the caller's request is no longer valid", async () => {
		// Seam: hold normalization, invalidate the request (e.g. the RPC session was replaced),
		// then release. The description step saves the image under the current session's
		// folder and may call a vision model, so a superseded steer must not reach it.
		const normalizationStarted = Promise.withResolvers<void>();
		const normalizationRelease = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizationStarted.resolve();
			await normalizationRelease.promise;
			return images;
		});
		vi.spyOn(imageVisionFallback, "shouldDescribeImagesForTextModel").mockReturnValue(true);
		const describe = vi.spyOn(imageVisionFallback, "describeAttachedImagesForTextModel").mockResolvedValue([]);
		await pauseAwaitingJob();
		let valid = true;

		const steering = session.steer("superseded image", [IMAGE], { ...CONDITIONAL, isStillValid: () => valid });
		await withTimeout(normalizationStarted.promise, 5_000, "Image normalization never started");
		valid = false;
		normalizationRelease.resolve();

		expect(await steering).toBe(false);
		expect(describe).not.toHaveBeenCalled();
		expect(queuedSteering("superseded image")).toEqual([]);
	});

	it("refuses on an idle session with no run, starting nothing", async () => {
		expect(session.isAwaitingBackgroundWork).toBe(false);
		const steeringPushes = spyOnSteeringPush("idle conditional");

		const queued = await session.steer("idle conditional", undefined, CONDITIONAL);

		expect(queued).toBe(false);
		expect(queuedSteering("idle conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		modelRelease.resolve();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(session.isRunActive).toBe(false);
	});

	it("refuses mid-stream, leaving the streaming turn to finish alone", async () => {
		const prompting = session.prompt("start a turn");
		await withTimeout(modelStarted.promise, 5_000, "The prompt never called the model");
		expect(session.isStreaming).toBe(true);
		expect(session.isAwaitingBackgroundWork).toBe(false);
		const steeringPushes = spyOnSteeringPush("streaming conditional");

		const queued = await session.steer("streaming conditional", undefined, CONDITIONAL);

		expect(queued).toBe(false);
		expect(queuedSteering("streaming conditional")).toEqual([]);
		expect(steeringPushes()).toEqual([]);
		modelRelease.resolve();
		await prompting;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(modelSaw("streaming conditional")).toBe(false);
	});

	it("still queues an unconditional steer in the same race state and reports it queued", async () => {
		const job = await pauseAwaitingJob();

		job.resolve();
		await withTimeout(modelStarted.promise, 5_000, "The job's wake loop never called the model");

		const queued = await session.steer("plain steer");

		expect(queuedSteering("plain steer")).toHaveLength(1);
		expect(queued).toBe(true);
		modelRelease.resolve();
		await session.waitForIdle();
		expect(modelSaw("plain steer")).toBe(true);
	});
});
