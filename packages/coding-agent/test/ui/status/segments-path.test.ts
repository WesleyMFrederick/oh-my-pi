/**
 * The status line's `path` segment in a linked git worktree: it always names both the project and the
 * worktree dir, even when the worktree dir equals the branch the git segment already shows.
 */
import { describe, expect, it } from "bun:test";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";
import { corpusStatusFacts } from "./fixture";

const settings = effectiveStatusSettings({ preset: "custom", sessionAccent: false });

function pathText(worktreeName: string, branch: string | null): string | undefined {
	const view = segmentView(
		"path",
		{
			...corpusStatusFacts(),
			worktree: { projectName: "pi", worktreeName },
			git: { branch, status: null, pr: null },
		},
		settings,
	);
	return view?.spans.map(part => part.t).join("");
}

describe("status line path segment in a linked worktree", () => {
	it.each([
		["xx", "xx", "pi/xx"],
		["wt-icon", "icon", "pi/wt-icon"],
		["xx", null, "pi/xx"],
	] as const)("worktree %s on branch %s shows %s", (worktreeName, branch, expected) => {
		expect(pathText(worktreeName, branch)).toBe(expected);
	});
});
