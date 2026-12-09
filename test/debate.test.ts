import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Step, StepStatus } from "../src/engine/types.ts";
import { Engine } from "../src/workflow/engine.ts";
import { DEFAULT_CONFIG, loadConfig, writeDefaultConfig } from "../src/workflow/config.ts";
import { buildTask } from "../src/workflow/tasks.ts";
import { RESULT_SCHEMAS, validateResult } from "../src/workflow/results.ts";

const approved = { summary: "agreed", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true };
const scout = { summary: "facts", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false };
const now = "2026-12-01T00:00:00Z";

function fixture(config: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "competition-debate-"));
	const configPath = join(dir, ".pi/competition/workflow.json");
	mkdirSync(join(dir, ".pi/competition"), { recursive: true });
	writeFileSync(configPath, JSON.stringify({ proposalsPerRound: 1, ...config }));
	const calls: string[] = [], tasks: string[] = [], logs: string[] = [], commands: string[] = [];
	let criticReply: Record<string, unknown> = approved;
	let e: Engine;
	const make = (pid = 321) => new Engine({ projectDir: dir, pid, isAlive: () => true, now: () => new Date(now),
		log: (m) => logs.push(m), exec: async (cmd) => { commands.push(cmd); return { code: 0, stdout: "", stderr: "" }; },
		runAgent: async (agent, task) => {
			calls.push(agent); tasks.push(task);
			assert.notEqual(agent, "agy", "removed reviewer must never be dispatched");
			const step = e.busy!;
			const result = step.kind.includes("scout") ? scout : step.kind.includes("research") ? { summary: "ideas", proposals: ["proposal01"] }
				: step.kind === "validation" ? { summary: "split", status: "ready", scheme: "5-fold", command: "python eval.py", metricsPath: "metrics.json" }
				: step.kind === "validation-review" ? { summary: "sound", verdict: "pass" }
				: step.kind === "critic" ? criticReply : { summary: "stop", action: "stop", reason: "test end" };
			writeFileSync(e.store.resultPath(step), JSON.stringify(result));
			return { status: "done" as const, output: "ok" };
		},
	});
	e = make();
	return { dir, configPath, get e() { return e; }, calls, tasks, logs, commands, make,
		restart() { e.dispose(); e = make(); },
		setCritic(r: Record<string, unknown>) { criticReply = r; },
		cleanup() { e.dispose(); rmSync(dir, { recursive: true, force: true }); },
	};
}
type Fixture = ReturnType<typeof fixture>;
async function finish(h: Fixture) {
	for (let n = 0; n < 20 && h.e.state!.status === "active"; n++) if (!await h.e.runOne()) break;
}
async function legacy(h: Fixture, status: StepStatus, turn = 1, turns = 3) {
	await h.e.start({ name: "Comp", platform: "other", adopt: false });
	const input = { agyEnabled: true, agyModel: "old-model", debateTurns: turns, debate: "-2", forced: true, turn, final: turn >= turns, expectedProposalIds: ["proposal01"] };
	const record = (kind: Step["kind"], state: StepStatus): Step => ({ key: `r0.${kind}.t${turn}`, kind, agent: kind === "research" ? "researcher" : kind, round: 0, input: { ...input }, status: state, retries: 2, createdAt: now });
	const review = record("agy", status);
	review.error = 'quota exceeded or unavailable on every account of pool "agy"; usable again in 1s';
	review.quotaRecovery = { since: now, confirmationToken: "old-token" };
	if (status === "sleeping") review.wait = { reason: "legacy retry", check: { kind: "command", command: "MUST_NOT_EXECUTE" }, nextCheckAt: now, checkEverySec: 30 };
	if (status === "waiting_user") review.userAction = "failed 3 times: legacy quota";
	h.e.state!.steps = [
		{ ...record("research", "done"), result: { summary: "ideas", proposals: ["proposal01"] } },
		{ ...record("critic", "done"), result: { ...approved, verdicts: [{ proposal: "proposal01", verdict: "disputed" }] } },
		review,
	];
	writeFileSync(h.e.store.resultPath(review), JSON.stringify(approved)); // must NOT autoaccept this
	writeFileSync(h.e.store.path("agy-session.json"), '{"conversationId":"history"}');
	h.e.store.save(h.e.state!, "legacy-fixture");
	return structuredClone(review);
}

