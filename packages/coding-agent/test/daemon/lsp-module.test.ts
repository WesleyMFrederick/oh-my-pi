/**
 * Contract of the daemon `lsp` module (shared language servers) and of the
 * `lsp/client.ts` connector in front of it. Each test runs a real daemon in a
 * private runtime dir and a fake stdio language server
 * (`test/fixtures/fake-language-server.ts`) that reports what it observed.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonClient, probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type {
	ChildExit,
	ManagedChild,
	ModuleClient,
	ModuleContext,
	ModuleTunnel,
	ModuleUnit,
} from "@oh-my-pi/pi-coding-agent/daemon/module";
import { lspModule } from "@oh-my-pi/pi-coding-agent/daemon/modules/lsp";
import type { DaemonClient, DaemonTunnel } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { encodeMessageFrame, MessageFramer } from "@oh-my-pi/pi-coding-agent/jsonrpc/message-framing";
import {
	getOrCreateClient,
	holdSharedLsp,
	LspServerQueueTimeoutError,
	sendRequest,
	shutdownAll,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import { getConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_RESERVATION_EXPIRED_ERROR,
	LSP_SERVER_QUEUE_TIMEOUT_ERROR,
	LSP_UNRESERVE_METHOD,
	type LspAcquireParams,
	type LspAcquireResult,
	type LspServerParams,
	type LspUnitParams,
	lspInstanceKey,
	MUX_ATTACH_REFUSED_METHOD,
	MUX_SERVER_EXITED_METHOD,
	muxServerKey,
} from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";
import { Process } from "@oh-my-pi/pi-natives";
import { ptree } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-language-server.ts");
const BASE_ENV: Record<string, string> = { PATH: process.env.PATH ?? "" };
for (const name of ["HOME", "TMPDIR"]) {
	const value = process.env[name];
	if (value) BASE_ENV[name] = value;
}

interface RpcMessage {
	id?: string | number;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

interface FakeState {
	pid: number;
	ppid: number;
	initializeCount: number;
	open: string[];
	closed: string[];
	requestIds: Array<string | number>;
	env: { mark: string | null; daemonDir: string | null };
}

interface InitializeResult {
	serverInfo: { name: string; version: string };
}

let harness: IsolatedDaemon;
let cwd = "";
const sessions: LspSession[] = [];

/** One client session on an attached `lsp` unit tunnel, speaking framed JSON-RPC. */
class LspSession {
	readonly messages: RpcMessage[] = [];
	readonly closed: Promise<void>;
	readonly #tunnel: DaemonTunnel;
	readonly #framer = new MessageFramer(Buffer.alloc(0));
	#nextId = 1;

	constructor(tunnel: DaemonTunnel) {
		this.#tunnel = tunnel;
		const closed = Promise.withResolvers<void>();
		this.closed = closed.promise;
		tunnel.start(
			chunk => {
				this.#framer.push(chunk);
				for (const text of this.#framer.drain(() => {})) this.messages.push(JSON.parse(text) as RpcMessage);
			},
			() => closed.resolve(),
		);
	}

	send(data: Uint8Array): void {
		this.#tunnel.send(data);
	}

	notify(method: string, params: unknown): void {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", method, params }));
	}

	async request<T>(method: string, params: unknown, id: number = this.#nextId++): Promise<T> {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", id, method, params }));
		const response = await this.response(id);
		if (response.error !== undefined) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
		return response.result as T;
	}

	response(id: string | number): Promise<RpcMessage> {
		return waitFor(() => this.messages.find(m => m.id === id && m.method === undefined), `response ${id}`);
	}

	/** Full handshake; returns the `initialize` result this session saw. */
	async initialize(initializationOptions: unknown = {}): Promise<InitializeResult> {
		const params = { processId: process.pid, rootUri: null, capabilities: {}, initializationOptions };
		const result = await this.request<InitializeResult>("initialize", params);
		this.notify("initialized", {});
		return result;
	}

	/** The fake server's observations; its pid is killed on teardown. */
	async state(): Promise<FakeState> {
		const state = await this.request<FakeState>("fake/state", {});
		harness.track(state.pid);
		return state;
	}

	close(): void {
		this.#tunnel.close();
	}
}

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
	cwd = await fs.realpath(harness.dir);
});

afterEach(async () => {
	await shutdownAll();
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) session.close();
	await harness.dispose();
});

async function daemon(): Promise<DaemonClient> {
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	return client;
}

function serverParams(overrides: Partial<LspServerParams> = {}): LspServerParams {
	return { command: process.execPath, args: ["run", FIXTURE], cwd, ...overrides };
}

/** Queue parameters of an `acquire` on top of the server identity. */
type QueueParams = Omit<LspAcquireParams, keyof LspServerParams>;

function acquire(client: DaemonClient, server: LspServerParams, queue: QueueParams = {}): Promise<LspAcquireResult> {
	return client.call<LspAcquireResult>(LSP_MODULE_KIND, LSP_ACQUIRE_METHOD, { ...server, ...queue });
}

