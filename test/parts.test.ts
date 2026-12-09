import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ExecRunner, findKaggle, parseCheck, parseCsv, runCheck, setSshRetryMs } from "../src/engine/checkers.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/workflow/config.ts";
import { lineChart, writeProgressDocs } from "../src/workflow/progress.ts";
import { experimentsOf, RESULT_SCHEMAS, resultSchema, validateResult } from "../src/workflow/results.ts";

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

test("a Kaggle kernel's status is read from the status, not from the kernel's name", async () => {
	const says = (line: string): ExecRunner => async () => ({ code: 0, stdout: line, stderr: "" });
	const state = async (slug: string, line: string) => (await runCheck({ kind: "kaggle-kernel", slug }, says(line))).state;
	assert.equal(await state("me/error-analysis-complete", 'me/error-analysis-complete has status "KernelWorkerStatus.RUNNING"'), "running");
	assert.equal(await state("me/complete-pipeline", 'me/complete-pipeline has status "KernelWorkerStatus.QUEUED"'), "running");
	assert.equal(await state("me/run", 'me/run has status "KernelWorkerStatus.COMPLETE"'), "complete");
	assert.equal(await state("me/run", 'me/run has status "KernelWorkerStatus.ERROR"'), "failed");
	assert.equal(await state("me/run", 'me/run has status "KernelWorkerStatus.CANCEL_ACKNOWLEDGED"'), "failed");
	assert.equal(await state("me/run", 'me/run has status "complete"'), "complete", "older CLI output");
	assert.equal(await state("me/complete-x", "me/complete-x: running"), "running", "an unknown format: the name is still not the status");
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
	assert.ok(validateResult("critic", { summary: "s" }).ok, "legacy nonfinal result");
	assert.ok(!validateResult("critic", { summary: "s" }, { final: true }).ok);
	assert.ok(validateResult("critic", { summary: "s" }, { agyEnabled: true }).ok, "removed flag does not change classic validation");
	assert.ok(validateResult("critic", { summary: "s", verdicts: [{ proposal: "p1", verdict: "changes_requested" }], consensus: false }).ok);
	assert.equal(validateResult("agy", { summary: "s", verdicts: [{ proposal: "p1", verdict: "accepted" }], consensus: true }).ok, false);
	const scored = validateResult("submit", { summary: "s", status: "scored" });
	assert.ok(!scored.ok && /lb is required/.test(scored.error));
	assert.ok(validateResult("submit", { summary: "blocked", status: "needs_user", message: "Reconnect BrowserMCP" }).ok);
	assert.equal(validateResult("submit", { summary: "blocked", status: "needs_user" }).ok, false);
	assert.equal(validateResult("submit", { summary: "blocked", status: "needs_user", message: "  " }).ok, false);
	assert.ok(validateResult("collect", { summary: "s", status: "ok", localPath: "p", cleanup: { done: true, remaining: [] } }).ok);
});

