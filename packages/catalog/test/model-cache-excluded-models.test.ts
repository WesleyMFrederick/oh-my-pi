/**
 * Upgrade path for a retired model: a cache saved by an earlier build still
 * carries rows the current `exclude-models` rules drop. Reading that cache —
 * directly, in a startup batch, offline, or as the fallback after a failed
 * listing refresh — must never bring the retired ids back.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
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