/** Acquire instance 0 of `server` once the daemon noticed the previous session detached; unreserve others. */
async function acquireIdle(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	const first = lspInstanceKey(muxServerKey(server), 0);
	return waitFor(async () => {
		const reservation = await acquire(client, server);
		if (reservation.key === first) return reservation;
		await client.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, reservation);
		return undefined;
	}, `idle instance of ${first}`);
}

/** Acquire (unless given a reservation), open and attach a session to `server`. */
async function connect(
	client: DaemonClient,
	server: LspServerParams,
	options: { reservation?: LspAcquireResult; spawnEnv?: Record<string, string>; queue?: QueueParams } = {},
): Promise<LspSession> {
	const reservation = options.reservation ?? (await acquire(client, server, options.queue));
	const spawnEnv = options.spawnEnv ?? { ...BASE_ENV, ...server.env };
	const { scope, key } = reservation;
	const opened = await client.open({ kind: LSP_MODULE_KIND, scope, key, params: { ...server, spawnEnv } });
	const session = new LspSession(await client.attach(opened.unit.id, reservation.token));
	sessions.push(session);
	return session;
}

/** A server identity distinct from the default one (and from other flavors). */
function flavor(name: string): LspServerParams {
	return serverParams({ env: { FAKE_LS_FLAVOR: name } });
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function lspUnitCount(client: DaemonClient): Promise<number> {
	return (await client.request({ op: "list", kind: LSP_MODULE_KIND })).units.length;
}

describe("daemon lsp module", () => {
	test("a sequential session reuses the idle server: cached initialize, departed session's documents and late answers cleaned up", async () => {
		const client = await daemon();
		const server = serverParams();
		const uri = `file://${path.join(cwd, "a.ts")}`;
		const first = await connect(client, server);
		const firstInit = await first.initialize();
		first.notify("textDocument/didOpen", {
			textDocument: { uri, languageId: "typescript", version: 1, text: "let a = 1;\n" },
		});
		first.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { value: "first", hold: true } }),
		);
		const firstState = await first.state();
		expect(firstState.open).toEqual([uri]);
		first.close();

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		// No second initialize reaches the server.
		expect(await second.initialize()).toEqual(firstInit);
		expect(await second.request("fake/echo", { value: "second" }, 50)).toEqual({ value: "second" });
		// Release the departed session's held request, then wait until the server answered it.
		second.notify("fake/release", {});
		await second.request("fake/drain", {});
		const state = await second.state();

		expect(state).toMatchObject({ pid: firstState.pid, initializeCount: 1, open: [], closed: [uri] });
		const answers = second.messages.filter(m => m.id === 50 && m.method === undefined);
		expect(answers.map(m => m.result)).toEqual([{ value: "second" }]);
		expect(new Set(state.requestIds).size).toBe(state.requestIds.length);
	});

	test("two concurrent sessions with the same server identity get two server processes", async () => {
		const client = await daemon();
		const server = serverParams();
		const firstReservation = await acquire(client, server);
		const secondReservation = await acquire(client, server);
		expect(secondReservation.key).not.toBe(firstReservation.key);

		const first = await connect(client, server, { reservation: firstReservation });
		const second = await connect(client, server, { reservation: secondReservation });
		await Promise.all([first.initialize(), second.initialize()]);
		const [a, b] = await Promise.all([first.state(), second.state()]);
		expect(a.pid).not.toBe(b.pid);
		expect([a.initializeCount, b.initializeCount]).toEqual([1, 1]);
	});

	test.each<{ name: string; a: Partial<LspServerParams>; b: Partial<LspServerParams> }>([
		{ name: "env overlay", a: { env: { FAKE_LS_FLAVOR: "a" } }, b: { env: { FAKE_LS_FLAVOR: "b" } } },
		{ name: "initializationOptions", a: { initializationOptions: { a: 1 } }, b: { initializationOptions: { b: 1 } } },
	])("a different $name never reuses an idle server started with another", async ({ a, b }) => {
		const client = await daemon();
		const first = await connect(client, serverParams(a));
		await first.initialize(a.initializationOptions);
		const firstState = await first.state();
		first.close();

		const second = await connect(client, serverParams(b));
		await second.initialize(b.initializationOptions);
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondState.initializeCount).toBe(1);
	});

	test("a server exit delivers omp/muxServerExited with the exit code and the next acquire starts a fresh server", async () => {
		const client = await daemon();
		const server = serverParams();
		const first = await connect(client, server);
		await first.initialize();
		const firstState = await first.state();
		first.notify("fake/exit", { code: 3 });

		const exited = await waitFor(
			() => first.messages.find(m => m.method === MUX_SERVER_EXITED_METHOD),
			"exit notification",
		);
		expect(exited.params).toMatchObject({ code: 3 });
		await first.closed;

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		const secondInit = await second.initialize();
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondInit.serverInfo.version).toBe(String(secondState.pid));
		expect(secondState.initializeCount).toBe(1);
	});

	test("the server runs with the client-supplied env and reassembles frames split across chunks both ways", async () => {
		const client = await daemon();
		const spawnEnv = { ...BASE_ENV, FAKE_LS_MARK: "from-client" };
		const session = await connect(client, serverParams(), { spawnEnv });
		await session.initialize();
		const state = await session.state();
		expect(state.ppid).toBe(client.welcome.daemon.pid);
		expect(state.env).toEqual({ mark: "from-client", daemonDir: null });

		const echo = (id: number, value: string) =>
			encodeMessageFrame({ jsonrpc: "2.0", id, method: "fake/echo", params: { value } });
		const whole = echo(70, "whole");
		const splitHeader = echo(71, "split in header");
		const splitBody = echo(72, "split in body");
		const cut = splitBody.indexOf("\r\n\r\n") + 7;
		// Each send completes one request and starts the next. Its answer proves the daemon read that chunk, so the
		// rest of the started frame arrives in a later one.
		session.send(Buffer.concat([whole, splitHeader.subarray(0, 9)]));
		expect((await session.response(70)).result).toEqual({ value: "whole" });
		session.send(Buffer.concat([splitHeader.subarray(9), splitBody.subarray(0, cut)]));
		expect((await session.response(71)).result).toEqual({ value: "split in header" });
		session.send(splitBody.subarray(cut));
		expect((await session.response(72)).result).toEqual({ value: "split in body" });
		expect(await session.request("fake/split", { value: "server-split" })).toEqual({ value: "server-split" });
	});
});

