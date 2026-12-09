/**
 * The round loop: discussions once per round → debate ending with proposalsPerRound runnable
 * proposals → plan → the experiments one after another → round summary; the shared evaluation
 * standard; busy resources; deferred submissions; state compaction; migration of older states.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecRunner } from "../src/engine/checkers.ts";
import type { RunState, Step } from "../src/engine/types.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/workflow/config.ts";
import { localTime, reportFormat, type ReportMeta } from "../src/workflow/reports.ts";
import { experimentsLine } from "../src/workflow/rounds.ts";
import { type AgentRun, DISCUSSIONS_KEPT, Engine, LIMIT_MAX_COUNT, LIMIT_MIN_SEC, PLAN_WAIT_MAX_COUNT, PLAN_WAIT_MIN_SEC } from "../src/workflow/engine.ts";

/** A result to write, "fail" (the agent fails), or { error } (the agent run fails with that error, e.g. an account refusal). */
type Reply = Record<string, unknown> | "fail";
type Answer = Reply | ((ctx: { step: Step; task: string; n: number }) => Reply);

const SCOUT = { summary: "read", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false, deadline: "2027-06-01T00:00:00Z", dailySubmissionLimit: 5 };
const READY = { summary: "5-fold split and scorer", status: "ready", scheme: "5-fold group split, seed 42", command: "python eval.py --oof", metricsPath: "outputs/metrics.json", baseline: { cv: 0.7 }, commit: "val001" };
const PASS = { summary: "valid", verdict: "pass", cv: 0.8, cvDelta: 0.1, cvReliability: "unknown", recommendation: "submit" };

