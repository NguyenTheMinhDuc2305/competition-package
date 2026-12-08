import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandReport, type ExecRunner, knownSecrets, REPORT_MAX_BYTES, REPORT_MAX_LINES, redactSecrets, runCheck } from "../src/engine/checkers.ts";
import type { Step } from "../src/engine/types.ts";
import { loadConfig, parseDuration, reportEveryText, setReportEvery } from "../src/workflow/config.ts";
import { ACCOUNT_WAIT_MAX_SEC, ACCOUNT_WAIT_MIN_SEC, accountWait, type AgentRun, Engine, poolWaitSec } from "../src/workflow/engine.ts";
import { checkerLines, describeCheck, REPORT_TYPE, reportFormat, type ReportMeta, withoutReports } from "../src/workflow/reports.ts";

const WAIT_ERROR = (pool = "anthropic", reason = "project limit reached; queue position 2", sec = 30) =>
	`the agent failed: no account available yet in pool "${pool}" (${reason}); not started, retry in ${sec}s`;
const POOL_ERROR = 'the agent failed: quota exceeded or unavailable on every account of pool "anthropic" (a: rate_limit (429), usable again in 7m17s)';

test("account-wait parsing: pool, reason, clamped seconds; disjoint from the pool-exhausted text", () => {
	assert.deepEqual(accountWait(WAIT_ERROR()), { pool: "anthropic", reason: "project limit reached; queue position 2", waitSec: 30 });
	assert.deepEqual(accountWait(WAIT_ERROR("fable", "all accounts cooling until 14:05", 900)), { pool: "fable", reason: "all accounts cooling until 14:05", waitSec: 900 });
	assert.equal(accountWait(WAIT_ERROR("p", "x", 1))!.waitSec, ACCOUNT_WAIT_MIN_SEC);
	assert.equal(accountWait(WAIT_ERROR("p", "x", 99999))!.waitSec, ACCOUNT_WAIT_MAX_SEC);
	assert.equal(accountWait(WAIT_ERROR("p", "usage 5h session 91% at or over 85% (e.g.); queue position 1", 30))!.reason, "usage 5h session 91% at or over 85% (e.g.); queue position 1");
	assert.equal(accountWait(POOL_ERROR), undefined);
	assert.equal(poolWaitSec(WAIT_ERROR()), undefined);
	assert.equal(accountWait("model error"), undefined);
	assert.equal(accountWait('no account available yet in pool "x" (r); started'), undefined);
});

// ---- engine harness: one step of a chosen kind, a fake clock, scripted agent answers -----------------

