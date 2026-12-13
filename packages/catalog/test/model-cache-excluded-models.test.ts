/**
 * Upgrade path for a retired model: a cache saved by an earlier build still
 * carries rows the current `exclude-models` rules drop. Reading that cache —
 * directly, in a startup batch, offline, or as the fallback after a failed
 * listing refresh — must never bring the retired ids back.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import rules from "../src/compat/rules.json" with { type: "json" };
import { readModelCache, readModelCaches, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { openaiCodexModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import { modelSpec, withTempDir } from "./helpers/tcatalog2";

const TTL_MS = 24 * 60 * 60 * 1000;
const RETIRED = ["gpt-6.1-sol", "gpt-6.1-sol-wm"];
const SURVIVOR = "gpt-6.2-sol";

const codexModel = (id: string) =>
	buildModel(
		modelSpec(id, "openai-codex-responses", "openai-codex", {
			baseUrl: "https://chatgpt.com/backend-api",
			contextWindow: 272_000,
		}),
	);

/** What the previous build saved: the retired ids plus a surviving model. */
function seedPreUpgradeCache(cacheProviderId: string, cacheDbPath: string, updatedAt: number): void {
	writeModelCache(
		cacheProviderId,
		updatedAt,
		[...RETIRED, SURVIVOR].map(codexModel),
		true,
		"pre-upgrade",
		cacheDbPath,
	);
}

const codexOptions = (cacheDbPath: string, fetch: typeof globalThis.fetch) => ({
	...openaiCodexModelManagerOptions({ resolveAccounts: async () => [{ accessToken: "test-token" }], fetch }),
	cacheDbPath,
});

const unavailable = Object.assign(async () => new Response("unavailable", { status: 503 }), {
	preconnect() {},
}) as typeof globalThis.fetch;

describe("a cache saved before a model was retired", () => {
	it("Given both retired Codex ids cached, When the cache is read, Then only the survivor is returned", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const now = Date.now();
			seedPreUpgradeCache("openai-codex", cacheDbPath, now);
			writeModelCache("other-provider", now, [codexModel("unrelated")], true, "fp", cacheDbPath);

			// When
			const single = readModelCache("openai-codex", TTL_MS, () => now, cacheDbPath);
			const batch = readModelCaches(["openai-codex", "other-provider"], TTL_MS, () => now, cacheDbPath);

			// Then
			expect(single?.models.map(model => model.id)).toEqual([SURVIVOR]);
			expect(batch.get("openai-codex")?.models.map(model => model.id)).toEqual([SURVIVOR]);
			expect(batch.get("other-provider")?.models.map(model => model.id)).toEqual(["unrelated"]);
		});
	});

	it("Given both retired Codex ids cached, When refreshing offline, Then neither is listed", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const options = codexOptions(cacheDbPath, unavailable);
			seedPreUpgradeCache(options.cacheProviderId ?? options.providerId, cacheDbPath, Date.now());

			// When
			const result = await resolveProviderModels(options, "offline");

			// Then
			const ids = result.models.map(model => model.id);
			expect(ids).toContain(SURVIVOR);
			for (const id of RETIRED) expect(ids).not.toContain(id);
		});
	});

	it("Given both retired Codex ids cached and stale, When the listing refresh gets a 503, Then the cache fallback omits them", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const options = codexOptions(cacheDbPath, unavailable);
			seedPreUpgradeCache(options.cacheProviderId ?? options.providerId, cacheDbPath, Date.now() - 2 * TTL_MS);

			// When
			const result = await resolveProviderModels(options, "online");

			// Then
			const ids = result.models.map(model => model.id);
			expect(ids).toContain(SURVIVOR);
			for (const id of RETIRED) expect(ids).not.toContain(id);
		});
	});
});

/**
 * The rules hash the previous build (before the GPT-6.1 Sol `exclude-models`
 * rule) stamped into its cache key: this build's compiled rules without that
 * rule, hashed the way `scripts/compat-compiler` hashes them.
 */
function previousRulesHash(): string {
	const { hash: _hash, priceChanges: _priceChanges, ...policy } = rules;
	const excludeModels = policy.behavior.excludeModels.filter(rule => rule.provider !== "openai-codex");
	return Bun.hash(JSON.stringify({ ...policy, behavior: { ...policy.behavior, excludeModels } })).toString(36);
}

/**
 * The previous build's row: its writer is this build's (same schema and
 * builder versions), so only the policy key differs. Re-key the row to the
 * policy that build derived from its own rules hash.
 */
function seedPreviousBuildCache(cacheProviderId: string, cacheDbPath: string, updatedAt: number): void {
	writeModelCache(
		cacheProviderId,
		updatedAt,
		[...RETIRED, "gpt-6.3-astra"].map(codexModel),
		true,
		"previous-build",
		cacheDbPath,
	);
	const db = new Database(cacheDbPath);
	try {
		db.run("UPDATE model_cache SET materialization_policy = replace(materialization_policy, ?, ?)", [
			`-${rules.hash}`,
			`-${previousRulesHash()}`,
		]);
	} finally {
		db.close();
	}
}