/** Fake agents: an answer per step key, per "eK.kind", or per kind; sensible defaults otherwise. */
function harness(options: { config?: Record<string, unknown>; answers?: Record<string, Answer>; exec?: ExecRunner; dir?: string; start?: string } = {}) {
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "competition-loop-"));
	const w = (...p: string[]) => join(dir, ".pi", "competition", ...p);
	mkdirSync(w(), { recursive: true });
	if (!existsSync(w("workflow.json"))) writeFileSync(w("workflow.json"), JSON.stringify({ ...(options.config ?? {}) }));
	let now = Date.parse(options.start ?? "2026-12-01T00:00:00Z");
	const reports: { text: string; meta: ReportMeta }[] = [];
	const answers: Record<string, Answer> = { ...(options.answers ?? {}) };
	const calls: string[] = [];
	const tasks = new Map<string, string[]>();
	const logs: string[] = [];
	const counts = new Map<string, number>();
	let engine!: Engine;
	const defaults = (step: Step): Reply => {
		const i = step.input;
		switch (step.kind) {
			case "scout": case "adopt-scout": return SCOUT;
			case "validation": return READY;
			case "validation-review": return { summary: "sound", verdict: "pass" };
			case "discussions": return { summary: "nothing new", important: false };
			case "research": case "adopt-research": return { summary: "ideas", proposals: Array.from({ length: Number(i.proposalsPerRound ?? 1) }, (_, k) => `proposal${step.round}${k + 1}`) };
			case "critic": return { summary: "agreed", verdicts: ((i.expectedProposalIds as string[] | undefined) ?? []).map((proposal) => ({ proposal, verdict: "accepted" })), consensus: true };
			case "plan": return { summary: "ordered", action: "run", experiments: ((i.candidates as string[] | undefined) ?? ["proposal01"]).map((proposal) => ({ proposal, location: "ssh" })), reason: "by expected gain" };
			case "solve": return { summary: "implemented", commit: `c-${step.key}` };
			case "train": return { summary: "trained", status: "completed", location: "ssh" };
			case "collect": return { summary: "downloaded", status: "ok", localPath: `.pi/competition/runs/r${step.round}`, cv: 0.8, cleanup: { done: true, remaining: [] } };
			case "review": return i.evalMode === "ready" ? PASS : { summary: "sound", verdict: "pass" };
			case "submit": return { summary: "scored", status: "scored", lb: 0.5, rank: 9, top1: 0.9 };
			case "report": return { summary: "scored", status: "scored", lb: 0.5, rank: 9 };
			default: return { summary: "ok" };
		}
	};
	const runAgent = async (agent: string, task: string): Promise<AgentRun> => {
		const key = /`\.pi\/competition\/results\/([^`]+)\.json`/.exec(task)![1]!;
		const step = engine.step(key)!;
		calls.push(`${agent}:${key}`);
		tasks.set(key, [...(tasks.get(key) ?? []), task]);
		const n = counts.get(key) ?? 0;
		counts.set(key, n + 1);
		const exp = typeof step.input.exp === "number" ? `e${step.input.exp}.${step.kind}` : undefined;
		const answer = answers[key] ?? (exp ? answers[exp] : undefined) ?? answers[step.kind];
		const reply = typeof answer === "function" ? answer({ step, task, n }) : (answer ?? defaults(step));
		if (reply === "fail") return { status: "failed", output: "", error: "model error" };
		if (typeof reply.error === "string" && Object.keys(reply).length === 1) return { status: "failed", output: "", error: reply.error };
		mkdirSync(w("results"), { recursive: true });
		writeFileSync(w("results", `${key}.json`), JSON.stringify(step.quotaRecovery ? { ...reply, quotaRecoveryToken: step.quotaRecovery.confirmationToken, quotaRecoveryEvidence: "checked" } : reply));
		return { status: "done", output: "ok" };
	};
	const make = (pid = 4242) => new Engine({ projectDir: dir, runAgent, exec: options.exec ?? (async (command) => ({ code: 0, stdout: /echo (complete|failed)/.exec(command)?.[1] ?? "running", stderr: "" })), now: () => new Date(now), log: (m) => logs.push(m), report: (text, meta) => reports.push({ text, meta }), pid, isAlive: (p) => p === pid });
	engine = make();
	const h = {
		dir, w, calls, logs, answers, reports,
		/** The reports of one kind, as text. */
		reported: (kind: ReportMeta["kind"]) => reports.filter((r) => r.meta.kind === kind).map((r) => r.text),
		get engine() { return engine; },
		reopen(pid?: number) { engine = make(pid); return engine; },
		now: () => now,
		advance(ms: number) { now += ms; },
		task: (key: string, n = 0) => tasks.get(key)?.[n] ?? "",
		keys: (filter: (s: Step) => boolean = () => true) => engine.state!.steps.filter(filter).map((s) => `${s.key}:${s.status}`),
		step: (key: string) => engine.step(key),
		round: (n: number) => engine.state!.rounds!.find((r) => r.round === n)!,
		experiments: (n: number) => engine.state!.rounds!.find((r) => r.round === n)!.experiments.map((e) => `e${e.exp}:${e.status}`),
		journal: () => readFileSync(w("journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
		/** Run steps until `done` or nothing can run now. */
		async run(done: () => boolean = () => false, max = 300) {
			for (let n = 0; n < max && !done(); n++) if (!(await engine.runOne())) return;
		},
		cleanup() { rmSync(dir, { recursive: true, force: true }); },
	};
	return h;
}
const start = (h: ReturnType<typeof harness>, adopt = false) => h.engine.start({ name: "Comp", platform: "other", slug: "comp", adopt });
const ofRound = (round: number) => (s: Step) => s.round === round;

// ---- a whole round ------------------------------------------------------------------------------------

test("a round of three experiments, one after another: one fixed then scored, one invalid and closed, one whose submission waits for the daily limit", async () => {
	const h = harness({
		answers: {
			// e1: the reviewer asks for a fix once, then passes; its submission hits the daily limit first.
			"r1.e1.review": { summary: "wrong folds file", verdict: "fix", cvReliability: "unknown", recommendation: "hold", issues: ["uses folds_v0.csv"] },
			"r1.e1.review.2": { ...PASS, cv: 0.82 },
			"r1.e1.submit.2": ({ n }) => (n === 0 ? { summary: "no submissions left", status: "limit_reached", resetAt: "2026-12-02T00:00:00Z" } : { summary: "scored", status: "scored", lb: 0.78, rank: 4, top1: 0.9 }),
			// e2: cannot be made valid.
			"r1.e2.review": { summary: "uses test labels", verdict: "invalid", cvReliability: "unknown", recommendation: "hold", issues: ["leak is the idea itself"] },
			// e3: launched on a remote machine; valid but weak, still submitted.
			"r1.e3.train": { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600 },
			"r1.e3.review": { ...PASS, cv: 0.71, cvDelta: -0.11, cvReliability: "low", recommendation: "hold", summary: "valid, CV below the best" },
			"r1.e3.submit": { summary: "scored", status: "scored", lb: 0.74, rank: 6, top1: 0.9 },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e3.train")?.status === "sleeping");
		// Debate → plan → experiments in the planner's order, strictly sequential.
		assert.deepEqual(h.keys(), [
			"r0.scout:done", "r0.validation:done", "r0.validation-review:done",
			"r1.research.t1:done", "r1.critic.t1:done", "r1.research.t2:done", "r1.critic.t2:done", "r1.plan:done",
			"r1.e1.solve:done", "r1.e1.train:done", "r1.e1.collect:done", "r1.e1.review:done",
			"r1.e1.solve.2:done", "r1.e1.train.2:done", "r1.e1.collect.2:done", "r1.e1.review.2:done", "r1.e1.submit.2:sleeping",
			"r1.e2.solve:done", "r1.e2.train:done", "r1.e2.collect:done", "r1.e2.review:done",
			"r1.e3.solve:done", "r1.e3.train:sleeping",
		]);
		assert.deepEqual(h.step("r1.research.t1")!.input.proposalsPerRound, 3);
		assert.match(h.task("r1.research.t1"), /must end with \*\*exactly 3 runnable proposals\*\*/);
		assert.match(h.task("r1.plan"), /List \*\*exactly 3 experiments\*\* in `experiments`.*The debate ended with: proposal11, proposal12, proposal13\./);
		assert.deepEqual(h.round(1).experiments.map((e) => [e.exp, e.proposal, e.status]), [[1, "proposal11", "deferred"], [2, "proposal12", "closed"], [3, "proposal13", "running"]]);
		assert.match(h.round(1).experiments[1]!.reason!, /^invalid, closed without a submission: uses test labels \(leak is the idea itself\)/);
		assert.ok(!h.calls.some((c) => c.startsWith("submitter:r1.e2")), "an invalid experiment is never submitted");
		assert.ok(!h.calls.some((c) => c.startsWith("planner:") && c !== "planner:r1.plan"), "a closed experiment moves on to the next one, never back to the planner");
		assert.match(h.task("r1.e1.solve.2"), /fix attempt 2 of this experiment\. Problem to fix: review asked for a fix: wrong folds file \(uses folds_v0\.csv\)/);
		assert.equal(h.step("r1.e1.submit.2")!.input.key, "comp-r1-e1-a2");
		assert.equal(Date.parse(h.step("r1.e1.submit.2")!.wait!.nextCheckAt), Date.parse("2026-12-02T00:00:00Z"), "it waits for the reset the submitter named");
		assert.match(h.task("r1.e2.solve"), /\(the section of experiment e2\)/);
		assert.match(h.task("r1.e2.solve"), /Shared evaluation standard \(READY\).*`python eval\.py --oof`/);
		assert.match(h.task("r1.e2.collect"), /runs\/r1\/e2\//);

		// The round stays open: e1 waits for the reset, e3 trains. The reset comes while e3 trains:
		// the deferred submission runs when due, between e3's steps, with the same key.
		assert.equal(h.engine.state!.round, 1);
		h.advance(25 * 3_600_000);
		const calls = h.calls.length;
		await h.run();
		assert.deepEqual(h.calls.slice(calls), ["submitter:r1.e1.submit.2"], "the deferred submission ran when due; e3 is still training");
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:closed", "e3:running"]);
		assert.equal(h.engine.state!.round, 1, "not every experiment is terminal yet");
		assert.equal(h.step("r2.discussions"), undefined);

		// e3 finishes: collected, reviewed (valid but weak: submitted anyway, with the reviewer's note), scored.
		h.engine.recheck("r1.e3.train", { kind: "command", command: "echo complete" });
		h.advance(1000);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.match(h.task("r1.e3.submit"), /The reviewer's note: recommendation hold; CV reliability low; CV change vs best -0\.11: valid, CV below the best/);
		assert.match(h.task("r1.e3.review"), /Best CV so far \(before this experiment\): 0\.82 — proposal11 \(round 1\)/);
		assert.match(h.task("r1.e3.review"), /\| 1\.e1 \| proposal11 \| 0\.82 \| 0\.78 \| 4 \|/, "the reviewer gets the CV–LB history of every scored submission");
		const info = h.round(1);
		assert.deepEqual(info.experiments.map((e) => [e.status, e.cv, e.lb, e.rank, e.attempts]), [["scored", 0.82, 0.78, 4, 2], ["closed", 0.8, undefined, undefined, 1], ["scored", 0.71, 0.74, 6, 1]]);
		assert.ok(info.closedAt && info.improved);
		// The round counts once, by its best score.
		assert.deepEqual(h.engine.state!.best, { lb: 0.78, round: 1 });
		assert.equal(h.engine.state!.noImprovement, 0);
		assert.equal(h.engine.state!.round, 2);
		assert.ok(h.logs.some((l) => /round 1 finished: 2 of 3 experiment\(s\) scored, best LB 0\.78 \(e1 proposal11\) — new best/.test(l)));
		assert.equal(h.journal().filter((e) => e.event === "round-closed").length, 1);

		// Round 2: discussions once, then the researcher and the planner get the recorded table.
		await h.run(() => h.step("r2.plan")?.status === "done");
		assert.deepEqual(h.keys(ofRound(2)).slice(0, 6), ["r2.discussions:done", "r2.research.t1:done", "r2.critic.t1:done", "r2.research.t2:done", "r2.critic.t2:done", "r2.plan:done"]);
		for (const key of ["r2.research.t1", "r2.plan"]) {
			assert.match(h.task(key), /Round 1:\n\n\| # \| Proposal \| Location \| Status \| CV \| LB \| Rank \| Closed\/skipped because \|/);
			assert.match(h.task(key), /\| e1 \| proposal11 \| ssh \| scored \| 0\.82 \| 0\.78 \| 4 \|  \|/);
			assert.match(h.task(key), /\| e2 \| proposal12 \| ssh \| closed \| 0\.8 \|  \|  \| invalid, closed without a submission: uses test labels/);
		}
		const progress = readFileSync(join(h.dir, "docs", "Progress.md"), "utf8");
		assert.match(progress, /\| 1 \| proposal11 \| 0\.82 \| 0\.78 \| 4 \|/);
		assert.match(h.engine.status(), /Evaluation: ready — 5-fold group split, seed 42; scoring command: `python eval\.py --oof`; baseline CV 0\.7/);
	} finally {
		h.cleanup();
	}
});

test("a submitted experiment whose score is awaited does not hold the next one back; the round ends when every score is in", async () => {
	const h = harness({
		config: { proposalsPerRound: 2 },
		answers: {
			"e1.submit": { summary: "submitted", status: "submitted", check: { kind: "agent" }, checkEverySec: 300 },
			"e1.report": ({ n }) => (n === 0 ? { summary: "not yet", status: "pending" } : { summary: "scored", status: "scored", lb: 0.6, rank: 8 }),
			"e2.submit": { summary: "scored", status: "scored", lb: 0.55, rank: 9 },
		},
	});
	try {
		await start(h);
		await h.run();
		assert.deepEqual(h.experiments(1), ["e1:scoring", "e2:scored"]);
		assert.equal(h.step("r1.e1.report")!.status, "sleeping");
		assert.equal(h.engine.state!.round, 1, "e1 is not terminal: the round is still open");
		h.advance(1_801_000);
		await h.run(() => h.step("r1.e1.report")!.status === "sleeping" && h.calls.at(-1) === "submitter:r1.e1.report");
		assert.deepEqual(h.experiments(1), ["e1:scoring", "e2:scored"], "still pending");
		h.advance(1_801_000);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scored"]);
		assert.deepEqual(h.engine.state!.best, { lb: 0.6, round: 1 });
	} finally {
		h.cleanup();
	}
});

// ---- discussions --------------------------------------------------------------------------------------

test("discussions run once per round and are never re-triggered by a pending request (regression: 9,239 scout runs in 66 h)", async () => {
	const h = harness({
		config: { proposalsPerRound: 1 },
		answers: {
			// The scout legitimately does not handle the request (it waits for a reply).
			discussions: { summary: "question q-001 waits for the organisers' reply", important: true, handledRequests: [] },
			"e1.train": { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600 },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		// The old loop condition: the scout has run, no discussions step is open, and a request is pending.
		mkdirSync(h.w("requests"), { recursive: true });
		writeFileSync(h.w("requests", "q-001.md"), "# May we use external weather data?\n");
		assert.equal(h.engine.pendingRequests().length, 1);
		// 66 hours of timer wakes (every 10 minutes), as in the real run: nothing but the training check.
		for (let n = 0; n < 400; n++) {
			h.advance(600_000);
			await h.engine.runOne();
		}
		assert.deepEqual(h.keys((s) => s.kind === "discussions"), [], "no discussions step in the first round, and none created by the pending request or by time");
		assert.deepEqual(h.calls.filter((c) => c.startsWith("scout:")), ["scout:r0.scout"]);
		assert.equal(h.engine.state!.discussionsNextAt, undefined);
		assert.equal(h.engine.nextWakeAt(), Date.parse(h.step("r1.e1.train")!.wait!.nextCheckAt), "only the training check wakes the workflow");

		// The round ends; the next one starts with ONE discussions check, which is given the request.
		h.engine.recheck("r1.e1.train", { kind: "command", command: "echo complete" });
		await h.run(() => h.step("r2.research.t1") !== undefined);
		assert.match(h.task("r2.discussions"), /q-001: May we use external weather data\?/);
		assert.match(h.task("r2.discussions"), /left out of handledRequests: it stays in the folder and comes back at the start of the next round/);
		assert.ok(existsSync(h.w("requests", "q-001.md")), "not handled: still pending");
		assert.ok(h.logs.some((l) => /1 request\(s\) to the scout were not handled; they wait for the next round's discussions check/.test(l)));
		// It was not handled, and still nothing re-triggers the scout: the round goes on to its debate and experiments.
		await h.run(() => h.step("r2.e1.train")?.status === "sleeping");
		for (let n = 0; n < 100; n++) {
			h.advance(600_000);
			await h.engine.runOne();
		}
		assert.deepEqual(h.keys((s) => s.kind === "discussions"), ["r2.discussions:done"]);
		assert.deepEqual(h.calls.filter((c) => c.startsWith("scout:")), ["scout:r0.scout", "scout:r2.discussions"]);
		assert.ok(h.calls.indexOf("scout:r2.discussions") < h.calls.indexOf("researcher:r2.research.t1"), "discussions come first in the round, with no priority jump later");
		assert.match(h.engine.status(), /Discussions: read once at the start of each round · 1 request\(s\) to the scout wait for the next round/);

		// A handled request is archived.
		h.answers.discussions = { summary: "posted", important: false, handledRequests: ["q-001"] };
		h.engine.recheck("r2.e1.train", { kind: "command", command: "echo complete" });
		await h.run(() => h.step("r3.research.t1") !== undefined);
		assert.ok(existsSync(h.w("requests", "done", "q-001.md")));
	} finally {
		h.cleanup();
	}
});

// ---- the debate ends with exactly N runnable proposals ---------------------------------------------------

test("debate: too few proposals are refused with the reason; a critic that does not approve all sends the researcher to close with the full set", async () => {
	const h = harness({
		config: { debateTurns: 1 },
		answers: {
			"r1.research.t1": ({ n }) => (n === 0 ? { summary: "two ideas", proposals: ["p1", "p2"] } : { summary: "three ideas", proposals: ["p1", "p2", "p3"] }),
			"r1.critic.t1": { summary: "p3 duplicates a rejected idea", verdicts: [{ proposal: "p1", verdict: "accepted" }, { proposal: "p2", verdict: "revised" }, { proposal: "p3", verdict: "rejected" }], consensus: false },
			"r1.research.final": { summary: "replaced p3 by p4", proposals: ["p1", "p2", "p4"] },
			"r1.plan": { summary: "stop here", action: "stop", reason: "test end" },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.research.t1")?.status === "sleeping");
		assert.match(h.step("r1.research.t1")!.error!, /proposals must list exactly 3 runnable proposal\(s\) \(you listed 2\); if no more are defensible, say why in fewerReason/);
		h.advance(61_000);
		await h.run();
		assert.deepEqual(h.keys(ofRound(1)), ["r1.research.t1:done", "r1.critic.t1:done", "r1.research.final:done", "r1.plan:done"]);
		assert.match(h.task("r1.research.final"), /End with exactly 3 runnable proposals \(accepted or revised\): repair a criticised proposal, or replace a rejected one/);
		assert.match(h.task("r1.critic.t1"), /If you do not accept every proposal, the researcher closes the debate next/);
		assert.deepEqual(h.step("r1.plan")!.input.candidates, ["p1", "p2", "p4"]);
		assert.equal(h.step("r1.plan")!.input.closedByResearcher, true);
		assert.match(h.task("r1.plan"), /The researcher closed the debate.*NOT consensus/);
		assert.equal(h.engine.state!.status, "stopped");

		// /run resume after the planner stopped: the planner is asked again; the round's discussions and debate are not repeated.
		h.answers["r1.plan.2"] = { summary: "run two", action: "run", experiments: [{ proposal: "p1", location: "ssh" }, { proposal: "p4", location: "kaggle" }], reason: "p2 needs data we do not have yet" };
		h.engine.setAutoloop(true);
		assert.equal(h.engine.state!.steps.at(-1)!.key, "r1.plan.2");
		await h.run(() => h.step("r1.e1.solve") !== undefined);
		assert.deepEqual(h.round(1).experiments.map((e) => `${e.proposal}@${e.location}`), ["p1@ssh", "p4@kaggle"]);
		assert.ok(h.logs.some((l) => /r1\.plan\.2: the planner ordered 2 experiment\(s\) instead of 3 \(proposalsPerRound\): p2 needs data we do not have yet/.test(l)), "fewer than proposalsPerRound: accepted with a warning");
		assert.ok(h.logs.some((l) => /round 1: 2 experiment\(s\), one after another: e1 p1 \(ssh\), e2 p4 \(kaggle\)/.test(l)));
	} finally {
		h.cleanup();
	}
});

// ---- the evaluation standard ---------------------------------------------------------------------------

test("validation: a rejected standard is fixed and verified again; then it is ready and recorded", async () => {
	const h = harness({
		config: { proposalsPerRound: 1 },
		answers: {
			"r0.validation-review": { summary: "groups leak", verdict: "fail", issues: ["the same vessel is in two folds"] },
			"r0.validation.2": { ...READY, scheme: "5-fold GROUP split by vessel", commit: "val002" },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.research.t1") !== undefined);
		assert.deepEqual(h.keys(ofRound(0)), ["r0.scout:done", "r0.validation:done", "r0.validation-review:done", "r0.validation.2:done", "r0.validation-review.2:done"]);
		assert.match(h.task("r0.validation"), /ONE scoring command.*metrics JSON holding the per-fold scores and their mean/);
		assert.match(h.task("r0.validation"), /Write docs\/Evaluation\.md/);
		assert.match(h.task("r0.validation.2"), /This is attempt 2\. The reviewer rejected the previous version: groups leak \(the same vessel is in two folds\)/);
		assert.match(h.task("r0.validation-review"), /No leakage.*\n.*The split mirrors the test set.*\n.*The metric is the organisers'.*\n.*Deterministic/);
		const evaluation = JSON.parse(readFileSync(h.w("evaluation.json"), "utf8"));
		assert.deepEqual({ ...evaluation, at: undefined }, { mode: "ready", scheme: "5-fold GROUP split by vessel", command: "python eval.py --oof", metricsPath: "outputs/metrics.json", baselineCv: 0.7, commit: "val002", builtBy: "r0.validation.2", verifiedBy: "r0.validation-review.2", at: undefined });
		assert.deepEqual(h.engine.state!.evaluation, evaluation);
		assert.match(h.engine.validationStatus(), /Evaluation standard: ready — 5-fold GROUP split by vessel.*\n.*built by r0\.validation\.2, verified by r0\.validation-review\.2/);
	} finally {
		h.cleanup();
	}
});

test("validation: still rejected after the fix attempts, or declared impossible → unavailable (the user is warned); reviews then use pass/fail", async () => {
	const failing = harness({ config: { proposalsPerRound: 1, maxFixAttempts: 1 }, answers: { "validation-review": { summary: "metric differs from the organisers'", verdict: "fail", issues: ["macro vs micro average"] } } });
	try {
		await start(failing);
		await failing.run(() => failing.step("r1.e1.review")?.status === "done");
		assert.deepEqual(failing.keys(ofRound(0)).slice(1), ["r0.validation:done", "r0.validation-review:done", "r0.validation.2:done", "r0.validation-review.2:done"], "1 + maxFixAttempts builds");
		assert.equal(failing.engine.state!.evaluation!.mode, "unavailable");
		assert.match(failing.engine.state!.evaluation!.reason!, /verification failed after 2 attempt\(s\): metric differs/);
		assert.ok(failing.logs.some((l) => /did not pass verification after 2 attempt\(s\).*continues WITHOUT a shared validation.*\/run validation rebuild/.test(l)));
		assert.equal(failing.step("r1.e1.review")!.input.evalMode, "unavailable");
		assert.match(failing.task("r1.e1.review"), /"verdict": "pass" \| "fail", "fixable"\?: boolean/);
		assert.match(failing.task("r1.e1.solve"), /There is no shared evaluation standard \(verification failed after 2 attempt/);
	} finally {
		failing.cleanup();
	}

	const none = harness({ config: { proposalsPerRound: 1 }, answers: { validation: { summary: "no labels", status: "unavailable", reason: "the labels are only on the organisers' server" } } });
	try {
		await start(none);
		await none.run(() => none.step("r1.research.t1") !== undefined);
		assert.deepEqual(none.keys(ofRound(0)), ["r0.scout:done", "r0.validation:done"], "nothing to verify");
		assert.deepEqual([none.engine.state!.evaluation!.mode, none.engine.state!.evaluation!.reason], ["unavailable", "the labels are only on the organisers' server"]);
		assert.match(none.engine.status(), /Evaluation: unavailable \(the labels are only on the organisers' server\)/);
		assert.ok(none.logs.some((l) => /no shared evaluation standard \(the labels are only/.test(l)));
	} finally {
		none.cleanup();
	}
});

test("review without the standard: a negative result (fixable false) closes the experiment at once; a fixable failure goes back to the solver, bounded", async () => {
	let reviews = 0;
	const h = harness({
		config: { proposalsPerRound: 2 },
		answers: {
			validation: { summary: "no labels", status: "unavailable", reason: "no local labels" },
			// e1: "Nothing to train": before, this ran maxFixAttempts pointless solve → train → collect → review cycles.
			"e1.review": () => (reviews++, { summary: "the idea did not help: CV 0.61 vs 0.70", verdict: "fail", fixable: false }),
			// e2: a result without the field behaves as before (the solver fixes it).
			"e2.review": ({ step }) => (step.input.attempt === 1 ? { summary: "submission has the wrong columns", verdict: "fail", issues: ["id column missing"] } : { summary: "sound", verdict: "pass" }),
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.equal(reviews, 1);
		assert.deepEqual(h.keys((s) => s.round === 1 && s.input.exp === 1), ["r1.e1.solve:done", "r1.e1.train:done", "r1.e1.collect:done", "r1.e1.review:done"], "no fix cycle for a negative result");
		assert.match(h.round(1).experiments[0]!.reason!, /^nothing to fix: the idea did not help/);
		assert.deepEqual(h.keys((s) => s.round === 1 && s.input.exp === 2).map((k) => k.split(":")[0]), ["r1.e2.solve", "r1.e2.train", "r1.e2.collect", "r1.e2.review", "r1.e2.solve.2", "r1.e2.train.2", "r1.e2.collect.2", "r1.e2.review.2", "r1.e2.submit.2"]);
		assert.match(h.task("r1.e1.review"), /fixable: false\*\* when there is nothing to fix/);
		assert.deepEqual(h.experiments(1), ["e1:closed", "e2:scored"]);
	} finally {
		h.cleanup();
	}
});

test("review with the standard: collect must report the CV from the standard command; a valid weak result is submitted", async () => {
	const h = harness({
		config: { proposalsPerRound: 1 },
		answers: {
			"e1.collect": ({ n }) => ({ summary: "downloaded", status: "ok", localPath: ".pi/competition/runs/r1/e1", ...(n === 0 ? {} : { cvUnavailableReason: "the run wrote no out-of-fold predictions" }), cleanup: { done: true, remaining: [] } }),
			"e1.review": { summary: "valid; no CV to compare", verdict: "pass", cvReliability: "unknown", recommendation: "hold" },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.collect")?.status === "sleeping");
		assert.match(h.step("r1.e1.collect")!.error!, /the evaluation standard is ready: cv \(from the standard scoring command\) or cvUnavailableReason is required/);
		assert.match(h.task("r1.e1.collect"), /Run that command on the downloaded out-of-fold\/validation predictions and report its mean as cv/);
		h.advance(61_000);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.match(h.task("r1.e1.review"), /No CV was reported: the run wrote no out-of-fold predictions\./);
		assert.match(h.task("r1.e1.review"), /\*\*pass\*\* = the result is VALID\. It is submitted, even when its CV is weak/);
		assert.match(h.task("r1.e1.review"), /No scored submission yet\./);
		assert.match(h.task("r1.e1.review"), /Best CV so far \(before this experiment\): 0\.7 — the evaluation baseline\./);
		assert.equal(h.step("r1.e1.submit")!.status, "done", "hold is advice: a pass is submitted");
		assert.deepEqual(h.experiments(1), ["e1:scored"]);
	} finally {
		h.cleanup();
	}
});

test("/run validation rebuild: built and verified again at the start of the next round; experiments in flight keep their mode", async () => {
	const h = harness({ config: { proposalsPerRound: 1 }, answers: { validation: ({ step }) => (step.round === 0 ? { summary: "no labels yet", status: "unavailable", reason: "labels not released" } : READY) } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.solve")?.status === "done");
		assert.match(h.engine.rebuildValidation(), /built and verified at the start of the next round \(now: unavailable\)/);
		assert.match(h.engine.status(), /Evaluation: unavailable \(labels not released\).*rebuild requested/);
		await h.run(() => h.step("r2.research.t1") !== undefined);
		assert.equal(h.step("r1.e1.review")!.input.evalMode, "unavailable", "the round in flight keeps the mode it was planned with");
		assert.deepEqual(h.keys(ofRound(2)), ["r2.discussions:done", "r2.validation:done", "r2.validation-review:done", "r2.research.t1:pending"]);
		assert.equal(h.engine.state!.evaluation!.mode, "ready");
		assert.equal(h.engine.state!.evaluation!.rebuild, undefined);
		await h.run(() => h.step("r2.e1.review")?.status === "done");
		assert.equal(h.step("r2.e1.review")!.input.evalMode, "ready");
		assert.ok(h.journal().some((e) => e.event === "validation-rebuild-requested"));
	} finally {
		h.cleanup();
	}
});

// ---- no pointless steps ---------------------------------------------------------------------------------

test("needsTraining false: CPU-only work goes from the solver straight to the reviewer (no trainer, no download)", async () => {
	const h = harness({
		config: { proposalsPerRound: 2 },
		answers: {
			"e1.solve": { summary: "blended the last three submissions", commit: "blend1", needsTraining: false, cv: 0.84, localPath: ".pi/competition/runs/r1/e1" },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.keys((s) => s.round === 1 && s.input.exp === 1), ["r1.e1.solve:done", "r1.e1.review:done", "r1.e1.submit:done"]);
		assert.ok(!h.calls.some((c) => c.startsWith("trainer:r1.e1")), "no trainer run for it");
		assert.match(h.task("r1.e1.review"), /handoff\/r1\.e1\.solve\.md \(the solver ran this experiment itself: no training step\)/);
		assert.match(h.task("r1.e1.review"), /Reported CV of this experiment: 0\.84\./);
		assert.match(h.task("r1.e1.solve"), /\*\*No GPU training needed\?\*\*.*report needsTraining false/);
		assert.equal(h.round(1).experiments[0]!.cv, 0.8, "the reviewer's CV is the recorded one");
		assert.deepEqual(h.keys((s) => s.round === 1 && s.input.exp === 2).length, 5, "the next experiment trains as usual");
	} finally {
		h.cleanup();
	}
});

// ---- busy resources -------------------------------------------------------------------------------------

test("training blocked by busy GPUs: nothing launched, a timed wait, not a failure, no fix attempt, no quota gate; the user is asked after maxResourceWaitHours", async () => {
	let busy = true;
	const h = harness({
		config: { proposalsPerRound: 1, maxResourceWaitHours: 2 },
		answers: { "e1.train": () => (busy ? { summary: "all 4 GPUs run another user's job", status: "blocked", location: "ssh", message: "GPU 0-3 at 100% (user alice)", retryAfterSec: 1800 } : { summary: "trained", status: "completed", location: "ssh" }) },
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		let train = h.step("r1.e1.train")!;
		assert.equal(train.wait!.check.kind, "time");
		assert.equal(Date.parse(train.wait!.nextCheckAt) - h.now(), 1800_000);
		assert.match(train.wait!.reason, /^resources busy: GPU 0-3 at 100% \(user alice\)/);
		assert.deepEqual([train.retries, train.error, train.quotaRecovery], [0, undefined, undefined]);
		assert.match(h.task("r1.e1.train"), /Resources busy\? Report blocked, launch nothing\..*after 2 hours of waiting in total it asks the user/);
		assert.equal(await h.engine.runOne(), undefined, "nothing runs before the wait is over");
		// 30, 60, 90 minutes: still busy; the trainer just looks again.
		for (let n = 0; n < 3; n++) {
			h.advance(1800_000);
			await h.engine.runOne();
			assert.equal(h.step("r1.e1.train")!.status, "sleeping");
		}
		assert.equal(h.calls.filter((c) => c === "trainer:r1.e1.train").length, 4);
		assert.deepEqual(h.keys((s) => s.kind === "solve"), ["r1.e1.solve:done"], "busy resources are nobody's bug: no fix attempt");
		assert.equal(h.step("r1.e1.collect"), undefined, "nothing was launched: nothing to collect");
		assert.equal(h.journal().filter((e) => e.event === "resources-busy").length, 4);
		assert.ok(!h.journal().some((e) => e.event === "attempt-failed" || e.event === "quota-recovery-required"));
		// 2 hours in total: the user is asked.
		h.advance(1800_000);
		await h.engine.runOne();
		train = h.step("r1.e1.train")!;
		assert.equal(train.status, "waiting_user");
		assert.match(train.userAction!, /the training resources have been busy for 2h00m \(maxResourceWaitHours 2\): GPU 0-3 at 100% \(user alice\)\. Nothing was launched\. When they are free: \/run retry r1\.e1\.train/);
		// "/run done" cannot mean "training finished" here: it only tries again.
		h.engine.userDone("r1.e1.train");
		assert.equal(h.step("r1.e1.train")!.status, "pending");
		assert.equal(h.step("r1.e1.collect"), undefined);
		await h.engine.runOne();
		assert.equal(h.step("r1.e1.train")!.status, "sleeping", "still busy: a fresh wait");
		assert.deepEqual([Date.parse(h.step("r1.e1.train")!.rewait!.since), h.step("r1.e1.train")!.rewait!.count], [h.now(), 1], "a fresh count");
		// The GPUs are free.
		busy = false;
		h.advance(1800_000);
		await h.run(() => h.step("r1.e1.collect")?.status === "done");
		assert.equal(h.step("r1.e1.train")!.rewait, undefined);
		assert.equal(h.step("r1.e1.train")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("a failed training is fixed (bounded), then the experiment is closed and the next one starts", async () => {
	const h = harness({
		config: { proposalsPerRound: 2, maxFixAttempts: 1 },
		answers: { "e1.train": { summary: "OOM in fold 2", status: "failed", location: "ssh" } },
	});
	try {
		await start(h);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.keys((s) => s.round === 1 && s.input.exp === 1), ["r1.e1.solve:done", "r1.e1.train:done", "r1.e1.collect:done", "r1.e1.solve.2:done", "r1.e1.train.2:done", "r1.e1.collect.2:done"]);
		assert.match(h.round(1).experiments[0]!.reason!, /^closed after 2 attempt\(s\): training failed: downloaded/);
		assert.deepEqual(h.experiments(1), ["e1:closed", "e2:scored"]);
		assert.equal(h.calls.filter((c) => c.startsWith("planner:")).length, 1);
	} finally {
		h.cleanup();
	}
});

// ---- improvement accounting and stops ---------------------------------------------------------------------

test("improvement is counted per round, by the round's best score; rank 1 stops once the experiments in progress have ended", async () => {
	const lbs: Record<string, number> = { "r1.e1": 0.6, "r1.e2": 0.7, "r2.e1": 0.65, "r2.e2": 0.69, "r3.e1": 0.5, "r3.e2": 0.71 };
	const h = harness({
		config: { proposalsPerRound: 2, noImprovementRounds: 5 },
		answers: { submit: ({ step }) => ({ summary: "scored", status: "scored", lb: lbs[`r${step.round}.e${String(step.input.exp)}`] ?? 0.1, rank: 5 }) },
	});
	try {
		await start(h);
		await h.run(() => h.engine.state!.round === 2);
		assert.deepEqual([h.engine.state!.best, h.engine.state!.noImprovement], [{ lb: 0.7, round: 1 }, 0]);
		await h.run(() => h.engine.state!.round === 3);
		assert.deepEqual([h.engine.state!.best, h.engine.state!.noImprovement], [{ lb: 0.7, round: 1 }, 1], "two scores, none better: the round counts once");
		await h.run(() => h.engine.state!.round === 4);
		assert.deepEqual([h.engine.state!.best, h.engine.state!.noImprovement], [{ lb: 0.71, round: 3 }, 0], "one of the two is better: the round improved");
		assert.equal(h.round(3).improved, true);
		assert.equal(h.round(2).improved, undefined);
	} finally {
		h.cleanup();
	}

	const top = harness({
		config: { proposalsPerRound: 3 },
		answers: {
			"e1.submit": { summary: "submitted", status: "submitted", check: { kind: "agent" } },
			"e1.report": { summary: "scored", status: "scored", lb: 0.95, rank: 1, top1: 0.95 },
			"e2.train": { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600 },
			"e2.submit": { summary: "scored", status: "scored", lb: 0.9, rank: 2 },
		},
	});
	try {
		await start(top);
		await top.run(() => top.step("r1.e2.train")?.status === "sleeping");
		top.advance(1_801_000); // e1's score arrives (rank 1) while e2 trains
		await top.run();
		assert.deepEqual(top.experiments(1), ["e1:scored", "e2:running", "e3:skipped"], "nothing new is started; e2, already training, is not abandoned");
		assert.equal(top.engine.state!.status, "active");
		assert.equal(top.round(1).experiments[2]!.reason, "rank 1 reached");
		top.engine.recheck("r1.e2.train", { kind: "command", command: "echo complete" });
		await top.run();
		assert.equal(top.step("r1.e2.collect")!.status, "done", "its results were collected and cleaned up");
		assert.deepEqual([top.engine.state!.status, top.engine.state!.stopReason], ["done", "rank 1 reached"]);
		assert.equal(top.step("r1.e3.solve"), undefined);
	} finally {
		top.cleanup();
	}
});

// ---- state hygiene --------------------------------------------------------------------------------------

test("compaction: finished discussion steps beyond the most recent 20 move to archive/discussions.jsonl; their keys are never reused", async () => {
	const h = harness({ config: { proposalsPerRound: 1 } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.solve") !== undefined);
		const s = h.engine.state!;
		const old = (n: number, status: Step["status"]): Step => ({ key: n === 1 ? "r1.discussions" : `r1.discussions.${n}`, kind: "discussions", agent: "scout", round: 1, input: {}, status, createdAt: "2026-11-01T00:00:00Z", retries: 0, ...(status === "done" ? { result: { summary: `check ${n}`, important: false }, endedAt: "2026-11-01T00:10:00Z" } : {}) });
		s.steps.splice(3, 0, ...Array.from({ length: 300 }, (_, k) => old(k + 1, k === 150 ? "skipped" : "done")));
		h.engine.store.save(s, "bloat");
		const before = readFileSync(h.w("state.json"), "utf8").length;
		const e = h.reopen();
		await e.tick();
		const kept = e.state!.steps.filter((x) => x.kind === "discussions");
		assert.equal(kept.length, DISCUSSIONS_KEPT);
		assert.deepEqual([kept[0]!.key, kept.at(-1)!.key], ["r1.discussions.281", "r1.discussions.300"], "the most recent stay");
		const archived = readFileSync(h.w("archive", "discussions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(archived.length, 280);
		assert.deepEqual([archived[0].key, archived[0].result.summary, archived[150].status], ["r1.discussions", "check 1", "skipped"]);
		assert.ok(readFileSync(h.w("state.json"), "utf8").length < before / 3, "state.json is much smaller");
		assert.deepEqual(e.state!.archivedKeys, { "r1.discussions": 280 });
		const compaction = h.journal().find((j) => j.event === "compact-discussions");
		assert.deepEqual([compaction.moved, compaction.kept, compaction.file], [280, 20, "archive/discussions.jsonl"]);
		// Idempotent: nothing more to move, nothing appended twice.
		await e.tick();
		assert.equal(readFileSync(h.w("archive", "discussions.jsonl"), "utf8").trim().split("\n").length, 280);
		// Status and the run still work; a later discussions step never reuses an archived key.
		assert.match(e.status(), /Competition: Comp/);
		e.state!.steps = e.state!.steps.filter((x) => x.kind !== "discussions");
		e.state!.rounds = e.state!.rounds!.filter((r) => r.round !== 1);
		e.state!.steps.filter((x) => x.round === 1).forEach((x) => (x.status = "done"));
		e.store.save(e.state!, "test: round 1 as if never started");
		e.stop();
		e.setAutoloop(true); // nothing is open: round 1 starts again with its discussions check
		assert.equal(e.state!.steps.at(-1)!.key, "r1.discussions.281");
	} finally {
		h.cleanup();
	}
});

// ---- migration ------------------------------------------------------------------------------------------

/** A state written by 0.3.x, modelled on a real project: round 6 in flight, thousands of discussion checks. */
function legacyState(dir: string, extra: (steps: Step[]) => void = () => {}): RunState {
	const at = "2026-11-28T00:00:00.000Z";
	const done = (key: string, kind: Step["kind"], agent: string, round: number, input: Record<string, unknown>, result: Record<string, unknown>): Step => ({ key, kind, agent, round, input, status: "done", createdAt: at, endedAt: at, retries: 0, result });
	const carry = { proposal: "proposal21", location: "ssh", planKey: "r6.plan", attempt: 2 };
	const steps: Step[] = [
		done("r0.adopt-scout", "adopt-scout", "scout", 0, {}, SCOUT),
		done("r6.plan", "plan", "planner", 6, {}, { summary: "run p21", action: "run", proposal: "proposal21", location: "ssh", reason: "best" }),
		done("r6.solve", "solve", "solver", 6, { ...carry, attempt: 1 }, { summary: "implemented", commit: "a1" }),
		done("r6.train", "train", "trainer", 6, { ...carry, attempt: 1, solveKey: "r6.solve" }, { summary: "GPUs busy", status: "failed", location: "ssh" }),
		done("r6.collect", "collect", "trainer", 6, { ...carry, attempt: 1, trainKey: "r6.train", trainingFailed: true }, { summary: "nothing to download", status: "ok", localPath: "x", cleanup: { done: true, remaining: [] } }),
		done("r6.solve.2", "solve", "solver", 6, { ...carry, fix: "training failed: nothing to download" }, { summary: "nothing to fix", commit: "a1" }),
		{ key: "r6.train.2", kind: "train", agent: "trainer", round: 6, input: { ...carry, solveKey: "r6.solve.2", commit: "a1" }, status: "waiting_user", createdAt: at, startedAt: at, retries: 0, result: { summary: "GPUs still busy", status: "needs_user", location: "ssh", message: "free a GPU on gpu-1" }, userAction: "free a GPU on gpu-1 — then /run done r6.train.2" },
	];
	// 9,000 finished discussion checks (the old loop), spread over the rounds, and one that was pending.
	for (let n = 1; n <= 9000; n++) {
		const round = 1 + (n % 6);
		steps.push(done(`r${round}.discussions${n > 6 ? `.${Math.ceil(n / 6)}` : ""}`, "discussions", "scout", round, {}, { summary: `check ${n}: ${"nothing new in the forum; ".repeat(8)}`, important: false, handledRequests: [] }));
	}
	steps.push({ key: "r6.discussions.1501", kind: "discussions", agent: "scout", round: 6, input: {}, status: "pending", createdAt: at, retries: 0 });
	extra(steps);
	const state = {
		version: 1, workflowVersion: 1, createdAt: at, updatedAt: at,
		competition: { name: "VESSELS", platform: "other", slug: "vessels", metricName: "F1", metricDirection: "max", codeCompetition: false, deadline: "2027-06-01T00:00:00Z" },
		status: "active", autoloop: true, adopt: true, round: 6, steps,
		best: { lb: 0.61, round: 3 }, noImprovement: 2, researchedInStreak: false, discussionsNextAt: "2026-11-30T20:00:00.000Z", protected: [],
	} as unknown as RunState;
	const w = (...p: string[]) => join(dir, ".pi", "competition", ...p);
	mkdirSync(w("requests"), { recursive: true });
	writeFileSync(w("state.json"), JSON.stringify(state));
	writeFileSync(w("workflow.json"), JSON.stringify({ debateTurns: 1, discussionCheckHours: 6, noImprovementRounds: 3, maxStepRetries: 2, maxFixAttempts: 2, stopAtRank1: true, finalPhaseHours: 48, defaultCheckEverySec: 900, maxCheckErrors: 6 }));
	writeFileSync(w("requests", "q-007.md"), "# Is the hidden test from the same ports?\n");
	writeFileSync(w("progress.json"), JSON.stringify([{ at, round: 3, lb: 0.61, cv: 0.72, proposal: "proposal09", key: "vessels-r3-a1" }]));
	return state;
}

test("migration of a legacy state in the middle of round 6: discussions retired and compacted, the waiting training untouched, its chain finishes as before, round 7 uses the new loop", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-legacy-"));
	const before = legacyState(dir);
	const train = structuredClone(before.steps.find((s) => s.key === "r6.train.2")!);
	const h = harness({
		dir,
		answers: {
			"r6.collect.2": { summary: "outputs verified", status: "ok", localPath: ".pi/competition/runs/r6", cv: 0.75, cleanup: { done: true, remaining: [] } },
			"r6.review": { summary: "sound", verdict: "pass" },
			"r6.submit": { summary: "scored", status: "scored", lb: 0.66, rank: 12, top1: 0.8 },
		},
	});
	try {
		assert.ok(readFileSync(h.w("state.json"), "utf8").length > 3_000_000, "a bloated state, like the real one");
		// Another window cannot migrate: the lock is required.
		h.engine.lock();
		await assert.rejects(new Engine({ projectDir: dir, runAgent: async () => ({ status: "done", output: "" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => new Date(h.now()), pid: 999, isAlive: () => true }).tick(), /another Pi window/);
		assert.equal(JSON.parse(readFileSync(h.w("state.json"), "utf8")).loop, undefined);

		await h.engine.tick();
		const s = h.engine.state!;
		assert.equal(s.loop, 2);
		assert.equal(s.discussionsNextAt, undefined);
		assert.deepEqual(h.calls, [], "the migration runs no agent");
		assert.deepEqual(h.step("r6.train.2"), train, "the waiting training step is exactly as it was");
		const discussions = s.steps.filter((x) => x.kind === "discussions");
		assert.equal(discussions.length, DISCUSSIONS_KEPT, "20 of 9,001 stay in state.json");
		assert.deepEqual(discussions.at(-1)!.status, "skipped", "the pending timed check is retired, not counted as done");
		assert.equal(discussions.at(-1)!.result, undefined);
		assert.ok(readFileSync(h.w("state.json"), "utf8").length < 60_000, "state.json is small again");
		assert.equal(readFileSync(h.w("archive", "discussions.jsonl"), "utf8").trim().split("\n").length, 8981);
		const migration = h.journal().find((e) => e.event === "loop-migration");
		assert.deepEqual([migration.retired, migration.discussionsNextAt, migration.inFlight, migration.evaluation], [["r6.discussions.1501:pending"], "2026-11-30T20:00:00.000Z", ["r6.train.2:waiting_user"], "unknown"]);
		assert.ok(h.logs.some((l) => /started before the round loop; migrated \(retired 1 scheduled discussion check\(s\)\)\. The steps in progress \(r6\.train\.2:waiting_user\) finish round 6 as before/.test(l)));
		assert.ok(h.logs.some((l) => /discussionCheckHours is ignored \(deprecated\)/.test(l)), "the old config key keeps working: ignored with a warning");
		assert.match(h.engine.status(), /Evaluation: unknown \(no shared validation yet: it is built at the start of the next round\)/);
		assert.match(h.engine.status(), /⏸ r6\.train\.2 \(trainer\) needs you: free a GPU on gpu-1/);

		// Days pass with a pending request: no discussions step, no agent, nothing replayed.
		for (let n = 0; n < 50; n++) {
			h.advance(6 * 3_600_000);
			assert.equal(await h.engine.runOne(), undefined);
		}
		assert.deepEqual(h.calls, []);
		assert.equal(h.engine.state!.steps.filter((x) => x.kind === "discussions").length, DISCUSSIONS_KEPT);
		assert.equal(h.engine.nextWakeAt(), Date.parse("2027-06-01T00:00:00Z") - 5 * 86_400_000, "nothing but the deadline notice (5 days before the deadline) is scheduled");
		// Idempotent across restarts.
		h.reopen();
		await h.engine.tick();
		assert.equal(h.journal().filter((e) => e.event === "loop-migration").length, 1);

		// /run done on the legacy training step: its legacy chain goes on to the end of round 6.
		assert.match(h.engine.userDone("r6.train.2"), /continuing/);
		await h.run(() => h.step("r7.discussions") !== undefined);
		assert.deepEqual(h.calls, ["trainer:r6.collect.2", "reviewer:r6.review", "submitter:r6.submit"]);
		assert.deepEqual(h.keys((x) => ["r6.collect.2", "r6.review", "r6.submit"].includes(x.key)), ["r6.collect.2:done", "r6.review:done", "r6.submit:done"]);
		assert.equal(h.step("r6.review")!.input.exp, undefined, "legacy steps stay legacy");
		assert.equal(h.step("r6.submit")!.input.key, "vessels-r6-a2");
		assert.match(h.task("r6.review"), /"verdict": "pass" \| "fail", "fixable"\?: boolean/);
		assert.deepEqual(h.engine.state!.best, { lb: 0.66, round: 6 });
		assert.equal(h.engine.state!.noImprovement, 0);
		assert.equal(h.engine.state!.round, 7);

		// Round 7 uses the new loop: discussions once (with the waiting request), the evaluation standard, the debate, experiments.
		await h.run(() => h.step("r7.e1.solve") !== undefined);
		assert.deepEqual(h.keys(ofRound(7)), ["r7.discussions:done", "r7.validation:done", "r7.validation-review:done", "r7.research.t1:done", "r7.critic.t1:done", "r7.plan:done", "r7.e1.solve:pending"]);
		assert.match(h.task("r7.discussions"), /q-007: Is the hidden test from the same ports\?/);
		assert.match(h.task("r7.validation"), /ADOPT it \(fix it if needed\) instead of writing a second one/);
		assert.equal(h.engine.state!.evaluation!.mode, "ready");
		assert.equal(h.step("r7.e1.solve")!.input.evalMode, "ready");
		assert.equal(h.round(7).experiments.length, 3);
		assert.equal(h.engine.state!.steps.filter((x) => x.kind === "train" && x.round === 6).length, 2, "no training was replayed");
	} finally {
		h.cleanup();
	}
});

test("migration: /run retry on the legacy training runs the trainer, which may report blocked; a legacy review can close the round without fix cycles", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-legacy-"));
	legacyState(dir);
	let free = false;
	const h = harness({
		dir,
		answers: {
			"r6.train.2": () => (free ? { summary: "trained", status: "completed", location: "ssh" } : { summary: "GPUs busy", status: "blocked", location: "ssh", message: "gpu-1: 4/4 GPUs in use", retryAt: new Date(Date.parse("2026-12-01T00:00:00Z") + 3_600_000).toISOString() }),
			"r6.review": { summary: "ran correctly; the idea did not help", verdict: "fail", fixable: false },
		},
	});
	try {
		assert.match(h.engine.retry("r6.train.2"), /will run again/);
		await h.engine.runOne();
		const train = h.step("r6.train.2")!;
		assert.deepEqual([train.status, train.wait!.check.kind, train.retries, Date.parse(train.wait!.nextCheckAt) - h.now()], ["sleeping", "time", 0, 3_600_000]);
		assert.equal(h.engine.state!.loop, 2);
		assert.equal(h.step("r6.solve.3"), undefined, "busy GPUs are not a failed training: no fix attempt");
		free = true;
		h.advance(3_600_000);
		await h.run(() => h.step("r7.discussions") !== undefined);
		assert.deepEqual(h.calls, ["trainer:r6.train.2", "trainer:r6.train.2", "trainer:r6.collect.2", "reviewer:r6.review"]);
		assert.equal(h.step("r6.solve.3"), undefined, "nothing to fix: no third solve");
		assert.ok(h.logs.some((l) => /round 6 closed, nothing to fix: ran correctly; the idea did not help/.test(l)));
		assert.equal(h.engine.state!.noImprovement, 3);
		assert.equal(h.round(7).forced, true, "three rounds without improvement: round 7 asks for clearly new research");
	} finally {
		h.cleanup();
	}
});

test("migration of a stopped legacy state: /run resume retires the old timed check and starts the round with the new loop", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-legacy-"));
	const state = legacyState(dir, (steps) => {
		const train = steps.find((s) => s.key === "r6.train.2")!;
		Object.assign(train, { status: "done", result: { summary: "trained", status: "completed", location: "ssh" } });
		delete train.userAction;
	});
	Object.assign(state, { status: "stopped", stopReason: "stopped by the user", autoloop: false });
	writeFileSync(join(dir, ".pi", "competition", "state.json"), JSON.stringify(state));
	const h = harness({ dir });
	try {
		h.engine.setAutoloop(true);
		const s = h.engine.state!;
		assert.equal(s.loop, 2);
		assert.equal(s.steps.find((x) => x.key === "r6.discussions.1501")!.status, "skipped");
		assert.equal(s.steps.at(-1)!.key, "r6.discussions.1502", "nothing was open: round 6 starts with the loop, and no archived or existing key is reused");
		assert.deepEqual(s.steps.at(-1)!.input, { roundStart: true });
		await h.run(() => h.step("r6.research.t1") !== undefined);
		assert.deepEqual(h.calls, ["scout:r6.discussions.1502", "solver:r6.validation", "reviewer:r6.validation-review"]);
	} finally {
		h.cleanup();
	}
});

test("migration: a legacy plan that had not run yet orders the round's experiments (the loop from the plan on); the evaluation standard is built at the start of the next round", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-legacy-"));
	const state = legacyState(dir, (steps) => {
		const plan = steps.find((s) => s.key === "r6.plan")!;
		Object.assign(plan, { status: "pending" });
		delete plan.result;
		delete plan.endedAt;
		for (const key of ["r6.solve", "r6.train", "r6.collect", "r6.solve.2", "r6.train.2"]) steps.splice(steps.findIndex((s) => s.key === key), 1);
	});
	assert.equal(state.steps.filter((s) => s.round === 6 && s.kind !== "discussions").length, 1);
	const h = harness({ dir, answers: { "r6.plan": { summary: "two are runnable", action: "run", experiments: [{ proposal: "proposal21", location: "ssh" }, { proposal: "proposal22", location: "kaggle" }], reason: "only two proposals are left" } } });
	try {
		await h.run(() => h.step("r6.e1.review")?.status === "done");
		assert.match(h.task("r6.plan"), /List \*\*exactly 3 experiments\*\* in `experiments`/);
		assert.deepEqual(h.round(6).experiments.map((e) => e.proposal), ["proposal21", "proposal22"]);
		assert.equal(h.round(6).evalMode, "unknown");
		assert.match(h.task("r6.e1.review"), /"verdict": "pass" \| "fail", "fixable"\?: boolean/, "no shared standard yet: pass/fail reviews");
		assert.ok(!h.calls.some((c) => c.startsWith("scout:")), "no discussions check in the middle of the round");
		await h.run(() => h.step("r7.validation") !== undefined);
		assert.deepEqual(h.keys(ofRound(7)), ["r7.discussions:done", "r7.validation:pending"]);
	} finally {
		h.cleanup();
	}
});

test("account waits and quota recovery work unchanged on experiment steps: the next experiment does not start, nothing is replayed", async () => {
	const QUOTA = 'the agent failed: quota exceeded or unavailable on every account of pool "anthropic" (a: rate_limit (429), usable again in 5m)';
	const REFUSED = 'the agent failed: no account available yet in pool "anthropic" (project limit reached; queue position 2); not started, retry in 30s';
	const launched = { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600 };
	const h = harness({
		config: { proposalsPerRound: 2 },
		answers: { "e1.solve": ({ n }) => (n === 0 ? { error: REFUSED } : { summary: "implemented", commit: "c1" }), "e1.train": ({ n }) => (n === 0 ? { error: QUOTA } : launched) },
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.solve")?.status === "sleeping");
		assert.deepEqual([h.step("r1.e1.solve")!.wait!.check.kind, h.step("r1.e1.solve")!.retries, h.step("r1.e1.solve")!.quotaRecovery], ["time", 0, undefined]);
		h.advance(31_000);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		const train = h.step("r1.e1.train")!;
		assert.ok(train.quotaRecovery, "a quota-interrupted training keeps its confirmation gate");
		assert.equal(train.wait!.check.kind, "time");
		assert.deepEqual(h.experiments(1), ["e1:running", "e2:queued"]);
		h.advance(6 * 60_000);
		await h.run(() => h.step("r1.e1.train")!.wait?.check.kind === "command");
		assert.match(h.task("r1.e1.train", 1), /QUOTA RECOVERY/);
		assert.equal(h.step("r1.e1.train")!.quotaRecovery, undefined, "confirmed with a fresh token and evidence");
		assert.equal(h.step("r1.e2.solve"), undefined);
		assert.ok(h.journal().some((e) => e.event === "account-wait" && e.step === "r1.e1.solve"));
	} finally {
		h.cleanup();
	}
});

// ---- an agent that keeps answering "later" can never spin (review findings) -----------------------------

test("limit reached with a reset time in the past or a bare date: at least 30 minutes between tries, the next experiment is not starved, the third in a row asks the user", async () => {
	const resets = ["2026-11-30T00:00:00Z", "2026-12-01", "2026-11-01T00:00:00Z"]; // past; a date without a time (= now); past
	let limited = true;
	const h = harness({
		config: { proposalsPerRound: 2 },
		answers: {
			"e1.submit": ({ n }) => (limited ? { summary: "0 submissions left today", status: "limit_reached", resetAt: resets[n] ?? "2026-11-30T00:00:00Z" } : { summary: "scored", status: "scored", lb: 0.6, rank: 7 }),
			"e2.submit": { summary: "scored", status: "scored", lb: 0.55, rank: 9 },
		},
	});
	try {
		await start(h);
		await h.run();
		// Before: the wake time was the past reset, so the submitter ran again at once, before every step of e2.
		const submit = h.step("r1.e1.submit")!;
		assert.equal(submit.status, "sleeping");
		assert.equal(Date.parse(submit.wait!.nextCheckAt) - h.now(), LIMIT_MIN_SEC * 1000, "a reset time in the past still waits 30 minutes");
		assert.deepEqual(submit.rewait, { kind: "limit", since: new Date(h.now()).toISOString(), count: 1 });
		assert.equal(h.calls.filter((c) => c === "submitter:r1.e1.submit").length, 1);
		assert.deepEqual(h.experiments(1), ["e1:deferred", "e2:scored"], "the next experiment ran to its end meanwhile");
		for (let n = 0; n < 20; n++) assert.equal(await h.engine.runOne(), undefined, "nothing runs before the wait is over");
		// Second answer: a bare date (midnight today, not in the future) → 30 minutes again.
		h.advance(LIMIT_MIN_SEC * 1000);
		await h.run();
		assert.equal(Date.parse(h.step("r1.e1.submit")!.wait!.nextCheckAt) - h.now(), LIMIT_MIN_SEC * 1000);
		assert.equal(h.step("r1.e1.submit")!.rewait!.count, 2);
		// Third in a row: the user is asked; nothing loops.
		h.advance(LIMIT_MIN_SEC * 1000);
		await h.run();
		const asked = h.step("r1.e1.submit")!;
		assert.equal(asked.status, "waiting_user");
		assert.equal(LIMIT_MAX_COUNT, 3);
		assert.match(asked.userAction!, /reported "daily submission limit reached" 3 times in a row \(1h00m\): 0 submissions left today\. Nothing was uploaded\..*\/run retry r1\.e1\.submit \(same idempotency key\), or decline the upload with \/run skip r1\.e1\.submit <reason>/);
		assert.equal(h.calls.filter((c) => c === "submitter:r1.e1.submit").length, 3);
		assert.equal(h.engine.state!.round, 1, "the round stays open for it");
		assert.ok(h.journal().some((e) => e.event === "rerun-limit" && e.step === "r1.e1.submit" && e.kind === "limit" && e.count === 3));
		for (let n = 0; n < 10; n++) {
			h.advance(3_600_000);
			assert.equal(await h.engine.runOne(), undefined);
		}
		// The user checked the platform: retry starts a fresh count, with the same key.
		const key = asked.input.key;
		limited = false;
		h.engine.retry("r1.e1.submit");
		assert.equal(h.step("r1.e1.submit")!.rewait, undefined);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.equal(h.step("r1.e1.submit")!.input.key, key);
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scored"]);
	} finally {
		h.cleanup();
	}
});

test("limit reached on a submission of the old loop (a new step each time): the same minimum wait and limit", async () => {
	const h = harness({ answers: { submit: { summary: "limit", status: "limit_reached", resetAt: "2020-01-01" } } });
	try {
		await start(h);
		const s = h.engine.state!;
		s.round = 4;
		s.steps = [
			{ key: "r4.review", kind: "review", agent: "reviewer", round: 4, input: {}, status: "done", createdAt: "2026-12-01T00:00:00Z", retries: 0, result: { summary: "ok", verdict: "pass" } },
			{ key: "r4.submit", kind: "submit", agent: "submitter", round: 4, input: { proposal: "p1", location: "ssh", attempt: 1, reviewKey: "r4.review", key: "comp-r4-a1" }, status: "pending", createdAt: "2026-12-01T00:00:00Z", retries: 0 },
		];
		h.engine.store.save(s, "legacy submit");
		for (let n = 0; n < 6; n++) {
			await h.run();
			h.advance(LIMIT_MIN_SEC * 1000);
		}
		assert.deepEqual(h.keys((x) => x.kind === "submit"), ["r4.submit:done", "r4.submit.2:done", "r4.submit.3:done", "r4.submit.4:waiting_user"]);
		assert.equal(h.calls.filter((c) => c.startsWith("submitter:")).length, 3, "three answers, then the user");
		assert.equal(h.step("r4.submit.4")!.input.key, "comp-r4-a1");
		assert.match(h.step("r4.submit.4")!.userAction!, /3 times in a row .*\/run retry r4\.submit\.4/);
		assert.deepEqual(h.journal().filter((e) => e.event === "running" && e.agent === "submitter").map((e) => e.step), ["r4.submit", "r4.submit.2", "r4.submit.3"]);
	} finally {
		h.cleanup();
	}
});

test("planner wait: `until` in the past waits at least 15 minutes; the fifth wait in a row asks the user; a future time is honoured", async () => {
	let until = "2026-11-01T00:00:00Z";
	let wait = true;
	const h = harness({ config: { proposalsPerRound: 1 }, answers: { plan: () => (wait ? { summary: "wait", action: "wait", until, reason: "the SSH server may only be used at night" } : { summary: "run", action: "run", experiments: [{ proposal: "proposal11", location: "ssh" }], reason: "now" }) } });
	try {
		await start(h);
		await h.run();
		const second = h.step("r1.plan.2")!;
		assert.equal(second.status, "sleeping");
		assert.equal(Date.parse(second.wait!.nextCheckAt) - h.now(), PLAN_WAIT_MIN_SEC * 1000, "not woken at once (before: the past time made the planner run in a loop)");
		for (let n = 0; n < 10; n++) assert.equal(await h.engine.runOne(), undefined);
		assert.equal(h.calls.filter((c) => c.startsWith("planner:")).length, 1);
		// A time in the future is kept as it is.
		until = new Date(h.now() + PLAN_WAIT_MIN_SEC * 1000 + 2 * 3_600_000).toISOString();
		h.advance(PLAN_WAIT_MIN_SEC * 1000);
		await h.run();
		assert.equal(h.step("r1.plan.3")!.wait!.nextCheckAt, until);
		assert.equal(h.step("r1.plan.3")!.rewait!.count, 2);
		until = "2026-11-01T00:00:00Z";
		for (let n = 0; n < 10 && !h.engine.state!.steps.some((x) => x.status === "waiting_user"); n++) {
			h.advance(3 * 3_600_000);
			await h.run();
		}
		assert.equal(PLAN_WAIT_MAX_COUNT, 5);
		assert.deepEqual(h.keys((x) => x.kind === "plan"), ["r1.plan:done", "r1.plan.2:done", "r1.plan.3:done", "r1.plan.4:done", "r1.plan.5:done", "r1.plan.6:waiting_user"]);
		assert.equal(h.calls.filter((c) => c.startsWith("planner:")).length, 5);
		assert.match(h.step("r1.plan.6")!.userAction!, /the planner has asked to wait 5 times in a row \(\d+h\d\dm\) without running anything: the SSH server may only be used at night\. When something can run: \/run retry r1\.plan\.6/);
		// The user says go: a fresh count.
		wait = false;
		h.engine.retry("r1.plan.6");
		await h.run(() => h.step("r1.e1.solve") !== undefined);
		assert.equal(h.step("r1.plan.6")!.rewait, undefined);
	} finally {
		h.cleanup();
	}
});

// ---- waiting for a score: checked every scoreCheckMinutes, for scoreCheckMaxHours ------------------------

test("score check with a code check: looked for every scoreCheckMinutes without a model; reports in the chat when submitted and when scored; shown in /run status", async () => {
	let score = "running";
	const h = harness({
		config: { proposalsPerRound: 2 },
		exec: async (command, args = []) => ({ code: 0, stdout: [command, ...args].join(" ").includes("score.sh") ? score : "running", stderr: "" }),
		answers: {
			"e1.submit": { summary: "scored at once", status: "scored", lb: 0.8, rank: 9, top1: 0.91 },
			"e2.submit": { summary: "uploaded, the platform is scoring it", status: "submitted", file: "sub_r1_e2.csv", check: { kind: "command", command: "./score.sh" }, checkEverySec: 60 },
			"e2.report": ({ n }) => (n === 0 ? { summary: "the leaderboard does not show it yet", status: "pending" } : { summary: "scored", status: "scored", lb: 0.83, rank: 7, top1: 0.91 }),
		},
	});
	try {
		await start(h);
		await h.run();
		const t0 = h.now();
		const report = () => h.step("r1.e2.report")!;
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scoring"]);
		assert.deepEqual([report().status, report().wait!.check, report().wait!.checkEverySec], ["sleeping", { kind: "command", command: "./score.sh" }, 1800], "the submitter's check, at the configured interval (not the submitter's)");
		assert.equal(Date.parse(report().wait!.nextCheckAt), t0 + 30 * 60_000);
		assert.deepEqual(report().rewait, { kind: "score", since: new Date(t0).toISOString(), count: 0 });

		// e1 was scored at once: its report.
		assert.deepEqual(h.reported("score"), [
			[
				"🏁 Score · r1.e1.submit · Comp",
				"proposal proposal11 · key comp-r1-e1-a1",
				"LB 0.8 · rank 9 · rank-1 score 0.91 (gap 0.11)",
				"first scored submission — new best",
				"CV 0.8 (+0.1 vs the best earlier CV) · LB − CV 0",
				"next: round 1 goes on with e2 (proposal12), in progress",
			].join("\n"),
		]);
		// e2 was submitted: key, file, how and when the score is looked for.
		assert.deepEqual(h.reported("submission"), [
			[
				"📤 Submitted · r1.e2.submit · Comp",
				"proposal proposal12 · key comp-r1-e2-a1 · sub_r1_e2.csv",
				"uploaded, the platform is scoring it",
				`score check: command \`./score.sh\` (no model) · every 30m00s · first at ${localTime(t0 + 30 * 60_000, t0)} · asks you after 24h without a score`,
				"next: round 1 closes when e2 (score awaited) is settled",
			].join("\n"),
		]);
		assert.deepEqual(h.reports.find((r) => r.meta.kind === "submission")!.meta, { kind: "submission", step: "r1.e2.submit", round: 1, status: "submitted", nextCheckAt: report().wait!.nextCheckAt });

		// Not before the interval is over; then every 30 minutes, by code: no agent runs.
		const calls = h.calls.length;
		h.advance(5 * 60_000);
		assert.equal(await h.engine.runOne(), undefined);
		assert.equal(report().wait!.lastCheck, undefined);
		for (let n = 1; n <= 4; n++) {
			h.advance(Date.parse(report().wait!.nextCheckAt) - h.now());
			assert.equal(await h.engine.runOne(), undefined);
			assert.equal(report().wait!.lastCheck!.outcome, "running");
			assert.equal(Date.parse(report().wait!.nextCheckAt), h.now() + 30 * 60_000, "a fixed interval");
		}
		assert.equal(h.calls.length, calls, "four checks, no model");
		assert.match(
			h.engine.status(),
			/Score checks \(every 30m, for 24h at most\):\n {2}⏳ r1\.e2\.report · proposal12 · key comp-r1-e2-a1 · command \(no model\) · next check [\d: -]+ · waiting 2h00m · last: running\n/,
		);
		assert.ok(!/⏳ r1\.e2\.report \(submitter\)/.test(h.engine.status()), "listed once");

		// The check says the score is there, but the submitter does not see it yet: back to the same check.
		score = "complete";
		h.advance(30 * 60_000);
		await h.run();
		assert.deepEqual(h.calls.slice(calls), ["submitter:r1.e2.report"]);
		assert.deepEqual([report().status, report().wait!.check.kind, report().wait!.checkEverySec], ["sleeping", "command", 1800]);
		assert.equal(Date.parse(report().wait!.nextCheckAt), h.now() + 30 * 60_000);
		assert.deepEqual(report().rewait, { kind: "score", since: new Date(t0).toISOString(), count: 1 }, "the time waited counts from the submission");

		// The score arrives: the report says what it is worth and what happens next.
		h.advance(30 * 60_000);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.calls.slice(calls), ["submitter:r1.e2.report", "submitter:r1.e2.report"]);
		assert.equal(
			h.reported("score")[1],
			[
				"🏁 Score · r1.e2.report · Comp",
				"proposal proposal12 · key comp-r1-e2-a1",
				"LB 0.83 · rank 7 · rank-1 score 0.91 (gap 0.08)",
				"previous best LB 0.8 (round 1): +0.03 — new best",
				"CV 0.8 (+0.1 vs the best earlier CV) · LB − CV +0.03",
				"next: round 1 is finished; round 2 starts with the discussions check",
			].join("\n"),
		);
		assert.deepEqual(h.reports.at(-1)!.meta, { kind: "score", step: "r1.e2.report", round: 1, status: "scored" });
		assert.ok(!/Score checks/.test(h.engine.status()));
	} finally {
		h.cleanup();
	}
});

