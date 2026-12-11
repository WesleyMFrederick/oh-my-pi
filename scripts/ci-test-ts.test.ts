/**
 * Contract: `ci-test-ts.ts local-ts --files-from=<list>` plans only the listed
 * test files, in the same isolated commands a full `local-ts` run uses:
 * coding-agent files stay in their bucket processes (UI, singleton, ...), other
 * packages get one command naming just their listed files, and a listed path
 * that does not exist (or a mode other than local-ts) fails before anything runs.
 *
 * If this regresses, an affected-tests run (cc-workflows-plugin
 * omp-affected-tests) either mixes coding-agent suites into one process, where
 * they leak process-wide state into each other and fail, silently drops a
 * selected test, or runs nothing and still reports success.
 */
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");
const script = path.join(import.meta.dir, "ci-test-ts.ts");

interface PlannedCommand {
	label: string;
	argv: string;
}

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function writeList(entries: string[]): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-test-ts-files-from-"));
	tempDirs.push(dir);
	const listPath = path.join(dir, "files.txt");
	await Bun.write(listPath, `${entries.join("\n")}\n\n`);
	return listPath;
}

function parsePlan(stdout: string): PlannedCommand[] {
	const commands: PlannedCommand[] = [];
	const lines = stdout.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].startsWith("==> ")) continue;
		const argvLine = lines[i + 1] ?? "";
		expect(argvLine.startsWith("$ ")).toBe(true);
		commands.push({ label: lines[i].slice(4), argv: argvLine.slice(2) });
	}
	return commands;
}

function commandWith(commands: PlannedCommand[], file: string): PlannedCommand {
	const matches = commands.filter(command => command.argv.split(" ").some(arg => arg.endsWith(file)));
	expect(matches).toHaveLength(1);
	return matches[0];
}

test("local-ts --files-from plans only listed files, each in its bucket's command", async () => {
	const listPath = await writeList([
		"packages/coding-agent/test/modes/session-teardown.test.ts",
		path.join(repoRoot, "packages/coding-agent/test/settings-group-shadowing.test.ts"),
		"packages/ai/test/abort-source-tracker.test.ts",
		"packages/stats/test/db-range.test.ts",
	]);
	const result = await $`bun ${script} local-ts --dry-run --files-from=${listPath}`.cwd(repoRoot).quiet().nothrow();
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);

	const commands = parsePlan(result.stdout.toString());
	expect(commands).toHaveLength(4);
	for (const command of commands) {
		expect(command.argv.split(" ").some(arg => /\.test\.[cm]?[jt]sx?$/.test(arg))).toBe(true);
	}

	const ui = commandWith(commands, "test/modes/session-teardown.test.ts");
	expect(ui.label).toContain("UI/TUI bucket");
	const singleton = commandWith(commands, "test/settings-group-shadowing.test.ts");
	expect(singleton.label).toContain("singleton/global-state bucket");
	expect(singleton).not.toBe(ui);
	expect(commandWith(commands, "test/abort-source-tracker.test.ts").label.startsWith("packages/ai ")).toBe(true);
	expect(commandWith(commands, "test/db-range.test.ts").label.startsWith("packages/stats ")).toBe(true);
});

test("local-ts --files-from fails naming a listed file that does not exist, running nothing", async () => {
	const missing = "packages/ai/test/no-such-file.test.ts";
	const listPath = await writeList(["packages/ai/test/abort-source-tracker.test.ts", missing]);
	const result = await $`bun ${script} local-ts --dry-run --files-from=${listPath}`.cwd(repoRoot).quiet().nothrow();
	expect(result.exitCode).not.toBe(0);
	expect(result.stdout.toString()).not.toContain("==>");
	expect(result.stderr.toString()).toContain(missing);
});

test("--files-from is refused outside local-ts", async () => {
	const listPath = await writeList(["packages/ai/test/abort-source-tracker.test.ts"]);
	const result = await $`bun ${script} workspace --dry-run --files-from=${listPath}`.cwd(repoRoot).quiet().nothrow();
	expect(result.exitCode).not.toBe(0);
	expect(result.stdout.toString()).not.toContain("==>");
});
