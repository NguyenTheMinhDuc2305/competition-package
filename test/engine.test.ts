import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecRunner } from "../src/engine/checkers.ts";
import type { Step } from "../src/engine/types.ts";
import { type AgentRun, Engine, poolWaitSec } from "../src/workflow/engine.ts";

/** The kaggle CLI, found on PATH or in an install folder (`…/Scripts/kaggle.exe`). */
const isKaggle = (cmd: string) => /(^|[\\/])kaggle(\.exe|\.cmd|\.bat)?$/i.test(cmd);

type Script = (step: { key: string; kind: string; task: string }) => Record<string, unknown> | "nothing" | "throw" | "busy" | "pool" | "stale";
/** Pi's error when an extension instance is used after /reload (as seen in a real project). */
const STALE_ERROR = "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";
/** The multi-account package's error when every account of the pool is cooling down (as seen in a real project). */
const POOL_ERROR =
	'the agent failed: quota exceeded or unavailable on every account of pool "anthropic" (anthropic-account-2: rate_limit (429), usable again in 7m17s; anthropic: rate_limit (429), usable again in 1h27m). Last error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';

/** A project, a fake clock, fake commands and fake agents that answer by step kind. */
function harness(scripts: Partial<Record<string, Script>>, exec: ExecRunner = async () => ({ code: 0, stdout: "", stderr: "" })) {
	const dir = mkdtempSync(join(tmpdir(), "competition-engine-"));
	let now = new Date("2026-12-01T00:00:00Z").getTime();
	const tasks: { agent: string; key: string; task: string }[] = [];
	let engine!: Engine;
	const runAgent = async (agent: string, task: string): Promise<AgentRun> => {
		const resultPath = /`(\.pi\/competition\/results\/([^`]+)\.json)`/.exec(task);
		assert.ok(resultPath || agent === "agy", "Pi agents name a result file; AGY returns JSON");
		const key = resultPath?.[2] ?? /# Workflow step (\S+)/.exec(task)![1]!;
		const step = engine.step(key)!;
		tasks.push({ agent, key, task });
		const script = scripts[step.kind];
		const out = script ? script({ key, kind: step.kind, task }) : { summary: `${step.kind} ok` };
		if (out === "throw") return { status: "failed", output: "", error: "model error" };
		if (out === "busy") return { status: "failed", output: "", error: `the agent failed: agent "${agent}" is already running (process 999); wait for it to finish` };
		if (out === "pool") return { status: "failed", output: "", error: POOL_ERROR };
		if (out === "stale") throw new Error(STALE_ERROR); // pi.getAllTools() of a replaced instance
		if (out !== "nothing") {
			const json = JSON.stringify(step.quotaRecovery ? {
				...out, quotaRecoveryToken: step.quotaRecovery.confirmationToken, quotaRecoveryEvidence: "Checked prior work in the persistent session",
			} : out);
			if (agent === "agy") return { status: "done", output: json };
			mkdirSync(join(dir, ".pi", "competition", "results"), { recursive: true });
			writeFileSync(join(dir, resultPath![1]!), json);
		}
		return { status: "done", output: "ok" };
	};
	const logs: string[] = [];
	const make = (pid = 4242) => new Engine({ projectDir: dir, runAgent, exec, now: () => new Date(now), log: (m) => logs.push(m), pid, isAlive: (p) => p === pid });
	engine = make();
	return {
		dir,
		tasks,
		logs,
		enableAgy() {
			mkdirSync(join(dir, ".pi", "competition"), { recursive: true });
			writeFileSync(join(dir, ".pi", "competition", "workflow.json"), JSON.stringify({ agyEnabled: true }));
		},
		get engine() {
			return engine;
		},
		reopen(pid?: number) {
			engine = make(pid);
			return engine;
		},
		now: () => now,
		advance(ms: number) {
			now += ms;
		},
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
		keys: () => engine.state!.steps.map((s) => `${s.key}:${s.status}`),
		last: () => engine.state!.steps.at(-1)!,
	};
}

const SCOUT = { summary: "read", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false, deadline: "2027-02-01T00:00:00Z", dailySubmissionLimit: 5 };
const happy: Partial<Record<string, Script>> = {
	scout: () => SCOUT,
	research: () => ({ summary: "ideas", proposals: ["proposal01"] }),
	critic: () => ({ summary: "verdicts", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true }),
	agy: () => ({ summary: "carbon ok", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true }),
	plan: () => ({ summary: "run p01", action: "run", proposal: "proposal01", location: "kaggle", reason: "best idea" }),
	solve: () => ({ summary: "implemented", commit: "abc123" }),
	train: () => ({ summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" }, checkEverySec: 600, remoteResources: ["dataset me/creds-r1", "kernel me/r1"] }),
	collect: () => ({ summary: "downloaded", status: "ok", localPath: ".pi/competition/runs/r1", cv: 0.81, cleanup: { done: true, remaining: [] }, usage: { location: "kaggle", gpuHours: 2 } }),
	review: () => ({ summary: "sound", verdict: "pass" }),
	submit: () => ({ summary: "submitted", status: "submitted", check: { kind: "kaggle-submission", competition: "comp", key: "comp-r1-a1" } }),
	report: () => ({ summary: "scored", status: "scored", lb: 0.8, rank: 3, top1: 0.83 }),
};

async function runUntil(h: ReturnType<typeof harness>, done: () => boolean, max = 60) {
	for (let n = 0; n < max && !done(); n++) if (!(await h.engine.runOne())) return;
}

async function runUntilIdle(h: ReturnType<typeof harness>, max = 40) {
	for (let n = 0; n < max; n++) if (!(await h.engine.runOne())) return;
	throw new Error("did not settle");
}

test("a whole round: debate, plan, train on Kaggle (checker), collect, review, submit, score → progress docs, next round", async () => {
	let kernel = "running";
	const exec: ExecRunner = async (cmd, args) => {
		if (isKaggle(cmd) && args[0] === "kernels") return { code: 0, stdout: `me/r1 has status "${kernel}"`, stderr: "" };
		if (isKaggle(cmd) && args[0] === "competitions") return { code: 0, stdout: "fileName,date,description,status,publicScore,privateScore\nsub.csv,2026-12-01,comp-r1-a1,complete,0.8,\n", stderr: "" };
		return { code: 1, stdout: "", stderr: "unexpected" };
	};
	const h = harness(happy, exec);
	h.enableAgy();
	try {
		await h.engine.start({ name: "Comp", url: "https://www.kaggle.com/competitions/comp", platform: "kaggle", slug: "comp", adopt: false });
		await runUntilIdle(h);
		assert.deepEqual(h.keys(), ["r0.scout:done", "r0.research.t1:done", "r0.critic.t1:done", "r0.agy.t1:done", "r1.plan:done", "r1.solve:done", "r1.train:sleeping"]);
		assert.equal(h.engine.state!.competition.metricDirection, "max", "the scout's facts are recorded");
		assert.equal(h.engine.state!.competition.deadline, "2027-02-01T00:00:00Z");
		assert.match(h.tasks.find((t) => t.key === "r0.agy.t1")!.task, /AGY \(Google Gemini Carbon\)/);
		assert.match(h.tasks[0]!.task, /\*\*Goal: rank 1 on the final \(private\) leaderboard\.\*\*/);
		assert.ok(h.logs.includes("competition: ✓ r0.scout (scout) done after 0s: read — next: r0.research.t1 (researcher)"), "the end of each step is announced, with what comes next");
		assert.ok(h.logs.some((l) => /^competition: ⏳ r1\.train \(trainer\) after 0s: training on kaggle; next check \d\d:\d\d$/.test(l)), "a launched training says when it is checked");

		// Not finished yet: the step keeps sleeping, no agent is called.
		h.advance(601_000);
		assert.equal(await h.engine.runOne(), undefined);
		assert.equal(h.engine.step("r1.train")!.wait!.lastCheck!.outcome, "running");
		assert.ok(
			h.logs.some((l) => /^competition: ⏳ r1\.train \(trainer\): training on kaggle — still running \(me\/r1 has status "running"\) at \d\d:\d\d; next check \d\d:\d\d$/.test(l)),
			"every check says what it saw and when the next one is",
		);

		kernel = "complete";
		h.advance(601_000);
		await runUntilIdle(h);
		assert.deepEqual(h.keys().slice(6), ["r1.train:done", "r1.collect:done", "r1.review:done", "r1.submit:done", "r1.report:sleeping"]);
		assert.match(h.tasks.find((t) => t.key === "r1.submit")!.task, /Idempotency key for this submission: \*\*comp-r1-a1\*\*/);

		h.advance(301_000);
		await h.engine.runOne();
		assert.match(h.tasks.find((t) => t.key === "r1.report")!.task, /Its public score is already known: 0\.8/, "the checker's score is handed to the agent");
		assert.equal(h.last().key, "r2.plan");
		assert.equal(h.last().status, "pending");
		assert.equal(h.engine.state!.round, 2);
		assert.deepEqual(h.engine.state!.best, { lb: 0.8, round: 1 });

		const progress = readFileSync(join(h.dir, "docs", "Progress.md"), "utf8");
		assert.match(progress, /Latest: LB \*\*0\.8\*\*, rank \*\*3\*\*, rank-1 score 0\.83 \(gap 0\.03\)/);
		assert.match(progress, /\| 2026-12-01 \d\d:\d\d \| 1 \| proposal01 \| 0\.81 \| 0\.8 \| 3 \| 0\.83 \| 0\.03 \|/);
		assert.ok(existsSync(join(h.dir, "docs", "assets", "progress-rank.svg")) && existsSync(join(h.dir, "docs", "assets", "progress-score.svg")));
		const usage = JSON.parse(readFileSync(join(h.dir, ".pi", "competition", "usage.json"), "utf8"));
		assert.equal(usage[0].gpuHours, 2);
		const journal = readFileSync(join(h.dir, ".pi", "competition", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.ok(journal.some((e) => e.event === "running" && e.step === "r1.train") && journal.some((e) => e.event === "done" && e.step === "r1.review"));
	} finally {
		h.cleanup();
	}
});

test("crash recovery: a running step with a valid result is accepted without the agent; without one it re-runs, told it was interrupted", async () => {
	const h = harness(happy);
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		// Simulate: the scout ran and wrote its result, then Pi died before recording it.
		const s = h.engine.state!;
		s.steps[0]!.status = "running";
		h.engine.store.save(s, "running");
		mkdirSync(join(h.dir, ".pi", "competition", "results"), { recursive: true });
		writeFileSync(join(h.dir, ".pi", "competition", "results", "r0.scout.json"), JSON.stringify(SCOUT));
		const e = h.reopen(5151);
		await e.runOne();
		assert.equal(e.step("r0.scout")!.status, "done");
		assert.equal(h.tasks.length, 0, "no agent was called for the recovered step");

		// The researcher was running when Pi died, without a result.
		e.step("r0.research.t1")!.status = "running";
		e.store.save(e.state!, "running");
		const e2 = h.reopen(6161);
		await e2.runOne();
		assert.match(h.tasks.at(-1)!.task, /This step was interrupted before/);
		assert.equal(e2.step("r0.research.t1")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("a missing or invalid result is retried with backoff and the problem; then the user is asked", async () => {
	const answers: ReturnType<Script>[] = ["nothing", { summary: "x" }, "throw", SCOUT];
	const h = harness({ ...happy, scout: () => answers.shift()! });
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await h.engine.runOne();
		let step = h.engine.step("r0.scout")!;
		assert.equal(step.status, "sleeping");
		assert.match(step.error!, /no result file/);
		assert.equal(await h.engine.runOne(), undefined, "backoff: not yet");
		h.advance(61_000);
		await h.engine.runOne();
		step = h.engine.step("r0.scout")!;
		assert.match(h.tasks.at(-1)!.task, /The previous attempt of this step had a problem:.*no result file/);
		assert.match(step.error!, /invalid: dataReady must be true or false/);
		h.advance(121_000);
		await h.engine.runOne();
		step = h.engine.step("r0.scout")!;
		assert.equal(step.status, "waiting_user");
		assert.match(step.userAction!, /failed 3 times: the agent failed: model error.*\/run retry r0\.scout/);
		h.engine.retry("r0.scout");
		await h.engine.runOne();
		assert.equal(h.engine.step("r0.scout")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("a busy agent (its session locked by another run) is not a failure: the step waits and accepts the result that run wrote", async () => {
	const answers: ReturnType<Script>[] = ["busy", "busy", "busy", "busy"];
	const h = harness({ ...happy, scout: () => answers.shift() ?? SCOUT });
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		for (let i = 0; i < 4; i++) {
			await h.engine.runOne();
			const step = h.engine.step("r0.scout")!;
			assert.equal(step.status, "sleeping");
			assert.equal(step.retries, 0, "busy is never counted as a failed attempt");
			assert.equal(step.agentBusy, true);
			h.advance(121_000);
		}
		assert.ok(h.logs.some((l) => /r0\.scout: .*already running .*not counted as a failure/.test(l)));
		// The run that kept the scout busy finishes and writes this step's result.
		writeFileSync(join(h.dir, ".pi", "competition", "results", "r0.scout.json"), JSON.stringify(SCOUT));
		const calls = h.tasks.length;
		await h.engine.runOne();
		assert.equal(h.engine.step("r0.scout")!.status, "done");
		assert.equal(h.tasks.length, calls, "accepted without running the agent again");
		assert.equal(h.engine.step("r0.scout")!.agentBusy, undefined);
	} finally {
		h.cleanup();
	}
});

for (const first of ["throw", "nothing", "busy"] as const) {
	test(`a training step waiting to run again (${first}) is not a finished training: no collect before it really launched`, async () => {
		const answers: ReturnType<Script>[] = [first];
		const launched = { summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" }, checkEverySec: 600 };
		const h = harness({ ...happy, train: () => answers.shift() ?? launched }, async () => ({ code: 0, stdout: 'me/r1 has status "running"', stderr: "" }));
		try {
			await h.engine.start({ name: "Comp", platform: "other", adopt: false });
			await runUntil(h, () => h.engine.step("r1.train")?.status === "sleeping");
			const train = h.engine.step("r1.train")!;
			assert.equal(train.wait!.check.kind, "time", "waiting to run its agent again");
			assert.equal(train.result, undefined);
			// The wait is over: the trainer runs again. Before the fix the step was marked done here
			// ("training finished") and a collect step started for a training that never launched.
			h.advance(121_000);
			const ran = await h.engine.runOne();
			assert.equal(ran?.key, "r1.train", "the trainer runs again");
			assert.equal(h.engine.step("r1.collect"), undefined, "nothing to collect yet");
			assert.ok(!h.logs.some((l) => /training (finished|FAILED) (r1.train)/.test(l)));
			const again = h.engine.step("r1.train")!;
			assert.equal(again.status, "sleeping");
			assert.equal(again.wait!.check.kind, "kaggle-kernel", "now it waits for the launched job");
			assert.equal(h.tasks.filter((t) => t.key === "r1.train").length, 2);
		} finally {
			h.cleanup();
		}
	});
}

test("repair: a training recorded as finished without ever being launched runs again; a training the user ran is left alone", async () => {
	const launched = { summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" }, checkEverySec: 600 };
	const h = harness({ ...happy, train: () => launched }, async () => ({ code: 0, stdout: 'me/r1 has status "running"', stderr: "" }));
	const statePath = join(h.dir, ".pi", "competition", "state.json");
	/** What the bug left behind: the train step done without a result, and a collect step for it. */
	const corrupt = (collect: Record<string, unknown>) => {
		const s = JSON.parse(readFileSync(statePath, "utf8"));
		const train = s.steps.find((x: Step) => x.key === "r1.train");
		Object.assign(train, { status: "done", retries: 1, error: "the agent failed: This extension ctx is stale", endedAt: "2026-12-01T00:10:00.000Z" });
		delete train.result;
		delete train.wait;
		s.steps = s.steps.filter((x: Step) => x.kind !== "collect");
		s.steps.push({ key: "r1.collect", kind: "collect", agent: "trainer", round: 1, input: { proposal: "proposal01", location: "kaggle", planKey: "r1.plan", attempt: 1, trainKey: "r1.train", trainingFailed: false }, createdAt: "2026-12-01T00:10:00.000Z", retries: 3, ...collect });
		writeFileSync(statePath, JSON.stringify(s));
	};
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntil(h, () => h.engine.step("r1.train")?.status === "sleeping");
		corrupt({ status: "waiting_user", userAction: "failed 3 times: the agent failed: This extension ctx is stale" });
		let e = h.reopen();
		const ran = await e.runOne();
		assert.equal(ran?.key, "r1.train", "the training step runs again");
		assert.equal(e.step("r1.collect"), undefined, "the collect step for a training that never ran is dropped");
		assert.equal(e.step("r1.train")!.status, "sleeping");
		assert.equal(e.step("r1.train")!.wait!.check.kind, "kaggle-kernel");
		assert.equal(e.step("r1.train")!.retries, 0);
		assert.ok(h.logs.some((l) => /r1.train was recorded as finished although no training had been launched.*r1.collect was dropped/.test(l)));
		assert.ok(readFileSync(join(h.dir, ".pi", "competition", "journal.jsonl"), "utf8").includes('"repair-unlaunched-training"'));

		// The user ran the training (Colab, /run done): no result either, but that is not the bug.
		corrupt({ status: "pending", retries: 0, input: { proposal: "proposal01", location: "colab", planKey: "r1.plan", attempt: 1, trainKey: "r1.train", trainingFailed: false, userRan: true } });
		e = h.reopen();
		await e.tick();
		assert.equal(e.step("r1.train")!.status, "done");
		assert.equal(e.step("r1.collect")!.status, "pending");
		// A collect step that already finished is history: left alone too.
		corrupt({ status: "done", retries: 0, result: { summary: "collected", status: "ok", localPath: "x", cleanup: { done: true, remaining: [] } } });
		e = h.reopen();
		await e.tick();
		assert.equal(e.step("r1.train")!.status, "done");
		assert.equal(e.step("r1.collect")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("every account of the pool at its limit: the step waits until the first one is usable, not counted as a failure", async () => {
	const answers: ReturnType<Script>[] = ["pool", "pool", "pool", "pool", "pool"];
	const h = harness({ ...happy, scout: () => answers.shift() ?? SCOUT });
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		for (let i = 0; i < 5; i++) {
			await h.engine.runOne();
			const step = h.engine.step("r0.scout")!;
			assert.equal(step.status, "sleeping", "more pool waits than maxStepRetries never reach the user");
			assert.equal(step.retries, 0);
			assert.equal(Date.parse(step.wait!.nextCheckAt) - Date.parse(new Date(h.now()).toISOString()), (7 * 60 + 17 + 30) * 1000, "until the earliest account is usable");
			assert.equal(await h.engine.runOne(), undefined, "nothing runs before");
			h.advance(8 * 60_000);
		}
		assert.ok(h.logs.some((l) => /r0\.scout: every account of pool "anthropic" is at its limit; scout runs again at \d\d:\d\d \(not counted as a failure\)/.test(l)));
		await h.engine.runOne();
		assert.equal(h.engine.step("r0.scout")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("an engine left over from before a reload (stale ctx) stops without writing; the current engine runs the step", async () => {
	const answers: ReturnType<Script>[] = ["stale"];
	const h = harness({ ...happy, scout: () => answers.shift() ?? SCOUT });
	const statePath = join(h.dir, ".pi", "competition", "state.json");
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		const old = h.engine;
		await old.runOne();
		assert.equal(old.disposed, true, "it stops for good");
		const saved = JSON.parse(readFileSync(statePath, "utf8")).steps[0];
		assert.equal(saved.status, "running", "no failure written: left for the current engine");
		assert.equal(saved.retries, 0);
		assert.equal(saved.error, undefined);
		assert.equal(await old.runOne(), undefined, "it runs nothing more");
		assert.ok(h.logs.some((l) => /r0\.scout: this workflow instance is left over from before a reload; it stops/.test(l)));
		const current = h.reopen();
		await current.runOne();
		assert.equal(current.step("r0.scout")!.status, "done");
		assert.equal(current.step("r0.scout")!.retries, 0);
	} finally {
		h.cleanup();
	}
});

test("pool wait: parsing the router's message; no account with a time is a real failure", () => {
	assert.equal(poolWaitSec(POOL_ERROR), 7 * 60 + 17 + 30);
	assert.equal(poolWaitSec('quota exceeded or unavailable on every account of pool "fable" (anthropic-account-3: rate_limit (429), usable again in 5s)'), 60, "at least a minute");
	assert.equal(poolWaitSec('quota exceeded or unavailable on every account of pool "fable" (a: billing (402), usable again in 59m10s; b: not logged in)'), 59 * 60 + 10 + 30);
	assert.equal(poolWaitSec('quota exceeded or unavailable on every account of pool "fable" (a: billing (402), usable again in 30h05m)'), 6 * 3600, "at most 6 hours, then it looks again");
	assert.equal(poolWaitSec('quota exceeded or unavailable on every account of pool "fable" (a: not logged in)'), undefined);
	// An empty credit balance (custom-multi-account-package 0.3.4): billing, an hour.
	assert.equal(poolWaitSec('the agent failed: quota exceeded or unavailable on every account of pool "fable" (anthropic-account-3: billing (400), usable again in 1h00m). Last error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'), 3600 + 30);
	assert.equal(poolWaitSec("model error"), undefined);
});

test("a step parked by an earlier version because the pool was at its limit runs again by itself", async () => {
	const answers: ReturnType<Script>[] = ["pool", "pool", "pool"];
	const h = harness({ ...happy, scout: () => answers.shift() ?? SCOUT });
	const statePath = join(h.dir, ".pi", "competition", "state.json");
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		// What 0.3.13 left: three failed attempts, then the user was asked.
		const s = JSON.parse(readFileSync(statePath, "utf8"));
		Object.assign(s.steps[0], { status: "waiting_user", retries: 3, error: POOL_ERROR, userAction: `failed 3 times: ${POOL_ERROR}. Fix the cause, then /run retry r0.scout` });
		writeFileSync(statePath, JSON.stringify(s));
		answers.length = 0; // the pool is usable again
		const e = h.reopen();
		await e.runOne();
		assert.equal(e.step("r0.scout")!.status, "done");
		assert.ok(h.logs.some((l) => /r0\.scout was waiting for you only because its model's accounts were at their limit/.test(l)));
		// A step parked for any other reason stays with the user.
		const t = JSON.parse(readFileSync(statePath, "utf8"));
		const research = t.steps.find((x: Step) => x.key === "r0.research.t1");
		Object.assign(research, { status: "waiting_user", retries: 3, error: "the agent failed: model error", userAction: "failed 3 times: the agent failed: model error. Fix the cause, then /run retry r0.research.t1" });
		writeFileSync(statePath, JSON.stringify(t));
		const f = h.reopen();
		await f.tick();
		assert.equal(f.step("r0.research.t1")!.status, "waiting_user");
	} finally {
		h.cleanup();
	}
});

test("dispose (Pi reloads or exits): the running agent is stopped, nothing more is written, the next engine resumes the step", async () => {
	const h = harness(happy);
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		let signalSeen: AbortSignal | undefined;
		let started!: () => void;
		const running = new Promise<void>((r) => (started = r));
		const slow = new Engine({
			projectDir: h.dir,
			pid: 4242,
			isAlive: () => true,
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			runAgent: (_agent, _task, signal) =>
				new Promise<AgentRun>((resolve) => {
					signalSeen = signal;
					signal?.addEventListener("abort", () => resolve({ status: "aborted", output: "" }));
					started();
				}),
		});
		const run = slow.runOne();
		await running;
		const journal = () => readFileSync(join(h.dir, ".pi", "competition", "journal.jsonl"), "utf8").trim().split("\n").length;
		const before = journal();
		slow.dispose();
		await run;
		assert.equal(signalSeen?.aborted, true, "the agent was stopped");
		assert.equal(journal(), before, "a disposed engine writes nothing");
		assert.equal(await slow.runOne(), undefined);
		await slow.tick();
		assert.equal(journal(), before);
		// The next engine (the reloaded extension) resumes the step as interrupted.
		const next = h.reopen();
		assert.equal(next.step("r0.scout")!.status, "running");
		await next.runOne();
		assert.match(h.tasks.at(-1)!.task, /This step was interrupted before/);
		assert.equal(next.step("r0.scout")!.status, "done");
	} finally {
		h.cleanup();
	}
});

async function toTrain(h: ReturnType<typeof harness>) {
	await h.engine.start({ name: "Comp", platform: "other", adopt: false });
	await runUntilIdle(h);
}

test("Colab: the trainer prepares the notebook, the workflow waits for the user, /run done continues", async () => {
	const h = harness({
		...happy,
		plan: () => ({ summary: "colab", action: "run", proposal: "proposal01", location: "colab", reason: "needs A100 80GB" }),
		train: () => ({ summary: "notebook ready", status: "needs_user", location: "colab", message: "Fill the placeholders in colab/r1.ipynb, run it, put the zip in .pi/competition/runs/r1/" }),
	});
	try {
		await toTrain(h);
		const train = h.engine.step("r1.train")!;
		assert.equal(train.status, "waiting_user");
		assert.match(train.userAction!, /Fill the placeholders.*\/run done r1\.train/);
		assert.match(h.tasks.find((t) => t.key === "r1.train")!.task, /Colab: do NOT run it/);
		h.engine.userDone("r1.train");
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.collect")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("cleanup is mandatory: what collect left is cleaned by its own step; if that fails, the user is asked and review waits", async () => {
	let cleaned = false;
	const h = harness({
		...happy,
		train: () => ({ summary: "done", status: "completed", location: "ssh" }),
		collect: () => ({ summary: "downloaded", status: "ok", localPath: "x", cv: 0.8, cleanup: { done: false, remaining: ["ssh:/runs/r1-x"] } }),
		cleanup: () => ({ summary: cleaned ? "deleted" : "permission denied", done: cleaned, remaining: cleaned ? [] : ["ssh:/runs/r1-x"] }),
	});
	try {
		await toTrain(h);
		assert.equal(h.engine.step("r1.cleanup")!.status, "waiting_user");
		assert.match(h.engine.step("r1.cleanup")!.userAction!, /ssh:\/runs\/r1-x/);
		assert.equal(h.engine.step("r1.review"), undefined, "nothing continues before cleanup");
		assert.match(h.engine.status(), /Not cleaned up yet: r1\.cleanup/);
		h.engine.userDone("r1.cleanup");
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.review")!.status, "done");
	} finally {
		h.cleanup();
	}
});

test("a failed download is never cleaned up: the user is asked", async () => {
	const h = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "kaggle" }), collect: () => ({ summary: "network down", status: "failed", localPath: "x", cleanup: { done: false, remaining: ["kernel"] } }) });
	try {
		await toTrain(h);
		const c = h.engine.step("r1.collect")!;
		assert.equal(c.status, "waiting_user");
		assert.match(c.userAction!, /collection not verified .*do not clean up remote resources/);
		assert.equal(h.engine.step("r1.cleanup"), undefined);
	} finally {
		h.cleanup();
	}
});

test("failed training: cleaned-up legacy collection must be reverified; /run done collects locally then fixes without retraining", async () => {
	let verified = false;
	const h = harness({ ...happy,
		collect: ({ task }) => {
			assert.match(task, /status describes collection ONLY/);
			assert.match(task, /Never launch training in a collect step/);
			assert.match(task, /stages that never ran/);
			return { summary: "G1 failed; outputs downloaded", status: "failed", localPath: ".pi/competition/runs/r1", ...(verified ? { downloadVerified: true } : {}), cleanup: { done: true, remaining: [] } };
		},
	}, async () => ({ code: 0, stdout: 'me/r1 has status "error"', stderr: "" }));
	try {
		await toTrain(h);
		const dir = join(h.dir, ".pi", "competition", "runs", "r1", "outputs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "run.log"), "G1 failed; no later stages ran");
		h.advance(601_000);
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.collect")!.status, "waiting_user");
		assert.match(h.engine.step("r1.collect")!.userAction!, /already cleaned up/);
		assert.equal(h.engine.step("r1.solve.2"), undefined, "cleanup and local files alone do not attest completeness");
		verified = true;
		h.engine.userDone("r1.collect");
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.collect")!.status, "done");
		assert.equal(h.engine.step("r1.collect")!.result!.status, "ok");
		assert.match(String(h.engine.step("r1.solve.2")!.input.fix), /training failed: G1/);
		assert.equal(h.tasks.filter((t) => t.key === "r1.train").length, 1, "collection recovery never relaunches training");
		assert.equal(h.engine.step("r1.review"), undefined);
	} finally { h.cleanup(); }
});

test("failed training with successful collection needs no compatibility fallback", async () => {
	const h = harness({ ...happy, train: () => ({ summary: "gate failed", status: "failed", location: "ssh" }) });
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntil(h, () => h.engine.step("r1.solve.2") !== undefined);
		assert.equal(h.engine.step("r1.collect")!.status, "done");
		assert.match(String(h.engine.step("r1.solve.2")!.input.fix), /training failed/);
	} finally { h.cleanup(); }
});

test("Zindi submission uses browser/API autonomously; an access blocker resumes the same submission after /run done", async () => {
	let blocked = true;
	const h = harness({ ...happy,
		scout: () => ({ ...SCOUT, codeCompetition: true }),
		train: () => ({ summary: "trained", status: "completed", location: "ssh" }),
		submit: ({ task }) => {
			assert.match(task, /Submit autonomously after this passing review/);
			assert.match(task, /Zindi\/other platform: use BrowserMCP/);
			assert.match(task, /do not create Kaggle resources/);
			assert.doesNotMatch(task, /PRIVATE Kaggle dataset/);
			assert.match(task, /check history before any retry/);
			return blocked ? { summary: "Browser login expired", status: "needs_user", message: "Log into Zindi in the connected browser", protected: ["existing-artifact"] }
				: { summary: "accepted and scored", status: "scored", lb: 0.9, rank: 2, top1: 0.92 };
		},
	});
	try {
		await h.engine.start({ name: "Zindi", slug: "zindi", platform: "zindi", adopt: false });
		await runUntil(h, () => h.engine.step("r1.submit")?.status === "waiting_user");
		const key = h.engine.step("r1.submit")!.input.key;
		assert.match(h.engine.step("r1.submit")!.userAction!, /submission access blocked: Log into Zindi/);
		assert.equal(h.engine.state!.round, 1);
		assert.equal(h.engine.step("r2.plan"), undefined);
		assert.ok(h.engine.state!.protected.includes("existing-artifact"));
		const reviewKey = h.engine.step("r1.submit")!.input.reviewKey;
		h.reopen();
		assert.equal(h.engine.step("r1.submit")!.status, "waiting_user", "access blocker survives restart");
		assert.equal(h.engine.step("r1.submit")!.input.reviewKey, reviewKey);
		assert.equal(h.engine.step(String(reviewKey))!.result!.verdict, "pass");
		blocked = false;
		h.engine.userDone("r1.submit");
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.submit")!.input.key, key, "same idempotency key after access restored");
		assert.equal(h.engine.step("r1.submit")!.status, "done");
		assert.equal(h.engine.state!.best!.lb, 0.9);
	} finally { h.cleanup(); }
});

test("/run skip: only a waiting, reviewed submission; no submitter run, no upload, durable single round transition", async () => {
	let calls = 0;
	const h = harness({ ...happy,
		train: () => ({ summary: "trained", status: "completed", location: "ssh" }),
		submit: () => { calls++; return { summary: "login blocked", status: "needs_user", message: "Sign in to the platform" }; },
	});
	try {
		await h.engine.start({ name: "Zindi", platform: "zindi", adopt: false });
		await runUntil(h, () => h.engine.step("r1.submit")?.status === "waiting_user");
		const before = h.tasks.length;
		assert.equal(calls, 1);
		assert.throws(() => h.engine.skipSubmission("r1.submit", "  "), /give a reason/);
		assert.throws(() => h.engine.skipSubmission("r1.review", "duplicate"), /only a waiting submission/);
		assert.throws(() => h.engine.skipSubmission("r1.submit", "x".repeat(1001)), /at most 1000/);
		assert.equal(h.engine.state!.round, 1);
		const out = h.engine.skipSubmission("r1.submit", "Exact duplicate of scored entry; conserve today's quota");
		assert.match(out, /no upload/);
		assert.equal(h.tasks.length, before, "skip never runs an agent");
		assert.equal(h.engine.step("r1.submit")!.status, "done");
		assert.equal(h.engine.step("r1.submit")!.result!.status, "skipped");
		assert.equal(h.engine.step("r1.submit")!.result!.source, "user");
		assert.equal(h.engine.step("r1.report"), undefined);
		assert.equal(h.engine.state!.best, undefined, "no score invented");
		assert.equal(h.engine.state!.round, 2);
		assert.equal(h.engine.state!.noImprovement, 1);
		assert.equal(h.engine.step("r2.plan")!.status, "pending");
		assert.equal(existsSync(join(h.dir, ".pi", "competition", "results", "r1.submit.json")), false, "old agent result cannot be recovered");
		assert.match(readFileSync(join(h.dir, ".pi", "competition", "journal.jsonl"), "utf8"), /"event":"user-skip-submission".*"reason":"Exact duplicate of scored entry/);
		h.reopen();
		assert.equal(h.engine.step("r1.submit")!.result!.status, "skipped");
		assert.equal(h.engine.state!.round, 2);
		assert.throws(() => h.engine.skipSubmission("r1.submit", "again"), /only a waiting submission/);
		assert.equal(h.engine.state!.round, 2, "no duplicate round advancement");
	} finally { h.cleanup(); }
});

test("/run skip rejects a waiting submission whose review no longer passes, and a stopped workflow", async () => {
	const h = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "ssh" }), submit: () => ({ summary: "blocked", status: "needs_user", message: "Sign in" }) });
	try {
		await h.engine.start({ name: "Zindi", platform: "zindi", adopt: false });
		await runUntil(h, () => h.engine.step("r1.submit")?.status === "waiting_user");
		const review = h.engine.step(String(h.engine.step("r1.submit")!.input.reviewKey))!;
		review.result = { ...review.result, verdict: "fail" };
		h.engine.store.save(h.engine.state!, "test-invalid-review");
		assert.throws(() => h.engine.skipSubmission("r1.submit", "duplicate"), /no passing review/);
		assert.equal(h.engine.state!.round, 1);
		review.result = { ...review.result, verdict: "pass" };
		h.engine.store.save(h.engine.state!, "test-restored-review");
		h.engine.stop();
		assert.throws(() => h.engine.skipSubmission("r1.submit", "duplicate"), /workflow is stopped/);
	} finally { h.cleanup(); }
});

test("/run skip cannot overwrite a submission finished by a different Pi window after this instance loaded state", async () => {
	const h = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "ssh" }), submit: () => ({ summary: "blocked", status: "needs_user", message: "Sign in" }) });
	try {
		await h.engine.start({ name: "Zindi", platform: "zindi", adopt: false });
		await runUntil(h, () => h.engine.step("r1.submit")?.status === "waiting_user");
		const other = new Engine({ projectDir: h.dir, runAgent: async () => ({ status: "done", output: "" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => new Date(h.now()), pid: 999, isAlive: () => true });
		assert.equal(other.step("r1.submit")!.status, "waiting_user", "the other window has a stale snapshot");
		h.engine.skipSubmission("r1.submit", "duplicate");
		h.engine.store.release(); // The first Pi window exits; the second can acquire its lock.
		assert.throws(() => other.skipSubmission("r1.submit", "do it again"), /only a waiting submission/);
		assert.equal(other.state!.round, 2);
		assert.equal(other.step("r1.submit")!.result!.status, "skipped");
		assert.equal(JSON.parse(readFileSync(join(h.dir, ".pi", "competition", "state.json"), "utf8")).round, 2);
	} finally { h.cleanup(); }
});

for (const codeCompetition of [false, true]) test(`Kaggle submission instructions match file/notebook format (code=${codeCompetition})`, async () => {
	const h = harness({ ...happy,
		scout: () => ({ ...SCOUT, codeCompetition }),
		train: () => ({ summary: "trained", status: "completed", location: "kaggle" }),
		submit: ({ task }) => {
			assert.match(task, codeCompetition ? /Kaggle notebook competition:.*PRIVATE Kaggle dataset/ : /Kaggle file competition: submit the validated file/);
			assert.doesNotMatch(task, /Zindi\/other platform:/);
			return { summary: "submitted", status: "submitted" };
		},
	});
	try {
		await h.engine.start({ name: "Kaggle", platform: "kaggle", adopt: false });
		await runUntil(h, () => h.engine.step("r1.submit")?.status === "done");
		assert.equal(h.engine.step("r1.submit")!.status, "done");
	} finally { h.cleanup(); }
});

test("a failed review sends the solver back (bounded), then the round is abandoned and counts as no improvement", async () => {
	const h = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "ssh" }), review: () => ({ summary: "leak", verdict: "fail", issues: ["target leak in fold split"] }) });
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntil(h, () => h.engine.step("r2.plan") !== undefined);
		const solves = h.engine.state!.steps.filter((s: Step) => s.kind === "solve");
		assert.equal(solves.length, 3, "1 + maxFixAttempts (2)");
		assert.equal(h.tasks.filter((t) => t.agent === "submitter").length, 0, "autonomy never bypasses a failed review");
		assert.match(h.tasks.find((t) => t.key === "r1.solve.2")!.task, /fix attempt 2 of this round\. Problem to fix: review failed: leak \(target leak in fold split\)/);
		assert.equal(h.last().key, "r2.plan");
		assert.equal(h.engine.state!.noImprovement, 1);
	} finally {
		h.cleanup();
	}
});

test("stops: rank 1 reached; and no improvement even after forced new research", async () => {
	const h1 = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "ssh" }), submit: () => ({ summary: "scored", status: "scored", lb: 0.9, rank: 1, top1: 0.9 }) });
	try {
		await toTrain(h1);
		assert.equal(h1.engine.state!.status, "done");
		assert.equal(h1.engine.state!.stopReason, "rank 1 reached");
	} finally {
		h1.cleanup();
	}

	const h = harness({ ...happy, train: () => ({ summary: "done", status: "completed", location: "ssh" }), submit: () => ({ summary: "scored", status: "scored", lb: 0.5, rank: 9 }) });
	try {
		mkdirSync(join(h.dir, ".pi", "competition"), { recursive: true });
		writeFileSync(join(h.dir, ".pi", "competition", "workflow.json"), JSON.stringify({ noImprovementRounds: 2, debateTurns: 1 }));
		await toTrain(h);
		const s = h.engine.state!;
		assert.equal(s.status, "stopped");
		// round 1 sets the best; rounds 2-3 do not improve → research forced; rounds 4-5 neither → stop
		assert.match(s.stopReason!, /no improvement for 4 rounds, even after new research/);
		assert.equal(s.steps.filter((x) => x.kind === "submit").length, 5);
		const forced = s.steps.find((x) => x.kind === "research" && x.input.forced === true)!;
		assert.ok(forced, "new research was forced first");
		const planAfter = s.steps.find((x) => x.kind === "plan" && x.input.forceResearchDone === true)!;
		assert.match(h.tasks.find((t) => t.key === planAfter.key)!.task, /prefer a clearly different direction/);
	} finally {
		h.cleanup();
	}
});

test("daily submission limit: the submit step sleeps until the reset, with the same key", async () => {
	let first = true;
	const h = harness({
		...happy,
		train: () => ({ summary: "done", status: "completed", location: "ssh" }),
		submit: () => (first ? ((first = false), { summary: "limit", status: "limit_reached", resetAt: "2026-12-02T00:00:00Z" }) : { summary: "scored", status: "scored", lb: 0.7 }),
	});
	try {
		await toTrain(h);
		const again = h.engine.step("r1.submit.2")!;
		assert.equal(again.status, "sleeping");
		assert.equal(again.wait!.nextCheckAt, "2026-12-02T00:00:00Z");
		assert.equal(again.input.key, h.engine.step("r1.submit")!.input.key);
		h.advance(25 * 3_600_000);
		await runUntil(h, () => h.engine.step("r1.submit.2")!.status === "done");
		assert.equal(h.engine.step("r1.submit.2")!.status, "done");
		assert.equal(h.engine.state!.best?.lb, 0.7);
	} finally {
		h.cleanup();
	}
});

test("discussions: scheduled after the interval, and at once when an agent wrote a request; handled requests are archived", async () => {
	const h = harness({ ...happy, plan: () => ({ summary: "wait", action: "wait", until: "2026-12-05T00:00:00Z", reason: "SSH only at night" }), discussions: () => ({ summary: "posted", important: true, handledRequests: ["q-001"] }) });
	try {
		await toTrain(h);
		assert.equal(h.last().status, "sleeping", "the planner's wait is a sleeping plan step");
		assert.equal(h.engine.step("r1.discussions"), undefined);
		writeFileSync(join(h.dir, ".pi", "competition", "requests", "q-001.md"), "# May we use external weather data?\n");
		await h.engine.runOne();
		const task = h.tasks.find((t) => t.key === "r1.discussions")!.task;
		assert.match(task, /q-001: May we use external weather data\?/);
		assert.ok(existsSync(join(h.dir, ".pi", "competition", "requests", "done", "q-001.md")));
		assert.ok(h.logs.some((l) => /IMPORTANT discussion news/.test(l)));
		h.advance(6 * 3_600_000 + 1000);
		await h.engine.runOne();
		assert.ok(h.engine.step("r1.discussions.2"), "scheduled again after discussionCheckHours");
	} finally {
		h.cleanup();
	}
});

test("checker errors are retried, then the user is asked; the deadline stops the run", async () => {
	const h = harness(happy, async () => ({ code: 1, stdout: "", stderr: "403 Forbidden" }));
	try {
		mkdirSync(join(h.dir, ".pi", "competition"), { recursive: true });
		writeFileSync(join(h.dir, ".pi", "competition", "workflow.json"), JSON.stringify({ maxCheckErrors: 1, debateTurns: 1 }));
		await toTrain(h);
		h.advance(601_000);
		await h.engine.runOne();
		const train = h.engine.step("r1.train")!;
		assert.equal(train.status, "sleeping");
		assert.equal(Date.parse(train.wait!.nextCheckAt) - Date.parse(train.wait!.lastCheck!.at), 120_000, "an inconclusive check is retried after 2 minutes, not the full interval");
		h.advance(121_000);
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.train")!.status, "waiting_user");
		assert.match(h.engine.step("r1.train")!.userAction!, /could not check .*403 Forbidden/);
		h.advance(90 * 24 * 3_600_000);
		await h.engine.runOne();
		assert.equal(h.engine.state!.status, "done");
		assert.match(h.engine.state!.stopReason!, /final deadline passed/);
	} finally {
		h.cleanup();
	}
});

test("the key a kernel was pushed with is recorded by name: checks use it, and the collect step is told to download with it", async () => {
	const envs: Array<string | undefined> = [];
	let kernel = "running";
	const exec: ExecRunner = async (cmd, args, options) => {
		if (isKaggle(cmd) && args[0] === "kernels") {
			envs.push(options?.env?.KAGGLE_API_TOKEN);
			return { code: 0, stdout: `me/r1 has status "${kernel}"`, stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	};
	const h = harness(
		{ ...happy, train: () => ({ summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1", token: "kaggle_training_token1" }, checkEverySec: 600, remoteResources: ["kernel me/r1"] }) },
		exec,
	);
	try {
		writeFileSync(join(h.dir, ".env"), "kaggle_training_token1=SECRET-ONE\n");
		await toTrain(h);
		assert.match(h.tasks.find((t) => t.key === "r1.train")!.task, /token is the NAME of the variable holding the Kaggle API key you pushed with/);
		assert.deepEqual(h.engine.step("r1.train")!.wait!.check, { kind: "kaggle-kernel", slug: "me/r1", token: "kaggle_training_token1" });
		h.advance(601_000);
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.train")!.wait!.lastCheck!.outcome, "running");
		kernel = "KernelWorkerStatus.COMPLETE";
		h.advance(601_000);
		await h.engine.runOne();
		assert.deepEqual(envs, ["SECRET-ONE", "SECRET-ONE"], "every check used the key of that name");
		const collect = h.tasks.find((t) => t.key === "r1.collect")!;
		assert.match(collect.task, /pushed with the Kaggle key named `kaggle_training_token1`.*Download the kernel output and delete the kernel and its datasets with that same key/s);
		assert.ok(!readFileSync(join(h.dir, ".pi", "competition", "state.json"), "utf8").includes("SECRET-ONE"), "the key itself is never stored");
		assert.ok(!readFileSync(join(h.dir, ".pi", "competition", "journal.jsonl"), "utf8").includes("SECRET-ONE"));
	} finally {
		h.cleanup();
	}
});

test("a Kaggle check without a login asks the user with the fix; /run recheck with a project command resumes watching without rerunning anything", async () => {
	let loggedIn = false;
	const calls: string[] = [];
	const exec: ExecRunner = async (command, args) => {
		calls.push([command, ...args].join(" "));
		if (isKaggle(command) && !loggedIn) return { code: 1, stdout: "", stderr: "You must authenticate before you can call the Kaggle API.\nFollow the instructions to authenticate at: https://github.com/Kaggle/kaggle-cli/blob/main/docs/README.md#authentication" };
		return { code: 0, stdout: "KernelWorkerStatus.RUNNING\nrunning\n", stderr: "" };
	};
	const h = harness(happy, exec);
	try {
		mkdirSync(join(h.dir, ".pi", "competition"), { recursive: true });
		writeFileSync(join(h.dir, ".pi", "competition", "workflow.json"), JSON.stringify({ maxCheckErrors: 1, debateTurns: 1 }));
		await toTrain(h);
		h.advance(601_000);
		await h.engine.runOne();
		h.advance(121_000);
		await h.engine.runOne();
		const train = h.engine.step("r1.train")!;
		assert.equal(train.status, "waiting_user");
		assert.match(train.userAction!, /no login in Pi's environment.*\/run recheck r1\.train .*kind.*command.*Only when the job has really finished: \/run done r1\.train/s);
		assert.ok(train.userAction!.includes(`/run recheck r1.train '{"kind":"kaggle-kernel","slug":"me/r1","token":"<NAME of the variable holding that key>"}'`), "the fix by key name is spelled out with the job's own check");
		const agentCalls = h.tasks.length;

		// Watch it again with the project's own status command.
		assert.match(h.engine.recheck("r1.train", { kind: "command", command: "python -m tool status" }), /watching again with .*python -m tool status.*first check now/);
		await h.engine.tick();
		const again = h.engine.step("r1.train")!;
		assert.equal(again.status, "sleeping");
		assert.equal(again.wait!.checkErrors, 0);
		assert.equal(again.wait!.lastCheck!.outcome, "running");
		assert.deepEqual(again.wait!.check, { kind: "command", command: "python -m tool status" });
		assert.equal(h.tasks.length, agentCalls, "no agent ran again");
		assert.ok(!h.keys().some((k) => k.startsWith("r1.collect")), "training is not treated as finished");

		// Or keep the same check once the CLI is logged in.
		h.engine.recheck("r1.train");
		assert.equal(h.engine.step("r1.train")!.wait!.check.kind, "command", "recheck without a check keeps the current one");
		assert.throws(() => h.engine.recheck("r1.review"), /no step|only a waiting step/);
	} finally {
		h.cleanup();
	}
});

test("/run recheck on a score check that kept failing: watches again with the same check, interval and reason", async () => {
	let loggedIn = false;
	const exec: ExecRunner = async (command, args) => {
		if (isKaggle(command) && args[0] === "kernels") return { code: 0, stdout: 'me/r1 has status "complete"', stderr: "" };
		if (isKaggle(command) && !loggedIn) return { code: 1, stdout: "", stderr: "Authentication required to call the Kaggle API." };
		return { code: 0, stdout: "fileName,date,description,status,publicScore,privateScore\nsub.csv,2026-12-01,comp-r1-a1,pending,,\n", stderr: "" };
	};
	const h = harness(happy, exec);
	try {
		mkdirSync(join(h.dir, ".pi", "competition"), { recursive: true });
		writeFileSync(join(h.dir, ".pi", "competition", "workflow.json"), JSON.stringify({ maxCheckErrors: 1, debateTurns: 1 }));
		await h.engine.start({ name: "Comp", url: "https://www.kaggle.com/competitions/comp", platform: "kaggle", slug: "comp", adopt: false });
		await runUntilIdle(h);
		h.advance(601_000);
		await runUntilIdle(h); // training complete → collect → review → submit → the report step waits for the score
		const before = h.engine.step("r1.report")!;
		assert.equal(before.status, "sleeping");
		const { check, checkEverySec, reason } = before.wait!;
		assert.equal(check.kind, "kaggle-submission");
		for (let n = 0; n < 3 && h.engine.step("r1.report")!.status === "sleeping"; n++) {
			h.advance(301_000);
			await h.engine.runOne();
		}
		const parked = h.engine.step("r1.report")!;
		assert.equal(parked.status, "waiting_user");
		assert.match(parked.userAction!, /\/run recheck r1\.report/);
		const agentCalls = h.tasks.length;

		// The CLI is logged in now: exactly what the message says works, without giving the check again.
		loggedIn = true;
		h.engine.recheck("r1.report");
		const again = h.engine.step("r1.report")!;
		assert.equal(again.status, "sleeping");
		assert.deepEqual(again.wait!.check, check);
		assert.equal(again.wait!.checkEverySec, checkEverySec);
		assert.equal(again.wait!.reason, reason);
		await h.engine.tick();
		assert.equal(h.engine.step("r1.report")!.wait!.lastCheck!.outcome, "running");
		assert.equal(h.tasks.length, agentCalls, "no agent ran");
	} finally {
		h.cleanup();
	}
});

test("/run recheck after a job's deadline passed keeps watching instead of stopping at once again", async () => {
	const launched = { summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" }, checkEverySec: 600, deadline: "2026-12-01T01:00:00Z" };
	const h = harness({ ...happy, train: () => launched }, async () => ({ code: 0, stdout: 'me/r1 has status "running"', stderr: "" }));
	try {
		await toTrain(h);
		h.advance(2 * 3_600_000);
		await h.engine.runOne();
		assert.equal(h.engine.step("r1.train")!.status, "waiting_user");
		assert.match(h.engine.step("r1.train")!.userAction!, /still not finished at its deadline/);
		h.engine.recheck("r1.train");
		await h.engine.tick();
		const train = h.engine.step("r1.train")!;
		assert.equal(train.status, "sleeping", "the user chose to keep waiting");
		assert.equal(train.wait!.deadline, undefined, "a deadline that has passed is not applied again");
		assert.equal(train.wait!.lastCheck!.outcome, "running");
	} finally {
		h.cleanup();
	}
});

test("one Pi process drives a run: another live process is refused; a dead one is taken over", async () => {
	const h = harness(happy);
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		const other = new Engine({ projectDir: h.dir, runAgent: async () => ({ status: "done", output: "" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => new Date(h.now()), pid: 999, isAlive: () => true });
		await assert.rejects(other.runOne(), /another Pi window \(pid 4242\) is running this workflow/);
		const taker = new Engine({ projectDir: h.dir, runAgent: async () => ({ status: "done", output: "" }), exec: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => new Date(h.now()), pid: 999, isAlive: (pid) => pid !== 4242 });
		taker.lock();
		assert.equal(taker.store.readLock()!.pid, 999);
		assert.throws(() => h.engine.store.save(h.engine.state!, "stale-writer"), /workflow lock was lost/);
	} finally {
		h.cleanup();
	}
});

test("adopting: facts are collected with code, then adopt-scout → adopt-research → critic → agy → plan", async () => {
	const exec: ExecRunner = async (cmd) =>
		cmd === "git" ? { code: 0, stdout: "abc1234 2026-11-01 first model\ndef5678 2026-11-10 lgbm", stderr: "" } : { code: 0, stdout: "fileName,date,description,status,publicScore\na.csv,2026-11-11,v1,complete,0.77\n", stderr: "" };
	const h = harness({ ...happy, "adopt-scout": () => ({ ...SCOUT, pastSubmissions: 1 }), "adopt-research": () => ({ summary: "rebuilt", proposals: ["proposal01", "proposal02"] }), critic: () => ({ summary: "ok", verdicts: [{ proposal: "proposal01", verdict: "accepted" }, { proposal: "proposal02", verdict: "accepted" }], consensus: true }), agy: () => ({ summary: "ok", verdicts: [{ proposal: "proposal01", verdict: "accepted" }, { proposal: "proposal02", verdict: "accepted" }], consensus: true }) }, exec);
	try {
		h.enableAgy();
		await h.engine.start({ name: "Comp", platform: "kaggle", slug: "comp", adopt: true });
		const facts = readFileSync(join(h.dir, ".pi", "competition", "adopt-facts.md"), "utf8");
		assert.match(facts, /def5678 2026-11-10 lgbm/);
		assert.match(facts, /\| a\.csv \| 2026-11-11 \| v1 \| complete \| 0\.77 \|/);
		for (let n = 0; n < 5; n++) await h.engine.runOne();
		assert.deepEqual(h.keys().slice(0, 5), ["r0.adopt-scout:done", "r0.adopt-research:done", "r0.critic.t1:done", "r0.agy.t1:done", "r1.plan:done"]);
		assert.match(h.tasks[0]!.task, /adopting a running competition — never overwrite or delete the user's files/);
	} finally {
		h.cleanup();
	}
});

test("three-way consensus: AGY objection triggers round 2; converging in round 2 skips round 3 and goes straight to plan", async () => {
	const h = harness({
		...happy,
		critic: () => ({ summary: "codex ok", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true }),
		agy: ({ key }) =>
			key === "r0.agy.t1"
				? { summary: "leakage concern", verdicts: [{ proposal: "proposal01", verdict: "changes_requested" }], consensus: false }
				: { summary: "fixed, agreed", verdicts: [{ proposal: "proposal01", verdict: "revised" }], consensus: true },
	});
	h.enableAgy();
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntilIdle(h);
		assert.deepEqual(h.keys().slice(0, 8), [
			"r0.scout:done",
			"r0.research.t1:done",
			"r0.critic.t1:done",
			"r0.agy.t1:done",
			"r0.research.t2:done",
			"r0.critic.t2:done",
			"r0.agy.t2:done",
			"r1.plan:done",
		]);
		assert.ok(!h.keys().some((k) => k.startsWith("r0.research.t3") || k.startsWith("r0.research.final")));
		assert.match(h.tasks.find((t) => t.key === "r0.research.t2")!.task, /BOTH the critic \(OpenAI Codex\) and AGY \(Google Gemini Carbon\)/);
		assert.match(h.tasks.find((t) => t.key === "r1.plan")!.task, /reached consensus/);
	} finally {
		h.cleanup();
	}
});

test("three-way debate without consensus after 3 rounds: researcher (claude-fable-5-2) runs closing step before planner", async () => {
	const h = harness({
		...happy,
		critic: () => ({ summary: "still disputed", verdicts: [{ proposal: "proposal01", verdict: "disputed" }], consensus: false }),
		agy: () => ({ summary: "disputed", verdicts: [{ proposal: "proposal01", verdict: "disputed" }], consensus: false }),
	});
	h.enableAgy();
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntilIdle(h);
		assert.deepEqual(h.keys().slice(0, 12), [
			"r0.scout:done",
			"r0.research.t1:done",
			"r0.critic.t1:done",
			"r0.agy.t1:done",
			"r0.research.t2:done",
			"r0.critic.t2:done",
			"r0.agy.t2:done",
			"r0.research.t3:done",
			"r0.critic.t3:done",
			"r0.agy.t3:done",
			"r0.research.final:done",
			"r1.plan:done",
		]);
		assert.match(h.tasks.find((t) => t.key === "r0.research.final")!.task, /CLOSING \(you decide the proposals now; no further debate\)/);
		assert.match(h.tasks.find((t) => t.key === "r1.plan")!.task, /researcher closed it/);
	} finally {
		h.cleanup();
	}
});

test("three-way consensus rejects premature agreement if reviewers rejected an active proposal the researcher still defends", async () => {
	const h = harness({
		...happy,
		research: ({ key }) => ({ summary: "ideas", proposals: key === "r0.research.t1" ? ["proposal01", "proposal02"] : ["proposal01"] }),
		critic: ({ key }) =>
			key === "r0.critic.t1"
				? { summary: "drop p02", verdicts: [{ proposal: "proposal01", verdict: "accepted" }, { proposal: "proposal02", verdict: "rejected" }], consensus: true }
				: { summary: "all agreed", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true },
		agy: ({ key }) =>
			key === "r0.agy.t1"
				? { summary: "drop p02", verdicts: [{ proposal: "proposal01", verdict: "accepted" }, { proposal: "proposal02", verdict: "rejected" }], consensus: true }
				: { summary: "all agreed", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true },
	});
	h.enableAgy();
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await runUntilIdle(h);
		assert.deepEqual(h.keys().slice(0, 8), [
			"r0.scout:done",
			"r0.research.t1:done",
			"r0.critic.t1:done",
			"r0.agy.t1:done",
			"r0.research.t2:done",
			"r0.critic.t2:done",
			"r0.agy.t2:done",
			"r1.plan:done",
		]);
	} finally {
		h.cleanup();
	}
});

test("/step after /run stop: the workflow becomes active again for one step, autoloop stays off; a finished workflow refuses", async () => {
	const h = harness(happy);
	try {
		await h.engine.start({ name: "Comp", platform: "other", adopt: false });
		await h.engine.runOne(); // scout
		h.engine.stop();
		assert.equal(await h.engine.runOne(), undefined, "a stopped workflow runs nothing by itself");
		assert.equal(h.engine.prepareStep(), undefined);
		assert.equal(h.engine.state!.status, "active");
		assert.equal(h.engine.state!.autoloop, false);
		const ran = await h.engine.runOne();
		assert.equal(ran?.key, "r0.research.t1", "exactly the next step");
		h.engine.state!.status = "done";
		h.engine.state!.stopReason = "rank 1 reached";
		h.engine.store.save(h.engine.state!, "test");
		assert.match(h.engine.prepareStep()!, /finished \(rank 1 reached\)/);
	} finally {
		h.cleanup();
	}
});

test("status shows what runs, waits and needs the user", async () => {
	const h = harness(happy, async () => ({ code: 0, stdout: "running", stderr: "" }));
	try {
		await toTrain(h);
		const text = h.engine.status();
		assert.match(text, /Competition: Comp · other · AUC \(max\) · deadline 2027-02-01 00:00/);
		assert.match(text, /⏳ r1\.train \(trainer\): training on kaggle · next check/);
		assert.match(text, /✓ r1\.solve \(solver\): implemented/);
	} finally {
		h.cleanup();
	}
});