describe("lsp client shared-server connector", () => {
	let hold: { set(enabled: boolean): void; release(): void } | undefined;
	const fixtureConfig = { command: process.execPath, args: ["run", FIXTURE], fileTypes: [".ts"], rootMarkers: [] };

	beforeEach(() => {
		hold = holdSharedLsp(true);
	});

	afterEach(() => {
		hold?.release();
		hold = undefined;
	});

	async function fixtureServerParent(): Promise<number> {
		const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
		const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
		harness.track(state.pid);
		return state.ppid;
	}

	test("with the lsp module the server runs under the daemon; a failed open releases its reservation", async () => {
		const client = await daemon();
		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);

		const missing = path.join(cwd, "no-such-language-server");
		await expect(getOrCreateClient({ ...fixtureConfig, command: missing, args: [] }, cwd, 20_000)).rejects.toThrow();
		// The connector keys the server exactly like this: no lspmux env, `{}` initialization options.
		const server: LspServerParams = { command: missing, args: [], cwd, initializationOptions: {} };
		expect((await acquireIdle(client, server)).key).toBe(muxServerKey(server));
	});

	test("a startup cancelled while attaching to the shared server does not fail later acquisitions", async () => {
		const client = await daemon();
		const cancelled = new AbortController();
		cancelled.abort(new Error("cancelled by caller"));
		await expect(getOrCreateClient(fixtureConfig, cwd, 20_000, cancelled.signal)).rejects.toBe(
			cancelled.signal.reason,
		);

		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);
	});

	test.each([true, false])("a timed-out LSP startup (shared: %p) reaps its launcher and descendant", async shared => {
		hold?.set(shared);
		const owner = shared ? (await daemon()).welcome.daemon.pid : process.pid;
		const marker = path.join(cwd, "launcher.json");
		const launcher = `
			const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"], {
				stdin: "ignore", stdout: "inherit", stderr: "inherit"
			});
			await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, child: child.pid }));
			await child.exited;
		`;
		const config = {
			...fixtureConfig,
			command: "broken-launcher",
			resolvedCommand: process.execPath,
			args: ["-e", launcher],
		};
		// The real launcher and daemon run in other processes; fake clocks cannot drive their exits.
		const result = (
			shared
				? getOrCreateClient(config, cwd, 2_000)
				: getOrCreateClient(config, cwd, undefined, AbortSignal.timeout(2_000))
		).catch((error: unknown) => error);
		const record = await waitFor(async () => {
			const file = Bun.file(marker);
			const text = (await file.exists()) ? await file.text() : "";
			return text.endsWith("}") ? (JSON.parse(text) as { pid: number; ppid: number; child: number }) : undefined;
		}, "launcher PID record");
		harness.track(record.pid, record.child);
		expect(record.ppid).toBe(owner);
		const error = await result;
		if (!(error instanceof Error)) throw new Error("Expected the startup to fail");
		expect(error.message).toContain(process.execPath);
		expect(error.message).toMatch(/timed out/i);

		await waitFor(
			() => [record.pid, record.child].every(pid => Process.fromPid(pid)?.status() !== "running"),
			"launcher and descendant to exit",
			3_000,
		);
	});

	test("a daemon without the lsp capability makes the client spawn the server itself instead of acquiring", async () => {
		const calls: string[] = [];
		const stub = {
			welcome: { v: 1, daemon: { pid: 1, build: "stub", startedAt: 0 }, caps: {} },
			call: async (module: string, method: string) => {
				calls.push(`${module}.${method}`);
				throw new Error("stub daemon has no lsp module");
			},
		} as unknown as DaemonClient;
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(stub);

		expect(await fixtureServerParent()).toBe(process.pid);
		expect(calls).toEqual([]);
	});

	test("a client whose configured server limit is reached fails with LspServerQueueTimeoutError and starts no local server", async () => {
		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ maxServers: 1 }));
		// A session loads its config before it starts servers; project files count only once loaded under a policy allowing them.
		expect(getConfig(cwd).maxServers).toBe(1);
		const client = await daemon();
		const busy = await connect(client, flavor("busy"), { queue: { maxServers: 1 } });
		await busy.initialize();
		await busy.state();
		const spawn = vi.spyOn(ptree, "spawn");

		const error = await getOrCreateClient(fixtureConfig, cwd, 1_000).then(
			() => undefined,
			(failure: unknown) => failure,
		);

		expect(error).toBeInstanceOf(LspServerQueueTimeoutError);
		expect(spawn).not.toHaveBeenCalled();
		expect(await lspUnitCount(client)).toBe(1);
	});

	test("a refused attach is not remembered as an initialization failure: the next call acquires again and gets a server", async () => {
		const client = await daemon();
		const realAttach = client.attach.bind(client);
		// A token the daemon never issued stands in for one whose reservation expired.
		vi.spyOn(client, "attach").mockImplementationOnce((unit, _channel, signal) =>
			realAttach(unit, "stale-token", signal),
		);

		const error = await getOrCreateClient(fixtureConfig, cwd, 20_000).then(
			() => undefined,
			(failure: unknown) => failure,
		);
		// The connector names the server command in front of the daemon's refusal.
		expect(error instanceof Error ? error.message : String(error)).toContain(`: ${LSP_RESERVATION_EXPIRED_ERROR}:`);

		const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
		const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
		harness.track(state.pid);
		expect(state.ppid).toBe(client.welcome.daemon.pid);
	});
});

