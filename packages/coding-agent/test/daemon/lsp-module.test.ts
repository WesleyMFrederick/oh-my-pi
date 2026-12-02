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
	LSP_UNRESERVE_METHOD,
	type LspAcquireParams,
	type LspAcquireResult,
	type LspServerParams,
	type LspUnitParams,
	lspInstanceKey,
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
		"a stale reservation neither opens nor attaches the instance another client reserved since",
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

				const owner = await attach(other, fresh, params);
				await owner.initialize();
				await trackedState(owner);
				// The late open adopts the running unit; the daemon closes the tunnel the stale token attaches.
				const opened = await client.open(unit);
				const intruder = new LspSession(await client.attach(opened.unit.id, stale.token));
				sessions.push(intruder);
				await intruder.closed;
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
