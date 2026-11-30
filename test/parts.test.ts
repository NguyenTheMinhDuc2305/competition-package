import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ExecRunner, findKaggle, parseCheck, parseCsv, runCheck, setSshRetryMs } from "../src/engine/checkers.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/workflow/config.ts";
import { lineChart, writeProgressDocs } from "../src/workflow/progress.ts";
import { RESULT_SCHEMAS, validateResult } from "../src/workflow/results.ts";

const fixed = (stdout: string, code = 0): ExecRunner => async () => ({ code, stdout, stderr: code ? "boom" : "" });

test("checkers: Kaggle kernel status, Kaggle submissions by key, SSH marker files, custom commands", async () => {
	assert.equal((await runCheck({ kind: "kaggle-kernel", slug: "a/b" }, fixed('a/b has status "KernelWorkerStatus.RUNNING"'))).state, "running");
	assert.equal((await runCheck({ kind: "kaggle-kernel", slug: "a/b" }, fixed('a/b has status "KernelWorkerStatus.COMPLETE"'))).state, "complete");
	assert.equal((await runCheck({ kind: "kaggle-kernel", slug: "a/b" }, fixed('a/b has status "KernelWorkerStatus.ERROR"'))).state, "failed");
	assert.equal((await runCheck({ kind: "kaggle-kernel", slug: "a/b" }, fixed("", 1))).state, "unknown", "CLI errors are inconclusive, not failures");

	const csv = 'fileName,date,description,status,publicScore\nb.csv,2026,"comp-r1-a1, retry",complete,0.812\na.csv,2026,old,complete,0.7\n';
	const got = await runCheck({ kind: "kaggle-submission", competition: "c", key: "comp-r1-a1" }, fixed(csv));
	assert.deepEqual(got, { state: "complete", detail: "public score 0.812", data: { lb: 0.812 } });
	assert.equal((await runCheck({ kind: "kaggle-submission", competition: "c", key: "nope" }, fixed(csv))).state, "unknown");
	assert.equal((await runCheck({ kind: "kaggle-submission", competition: "c", key: "comp-r1-a1" }, fixed('description,status,publicScore\ncomp-r1-a1,pending,\n'))).state, "running");

	let seen: readonly string[] = [];
	const ssh: ExecRunner = async (_c, args) => ((seen = args), { code: 0, stdout: "complete\n", stderr: "" });
	assert.equal((await runCheck({ kind: "ssh-file", host: "u@gpu", done: "/r/DONE", failed: "/r/FAILED" }, ssh)).state, "complete");
	assert.equal(seen[seen.length - 2], "u@gpu");
	assert.match(seen.at(-1)!, /test -e '\/r\/DONE'.*test -e '\/r\/FAILED'/);

	assert.equal((await runCheck({ kind: "command", command: "x" }, fixed("log line\nfailed\n"))).state, "failed");
	assert.equal((await runCheck({ kind: "command", command: "x" }, fixed("??"))).state, "unknown");
	assert.equal((await runCheck({ kind: "time" }, fixed(""))).state, "complete");
});

test("command checks run in Pi's bash (not cmd.exe), from the project folder", async () => {
	const calls: Array<{ command: string; args: readonly string[]; options?: { shell?: boolean; cwd?: string } }> = [];
	const exec: ExecRunner = async (command, args, options) => (calls.push({ command, args, options }), { code: 0, stdout: "running\n", stderr: "" });
	const bash = { shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] };
	assert.equal((await runCheck({ kind: "command", command: "bash .pi/competition/check.sh" }, exec, { shell: bash, cwd: "F:/proj" })).state, "running");
	assert.deepEqual(calls[0], { command: bash.shell, args: ["-c", "bash .pi/competition/check.sh"], options: { cwd: "F:/proj" } });
	// No bash known: the platform shell, as before.
	await runCheck({ kind: "command", command: "echo running" }, exec, { cwd: "F:/proj" });
	assert.deepEqual(calls[1], { command: "echo running", args: [], options: { shell: true, cwd: "F:/proj" } });
});

test("SSH checks retry dropped connections within one check", async () => {
	setSshRetryMs(1);
	let calls = 0;
	const flaky: ExecRunner = async () => (++calls < 3 ? { code: 255, stdout: "", stderr: "Connection closed by 1.2.3.4 port 22" } : { code: 0, stdout: "complete\n", stderr: "" });
	assert.equal((await runCheck({ kind: "ssh-file", host: "h", done: "/d" }, flaky)).state, "complete");
	assert.equal(calls, 3);
	const down: ExecRunner = async () => ({ code: 255, stdout: "", stderr: "Connection closed by 1.2.3.4 port 22" });
	const got = await runCheck({ kind: "ssh-file", host: "h", done: "/d" }, down);
	assert.equal(got.state, "unknown");
	assert.match(got.detail!, /Connection closed .*\(3 attempts\)/);
});

