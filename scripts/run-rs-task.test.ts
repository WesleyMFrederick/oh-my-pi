/**
 * Contract: `run-rs-task.ts` decides whether to run a Rust gate from the diff against the
 * NEAREST fetched trunk (`upstream/main`, `origin/main`, `origin/wesley/dev`), not the union
 * of all of them, and names that trunk when it skips.
 *
 * If this regresses, either every branch of the fork runs cargo clippy/nextest because the
 * fork's integration trunk itself carries Rust changes relative to `main` (slow, pointless
 * gates on TypeScript-only work), or a fork branch that did touch Rust has its gate skipped.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const script = path.join(import.meta.dir, "run-rs-task.ts");

let tmp: string;
let repo: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "run-rs-task-"));
	repo = path.join(tmp, "repo");
	const bin = path.join(tmp, "bin");
	const cargo = path.join(bin, "cargo");
	await Bun.write(path.join(bin, "rustup"), `#!/bin/sh\necho ${JSON.stringify(cargo)}\n`);
	await Bun.write(cargo, '#!/bin/sh\necho "[fake cargo] $*"\n');
	await fs.chmod(path.join(bin, "rustup"), 0o755);
	await fs.chmod(cargo, 0o755);

	env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
	delete env.OMP_FORCE_RUST_TASKS;
	delete env.GITHUB_ACTIONS;
	delete env.RUSTUP_TOOLCHAIN;
	for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];

	await fs.mkdir(repo, { recursive: true });
	await git("init", "-q", "-b", "main");
	await git("config", "user.name", "Test");
	await git("config", "user.email", "test@example.com");
	await git("config", "commit.gpgsign", "false");
	await commit("README.md", "A");
	await git("update-ref", "refs/remotes/origin/main", "HEAD");
	await git("update-ref", "refs/remotes/upstream/main", "HEAD");
	await commit("crates/x/src/lib.rs", "pub fn x() {}\n");
	await git("update-ref", "refs/remotes/origin/wesley/dev", "HEAD");
	await commit("packages/a.ts", "export const a = 1;\n");
	await fs.mkdir(path.join(repo, "scripts"));
	await fs.copyFile(script, path.join(repo, "scripts", "run-rs-task.ts"));
	// Keep the copied script out of the porcelain change list.
	await Bun.write(path.join(repo, ".git", "info", "exclude"), "scripts/\n");
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

test("skips lint:rs on a fork branch that changed only TypeScript since origin/wesley/dev", async () => {
	const result = await runTask("lint:rs");
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("Skipping lint:rs");
	expect(result.stdout).toContain("origin/wesley/dev");
	expect(result.stdout).not.toContain("[fake cargo]");
});

test("runs lint:rs on a fork branch that changed Rust since origin/wesley/dev", async () => {
	await commit("crates/x/src/lib.rs", "pub fn x() -> u8 { 1 }\n");
	const result = await runTask("lint:rs");
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("Running lint:rs");
	expect(result.stdout).toContain("[fake cargo] clippy");
});

async function git(...args: string[]): Promise<void> {
	await $`git ${args}`.cwd(repo).env(env).quiet();
}

async function commit(file: string, content: string): Promise<void> {
	await Bun.write(path.join(repo, file), content);
	await git("add", file);
	await git("commit", "-q", "-m", `edit ${file}`);
}

async function runTask(task: string): Promise<{ exitCode: number; stdout: string }> {
	const result = await $`bun scripts/run-rs-task.ts ${task}`.cwd(repo).env(env).quiet().nothrow();
	return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}
