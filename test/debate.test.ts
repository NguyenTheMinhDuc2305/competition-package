import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Engine, type AgentRun } from "../src/workflow/engine.ts";
import { approvesAll, parseAgyResult, reviewContext } from "../src/workflow/debate.ts";
import { loadConfig } from "../src/workflow/config.ts";
import { validateResult } from "../src/workflow/results.ts";

const approved = { summary: "agreed", verdicts: [{ proposal: "proposal01", verdict: "accepted" }] };
const scout = { summary: "facts", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false };

function fixture(enabled = false) {
	const dir = mkdtempSync(join(tmpdir(), "competition-debate-"));
	const configPath = join(dir, ".pi/competition/workflow.json");
	mkdirSync(join(dir, ".pi/competition"), { recursive: true });
	writeFileSync(configPath, JSON.stringify({ agyEnabled: enabled }));
	let now = Date.parse("2026-12-01T00:00:00Z");
	const tasks: string[] = [];
	let reply: (task: string) => Promise<AgentRun> = async () => ({ status: "done", output: JSON.stringify(approved) });
	let criticReply: Record<string, unknown> | undefined;
	let e: Engine;
	e = new Engine({ projectDir: dir, pid: 321, isAlive: () => true, now: () => new Date(now), exec: async () => ({ code: 0, stdout: "", stderr: "" }), runAgent: async (agent, task) => {
		tasks.push(task);
		const step = e.busy!;
		if (agent === "agy") return reply(task);
		const result = step.kind.includes("scout") ? scout : step.kind.includes("research") ? { summary: "ideas", proposals: ["proposal01"] } : step.kind === "critic" ? criticReply ?? (step.input.final || step.input.agyEnabled ? approved : { summary: "legacy critique" }) : { summary: "stop", action: "stop", reason: "test end" };
		writeFileSync(e.store.resultPath(step), JSON.stringify(result));
		return { status: "done", output: "ok" };
	} });
	return { dir, configPath, e, tasks, setCriticReply: (r: Record<string, unknown>) => { criticReply = r; }, setReply: (f: typeof reply) => { reply = f; }, advance: () => { now += 121_000; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const badCoverage = {
	missing: [], duplicate: [approved.verdicts[0], approved.verdicts[0]],
	unknown: [{ proposal: "unknown", verdict: "accepted" }],
	extra: [...approved.verdicts, { proposal: "unknown", verdict: "accepted" }],
};
for (const kind of ["agy", "critic"] as const) for (const [label, verdicts] of Object.entries(badCoverage)) {
	test(`${kind} ${label} coverage retries the same review instead of spending a debate cycle`, async () => {
		const h = fixture(true);
		try {
			const bad = { summary: "yes", consensus: true, verdicts };
			assert.equal(approvesAll(bad, ["proposal01"]), false);
			if (kind === "agy") h.setReply(async () => ({ status: "done", output: JSON.stringify(bad) }));
			else h.setCriticReply(bad);
			await h.e.start({ name: "Comp", platform: "other", adopt: false });
			for (let n = 0; n < (kind === "agy" ? 4 : 3); n++) await h.e.runOne();
			const step = h.e.state!.steps.at(-1)!;
			assert.equal(step.key, `r0.${kind}.t1`);
			assert.equal(step.status, "sleeping");
			assert.equal(step.retries, 1);
			assert.equal(step.result, undefined);
			assert.match(step.error!, /exactly the expectedProposalIds/);
			assert.equal(existsSync(h.e.store.resultPath(step)), false, "invalid coverage cannot remain canonical");
			assert.equal(await h.e.runOne(), undefined, "repair uses timed backoff");
			assert.equal(h.e.state!.steps.some((s) => s.key === "r0.research.t2" || s.kind === "plan"), false);
			if (kind === "agy") h.setReply(async () => ({ status: "done", output: JSON.stringify(approved) }));
			else h.setCriticReply(approved);
			h.advance();
			await h.e.runOne();
			assert.equal(h.e.step(step.key)!.status, "done", "fresh repaired coverage completes the original review");
			assert.match(h.tasks.at(-1)!, /expectedProposalIds/);
		} finally { h.cleanup(); }
	});
}

for (const [label, verdicts] of Object.entries({
	contradiction: [{ proposal: "proposal01", verdict: "changes_requested" }],
	rejected: [{ proposal: "proposal01", verdict: "rejected" }],
	disputed: [{ proposal: "proposal01", verdict: "disputed" }],
})) {
	test(`consensus flag cannot override ${label} verdicts`, async () => {
		assert.equal(approvesAll({ summary: "yes", consensus: true, verdicts }, ["proposal01"]), false);
		const h = fixture(true);
		try {
			h.setReply(async () => ({ status: "done", output: JSON.stringify({ summary: "yes", consensus: true, verdicts }) }));
			await h.e.start({ name: "Comp", platform: "other", adopt: false });
			for (let n = 0; n < 4; n++) await h.e.runOne();
			assert.equal(h.e.state!.steps.at(-1)!.key, "r0.research.t2");
			assert.equal(h.e.state!.steps.some((s) => s.kind === "plan"), false);
		} finally { h.cleanup(); }
	});
}

test("review coverage validates expected IDs, all verdict IDs, and empty active sets without changing legacy critics", () => {
	for (const kind of ["critic", "agy"] as const) {
		for (const expectedProposalIds of [["proposal01", "proposal01"], [""], ["  "], [42], "proposal01", null, undefined]) {
			const got = validateResult(kind, approved, { agyEnabled: true, expectedProposalIds });
			assert.equal(got.ok, false, JSON.stringify(expectedProposalIds));
		}
		for (const proposal of ["", " ", 42, null]) {
			assert.equal(validateResult(kind, { summary: "bad", verdicts: [{ proposal, verdict: "accepted" }] }, { agyEnabled: true, expectedProposalIds: ["proposal01"] }).ok, false);
		}
		assert.equal(validateResult(kind, { summary: "no defensible ideas", verdicts: [] }, { agyEnabled: true, expectedProposalIds: [] }).ok, true);
		assert.equal(validateResult(kind, approved, { agyEnabled: true, expectedProposalIds: [] }).ok, false);
		const reordered = { summary: "review", verdicts: [{ proposal: "proposal02", verdict: "disputed" }, ...approved.verdicts] };
		assert.equal(validateResult(kind, reordered, { agyEnabled: true, expectedProposalIds: ["proposal01", "proposal02"] }).ok, true);
	}
	assert.equal(approvesAll({ summary: "empty", consensus: true, verdicts: [] }, []), false);
	assert.equal(validateResult("critic", { summary: "legacy" }, { expectedProposalIds: ["proposal01"] }).ok, true);
	assert.equal(validateResult("critic", { summary: "legacy final", verdicts: [] }, { final: true, expectedProposalIds: ["proposal01"] }).ok, true);
	assert.equal(parseAgyResult(JSON.stringify(approved), {}).ok, true, "standalone parsing remains schema-only without expected IDs");
	assert.equal(parseAgyResult(JSON.stringify(approved), { expectedProposalIds: ["proposal02"] }).ok, false);
});

test("AGY-enabled researcher/adoption require unique nonempty IDs before reviewers are scheduled", async () => {
	for (const kind of ["research", "adopt-research"] as const) {
		for (const proposals of [["proposal01", "proposal01"], [""], ["  "], [null]]) {
			assert.equal(validateResult(kind, { summary: "ideas", proposals }, { agyEnabled: true }).ok, false);
		}
		assert.equal(validateResult(kind, { summary: "none defensible", proposals: [] }, { agyEnabled: true }).ok, true);
		assert.equal(validateResult(kind, { summary: "legacy", proposals: ["proposal01", "proposal01"] }).ok, true);
		const h = fixture(true);
		try {
			await h.e.start({ name: "Comp", platform: "other", adopt: kind === "adopt-research" });
			await h.e.runOne();
			const step = h.e.state!.steps.at(-1)!;
			step.status = "running";
			writeFileSync(h.e.store.resultPath(step), JSON.stringify({ summary: "bad prior ids", proposals: ["proposal01", "proposal01"] }));
			h.e.store.save(h.e.state!, "interrupted-research");
			await h.e.runOne();
			assert.equal(h.tasks.length, 2, "malformed prior proposal set cannot be crash-recovered; researcher must repair it");
			assert.deepEqual(h.e.state!.steps.at(-1)!.input.expectedProposalIds, ["proposal01"]);
		} finally { h.cleanup(); }
	}
});

test("consensus needs unique active proposals and complete approvals, not a flag", () => {
	assert.equal(approvesAll(approved, ["proposal01"]), true);
	assert.equal(approvesAll(approved, ["proposal01", "proposal01"]), false);
	assert.equal(approvesAll(approved, []), false);
	assert.equal(approvesAll({ ...approved, consensus: false }, ["proposal01"]), false);
	assert.equal(parseAgyResult("```json\n" + JSON.stringify(approved) + "\n```", {}).ok, true);
	for (const output of ["null", "[]", "{", "notice\n" + JSON.stringify(approved), '{"summary":"only"}']) assert.equal(parseAgyResult(output, {}).ok, false);
});

for (const enabled of [false, true]) test(`debate snapshots mode/count across config toggle (initial ${enabled})`, async () => {
	const h = fixture(enabled);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		await h.e.runOne();
		const initial = h.e.state!.steps.at(-1)!;
		assert.equal(initial.input.agyEnabled, enabled);
		assert.equal(initial.input.debateTurns, enabled ? 3 : 2);
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: !enabled, debateTurns: 1 }));
		for (let n = 0; n < 12 && h.e.state!.status === "active"; n++) await h.e.runOne();
		const kinds = h.e.state!.steps.map((s) => s.kind);
		assert.equal(kinds.includes("agy"), enabled);
		assert.equal(kinds.filter((k) => k === "research").length, enabled ? 1 : 2);
		assert.equal(h.e.state!.status, "stopped");
	} finally { h.cleanup(); }
});

