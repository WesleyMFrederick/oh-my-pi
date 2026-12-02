import { afterEach, describe, expect, it } from "bun:test";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

/**
 * RPC conditional steer: `{ type: "steer", onlyWhileAwaitingBackgroundWork: true }`.
 * A client (Paseo) checks the `ready` frame's `supportsConditionalSteer` before sending
 * the field, then reads `data.queued` to know whether omp took the message or the client
 * must keep it. A refused steer must queue nothing, so it never surfaces later as a
 * duplicate of the message the client re-sends.
 *
 * The runtime is a real AgentSession in `runRpcMode` in a child process (stdout is the
 * protocol channel); only the model is scripted. With PAUSE_AWAITING_JOB=1 it starts
 * paused awaiting a held background job owned by the session, the
 * `agent_pause { awaiting: true }` state; otherwise it starts idle.
 */
const resolve = (specifier: string) => JSON.stringify(Bun.resolveSync(specifier, import.meta.dir));

const RUNTIME = `
import * as path from "node:path";
import { Agent } from ${resolve("@oh-my-pi/pi-agent-core")};
import { createMockModel } from ${resolve("@oh-my-pi/pi-ai/providers/mock")};
import { getBundledModel } from ${resolve("@oh-my-pi/pi-catalog/models")};
import { AsyncJobManager } from ${resolve("@oh-my-pi/pi-coding-agent/async")};
import { ModelRegistry } from ${resolve("@oh-my-pi/pi-coding-agent/config/model-registry")};
import { Settings } from ${resolve("@oh-my-pi/pi-coding-agent/config/settings")};
import { runRpcMode } from ${resolve("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode")};
import { AgentSession } from ${resolve("@oh-my-pi/pi-coding-agent/session/agent-session")};
import { AuthStorage } from ${resolve("@oh-my-pi/pi-coding-agent/session/auth-storage")};
import { SessionManager } from ${resolve("@oh-my-pi/pi-coding-agent/session/session-manager")};

globalThis.fetch = async () => { throw new Error("Offline conditional-steer fixture refuses network"); };
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const mock = createMockModel({ handler: { content: ["Handled"] } });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const manager = new AsyncJobManager({});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(process.cwd()),
	settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
	modelRegistry,
	agentId: "Main",
	asyncJobManager: manager,
});
if (Bun.env.PAUSE_AWAITING_JOB === "1") {
	manager.register(
		"bash",
		"held background job",
		({ signal }) => {
			const done = Promise.withResolvers();
			signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
			return done.promise;
		},
		{ ownerId: "Main" },
	);
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "waiting for the background job" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		timestamp: Date.now(),
	};
	session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	await session.waitForIdle();
	if (!session.isRunActive) throw new Error("fixture failed to pause awaiting the background job");
}
await runRpcMode(session);
`;

type Frame = Record<string, unknown>;

interface Runtime {
	send(command: Frame): Promise<void>;
	waitFor(predicate: (frame: Frame) => boolean, label: string): Promise<Frame>;
	response(id: string): Promise<Frame>;
}

describe("RPC conditional steer", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function startRuntime(pauseAwaitingJob: boolean): Promise<Runtime> {
		const temp = await TempDir.create("@rpc-conditional-steer-");
		cleanups.push(async () => {
			try {
				await temp.remove();
			} catch {}
		});
		const runtimePath = temp.join("runtime.ts");
		await Bun.write(runtimePath, RUNTIME);
		const child = Bun.spawn([process.execPath, runtimePath], {
			cwd: temp.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: temp.join("home"),
				PI_CODING_AGENT_DIR: temp.join("agent"),
				XDG_CONFIG_HOME: temp.join("config"),
				XDG_DATA_HOME: temp.join("data"),
				XDG_CACHE_HOME: temp.join("cache"),
				CI: "true",
				PI_NO_TITLE: "1",
				PAUSE_AWAITING_JOB: pauseAwaitingJob ? "1" : "0",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 30_000,
		});
		let stderrText = "";
		void new Response(child.stderr).text().then(text => {
			stderrText = text;
		});
		cleanups.push(async () => {
			child.kill();
			await child.exited;
		});

		const frames: Frame[] = [];
		const waiters: Array<{ predicate: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
		void (async () => {
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(frame)) continue;
				frames.push(frame);
				for (const waiter of [...waiters]) {
					if (!waiter.predicate(frame)) continue;
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve(frame);
				}
			}
		})();

		const waitFor = (predicate: (frame: Frame) => boolean, label: string): Promise<Frame> => {
			const seen = frames.find(predicate);
			if (seen) return Promise.resolve(seen);
			const { promise, resolve } = Promise.withResolvers<Frame>();
			waiters.push({ predicate, resolve });
			return withTimeout(promise, 20_000, `Timed out waiting for ${label}. Stderr: ${stderrText}`);
		};
		return {
			async send(command) {
				child.stdin.write(`${JSON.stringify(command)}\n`);
				await child.stdin.flush();
			},
			waitFor,
			response: id => waitFor(frame => frame.type === "response" && frame.id === id, `response ${id}`),
		};
	}

	it("advertises conditional steer and queues it while paused awaiting background work", async () => {
		const runtime = await startRuntime(true);
		const ready = await runtime.waitFor(frame => frame.type === "ready", "ready frame");
		expect(ready.supportsConditionalSteer).toBe(true);

		await runtime.send({
			id: "s1",
			type: "steer",
			message: "conditional while awaiting",
			onlyWhileAwaitingBackgroundWork: true,
		});

		expect(await runtime.response("s1")).toMatchObject({
			type: "response",
			command: "steer",
			success: true,
			data: { queued: true },
		});
	}, 30_000);

	it("refuses a conditional steer when not awaiting background work, queueing nothing", async () => {
		const runtime = await startRuntime(false);
		await runtime.waitFor(frame => frame.type === "ready", "ready frame");

		await runtime.send({ id: "s1", type: "steer", message: "refused steer", onlyWhileAwaitingBackgroundWork: true });
		expect(await runtime.response("s1")).toMatchObject({
			type: "response",
			command: "steer",
			success: true,
			data: { queued: false, reason: "not_awaiting_background_work" },
		});

		await runtime.send({ id: "state", type: "get_state" });
		const state = await runtime.response("state");
		expect(state.data).toMatchObject({ queuedMessages: { steering: [], followUp: [] } });

		// A later turn must never deliver the refused message.
		await runtime.send({ id: "probe", type: "prompt", message: "probe turn" });
		await runtime.waitFor(frame => frame.type === "prompt_result" && frame.id === "probe", "probe prompt_result");
		await runtime.send({ id: "messages", type: "get_messages" });
		const messages = await runtime.response("messages");
		expect(JSON.stringify(messages.data)).toContain("probe turn");
		expect(JSON.stringify(messages.data)).not.toContain("refused steer");
	}, 30_000);

	it("keeps the unconditional steer response without data", async () => {
		const runtime = await startRuntime(true);
		await runtime.waitFor(frame => frame.type === "ready", "ready frame");

		await runtime.send({ id: "s1", type: "steer", message: "plain steer" });
		const response = await runtime.response("s1");

		expect(response).toMatchObject({ type: "response", command: "steer", success: true });
		expect(response).not.toHaveProperty("data");
	}, 30_000);
});
