import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { loadAgentsMd } from "@oh-my-pi/pi-coding-agent/discovery/agents-md";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

async function initRepo(dir: string): Promise<void> {
	fs.mkdirSync(dir, { recursive: true });
	await $`git init -q ${dir}`.quiet();
	await $`git -C ${dir} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit --allow-empty -qm probe`.quiet();
}

describe("standalone AGENTS.md walk from a checkout nested in another checkout", () => {
	// A linked worktree placed inside the primary checkout (e.g. `repo/.worktrees/wq`) is the
	// same project at another revision: the primary checkout's AGENTS.md is a second, older or
	// newer copy of the worktree's own file, so it must not load. Workspace files above the
	// primary checkout still load, exactly as they do for a session in the primary checkout.
	test.each([[".worktrees/wq"], ["trees/wq"]])(
		"linked worktree at repo/%s loads its own and the workspace file, not the primary checkout's",
		async worktreeRel => {
			// Given a workspace AGENTS.md, a primary checkout with its own AGENTS.md, and a
			// linked worktree of the same repository nested inside it
			clearCache();
			using tmp = TempDir.createSync("pi-agents-md-nested-wt-");
			const home = fs.realpathSync(tmp.path());
			const repo = path.join(home, "ws", "repo");
			const worktree = path.join(repo, worktreeRel);
			await initRepo(repo);
			await $`git -C ${repo} worktree add -q --detach ${worktree}`.quiet();
			await writeFiles(home, {
				"ws/AGENTS.md": "workspace",
				"ws/repo/AGENTS.md": "primary checkout copy",
				"ws/repo/trees/AGENTS.md": "inside primary checkout",
				[path.join("ws/repo", worktreeRel, "AGENTS.md")]: "worktree copy",
			});

			// When the walk starts in the nested worktree
			const result = await loadAgentsMd({ cwd: worktree, home, repoRoot: worktree });

			// Then only the worktree's own file and the workspace file load
			expect(result.items.map(file => file.path)).toEqual([
				path.join(worktree, "AGENTS.md"),
				path.join(home, "ws", "AGENTS.md"),
			]);
		},
	);

	// A worktree whose Git metadata is broken is not provably the same repository: git
	// discovery falls through to the enclosing checkout or fails to read the metadata, and
	// neither may count as a match.
	test.each<[string, (repo: string, worktree: string) => void]>([
		[
			"admin dir was deleted",
			repo => fs.rmSync(path.join(repo, ".git", "worktrees", "wq"), { recursive: true, force: true }),
		],
		[
			".git file points nowhere",
			(_repo, worktree) => fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /nonexistent\n"),
		],
		[
			".git file is not UTF-8",
			(_repo, worktree) => fs.writeFileSync(path.join(worktree, ".git"), Buffer.from([0xff, 0xfe])),
		],
	])("nested worktree whose %s still loads the enclosing checkout's AGENTS.md", async (_label, breakGitMetadata) => {
		// Given a linked worktree nested in the primary checkout whose Git metadata is broken
		clearCache();
		using tmp = TempDir.createSync("pi-agents-md-nested-broken-wt-");
		const home = fs.realpathSync(tmp.path());
		const repo = path.join(home, "ws", "repo");
		const worktree = path.join(repo, "trees", "wq");
		await initRepo(repo);
		await $`git -C ${repo} worktree add -q --detach ${worktree}`.quiet();
		breakGitMetadata(repo, worktree);
		await writeFiles(home, {
			"ws/AGENTS.md": "workspace",
			"ws/repo/AGENTS.md": "primary checkout copy",
			"ws/repo/trees/wq/AGENTS.md": "worktree copy",
		});

		// When the walk starts in the nested worktree
		const result = await loadAgentsMd({ cwd: worktree, home, repoRoot: worktree });

		// Then the walk loads every file, as it does for unrelated nested directories
		expect(result.items.map(file => file.path)).toEqual([
			path.join(worktree, "AGENTS.md"),
			path.join(repo, "AGENTS.md"),
			path.join(home, "ws", "AGENTS.md"),
		]);
	});

	test("a different repository nested in a checkout still loads the enclosing checkout's AGENTS.md", async () => {
		// Given an independent repository nested inside another repository's checkout
		clearCache();
		using tmp = TempDir.createSync("pi-agents-md-nested-repo-");
		const home = fs.realpathSync(tmp.path());
		const outer = path.join(home, "ws", "outer");
		const inner = path.join(outer, "vendor", "lib");
		await initRepo(outer);
		await initRepo(inner);
		await writeFiles(home, { "ws/outer/AGENTS.md": "outer", "ws/outer/vendor/lib/AGENTS.md": "inner" });

		// When the walk starts in the nested repository
		const result = await loadAgentsMd({ cwd: inner, home, repoRoot: inner });

		// Then the enclosing repository's file still loads
		expect(result.items.map(file => file.path)).toEqual([
			path.join(inner, "AGENTS.md"),
			path.join(outer, "AGENTS.md"),
		]);
	});
});
