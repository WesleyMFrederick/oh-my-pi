import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-shell-helper");

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"await sh('cd sub');",
		"const cwd = (await sh('pwd -P')).trim();",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'sh("cd sub")',
		'cwd = sh("pwd -P").strip()',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

async function executeCell(language: "js" | "py", code: string, timeout: number) {
	const session = sandbox.session({});
	const result = await new EvalTool(session).execute("call", { language, code, timeout });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	return { result, text };
}

async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	await fs.mkdir(path.join(sandbox.dir(), "sub"));
	const { text } = await executeCell(language, CELLS[language], 60);
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

const QUOTED = { js: "a b|c'd|$HOME|", py: "a b|nested|" };

// Replays 2026-12-21: a cell changed into worktree A, then `sh("git add -A && git commit ...")`
// committed in the session's own checkout instead of in A.
const COMMIT_IN_A = {
	js: (a: string) =>
		[
			`process.chdir(${JSON.stringify(a)});`,
			"await sh(\"git add -A && git commit -q -m 'note in A'\");",
			"print('RESULT ' + JSON.stringify({ head: (await sh('git log -1 --format=%s')).trim() }));",
		].join("\n"),
	py: (a: string) =>
		[
			"import json, os",
			`os.chdir(${JSON.stringify(a)})`,
			"sh(\"git add -A && git commit -q -m 'note in A'\")",
			'print("RESULT " + json.dumps({"head": sh("git log -1 --format=%s").strip()}))',
		].join("\n"),
};

// A cell runs sh() in a directory, then deletes it (and optionally recreates the same path):
// the next sh() must run in the session cwd. Windows locks a process's cwd, so these run on POSIX only.
const DELETED_CWD = {
	js: (d: string, recreate: boolean) =>
		[
			`process.chdir(${JSON.stringify(d)});`,
			"await sh('true');",
			`require('node:fs').rmSync(${JSON.stringify(d)}, { recursive: true });`,
			recreate ? `require('node:fs').mkdirSync(${JSON.stringify(d)});` : "",
			"print('RESULT ' + JSON.stringify({ cwd: (await sh('pwd -P')).trim() }));",
		].join("\n"),
	py: (d: string, recreate: boolean) =>
		[
			"import json, os, shutil",
			`os.chdir(${JSON.stringify(d)})`,
			"sh('true')",
			`shutil.rmtree(${JSON.stringify(d)})`,
			recreate ? `os.mkdir(${JSON.stringify(d)})` : "",
			'print("RESULT " + json.dumps({"cwd": sh("pwd -P").strip()}))',
		].join("\n"),
};

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

async function initRepo(dir: string, file: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	git(dir, "commit", "-q", "--allow-empty", "-m", "root");
	await fs.writeFile(path.join(dir, file), "untracked\n");
}

const LONGER_TIMEOUT_CELLS = {
	js: 'print("OUT " + (await sh("sleep 2; echo done", { timeout: 5 })).trim())',
	py: 'print("OUT " + sh("sleep 2; echo done", timeout=5).strip())',
};

const WATCHDOG_CELLS = {
	js: 'print("OUT " + (await sh("sleep 10; echo done", { timeout: 0 })).trim())',
	py: 'print("OUT " + sh("sleep 10; echo done", timeout=0).strip())',
};

describe("eval sh helper", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: quotes arguments, starts each command in the session cwd, and throws ShellError without backgrounding`,
			async () => {
				expect(await runCell(language)).toEqual({
					quoted: QUOTED[language],
					cwd: await fs.realpath(sandbox.dir()),
					failure: { name: "ShellError", code: 3, output: "boom\n" },
				});
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: commits in the directory the cell changed into, never in the session cwd`,
			async () => {
				// Given a session checkout S with an untracked note, and worktree A with its own change
				const s = sandbox.dir();
				const a = path.join(s, "..", `${path.basename(s)}-worktree-a`);
				await initRepo(s, "stray-note.md");
				await initRepo(a, "change-in-a.md");
				try {
					// When a cell changes into A and commits through sh()
					const result = await new EvalTool(sandbox.session({})).execute("call", {
						language,
						code: COMMIT_IN_A[language](a),
						timeout: 60,
					});
					const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
					// Then the commit lands in A, and S keeps its root commit and its untracked note
					expect(text).toMatch(/RESULT \{"head": ?"note in A"\}/);
					expect(git(a, "log", "-1", "--format=%s")).toBe("note in A");
					expect(git(a, "status", "--porcelain")).toBe("");
					expect(git(s, "log", "-1", "--format=%s")).toBe("root");
					expect(git(s, "status", "--porcelain")).toContain("stray-note.md");
				} finally {
					await fs.rm(a, { recursive: true, force: true });
				}
			},
		);

		for (const recreate of [false, true]) {
			it.skipIf(process.platform === "win32" || (language === "py" && !PYTHON_INTEGRATION))(
				`${language}: runs in the session cwd after the cell's directory was deleted${recreate ? " and recreated at the same path" : ""}`,
				async () => {
					// Given a cell that ran sh() in directory D
					const d = path.join(sandbox.dir(), "gone");
					await fs.mkdir(d);
					// When D is deleted (and a new directory made at its path) and the cell calls sh() again
					const result = await new EvalTool(sandbox.session({})).execute("call", {
						language,
						code: DELETED_CWD[language](d, recreate),
						timeout: 60,
					});
					const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
					// Then the command runs in the session cwd, neither failing nor entering the replacement
					const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
					expect(line && JSON.parse(line.slice("RESULT ".length))).toEqual({
						cwd: await fs.realpath(sandbox.dir()),
					});
				},
			);
		}

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: explicit sh() timeout outlasts a shorter cell timeout`,
			async () => {
				const { result, text } = await executeCell(language, LONGER_TIMEOUT_CELLS[language], 1);
				expect(result.details?.isError).toBeFalsy();
				expect(text.trim()).toBe("OUT done");
			},
			15_000,
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: sh() without a timeout still stops on the cell watchdog`,
			async () => {
				const { result, text } = await executeCell(language, WATCHDOG_CELLS[language], 1);
				expect(result.details?.isError).toBe(true);
				expect(text).toContain("timed out after 1s");
			},
			15_000,
		);
	}
});