test("CSV parsing handles quotes, commas and CRLF", () => {
	assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n'), [{ a: "x, y", b: 'say "hi"' }]);
});

test("check specs from agents are validated", () => {
	assert.deepEqual(parseCheck({ kind: "ssh-file", host: "h", done: "/d" }), { kind: "ssh-file", host: "h", done: "/d" });
	assert.match(parseCheck({ kind: "ssh-file", host: "h" }) as string, /needs host and done/);
	assert.match(parseCheck({ kind: "webhook" }) as string, /unknown check kind/);
});

test("results: every step kind has a schema, and the contracts are enforced", () => {
	for (const schema of Object.values(RESULT_SCHEMAS)) assert.match(schema, /"summary"/);
	assert.ok(validateResult("plan", { summary: "s", action: "run", proposal: "proposal02", location: "kaggle", reason: "r" }).ok);
	const noLocation = validateResult("plan", { summary: "s", action: "run", proposal: "p", reason: "r" });
	assert.ok(!noLocation.ok && /location/.test(noLocation.error));
	const lazyTrain = validateResult("train", { summary: "s", status: "launched", location: "ssh", check: { kind: "agent" } });
	assert.ok(!lazyTrain.ok && /needs a job check/.test(lazyTrain.error), "a launched training must be checked by a job checker");
	assert.ok(validateResult("train", { summary: "s", status: "needs_user", location: "colab", message: "run it" }).ok);
	const finalCritic = validateResult("critic", { summary: "s" }, { final: true });
	assert.ok(!finalCritic.ok && /required on the final turn/.test(finalCritic.error));
	assert.ok(validateResult("critic", { summary: "s" }, { final: false }).ok);
	const scored = validateResult("submit", { summary: "s", status: "scored" });
	assert.ok(!scored.ok && /lb is required/.test(scored.error));
	assert.ok(validateResult("submit", { summary: "blocked", status: "needs_user", message: "Reconnect BrowserMCP" }).ok);
	assert.equal(validateResult("submit", { summary: "blocked", status: "needs_user" }).ok, false);
	assert.equal(validateResult("submit", { summary: "blocked", status: "needs_user", message: "  " }).ok, false);
	assert.ok(validateResult("collect", { summary: "s", status: "ok", localPath: "p", cleanup: { done: true, remaining: [] } }).ok);
});