for (const enabled of [false, true]) for (const turns of [undefined, 1, 3, 6]) test(`removed config ${enabled}, count ${turns ?? "default"}: classic debate only`, async () => {
	const h = fixture({ agyEnabled: enabled, agyModel: "anything", ...(turns ? { debateTurns: turns } : {}) });
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		for (let n = 0; n < 3; n++) await h.e.runOne(); // scout, then the evaluation standard (solver, reviewer)
		assert.equal(h.e.state!.steps.at(-1)!.key, "r1.research.t1");
		assert.equal(h.e.state!.steps.at(-1)!.input.debateTurns, turns ?? 2);
		assert.equal(h.e.state!.steps.at(-1)!.input.agyEnabled, undefined);
		writeFileSync(h.configPath, JSON.stringify({ agyEnabled: !enabled, debateTurns: 1, proposalsPerRound: 1 }));
		h.restart();
		await finish(h);
		assert.deepEqual(h.calls, ["scout", "solver", "reviewer", ...Array.from({ length: turns ?? 2 }, () => ["researcher", "critic"]).flat(), "planner"]);
		assert.ok(h.logs.some((s) => /agyEnabled is ignored.*removed/.test(s)));
		assert.ok(h.logs.some((s) => /agyModel is ignored.*removed/.test(s)));
		assert.ok(!existsSync(h.e.store.path("agy-session.json")));
		assert.ok(!h.e.state!.steps.some((s) => s.kind === "agy"));
	} finally { h.cleanup(); }
});

for (const adopt of [false, true]) test(`legacy enabled research snapshot cannot inject reviewer (adopt=${adopt})`, async () => {
	const h = fixture({ agyEnabled: true });
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt });
		for (let n = 0; n < 3; n++) await h.e.runOne(); // scout, then the evaluation standard
		const research = h.e.state!.steps.at(-1)!;
		assert.equal(research.kind, adopt ? "adopt-research" : "research");
		research.input.agyEnabled = true;
		research.input.debateTurns = 3;
		h.e.store.save(h.e.state!, "legacy-snapshot");
		h.restart();
		await finish(h);
		assert.equal(h.calls.filter((a) => a === "critic").length, adopt ? 1 : 3);
		assert.equal(h.calls.at(-1), "planner");
		assert.ok(!h.e.state!.steps.some((s) => s.kind === "agy"));
		assert.ok(h.e.state!.steps.filter((s) => s.kind === "critic").every((s) => s.input.agyEnabled === undefined));
	} finally { h.cleanup(); }
});

for (const status of ["pending", "running", "sleeping", "waiting_user", "failed"] as const) test(`restart migrates legacy ${status} without replay, result acceptance or check`, async () => {
	const h = fixture({ agyEnabled: true });
	try {
		const before = await legacy(h, status);
		h.restart();
		await h.e.tick(); // migration itself has no agent/command side effects
		const review = h.e.step(before.key)!;
		assert.equal(review.status, "skipped");
		assert.equal(review.result, undefined);
		assert.equal(review.endedAt, undefined);
		assert.deepEqual(review.quotaRecovery, before.quotaRecovery);
		assert.equal(h.e.state!.steps.at(-1)!.key, "r0.research.t2");
		assert.equal(h.e.state!.steps.at(-1)!.input.agyEnabled, undefined);
		assert.equal(h.e.state!.steps.at(-1)!.input.forced, true);
		assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
		assert.equal(readFileSync(h.e.store.resultPath(review), "utf8"), JSON.stringify(approved));
		assert.equal(readFileSync(h.e.store.path("agy-session.json"), "utf8"), '{"conversationId":"history"}');
		const journal = readFileSync(h.e.store.path("journal.jsonl"), "utf8").trim().split("\n").map((s) => JSON.parse(s));
		assert.deepEqual(journal.find((j) => j.event === "legacy-agy-bypassed").evidence, before);
		h.restart(); await h.e.tick();
		assert.equal(h.e.state!.steps.filter((s) => s.key === "r0.research.t2").length, 1, "idempotent migration");
		await finish(h);
		assert.doesNotMatch(h.calls.join(","), /agy/);
		assert.ok(!h.e.state!.steps.some((s) => s.kind === "plan" && s.input.consensus === true));
		assert.throws(() => h.e.retry(before.key), /removed/);
		assert.throws(() => h.e.userDone(before.key), /removed/);
		assert.throws(() => h.e.recheck(before.key, { kind: "command", command: "MUST_NOT_EXECUTE" }), /removed/);
	} finally { h.cleanup(); }
});