test("pre-opt-in pending debate stays legacy even with AGY enabled in config", async () => {
	const h = fixture(false);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		await h.e.runOne();
		const research = h.e.state!.steps.at(-1)!;
		delete research.input.agyEnabled;
		delete research.input.debateTurns;
		h.e.store.save(h.e.state!, "old-state");
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: true }));
		for (let n = 0; n < 6 && h.e.state!.status === "active"; n++) await h.e.runOne();
		assert.deepEqual(h.e.state!.steps.map((s) => s.kind), ["scout", "research", "critic", "research", "critic", "plan"]);
	} finally { h.cleanup(); }
});

for (const enabled of [false, true]) test(`adoption hands active IDs to reviewers (AGY ${enabled})`, async () => {
	const h = fixture(enabled);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: true });
		for (let n = 0; n < 5 && h.e.state!.status === "active"; n++) await h.e.runOne();
		assert.deepEqual(h.e.state!.steps.map((s) => s.kind), enabled ? ["adopt-scout", "adopt-research", "critic", "agy", "plan"] : ["adopt-scout", "adopt-research", "critic", "plan"]);
		assert.match(h.tasks[1]!, /ACTIVE proposal ids/);
		assert.match(h.tasks[1]!, /debate\/r0.md/);
		assert.match(h.tasks[2]!, /Exact expected active proposal IDs: \["proposal01"\]/);
		assert.equal(h.e.state!.steps[2]!.input.final, !enabled);
		if (enabled) assert.match(h.tasks[3]!, /Exact expected active proposal IDs: \["proposal01"\]/);
	} finally { h.cleanup(); }
});