test("score check with a code check that never succeeds: after scoreCheckMaxHours the user is asked, with a report; /run recheck gives it the same time again", async () => {
	const h = harness({
		config: { proposalsPerRound: 1, scoreCheckMinutes: 60, scoreCheckMaxHours: 2 },
		answers: { "e1.submit": { summary: "uploaded", status: "submitted", check: { kind: "command", command: "./score.sh" } } },
	});
	try {
		await start(h);
		await h.run();
		const report = () => h.step("r1.e1.report")!;
		assert.equal(report().wait!.checkEverySec, 3600);
		const giveUp = async () => {
			const from = h.now();
			let checks = 0;
			for (; checks < 20 && report().status === "sleeping"; checks++) {
				h.advance(Date.parse(report().wait!.nextCheckAt) - h.now() + 1000);
				assert.equal(await h.engine.runOne(), undefined);
			}
			return { checks, hours: (h.now() - from) / 3_600_000 };
		};
		const first = await giveUp();
		assert.equal(first.checks, 2, "one check per hour");
		assert.ok(first.hours >= 2 && first.hours < 2.01);
		assert.equal(report().status, "waiting_user");
		assert.match(report().userAction!, /^no score after 2h00m \(scoreCheckMaxHours 2\): the check says "running".*\. Look at the submission on the platform\. To keep watching it: \/run recheck r1\.e1\.report\. To ask the submitter: \/run retry r1\.e1\.report$/);
		assert.deepEqual(report().parkedWait!.check, { kind: "command", command: "./score.sh" });
		assert.ok(!h.calls.includes("submitter:r1.e1.report"), "no model was used to wait");
		const text = h.reported("score");
		assert.equal(text.length, 1);
		assert.match(
			text[0]!,
			/^❔ No score yet · r1\.e1\.report · Comp\nproposal proposal11 · key comp-r1-e1-a1\nno score after 2h00m \(scoreCheckMaxHours 2\): the check says "running".*\nthe workflow has stopped looking; this experiment stays open until you decide: \/run recheck r1\.e1\.report keeps watching, \/run retry r1\.e1\.report asks the submitter again$/,
		);
		assert.equal(h.reports.at(-1)!.meta.status, "no-score");
		assert.deepEqual(h.journal().filter((e) => e.event === "rerun-limit").map((e) => [e.step, e.kind]), [["r1.e1.report", "score"]]);
		// Nothing more happens by itself.
		for (let n = 0; n < 12; n++) {
			h.advance(3_600_000);
			assert.equal(await h.engine.runOne(), undefined);
		}
		assert.equal(h.reported("score").length, 1);
		assert.deepEqual(h.experiments(1), ["e1:scoring"], "the experiment stays open; nothing was closed or replayed");

		// The user keeps waiting: the same check, the configured interval, and the same limit again.
		h.engine.recheck("r1.e1.report");
		assert.deepEqual([report().status, report().wait!.check, report().wait!.checkEverySec], ["sleeping", { kind: "command", command: "./score.sh" }, 3600]);
		assert.deepEqual(report().rewait, { kind: "score", since: new Date(h.now()).toISOString(), count: 0 });
		const second = await giveUp();
		assert.ok(second.hours >= 2 && second.hours < 2.1 && report().status === "waiting_user");
		assert.equal(h.reported("score").length, 2);

		// A step that was already sleeping before this version (no start time, the submitter's own
		// interval): its time counts from its next check, at the configured interval.
		h.engine.recheck("r1.e1.report");
		const s = h.engine.state!;
		delete report().rewait;
		Object.assign(report().wait!, { checkEverySec: 300, nextCheckAt: new Date(h.now() + 300_000).toISOString() });
		h.engine.store.save(s, "test: a score wait written by an older version");
		h.advance(301_000);
		assert.equal(await h.engine.runOne(), undefined);
		assert.deepEqual([report().status, report().wait!.checkEverySec, report().rewait], ["sleeping", 3600, { kind: "score", since: new Date(h.now()).toISOString(), count: 0 }]);
	} finally {
		h.cleanup();
	}
});

