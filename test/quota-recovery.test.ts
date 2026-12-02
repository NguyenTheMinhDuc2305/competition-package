import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Engine, type AgentRun } from "../src/workflow/engine.ts";
import type { CheckSpec, Step } from "../src/engine/types.ts";

const QUOTA = 'quota exceeded or unavailable on every account of pool "test" (a: rate_limit (429), usable again in 1m)';
const DONE: AgentRun = { status: "done", output: "ok" };
const FAILED: AgentRun = { status: "failed", output: "", error: QUOTA };
const launched = { summary: "original job", status: "launched", location: "kaggle", check: { kind: "kaggle-kernel", slug: "me/original", token: "ORIGINAL_KEY" }, remoteResources: ["me/original"] };
const submitted = { summary: "original submission", status: "submitted", check: { kind: "kaggle-submission", competition: "comp", key: "comp-r1-a1", token: "ORIGINAL_KEY" } };

async function fixture(kind: "train" | "submit") {
	const dir = mkdtempSync(join(tmpdir(), "competition-quota-"));
	let now = Date.parse("2026-12-01T00:00:00Z");
	let engine: Engine;
	let calls = 0;
	let checks = 0;
	let checkAction = async () => ({ code: 0, stdout: "running", stderr: "" });
	const tasks: string[] = [];
	let action: (step: Step, task: string) => AgentRun | Promise<AgentRun> = () => FAILED;
	const make = () => new Engine({
		projectDir: dir, pid: 4242, isAlive: () => true, now: () => new Date(now),
		exec: async () => { checks++; return checkAction(); },
		runAgent: async (agent, task) => {
			calls++;
			tasks.push(task);
			assert.equal(agent, kind === "train" ? "trainer" : "submitter");
			return action(engine.step(`r1.${kind}`)!, task);
		},
	});
	engine = make();
	await engine.start({ name: "Comp", platform: "kaggle", slug: "comp", adopt: false });
	const step: Step = { key: `r1.${kind}`, kind, agent: kind === "train" ? "trainer" : "submitter", round: 1, input: { key: "comp-r1-a1", location: "kaggle", attempt: 1 }, status: "pending", createdAt: new Date(now).toISOString(), retries: 0 };
	engine.state!.steps = [step];
	engine.state!.round = 1;
	engine.store.save(engine.state!, "fixture");
	const result = kind === "train" ? launched : submitted;
	const path = engine.store.resultPath(step);
	const evidenceDir = engine.store.path("results", "unconfirmed", step.key);
	return {
		dir, result, path, evidenceDir, tasks,
		get engine() { return engine; },
		get step() { return engine.step(step.key)!; },
		get calls() { return calls; },
		get checks() { return checks; },
		setAction(fn: typeof action) { action = fn; },
		setCheck(fn: typeof checkAction) { checkAction = fn; },
		write(value: Record<string, unknown> = result) { writeFileSync(path, JSON.stringify(value)); },
		confirm(s: Step, value: Record<string, unknown> = result) {
			writeFileSync(path, JSON.stringify({ ...value, quotaRecoveryToken: s.quotaRecovery!.confirmationToken, quotaRecoveryEvidence: "Queried original account and job/submission id; existing attempt found, no new launch/upload" }));
		},
		reopen() { engine = make(); return engine; },
		advance(ms = 91_000) { now += ms; },
		cleanup() { rmSync(dir, { recursive: true, force: true }); },
	};
}