describe("a roster saved by the build before the retirement rule", () => {
	it("Given the previous build's rules, When hashed like the compiler, Then the hash differs from this build's", () => {
		// Then: the new rule is what changed the cache key.
		expect(previousRulesHash()).not.toBe(rules.hash);
	});

	it("Given only a previous-policy Codex roster, When refreshing offline, Then Astra is listed and neither Sol", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const options = codexOptions(cacheDbPath, unavailable);
			seedPreviousBuildCache(options.cacheProviderId ?? options.providerId, cacheDbPath, Date.now());

			// When
			const result = await resolveProviderModels(options, "offline");

			// Then
			const ids = result.models.map(model => model.id);
			expect(ids).toContain("gpt-6.3-astra");
			for (const id of RETIRED) expect(ids).not.toContain(id);
		});
	});

	it("Given only a stale previous-policy Codex roster, When the listing refresh fails, Then Astra is listed and neither Sol", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const rejects = Object.assign(
				async () => {
					throw new TypeError("fetch failed");
				},
				{ preconnect() {} },
			) as unknown as typeof globalThis.fetch;
			const options = codexOptions(cacheDbPath, rejects);
			seedPreviousBuildCache(options.cacheProviderId ?? options.providerId, cacheDbPath, Date.now() - 2 * TTL_MS);

			// When
			const result = await resolveProviderModels(options, "online");

			// Then
			const ids = result.models.map(model => model.id);
			expect(ids).toContain("gpt-6.3-astra");
			for (const id of RETIRED) expect(ids).not.toContain(id);
		});
	});

	it("Given a previous-policy roster and a current one, When the cache is read, Then the current one wins", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const now = Date.now();
			seedPreviousBuildCache("openai-codex", cacheDbPath, now);
			writeModelCache("openai-codex", now - 1000, [codexModel(SURVIVOR)], true, "current", cacheDbPath);

			// When
			const entry = readModelCache("openai-codex", TTL_MS, () => now, cacheDbPath);

			// Then
			expect(entry?.models.map(model => model.id)).toEqual([SURVIVOR]);
		});
	});
});

/** Re-keys this build's rows (payload and freshness) to the policy a build with `rulesHash` derived. */
function rekeyCurrentRows(cacheDbPath: string, rulesHash: string): void {
	const db = new Database(cacheDbPath);
	try {
		for (const table of ["model_cache", "model_cache_freshness"]) {
			db.run(`UPDATE ${table} SET materialization_policy = replace(materialization_policy, ?, ?)`, [
				`-${rules.hash}`,
				`-${rulesHash}`,
			]);
		}
	} finally {
		db.close();
	}
}

/** Rows stored under this build's policy, payload or freshness. */
function currentPolicyRowCount(cacheDbPath: string): number {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		return ["model_cache", "model_cache_freshness"].reduce(
			(total, table) =>
				total +
				db
					.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM ${table} WHERE materialization_policy LIKE ?`)
					.get(`%-${rules.hash}%`)!.n,
			0,
		);
	} finally {
		db.close();
	}
}

describe("a previous-policy roster that covered a failed refresh", () => {
	it("Given only a previous-policy roster and a failed refresh, When the endpoint recovers inside the retry window, Then discovery runs again", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const state = { healthy: false, calls: 0 };
			const flaky = Object.assign(
				async () => {
					state.calls++;
					return state.healthy
						? Response.json({ models: [{ slug: "gpt-6.3-astra" }, { slug: "gpt-6.4-nova" }] })
						: new Response("unavailable", { status: 503 });
				},
				{ preconnect() {} },
			) as unknown as typeof globalThis.fetch;
			const options = codexOptions(cacheDbPath, flaky);
			const providerId = options.cacheProviderId ?? options.providerId;
			seedPreviousBuildCache(providerId, cacheDbPath, Date.now());
			const failed = await resolveProviderModels(options);
			const failedIds = failed.models.map(model => model.id);
			expect(failedIds).toContain("gpt-6.3-astra");
			for (const id of RETIRED) expect(failedIds).not.toContain(id);
			expect(state.calls).toBeGreaterThan(0);
			// The previous build's roster covered the failure without becoming this build's fresh row.
			expect(currentPolicyRowCount(cacheDbPath)).toBe(0);
			expect(readModelCache(providerId, TTL_MS, Date.now, cacheDbPath)?.fresh).toBe(false);

			// When
			state.healthy = true;
			state.calls = 0;
			const recovered = await resolveProviderModels(options);

			// Then
			expect(state.calls).toBeGreaterThan(0);
			expect(recovered.models.map(model => model.id)).toContain("gpt-6.4-nova");
		});
	});
});

describe("several previous-policy rosters", () => {
	it("Given an older payload refreshed more recently than a newer payload, When starting offline, Then the most recently refreshed roster is served", async () => {
		await withTempDir(async dir => {
			// Given
			const cacheDbPath = path.join(dir, "models.db");
			const options = codexOptions(cacheDbPath, unavailable);
			const providerId = options.cacheProviderId ?? options.providerId;
			const now = Date.now();
			const withAstra = [SURVIVOR, "gpt-6.3-astra"].map(codexModel);
			// Policy B: payload written first, then an unchanged-roster refresh advances only its freshness.
			writeModelCache(providerId, now - 3000, withAstra, true, "b", cacheDbPath);
			writeModelCache(providerId, now - 1000, withAstra, true, "b", cacheDbPath);
			rekeyCurrentRows(cacheDbPath, "previousb");
			// Policy A: a different payload written between B's payload and B's refresh.
			writeModelCache(providerId, now - 2000, [codexModel(SURVIVOR)], true, "a", cacheDbPath);
			rekeyCurrentRows(cacheDbPath, "previousa");

			// When
			const result = await resolveProviderModels(options, "offline");

			// Then
			expect(result.models.map(model => model.id)).toContain("gpt-6.3-astra");
		});
	});
});