test("score check without a code check: the submitter is woken every scoreCheckMinutes, and after scoreCheckMaxHours the user is asked", async () => {
	const h = harness({
		config: { proposalsPerRound: 1, scoreCheckMaxHours: 2 },
		answers: { "e1.submit": { summary: "uploaded in the browser", status: "submitted" }, "e1.report": { summary: "the leaderboard does not show it yet", status: "pending" } },
	});
	try {
		await start(h);
		await h.run();
		const t0 = h.now();
		const report = () => h.step("r1.e1.report")!;
		assert.deepEqual([report().wait!.check, report().wait!.checkEverySec], [{ kind: "agent" }, 1800]);
		assert.match(h.reported("submission")[0]!, /\nscore check: the submitter looks \(no code check was given\) · every 30m00s · first at [\d: -]+ · asks you after 2h without a score\n/);
		assert.match(h.engine.status(), /⏳ r1\.e1\.report · proposal11 · key comp-r1-e1-a1 · the submitter looks · next check/);
		const pauses: number[] = [];
		for (let n = 0; n < 50 && report().status === "sleeping"; n++) {
			assert.equal(report().wait!.check.kind, "agent");
			const at = Date.parse(report().wait!.nextCheckAt);
			pauses.push(Math.round((at - h.now()) / 60_000));
			h.advance(at - h.now() + 1000);
			await h.run();
		}
		assert.deepEqual(pauses, [30, 30, 30, 30], "a fixed interval, no backoff");
		assert.equal(h.calls.filter((c) => c === "submitter:r1.e1.report").length, 4);
		assert.ok(h.now() - t0 >= 2 * 3_600_000 && h.now() - t0 < 2.01 * 3_600_000);
		assert.equal(report().status, "waiting_user");
		assert.equal(report().userAction, "no score after 2h00m (scoreCheckMaxHours 2; the submitter looked 4 time(s)): the leaderboard does not show it yet. Look at the submission on the platform. To ask the submitter again: /run retry r1.e1.report");
		assert.equal(report().parkedWait, undefined, "there is no code check to go back to");
		assert.equal(
			h.reported("score")[0],
			[
				"❔ No score yet · r1.e1.report · Comp",
				"proposal proposal11 · key comp-r1-e1-a1",
				"no score after 2h00m (scoreCheckMaxHours 2): the leaderboard does not show it yet",
				"the workflow has stopped looking; this experiment stays open until you decide: /run retry r1.e1.report asks the submitter again",
			].join("\n"),
		);
		for (let n = 0; n < 10; n++) {
			h.advance(3_600_000);
			assert.equal(await h.engine.runOne(), undefined, "no more runs by itself");
		}
		// The user asks again: one look, then the same interval and a fresh limit.
		h.engine.retry("r1.e1.report");
		await h.run();
		assert.equal(h.calls.filter((c) => c === "submitter:r1.e1.report").length, 5);
		assert.deepEqual([report().status, report().wait!.check.kind, report().rewait], ["sleeping", "agent", { kind: "score", since: new Date(h.now()).toISOString(), count: 1 }]);
		assert.equal(Date.parse(report().wait!.nextCheckAt), h.now() + 30 * 60_000);
	} finally {
		h.cleanup();
	}
});