test("results of the round loop: experiments, exact proposal counts, blocked training, both review modes, the evaluation standard", () => {
	const ok = (kind: Parameters<typeof validateResult>[0], v: Record<string, unknown>, input: Record<string, unknown> = {}) => validateResult(kind, { summary: "s", ...v }, input);
	const bad = (kind: Parameters<typeof validateResult>[0], v: Record<string, unknown>, input: Record<string, unknown>, why: RegExp) => {
		const r = ok(kind, v, input);
		assert.ok(!r.ok && why.test(r.error), `${kind} ${JSON.stringify(v)}: ${r.ok ? "accepted" : r.error}`);
	};
	// plan: experiments in order; the older single form is one experiment
	const three = [{ proposal: "p1", location: "ssh" }, { proposal: "p2", location: "kaggle" }, { proposal: "p3", location: "ssh" }];
	assert.ok(ok("plan", { action: "run", experiments: three, reason: "r" }, { proposalsPerRound: 3 }).ok);
	assert.ok(ok("plan", { action: "run", experiments: three.slice(0, 1), reason: "r" }, { proposalsPerRound: 3 }).ok, "fewer is accepted (the engine warns)");
	bad("plan", { action: "run", experiments: three, reason: "r" }, { proposalsPerRound: 2 }, /at most 2 experiment/);
	bad("plan", { action: "run", experiments: [three[0], three[0]], reason: "r" }, {}, /only once/);
	bad("plan", { action: "run", experiments: [], reason: "r" }, {}, /non-empty list/);
	bad("plan", { action: "run", experiments: [{ proposal: "p1", location: "moon" }], reason: "r" }, {}, /non-empty list of \{proposal, location/);
	bad("plan", { action: "run", reason: "r" }, {}, /experiments .* are required for run/);
	assert.deepEqual(experimentsOf({ proposal: " p9 ", location: "colab" }), [{ proposal: "p9", location: "colab" }]);
	assert.deepEqual(experimentsOf({ experiments: three }), three);
	assert.ok(ok("plan", { action: "wait", until: "2026-12-05T00:00:00Z", reason: "r" }).ok);
	// research: exactly N, or fewer with a reason; steps of an older version keep the old contract
	assert.ok(ok("research", { proposals: ["a", "b", "c"] }, { proposalsPerRound: 3 }).ok);
	bad("research", { proposals: ["a", "b"] }, { proposalsPerRound: 3 }, /exactly 3 runnable proposal\(s\) \(you listed 2\).*fewerReason/);
	assert.ok(ok("research", { proposals: ["a", "b"], fewerReason: "nothing else is defensible" }, { proposalsPerRound: 3 }).ok);
	bad("research", { proposals: ["a", "b", "c", "d"] }, { proposalsPerRound: 3 }, /exactly 3 .*you listed 4/);
	bad("adopt-research", { proposals: ["a", "a", "b"] }, { proposalsPerRound: 3 }, /must not repeat/);
	assert.ok(ok("research", { proposals: ["a", "b", "c", "d", "e"] }).ok, "no count on a debate started by an older version");
	// train: blocked needs a message; times are optional
	assert.ok(ok("train", { status: "blocked", location: "ssh", message: "GPU 0-3 busy", retryAfterSec: 1800 }).ok);
	assert.ok(ok("train", { status: "blocked", location: "ssh", message: "busy", retryAt: "2026-12-01T06:00:00Z" }).ok);
	bad("train", { status: "blocked", location: "ssh" }, {}, /message \(which resource is busy\) is required for blocked/);
	bad("train", { status: "blocked", location: "ssh", message: "busy", retryAt: "soon" }, {}, /retryAt must be an ISO/);
	// solve: needsTraining false is judged by the evaluation standard too
	assert.ok(ok("solve", { commit: "abc" }).ok);
	assert.ok(ok("solve", { commit: "abc", needsTraining: false }, { evalMode: "unavailable" }).ok);
	bad("solve", { commit: "abc", needsTraining: false }, { evalMode: "ready" }, /cv .* or cvUnavailableReason is required/);
	assert.ok(ok("solve", { commit: "abc", needsTraining: false, cv: 0.7 }, { evalMode: "ready" }).ok);
	assert.ok(ok("solve", { commit: "abc", needsTraining: false, cvUnavailableReason: "rules-only change" }, { evalMode: "ready" }).ok);
	// collect: with the standard ready, a CV or the reason there is none
	const collected = { status: "ok", localPath: "p", cleanup: { done: true, remaining: [] } };
	bad("collect", collected, { evalMode: "ready" }, /cv \(from the standard scoring command\) or cvUnavailableReason is required/);
	assert.ok(ok("collect", { ...collected, cv: 0.8 }, { evalMode: "ready" }).ok);
	assert.ok(ok("collect", { ...collected, cvUnavailableReason: "no OOF written" }, { evalMode: "ready" }).ok);
	assert.ok(ok("collect", collected, { evalMode: "ready", trainingFailed: true }).ok, "a failed training has no CV to report");
	assert.ok(ok("collect", collected, { evalMode: "unavailable" }).ok);
	// review: validity verdicts with the standard; pass/fail (+ fixable) without it
	const ready = { evalMode: "ready" };
	assert.ok(ok("review", { verdict: "pass", cv: 0.8, cvDelta: -0.01, cvReliability: "low", recommendation: "hold" }, ready).ok);
	assert.ok(ok("review", { verdict: "fix", cvReliability: "unknown", recommendation: "hold", issues: ["wrong folds file"] }, ready).ok);
	assert.ok(ok("review", { verdict: "invalid", cvReliability: "unknown", recommendation: "hold" }, ready).ok);
	bad("review", { verdict: "fail", cvReliability: "unknown", recommendation: "hold" }, ready, /verdict must be pass, fix or invalid/);
	bad("review", { verdict: "pass" }, ready, /cvReliability must be.*recommendation must be/);
	bad("review", { verdict: "fix", cvReliability: "high", recommendation: "submit" }, ready, /issues \(what exactly to fix\) are required for fix/);
	assert.ok(ok("review", { verdict: "fail", fixable: false }, { evalMode: "unavailable" }).ok);
	assert.ok(ok("review", { verdict: "fail" }).ok, "results without fixable behave as before");
	bad("review", { verdict: "fix" }, {}, /verdict must be pass or fail/);
	bad("review", { verdict: "fail", fixable: "no" }, {}, /fixable must be true or false/);
	assert.match(resultSchema("review", ready), /"pass" \| "fix" \| "invalid"/);
	assert.match(resultSchema("review", {}), /"fixable"\?: boolean/);
	// the evaluation standard
	assert.ok(ok("validation", { status: "ready", scheme: "5-fold", command: "python eval.py", metricsPath: "m.json", baseline: { cv: 0.5 } }).ok);
	bad("validation", { status: "ready", scheme: "5-fold" }, {}, /command .* is required for ready; metricsPath/);
	bad("validation", { status: "unavailable" }, {}, /reason is required for unavailable/);
	assert.ok(ok("validation", { status: "unavailable", reason: "no labels" }).ok);
	assert.ok(ok("validation-review", { verdict: "pass" }).ok);
	bad("validation-review", { verdict: "fail" }, {}, /issues .* are required for fail/);
	assert.ok(ok("validation-review", { verdict: "fail", issues: ["groups leak across folds"] }).ok);
});

test("workflow.json: defaults, valid overrides, invalid values reported", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-config-"));
	try {
		const path = join(dir, "workflow.json");
		assert.deepEqual(loadConfig(path).config, DEFAULT_CONFIG);
		assert.equal(DEFAULT_CONFIG.debateTurns, 2);
		assert.equal("agyEnabled" in DEFAULT_CONFIG, false);
		writeFileSync(path, JSON.stringify({ agyEnabled: true }));
		assert.equal(loadConfig(path).config.debateTurns, 2);
		assert.match(loadConfig(path).problems[0]!, /agyEnabled is ignored.*removed/);
		writeFileSync(path, JSON.stringify({ agyEnabled: true, debateTurns: 6 }));
		assert.equal(loadConfig(path).config.debateTurns, 6);
		assert.equal("agyModel" in DEFAULT_CONFIG, false);
		writeFileSync(path, JSON.stringify({ debateTurns: 2, agyModel: "gemini-4-carbon-medium", discussionCheckHours: -1, stopAtRank1: "yes" }));
		const { config, problems } = loadConfig(path);
		assert.equal(config.debateTurns, 2);
		assert.equal("agyModel" in config, false);
		assert.ok(problems.some((p) => /agyModel is ignored.*removed/.test(p)));
		assert.equal("discussionCheckHours" in config, false, "the timed discussion schedule is gone");
		assert.ok(problems.some((p) => /discussionCheckHours is ignored \(deprecated\).*once at the start of each round/.test(p)), "an old key is ignored with a warning, whatever its value");
		assert.equal(problems.length, 3);
		assert.deepEqual([DEFAULT_CONFIG.proposalsPerRound, DEFAULT_CONFIG.maxResourceWaitHours], [3, 12]);
		writeFileSync(path, JSON.stringify({ discussionCheckHours: 6, proposalsPerRound: 5, maxResourceWaitHours: 2.5 }));
		const next = loadConfig(path);
		assert.deepEqual([next.config.proposalsPerRound, next.config.maxResourceWaitHours, next.problems.length], [5, 2.5, 1]);
		for (const bad of [0, 11, 2.5, "3"]) {
			writeFileSync(path, JSON.stringify({ proposalsPerRound: bad }));
			assert.equal(loadConfig(path).config.proposalsPerRound, 3, `proposalsPerRound ${bad} is refused`);
			assert.match(loadConfig(path).problems[0]!, /proposalsPerRound must be a whole number from 1 to 10/);
		}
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
	const originalHome = process.env.HOME;
	const originalProfile = process.env.USERPROFILE;
	try {
		// findKaggle also consults os.homedir(), independently of its explicit env.
		// Keep real Anaconda/Miniconda installations out of this discovery fixture.
		process.env.HOME = process.env.USERPROFILE = dir;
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
		if (win) {
			// Python not on PATH: python.org installs and pip --user keep kaggle.exe in their Scripts folder.
			const local = join(dir, "LocalAppData");
			for (const version of ["pythoncore-3.12-64", "pythoncore-3.15-64"]) mkdirSync(join(local, "Python", version, "Scripts"), { recursive: true });
			writeFileSync(join(local, "Python", "pythoncore-3.12-64", "Scripts", exe), "");
			const empty = join(dir, "empty-project");
			assert.equal(findKaggle(empty, { PATH: "", LOCALAPPDATA: local }), join(local, "Python", "pythoncore-3.12-64", "Scripts", exe));
			writeFileSync(join(local, "Python", "pythoncore-3.15-64", "Scripts", exe), "");
			assert.equal(findKaggle(empty, { PATH: "", LOCALAPPDATA: local }), join(local, "Python", "pythoncore-3.15-64", "Scripts", exe), "the newest Python first");
			assert.equal(findKaggle(empty, { PATH: other, LOCALAPPDATA: local }), join(other, exe), "PATH before the install folders");
		}
		const { defaultExec } = await import("../src/engine/checkers.ts");
		const r = await defaultExec("no-such-command-xyz", []);
		assert.equal(r.code, 1);
		assert.match(r.stderr, /no-such-command-xyz: command not found/);
		if (process.platform === "win32") {
			// A .cmd/.bat launcher (pyenv and similar shims), in a folder with a space: started through cmd.exe.
			const shims = join(dir, "my shims");
			mkdirSync(shims, { recursive: true });
			writeFileSync(join(shims, "kaggle.bat"), '@echo off\r\necho args=%*\r\necho token=%KAGGLE_API_TOKEN%\r\n');
			const bat = findKaggle(undefined, { PATH: shims });
			assert.equal(bat, join(shims, "kaggle.bat"));
			const ran = await defaultExec(bat, ["kernels", "status", "me/r-1_x"], { env: { ...process.env, KAGGLE_API_TOKEN: "KGAT_fake" } });
			assert.equal(ran.code, 0, ran.stderr);
			assert.match(ran.stdout, /args=kernels status me\/r-1_x/);
			assert.match(ran.stdout, /token=KGAT_fake/, "the key reaches the launcher through the environment");
			const refused = await defaultExec(bat, ["kernels", "status", "me/x & echo injected"]);
			assert.equal(refused.code, 1);
			assert.match(refused.stderr, /cannot be passed to a \.cmd\/\.bat launcher/);
			assert.doesNotMatch(refused.stdout, /injected/);
		}
	} finally {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalProfile;
		rmSync(dir, { recursive: true, force: true });
	}
});