test("AGY receives inline proposal and critic evidence, returns JSON; engine publishes canonical result", async () => {
	const h = fixture(true);
	try {
		mkdirSync(join(h.dir, "docs/PROPOSAL"), { recursive: true });
		writeFileSync(join(h.dir, "docs/PROPOSAL/proposal01.md"), "# Proposal\nUse grouped validation, not random splits.");
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 4; n++) await h.e.runOne();
		const task = h.tasks.at(-1)!;
		assert.match(task, /Use grouped validation/);
		assert.match(task, /r0.critic.t1/);
		assert.match(task, /read-only reviewer/);
		assert.doesNotMatch(task, /write the JSON result to|credentials from|MINIO_|KAGGLE_API_TOKEN/);
		assert.deepEqual(JSON.parse(readFileSync(h.e.store.path("results/r0.agy.t1.json"), "utf8")), approved);
		assert.equal(h.e.state!.steps.at(-1)!.input.consensus, true);
	} finally { h.cleanup(); }
});

test("AGY planning snapshot includes deadline and safe limits, never raw resource credentials", async () => {
	const h = fixture(true);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 3; n++) await h.e.runOne();
		h.e.state!.competition.deadline = "2026-12-02T12:00:00Z";
		h.e.store.save(h.e.state!, "deadline");
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: true, finalPhaseHours: 48, maxFixAttempts: 1, sshPassword: "CONFIG_SECRET" }));
		writeFileSync(h.e.store.path("resources.md"), "SSH password: RESOURCE_SECRET; ssh user@private-host");
		writeFileSync(h.e.store.path("planning-constraints.json"), JSON.stringify({
			allowedLocations: ["ssh", "kaggle"], gpuMemoryGiB: 24, gpuHoursRemaining: 12,
			maxExperimentHours: 4, maxLocalStorageGiB: 100, maxConcurrentJobs: 1,
			sshAllowedUtcHours: [22, 6], colabRequiresUser: true,
			sshPassword: "SUMMARY_SECRET", command: "ssh private-host", notes: "SECRET_NOTES",
		}));
		await h.e.runOne();
		const task = h.tasks.at(-1)!;
		assert.match(task, /"deadline": "2026-12-02T12:00:00.000Z"/);
		assert.match(task, /"hoursUntilDeadline": 36/);
		assert.match(task, /"finalPhaseHours": 48/);
		assert.match(task, /"maxFixAttempts": 1/);
		for (const [key, value] of [["gpuMemoryGiB", 24], ["gpuHoursRemaining", 12], ["maxExperimentHours", 4], ["maxLocalStorageGiB", 100], ["maxConcurrentJobs", 1]]) assert.ok(task.includes(`"${key}": ${value}`));
		assert.match(task, /"allowedLocations": \[\s*"ssh",\s*"kaggle"/);
		assert.match(task, /"sshAllowedUtcHours": \[\s*22,\s*6/);
		assert.match(task, /"colabRequiresUser": true/);
		assert.doesNotMatch(task, /RESOURCE_SECRET|CONFIG_SECRET|SUMMARY_SECRET|SECRET_NOTES|private-host|sshPassword/);
	} finally { h.cleanup(); }
});