for (const status of ["pending", "running", "sleeping", "waiting_user"] as const) for (const guard of ["agy-process-lease.json", "agy-process-unresolved.json", "both"]) test(`legacy ${status} with ${guard}: park and preserve guard across restart`, async () => {
	const h = fixture();
	try {
		const before = await legacy(h, status);
		const guards = guard === "both" ? ["agy-process-lease.json", "agy-process-unresolved.json"] : [guard];
		for (const file of guards) writeFileSync(h.e.store.path(file), "unreadable legacy metadata");
		h.restart();
		assert.equal(await h.e.runOne(), undefined);
		assert.equal(h.e.state!.status, "stopped");
		assert.equal(h.e.state!.autoloop, false);
		assert.equal(h.e.step(before.key)!.status, "waiting_user");
		assert.match(h.e.step(before.key)!.userAction!, /ALL descendants.*restart Pi.*\/run resume/);
		assert.equal(h.e.state!.steps.length, 3);
		assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
		h.restart();
		assert.throws(() => h.e.setAutoloop(true), /legacy process guard remains/);
		assert.equal(await h.e.runOne(), undefined);
		for (const file of guards) assert.equal(readFileSync(h.e.store.path(file), "utf8"), "unreadable legacy metadata");
		assert.equal(h.e.step(before.key)!.result, undefined);
		// Simulate operator-verified cleanup, never production automatic deletion.
		for (const file of guards) rmSync(h.e.store.path(file));
		h.restart(); h.e.setAutoloop(true); await h.e.runOne();
		assert.equal(h.e.step(before.key)!.status, "skipped");
		assert.deepEqual(h.calls, ["researcher"]);
	} finally { h.cleanup(); }
});

// Snapshot every workflow file except the ownership lock (which commands must acquire).
function workflowFiles(h: Fixture) {
	return Object.fromEntries(readdirSync(h.e.store.dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name !== "lock.json")
		.map((entry) => { const path = join(entry.parentPath, entry.name); return [path, readFileSync(path, "utf8")]; }));
}

