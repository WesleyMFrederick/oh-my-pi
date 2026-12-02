/**
 * Contract of the daemon `lsp` module (shared language servers) and of the
 * `lsp/client.ts` connector in front of it. Each test runs a real daemon in a
 * private runtime dir and a fake stdio language server
 * (`test/fixtures/fake-language-server.ts`) that reports what it observed.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonClient, isolateDaemonForSmokeTest, probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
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
import { ptree, TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-language-server.ts");
const DAEMON_TEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 15_000;

interface RpcMessage {
	jsonrpc: "2.0";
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

/** Result of the fake server's `fake/echo` and `fake/split` requests. */
interface EchoResult {
	value: string;
}

interface InitializeResult {
	serverInfo: { name: string; version: string };
}

/** Teardown never waits on how fast a process exits: whatever is still running is gone after this. */
function killQuietly(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already exited.
	}
}

async function until<T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + WAIT_MS;
	while (true) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		// Polls another process (the daemon); there is no in-process signal to await.
		await Bun.sleep(20);
	}
}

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
		return until(`response ${id}`, () => this.messages.find(m => m.id === id && m.method === undefined));
	}

	/** Full handshake; returns the `initialize` result this session saw. */
	async initialize(initializationOptions: unknown = {}): Promise<InitializeResult> {
		const result = await this.request<InitializeResult>("initialize", {
			processId: process.pid,
			rootUri: null,
			capabilities: {},
			initializationOptions,
		});
		this.notify("initialized", {});
		return result;
	}

	state(): Promise<FakeState> {
		return this.request<FakeState>("fake/state", {});
	}

	close(): void {
		this.#tunnel.close();
	}
}

let restoreDaemon: (() => Promise<void>) | undefined;
let workspace: TempDir | undefined;
let cwd = "";
const sessions: LspSession[] = [];
const watchedPids = new Set<number>();

beforeEach(async () => {
	restoreDaemon = await isolateDaemonForSmokeTest();
	workspace = TempDir.createSync("@omp-lsp-module-");
	cwd = await fs.realpath(workspace.path());
});

afterEach(async () => {
	await shutdownAll();
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) session.close();
	await restoreDaemon?.();
	restoreDaemon = undefined;
	for (const pid of watchedPids) killQuietly(pid);
	watchedPids.clear();
	await workspace?.remove();
	workspace = undefined;
});

async function daemon(): Promise<DaemonClient> {
	const client = await daemonClient();
	watchedPids.add(client.welcome.daemon.pid);
	return client;
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
	if (process.env.HOME) env.HOME = process.env.HOME;
	if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
	return { ...env, ...extra };
}

function serverParams(overrides: Partial<LspServerParams> = {}): LspServerParams {
	return { command: process.execPath, args: ["run", FIXTURE], cwd, ...overrides };
}

/** Queue parameters of an `acquire` on top of the server identity. */
type QueueParams = Omit<LspAcquireParams, keyof LspServerParams>;

function acquire(client: DaemonClient, server: LspServerParams, queue: QueueParams = {}): Promise<LspAcquireResult> {
	return client.call<LspAcquireResult>(LSP_MODULE_KIND, LSP_ACQUIRE_METHOD, { ...server, ...queue });
}

/**
 * Acquire instance 0 of `server` once the daemon has noticed the previous
 * session detached; other instances acquired meanwhile are unreserved.
 */
async function acquireIdle(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	const first = lspInstanceKey(muxServerKey(server), 0);
	return until(`idle instance of ${first}`, async () => {
		const reservation = await acquire(client, server);
		if (reservation.key === first) return reservation;
		await client.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, reservation);
		return undefined;
	});
}

async function attach(client: DaemonClient, reservation: LspAcquireResult, params: LspUnitParams): Promise<LspSession> {
	const opened = await client.open({
		kind: LSP_MODULE_KIND,
		scope: reservation.scope,
		key: reservation.key,
		params,
	});
	const session = new LspSession(await client.attach(opened.unit.id, reservation.token));
	sessions.push(session);
	return session;
}

/** Acquire, open and attach a session to `server`; records the server pid for leak checks. */
async function connect(
	client: DaemonClient,
	server: LspServerParams,
	options: { reservation?: LspAcquireResult; spawnEnv?: Record<string, string>; queue?: QueueParams } = {},
): Promise<LspSession> {
	const reservation = options.reservation ?? (await acquire(client, server, options.queue));
	return attach(client, reservation, { ...server, spawnEnv: options.spawnEnv ?? baseEnv(server.env) });
}