for (const [label, contents] of Object.entries({
	missing: undefined,
	malformed: "{",
	oversized: " ".repeat(8193) + '{"gpuHoursRemaining":99}',
	invalid: JSON.stringify({ gpuHoursRemaining: "SECRET", gpuMemoryGiB: -1, maxExperimentHours: 1e7, allowedLocations: ["SECRET"], sshAllowedUtcHours: [0, 25], colabRequiresUser: "SECRET", nested: { token: "SECRET" } }),
})) test(`AGY missing/invalid planning constraints are unknown and bounded (${label})`, async () => {
	const h = fixture(true);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		if (contents !== undefined) writeFileSync(h.e.store.path("planning-constraints.json"), contents);
		h.e.state!.competition.deadline = "SECRET_INVALID_DATE";
		const context = reviewContext(h.dir, h.e.state!, h.e.state!.steps[0]!);
		assert.match(context, /"resources": \{\}/);
		assert.match(context, /"deadline": "unknown"/);
		assert.match(context, /UNKNOWN, not unlimited/);
		assert.doesNotMatch(context, /SECRET|"gpuHoursRemaining"/);
		assert.ok(context.length < 3000, "invalid resource payload is not copied or echoed");
	} finally { h.cleanup(); }
});

for (const status of ["failed", "aborted"] as const) test(`AGY ${status} ignores valid output AND any CLI-written canonical file`, async () => {
	const h = fixture(true);
	try {
		h.setReply(async () => {
			writeFileSync(h.e.store.resultPath(h.e.busy!), JSON.stringify(approved));
			return { status, output: JSON.stringify(approved), error: "runner failed" };
		});
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 4; n++) await h.e.runOne();
		const step = h.e.step("r0.agy.t1")!;
		assert.equal(step.status, "sleeping");
		assert.equal(step.result, undefined);
		assert.equal(existsSync(h.e.store.resultPath(step)), false);
		assert.equal(h.e.state!.steps.some((s) => s.kind === "plan"), false);
	} finally { h.cleanup(); }
});

