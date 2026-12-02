import assert from "node:assert/strict";
import { test } from "node:test";
import { elapsed, MAX_ACTIONS, renderLive, STEP_TITLES } from "../src/workflow/live.ts";

const step = { key: "r0.scout", agent: "scout", round: 0, title: STEP_TITLES.scout! };

test("before the first progress: the step, the agent, the time and what it is for", () => {
	assert.deepEqual(renderLive(step, undefined, 0, 5_000), ["🏁 r0.scout · scout · 5s — reading the competition, downloading and processing the data", "   starting the agent…"]);
});

test("while running: model, account, session, latest actions (the running one marked), the agent's words, usage", () => {
	const lines = renderLive(
		step,
		{
			status: "running",
			model: "anthropic-account-2/claude-opus-5-5",
			thinking: "medium",
			pool: "anthropic",
			priorMessages: 0,
			switches: ["anthropic → anthropic-account-2 (rate_limit (429))"],
			items: [
				{ kind: "tool", name: "mcp__browsermcp__browser", summary: "mcp__browsermcp__browser {\"commands\":\"tab new https://kaggle.com/c/x\"}" },
				{ kind: "tool", name: "bash", summary: "$ kaggle competitions download -c x" },
			],
			usage: { turns: 3, input: 45_000, output: 2_100, cacheRead: 30_000, cost: 0.42 },
		},
		0,
		192_000,
	);
	assert.equal(lines[0], "🏁 r0.scout · scout · 3m12s — reading the competition, downloading and processing the data");
	assert.equal(lines[1], "   anthropic-account-2/claude-opus-5-5:medium · pool anthropic · new session");
	assert.equal(lines[2], "   ⇄ anthropic → anthropic-account-2 (rate_limit (429))");
	assert.match(lines[3]!, /^ {3}✓ mcp__browsermcp__browser/);
	assert.equal(lines[4], "   ▸ $ kaggle competitions download -c x");
	assert.equal(lines[5], "   turns 3 · in 45k · out 2k · cache 30k · $0.42");
});

test("long runs: only the latest actions, with a count of earlier ones; text last; long lines cut", () => {
	const items = Array.from({ length: 10 }, (_, i) => ({ kind: "tool" as const, name: "read", summary: `read file${i}.py` }));
	const lines = renderLive(step, { status: "running", priorMessages: 12, items: [...items, { kind: "text", text: `Found the metric: ${"x".repeat(200)}` }] }, 0, 3_700_000);
	assert.match(lines[0]!, /1h01m/);
	assert.equal(lines[1], "   continues its session (12 msgs)");
	assert.equal(lines[2], `   … ${10 - MAX_ACTIONS} earlier action(s)`);
	assert.equal(lines.filter((l) => /^ {3}✓ read/.test(l)).length, MAX_ACTIONS, "no action marked running when the agent is writing text");
	assert.match(lines.at(-1)!, /^ {3}💬 Found the metric: x+…$/);
	assert.ok(lines.every((l) => l.length <= 110));
});

test("elapsed time format", () => {
	assert.equal(elapsed(0), "0s");
	assert.equal(elapsed(59_999), "59s");
	assert.equal(elapsed(61_000), "1m01s");
	assert.equal(elapsed(2 * 3_600_000 + 5 * 60_000), "2h05m");
});

test("every step kind has a title", () => {
	for (const kind of ["scout", "adopt-scout", "adopt-research", "research", "critic", "agy", "plan", "solve", "train", "collect", "cleanup", "review", "submit", "report", "discussions"]) assert.ok(STEP_TITLES[kind], kind);
});