describe("lsp server limit", () => {
	test("with the limit reached, a new identity stops the lingering server and starts its own", async () => {
		const client = await daemon();
		const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
		await first.initialize();
		const firstState = await first.state();
		first.close();

		const second = await connect(client, flavor("b"), { queue: { maxServers: 1, waitMs: 10_000 } });
		await second.initialize();
		const secondState = await second.state();

		expect(secondState.pid).not.toBe(firstState.pid);
		expect(isAlive(firstState.pid)).toBe(false);
	});

	test("at the limit, a lingering higher instance of the identity is reused after instance 0 exited", async () => {
		const client = await daemon();
		const queue: QueueParams = { maxServers: 2, waitMs: 10_000 };
		const zero = await connect(client, flavor("a"), { queue });
		await zero.initialize();
		const zeroState = await zero.state();
		const one = await connect(client, flavor("a"), { queue });
		await one.initialize();
		const oneState = await one.state();
		expect(oneState.pid).not.toBe(zeroState.pid);

		// Instance 0 exits while instance 1 stays attached; the acquire for b waits for that exit.
		process.kill(zeroState.pid, "SIGKILL");
		const other = await connect(client, flavor("b"), { queue });
		await other.initialize();
		await other.state();

		// Instance 1 lingers; at the limit the acquire must reuse it, not stop it for a fresh instance 0.
		one.close();
		const reused = await connect(client, flavor("a"), { queue });
		await reused.initialize();
		expect((await reused.state()).pid).toBe(oneState.pid);
	});

	test("with every server attached, the waiter expires with LspServerQueueTimeoutError and no second server starts", async () => {
		const client = await daemon();
		const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
		await first.initialize();
		await first.state();

		const error = await acquire(client, flavor("b"), { maxServers: 1, waitMs: 1_500 }).then(
			() => undefined,
			(failure: unknown) => failure,
		);

		expect(error instanceof Error ? error.message : String(error)).toMatch(
			/^LspServerQueueTimeoutError: All 1 language servers are in use; waited \d+(\.\d+)? s\./,
		);
		expect(await lspUnitCount(client)).toBe(1);
	});

	test("waiters behind an attached session are granted in arrival order as slots free", async () => {
		const client = await daemon();
		const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
		await first.initialize();
		await first.state();
		const queue: QueueParams = { maxServers: 1, waitMs: 20_000 };
		const granted: string[] = [];
		const waitB = acquire(client, flavor("b"), queue).then(reservation => {
			granted.push("b");
			return reservation;
		});
		const waitC = acquire(client, flavor("c"), queue).then(reservation => {
			granted.push("c");
			return reservation;
		});
		// Real pause: nothing in-process signals that the daemon is still holding both waiters.
		await Bun.sleep(300);
		expect(granted).toEqual([]);

		first.close();
		const second = await connect(client, flavor("b"), { reservation: await waitB });
		await second.initialize();
		await second.state();
		expect(granted).toEqual(["b"]);

		second.close();
		await waitC;
		expect(granted).toEqual(["b", "c"]);
	});

	test("a stale reservation neither opens nor attaches the instance another client reserved since, before or after that client attached", async () => {
		const client = await daemon();
		const other = await probeDaemon();
		if (!other) throw new Error("no daemon to reach on a second connection");
		try {
			const server = flavor("a");
			const queue: QueueParams = { maxServers: 1 };
			const params: LspUnitParams = { ...server, spawnEnv: { ...BASE_ENV, ...server.env }, maxServers: 1 };
			const stale = await acquire(client, server, queue);
			// Dropping the reservation stands in for its expiry.
			await client.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, stale);
			const fresh = await acquire(other, server, queue);
			expect(fresh.key).toBe(stale.key);

			const unit = { kind: LSP_MODULE_KIND, scope: stale.scope, key: stale.key, params };
			const openError = await client.open(unit).then(
				() => undefined,
				(failure: unknown) => failure,
			);
			expect(openError instanceof Error ? openError.message : String(openError)).toStartWith(
				`${LSP_RESERVATION_EXPIRED_ERROR}:`,
			);

			// The owner opens the unit; until it attaches, its reservation stays held.
			const owned = await other.open(unit);
			// The late open adopts the running unit; the daemon refuses the stale token's tunnel.
			const adopted = await client.open(unit);
			const early = new LspSession(await client.attach(adopted.unit.id, stale.token));
			sessions.push(early);
			await early.closed;

			const owner = new LspSession(await other.attach(owned.unit.id, fresh.token));
			sessions.push(owner);
			await owner.initialize();
			await owner.state();
			const late = new LspSession(await client.attach(adopted.unit.id, stale.token));
			sessions.push(late);
			await late.closed;

			for (const refused of [early, late]) {
				expect(refused.messages.map(message => message.method)).toEqual([MUX_ATTACH_REFUSED_METHOD]);
				expect(refused.messages[0]?.params).toMatchObject({
					message: expect.stringMatching(new RegExp(`^${LSP_RESERVATION_EXPIRED_ERROR}:`)),
				});
			}
			expect(await owner.request<{ value: string }>("fake/echo", { value: "owner" })).toEqual({ value: "owner" });
		} finally {
			other.close();
		}
	});

	test("acquires whose client disconnects during the cwd lookup hold no slot, so a live caller at limit 1 gets a server", async () => {
		const client = await daemon();
		const dead = await probeDaemon();
		if (!dead) throw new Error("no daemon to reach on a second connection");
		const server = flavor("a");
		const queue: QueueParams = { maxServers: 1, waitMs: 20_000 };
		// Many acquires keep cwd lookups in flight when the daemon sees the connection close.
		const abandoned = Array.from({ length: 50 }, () => acquire(dead, server, queue).catch(() => undefined));
		// Real yield: the requests go out on the next turn; nothing in-process signals they were written.
		await Bun.sleep(0);
		dead.close();
		await Promise.all(abandoned);

		const reservation = await acquire(client, server, { maxServers: 1, waitMs: 5_000 });
		const session = await connect(client, server, { reservation });
		await session.initialize();
		expect((await session.state()).ppid).toBe(client.welcome.daemon.pid);
	});
});