test("AGY quota recovery is timed, bounded and cannot be auto-skipped or bypassed by output", async () => {
	const h = fixture(true);
	try {
		h.setReply(async () => ({ status: "failed", output: JSON.stringify(approved), error: 'quota exceeded or unavailable on every account of pool "agy"; usable again in 1s' }));
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 4; n++) await h.e.runOne();
		assert.equal(h.e.step("r0.agy.t1")!.wait!.check.kind, "time");
		assert.equal(await h.e.runOne(), undefined);
		for (let n = 0; n < 2; n++) { h.advance(); await h.e.runOne(); }
		assert.equal(h.e.step("r0.agy.t1")!.status, "waiting_user");
		h.advance();
		assert.equal(await h.e.runOne(), undefined, "legacy pool migration cannot reset AGY retry bounds");
		h.e.userDone("r0.agy.t1");
		h.setReply(async () => ({ status: "done", output: JSON.stringify(approved) }));
		await h.e.runOne();
		assert.equal(h.e.step("r0.agy.t1")!.status, "sleeping", "fresh quota token/evidence still required");
		h.advance();
		h.setReply(async () => ({ status: "done", output: JSON.stringify({ ...approved, quotaRecoveryToken: h.e.busy!.quotaRecovery!.confirmationToken, quotaRecoveryEvidence: "Reviewed inline proposal and critic afresh" }) }));
		await h.e.runOne();
		assert.equal(h.e.step("r0.agy.t1")!.status, "done");
		assert.equal(h.e.step("r0.agy.t1")!.quotaRecovery, undefined);
	} finally { h.cleanup(); }
});

for (const mode of ["dispose", "takeover", "claim"] as const) test(`AGY output publication is fenced after ${mode}`, async () => {
	const h = fixture(true);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 3; n++) await h.e.runOne();
		h.setReply(async () => {
			if (mode === "dispose") h.e.dispose();
			else if (mode === "takeover") writeFileSync(h.e.store.path("lock.json"), JSON.stringify({ pid: 999, heartbeat: Date.now(), startedAt: new Date().toISOString() }));
			else mkdirSync(h.e.store.path("lock.claim"));
			return { status: "done", output: JSON.stringify(approved) };
		});
		if (mode === "dispose") await h.e.runOne();
		else await assert.rejects(h.e.runOne(), /lock/);
		assert.equal(existsSync(h.e.store.path("results/r0.agy.t1.json")), false);
		assert.equal(h.e.state!.steps.some((s) => s.kind === "plan"), false);
	} finally { h.cleanup(); }
});

test("one enabled cycle ends in researcher closing, never false consensus", async () => {
	const h = fixture(true);
	try {
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: true, debateTurns: 1 }));
		h.setReply(async () => ({ status: "done", output: JSON.stringify({ summary: "still disagree", consensus: true, verdicts: [{ proposal: "proposal01", verdict: "disputed" }] }) }));
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 6; n++) await h.e.runOne();
		assert.deepEqual(h.e.state!.steps.map((s) => s.key), ["r0.scout", "r0.research.t1", "r0.critic.t1", "r0.agy.t1", "r0.research.final", "r1.plan"]);
		assert.equal(h.e.step("r1.plan")!.input.consensus, false);
		assert.match(h.tasks[4]!, /Preserve unresolved disagreements/);
		assert.match(h.tasks[5]!, /did not reach consensus/);
	} finally { h.cleanup(); }
});

test("interrupted AGY never recovers a CLI-written canonical result without fresh successful output", async () => {
	const h = fixture(true);
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 3; n++) await h.e.runOne();
		const agy = h.e.step("r0.agy.t1")!;
		agy.status = "running";
		writeFileSync(h.e.store.resultPath(agy), JSON.stringify(approved));
		h.e.store.save(h.e.state!, "interrupted");
		h.setReply(async () => ({ status: "failed", output: "", error: "unavailable" }));
		await h.e.runOne();
		assert.equal(h.e.step(agy.key)!.status, "sleeping");
		assert.equal(h.e.step(agy.key)!.result, undefined);
		assert.match(h.tasks.at(-1)!, /prior attempt was interrupted/);
	} finally { h.cleanup(); }
});

test("explicit debate count is respected; generated defaults leave the mode-dependent count implicit", async () => {
	const h = fixture(false);
	try {
		rmSync(h.configPath);
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		const raw = JSON.parse(readFileSync(h.configPath, "utf8"));
		assert.equal(raw.agyEnabled, false);
		assert.equal(raw.debateTurns, undefined);
		assert.equal(loadConfig(h.configPath).config.debateTurns, 2);
		writeFileSync(h.configPath, JSON.stringify({ ...raw, agyEnabled: true }));
		assert.equal(loadConfig(h.configPath).config.debateTurns, 3);
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: true, debateTurns: 1 }));
		assert.equal(loadConfig(h.configPath).config.debateTurns, 1);
	} finally { h.cleanup(); }
});