async function fixture(kind: "scout" | "train" | "submit", exec: ExecRunner = async () => ({ code: 0, stdout: "running", stderr: "" }), report?: (text: string, meta: ReportMeta) => void) {
	const dir = mkdtempSync(join(tmpdir(), "competition-wait-"));
	let now = Date.parse("2026-12-01T00:00:00Z");
	const answers: (AgentRun | Record<string, unknown>)[] = [];
	const logs: string[] = [];
	const reports: { text: string; meta: ReportMeta }[] = [];
	let calls = 0;
	let engine!: Engine;
	engine = new Engine({
		projectDir: dir, pid: 4242, isAlive: () => true, now: () => new Date(now), exec, log: (m) => logs.push(m),
		report: report ?? ((text, meta) => reports.push({ text, meta })),
		runAgent: async (_agent, task) => {
			calls++;
			const next = answers.shift() ?? { summary: "ok" };
			if ("status" in next && (next.status === "failed" || next.status === "aborted") && "output" in next) return next as AgentRun;
			const path = /`(\.pi\/competition\/results\/[^`]+\.json)`/.exec(task)![1]!;
			mkdirSync(join(dir, ".pi", "competition", "results"), { recursive: true });
			writeFileSync(join(dir, path), JSON.stringify(next));
			return { status: "done", output: "ok" };
		},
	});
	await engine.start({ name: "Comp", platform: "kaggle", slug: "comp", adopt: false });
	if (kind !== "scout") {
		const step: Step = { key: `r1.${kind}`, kind, agent: kind === "train" ? "trainer" : "submitter", round: 1, input: { key: "comp-r1-a1", proposal: "proposal01", location: "kaggle", attempt: 1 }, status: "pending", createdAt: new Date(now).toISOString(), retries: 0 };
		engine.state!.steps = [step];
		engine.state!.round = 1;
		engine.store.save(engine.state!, "fixture");
	}
	return {
		dir, logs, reports, answers,
		get engine() { return engine; },
		get calls() { return calls; },
		step: () => engine.state!.steps.find((s) => s.kind === kind)!,
		advance(ms: number) { now += ms; },
		now: () => now,
		journal: () => readFileSync(join(dir, ".pi", "competition", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
		cleanup() { rmSync(dir, { recursive: true, force: true }); },
	};
}
const refused = (sec = 30, reason?: string): AgentRun => ({ status: "failed", output: "", error: WAIT_ERROR("anthropic", reason, sec) });

for (const kind of ["scout", "train", "submit"] as const) {
	test(`${kind}: account wait sleeps for the queue's retry, not a failure, no quota recovery; wakes and reruns`, async () => {
		const h = await fixture(kind);
		try {
			for (let i = 0; i < 4; i++) h.answers.push(refused(45));
			for (let i = 0; i < 4; i++) {
				await h.engine.runOne();
				const step = h.step();
				assert.equal(step.status, "sleeping", "more waits than maxStepRetries never reach the user");
				assert.equal(step.retries, 0);
				assert.equal(step.quotaRecovery, undefined);
				assert.equal(step.error, undefined);
				assert.equal(step.wait!.check.kind, "time");
				assert.equal(Date.parse(step.wait!.nextCheckAt) - h.now(), 45_000);
				assert.match(step.wait!.reason, /waiting for an account of pool "anthropic" \(project limit reached; queue position 2\)/);
				assert.equal(await h.engine.runOne(), undefined, "nothing runs before the retry time");
				h.advance(45_000);
			}
			assert.ok(h.logs.some((l) => new RegExp(`r1?0?\\.?${kind}: no account available yet in pool "anthropic" \\(project limit reached; queue position 2\\); \\w+ was not started and runs again at \\d\\d:\\d\\d \\(not counted as a failure\\)`).test(l)));
			const waits = h.journal().filter((e) => e.event === "account-wait");
			assert.equal(waits.length, 4);
			assert.deepEqual({ pool: waits[0].pool, reason: waits[0].reason, waitSec: waits[0].waitSec }, { pool: "anthropic", reason: "project limit reached; queue position 2", waitSec: 45 });
			assert.ok(!h.journal().some((e) => e.event === "quota-recovery-required" || e.event === "attempt-failed"));
			// The account is free now: the agent runs again and its result is accepted normally.
			h.answers.push(kind === "scout"
				? { summary: "read", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false }
				: kind === "train"
					? { summary: "launched", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" } }
					: { summary: "submitted", status: "scored", lb: 0.8 });
			await h.engine.runOne();
			assert.equal(h.calls, 5);
			assert.equal(h.step().status, kind === "train" ? "sleeping" : "done");
			assert.equal(h.step().retries, 0);
			if (kind === "train") assert.equal(h.step().wait!.check.kind, "kaggle-kernel");
		} finally {
			h.cleanup();
		}
	});
}

test("the pool-exhausted error still takes the quota-recovery path for train (gated, not a plain wait)", async () => {
	const h = await fixture("train");
	try {
		h.answers.push({ status: "failed", output: "", error: POOL_ERROR });
		await h.engine.runOne();
		assert.ok(h.step().quotaRecovery, "quota recovery gate kept");
		assert.ok(h.journal().some((e) => e.event === "pool-wait"));
		assert.ok(!h.journal().some((e) => e.event === "account-wait"));
	} finally {
		h.cleanup();
	}
});

// ---- reports --------------------------------------------------------------------------------------------

const LAUNCH_CMD = { summary: "pushed fold 0-4", status: "launched", location: "ssh", check: { kind: "command", command: "./status.sh" }, checkEverySec: 600, deadline: "2026-12-02T00:00:00Z" };