for (const guard of ["agy-process-lease.json", "agy-process-unresolved.json", "both"]) {
	for (const stopped of [false, true]) for (const quota of ["none", "gate", "legacy-error"] as const) {
		test(`non-AGY continuation blocked by ${guard}, stopped=${stopped}, quota=${quota}`, async () => {
			const h = fixture();
			try {
				await h.e.start({ name: "Comp", platform: "other", adopt: false });
				const step = (kind: Step["kind"]): Step => ({ key: `r1.${kind}`, kind, agent: kind, round: 1,
					input: { key: "original-submission-key", reviewKey: "r1.review", next: "review" }, status: "waiting_user", retries: 2, createdAt: now,
					result: { summary: "unconfirmed old result", check: { kind: "command", command: "MUST_NOT_RUN" } },
					userAction: "verify original work", parkedWait: { reason: "original job", check: { kind: "command", command: "MUST_NOT_RUN" }, checkEverySec: 30, nextCheckAt: now },
					...(quota === "gate" ? { quotaRecovery: { since: now, confirmationToken: "keep-token" } } : {}),
					...(quota === "legacy-error" ? { error: 'quota exceeded or unavailable on every account of pool "anthropic"; usable again in 1s' } : {}),
				});
				h.e.state!.steps = [step("train"), step("submit"), step("cleanup"), { ...step("review"), status: "done", result: { summary: "passed", verdict: "pass" } }];
				h.e.state!.noImprovement = 4; h.e.state!.researchedInStreak = true;
				h.e.store.save(h.e.state!, "non-agy-guard-fixture");
				for (const record of h.e.state!.steps) {
					writeFileSync(h.e.store.resultPath(record), JSON.stringify(record.result));
					writeFileSync(`${h.e.store.resultPath(record)}.old.stale`, "prior evidence");
				}
				const guards = guard === "both" ? ["agy-process-lease.json", "agy-process-unresolved.json"] : [guard];
				for (const file of guards) writeFileSync(h.e.store.path(file), "unreadable but blocking");
				if (stopped) {
					assert.equal(await h.e.runOne(), undefined);
					assert.equal(h.e.state!.status, "stopped");
				}
				h.restart();
				const before = structuredClone(h.e.state);
				const files = workflowFiles(h);
				const actions: (() => unknown)[] = [
					() => h.e.userDone("r1.train"), () => h.e.userDone("r1.cleanup"), () => h.e.userDone("r1.submit"),
					() => h.e.retry("r1.train"), () => h.e.retry("r1.submit"),
					() => h.e.recheck("r1.train", { kind: "command", command: "replacement" }),
					() => h.e.recheck("r1.submit", { kind: "command", command: "replacement" }),
					() => h.e.skipSubmission("r1.submit", "decline upload"),
					() => h.e.setAutoloop(true), // /run resume and /autoloop on
					() => h.e.prepareStep(), // /step must not reactivate
				];
				for (const action of actions) {
					assert.throws(action, /legacy process guard remains/);
					assert.deepEqual(h.e.state, before);
					assert.deepEqual(workflowFiles(h), files, "no state/journal/result changes or evidence archiving");
				}
				await assert.rejects(h.e.start({ name: "replacement", platform: "other", adopt: true }), /legacy process guard remains/);
				assert.deepEqual(h.e.state, before); assert.deepEqual(workflowFiles(h), files);
				assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
				assert.doesNotThrow(() => h.e.status());
				h.e.setAutoloop(false); h.e.stop("user stop remains allowed");
				assert.equal(h.e.state!.status, "stopped"); assert.equal(h.e.state!.autoloop, false);
				assert.deepEqual(h.e.state!.steps, before!.steps, "stop/off cannot change quota gates or jobs");
				for (const file of guards) assert.equal(readFileSync(h.e.store.path(file), "utf8"), "unreadable but blocking");
			} finally { h.cleanup(); }
		});
	}
}

test("continuation checks acquire ownership before consulting legacy guards", async () => {
	const h = fixture();
	try {
		await h.e.start({ name: "Comp", platform: "other", adopt: false });
		writeFileSync(h.e.store.path("agy-process-unresolved.json"), "{}");
		const other = h.make(999);
		const files = workflowFiles(h);
		assert.throws(() => other.setAutoloop(true), /another Pi window/);
		assert.throws(() => other.userDone("r1.train"), /another Pi window/);
		assert.deepEqual(workflowFiles(h), files);
	} finally { h.cleanup(); }
});

for (const verdict of ["accepted", "rejected", "changes_requested", "disputed"]) test(`last legacy cycle (${verdict}) closes honestly, then planner`, async () => {
	const h = fixture();
	try {
		await legacy(h, "running", 3, 3);
		h.e.step("r0.critic.t3")!.result = { ...approved, verdicts: [{ proposal: "proposal01", verdict }] };
		h.e.store.save(h.e.state!, "verdict"); h.restart();
		await finish(h);
		assert.deepEqual(h.calls, ["researcher", "planner"]);
		assert.equal(h.e.step("r0.research.final")!.status, "done");
		assert.equal(h.e.step("r1.plan")!.input.consensus, false);
		assert.match(h.tasks[0]!, /NOT consensus/);
		assert.match(h.tasks[1]!, /NOT consensus/);
		assert.doesNotMatch(h.tasks.join("\n"), /reached consensus|all three accepted/);
	} finally { h.cleanup(); }
});

test("completed legacy reviews remain byte-for-byte history, not replayed or migrated", async () => {
	const h = fixture();
	try {
		await legacy(h, "done");
		const review = h.e.state!.steps.at(-1)!;
		review.result = approved;
		const before = structuredClone(review);
		h.e.state!.steps.push({ key: "r1.plan", kind: "plan", agent: "planner", round: 1, input: { consensus: true, agyEnabled: true }, status: "pending", retries: 0, createdAt: now });
		h.e.store.save(h.e.state!, "historical-review"); h.restart();
		await finish(h);
		assert.deepEqual(h.e.step(review.key), before);
		assert.deepEqual(h.calls, ["planner"]);
		assert.doesNotMatch(h.tasks[0]!, /reached consensus|all three accepted/);
		assert.match(h.tasks[0]!, /not proof of agreement/);
		assert.doesNotMatch(readFileSync(h.e.store.path("journal.jsonl"), "utf8"), /legacy-agy-bypassed/);
	} finally { h.cleanup(); }
});