test("a deferred submission is reported in the chat: key, when it is tried again, and when the user must act", async () => {
	const h = harness({
		config: { proposalsPerRound: 1 },
		answers: { "e1.submit": { summary: "no submissions left today", status: "limit_reached", resetAt: "2026-12-01T10:00:00Z" } },
	});
	try {
		await start(h);
		await h.run();
		assert.deepEqual(h.reported("submission"), [
			[
				"⏸ Submission deferred · r1.e1.submit · Comp",
				"proposal proposal11 · key comp-r1-e1-a1",
				"daily submission limit reached: no submissions left today",
				`nothing was uploaded; it is submitted after ${localTime("2026-12-01T10:00:00Z", h.now())} with the same key`,
				"next: round 1 closes when e1 (submission deferred) is settled",
			].join("\n"),
		]);
		assert.deepEqual(h.reports.at(-1)!.meta, { kind: "submission", step: "r1.e1.submit", round: 1, status: "deferred", nextCheckAt: "2026-12-01T10:00:00.000Z" });
		for (let n = 0; n < LIMIT_MAX_COUNT - 1; n++) {
			h.advance(Date.parse(h.step("r1.e1.submit")!.wait!.nextCheckAt) - h.now() + 1000);
			await h.run();
		}
		assert.equal(h.step("r1.e1.submit")!.status, "waiting_user");
		const texts = h.reported("submission");
		assert.equal(texts.length, LIMIT_MAX_COUNT);
		assert.match(texts[1]!, /\ndaily submission limit reached \(2 times in a row\): no submissions left today\nnothing was uploaded; it is submitted after /);
		assert.match(texts[2]!, /\ndaily submission limit reached \(3 times in a row\): no submissions left today\nnothing was uploaded; it is not tried again by itself: \/run retry r1\.e1\.submit \(same key\) or \/run skip r1\.e1\.submit <reason>\n/);
		assert.equal(h.reports.at(-1)!.meta.nextCheckAt, undefined);
	} finally {
		h.cleanup();
	}
});