test("reports: start when launched, progress at each check (command report lines), final on complete; no model involved", async () => {
	let out = "epoch 3/10 loss 0.412 auc 0.801\nETA 1h10m\nrunning\n";
	const h = await fixture("train", async () => ({ code: 0, stdout: out, stderr: "" }));
	try {
		h.answers.push(LAUNCH_CMD);
		await h.engine.runOne();
		assert.equal(h.reports.length, 1);
		const start = h.reports[0]!;
		assert.equal(start.meta.kind, "start");
		assert.equal(start.meta.status, "launched");
		assert.match(start.text, /^🚀 Training started · r1\.train · Comp\nproposal proposal01 · on ssh\npushed fold 0-4\ncheck: command `\.\/status\.sh` · every 10m00s\nnext check \d\d:\d\d · deadline 2026-12-02 00:00 · started \d\d:\d\d$/);
		const calls = h.calls;
		h.advance(600_000);
		await h.engine.runOne();
		assert.equal(h.reports.length, 2);
		assert.equal(h.reports[1]!.meta.kind, "progress");
		assert.match(h.reports[1]!.text, /^⏳ Training progress · r1\.train · Comp\nstatus running · running for 10m00s · next check \d\d:\d\d\nepoch 3\/10 loss 0\.412 auc 0\.801\nETA 1h10m$/);
		out = "epoch 10/10 loss 0.3 auc 0.83\ncomplete\n";
		h.advance(600_000);
		await h.engine.runOne(); // check says complete → collect is created and runs (fake agent)
		const final = h.reports.find((r) => r.meta.kind === "final")!;
		assert.match(final.text, /^✅ Training finished · r1\.train · Comp\nstatus complete · ran 20m00s · next: collect the results\nepoch 10\/10 loss 0\.3 auc 0\.83$/);
		assert.equal(h.engine.state!.steps.find((s) => s.kind === "collect")!.input.trainKey, "r1.train");
		assert.equal(h.calls, calls + 1, "only the collect agent ran; reports cost no agent run");
	} finally {
		h.cleanup();
	}
});