test("guard blocks even with only completed history and pending planner", async () => {
	const h = fixture();
	try {
		await legacy(h, "done");
		const before = structuredClone(h.e.state!.steps);
		writeFileSync(h.e.store.path("agy-process-lease.json"), "{}");
		h.restart(); await h.e.runOne();
		assert.equal(h.e.state!.status, "stopped");
		assert.deepEqual(h.e.state!.steps, before);
		assert.deepEqual(h.calls, []);
	} finally { h.cleanup(); }
});

for (const kind of ["train", "submit"] as const) test(`migration never advances ${kind} or relaxes its quota gate`, async () => {
	const h = fixture();
	try {
		await legacy(h, "pending");
		const job: Step = { key: `r1.${kind}`, kind, agent: kind === "train" ? "trainer" : "submitter", round: 1, input: { key: "same-idempotency-key" }, status: "waiting_user", retries: 3, createdAt: now,
			quotaRecovery: { since: now, confirmationToken: "job-token" }, userAction: "verify original job" };
		h.e.state!.steps.push(job); h.e.store.save(h.e.state!, "job-gate"); h.restart();
		await h.e.tick();
		assert.deepEqual(h.e.step(job.key), job);
		assert.equal(h.e.state!.steps.length, 4);
		assert.equal(await h.e.runOne(), undefined);
		assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
	} finally { h.cleanup(); }
});

test("missing completed critic parks safely, preserves evidence, never invents continuation", async () => {
	const h = fixture();
	try {
		await legacy(h, "pending");
		h.e.state!.steps = h.e.state!.steps.filter((s) => s.kind !== "critic");
		h.e.store.save(h.e.state!, "missing-critic"); h.restart();
		await h.e.runOne();
		assert.equal(h.e.state!.status, "stopped");
		assert.equal(h.e.state!.steps.at(-1)!.status, "waiting_user");
		assert.match(h.e.state!.stopReason!, /no valid completed critic/);
		assert.deepEqual(h.calls, []);
	} finally { h.cleanup(); }
});

for (const mode of ["other-owner", "claim", "disposed"] as const) test(`migration requires owned lock (${mode})`, async () => {
	const h = fixture();
	try {
		await legacy(h, "running");
		const before = readFileSync(h.e.store.statePath, "utf8");
		const journal = readFileSync(h.e.store.path("journal.jsonl"), "utf8");
		if (mode === "other-owner") await assert.rejects(h.make(999).runOne(), /another Pi window/);
		else if (mode === "claim") {
			mkdirSync(h.e.store.path("lock.claim"));
			await assert.rejects(h.e.runOne(), /lock/);
		} else { h.e.dispose(); assert.equal(await h.e.runOne(), undefined); }
		assert.equal(readFileSync(h.e.store.statePath, "utf8"), before);
		assert.equal(readFileSync(h.e.store.path("journal.jsonl"), "utf8"), journal);
		assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
	} finally { h.cleanup(); }
});

for (const closing of [false, true]) test(`pending legacy ${closing ? "closing" : "final critic"} ignores old consensus/mode input`, async () => {
	const h = fixture({ agyEnabled: true });
	try {
		await legacy(h, "done", 3, 3);
		const step = h.e.state!.steps[closing ? 0 : 1]!;
		step.status = "pending";
		step.input.consensus = true;
		if (closing) { step.input.closing = true; step.key = "r0.research.final"; }
		h.setCritic({ ...approved, verdicts: [{ proposal: "proposal01", verdict: "rejected" }] });
		h.e.store.save(h.e.state!, "pending-legacy-continuation"); h.restart();
		await finish(h);
		assert.deepEqual(h.calls, [closing ? "researcher" : "critic", "planner"]);
		assert.notEqual(h.e.step("r1.plan")!.input.consensus, true);
		assert.doesNotMatch(h.tasks.join("\n"), /reached consensus|all three accepted|You are AGY/);
		assert.match(h.tasks.at(-1)!, closing ? /NOT consensus/ : /not proof of agreement/);
	} finally { h.cleanup(); }
});