for (const kind of ["train", "submit"] as const) {
	test(`${kind}: quota preserves valid UNCONFIRMED evidence, waits without model, confirms same job without duplicates`, async () => {
		const h = await fixture(kind);
		let launches = 0;
		try {
			h.setAction(() => { launches++; h.write(); return FAILED; });
			await h.engine.runOne();
			assert.equal(h.step.status, "sleeping");
			assert.equal(h.step.wait!.check.kind, "time");
			assert.equal(h.step.retries, 0);
			assert.ok(h.step.quotaRecovery);
			assert.equal(h.step.result, undefined);
			assert.equal(existsSync(h.path), false);
			const files = readdirSync(h.evidenceDir);
			assert.match(readFileSync(join(h.evidenceDir, "README.md"), "utf8"), /UNCONFIRMED/);
			assert.deepEqual(JSON.parse(readFileSync(join(h.evidenceDir, files.find(f => f.endsWith(".json"))!), "utf8")), h.result);
			h.reopen();
			assert.equal(await h.engine.runOne(), undefined);
			assert.equal(h.calls, 1);
			assert.equal(h.checks, 0);
			// Even a result appearing while asleep cannot be accepted on wake.
			h.write();
			h.advance();
			h.setAction((s, task) => {
				assert.match(task, /same persistent agent session/);
				assert.match(task, /state\.json.*journal\.jsonl.*prior session.*handoff/);
				assert.match(task, /results\/unconfirmed\/r1\./);
				assert.match(task, /ORIGINAL Kaggle.*SSH.*platform submission history/);
				assert.match(task, /Only launch\/upload anew after establishing.*did NOT happen/);
				assert.match(task, /status needs_user/);
				assert.ok(task.includes(`"quotaRecoveryToken": "${s.quotaRecovery!.confirmationToken}"`));
				assert.match(task, /quotaRecoveryEvidence/);
				assert.equal(existsSync(h.path), false);
				h.confirm(s);
				return DONE;
			});
			await h.engine.runOne();
			assert.equal(h.step.quotaRecovery, undefined);
			assert.equal(launches, 1);
			assert.equal(h.calls, 2);
			assert.equal(h.step.status, kind === "train" ? "sleeping" : "done");
			assert.equal(h.step.result!.status, kind === "train" ? "launched" : "submitted");
			assert.equal(h.engine.state!.steps.filter(s => s.kind === "report").length, kind === "submit" ? 1 : 0);
		} finally { h.cleanup(); }
	});

	test(`${kind}: repeated quota, missing result, stale token, failed/aborted confirmation cannot advance`, async () => {
		const h = await fixture(kind);
		try {
			await h.engine.runOne(); // quota with NO result: still must query original side effects
			assert.ok(h.step.quotaRecovery);
			let oldToken: string | undefined;
			for (let i = 0; i < 3; i++) {
				h.advance();
				h.setAction(s => { oldToken = s.quotaRecovery!.confirmationToken; h.confirm(s); return FAILED; });
				await h.engine.runOne();
				assert.equal(h.step.retries, 0);
				assert.equal(h.step.wait!.check.kind, "time");
			}
			assert.equal(readdirSync(h.evidenceDir).filter(f => f.endsWith(".json")).length, 3);
			for (const mode of ["missing", "invalid", "old-result", "old-token", "failed", "aborted"] as const) {
				h.engine.retry(h.step.key);
				h.setAction(s => {
					if (mode === "invalid") h.confirm(s, { summary: "not a valid result" });
					if (mode === "old-result") h.write();
					if (mode === "old-token") h.write({ ...h.result, quotaRecoveryToken: oldToken, quotaRecoveryEvidence: "old query" });
					if (mode === "failed" || mode === "aborted") h.confirm(s);
					return mode === "failed" ? { ...FAILED, error: "model failure" } : mode === "aborted" ? { status: "aborted", output: "" } : DONE;
				});
				await h.engine.runOne();
				assert.ok(h.step.quotaRecovery, mode);
				assert.equal(h.step.status, "sleeping", mode);
				assert.equal(h.engine.state!.steps.length, 1);
				assert.equal(h.step.result, undefined);
			}
		} finally { h.cleanup(); }
	});

	test(`${kind}: crash before evidence move or after fresh write never autoaccepts; stop/retry and busy preserve gate`, async () => {
		const h = await fixture(kind);
		try {
			h.setAction(() => { h.write(); return FAILED; });
			// Crash between saving the gate/timer and archiving canonical evidence.
			h.engine.store.preserveUnconfirmed = () => { throw new Error("simulated crash"); };
			await assert.rejects(h.engine.runOne(), /simulated crash/);
			h.reopen();
			assert.ok(h.step.quotaRecovery);
			assert.equal(await h.engine.runOne(), undefined, "saved cooldown survives crash");
			assert.equal(existsSync(h.path), false);
			h.advance();
			h.engine.stop();
			h.reopen();
			h.engine.prepareStep();
			h.engine.retry(h.step.key);
			assert.ok(h.step.quotaRecovery);
			// A run writes a fresh result but dies before the engine records success.
			h.setAction(s => { h.confirm(s); h.engine.dispose(); return DONE; });
			await h.engine.runOne();
			h.reopen();
			assert.equal(h.step.status, "running");
			assert.ok(existsSync(h.path));
			h.setAction(() => ({ ...FAILED, error: 'agent "trainer" is already running (process 999)' }));
			await h.engine.runOne();
			assert.ok(h.step.agentBusy);
			assert.equal(h.step.result, undefined);
			h.write(); // busy run's result must not bypass confirmation either
			h.advance(121_000);
			h.setAction(s => { h.confirm(s); return DONE; });
			await h.engine.runOne();
			assert.equal(h.step.quotaRecovery, undefined);
			assert.equal(h.calls, 4);
		} finally { h.cleanup(); }
	});

	test(`${kind}: crash before quota was recorded still requires fresh confirmation, not a valid file`, async () => {
		const h = await fixture(kind);
		try {
			h.step.status = "running";
			h.engine.store.save(h.engine.state!, "running");
			h.write(); // agent wrote it, then failed quota; process died before recording failure
			h.reopen();
			h.setAction(s => {
				assert.ok(s.quotaRecovery);
				assert.equal(existsSync(h.path), false);
				h.confirm(s);
				return DONE;
			});
			await h.engine.runOne();
			assert.equal(h.calls, 1, "must call the persistent agent, never just recover the file");
			assert.equal(h.step.quotaRecovery, undefined);
		} finally { h.cleanup(); }
	});

	test(`${kind}: user abort after writing fresh confirmation leaves evidence and gate across restart`, async () => {
		const h = await fixture(kind);
		try {
			await h.engine.runOne();
			h.advance();
			h.setAction(s => { h.confirm(s); assert.equal(h.engine.abortCurrent(), true); return DONE; });
			await h.engine.runOne();
			assert.equal(h.step.status, "pending");
			assert.ok(h.step.quotaRecovery);
			h.reopen();
			h.setAction(() => DONE); // no newly written confirmation
			await h.engine.runOne();
			assert.equal(h.step.result, undefined);
			assert.ok(h.step.quotaRecovery);
			assert.equal(h.engine.state!.steps.length, 1);
		} finally { h.cleanup(); }
	});

	test(`${kind}: unresolved -> needs_user; done/recheck/skip cannot bypass confirmation`, async () => {
		const h = await fixture(kind);
		try {
			await h.engine.runOne();
			assert.throws(() => h.engine.recheck(h.step.key, { kind: "command", command: "echo complete" }), /requires agent confirmation/);
			h.engine.userDone(h.step.key);
			assert.equal(h.step.status, "pending", "done must not collect unconfirmed training");
			assert.equal(h.engine.state!.steps.length, 1);
			h.setAction(s => { h.confirm(s, { summary: "unknown", status: "needs_user", location: "kaggle", message: "Original account history inaccessible; restore access" }); return DONE; });
			await h.engine.runOne();
			assert.equal(h.step.status, "waiting_user");
			assert.ok(h.step.quotaRecovery);
			if (kind === "submit") assert.throws(() => h.engine.skipSubmission(h.step.key, "skip"), /requires agent confirmation/);
			h.engine.userDone(h.step.key);
			h.setAction(s => { h.confirm(s); return DONE; });
			await h.engine.runOne();
			assert.equal(h.step.quotaRecovery, undefined);
		} finally { h.cleanup(); }
	});

	test(`${kind}: legacy quota failure parked with the user migrates before done or automatic resume`, async () => {
		for (const userDone of [false, true]) {
			const h = await fixture(kind);
			try {
				h.step.status = "waiting_user";
				h.step.retries = 3;
				h.step.error = QUOTA;
				h.step.userAction = `failed 3 times: ${QUOTA}. Fix the cause, then /run retry ${h.step.key}`;
				h.engine.store.save(h.engine.state!, "old-version");
				h.write();
				h.reopen();
				if (userDone) h.engine.userDone(h.step.key);
				h.setAction(s => { assert.ok(s.quotaRecovery); h.confirm(s); return DONE; });
				await h.engine.runOne();
				assert.equal(h.calls, 1);
				assert.equal(h.step.quotaRecovery, undefined);
				assert.equal(h.engine.state!.steps.filter(s => s.kind === "collect").length, 0);
			} finally { h.cleanup(); }
		}
	});

	test(`${kind}: old pool wait migration keeps timer, canonical and .stale evidence; explicit retry also migrates`, async () => {
		for (const retry of [false, true]) {
			const h = await fixture(kind);
			try {
				h.step.status = "sleeping";
				h.step.error = QUOTA;
				h.step.wait = { reason: 'every account of pool "test" is at its limit', check: { kind: "time" }, checkEverySec: 90, nextCheckAt: "2026-12-01T00:01:30Z" };
				h.engine.store.save(h.engine.state!, "old-version");
				h.write();
				writeFileSync(`${h.path}.123.stale`, JSON.stringify(h.result));
				h.reopen();
				if (retry) h.engine.retry(h.step.key);
				else {
					assert.equal(await h.engine.runOne(), undefined);
					assert.equal(h.calls, 0);
					h.advance();
				}
				assert.ok(h.step.quotaRecovery);
				assert.equal(readdirSync(h.evidenceDir).filter(f => f !== "README.md").length, 2);
				h.setAction(s => { h.confirm(s); return DONE; });
				await h.engine.runOne();
				assert.equal(h.step.quotaRecovery, undefined);
			} finally { h.cleanup(); }
		}
	});
}

