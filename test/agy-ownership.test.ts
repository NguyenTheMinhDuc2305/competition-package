import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_AGY_MODEL, runAgy } from "../src/engine/agy.ts";
import { RunStore } from "../src/engine/store.ts";
import { Engine, type AgentRunHooks } from "../src/workflow/engine.ts";

const approved = { summary: "ideas reviewed", verdicts: [{ proposal: "proposal01", verdict: "accepted" }] };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function agyStep(engine: Engine) {
	await engine.start({ name: "test", platform: "other", adopt: false });
	engine.state!.steps = [{ key: "r0.agy.t1", kind: "agy", agent: "agy", round: 0, input: { turn: 1, debate: "", agyEnabled: true, debateTurns: 3, expectedProposalIds: ["proposal01"] }, status: "pending", retries: 0, createdAt: new Date().toISOString() }];
	engine.store.save(engine.state!, "test-agy");
}

for (const outcome of ["success", "stale"] as const) test(`real runner cannot ${outcome === "success" ? "publish its session" : "tombstone a stale session"} after ownership takeover`, { timeout: 45_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-session-fence-"));
	const ready = join(dir, "ready");
	const release = join(dir, "release");
	const calls = join(dir, "calls");
	const cli = join(dir, "fake.mjs");
	const envelope = { event: "result", result: outcome === "success"
		? { status: "SUCCESS", response: JSON.stringify(approved), conversation_id: "old-owner-reply" }
		: { status: "ERROR", error: "conversation not found" } };
	writeFileSync(cli, `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) {}
appendFileSync(${JSON.stringify(calls)}, 'call\\n');
writeFileSync(${JSON.stringify(ready)}, 'ready');
while (!existsSync(${JSON.stringify(release)})) await new Promise(r => setTimeout(r, 10));
console.log(${JSON.stringify(JSON.stringify(envelope))});
`);
	const attemptedWrites: string[] = [];
	const engine = new Engine({ projectDir: dir, pid: 321, isAlive: () => true,
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		runAgent: async (_agent, task, signal, hooks) => {
			assert.ok(hooks?.writeSession, "engine supplies its original store writer");
			return runAgy({ projectDir: dir, task, signal, timeoutMs: 25_000, env: { ...process.env, AGY_CLI: cli },
				...{ writeSession: (text: string) => { attemptedWrites.push(text); hooks.writeSession!(text); } },
			});
		},
	});
	let running: Promise<unknown> | undefined;
	try {
		await agyStep(engine);
		engine.store.writeAgySession(JSON.stringify({ conversationId: "old-session", model: DEFAULT_AGY_MODEL, runs: 1, updatedAt: new Date().toISOString() }));
		running = engine.runOne().then(() => undefined, (error: unknown) => error);
		const until = Date.now() + 20_000;
		while (!existsSync(ready) && Date.now() < until) await delay(25);
		assert.ok(existsSync(ready), "fake CLI reached the barrier");
		const successor = new RunStore(dir, { pid: 999, isAlive: (pid) => pid === 999 });
		assert.equal(successor.acquire().ok, true);
		const session = JSON.stringify({ conversationId: "NEW_OWNER_SESSION", model: DEFAULT_AGY_MODEL, runs: 50, updatedAt: new Date().toISOString() });
		successor.writeAgySession(session);
		successor.writeResult(engine.state!.steps[0]!, { summary: "NEW_OWNER_CANONICAL" });
		writeFileSync(release, "go");
		assert.match(String(await running), /lock.*lost|closed/);
		assert.equal(attemptedWrites.length, 1, "both runner session write paths must use the hook");
		if (outcome === "stale") assert.equal(attemptedWrites[0], "null\n");
		assert.equal(readFileSync(successor.path("agy-session.json"), "utf8"), session);
		assert.match(readFileSync(successor.resultPath(engine.state!.steps[0]!), "utf8"), /NEW_OWNER_CANONICAL/);
		assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1, "failed tombstone fence must not start a replacement conversation");
	} finally {
		writeFileSync(release, "go");
		if (running) await running;
		engine.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("AGY session writer checks closed store, owner and lock claim for JSON AND tombstones", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-session-store-"));
	try {
		const store = new RunStore(dir, { pid: 321 });
		assert.equal(store.acquire().ok, true);
		store.writeAgySession("original");
		mkdirSync(store.path("lock.claim"));
		assert.throws(() => store.writeAgySession("null\n"), /lock/);
		assert.equal(readFileSync(store.path("agy-session.json"), "utf8"), "original");
		rmSync(store.path("lock.claim"), { recursive: true });
		writeFileSync(store.path("lock.json"), JSON.stringify({ pid: 999 }));
		assert.throws(() => store.writeAgySession('{"conversationId":"old"}'), /lost/);
		writeFileSync(store.path("lock.json"), JSON.stringify({ pid: 321 }));
		store.close();
		assert.throws(() => store.writeAgySession("null\n"), /closed/);
		assert.equal(readFileSync(store.path("agy-session.json"), "utf8"), "original");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("lease collision asks user to wait for existing cleanup, then explicitly retry without restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-lease-collision-"));
	let calls = 0;
	const engine = new Engine({ projectDir: dir, pid: 321, isAlive: () => true,
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		runAgent: async () => {
			calls++;
			return calls === 1 ? { status: "failed", output: "", cleanupFailed: true, error: "AGY process lease exists or cannot be persisted; another turn may still be running/cleaning up" }
				: { status: "done", output: JSON.stringify(approved) };
		},
	});
	try {
		await agyStep(engine);
		writeFileSync(engine.store.path("agy-process-lease.json"), '{"pid":123456}');
		await engine.runOne();
		const step = engine.step("r0.agy.t1")!;
		assert.equal(step.status, "waiting_user");
		assert.match(step.userAction!, /Wait for its confirmed cleanup to release/);
		assert.doesNotMatch(step.userAction!, /restart Pi|Remove BOTH/);
		assert.equal(await engine.runOne(), undefined);
		assert.equal(existsSync(engine.store.path("agy-process-lease.json")), true);
		// Simulate the older runner confirming cleanup and releasing its own lease.
		rmSync(engine.store.path("agy-process-lease.json"));
		engine.retry(step.key);
		await engine.runOne();
		assert.equal(engine.step(step.key)!.status, "done");
		assert.equal(calls, 2);
	} finally { engine.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

for (const abort of [false, true]) test(`cleanup failure immediately asks user without retry${abort ? ", even after abort set pending" : ""}`, async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-cleanup-gate-"));
	let engine: Engine;
	let calls = 0;
	let captured: AgentRunHooks | undefined;
	engine = new Engine({ projectDir: dir, pid: 321, isAlive: () => true,
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		runAgent: async (_agent, _task, _signal, hooks) => {
			calls++; captured = hooks;
			writeFileSync(engine.store.path("agy-process-unresolved.json"), '{"pid":123456,"reason":"fake cleanup failure"}');
			writeFileSync(engine.store.path("agy-process-lease.json"), '{"pid":123456}');
			if (abort) engine.abortCurrent();
			return { status: abort ? "aborted" : "failed", output: JSON.stringify(approved), error: "cleanup unconfirmed", cleanupFailed: true };
		},
	});
	try {
		await agyStep(engine);
		await engine.runOne();
		const step = engine.step("r0.agy.t1")!;
		assert.equal(step.status, "waiting_user");
		assert.equal(step.retries, 0);
		assert.equal(step.wait, undefined);
		assert.equal(step.result, undefined);
		assert.match(step.userAction!, /ONLY after confirming no orphan remains/);
		assert.match(step.userAction!, /Remove BOTH .*agy-process-unresolved.json and .*agy-process-lease.json/);
		assert.match(step.userAction!, /restart Pi to clear the in-memory guard/);
		assert.match(step.userAction!, /explicitly \/run retry r0.agy.t1/);
		assert.equal(await engine.runOne(), undefined);
		assert.equal(calls, 1, "no timer retry and no downstream agent");
		assert.equal(existsSync(engine.store.path("agy-process-unresolved.json")), true, "engine never clears the durable runner guard");
		assert.equal(existsSync(engine.store.path("agy-process-lease.json")), true, "engine never clears the process lease");
		const store = engine.store;
		engine.dispose();
		const replacement = new RunStore(dir, { pid: 321 });
		replacement.writeAgySession("NEW_INSTANCE_SESSION");
		assert.throws(() => captured!.writeSession!("late old reply"), /closed/);
		assert.equal(readFileSync(store.path("agy-session.json"), "utf8"), "NEW_INSTANCE_SESSION", "hook retains original store even with same-PID replacement");
	} finally { engine.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