for (const adopt of [false, true]) test(`process guard also blocks a fresh start (adopt=${adopt}) before commands`, async () => {
	const h = fixture();
	try {
		writeFileSync(h.e.store.path("agy-process-lease.json"), "{}");
		await assert.rejects(h.e.start({ name: "Comp", platform: "kaggle", slug: "comp", adopt }), /ALL descendants.*\/run resume/);
		assert.deepEqual(h.commands, []); assert.deepEqual(h.calls, []);
		assert.equal(existsSync(h.e.store.statePath), false);
		assert.equal(readFileSync(h.e.store.path("agy-process-lease.json"), "utf8"), "{}");
	} finally { h.cleanup(); }
});

for (const kind of ["train", "submit"] as const) test(`legacy review migration cannot crash-recover an unconfirmed ${kind} result`, async () => {
	const h = fixture();
	try {
		await legacy(h, "running");
		const job: Step = { key: `r1.${kind}`, kind, agent: kind === "train" ? "trainer" : "submitter", round: 1, input: { key: "original-key" }, status: "running", retries: 0, createdAt: now };
		h.e.state!.steps.push(job);
		writeFileSync(h.e.store.resultPath(job), JSON.stringify(kind === "train" ? { summary: "old completion", status: "completed", location: "ssh" } : { summary: "old score", status: "scored", lb: 1 }));
		h.e.store.save(h.e.state!, "interrupted-job"); h.restart();
		await h.e.runOne();
		assert.equal(h.e.step("r0.agy.t1")!.status, "skipped");
		assert.equal(h.e.step(job.key)!.status, "sleeping", "fake agent omitted fresh recovery token/evidence");
		assert.ok(h.e.step(job.key)!.quotaRecovery);
		assert.match(h.tasks[0]!, /QUOTA RECOVERY/);
		assert.deepEqual(h.calls, [job.agent]);
		assert.equal(h.e.state!.steps.length, 4, "no collect, report or new plan");
		assert.equal(h.e.state!.round, 0);
	} finally { h.cleanup(); }
});

for (const corruption of ["duplicate-critic", "multiple-obsolete", "invalid-turns"] as const) test(`ambiguous legacy continuation parks safely (${corruption})`, async () => {
	const h = fixture();
	try {
		await legacy(h, "pending");
		if (corruption === "duplicate-critic") h.e.state!.steps.splice(2, 0, { ...structuredClone(h.e.state!.steps[1]!), key: "duplicate" });
		else if (corruption === "multiple-obsolete") h.e.state!.steps.push({ ...structuredClone(h.e.state!.steps[2]!), key: "duplicate" });
		else h.e.state!.steps[1]!.input.debateTurns = "invalid";
		h.e.store.save(h.e.state!, "ambiguous-history"); h.restart();
		await h.e.runOne();
		assert.equal(h.e.state!.status, "stopped");
		assert.equal(h.e.step("r0.agy.t1")!.status, "waiting_user");
		assert.deepEqual(h.calls, []); assert.deepEqual(h.commands, []);
	} finally { h.cleanup(); }
});

test("no active AGY schema/task/runner; generated config exposes only current options", async () => {
	const h = fixture();
	try {
		const review = await legacy(h, "pending");
		assert.throws(() => buildTask(review, { state: h.e.state!, config: DEFAULT_CONFIG, now: new Date(now), resultPath: "unused" }), /removed/);
		assert.equal("agy" in RESULT_SCHEMAS, false);
		assert.equal(validateResult("agy", approved).ok, false);
		for (const file of ["agy.ts", "agy-process.ts", "agy-job.ps1"]) assert.equal(existsSync(new URL(`../src/engine/${file}`, import.meta.url)), false);
		rmSync(h.configPath); writeDefaultConfig(h.configPath);
		assert.deepEqual(JSON.parse(readFileSync(h.configPath, "utf8")), DEFAULT_CONFIG);
		assert.equal(loadConfig(h.configPath).config.debateTurns, 2);
		assert.equal("agyEnabled" in DEFAULT_CONFIG, false); assert.equal("agyModel" in DEFAULT_CONFIG, false);
	} finally { h.cleanup(); }
});