test("a failing report builder or chat never keeps a submission or a score from being recorded", async () => {
	const h = harness({ config: { proposalsPerRound: 1 }, answers: { "e1.submit": { summary: "uploaded", status: "submitted", check: { kind: "command", command: "echo complete" } } } });
	const original = { ...reportFormat };
	try {
		reportFormat.submitted = () => {
			throw new Error("boom");
		};
		reportFormat.score = () => {
			throw new Error("boom");
		};
		await start(h);
		await h.run();
		assert.equal(h.step("r1.e1.report")!.status, "sleeping");
		h.advance(1_801_000);
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.experiments(1), ["e1:scored"]);
		assert.deepEqual(h.engine.state!.best, { lb: 0.5, round: 1 });
		assert.ok(h.logs.some((l) => /could not post the submission report of r1\.e1\.submit: boom/.test(l)));
		assert.ok(h.logs.some((l) => /could not post the score report of r1\.e1\.report: boom/.test(l)));
	} finally {
		Object.assign(reportFormat, original);
		h.cleanup();
	}
});

test("config: scoreCheckMinutes, scoreCheckMaxHours and deadlineNoticeDays have defaults and ranges", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-config-"));
	try {
		const path = join(dir, "workflow.json");
		assert.deepEqual([DEFAULT_CONFIG.scoreCheckMinutes, DEFAULT_CONFIG.scoreCheckMaxHours, DEFAULT_CONFIG.deadlineNoticeDays], [30, 24, 5]);
		writeFileSync(path, JSON.stringify({ scoreCheckMinutes: 5, scoreCheckMaxHours: 168, deadlineNoticeDays: 0 }));
		const ok = loadConfig(path);
		assert.deepEqual([ok.config.scoreCheckMinutes, ok.config.scoreCheckMaxHours, ok.config.deadlineNoticeDays, ok.problems], [5, 168, 0, []]);
		writeFileSync(path, JSON.stringify({ scoreCheckMinutes: 720, scoreCheckMaxHours: 1, deadlineNoticeDays: 60 }));
		assert.deepEqual(loadConfig(path).problems, []);
		writeFileSync(path, JSON.stringify({ scoreCheckMinutes: 4, scoreCheckMaxHours: 169, deadlineNoticeDays: 61 }));
		const bad = loadConfig(path);
		assert.deepEqual([bad.config.scoreCheckMinutes, bad.config.scoreCheckMaxHours, bad.config.deadlineNoticeDays], [30, 24, 5], "out of range: the default is used");
		assert.deepEqual(bad.problems, ["scoreCheckMinutes must be a number from 5 to 720", "scoreCheckMaxHours must be a number from 1 to 168", "deadlineNoticeDays must be a number from 0 to 60"]);
		writeFileSync(path, JSON.stringify({ scoreCheckMinutes: 721, scoreCheckMaxHours: 0.5, deadlineNoticeDays: -1 }));
		assert.equal(loadConfig(path).problems.length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- the final deadline ---------------------------------------------------------------------------------

test("deadline with a training already launched: nothing new starts, but that training is collected and cleaned up before the workflow stops", async () => {
	const h = harness({
		answers: {
			"e1.submit": { summary: "limit", status: "limit_reached", resetAt: "2027-05-31T23:00:00Z" },
			"e2.train": { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600, remoteResources: ["gpu-1:/runs/r1-e2"] },
			"e2.collect": { summary: "downloaded", status: "ok", localPath: ".pi/competition/runs/r1/e2", cv: 0.8, cleanup: { done: false, remaining: ["gpu-1:/runs/r1-e2"] } },
			"e2.cleanup": { summary: "deleted the run directory", done: true, remaining: [] },
		},
	});
	try {
		await start(h);
		await h.run(() => h.step("r1.e2.train")?.status === "sleeping");
		assert.deepEqual(h.experiments(1), ["e1:deferred", "e2:running", "e3:queued"]);
		const calls = h.calls.length;
		// The deadline passes while e2 trains remotely (and e1's deferred submission has come due).
		h.advance(Date.parse(SCOUT.deadline) - h.now() + 3_600_000);
		assert.equal(await h.engine.runOne(), undefined);
		const s = h.engine.state!;
		assert.equal(s.status, "active", "not stopped yet: a launched training would be left running and uncollected");
		assert.ok(s.draining);
		assert.deepEqual(h.experiments(1), ["e1:deferred", "e2:running", "e3:skipped"]);
		assert.match(h.round(1).experiments[2]!.reason!, /the final deadline passed/);
		assert.equal(h.calls.length, calls, "no agent ran: no submission after the deadline, no new experiment");
		assert.equal(h.step("r1.e1.submit")!.status, "sleeping", "the deferred submission is not woken");
		assert.equal(h.step("r1.e3.solve"), undefined);
		assert.ok(h.logs.some((l) => /the final deadline passed .*: nothing new is started \(no solve, training or submission\)\. The workflow stops once r1\.e2\.train is collected and cleaned up/.test(l)));
		assert.match(h.engine.status(), /Finishing: the final deadline passed .* waiting for r1\.e2\.train to be collected and cleaned up/);
		assert.equal(h.engine.nextWakeAt(), Date.parse(h.step("r1.e2.train")!.wait!.nextCheckAt), "only the training check wakes the workflow (not the passed deadline, every second)");
		// Still running: it keeps waiting.
		h.advance(600_000);
		assert.equal(await h.engine.runOne(), undefined);
		assert.equal(h.engine.state!.status, "active");
		// The training ends: download, then cleanup; no review, no submission, no next experiment.
		h.engine.recheck("r1.e2.train", { kind: "command", command: "echo complete" });
		await h.run();
		assert.deepEqual(h.calls.slice(calls), ["trainer:r1.e2.collect", "trainer:r1.e2.cleanup"]);
		assert.deepEqual([h.engine.state!.status, h.engine.state!.draining], ["done", undefined]);
		assert.match(h.engine.state!.stopReason!, /the final deadline passed/);
		assert.deepEqual(h.experiments(1), ["e1:deferred", "e2:closed", "e3:skipped"]);
		assert.match(h.round(1).experiments[1]!.reason!, /the final deadline passed .*: results collected, not reviewed or submitted/);
		assert.equal(h.step("r1.e2.review"), undefined);
		assert.equal(h.step("r2.discussions"), undefined);
		assert.deepEqual(h.journal().filter((e) => e.event === "deadline-draining").map((e) => e.waitingFor), [["r1.e2.train"]]);
		assert.equal(await h.engine.runOne(), undefined);
	} finally {
		h.cleanup();
	}
});

// ---- /run done on a training step -------------------------------------------------------------------------

test("/run done on a training that was blocked once and then failed three times means \"I ran it\": done and collect, no trainer rerun", async () => {
	let answer: Reply = { summary: "GPUs busy", status: "blocked", location: "ssh", message: "gpu-1 is full", retryAfterSec: 600 };
	const h = harness({ config: { proposalsPerRound: 1 }, answers: { "e1.train": () => answer } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		assert.equal(h.step("r1.e1.train")!.rewait!.kind, "blocked");
		// The GPUs are free, but now the trainer itself fails, three times.
		answer = "fail";
		for (const pause of [600_000, 61_000, 121_000]) {
			h.advance(pause);
			await h.engine.runOne();
		}
		const train = h.step("r1.e1.train")!;
		assert.equal(train.status, "waiting_user");
		assert.match(train.userAction!, /failed 3 times: the agent failed: model error/);
		assert.equal(train.rewait, undefined, "a failure ends the resources-busy wait");
		assert.equal(train.result!.status, "blocked", "its last valid result is still the old one");
		const runs = h.calls.filter((c) => c === "trainer:r1.e1.train").length;
		assert.equal(runs, 4);
		// The user ran the training by hand.
		h.engine.userDone("r1.e1.train");
		assert.equal(h.step("r1.e1.train")!.status, "done");
		assert.equal(h.step("r1.e1.collect")!.input.userRan, true);
		await h.engine.runOne();
		assert.equal(h.calls.filter((c) => c === "trainer:r1.e1.train").length, runs, "the trainer was not run again");
		assert.equal(h.calls.at(-1), "trainer:r1.e1.collect");
	} finally {
		h.cleanup();
	}
});

// ---- archive --------------------------------------------------------------------------------------------

test("compaction after a torn append: a truncated last line is not counted as archived; the step is written again on its own line", async () => {
	const h = harness({ config: { proposalsPerRound: 1 } });
	try {
		await start(h);
		const s = h.engine.state!;
		const old = (n: number): Step => ({ key: n === 1 ? "r1.discussions" : `r1.discussions.${n}`, kind: "discussions", agent: "scout", round: 1, input: {}, status: "done", createdAt: "2026-11-01T00:00:00Z", retries: 0, result: { summary: `check ${n}`, important: false } });
		s.steps.push(...Array.from({ length: 30 }, (_, k) => old(k + 1)));
		h.engine.store.save(s, "bloat");
		// A crash in the middle of an earlier append: step 1 complete, step 2 cut off, no final newline.
		mkdirSync(h.w("archive"), { recursive: true });
		writeFileSync(h.w("archive", "discussions.jsonl"), `${JSON.stringify(old(1))}\n${JSON.stringify(old(2)).slice(0, 40)}`);
		await h.reopen().tick();
		const lines = readFileSync(h.w("archive", "discussions.jsonl"), "utf8").split("\n").filter(Boolean);
		const parsed = lines.flatMap((l) => { try { return [JSON.parse(l).key as string]; } catch { return []; } });
		assert.deepEqual(parsed, ["r1.discussions", ...Array.from({ length: 9 }, (_, k) => `r1.discussions.${k + 2}`)], "every moved step is there exactly once, each on a complete line");
		assert.equal(lines.length, 11, "the torn line is left as it is (10 complete lines + it)");
		assert.equal(h.engine.state!.steps.filter((x) => x.kind === "discussions").length, DISCUSSIONS_KEPT);
		assert.ok(readFileSync(h.w("archive", "discussions.jsonl"), "utf8").endsWith("\n"));
	} finally {
		h.cleanup();
	}
});

// ---- the deadline notice: deadlineNoticeDays before the deadline the user decides how to go on ----------

const DAY = 86_400_000;
const NOTICE_AT = Date.parse(SCOUT.deadline) - 5 * DAY;
const CHOICES = [
	"  /run deadline continue   keep running rounds as before (the final phase still starts 48h before the deadline)",
	"  /run deadline final      switch to the final phase now: choose and secure the final submissions",
	"  /run deadline stop       stop the workflow after collecting and cleaning up what is launched",
];
const UNDECIDED = "The workflow finishes what is in progress (the experiment being worked on, launched trainings, score checks, deferred submissions) and starts NO new experiment and NO new round until you decide:";
const LAUNCHED = { summary: "launched", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600 };
const deadlineEvents = (h: ReturnType<typeof harness>) => h.journal().filter((e) => String(e.event).startsWith("deadline-")).map((e) => e.event);

test("deadline notice: posted once, 5 days before the deadline; the experiment in progress finishes, no new experiment starts until /run deadline continue; nothing gets round the wait", async () => {
	const h = harness({ start: "2027-05-26T12:00:00Z", answers: { "e2.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e2.train")?.status === "sleeping");
		const scoredAt = h.now();
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:running", "e3:queued"]);
		// 5.5 days left: nothing yet, and the timer is armed for the notice.
		assert.deepEqual(h.reported("deadline"), []);
		assert.equal(h.engine.holdText(), undefined);
		assert.equal(h.engine.state!.deadlineNotice, undefined);
		assert.equal(h.engine.nextWakeAt(), Math.min(NOTICE_AT, Date.parse(h.step("r1.e2.train")!.wait!.nextCheckAt)));
		assert.match(h.engine.deadline(), /^⏰ Deadline in 5d 12h · Comp\n[^]*\n\(not due yet: the notice comes at [\d: -]+, and the workflow waits for your decision only from then on; a decision given now is kept\)$/);

		// The notice point passes (the timer, or any check, sees it).
		h.advance(NOTICE_AT - h.now() + 3_600_000);
		const line = experimentsLine(h.round(1));
		assert.equal(await h.engine.runOne(), undefined);
		const notice = [
			"⏰ Deadline in 4d 23h · Comp",
			`final deadline: ${localTime(SCOUT.deadline)} (local time) · this notice comes 5 days before it (deadlineNoticeDays)`,
			`best LB 0.5 (round 1 e1, proposal11) · rank 9 · rank-1 score 0.9, gap 0.4 · leaderboard read ${localTime(scoredAt, h.now())}`,
			"submissions today (UTC day): 0 of 5, counted from this workflow",
			`experiments: 1 in progress, 1 queued — round 1: ${line}`,
			UNDECIDED,
			...CHOICES,
		].join("\n");
		assert.deepEqual(h.reported("deadline"), [notice]);
		assert.match(line, /^e1 proposal11 \(ssh\) scored.* · e2 proposal12 \(ssh\) running · e3 proposal13 \(ssh\) queued$/);
		assert.deepEqual(h.reports.find((r) => r.meta.kind === "deadline")!.meta, { kind: "deadline", step: "deadline", round: 1, status: "notice", deadline: SCOUT.deadline });
		assert.deepEqual(h.engine.state!.deadlineNotice, { deadline: SCOUT.deadline, at: new Date(h.now()).toISOString() });
		const waiting = "the deadline is in 4d 23h: WAITING FOR YOUR DECISION — /run deadline continue | final | stop (what is in progress finishes; no new experiment and no new round starts until then)";
		assert.equal(h.engine.holdText(), waiting);
		assert.ok(h.logs.includes(`competition: ${waiting}`));
		assert.ok(h.engine.status().includes(`\n⏰ Deadline (${localTime(SCOUT.deadline)} local): ${waiting}\n`));
		assert.equal(h.engine.deadline(), notice, "/run deadline shows the notice again");
		assert.deepEqual(deadlineEvents(h), ["deadline-notice"]);

		// What is in progress finishes: e2's training is collected, reviewed, submitted and scored.
		const calls = h.calls.length;
		h.engine.recheck("r1.e2.train", { kind: "command", command: "echo complete" });
		await h.run();
		assert.deepEqual(h.calls.slice(calls), ["trainer:r1.e2.collect", "reviewer:r1.e2.review", "submitter:r1.e2.submit"]);
		// … and no new experiment starts.
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scored", "e3:queued"]);
		assert.equal(h.step("r1.e3.solve"), undefined);
		assert.ok(h.logs.some((l) => l.startsWith("competition: round 1 e3 (proposal13) is NOT started: the deadline is in 4d 23h: WAITING FOR YOUR DECISION")));
		assert.match(h.reported("score").at(-1)!, /\nnext: e3 \(proposal13\) is queued but NOT started: the workflow waits for \/run deadline continue \| final \| stop$/);

		// Nothing gets round it: /autoloop on, /step, /run stop + /run resume, timers for days, a restart of Pi.
		const steps = h.keys();
		const ran = h.calls.length;
		h.engine.setAutoloop(true);
		assert.equal(await h.engine.loop(), 0);
		assert.equal(h.engine.prepareStep(), undefined);
		assert.equal(await h.engine.runOne(), undefined);
		h.engine.stop();
		h.engine.setAutoloop(true);
		assert.equal(h.engine.state!.status, "active");
		for (let n = 0; n < 30; n++) {
			h.advance(3_600_000);
			await h.engine.tick();
			assert.equal(await h.engine.runOne(), undefined);
		}
		h.reopen();
		await h.engine.tick();
		assert.equal(await h.engine.loop(), 0);
		assert.deepEqual(h.keys(), steps, "no step was created");
		assert.equal(h.calls.length, ran, "no agent ran");
		assert.equal(h.reported("deadline").length, 1, "the notice is posted once");
		assert.deepEqual(deadlineEvents(h), ["deadline-notice"]);
		assert.equal(h.engine.nextWakeAt(), Date.parse(SCOUT.deadline) + 1000, "nothing wakes the workflow but the deadline itself: no busy loop");
		assert.equal(h.engine.nextRunnable(), undefined);

		// The user decides.
		assert.throws(() => h.engine.deadline("maybe"), /usage: \/run deadline \[continue\|final\|stop\]/);
		assert.equal(h.engine.deadline("continue"), "deadline decision: continue — rounds run as before (3d 17h to the deadline; the final phase starts 48h before it). Started: r1.e3.solve.");
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scored", "e3:running"]);
		assert.equal(h.engine.holdText(), undefined);
		const decided = h.engine.state!.deadlineNotice as { decision?: string; decidedAt?: string };
		assert.deepEqual([decided.decision, decided.decidedAt], ["continue", new Date(h.now()).toISOString()]);
		assert.deepEqual(h.journal().filter((e) => e.event === "deadline-decision").map((e) => [e.decision, e.previous, e.deadline]), [["continue", null, SCOUT.deadline]]);
		assert.match(h.engine.status(), /\n⏰ Deadline \([\d: -]+ local, in 3d 17h\): your decision: continue — \/run deadline shows the notice\n/);
		assert.match(h.engine.deadline(), /\nyour decision: \/run deadline continue \([\d: -]+\)\. You can still change it:\n {2}\/run deadline continue /);
		// Rounds run as before, also the next one; the notice does not come again.
		await h.run(() => h.step("r2.e1.solve") !== undefined);
		assert.equal(h.round(2).held, undefined);
		assert.ok(!h.task("r2.plan").includes("**Final phase:**"));
		assert.equal(h.reported("deadline").length, 1);
	} finally {
		h.cleanup();
	}
});

test("deadline notice when a project is resumed 4.9 days before the deadline: posted at once; /run deadline final switches every agent to the final phase", async () => {
	const h = harness({ config: { proposalsPerRound: 2 }, answers: { "e1.submit": { summary: "uploaded", status: "submitted", check: { kind: "command", command: "echo complete" } }, "e2.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e2.train")?.status === "sleeping");
		h.engine.stop();
		// Months later, 4.9 days before the deadline, Pi is opened again and the workflow resumed.
		h.advance(Date.parse(SCOUT.deadline) - 4.9 * DAY - h.now());
		h.reopen();
		assert.deepEqual(h.reported("deadline"), []);
		h.engine.setAutoloop(true); // /run resume
		const texts = h.reported("deadline");
		assert.equal(texts.length, 1, "at once: no timer is needed");
		assert.deepEqual(texts[0]!.split("\n").slice(0, 3), ["⏰ Deadline in 4d 21h · Comp", `final deadline: ${localTime(SCOUT.deadline)} (local time) · this notice comes 5 days before it (deadlineNoticeDays)`, "no scored submission yet"]);
		assert.match(texts[0]!, /\nexperiments: 2 in progress, 0 queued — round 1: e1 proposal11 \(ssh\) scoring.* · e2 proposal12 \(ssh\) running\n/);
		assert.match(h.engine.holdText()!, /^the deadline is in 4d 21h: WAITING FOR YOUR DECISION/);
		// Resumed again, checked again: still one notice. Due score checks and trainings go on.
		const calls = h.calls.length;
		await h.run();
		h.engine.stop();
		h.engine.setAutoloop(true);
		await h.run();
		assert.equal(h.reported("deadline").length, 1);
		assert.deepEqual(h.calls.slice(calls), ["submitter:r1.e1.report"], "the score check that came due ran, and the score was read");
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:running"]);
		assert.equal(h.step("r1.e2.train")!.wait!.lastCheck!.outcome, "running");

		assert.equal(
			h.engine.deadline("final"),
			"deadline decision: final — the final phase starts now (4d 21h to the deadline): every agent is told to favour choosing and securing the final submissions over new long experiments. What is in progress goes on; the next experiment or round starts after it.",
		);
		assert.match(h.engine.status(), /your decision: final \(final phase\)/);
		h.engine.recheck("r1.e2.train", { kind: "command", command: "echo complete" });
		await h.run(() => h.step("r2.plan")?.status === "done");
		assert.ok(h.step("r2.discussions"), "the next round started without another question");
		for (const key of ["r1.e2.collect", "r1.e2.review", "r2.discussions", "r2.research.t1", "r2.plan"]) {
			assert.match(h.task(key), /\*\*Final phase:\*\* the user switched to the final phase \(about 11\d hours left\) — favour choosing and securing the final submissions over new long experiments\./, key);
		}
		assert.ok(!h.task("r1.plan").includes("**Final phase:**"), "not before the decision");
		assert.equal(h.reported("deadline").length, 1);
	} finally {
		h.cleanup();
	}
});

test("deadline notice for a workflow started inside the window: round 1 is not started until the user answers; /run deadline stop with nothing launched stops at once", async () => {
	const h = harness({ start: "2027-05-28T00:00:00Z" });
	try {
		await start(h);
		await h.run();
		// The scout learned the deadline: the notice comes with its result. The evaluation standard is still built.
		assert.deepEqual(h.keys(), ["r0.scout:done", "r0.validation:done", "r0.validation-review:done"]);
		assert.deepEqual(h.reported("deadline"), [
			[
				"⏰ Deadline in 4d 0h · Comp",
				`final deadline: ${localTime(SCOUT.deadline)} (local time) · this notice comes 5 days before it (deadlineNoticeDays)`,
				"no scored submission yet",
				"submissions today (UTC day): 0 of 5, counted from this workflow",
				"no experiment in progress or queued",
				UNDECIDED,
				...CHOICES,
			].join("\n"),
		]);
		assert.deepEqual([h.round(1).held, h.round(1).skipDiscussions, h.engine.state!.round], [true, true, 1]);
		assert.ok(h.logs.some((l) => l.startsWith("competition: round 1 is NOT started: the deadline is in 4d 0h: WAITING FOR YOUR DECISION — /run deadline continue | final | stop")));
		assert.match(h.engine.status(), /⏰ Deadline \([\d: -]+ local\): the deadline is in 4d 0h: WAITING FOR YOUR DECISION/);

		assert.equal(h.engine.deadline("stop"), "deadline decision: stop — nothing was launched, the workflow has stopped (4d 0h to the deadline). /run resume, then /run deadline continue | final, starts it again");
		assert.deepEqual([h.engine.state!.status, h.engine.state!.stopReason, h.engine.state!.draining], ["stopped", "stopped at the deadline notice (/run deadline stop)", undefined]);
		// /run resume alone does not start anything: the decision stands until the user changes it.
		h.engine.setAutoloop(true);
		assert.equal(await h.engine.loop(), 0);
		assert.equal(h.engine.holdText(), "the deadline is in 4d 0h and you chose /run deadline stop: no new experiment and no new round starts. To go on: /run deadline continue | final");
		assert.deepEqual(h.keys(), ["r0.scout:done", "r0.validation:done", "r0.validation-review:done"]);
		assert.equal(h.reported("deadline").length, 1);

		assert.equal(h.engine.deadline("continue"), "deadline decision: continue — rounds run as before (4d 0h to the deadline; the final phase starts 48h before it). Started: r1.research.t1.");
		assert.deepEqual([h.round(1).held, h.round(1).skipDiscussions], [undefined, undefined]);
		assert.equal(h.step("r1.discussions"), undefined, "round 1 starts as it would have: the scout has just read the forum");
		assert.deepEqual(h.journal().filter((e) => e.event === "deadline-decision").map((e) => [e.decision, e.previous]), [["stop", null], ["continue", "stop"]]);
		await h.run(() => h.step("r1.e1.solve") !== undefined);
	} finally {
		h.cleanup();
	}
});

test("/run deadline stop with a training launched: queued experiments are skipped, the training is collected and cleaned up, then the workflow stops (and can be continued)", async () => {
	const h = harness({ answers: { "e1.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		h.advance(Date.parse(SCOUT.deadline) - 4 * DAY - h.now());
		assert.equal(await h.engine.runOne(), undefined);
		assert.equal(h.reported("deadline").length, 1);
		const calls = h.calls.length;
		assert.equal(h.engine.deadline("stop"), "deadline decision: stop — nothing new is started; the workflow stops once r1.e1.train is collected and cleaned up (4d 0h to the deadline)");
		assert.deepEqual(h.experiments(1), ["e1:running", "e2:skipped", "e3:skipped"]);
		assert.deepEqual([h.engine.state!.status, h.engine.state!.draining!.status], ["active", "stopped"]);
		assert.match(h.engine.status(), /Finishing: stopped at the deadline notice \(\/run deadline stop\) — nothing new is started; waiting for r1\.e1\.train to be collected and cleaned up/);
		assert.throws(() => h.engine.deadline("stop"), /the workflow is already stopping \(stopped at the deadline notice \(\/run deadline stop\)\); to call that off: \/run deadline continue \| final/);
		h.advance(600_000);
		assert.equal(await h.engine.runOne(), undefined, "still training: it waits");
		h.engine.recheck("r1.e1.train", { kind: "command", command: "echo complete" });
		await h.run();
		assert.deepEqual(h.calls.slice(calls), ["trainer:r1.e1.collect"], "collected (and cleaned up); not reviewed, not submitted");
		assert.deepEqual([h.engine.state!.status, h.engine.state!.stopReason, h.engine.state!.draining], ["stopped", "stopped at the deadline notice (/run deadline stop)", undefined]);
		assert.deepEqual(h.experiments(1), ["e1:closed", "e2:skipped", "e3:skipped"]);
		// The user changes their mind: resume, then continue: the next round starts.
		h.engine.setAutoloop(true);
		assert.equal(await h.engine.loop(), 0);
		assert.equal(h.step("r2.discussions"), undefined);
		assert.match(h.engine.deadline("continue"), /^deadline decision: continue — rounds run as before \(3d 23h to the deadline; the final phase starts 48h before it\)\. Started: r2\.discussions\.$/);
		assert.deepEqual(deadlineEvents(h), ["deadline-notice", "deadline-draining", "deadline-decision", "deadline-decision"]);
		assert.deepEqual(h.journal().filter((e) => e.event === "deadline-decision").map((e) => [e.decision, e.previous, e.workflow]), [["stop", null, "active"], ["continue", "stop", "active"]]);
	} finally {
		h.cleanup();
	}
});

test("deadline notice and a changed deadline: a small move keeps the decision; a move that puts the notice point into the future resets it, and the user is asked again", async () => {
	const h = harness({ start: "2027-05-28T00:00:00Z", config: { proposalsPerRound: 1 } });
	try {
		await start(h);
		await h.run();
		assert.equal(h.reported("deadline").length, 1);
		h.engine.deadline("continue");
		// Round 2's discussions check: the deadline was moved by a day (still within 5 days).
		h.answers["r2.discussions"] = { summary: "deadline extended by a day", important: true, deadline: "2027-06-02T00:00:00Z" };
		await h.run(() => h.step("r2.discussions")?.status === "done");
		assert.equal(h.engine.state!.competition.deadline, "2027-06-02T00:00:00Z");
		assert.deepEqual([h.engine.state!.deadlineNotice!.deadline, h.engine.state!.deadlineNotice!.decision], ["2027-06-02T00:00:00Z", "continue"], "the same question: the answer stands");
		assert.equal(h.engine.holdText(), undefined);
		assert.equal(h.reported("deadline").length, 1);
		assert.match(h.task("r2.discussions"), /Only when the FINAL deadline was changed \(extended or moved\) from 2027-06-01T00:00:00Z: put the new one in "deadline"/);

		// Round 3's check: extended by six weeks. The notice point is in the future again.
		h.answers["r3.discussions"] = { summary: "deadline extended to July", important: true, deadline: "2027-07-15T00:00:00Z" };
		await h.run(() => h.step("r3.discussions")?.status === "done");
		assert.equal(h.engine.state!.competition.deadline, "2027-07-15T00:00:00Z");
		assert.equal(h.engine.state!.deadlineNotice, undefined);
		assert.ok(h.logs.some((l) => /^competition: the final deadline moved to [\d: -]+; the deadline notice comes again 5 day\(s\) before it \(your earlier decision "continue" no longer applies\)$/.test(l)));
		assert.deepEqual(deadlineEvents(h), ["deadline-notice", "deadline-decision", "deadline-changed", "deadline-changed", "deadline-notice-reset"]);
		await h.run(() => h.step("r3.e1.solve") !== undefined);
		assert.equal(h.engine.holdText(), undefined, "rounds run without a question");

		// Five days before the new deadline: asked again, and held again.
		const steps = h.keys().length;
		h.engine.stop();
		h.advance(Date.parse("2027-07-15T00:00:00Z") - 5 * DAY - h.now() + 60_000);
		h.engine.setAutoloop(true);
		const texts = h.reported("deadline");
		assert.equal(texts.length, 2);
		assert.match(texts[1]!, /^⏰ Deadline in 4d 23h · Comp\n/);
		assert.ok(texts[1]!.includes(UNDECIDED));
		await h.run();
		assert.equal(h.step("r4.discussions"), undefined, "round 3's experiment finished; round 4 waits for the new answer");
		assert.deepEqual([h.engine.state!.round, h.round(4).held], [4, true]);
		assert.ok(h.keys().length > steps);
	} finally {
		h.cleanup();
	}
});

test("deadline notice off (deadlineNoticeDays 0) or no deadline known: nothing is posted and nothing waits", async () => {
	const off = harness({ start: "2027-05-28T00:00:00Z", config: { proposalsPerRound: 1, deadlineNoticeDays: 0 } });
	try {
		await start(off);
		await off.run(() => off.step("r2.discussions") !== undefined);
		assert.deepEqual(off.reported("deadline"), []);
		assert.equal(off.engine.holdText(), undefined);
		assert.equal(off.engine.state!.deadlineNotice, undefined);
		assert.match(off.engine.deadline(), /\n\(deadlineNoticeDays is 0: the workflow never waits for this decision; the commands still work\)$/);
		assert.equal(off.engine.nextWakeAt(), Date.parse(SCOUT.deadline) + 1000);
	} finally {
		off.cleanup();
	}
	const { deadline: _deadline, ...noDeadline } = SCOUT;
	const unknown = harness({ start: "2027-05-28T00:00:00Z", config: { proposalsPerRound: 1 }, answers: { scout: noDeadline } });
	try {
		await start(unknown);
		await unknown.run(() => unknown.step("r2.discussions") !== undefined);
		assert.deepEqual(unknown.reported("deadline"), []);
		assert.equal(unknown.engine.holdText(), undefined);
		assert.equal(unknown.engine.deadline(), "no final deadline is known for this competition: there is no deadline notice and nothing to decide");
		assert.throws(() => unknown.engine.deadline("final"), /no final deadline is known for this competition: nothing to decide/);
		assert.equal(unknown.engine.nextWakeAt(), undefined);
	} finally {
		unknown.cleanup();
	}
});

test("deadline notice and a state from before the round loop: the legacy chain in progress finishes, the next round is not started; migration cannot get round the wait", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-legacy-"));
	legacyState(dir);
	const h = harness({
		dir,
		start: "2027-05-28T00:00:00Z",
		answers: {
			"r6.collect.2": { summary: "outputs verified", status: "ok", localPath: ".pi/competition/runs/r6", cv: 0.75, cleanup: { done: true, remaining: [] } },
			"r6.review": { summary: "sound", verdict: "pass" },
			"r6.submit": { summary: "scored", status: "scored", lb: 0.66, rank: 12, top1: 0.8 },
		},
	});
	try {
		await h.engine.tick();
		assert.equal(h.engine.state!.loop, 2, "migrated");
		const texts = h.reported("deadline");
		assert.equal(texts.length, 1);
		assert.match(texts[0]!, /^⏰ Deadline in 4d 0h · VESSELS\n.*\nbest LB 0\.61 \(round 3, proposal09\) · rank not known · gap to rank 1 not known\nexperiments: none ordered in round 6 yet · open steps: r6\.train\.2 \(waiting_user\)\n/);
		assert.deepEqual(h.calls, []);
		// The chain of round 6 goes on to its end (like an experiment in progress) …
		h.engine.userDone("r6.train.2");
		await h.run();
		assert.deepEqual(h.calls, ["trainer:r6.collect.2", "reviewer:r6.review", "submitter:r6.submit"]);
		assert.deepEqual(h.engine.state!.best, { lb: 0.66, round: 6 });
		// … and round 7 is not started.
		assert.deepEqual([h.engine.state!.round, h.round(7).held], [7, true]);
		assert.deepEqual(h.keys(ofRound(7)), []);
		h.reopen();
		await h.engine.tick();
		h.engine.stop();
		h.engine.setAutoloop(true);
		assert.equal(await h.engine.loop(), 0);
		assert.deepEqual(h.keys(ofRound(7)), []);
		assert.equal(h.journal().filter((e) => e.event === "loop-migration").length, 1);
		assert.equal(h.reported("deadline").length, 1);
		assert.match(h.engine.deadline("continue"), /Started: r7\.discussions\.$/);
	} finally {
		h.cleanup();
	}
});

test("the final deadline while the workflow still waits for the user's answer: the drain and stop work as before", async () => {
	const h = harness({ answers: { "e1.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		h.advance(Date.parse(SCOUT.deadline) - DAY - h.now());
		assert.equal(await h.engine.runOne(), undefined);
		assert.equal(h.reported("deadline").length, 1);
		assert.match(h.engine.holdText()!, /^the deadline is in 1d 0h: WAITING FOR YOUR DECISION/);
		h.advance(DAY + 3_600_000);
		assert.equal(await h.engine.runOne(), undefined);
		assert.match(h.engine.state!.draining!.reason, /the final deadline passed/);
		assert.deepEqual(h.experiments(1), ["e1:running", "e2:skipped", "e3:skipped"]);
		assert.throws(() => h.engine.deadline("continue"), /the final deadline has passed/);
		h.engine.recheck("r1.e1.train", { kind: "command", command: "echo complete" });
		await h.run();
		assert.deepEqual([h.engine.state!.status, h.calls.at(-1)], ["done", "trainer:r1.e1.collect"]);
		assert.equal(h.reported("deadline").length, 1);
	} finally {
		h.cleanup();
	}
});

test("an answer given before the notice is due is kept: the notice is still posted once, with the decision, and nothing waits", async () => {
	const h = harness({ start: "2027-05-26T12:00:00Z", answers: { "e2.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e2.train")?.status === "sleeping");
		assert.match(h.engine.deadline("final"), /^deadline decision: final — the final phase starts now \(5d 12h to the deadline\)/);
		assert.deepEqual(h.reported("deadline"), []);
		assert.equal(h.engine.state!.deadlineNotice!.at, undefined);
		h.advance(NOTICE_AT - h.now() + 3_600_000);
		h.engine.recheck("r1.e2.train", { kind: "command", command: "echo complete" });
		await h.run(() => h.step("r1.e3.solve") !== undefined);
		const texts = h.reported("deadline");
		assert.equal(texts.length, 1);
		assert.ok(!texts[0]!.includes(UNDECIDED));
		assert.match(texts[0]!, /\nyour decision: \/run deadline final \(.*\)\. You can still change it:\n {2}\/run deadline continue /);
		assert.equal(h.engine.holdText(), undefined);
		assert.deepEqual(h.experiments(1), ["e1:scored", "e2:scored", "e3:running"], "the next experiment started without a question");
		assert.match(h.task("r1.e2.collect"), /\*\*Final phase:\*\* the user switched to the final phase/);
	} finally {
		h.cleanup();
	}
});

test("/run deadline stop can be called off before the workflow has stopped: the experiment in progress goes on to its review and submission", async () => {
	const h = harness({ answers: { "e1.train": LAUNCHED } });
	try {
		await start(h);
		await h.run(() => h.step("r1.e1.train")?.status === "sleeping");
		h.advance(Date.parse(SCOUT.deadline) - 4 * DAY - h.now());
		assert.equal(await h.engine.runOne(), undefined);
		h.engine.deadline("stop");
		assert.ok(h.engine.state!.draining);
		assert.equal(
			h.engine.deadline("continue"),
			"deadline decision: continue — rounds run as before (4d 0h to the deadline; the final phase starts 48h before it). The stop is called off (experiments it skipped stay skipped). What is in progress goes on; the next experiment or round starts after it.",
		);
		assert.equal(h.engine.state!.draining, undefined);
		assert.deepEqual(h.experiments(1), ["e1:running", "e2:skipped", "e3:skipped"]);
		const calls = h.calls.length;
		h.engine.recheck("r1.e1.train", { kind: "command", command: "echo complete" });
		await h.run(() => h.step("r2.discussions") !== undefined);
		assert.deepEqual(h.calls.slice(calls), ["trainer:r1.e1.collect", "reviewer:r1.e1.review", "submitter:r1.e1.submit"]);
		assert.deepEqual([h.engine.state!.status, h.experiments(1)], ["active", ["e1:scored", "e2:skipped", "e3:skipped"]]);
		assert.deepEqual(deadlineEvents(h), ["deadline-notice", "deadline-draining", "deadline-decision", "deadline-stop-cancelled", "deadline-decision"]);
	} finally {
		h.cleanup();
	}
});