function peer(dir: string) {
	return new Engine({ projectDir: dir, pid: 5151, isAlive: () => false,
		runAgent: async () => { throw new Error("unexpected peer agent"); },
		exec: async () => { throw new Error("unexpected peer check"); },
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}

for (const kind of ["train", "submit"] as const) for (const mutation of ["done", "retry", "recheck", "autoloop", "stop", "prepare"] as const) {
	test(`stale window ${mutation} reloads the authoritative ${kind} recovery gate under its acquired lock`, async () => {
		const h = await fixture(kind);
		try {
			h.step.status = "sleeping";
			h.step.wait = { reason: "training", check: { kind: "command", command: "echo complete" }, checkEverySec: 60, nextCheckAt: "2026-12-01T00:01:00Z" };
			h.engine.store.save(h.engine.state!, "before-quota");
			const b = peer(h.dir); // B sees a normal training wait before A records quota
			assert.equal(b.step(h.step.key)!.quotaRecovery, undefined);
			h.step.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
			h.step.error = QUOTA;
			h.step.wait.check = { kind: "time" };
			h.engine.store.save(h.engine.state!, "quota-recorded-by-A");
			h.write();
			if (mutation === "done") b.userDone(h.step.key);
			if (mutation === "retry") b.retry(h.step.key);
			if (mutation === "recheck") assert.throws(() => b.recheck(h.step.key, { kind: "command", command: "echo complete" }), /requires agent confirmation/);
			if (mutation === "autoloop") b.setAutoloop(true);
			if (mutation === "stop") b.stop();
			if (mutation === "prepare") b.prepareStep();
			const saved = b.store.load()!;
			assert.ok(saved.steps[0]!.quotaRecovery);
			assert.notEqual(saved.steps[0]!.status, "done");
			assert.equal(saved.steps.length, 1, "no collect from stale state");
			assert.ok(b.step(h.step.key)!.quotaRecovery);
		} finally { h.cleanup(); }
	});
}

test("stale start/skip cannot overwrite an active quota-interrupted workflow", async () => {
	const h = await fixture("submit");
	try {
		h.step.status = "waiting_user";
		h.step.input.reviewKey = "r1.review";
		h.engine.state!.steps.unshift({ key: "r1.review", kind: "review", agent: "reviewer", round: 1, input: {}, status: "done", retries: 0, createdAt: "2026-12-01T00:00:00Z", result: { verdict: "pass", summary: "reviewed" } });
		h.engine.state!.status = "stopped";
		h.engine.store.save(h.engine.state!, "stopped-before-quota");
		const b = peer(h.dir);
		h.engine.state!.status = "active";
		h.step.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
		h.engine.store.save(h.engine.state!, "quota-recorded-by-A");
		const before = readFileSync(h.engine.store.statePath, "utf8");
		await assert.rejects(b.start({ name: "replacement", platform: "other", adopt: false }), /already running/);
		assert.throws(() => b.skipSubmission(h.step.key, "skip"), /requires agent confirmation/);
		assert.equal(readFileSync(h.engine.store.statePath, "utf8"), before);
	} finally { h.cleanup(); }
});

for (const mutation of ["done", "retry", "recheck"] as const) {
	test(`stale window ${mutation} cannot overwrite training already completed by the owner`, async () => {
		const h = await fixture("train");
		try {
			h.step.status = "waiting_user";
			h.engine.store.save(h.engine.state!, "waiting");
			const b = peer(h.dir);
			h.step.status = "done";
			h.step.result = { status: "completed", location: "colab", summary: "verified" };
			h.engine.store.save(h.engine.state!, "completed-by-A");
			const before = readFileSync(h.engine.store.statePath, "utf8");
			assert.throws(() => mutation === "done" ? b.userDone(h.step.key) : mutation === "retry" ? b.retry(h.step.key) : b.recheck(h.step.key, { kind: "command", command: "echo complete" }), /done/);
			assert.equal(readFileSync(h.engine.store.statePath, "utf8"), before);
		} finally { h.cleanup(); }
	});
}

for (const check of [
	{ kind: "command", command: "echo complete" },
	{ kind: "kaggle-kernel", slug: "me/original", token: "ORIGINAL_KEY" },
	{ kind: "ssh-file", host: "original-host", done: "/original/DONE" },
] satisfies CheckSpec[]) {
	for (const existingGate of [false, true]) {
		test(`legacy ${check.kind} wait with ${existingGate ? "gate" : "quota error"} becomes confirmation timer, never collection`, async () => {
			const h = await fixture("train");
			try {
				h.step.status = "sleeping";
				if (existingGate) h.step.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
				else h.step.error = QUOTA;
				h.step.wait = { reason: "training", check, checkEverySec: 600, nextCheckAt: "2026-12-01T00:00:00Z" };
				h.step.result = { ...launched, check };
				const oldWait = structuredClone(h.step.wait);
				h.engine.store.save(h.engine.state!, "legacy-external-wait");
				h.write(h.step.result);
				h.setCheck(async () => ({ code: 0, stdout: "complete", stderr: "" }));
				await h.engine.tick();
				assert.equal(h.checks, 0, "unconfirmed external checker must never run");
				assert.equal(h.calls, 0);
				assert.equal(h.engine.state!.steps.length, 1);
				assert.deepEqual(h.step.quotaRecovery!.previousWait, oldWait);
				assert.deepEqual(JSON.parse(readFileSync(join(h.evidenceDir, "wait.json"), "utf8")), oldWait);
				assert.equal(existsSync(h.path), false);
				assert.equal(h.step.status, existingGate ? "pending" : "sleeping");
				if (!existingGate) assert.equal(h.step.wait!.check.kind, "time");
				h.reopen();
				h.advance();
				h.setAction(s => { h.confirm(s, { ...launched, check }); return DONE; });
				await h.engine.runOne();
				assert.equal(h.calls, 1);
				assert.equal(h.step.quotaRecovery, undefined);
				assert.deepEqual(h.step.wait!.check, check);
				assert.equal(h.engine.state!.steps.length, 1);
			} finally { h.cleanup(); }
		});
	}
}

for (const outcome of ["complete", "failed"] as const) test(`in-flight ${outcome} check cannot bypass a recovery gate, and idle mutations/reloads cannot replace its snapshot`, async () => {
	const h = await fixture("train");
	try {
		h.step.status = "sleeping";
		h.step.wait = { reason: "training", check: { kind: "command", command: "echo complete" }, checkEverySec: 60, nextCheckAt: "2026-12-01T00:00:00Z" };
		h.engine.store.save(h.engine.state!, "waiting");
		const started = deferred<void>();
		const finish = deferred<{ code: number; stdout: string; stderr: string }>();
		h.setCheck(() => { started.resolve(); return finish.promise; });
		const tick = h.engine.tick();
		await started.promise;
		const snapshot = h.engine.state;
		for (const mutate of [
			() => h.engine.userDone(h.step.key), () => h.engine.retry(h.step.key),
			() => h.engine.recheck(h.step.key), () => h.engine.stop(),
			() => h.engine.setAutoloop(true), () => h.engine.prepareStep(),
			() => h.engine.skipSubmission(h.step.key, "skip"),
		]) assert.throws(mutate, /workflow check is running/);
		h.engine.reload();
		assert.equal(h.engine.state, snapshot);
		assert.equal(await h.engine.runOne(), undefined);
		await h.engine.tick();
		assert.equal(h.checks, 1, "no concurrent tick");
		// Fault injection: a gate appears after pre-check migration, before #onCheck.
		h.step.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
		h.engine.store.save(h.engine.state!, "gate-during-check");
		finish.resolve({ code: 0, stdout: outcome, stderr: "" });
		await tick;
		assert.equal(h.step.status, "pending");
		assert.equal(h.step.quotaRecovery!.previousWait!.check.kind, "command");
		assert.ok(existsSync(join(h.evidenceDir, "wait.json")));
		assert.ok(h.step.quotaRecovery);
		assert.equal(h.engine.state!.steps.length, 1);
	} finally { h.cleanup(); }
});

for (const kind of ["train", "submit"] as const) for (const status of ["done", "failed", "aborted"] as const) {
	test(`old owner's ${status} ${kind} agent reply after takeover cannot accept/archive the new owner's canonical result`, async () => {
		const h = await fixture(kind);
		try {
			await h.engine.runOne(); // establish recovery gate
			h.advance();
			const started = deferred<void>();
			const finish = deferred<AgentRun>();
			h.setAction(s => { h.confirm(s); started.resolve(); return finish.promise; });
			const running = h.engine.runOne();
			await started.promise;
			assert.throws(() => h.engine.userDone(h.step.key), /step is running/);
			assert.throws(() => h.engine.retry(h.step.key), /step is running/);
			const b = peer(h.dir);
			b.lock();
			h.write({ summary: "new owner's canonical result", status: "completed", location: "kaggle" });
			b.store.save(b.state!, "new-owner");
			const state = readFileSync(b.store.statePath, "utf8");
			const journal = readFileSync(b.store.path("journal.jsonl"), "utf8");
			const result = readFileSync(h.path, "utf8");
			const evidence = readdirSync(h.evidenceDir);
			if (status === "aborted") assert.equal(h.engine.abortCurrent(), true);
			finish.resolve(status === "failed" ? FAILED : { status, output: "" });
			await assert.rejects(running, /lock was lost/);
			assert.equal(readFileSync(h.path, "utf8"), result);
			assert.equal(readFileSync(b.store.statePath, "utf8"), state);
			assert.equal(readFileSync(b.store.path("journal.jsonl"), "utf8"), journal);
			assert.deepEqual(readdirSync(h.evidenceDir), evidence);
		} finally { h.cleanup(); }
	});
}

test("stop/autoloop during an active confirmation retain its shared state and abort retains the gate", async () => {
	const h = await fixture("train");
	try {
		await h.engine.runOne();
		h.advance();
		const started = deferred<void>();
		const finish = deferred<AgentRun>();
		h.setAction(s => { h.confirm(s); started.resolve(); return finish.promise; });
		const running = h.engine.runOne();
		await started.promise;
		const snapshot = h.engine.state;
		h.engine.stop();
		h.engine.setAutoloop(false);
		assert.equal(h.engine.state, snapshot, "stop must not replace the active agent's state");
		assert.equal(h.engine.abortCurrent(), true);
		finish.resolve(DONE);
		await running;
		h.reopen();
		assert.equal(h.engine.state!.status, "stopped");
		assert.equal(h.step.status, "pending");
		assert.ok(h.step.quotaRecovery);
		h.engine.prepareStep();
		h.setAction(s => { h.confirm(s); return DONE; });
		await h.engine.runOne();
		assert.equal(h.step.quotaRecovery, undefined);
	} finally { h.cleanup(); }
});

test("old owner's completed checker after takeover cannot collect or move the new canonical result", async () => {
	const h = await fixture("train");
	try {
		h.step.status = "sleeping";
		h.step.wait = { reason: "training", check: { kind: "command", command: "echo complete" }, checkEverySec: 60, nextCheckAt: "2026-12-01T00:00:00Z" };
		h.engine.store.save(h.engine.state!, "waiting");
		const started = deferred<void>();
		const finish = deferred<{ code: number; stdout: string; stderr: string }>();
		h.setCheck(() => { started.resolve(); return finish.promise; });
		const ticking = h.engine.tick();
		await started.promise;
		const b = peer(h.dir);
		b.lock();
		b.step(h.step.key)!.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
		b.store.save(b.state!, "new-owner-quota");
		h.write();
		const state = readFileSync(b.store.statePath, "utf8");
		const journal = readFileSync(b.store.path("journal.jsonl"), "utf8");
		finish.resolve({ code: 0, stdout: "complete", stderr: "" });
		await assert.rejects(ticking, /lock was lost/);
		assert.equal(readFileSync(b.store.statePath, "utf8"), state);
		assert.equal(readFileSync(b.store.path("journal.jsonl"), "utf8"), journal);
		assert.equal(existsSync(h.path), true);
		assert.equal(h.engine.state!.steps.length, 1);
	} finally { h.cleanup(); }
});

test("result/evidence archiving is fenced by ownership AND the lock claim", async () => {
	const h = await fixture("train");
	try {
		h.step.quotaRecovery = { since: "2026-12-01T00:00:00Z" };
		h.engine.store.save(h.engine.state!, "gate");
		h.write();
		const claim = h.engine.store.path("lock.claim");
		mkdirSync(claim);
		try {
			assert.throws(() => h.engine.store.preserveUnconfirmed(h.step), /lock is being changed/);
			assert.throws(() => h.engine.store.staleResult(h.step), /lock is being changed/);
			assert.equal(existsSync(h.evidenceDir), false);
			assert.equal(existsSync(h.path), true);
		} finally { rmSync(claim, { recursive: true }); }
		const b = peer(h.dir);
		b.lock();
		for (const archive of [
			() => h.engine.store.preserveUnconfirmed(h.step),
			() => h.engine.store.staleResult(h.step),
			() => h.engine.store.staleResult({ ...h.step, quotaRecovery: undefined }),
		]) assert.throws(archive, /lock was lost/);
		assert.equal(existsSync(h.evidenceDir), false);
		assert.equal(existsSync(h.path), true);
		b.store.preserveUnconfirmed(b.step(h.step.key)!);
		assert.equal(existsSync(h.path), false);
		assert.ok(existsSync(h.evidenceDir));
	} finally { h.cleanup(); }
});

test("Colab quota recovery verifies local completion after userDone instead of repeating needs_user forever", async () => {
	const h = await fixture("train");
	try {
		h.step.input.location = "colab";
		h.engine.store.save(h.engine.state!, "colab");
		await h.engine.runOne();
		h.advance();
		h.setAction((s, task) => {
			assert.match(task, /Colab recovery: do NOT run training/);
			assert.match(task, /completed local outputs are verified.*status completed/);
			assert.match(task, /Otherwise return status needs_user/);
			assert.doesNotMatch(task, /Result: status needs_user with the message for the user/);
			h.confirm(s, { summary: "missing outputs", status: "needs_user", location: "colab", message: "Download outputs from the original notebook" });
			return DONE;
		});
		await h.engine.runOne();
		assert.equal(h.step.status, "waiting_user");
		assert.ok(h.step.quotaRecovery);
		const outputs = h.engine.store.path("runs", "r1");
		mkdirSync(outputs, { recursive: true });
		writeFileSync(join(outputs, "DONE"), "original notebook finished");
		writeFileSync(join(outputs, "metrics.json"), JSON.stringify({ cv: 0.8 }));
		h.engine.userDone(h.step.key);
		assert.equal(h.step.status, "pending");
		h.reopen();
		h.setAction((s, task) => {
			assert.match(task, /Never treat \/run done alone as proof/);
			assert.ok(existsSync(join(outputs, "DONE")));
			assert.equal(JSON.parse(readFileSync(join(outputs, "metrics.json"), "utf8")).cv, 0.8);
			h.confirm(s, { summary: "verified original local outputs", status: "completed", location: "colab" });
			return DONE;
		});
		await h.engine.runOne();
		assert.equal(h.step.status, "done");
		assert.equal(h.step.quotaRecovery, undefined);
		assert.equal(h.step.result!.status, "completed");
		assert.equal(h.engine.state!.steps.filter(s => s.kind === "collect").length, 1);
		assert.equal(h.calls, 3);
	} finally { h.cleanup(); }
});

test("quota without cooldown cannot accept a valid launched result", async () => {
	const h = await fixture("train");
	try {
		h.setAction(() => { h.write(); return { ...FAILED, error: 'quota exceeded or unavailable on every account of pool "test" (a: not logged in)' }; });
		await h.engine.runOne();
		assert.ok(h.step.quotaRecovery);
		assert.equal(h.step.retries, 1);
		assert.equal(h.step.wait!.check.kind, "time");
		assert.equal(h.step.result, undefined);
	} finally { h.cleanup(); }
});