/** The `lsp` module driven in-process: fake server processes and tunnels, every cwd lookup in memory. */
describe("lsp server queue order", () => {
	interface FakeChild extends ManagedChild {
		exit(): void;
		/** Settles once the module asks the server to shut down or kills it. */
		shutdownRequested: Promise<void>;
	}

	const queue: QueueParams = { maxServers: 2, waitMs: 60_000 };
	/** What a client sends after its handshake; a server no session initialized is killed rather than kept. */
	const INITIALIZED = encodeMessageFrame({ jsonrpc: "2.0", method: "initialized", params: {} });
	const children: FakeChild[] = [];
	const units = new Map<string, ModuleUnit>();
	let stall: { dir: string; lookup: PromiseWithResolvers<string> } | undefined;

	function fakeChild(): FakeChild {
		const pid = 1_000_000 + children.length;
		// Now, not 0: the module times a startup from it and kills a server past its deadline.
		const startedAt = Date.now();
		const exited = Promise.withResolvers<ChildExit>();
		const shutdown = Promise.withResolvers<void>();
		const framer = new MessageFramer(Buffer.alloc(0));
		return {
			pid,
			write: data => {
				framer.push(Buffer.from(data));
				for (const text of framer.drain(() => {})) {
					if ((JSON.parse(text) as RpcMessage).method === "shutdown") shutdown.resolve();
				}
				return true;
			},
			drained: async () => {},
			onStdout: () => {},
			onStderr: () => {},
			exited: exited.promise,
			kill: () => shutdown.resolve(),
			pauseOutput: async () => {},
			resumeOutput: () => {},
			closeInput: () => {},
			state: () => ({ pid, startedAt, stdin: -1, stdout: -1, stderr: -1 }),
			exit: () => exited.resolve({ exitCode: 0 }),
			shutdownRequested: shutdown.promise,
		};
	}

	const context: ModuleContext = {
		stateDir: "",
		spawn: () => {
			const child = fakeChild();
			children.push(child);
			return child;
		},
		adoptChild: () => undefined,
		changed: () => {},
		unit: (scope, key) => units.get(`${JSON.stringify(scope)}\0${key}`),
	};

	function moduleClient(connectionId: string): ModuleClient {
		return { connectionId, pid: process.pid, build: "test" };
	}

	/** Daemon side of a tunnel; `close` ends the session as a client disconnect would. */
	function fakeTunnel(client: ModuleClient): ModuleTunnel & { receive(data: Uint8Array): void } {
		let onData: ((data: Uint8Array) => void) | undefined;
		let onClose: (() => void) | undefined;
		let open = true;
		return {
			client,
			send: () => true,
			drained: async () => {},
			start: (data, close) => {
				onData = data;
				onClose = close;
			},
			close: () => {
				if (!open) return;
				open = false;
				onClose?.();
			},
			receive: data => onData?.(data),
		};
	}

	function server(name: string): LspServerParams {
		return { command: "fake-ls", args: [], cwd, env: { FAKE_LS_FLAVOR: name } };
	}

	async function acquireIn(
		client: ModuleClient,
		params: LspServerParams,
		overrides: QueueParams = {},
	): Promise<LspAcquireResult> {
		return (await lspModule.call?.(
			context,
			LSP_ACQUIRE_METHOD,
			{ ...params, ...queue, ...overrides },
			client,
			undefined,
		)) as LspAcquireResult;
	}

	/** Acquire, start and attach `params`' server for `client`. */
	async function startServer(
		client: ModuleClient,
		params: LspServerParams,
	): Promise<{ tunnel: ModuleTunnel; child: FakeChild }> {
		const reservation = await acquireIn(client, params);
		const spawned = children.length;
		const unit = await lspModule.open(context, {
			unitId: reservation.key,
			scope: reservation.scope,
			key: reservation.key,
			params: { ...params, spawnEnv: {}, maxServers: queue.maxServers },
			client,
		});
		units.set(`${JSON.stringify(reservation.scope)}\0${reservation.key}`, unit);
		const tunnel = fakeTunnel(client);
		await unit.attach(tunnel, reservation.token);
		tunnel.receive(INITIALIZED);
		const child = children[spawned];
		if (!child) throw new Error("the module started no server process");
		return { tunnel, child };
	}

	/** Nothing here waits on I/O: one timer turn runs every pending promise job. */
	function drain(): Promise<void> {
		return Bun.sleep(0);
	}

	beforeEach(() => {
		vi.spyOn(fs, "realpath").mockImplementation((async (target: string) =>
			stall && target === stall.dir ? stall.lookup.promise : target) as typeof fs.realpath);
	});

	afterEach(async () => {
		stall?.lookup.resolve(stall.dir);
		stall = undefined;
		await lspModule.dispose?.();
		for (const child of children.splice(0)) child.exit();
		units.clear();
		await drain();
	});

	test("a client disconnecting during a stalled cwd lookup fails its acquire at once and lets later callers in, in call order", async () => {
		const gone = moduleClient("gone");
		stall = { dir: path.join(cwd, "stalled"), lookup: Promise.withResolvers<string>() };
		const abandoned = acquireIn(gone, { ...server("a"), cwd: stall.dir });
		const first = acquireIn(moduleClient("first"), server("a"));
		const second = acquireIn(moduleClient("second"), server("b"));
		const thirdClient = moduleClient("third");
		const third = acquireIn(thirdClient, server("c"));

		const settled = { abandoned: false, first: false, second: false };
		let abandonedError: unknown;
		abandoned.then(
			() => {
				settled.abandoned = true;
			},
			error => {
				settled.abandoned = true;
				abandonedError = error;
			},
		);
		const markSettled = (name: "first" | "second") => () => {
			settled[name] = true;
		};
		first.then(markSettled("first"), markSettled("first"));
		second.then(markSettled("second"), markSettled("second"));

		lspModule.disconnected?.(gone);
		await drain();
		// Checked synchronously, so a regression that leaves these pending fails instead of hanging.
		expect(settled).toEqual({ abandoned: true, first: true, second: true });
		expect(String(abandonedError)).toContain("client disconnected");
		// The limit is 2: the two callers right after the abandoned one get it, in call order.
		expect((await first).key).toBe(lspInstanceKey(muxServerKey(server("a")), 0));
		expect((await second).key).toBe(lspInstanceKey(muxServerKey(server("b")), 0));
		// The third caller waits in the queue until its client leaves.
		lspModule.disconnected?.(thirdClient);
		await expect(third).rejects.toThrow("client disconnected");
	}, 5_000);

	test("with no server limit, a client disconnecting during a stalled cwd lookup fails its acquire at once", async () => {
		const gone = moduleClient("gone");
		stall = { dir: path.join(cwd, "stalled"), lookup: Promise.withResolvers<string>() };
		let settled = false;
		const abandoned = acquireIn(gone, { ...server("a"), cwd: stall.dir }, { maxServers: 0 });
		abandoned.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		lspModule.disconnected?.(gone);
		await drain();
		// Checked synchronously, so a regression that waits for the lookup fails instead of hanging.
		expect(settled).toBe(true);
		await expect(abandoned).rejects.toThrow("client disconnected");
	}, 5_000);

	test("a disconnecting client's waiters all leave before the queue moves, so a live waiter behind them reuses the lingering server", async () => {
		const a = await startServer(moduleClient("a"), server("a"));
		await startServer(moduleClient("b"), server("b"));
		const gone = moduleClient("gone");
		// The stalled lookup holds the queue: nothing is granted or stopped while it runs.
		stall = { dir: path.join(cwd, "stalled"), lookup: Promise.withResolvers<string>() };
		const abandonedHead = acquireIn(gone, { ...server("c"), cwd: stall.dir });
		const abandonedNext = acquireIn(gone, server("d"));
		let reused: LspAcquireResult | undefined;
		void acquireIn(moduleClient("live"), server("a")).then(reservation => {
			reused = reservation;
		});
		a.tunnel.close();
		let aStopped = false;
		void a.child.shutdownRequested.then(() => {
			aStopped = true;
		});
		await drain();

		// Disconnect rejects both waiters at once, so attach handlers to both before it fires.
		const abandoned = Promise.allSettled([abandonedHead, abandonedNext]);
		lspModule.disconnected?.(gone);
		for (const outcome of await abandoned) {
			expect(outcome.status).toBe("rejected");
			expect(String((outcome as PromiseRejectedResult).reason)).toContain("client disconnected");
		}
		await drain();
		// Cancelled one by one, the second abandoned waiter would reach the head and stop lingering server a.
		expect(aStopped).toBe(false);
		expect(reused?.key).toBe(lspInstanceKey(muxServerKey(server("a")), 0));
	}, 5_000);

	test("a waiter for a server still stopping holds back a later waiter that a freed server would suit", async () => {
		const a = await startServer(moduleClient("a"), server("a"));
		const b = await startServer(moduleClient("b"), server("b"));
		const granted: string[] = [];
		a.tunnel.close();
		// The head waiter needs a slot at the limit: it stops lingering server a and waits for it to exit.
		const head = acquireIn(moduleClient("c"), server("c")).then(reservation => {
			granted.push("c");
			return reservation;
		});
		await drain();
		b.tunnel.close();
		const later = acquireIn(moduleClient("d"), server("b")).then(reservation => {
			granted.push("b");
			return reservation;
		});
		await drain();
		expect(granted).toEqual([]);

		a.child.exit();
		const [, laterReservation] = await Promise.all([head, later]);
		expect(granted).toEqual(["c", "b"]);
		expect(laterReservation.key).toBe(lspInstanceKey(muxServerKey(server("b")), 0));
	}, 5_000);

	test("a cwd lookup that outlasts the caller's wait fails that acquire with the queue timeout and lets later callers in", async () => {
		stall = { dir: path.join(cwd, "stalled"), lookup: Promise.withResolvers<string>() };
		const stalled = acquireIn(moduleClient("stalled"), { ...server("a"), cwd: stall.dir }, { waitMs: 50 });
		const later = acquireIn(moduleClient("later"), server("b"));
		// The lookup never finishes: only the caller's own wait can end this acquire.
		await expect(stalled).rejects.toThrow(LSP_SERVER_QUEUE_TIMEOUT_ERROR);
		expect((await later).key).toBe(lspInstanceKey(muxServerKey(server("b")), 0));
	}, 5_000);

	test("a server that never exits after its kill grace no longer stops the queue from freeing another idle server", async () => {
		const a = await startServer(moduleClient("a"), server("a"));
		const b = await startServer(moduleClient("b"), server("b"));
		a.tunnel.close();
		// At the limit, the head waiter stops lingering server a, which ignores the stop and never exits.
		const head = acquireIn(moduleClient("c"), server("c"));
		await drain();
		await a.child.shutdownRequested;
		let bStopped = false;
		void b.child.shutdownRequested.then(() => {
			bStopped = true;
		});
		b.tunnel.close();
		await drain();
		// Within a's kill grace its exit is still expected: idle server b is left alone.
		expect(bStopped).toBe(false);

		// Past the grace, the queue's periodic recheck frees b for the waiter instead.
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		await b.child.shutdownRequested;
		b.child.exit();
		expect((await head).key).toBe(lspInstanceKey(muxServerKey(server("c")), 0));
	}, 5_000);

	test("random schedules of arrivals, releases, disconnects, stalls and server exits keep the limit, the order and every wait", async () => {
		const limit = queue.maxServers ?? 0;
		/** The queue's periodic recheck interval, plus slack for timer jitter. */
		const recheckMs = 1_000;
		const slackMs = 250;
		for (const seed of [1, 2, 3, 4, 5]) {
			let state = seed;
			// mulberry32: a fixed seed replays the same schedule.
			const random = (): number => {
				state = (state + 0x6d2b79f5) | 0;
				let t = Math.imul(state ^ (state >>> 15), 1 | state);
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
				return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
			};
			const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];

			interface Attached {
				client: ModuleClient;
				tunnel: ModuleTunnel;
				child: FakeChild;
			}
			interface Acquire {
				arrival: number;
				client: ModuleClient;
				startedAt: number;
				waitMs: number;
				settled: boolean;
			}
			const exited = new Set<FakeChild>();
			const stopping = new Set<FakeChild>();
			const unitChild = new Map<ModuleUnit, FakeChild>();
			const attached: Attached[] = [];
			const acquires: Acquire[] = [];
			const grants: number[] = [];
			const violations: string[] = [];
			const alive = () => children.filter(child => !exited.has(child));
			const exitChild = (child: FakeChild) => {
				if (exited.has(child)) return;
				exited.add(child);
				child.exit();
			};

			const attach = (client: ModuleClient, unit: ModuleUnit, token: string, child: FakeChild) => {
				const hooks: { data?: (chunk: Uint8Array) => void; close?: () => void; entry?: Attached } = {};
				let open = true;
				const tunnel: ModuleTunnel = {
					client,
					send: () => true,
					drained: async () => {},
					start: (data, close) => {
						hooks.data = data;
						hooks.close = close;
					},
					close: () => {
						if (!open) return;
						open = false;
						hooks.close?.();
						const entry = hooks.entry;
						if (entry) attached.splice(attached.indexOf(entry), 1);
					},
				};
				unit.attach(tunnel, token);
				// Refused (the reservation went with its client) or the server already gone.
				if (!open) return;
				hooks.data?.(INITIALIZED);
				const entry: Attached = { client, tunnel, child };
				hooks.entry = entry;
				attached.push(entry);
			};

			const onGrant = async (client: ModuleClient, params: LspServerParams, reservation: LspAcquireResult) => {
				const id = `${JSON.stringify(reservation.scope)}\0${reservation.key}`;
				let unit = units.get(id);
				let child = unit && unitChild.get(unit);
				if (!unit || !child || exited.has(child)) {
					const spawned = children.length;
					try {
						unit = await lspModule.open(context, {
							unitId: reservation.key,
							scope: reservation.scope,
							key: reservation.key,
							params: { ...params, spawnEnv: {}, maxServers: limit },
							client,
						});
					} catch {
						// The client disconnected between its grant and the open.
						return;
					}
					child = children[spawned];
					if (!child) throw new Error("the module started no server process");
					const started = child;
					void started.shutdownRequested.then(() => stopping.add(started));
					unitChild.set(unit, started);
					units.set(id, unit);
					if (alive().length > limit) violations.push(`seed ${seed}: ${alive().length} servers alive`);
				}
				attach(client, unit, reservation.token, child);
			};

			const arrive = () => {
				const arrival = acquires.length;
				const client = moduleClient(`seed${seed}-${arrival}`);
				let params = server(pick(["a", "b", "c"]) ?? "a");
				if (!stall && random() < 0.15) {
					stall = { dir: path.join(cwd, `stalled-${arrival}`), lookup: Promise.withResolvers<string>() };
					params = { ...params, cwd: stall.dir };
				}
				const waitMs = random() < 0.3 ? 20 : 60_000;
				const entry: Acquire = { arrival, client, startedAt: performance.now(), waitMs, settled: false };
				acquires.push(entry);
				void acquireIn(client, params, { waitMs }).then(
					reservation => {
						entry.settled = true;
						grants.push(arrival);
						return onGrant(client, params, reservation);
					},
					() => {
						entry.settled = true;
					},
				);
			};

			const unstall = () => {
				stall?.lookup.resolve(stall.dir);
				stall = undefined;
			};

			const checkWaits = () => {
				const now = performance.now();
				for (const entry of acquires) {
					if (!entry.settled && now - entry.startedAt > entry.waitMs + recheckMs + slackMs) {
						violations.push(`seed ${seed}: acquire ${entry.arrival} unsettled past its wait`);
					}
				}
			};

			for (let step = 0; step < 60; step++) {
				const roll = random();
				if (roll < 0.35) {
					arrive();
				} else if (roll < 0.5) {
					const entry = pick(attached);
					if (entry) entry.tunnel.close();
				} else if (roll < 0.6) {
					const client = pick([
						...attached.map(entry => entry.client),
						...acquires.filter(entry => !entry.settled).map(entry => entry.client),
					]);
					if (client) {
						for (const entry of attached.filter(entry => entry.client === client)) entry.tunnel.close();
						lspModule.disconnected?.(client);
					}
				} else if (roll < 0.75) {
					const child = pick([...stopping].filter(child => !exited.has(child)));
					if (child) exitChild(child);
				} else if (roll < 0.85) {
					const child = pick(alive());
					if (child) exitChild(child);
				} else if (roll < 0.95) {
					unstall();
				}
				await drain();
				if (alive().length > limit) violations.push(`seed ${seed}: ${alive().length} servers alive`);
				checkWaits();
			}

			// Quiet: no new arrivals; stopped servers exit; then one recheck tick passes.
			unstall();
			const settleStops = async () => {
				for (let round = 0; round < 20; round++) {
					const pendingStops = [...stopping].filter(child => !exited.has(child));
					if (pendingStops.length === 0) return;
					for (const child of pendingStops) exitChild(child);
					await drain();
				}
			};
			await settleStops();
			// Real time on purpose: the queue's wait and recheck timers are the module's own;
			// this outlasts the 20 ms waits and one recheck tick.
			await Bun.sleep(recheckMs + slackMs + 100);
			await settleStops();
			checkWaits();
			// A waiter still queued is not grantable: every slot holds a server with a session attached.
			if (acquires.some(entry => !entry.settled)) {
				const live = alive();
				const free = live.filter(child => !attached.some(entry => entry.child === child));
				if (live.length !== limit || free.length > 0) {
					violations.push(
						`seed ${seed}: a waiter stays queued with ${free.length} of ${live.length} servers free`,
					);
				}
			}
			expect(violations).toEqual([]);
			expect(grants).toEqual([...grants].sort((left, right) => left - right));

			await lspModule.dispose?.();
			for (const entry of [...attached]) entry.tunnel.close();
			for (const child of children.splice(0)) exitChild(child);
			units.clear();
			await drain();
		}
	}, 30_000);
});