test("workflow.json: defaults, valid overrides, invalid values reported", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-config-"));
	try {
		const path = join(dir, "workflow.json");
		assert.deepEqual(loadConfig(path).config, DEFAULT_CONFIG);
		writeFileSync(path, JSON.stringify({ debateTurns: 3, discussionCheckHours: -1, stopAtRank1: "yes" }));
		const { config, problems } = loadConfig(path);
		assert.equal(config.debateTurns, 3);
		assert.equal(config.discussionCheckHours, DEFAULT_CONFIG.discussionCheckHours);
		assert.equal(problems.length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Progress.md and its SVG charts come from the recorded entries", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-progress-"));
	try {
		const entries = [
			{ at: "2026-12-01T10:00:00.000Z", round: 1, proposal: "proposal01", cv: 0.21, lb: 0.25, rank: 40, top1: 0.18 },
			{ at: "2026-12-02T10:00:00.000Z", round: 2, proposal: "proposal03", cv: 0.19, lb: 0.2, rank: 12, top1: 0.18 },
		];
		writeProgressDocs(dir, { name: "Comp", platform: "kaggle", metricName: "RMSE", metricDirection: "min" }, entries, new Date("2026-12-02T11:00:00Z"));
		const md = readFileSync(join(dir, "docs", "Progress.md"), "utf8");
		assert.match(md, /Latest: LB \*\*0\.2\*\*, rank \*\*12\*\*, rank-1 score 0\.18 \(gap 0\.02\)\. Best LB: 0\.2 \(round 2, proposal03\)/, "lower is better for RMSE");
		assert.match(md, /!\[rank\]\(assets\/progress-rank\.svg\)/);
		const rank = readFileSync(join(dir, "docs", "assets", "progress-rank.svg"), "utf8");
		assert.match(rank, /^<svg [\s\S]*<polyline[\s\S]*<\/svg>\n$/);
		const score = readFileSync(join(dir, "docs", "assets", "progress-score.svg"), "utf8");
		assert.match(score, /RMSE, lower is better/);
		assert.match(score, /rank-1 score/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.match(lineChart("t <&>", ["a"], [{ name: "s", color: "#000", values: [1] }], { yLabel: "y" }), /t &lt;&amp;&gt;/, "text is escaped; one point works");
});

test("a Kaggle check names the key it was launched with: only the name is stored, the key comes from the environment or .env", async () => {
	// The name is accepted; a key or anything that is not a variable name is refused.
	assert.deepEqual(parseCheck({ kind: "kaggle-kernel", slug: "u/k", token: "kaggle_training_token1" }), { kind: "kaggle-kernel", slug: "u/k", token: "kaggle_training_token1" });
	assert.deepEqual(parseCheck({ kind: "kaggle-submission", competition: "c", key: "k1", token: "KAGGLE_SUB" }), { kind: "kaggle-submission", competition: "c", key: "k1", token: "KAGGLE_SUB" });
	for (const bad of ["KGAT_0123456789abcdef0123456789abcdef", "a1b2c3d4e5f60718293a4b5c6d7e8f90ab", "my key", "x=y"]) {
		assert.match(String(parseCheck({ kind: "kaggle-kernel", slug: "u/k", token: bad })), /NAME of the variable/);
	}
	assert.deepEqual(parseCheck({ kind: "kaggle-kernel", slug: "u/k" }), { kind: "kaggle-kernel", slug: "u/k" }, "no token: the CLI's own login");

	const dir = mkdtempSync(join(tmpdir(), "competition-token-"));
	try {
		writeFileSync(join(dir, ".env"), '# keys\nkaggle_training_token0=KEY-ZERO\nexport kaggle_training_token1="KEY-ONE-SECRET"\n');
		const seen: Array<NodeJS.ProcessEnv | undefined> = [];
		const exec: ExecRunner = async (_c, _a, options) => {
			seen.push(options?.env);
			return { code: 0, stdout: 'u/k has status "KernelWorkerStatus.RUNNING"', stderr: "" };
		};
		const check = { kind: "kaggle-kernel" as const, slug: "u/k", token: "kaggle_training_token1" };
		assert.equal((await runCheck(check, exec, { cwd: dir })).state, "running");
		assert.equal(seen[0]?.KAGGLE_API_TOKEN, "KEY-ONE-SECRET", "the key of that name, quotes and export removed");
		// Without a token the CLI's own login is used: no environment is passed.
		await runCheck({ kind: "kaggle-kernel", slug: "u/k" }, exec, { cwd: dir });
		assert.equal(seen[1], undefined);
		// A name that is nowhere: inconclusive, and says where it looked.
		const missing = await runCheck({ ...check, token: "kaggle_training_token9" }, exec, { cwd: dir });
		assert.equal(missing.state, "unknown");
		assert.match(missing.detail ?? "", /Kaggle key named "kaggle_training_token9" is not in Pi's environment nor in .*\.env/);
		// A key echoed back by the CLI never reaches the result.
		const echo: ExecRunner = async () => ({ code: 1, stdout: "", stderr: "401 Unauthorized for token KEY-ONE-SECRET" });
		const failed = await runCheck(check, echo, { cwd: dir });
		assert.equal(failed.state, "unknown");
		assert.ok(!failed.detail?.includes("KEY-ONE-SECRET"));
		assert.match(failed.detail ?? "", /token \*\*\*/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the kaggle CLI is found in KAGGLE_CLI, the project's virtualenv, PATH or an install folder; a missing command says so", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-kaggle-"));
	try {
		const win = process.platform === "win32";
		const exe = win ? "kaggle.exe" : "kaggle";
		const bin = join(dir, ".venv", win ? "Scripts" : "bin");
		const other = join(dir, "elsewhere");
		mkdirSync(bin, { recursive: true });
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, exe), "");
		assert.equal(findKaggle(dir, { PATH: other }), join(other, exe), "on PATH");
		writeFileSync(join(bin, exe), "");
		assert.equal(findKaggle(dir, { PATH: other }), join(bin, exe), "the project's virtualenv first");
		assert.equal(findKaggle(dir, { PATH: "", KAGGLE_CLI: join(other, exe) }), join(other, exe), "KAGGLE_CLI wins");
		const { defaultExec } = await import("../src/engine/checkers.ts");
		const r = await defaultExec("no-such-command-xyz", []);
		assert.equal(r.code, 1);
		assert.match(r.stderr, /no-such-command-xyz: command not found/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
