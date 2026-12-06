import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

afterEach(() => vi.restoreAllMocks());

it("updates async guidance when wait, turn-end delivery, or background execution availability changes", async () => {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
	const settings = Settings.isolated({ "async.enabled": true });
	let waitActive = true;
	const session = {
		cwd: "/tmp/task-async-description",
		hasUI: false,
		settings,
		turnEndDelivers: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		isToolActive: (name: string) => name !== "wait" || waitActive,
	};
	const tool = await TaskTool.create(session as unknown as ToolSession);
	for (const turnEndDelivers of [true, false]) {
		session.turnEndDelivers = turnEndDelivers;
		for (const waitTool of [true, false]) {
			waitActive = waitTool;
			const description = tool.description;
			expect(description).toContain("Results auto-deliver");
			// Sessions whose results start the next turn end it instead of waiting on subagents;
			// plain print mode and ACP, which cancel or hold results at turn end, keep `wait`.
			expect(description.includes("NEVER `wait` on a subagent")).toBe(waitTool && turnEndDelivers);
			expect(description.includes("Call `wait`")).toBe(waitTool && !turnEndDelivers);
		}
	}
	cfgAsyncEnabled.override(settings, false);
	expect(tool.description).not.toContain("Results auto-deliver");
});