async function trackedState(session: LspSession): Promise<FakeState> {
	const state = await session.state();
	watchedPids.add(state.pid);
	return state;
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
	test(
		"a second sequential session reuses the idle server and gets the cached initialize result without a second initialize reaching it",
		async () => {
			const client = await daemon();
			const server = serverParams();
			const first = await connect(client, server);
			const firstInit = await first.initialize();
			const firstState = await trackedState(first);
			first.close();

			const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
			const secondInit = await second.initialize();
			const secondState = await second.state();

			expect(secondInit).toEqual(firstInit);
			expect(secondState.pid).toBe(firstState.pid);
			expect(secondState.initializeCount).toBe(1);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"two concurrent sessions with the same server identity get two server processes",
		async () => {
			const client = await daemon();
			const server = serverParams();
			const firstReservation = await acquire(client, server);
			const secondReservation = await acquire(client, server);
			expect(secondReservation.key).not.toBe(firstReservation.key);

			const first = await connect(client, server, { reservation: firstReservation });
			const second = await connect(client, server, { reservation: secondReservation });
			await Promise.all([first.initialize(), second.initialize()]);
			const [a, b] = await Promise.all([trackedState(first), trackedState(second)]);

			expect(a.pid).not.toBe(b.pid);
			expect([a.initializeCount, b.initializeCount]).toEqual([1, 1]);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	const identityRows: Array<{ name: string; a: Partial<LspServerParams>; b: Partial<LspServerParams> }> = [
		{ name: "env overlay", a: { env: { FAKE_LS_FLAVOR: "a" } }, b: { env: { FAKE_LS_FLAVOR: "b" } } },
		{
			name: "initializationOptions",
			a: { initializationOptions: { flavor: "a" } },
			b: { initializationOptions: { flavor: "b" } },
		},
	];
	for (const row of identityRows) {
		test(
			`a different ${row.name} never reuses an idle server started with another`,
			async () => {
				const client = await daemon();
				const serverA = serverParams(row.a);
				const serverB = serverParams(row.b);
				const first = await connect(client, serverA);
				await first.initialize(serverA.initializationOptions);
				const firstState = await trackedState(first);
				first.close();

				const second = await connect(client, serverB);
				await second.initialize(serverB.initializationOptions);
				const secondState = await trackedState(second);

				expect(secondState.pid).not.toBe(firstState.pid);
				expect(secondState.initializeCount).toBe(1);
			},
			DAEMON_TEST_TIMEOUT_MS,
		);
	}

	test(
		"documents a session opened are closed on the server when that session disconnects",
		async () => {
			const client = await daemon();
			const server = serverParams();
			const uri = `file://${path.join(cwd, "a.ts")}`;
			const first = await connect(client, server);
			await first.initialize();
			first.notify("textDocument/didOpen", {
				textDocument: { uri, languageId: "typescript", version: 1, text: "let a = 1;\n" },
			});
			expect((await trackedState(first)).open).toEqual([uri]);
			first.close();

			const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
			await second.initialize();
			const state = await second.state();

			expect(state.open).toEqual([]);
			expect(state.closed).toEqual([uri]);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a late answer to a departed session's request id never reaches the next session using the same id",
		async () => {
			const client = await daemon();
			const server = serverParams();
			const first = await connect(client, server);
			await first.initialize();
			first.send(
				encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { value: "first", hold: true } }),
			);
			await trackedState(first);
			first.close();

			const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
			await second.initialize();
			expect(await second.request<EchoResult>("fake/echo", { value: "second" }, 50)).toEqual({ value: "second" });
			// Release the departed session's held request, then wait until the server answered it.
			second.notify("fake/release", {});
			await second.request("fake/drain", {});
			const state = await second.state();

			const answers = second.messages.filter(m => m.id === 50 && m.method === undefined);
			expect(answers.map(m => m.result)).toEqual([{ value: "second" }]);
			expect(new Set(state.requestIds).size).toBe(state.requestIds.length);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a server exit delivers omp/muxServerExited with the exit code and the next acquire starts a fresh server",
		async () => {
			const client = await daemon();
			const server = serverParams();
			const first = await connect(client, server);
			await first.initialize();
			const firstState = await trackedState(first);
			first.notify("fake/exit", { code: 3 });

			const exited = await until("exit notification", () =>
				first.messages.find(m => m.method === MUX_SERVER_EXITED_METHOD),
			);
			expect(exited.params).toMatchObject({ code: 3 });
			await first.closed;

			const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
			const secondInit = await second.initialize();
			const secondState = await trackedState(second);

			expect(secondState.pid).not.toBe(firstState.pid);
			expect(secondInit.serverInfo.version).toBe(String(secondState.pid));
			expect(secondState.initializeCount).toBe(1);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"the server is spawned with the client-supplied environment, never the daemon's",
		async () => {
			const client = await daemon();
			const session = await connect(client, serverParams(), {
				spawnEnv: baseEnv({ FAKE_LS_MARK: "from-client" }),
			});
			await session.initialize();
			const state = await trackedState(session);

			expect(state.ppid).toBe(client.welcome.daemon.pid);
			expect(state.env).toEqual({ mark: "from-client", daemonDir: null });
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"Content-Length frames split across chunk boundaries are reassembled in both directions",
		async () => {
			const client = await daemon();
			const session = await connect(client, serverParams());
			await session.initialize();
			watchedPids.add((await session.state()).pid);

			const request = encodeMessageFrame({
				jsonrpc: "2.0",
				id: 70,
				method: "fake/echo",
				params: { value: "joined" },
			});
			const cut = request.indexOf("\r\n\r\n") + 7;
			// Real pauses: the daemon must read each slice as its own socket chunk.
			session.send(request.subarray(0, 9));
			await Bun.sleep(30);
			session.send(request.subarray(9, cut));
			await Bun.sleep(30);
			session.send(request.subarray(cut));
			expect((await session.response(70)).result).toEqual({ value: "joined" });

			expect(await session.request<EchoResult>("fake/split", { value: "server-split" })).toEqual({
				value: "server-split",
			});
		},
		DAEMON_TEST_TIMEOUT_MS,
	);
});

describe("lsp client shared-server connector", () => {
	let hold: { release(): void } | undefined;
	const fixtureConfig = { command: process.execPath, args: ["run", FIXTURE], fileTypes: [".ts"], rootMarkers: [] };

	beforeEach(() => {
		hold = holdSharedLsp(true);
	});

	afterEach(() => {
		hold?.release();
		hold = undefined;
	});

	test(
		"with a daemon advertising the lsp module the language server runs under the daemon",
		async () => {
			const client = await daemon();
			const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
			const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
			watchedPids.add(state.pid);

			expect(state.ppid).toBe(client.welcome.daemon.pid);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a daemon without the lsp capability makes the client spawn the server itself instead of acquiring",
		async () => {
			const calls: string[] = [];
			const stub = {
				welcome: { v: 1, daemon: { pid: 1, build: "stub", startedAt: 0 }, caps: {} },
				call: async (module: string, method: string) => {
					calls.push(`${module}.${method}`);
					throw new Error("stub daemon has no lsp module");
				},
			} as unknown as DaemonClient;
			vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(stub);

			const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
			const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
			watchedPids.add(state.pid);

			expect(state.ppid).toBe(process.pid);
			expect(calls).toEqual([]);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a failed shared open releases its reservation so the next acquire reuses instance 0",
		async () => {
			const client = await daemon();
			const missing = path.join(cwd, "no-such-language-server");
			const config = { command: missing, args: [], fileTypes: [".ts"], rootMarkers: [] };
			await expect(getOrCreateClient(config, cwd, 20_000)).rejects.toThrow();

			// The connector keys the server exactly like this: no lspmux env, `{}` initialization options.
			const server: LspServerParams = { command: missing, args: [], cwd, initializationOptions: {} };
			const reservation = await acquireIdle(client, server);
			expect(reservation.key).toBe(muxServerKey(server));
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a client whose configured server limit is reached fails with LspServerQueueTimeoutError and starts no local server",
		async () => {
			await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ maxServers: 1 }));
			const client = await daemon();
			const busy = await connect(client, flavor("busy"), { queue: { maxServers: 1 } });
			await busy.initialize();
			await trackedState(busy);
			const spawn = vi.spyOn(ptree, "spawn");

			const error = await getOrCreateClient(fixtureConfig, cwd, 1_000).then(
				() => undefined,
				(failure: unknown) => failure,
			);

			expect(error).toBeInstanceOf(LspServerQueueTimeoutError);
			expect(spawn).not.toHaveBeenCalled();
			expect(await lspUnitCount(client)).toBe(1);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a refused attach is not remembered as an initialization failure: the next call acquires again and gets a server",
		async () => {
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
			expect(error instanceof Error ? error.message : String(error)).toStartWith(
				`${LSP_RESERVATION_EXPIRED_ERROR}:`,
			);

			const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
			const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
			watchedPids.add(state.pid);
			expect(state.ppid).toBe(client.welcome.daemon.pid);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);
});

describe("lsp server limit", () => {
	test(
		"with the limit reached, a new identity stops the lingering server and starts its own",
		async () => {
			const client = await daemon();
			const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
			await first.initialize();
			const firstState = await trackedState(first);
			first.close();

			const second = await connect(client, flavor("b"), { queue: { maxServers: 1, waitMs: 10_000 } });
			await second.initialize();
			const secondState = await trackedState(second);

			expect(secondState.pid).not.toBe(firstState.pid);
			expect(isAlive(firstState.pid)).toBe(false);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"at the limit, a lingering higher instance of the identity is reused after instance 0 exited",
		async () => {
			const client = await daemon();
			const queue: QueueParams = { maxServers: 2, waitMs: 10_000 };
			const zero = await connect(client, flavor("a"), { queue });
			await zero.initialize();
			const zeroState = await trackedState(zero);
			const one = await connect(client, flavor("a"), { queue });
			await one.initialize();
			const oneState = await trackedState(one);
			expect(oneState.pid).not.toBe(zeroState.pid);

			// Instance 0 exits while instance 1 stays attached; the acquire for b waits for that exit.
			killQuietly(zeroState.pid);
			const other = await connect(client, flavor("b"), { queue });
			await other.initialize();
			await trackedState(other);

			// Instance 1 lingers; at the limit the acquire must reuse it, not stop it for a fresh instance 0.
			one.close();
			const reused = await connect(client, flavor("a"), { queue });
			await reused.initialize();
			expect((await trackedState(reused)).pid).toBe(oneState.pid);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a session with a request in flight is never detached: the waiter expires with LspServerQueueTimeoutError and no second server starts",
		async () => {
			const client = await daemon();
			const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
			await first.initialize();
			first.send(
				encodeMessageFrame({ jsonrpc: "2.0", id: 90, method: "fake/echo", params: { value: "held", hold: true } }),
			);
			await trackedState(first);

			const error = await acquire(client, flavor("b"), { maxServers: 1, waitMs: 1_500, idleDetachMs: 1 }).then(
				() => undefined,
				(failure: unknown) => failure,
			);

			expect(error instanceof Error ? error.message : String(error)).toMatch(
				/^LspServerQueueTimeoutError: All 1 language servers are in use; waited \d+(\.\d+)? s\./,
			);
			expect(await lspUnitCount(client)).toBe(1);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"waiters behind a recently active session are granted in arrival order as slots free",
		async () => {
			const client = await daemon();
			const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
			await first.initialize();
			await trackedState(first);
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
			await trackedState(second);
			expect(granted).toEqual(["b"]);

			second.close();
			await waitC;
			expect(granted).toEqual(["b", "c"]);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a session idle past the detach threshold is detached and its server stopped for another identity",
		async () => {
			const client = await daemon();
			const first = await connect(client, flavor("a"), { queue: { maxServers: 1 } });
			await first.initialize();
			const firstState = await trackedState(first);
			let detached = false;
			void first.closed.then(() => {
				detached = true;
			});

			const second = await connect(client, flavor("b"), {
				queue: { maxServers: 1, waitMs: 10_000, idleDetachMs: 200 },
			});
			await second.initialize();
			const secondState = await trackedState(second);

			await until("idle session detached", () => (detached ? true : undefined));
			expect(secondState.pid).not.toBe(firstState.pid);
			expect(isAlive(firstState.pid)).toBe(false);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a session idle past the detach threshold hands its server to a caller of the same identity without a restart",
		async () => {
			const client = await daemon();
			const server = flavor("a");
			const first = await connect(client, server, { queue: { maxServers: 1 } });
			await first.initialize();
			const firstState = await trackedState(first);

			const reservation = await acquire(client, server, { maxServers: 1, waitMs: 10_000, idleDetachMs: 200 });
			expect(reservation.key).toBe(lspInstanceKey(muxServerKey(server), 0));
			const second = await connect(client, server, { reservation });
			await second.initialize();
			const state = await second.state();

			expect(state.pid).toBe(firstState.pid);
			expect(state.initializeCount).toBe(1);
			await first.closed;
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"a stale reservation neither opens nor attaches the instance another client reserved since, before or after that client attached",
		async () => {
			const client = await daemon();
			const other = await probeDaemon();
			if (!other) throw new Error("no daemon to reach on a second connection");
			try {
				const server = flavor("a");
				const queue: QueueParams = { maxServers: 1 };
				const params: LspUnitParams = { ...server, spawnEnv: baseEnv(server.env), maxServers: 1 };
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
				await trackedState(owner);
				const late = new LspSession(await client.attach(adopted.unit.id, stale.token));
				sessions.push(late);
				await late.closed;

				for (const refused of [early, late]) {
					expect(refused.messages.map(message => message.method)).toEqual([MUX_ATTACH_REFUSED_METHOD]);
					expect(refused.messages[0]?.params).toMatchObject({
						message: expect.stringMatching(new RegExp(`^${LSP_RESERVATION_EXPIRED_ERROR}:`)),
					});
				}
				expect(await owner.request<EchoResult>("fake/echo", { value: "owner" })).toEqual({ value: "owner" });
			} finally {
				other.close();
			}
		},
		DAEMON_TEST_TIMEOUT_MS,
	);

	test(
		"acquires whose client disconnects during the cwd lookup hold no slot, so a live caller at limit 1 gets a server",
		async () => {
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
			expect((await trackedState(session)).ppid).toBe(client.welcome.daemon.pid);
		},
		DAEMON_TEST_TIMEOUT_MS,
	);
});

/** The `lsp` module driven in-process: fake server processes and tunnels, every cwd lookup in memory. */
describe("lsp server queue order", () => {
	interface FakeChild extends ManagedChild {
		exit(): void;
		/** Settles once the module asks the server to shut down. */
		shutdownRequested: Promise<void>;
	}

	const queue: QueueParams = { maxServers: 2, waitMs: 60_000 };
	const children: FakeChild[] = [];
	const units = new Map<string, ModuleUnit>();
	let stall: { dir: string; lookup: PromiseWithResolvers<string> } | undefined;

	function fakeChild(): FakeChild {
		const pid = 1_000_000 + children.length;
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
			kill: () => {},
			pauseOutput: async () => {},
			resumeOutput: () => {},
			state: () => ({ pid, startedAt: 0, stdin: -1, stdout: -1, stderr: -1 }),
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
	function fakeTunnel(client: ModuleClient): ModuleTunnel {
		let onClose: (() => void) | undefined;
		let open = true;
		return {
			client,
			send: () => true,
			drained: async () => {},
			start: (_onData, close) => {
				onClose = close;
			},
			close: () => {
				if (!open) return;
				open = false;
				onClose?.();
			},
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
				inFlight: boolean;
				closedByTest: boolean;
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
			const closeByTest = (entry: Attached) => {
				entry.closedByTest = true;
				entry.tunnel.close();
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
						// The module closing a tunnel to a live server is an idle detach.
						const entry = hooks.entry;
						if (entry && !entry.closedByTest && entry.inFlight && !exited.has(child)) {
							violations.push(`seed ${seed}: detached ${client.connectionId} with a request in flight`);
						}
						hooks.close?.();
						if (entry) attached.splice(attached.indexOf(entry), 1);
					},
				};
				unit.attach(tunnel, token);
				// Refused (the reservation went with its client) or the server already gone.
				if (!open) return;
				const entry: Attached = { client, tunnel, child, inFlight: false, closedByTest: false };
				hooks.entry = entry;
				attached.push(entry);
				if (random() < 0.5) {
					// The fake server never answers: this session stays busy until it leaves.
					entry.inFlight = true;
					hooks.data?.(encodeMessageFrame({ jsonrpc: "2.0", id: 1, method: "textDocument/hover", params: {} }));
				}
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
				void acquireIn(client, params, { waitMs, idleDetachMs: 0 }).then(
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
					if (entry) closeByTest(entry);
				} else if (roll < 0.6) {
					const client = pick([
						...attached.map(entry => entry.client),
						...acquires.filter(entry => !entry.settled).map(entry => entry.client),
					]);
					if (client) {
						for (const entry of attached.filter(entry => entry.client === client)) closeByTest(entry);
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
			// A waiter still queued is not grantable: every slot holds a server whose session is mid-request.
			if (acquires.some(entry => !entry.settled)) {
				const live = alive();
				const busy = live.filter(child => attached.some(entry => entry.child === child && entry.inFlight));
				if (live.length !== limit || busy.length !== live.length) {
					violations.push(
						`seed ${seed}: a waiter stays queued with ${busy.length} of ${live.length} servers busy`,
					);
				}
			}
			expect(violations).toEqual([]);
			expect(grants).toEqual([...grants].sort((left, right) => left - right));

			await lspModule.dispose?.();
			for (const entry of [...attached]) closeByTest(entry);
			for (const child of children.splice(0)) exitChild(child);
			units.clear();
			await drain();
		}
	}, 30_000);
});