test("reports: failed training gives a final FAILED report; built-in kaggle/ssh checks format their own lines", async () => {
	let kernel = "running";
	const h = await fixture("train", async () => ({ code: 0, stdout: `me/r1 has status "${kernel}"`, stderr: "" }));
	try {
		h.answers.push({ summary: "pushed", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/r1" }, checkEverySec: 300 });
		await h.engine.runOne();
		assert.match(h.reports[0]!.text, /check: kaggle-kernel me\/r1 · every 5m00s/);
		h.advance(300_000);
		await h.engine.tick();
		assert.match(h.reports[1]!.text, /\nkaggle: me\/r1 has status "running"$/);
		kernel = "error";
		h.advance(300_000);
		await h.engine.tick();
		assert.match(h.reports[2]!.text, /^❌ Training FAILED · r1\.train · Comp\nstatus failed · ran 10m00s · next: collect the logs, then a fix\nkaggle: me\/r1 has status "error"$/);
		assert.equal(h.reports[2]!.meta.kind, "final");
		assert.deepEqual(checkerLines({ kind: "ssh-file", host: "gpu1", done: "/runs/r1/DONE" }, { state: "running" }), ["gpu1: /runs/r1/DONE not there yet"]);
		assert.deepEqual(checkerLines({ kind: "ssh-file", host: "gpu1", done: "/d", failed: "/f" }, { state: "failed" }), ["gpu1: /f exists"]);
		assert.equal(describeCheck({ kind: "kaggle-kernel", slug: "me/r1", token: "kaggle_training_token1" }), "kaggle-kernel me/r1 (key kaggle_training_token1)");
	} finally {
		h.cleanup();
	}
});

test("reports: /run report-every throttles progress (start and final always); off disables progress only", async () => {
	let out = "running\n";
	const h = await fixture("train", async () => ({ code: 0, stdout: out, stderr: "" }));
	try {
		assert.match(h.engine.setReportEvery("30m"), /at most every 30m/);
		h.answers.push(LAUNCH_CMD);
		await h.engine.runOne();
		for (let i = 0; i < 6; i++) {
			h.advance(600_000);
			await h.engine.tick();
		}
		assert.deepEqual(h.reports.map((r) => r.meta.kind), ["start", "progress", "progress"], "6 checks every 10m, reports every 30m");
		assert.match(h.engine.status(), /Training reports in the chat: at most every 30m \(\/run report-every/);
		h.engine.setReportEvery("off");
		for (let i = 0; i < 4; i++) {
			h.advance(600_000);
			await h.engine.tick();
		}
		assert.equal(h.reports.length, 3);
		out = "complete\n";
		h.advance(600_000);
		await h.engine.tick();
		assert.deepEqual(h.reports.map((r) => r.meta.kind), ["start", "progress", "progress", "final"]);
		h.engine.setReportEvery("default");
		assert.equal(loadConfig(join(h.dir, ".pi", "competition", "workflow.json")).config.reportEverySec, undefined);
	} finally {
		h.cleanup();
	}
});

test("reports: a failing report callback (stale ctx) never affects the workflow", async () => {
	const h = await fixture("train", async () => ({ code: 0, stdout: "complete\n", stderr: "" }), () => { throw new Error("This extension ctx is stale"); });
	try {
		h.answers.push(LAUNCH_CMD);
		await h.engine.runOne();
		assert.equal(h.step().status, "sleeping");
		h.advance(600_000);
		await h.engine.tick();
		assert.equal(h.step().status, "done");
		assert.ok(h.engine.state!.steps.some((s) => s.kind === "collect"));
		assert.ok(h.logs.some((l) => /could not post the start report of r1\.train: This extension ctx is stale/.test(l)));
		assert.ok(h.logs.some((l) => /could not post the final report/.test(l)));
	} finally {
		h.cleanup();
	}
});

test("command check: report lines before the status line, redacted and bounded", async () => {
	const secret = "KGAT_abcdef1234567890";
	const dir = mkdtempSync(join(tmpdir(), "competition-report-"));
	try {
		writeFileSync(join(dir, ".env"), "kaggle_training_token1=supersecretvalue99\nOTHER=plainvalue123\n");
		const out = `\u001b[32mepoch 2\u001b[0m loss 0.5\nusing supersecretvalue99 and ${secret}\nKAGGLE_API_TOKEN=abc12345678\n{"username":"me","key":"0123456789abcdef"}\nOTHER=plainvalue123\nrunning\n`;
		const r = await runCheck({ kind: "command", command: "x" }, async () => ({ code: 0, stdout: out, stderr: "" }), { cwd: dir });
		assert.equal(r.state, "running");
		assert.equal((r as { report?: string }).report, 'epoch 2 loss 0.5\nusing *** and KGAT_***\nKAGGLE_API_TOKEN=***\n{"username":"me","key":"***"}\nOTHER=plainvalue123');
		const bare = await runCheck({ kind: "command", command: "x" }, async () => ({ code: 0, stdout: "running\n", stderr: "" }), { cwd: dir });
		assert.deepEqual(bare, { state: "running" }, "only a status line: no report");
		const many = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
		const lines = commandReport(`${many}\ncomplete`, [])!.split("\n");
		assert.equal(lines.length, REPORT_MAX_LINES);
		assert.equal(lines.at(-1), "line 49", "the newest lines are kept");
		const wide = commandReport(`${"x".repeat(5000)}\ny\nrunning`, [])!;
		assert.ok(Buffer.byteLength(wide) <= REPORT_MAX_BYTES);
		assert.equal(redactSecrets("my_token=abc and value", []), "my_token=*** and value");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("report-every: durations, off, default; written into workflow.json keeping other keys", () => {
	assert.equal(parseDuration("30m"), 1800);
	assert.equal(parseDuration("2h"), 7200);
	assert.equal(parseDuration("1h30m"), 5400);
	assert.equal(parseDuration("90"), 90);
	assert.equal(parseDuration("soon"), undefined);
	const dir = mkdtempSync(join(tmpdir(), "competition-cfg-"));
	try {
		const path = join(dir, "workflow.json");
		writeFileSync(path, JSON.stringify({ debateTurns: 3 }));
		assert.equal(setReportEvery(path, "2h"), 7200);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { debateTurns: 3, reportEverySec: 7200 });
		assert.equal(setReportEvery(path, "off"), "off");
		assert.equal(loadConfig(path).config.reportEverySec, "off");
		assert.equal(setReportEvery(path, "default"), null);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { debateTurns: 3 });
		assert.throws(() => setReportEvery(path, "10s"), /from 1m to 7d/);
		assert.throws(() => setReportEvery(path, "often"), /usage/);
		writeFileSync(path, JSON.stringify({ reportEverySec: null }));
		assert.deepEqual(loadConfig(path), { config: loadConfig(join(dir, "none.json")).config, problems: [] });
		writeFileSync(path, JSON.stringify({ reportEverySec: 5 }));
		assert.match(loadConfig(path).problems.join(), /reportEverySec must be/);
		assert.equal(reportEveryText(undefined), "at every check");
		assert.equal(reportEveryText(5400), "at most every 1h30m");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("context filter: report messages are removed before a model request, everything else is kept", () => {
	// The shape of Pi's context event: { type: "context", messages: AgentMessage[] }; custom messages have role "custom".
	const event = {
		type: "context" as const,
		messages: [
			{ role: "user", content: "hi", timestamp: 1 },
			{ role: "custom", customType: REPORT_TYPE, content: "⏳ Training progress", display: true, timestamp: 2 },
			{ role: "assistant", content: [], timestamp: 3 },
			{ role: "custom", customType: "other-extension", content: "keep", display: true, timestamp: 4 },
		],
	};
	const kept = withoutReports(event.messages)!;
	assert.deepEqual(kept.map((m) => m.timestamp), [1, 3, 4]);
	assert.equal(withoutReports(kept), undefined, "nothing to remove: no change returned");
});

// ---- review fixes -----------------------------------------------------------------------------------

test("redaction: environment values with secret-like names (WANDB_API_KEY, *_PASSWORD) printed alone; sk-/sk-ant-/KGAT_ shapes", async () => {
	const env = { WANDB_API_KEY: "wandbkey0123456789abcdef", DB_PASSWORD: "hunter2hunter2", KAGGLE_CLI: "C:/tools/kaggle.exe", HOME_TOKEN_DIR: "x", PATH: "/usr/bin" };
	const secrets = knownSecrets(undefined, env);
	assert.ok(secrets.includes("wandbkey0123456789abcdef") && secrets.includes("hunter2hunter2"));
	assert.ok(!secrets.includes("C:/tools/kaggle.exe"), "a tool path is not a secret");
	const out = ["epoch 1", "wandbkey0123456789abcdef", "hunter2hunter2", "sk-ant-api03-abcdefghij_KLMNOP", "sk-proj-abcdefghijklmnopqrstu", "KGAT_0123abcd", "running"].join("\n");
	assert.equal(commandReport(out, secrets), ["epoch 1", "***", "***", "sk-ant-***", "sk-***", "KGAT_***"].join("\n"));
	// Through runCheck with Pi's own environment.
	const saved = { WANDB_API_KEY: process.env.WANDB_API_KEY, DB_PASSWORD: process.env.DB_PASSWORD };
	Object.assign(process.env, { WANDB_API_KEY: env.WANDB_API_KEY, DB_PASSWORD: env.DB_PASSWORD });
	try {
		const r = await runCheck({ kind: "command", command: "x" }, async () => ({ code: 0, stdout: "wandbkey0123456789abcdef\nhunter2hunter2\nrunning\n", stderr: "" }));
		assert.equal((r as { report?: string }).report, "***\n***");
	} finally {
		for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	}
	assert.equal(redactSecrets("short sk-abc stays", []), "short sk-abc stays", "short words are not keys");
});

test("/run report-every never overwrites a broken or non-object workflow.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-cfg-broken-"));
	try {
		const path = join(dir, "workflow.json");
		for (const text of ["{ \"debateTurns\": 3, ", "[1,2]", "null", "\"text\""]) {
			writeFileSync(path, text);
			assert.throws(() => setReportEvery(path, "30m"), /fix \.pi\/competition\/workflow\.json first/);
			assert.equal(readFileSync(path, "utf8"), text, "left as it was");
		}
		rmSync(path);
		assert.equal(setReportEvery(path, "30m"), 1800, "a missing file starts from the defaults");
		assert.equal(JSON.parse(readFileSync(path, "utf8")).maxStepRetries, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a report builder that throws never keeps a training from finishing (start, progress, final)", async () => {
	let out = "running\n";
	const h = await fixture("train", async () => ({ code: 0, stdout: out, stderr: "" }));
	const original = { ...reportFormat };
	reportFormat.start = () => { throw new Error("bad start data"); };
	reportFormat.progress = () => { throw new Error("bad progress data"); };
	try {
		h.answers.push(LAUNCH_CMD);
		await h.engine.runOne();
		assert.equal(h.step().status, "sleeping");
		h.advance(600_000);
		await h.engine.tick();
		assert.equal(h.step().status, "sleeping");
		out = "complete\n";
		h.advance(600_000);
		await h.engine.tick();
		assert.equal(h.step().status, "done", "the final report's failure does not prevent done");
		assert.ok(h.engine.state!.steps.some((s) => s.kind === "collect"));
		assert.equal(h.reports.length, 0);
		assert.ok(h.logs.some((l) => /could not post the start report of r1\.train: bad start data/.test(l)));
		assert.ok(h.logs.some((l) => /could not post the progress report of r1\.train: bad progress data/.test(l)));
		assert.ok(h.logs.some((l) => /could not post the final report of r1\.train: bad progress data/.test(l)));
	} finally {
		Object.assign(reportFormat, original);
		h.cleanup();
	}
});
