// End-to-end check with real `pi` in a throwaway project and a fake Anthropic upstream. Touches
// nothing in your real ~/.pi.
//
//   npm run e2e            (or: node scripts/e2e.mjs [--keep])
//
// Checks /init (create, up to date, keep edits, --force with backup, dry run) for prompts, agents and
// workflow files, the .gitignore entries, that the copied prompts really are commands (and that an
// edit in the repo is what runs), that the package adds no tool or MCP server of its own, the warning
// about missing required packages, that custom-pi-subagent-package (sibling folder, if present) lists
// the copied agents, and the detection of earlier work (adopting a running competition).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Fake agents for the workflow scenarios: a stand-in for custom-pi-subagent-package that answers
// subagents:run by writing the result file the task names, as a real agent would (no model).
const CALLS_NAME = "agent-calls.txt";
// custom-pi-subagent-package in a sibling folder (optional): checks that it loads the copied agents.
const SUBAGENTS = ["custom-pi-subagent-package", "pi-subagent-package"].map((n) => join(PKG, "..", n)).find((p) => existsSync(join(p, "extensions", "index.ts")));
const KEEP = process.argv.includes("--keep");
const KEY = "sk-ant-api03-fake-competition";

// ---- fake Anthropic upstream: records the prompt text and the tools it was offered ----------------
const requests = [];
const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		let parsed = {};
		try {
			parsed = JSON.parse(body);
		} catch {}
		const user = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user");
		const text = typeof user?.content === "string" ? user.content : (user?.content ?? []).map((b) => b.text ?? "").join("");
		requests.push({ text, tools: (parsed.tools ?? []).map((t) => t.name) });
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		send("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: parsed.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
		send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
		send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } });
		send("content_block_stop", { type: "content_block_stop", index: 0 });
		send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
		send("message_stop", { type: "message_stop" });
		res.end();
	});
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const upstream = `http://127.0.0.1:${server.address().port}`;

// ---- throwaway dirs ---------------------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), "pi-competition-e2e-"));
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const d of [agentDir, project]) mkdirSync(d, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: KEY } }));
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: upstream } } }));
const prompts = join(project, ".pi", "prompts");
const CALLS = join(root, CALLS_NAME);
const FAKE_AGENTS = join(root, "fake-agents.mjs");
writeFileSync(
	FAKE_AGENTS,
	`import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const ROOT = ${JSON.stringify(root)};
// FAKE_TWO: round 1 is two CPU-only experiments (no training step); the first one's submission
// hits the daily limit once. Otherwise one experiment per round, trained on Colab (the user runs it).
const answer = (key, task) => {
	const n = Number((/exactly (\\d+) runnable/.exec(task) ?? [])[1] ?? 1);
	const ids = Array.from({ length: n }, (_, k) => "proposal0" + (k + 1));
	const expected = /Exact expected active proposal IDs: (\\[[^\\]]*\\])/.exec(task);
	const two = key.startsWith("r1.") && !!process.env.FAKE_TWO;
	const e1 = key.includes(".e1.");
	if (key.endsWith(".scout")) return { summary: "read the page", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false, deadline: "2099-01-01T00:00:00Z", dailySubmissionLimit: 5 };
	if (key.includes(".validation-review")) return { summary: "split and metric verified", verdict: "pass" };
	if (key.includes(".validation")) return { summary: "5-fold split and scorer", status: "ready", scheme: "5-fold stratified, seed 42", command: "python eval.py", metricsPath: "outputs/metrics.json", baseline: { cv: 0.7 } };
	if (key.includes(".research")) return { summary: "ideas", proposals: ids };
	if (key.includes(".critic")) return { summary: "verdicts", verdicts: (expected ? JSON.parse(expected[1]) : ids).map((proposal) => ({ proposal, verdict: "accepted" })), consensus: true };
	if (key.includes(".plan")) return two
		? { summary: "two CPU experiments", action: "run", experiments: [{ proposal: "proposal01", location: "ssh" }, { proposal: "proposal02", location: "ssh" }], reason: "only two are worth running" }
		: { summary: "run on colab", action: "run", experiments: [{ proposal: "proposal01", location: "colab" }], reason: "needs a big GPU" };
	if (key.includes(".solve")) return two ? { summary: "blended on CPU", commit: "abc123", needsTraining: false, cv: e1 ? 0.81 : 0.78 } : { summary: "implemented", commit: "abc123" };
	if (key.includes(".train") && process.env.FAKE_TRAIN_LAUNCH) return { summary: "pushed the training job", status: "launched", location: "ssh", check: { kind: "command", command: "cat .pi/competition/fake-check.txt" }, checkEverySec: 600 };
	if (key.includes(".train")) return { summary: "notebook ready", status: "needs_user", location: "colab", message: "Upload colab/r1.ipynb, fill the placeholders, run it, put the zip in .pi/competition/runs/" };
	if (key.includes(".collect")) return { summary: "files verified", status: "ok", localPath: ".pi/competition/runs/r1", cv: 0.79, cleanup: { done: true, remaining: [] } };
	if (key.includes(".review")) return { summary: "sound", verdict: "pass", cvReliability: "unknown", recommendation: "submit" };
	if (key.includes(".submit")) {
		if (process.env.FAKE_SUBMIT_BLOCK) return { summary: "login blocked", status: "needs_user", message: "Sign in to the platform" };
		if (process.env.FAKE_SCORE_LATER) return { summary: "uploaded, the platform is scoring it", status: "submitted", file: "submission.csv", check: { kind: "command", command: "cat .pi/competition/fake-score.txt" }, checkEverySec: 60 };
		const flag = join(ROOT, "limit-hit");
		if (two && e1 && !existsSync(flag)) {
			writeFileSync(flag, "1");
			return { summary: "no submissions left today", status: "limit_reached", resetAt: new Date(Date.now() + 8000).toISOString() };
		}
		return { summary: "submitted", status: "scored", lb: two ? (e1 ? 0.9 : 0.86) : 0.8, rank: 2, top1: 0.85 };
	}
	if (key.endsWith(".report")) return { summary: "read the leaderboard", status: "scored", lb: e1 ? 0.88 : 0.84, rank: 3, top1: 0.95 };
	return { summary: "checked", important: false };
};
export default function (pi) {
	pi.registerTool({ name: "subagent", label: "subagent", description: "fake", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
	pi.events.on("subagents:run", async (req) => {
		const m = /\`(\\.pi\\/competition\\/results\\/([^\`]+)\\.json)\`/.exec(req.task);
		if (!m) return req.reply({ status: "failed", output: "", error: "no result path" });
		appendFileSync(join(ROOT, ${JSON.stringify(CALLS_NAME)}), req.agent + ":" + m[2] + "\\n");
		writeFileSync(join(ROOT, "last-task.md"), req.task);
		mkdirSync(join(ROOT, "tasks"), { recursive: true });
		writeFileSync(join(ROOT, "tasks", m[2] + ".md"), req.task); // the task each step got, by key
		// Report progress like the real subagent package does (its RunView), then finish.
		const view = { agent: req.agent, status: "running", model: "anthropic-account-2/claude-opus-5-5", thinking: "medium", pool: "anthropic", switches: [], priorMessages: 4, items: [], usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0 } };
		const tick = () => new Promise((r) => setTimeout(r, 150));
		view.items.push({ kind: "tool", name: "read", summary: "read docs/Overview.md" });
		view.usage = { turns: 1, input: 12000, output: 800, cacheRead: 9000, cost: 0.05 };
		req.onProgress?.(structuredClone(view));
		await tick();
		view.items.push({ kind: "tool", name: "bash", summary: "$ kaggle kernels output me/r2 -p .pi/competition/runs/r2" });
		view.usage = { turns: 2, input: 30000, output: 2100, cacheRead: 25000, cost: 0.12 };
		req.onProgress?.(structuredClone(view));
		await tick();
		// FAKE_SLOW_MS: work that long, stopping at once when the workflow aborts (like a real agent).
		const slow = Number(process.env.FAKE_SLOW_MS ?? 0);
		for (let waited = 0; waited < slow; waited += 100) {
			if (req.signal?.aborted) return req.reply({ status: "aborted", output: "", error: "aborted", agent: req.agent });
			await new Promise((r) => setTimeout(r, 100));
		}
		const path = join(process.cwd(), m[1]);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(answer(m[2], req.task)));
		req.reply({ status: "done", output: "ok", agent: req.agent });
	});
}
`,
);

// Tripwire only: the removed executable must never be invoked, even with old config/state.
const FAKE_AGY = join(root, "removed-reviewer-tripwire.mjs");
const AGY_INVOKED = join(root, "removed-reviewer-invoked");
writeFileSync(FAKE_AGY, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(AGY_INVOKED)}, "BUG"); throw new Error("removed reviewer invoked");`);

// ---- run pi -----------------------------------------------------------------------------------
const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, AGY_CLI: FAKE_AGY };
delete env.PI_PROVIDER; // set by a parent Pi for its shell commands; would select its model here
delete env.PI_MODEL;

function killTree(child) {
	if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
	else child.kill("SIGKILL");
}

function pi(...args) {
	const extra = args[0] === "+subagents" ? (args.shift(), ["-e", SUBAGENTS]) : args[0] === "+fake-agents" ? (args.shift(), ["-e", FAKE_AGENTS]) : [];
	const command = ["pi", "-e", PKG, ...extra, "--no-session", ...args].map(quote).join(" ");
	return new Promise((ok) => {
		const child = spawn(command, { shell: true, cwd: project, stdio: ["ignore", "pipe", "pipe"], env });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const timer = setTimeout(() => killTree(child), 120_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			ok({ out: out.split("\n").filter((l) => !/No models available|docs.(providers|models)\.md/.test(l)).join("\n").trim(), code });
		});
	});
}

/** Pi in RPC mode: send prompts (commands), collect UI events until `done(events)` or a timeout. */
function rpc(prompts, done, timeoutMs = 120_000, extraEnv = {}) {
	const command = ["pi", "-e", PKG, "-e", FAKE_AGENTS, "--no-session", "--approve", "--mode", "rpc"].map(quote).join(" ");
	return new Promise((ok) => {
		const child = spawn(command, { shell: true, cwd: project, stdio: ["pipe", "pipe", "pipe"], env: { ...env, ...extraEnv } });
		const events = [];
		let buffer = "";
		let finished = false;
		let exited = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			child.stdin.end();
			if (exited) return ok(events);
			killTree(child);
			// Resolve once the process has exited (Windows keeps its working folder locked until then).
			const fallback = setTimeout(() => ok(events), 15_000);
			child.on("close", () => {
				clearTimeout(fallback);
				setTimeout(() => ok(events), 500);
			});
		};
		const timer = setTimeout(finish, timeoutMs);
		child.on("close", () => (exited = true));
		child.stdout.on("data", (d) => {
			buffer += d;
			let nl;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line.startsWith("{")) continue;
				try {
					const e = JSON.parse(line);
					if (e.type === "extension_ui_request") events.push(e);
				} catch {}
			}
			if (done(events)) setTimeout(finish, 300);
		});
		child.on("close", finish);
		let i = 0;
		const send = () => {
			if (i >= prompts.length) return;
			child.stdin.write(`${JSON.stringify({ id: `p${i}`, type: "prompt", message: prompts[i] })}\n`);
			i++;
			setTimeout(send, 1500);
		};
		setTimeout(send, 2500);
	});
}

let failures = 0;
async function scenario(title, args, checks) {
	const before = requests.length;
	const { out, code } = await pi(...args);
	const seen = requests.slice(before);
	console.log(`=== ${title}\n$ pi ${args.map(quote).join(" ")}\n${out.split("\n").map((l) => `  | ${l}`).join("\n")}`);
	console.log(`  exit ${code}${seen.length ? ` · model requests: ${seen.length}` : ""}`);
	for (const [label, ok] of checks(out, seen)) {
		console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
		if (!ok) failures++;
	}
	console.log();
}
const files = () => (existsSync(prompts) ? readdirSync(prompts).sort() : []);
const SEVEN = ["brief.md", "plan.md", "research.md", "review.md", "solve.md", "submit.md", "test.md"];
const agentsDir = join(project, ".pi", "agents");
const workflowDir = join(project, ".pi", "competition");
const list = (d) => (existsSync(d) ? readdirSync(d).sort() : []);
const gitignore = () => (existsSync(join(project, ".gitignore")) ? readFileSync(join(project, ".gitignore"), "utf8") : "");
const EIGHT = ["critic.md", "planner.md", "researcher.md", "reviewer.md", "scout.md", "solver.md", "submitter.md", "trainer.md"];

try {
	await scenario("1. Dry run writes nothing", ["-p", "/init --dry-run"], (out) => [
		["lists what it would create", /would create: \/brief, \/plan, \/research, \/review, \/solve, \/submit, \/test/.test(out)],
		["lists the agents", /would create: critic, planner, researcher, reviewer, scout, solver, submitter, trainer/.test(out)],
		["lists the workflow files", /would create: proposal-template\.md, resources\.md/.test(out)],
		["lists the .gitignore entries", /Would add to .*\.gitignore: docs\//.test(out)],
		["no file written", files().length === 0 && list(agentsDir).length === 0 && gitignore() === ""],
		["warns about the missing required packages", /needs custom-pi-subagent-package .* and custom-multi-account-package/.test(out)],
		["a fresh repository is not adopted", !/Earlier work found/.test(out)],
	]);

	await scenario("2. /init copies the prompts into the repo", ["-p", "/init"], (out) => [
		["reports the commands", /created: \/brief, \/plan, \/research, \/review, \/solve, \/submit, \/test/.test(out)],
		["files are in .pi/prompts", files().join() === SEVEN.join()],
		["agents are in .pi/agents", list(agentsDir).join() === EIGHT.join()],
		["workflow files are in .pi/competition", list(workflowDir).join() === "proposal-template.md,resources.md"],
		[".gitignore keeps docs/ and the workflow files local", /^docs\/$/m.test(gitignore()) && /^\.pi\/competition\/$/m.test(gitignore())],
		["explains project trust", /run \/trust, then \/reload/.test(out)],
	]);

	await scenario("3. Running it again changes nothing", ["-p", "/init"], (out) => [
		["all up to date", /already up to date: \/brief, \/plan/.test(out) && !/created/.test(out)],
		[".gitignore not touched again", /local-only paths already ignored/.test(out)],
	]);

	writeFileSync(join(prompts, "plan.md"), "---\ndescription: my plan\n---\nMY OWN PLAN PROMPT for: $@\n");
	await scenario("4. An edited prompt is kept", ["-p", "/init"], (out) => [
		["kept", /kept your edits: \/plan/.test(out)],
		["content untouched", readFileSync(join(prompts, "plan.md"), "utf8").includes("MY OWN PLAN PROMPT")],
	]);

	await scenario("5. The edited prompt is what runs (trusted project)", ["--approve", "--model", "anthropic/claude-opus-4-8", "-p", "/plan 3 hours"], (_out, seen) => [
		["the model received the repo's version", seen[0]?.text.includes("MY OWN PLAN PROMPT for: 3 hours") === true],
		["the package adds no tool or MCP server", seen.length === 1 && !seen[0].tools.some((t) => t.startsWith("mcp__") || /browser/i.test(t))],
	]);

	await scenario("6. --force restores the template, keeping a backup", ["-p", "/init --force"], (out) => [
		["replaced with backup", /replaced: \/plan \(old version: plan\.md\.bak\)/.test(out)],
		["backup holds the edit", readFileSync(join(prompts, "plan.md.bak"), "utf8").includes("MY OWN PLAN PROMPT")],
	]);

	await scenario("7. The packaged prompt runs, with arguments", ["--approve", "--model", "anthropic/claude-opus-4-8", "-p", "/plan 3 hours"], (_out, seen) => [
		["template expanded", seen[0]?.text.includes("Make a plan for the time available: 3 hours.") === true],
	]);

	await scenario("8. A prompt without arguments uses its default", ["--approve", "--model", "anthropic/claude-opus-4-8", "-p", "/brief"], (_out, seen) => [
		["default argument used", seen[0]?.text.includes("find it in this repository") === true],
	]);

	await scenario("9. Unknown option", ["-p", "/init --bogus"], (out) => [["explained", /unknown option --bogus/.test(out)]]);

	if (SUBAGENTS) {
		await scenario("10. custom-pi-subagent-package lists the copied agents (trusted project)", ["+subagents", "--approve", "-p", "/agents"], (out) => [
			["all eight project agents", EIGHT.every((f) => out.includes(`${f.replace(".md", "")} (project)`))],
			["the project scout replaces the packaged one", /scout \(project\) — Competition intelligence/.test(out)],
			["no warning about the subagent package", !/needs custom-pi-subagent-package/.test(out)],
		]);
	} else console.log("=== 10. skipped: custom-pi-subagent-package not found next to this package\n");

	writeFileSync(join(project, "train.py"), "print(1)\n");
	mkdirSync(join(project, "models"), { recursive: true });
	writeFileSync(join(project, "models", "fold0.pt"), "w");
	writeFileSync(join(project, "submission.csv"), "id,y\n");
	await scenario("11. Earlier work is detected (adopting a running competition)", ["-p", "/init"], (out) => {
		const path = join(workflowDir, "adopt-inventory.json");
		const inv = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
		return [
			["reported", /Earlier work found in this repository/.test(out) && /code\/notebooks: 1 \(train\.py\)/.test(out)],
			["inventory written", inv.code?.join() === "train.py" && inv.weights?.join() === "models/fold0.pt" && inv.submissions?.join() === "submission.csv"],
			["files copied by /init are not counted as earlier work", (inv.notes ?? []).length === 0 && (inv.code ?? []).every((f) => !f.startsWith(".pi"))],
		];
	});

	// ---- the durable workflow, in separate Pi processes, with fake agents --------------------------
	const state = () => JSON.parse(readFileSync(join(workflowDir, "state.json"), "utf8"));
	const statuses = () => Object.fromEntries(state().steps.map((s) => [s.key, s.status]));
	const agentCalls = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").trim().split("\n").filter(Boolean) : []);

	await scenario("12. /run start refuses an untrusted project", ["+fake-agents", "-p", "/run start https://www.kaggle.com/competitions/demo-comp --fresh"], (out) => [
		["explains /trust", /cannot start: this project is not trusted/.test(out)],
		["no state written", !existsSync(join(workflowDir, "state.json"))],
	]);

	await scenario("13. /run start (Kaggle URL): platform and slug from the URL, first step ready", ["+fake-agents", "--approve", "-p", "/run start https://www.kaggle.com/competitions/demo-comp --fresh"], (out) => [
		["started", /workflow started for demo-comp \(kaggle\)\. First step: r0\.scout \(scout\)/.test(out)],
		["state recorded", state().competition.slug === "demo-comp" && state().competition.platform === "kaggle" && statuses()["r0.scout"] === "pending"],
		["workflow.json exposes classic defaults, no removed options", !("agyEnabled" in JSON.parse(readFileSync(join(workflowDir, "workflow.json"), "utf8"))) && !("agyModel" in JSON.parse(readFileSync(join(workflowDir, "workflow.json"), "utf8"))) && JSON.parse(readFileSync(join(workflowDir, "workflow.json"), "utf8")).debateTurns === 2],
	]);

	await scenario("14. /step runs exactly one step (a new Pi process takes over the lock)", ["+fake-agents", "--approve", "-p", "/step"], (out) => [
		["the scout ran", /r0\.scout \(scout\): done/.test(out) && agentCalls().join() === "scout:r0.scout"],
		["the task carried the goal and the result file", readFileSync(join(root, "last-task.md"), "utf8").includes("**Goal: rank 1") && readFileSync(join(root, "last-task.md"), "utf8").includes("`.pi/competition/results/r0.scout.json`")],
		["the evaluation standard is next (before any idea is judged)", statuses()["r0.validation"] === "pending"],
	]);

	await scenario("15. /autoloop on runs until a step needs the user (Colab)", ["+fake-agents", "--approve", "-p", "/autoloop on"], (out) => {
		const s = statuses();
		return [
			["evaluation standard, two-party debate, plan, first experiment ran in order", agentCalls().slice(1).join() === "solver:r0.validation,reviewer:r0.validation-review,researcher:r1.research.t1,critic:r1.critic.t1,researcher:r1.research.t2,critic:r1.critic.t2,planner:r1.plan,solver:r1.e1.solve,trainer:r1.e1.train"],
			["the verified evaluation standard is recorded", JSON.parse(readFileSync(join(workflowDir, "evaluation.json"), "utf8")).mode === "ready" && state().evaluation.command === "python eval.py"],
			["fewer experiments than proposalsPerRound: accepted with a warning", /r1\.plan: the planner ordered 1 experiment\(s\) instead of 3 \(proposalsPerRound\)/.test(out)],
			["removed reviewer never invoked", !existsSync(AGY_INVOKED) && !existsSync(join(workflowDir, "agy-session.json"))],
			["Colab training waits for the user", s["r1.e1.train"] === "waiting_user" && /needs you: Upload colab\/r1\.ipynb/.test(out)],
			["autoloop stays on", state().autoloop === true],
		];
	});

	await scenario("16. /run status shows what waits for the user", ["+fake-agents", "--approve", "-p", "/run status"], (out) => [
		["competition line", /Competition: demo-comp \(https:\/\/www\.kaggle\.com\/competitions\/demo-comp\) · kaggle · AUC \(max\)/.test(out)],
		["waiting step with the instruction", /⏸ r1\.e1\.train \(trainer\) needs you: Upload colab\/r1\.ipynb.*\/run done r1\.e1\.train/.test(out)],
		["the evaluation mode and the round's experiments", /Evaluation: ready — 5-fold stratified, seed 42; scoring command: `python eval\.py`; baseline CV 0\.7/.test(out) && /Round 1 experiments: e1 proposal01 \(colab\) running/.test(out)],
		["discussions are not on a timer", /Discussions: read once at the start of each round/.test(out) && !/Next discussion check/.test(out)],
		["no agent ran", agentCalls().length === 10],
	]);

	await scenario(
		"16b. /run recheck with a check given as JSON (spaces, quotes) watches the job: checked at once in Pi's bash, nothing runs",
		["+fake-agents", "--approve", "-p", `/run recheck r1.e1.train '{"kind":"command","command":"echo still busy; echo running"}'`, "/run recheck r1.review", "/run recheck r1.e1.train {broken"],
		(out) => {
			const train = state().steps.find((x) => x.key === "r1.e1.train");
			return [
				["accepted with the check", /r1\.e1\.train: watching again with \{"kind":"command","command":"echo still busy; echo running"\}; first check now/.test(out)],
				["checked at once: running", /r1\.e1\.train: running/.test(out) && train?.wait?.lastCheck?.outcome === "running"],
				["the step waits on its new check", train?.status === "sleeping" && train?.wait?.check?.command === "echo still busy; echo running" && !train?.userAction],
				["an unknown step is refused", /no step r1\.review/.test(out)],
				["a broken check is refused", /the check must be JSON/.test(out)],
				["no agent ran", agentCalls().length === 10],
			];
		},
	);

	await scenario("17. /run done r1.e1.train continues: collect, review, submit (scored) → Progress.md → round 2: discussions once, debate, plan, next experiment", ["+fake-agents", "--approve", "-p", "/run done r1.e1.train"], () => {
		const s = statuses();
		const progress = existsSync(join(project, "docs", "Progress.md")) ? readFileSync(join(project, "docs", "Progress.md"), "utf8") : "";
		return [
			["round 1 finished", s["r1.e1.collect"] === "done" && s["r1.e1.review"] === "done" && s["r1.e1.submit"] === "done" && state().rounds[0].experiments[0].status === "scored" && !!state().rounds[0].closedAt],
			["round 2 started with ONE discussions check, then its debate and plan", agentCalls().slice(13).join() === "scout:r2.discussions,researcher:r2.research.t1,critic:r2.critic.t1,researcher:r2.research.t2,critic:r2.critic.t2,planner:r2.plan,solver:r2.e1.solve,trainer:r2.e1.train"],
			["the round-2 researcher got the recorded table of round 1", /\| e1 \| proposal01 \| colab \| scored \| 0\.79 \| 0\.8 \| 2 \|/.test(readFileSync(join(root, "tasks", "r2.research.t1.md"), "utf8")) && agentCalls().length === 21],
			["Progress.md from the recorded score", /Latest: LB \*\*0\.8\*\*, rank \*\*2\*\*, rank-1 score 0\.85/.test(progress) && existsSync(join(project, "docs", "assets", "progress-rank.svg"))],
			["round 2 reached Colab again and waits", s["r2.e1.train"] === "waiting_user" && state().round === 2],
			["journal has every transition", readFileSync(join(workflowDir, "journal.jsonl"), "utf8").split("\n").filter(Boolean).length > 30],
		];
	});

	await scenario("18. /run stop, then nothing runs", ["+fake-agents", "--approve", "-p", "/run stop"], (out) => [
		["stopped", /stopped\. \/run resume continues/.test(out) && state().status === "stopped" && state().autoloop === false],
	]);

	// With a UI (RPC mode forwards UI calls as JSON events): the live panel and the end-of-step lines.
	console.log("=== 19. With a UI: the live progress panel while an agent works, and a line when each step ends");
	{
		const events = await rpc(["/run resume", "/run done r2.e1.train"], (evs) => evs.some((e) => e.method === "notify" && /needs you/.test(e.message ?? "") && /r3\.e1\.train/.test(e.message ?? "")));
		const widgets = events.filter((e) => e.method === "setWidget" && e.widgetKey === "competition-live");
		const shown = widgets.filter((e) => Array.isArray(e.widgetLines));
		const collect = shown.filter((e) => /^🏁 r2\.e1\.collect · trainer · \d+s — downloading and checking the results, cleaning up$/.test(e.widgetLines[0]));
		const last = collect.at(-1)?.widgetLines ?? [];
		const notes = events.filter((e) => e.method === "notify").map((e) => e.message);
		const checks = [
			["the panel shows the running step, agent, time and purpose", collect.length > 0],
			["…model and account, pool, session", last[1] === "   anthropic-account-2/claude-opus-5-5:medium · pool anthropic · continues its session (4 msgs)"],
			["…the latest actions, the running one marked", last.includes("   ✓ read docs/Overview.md") && last.includes("   ▸ $ kaggle kernels output me/r2 -p .pi/competition/runs/r2")],
			["…usage", last.includes("   turns 2 · in 30k · out 2k · cache 25k · $0.12")],
			["the panel is removed after each step", widgets.filter((e) => !Array.isArray(e.widgetLines)).length >= 4 && !Array.isArray(widgets.at(-1)?.widgetLines)],
			["a line says when a step ends, and what is next", notes.some((n) => /^competition: ✓ r2\.e1\.collect \(trainer\) done after \d+s: files verified — next: r2\.e1\.review \(reviewer\)$/.test(n))],
			["the status bar follows the agent's actions", events.some((e) => e.method === "setStatus" && /^🏁 r2\.e1\.collect · trainer · \$ kaggle kernels output/.test(e.statusText ?? ""))],
		];
		for (const [label, ok] of checks) {
			console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
			if (!ok) failures++;
		}
		if (checks.some(([, ok]) => !ok)) console.log(JSON.stringify(collect.at(-1) ?? widgets.slice(0, 3), null, 1).slice(0, 2000));
		console.log();
	}

	console.log("=== 20. With a UI: /step works after /run stop, runs in the background, and /run stop --now stops the agent at once");
	{
		const t0 = Date.now();
		const events = await rpc(["/run stop", "/run retry r3.e1.train", "/step", "/run stop --now"], (evs) => evs.some((e) => e.method === "notify" && /r3\.e1\.train stopped; it runs again/.test(e.message ?? "")), 60_000, { FAKE_SLOW_MS: "30000" });
		const seconds = (Date.now() - t0) / 1000;
		const notes = events.filter((e) => e.method === "notify").map((e) => e.message ?? "");
		const s = state();
		const train = s.steps.find((x) => x.key === "r3.e1.train");
		const checks = [
			["/step returned at once and ran in the background", notes.some((n) => /running the next step in the background/.test(n))],
			["the step started even though the workflow had been stopped", notes.some((n) => /r3\.e1\.train → trainer/.test(n))],
			["/run stop --now was accepted while the agent worked", notes.some((n) => /stopping the agent working now/.test(n))],
			["the agent stopped long before it would have finished (30 s)", notes.some((n) => /r3\.e1\.train stopped; it runs again/.test(n)) && seconds < 25],
			["state: stopped, the step ready to run again", s.status === "stopped" && train?.status === "pending" && s.autoloop === false],
		];
		for (const [label, ok] of checks) {
			console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
			if (!ok) failures++;
		}
		if (checks.some(([, ok]) => !ok)) console.log(`  (${seconds.toFixed(1)}s) notes:\n${notes.map((n) => `    ${n.slice(0, 160)}`).join("\n")}\n  r3.e1.train: ${JSON.stringify(train)}`);
		console.log();
	}

	// No platform client is present: fake submitter returns needs_user. The explicit skip must not
	// invoke the submitter again, write a score, or consume a submission (real Pi command path).
	env.FAKE_SUBMIT_BLOCK = "1";
	await scenario("21. Resume then reach a blocked submission", ["+fake-agents", "--approve", "-p", "/run resume", "/run done r3.e1.train"], (out) => [
		["r3.e1.submit needs user", state().steps.find((s) => s.key === "r3.e1.submit")?.status === "waiting_user" && /r3\.e1\.submit needs you/.test(out)],
	]);
	const beforeSkip = agentCalls().length;
	await scenario("22. /run skip r3.e1.submit: the user declines the upload; next round runs without submitter", ["+fake-agents", "--approve", "-p", "/run skip r3.e1.submit Exact duplicate of a previously scored entry"], (out) => [
		["explicit decision recorded", /r3\.e1\.submit: skipped by your decision \(no upload\)/.test(out) && state().steps.find((s) => s.key === "r3.e1.submit")?.result?.source === "user"],
		["the experiment is recorded as skipped", state().rounds.find((r) => r.round === 3)?.experiments[0]?.status === "skipped"],
		["no submitter ran", !agentCalls().slice(beforeSkip).some((s) => s === "submitter:r3.e1.submit")],
		["next round planned", state().round === 4 && state().steps.find((s) => s.key === "r4.plan")?.status === "done"],
		["best score unchanged", state().best?.lb === 0.8],
		["journal has the reason", /"event":"user-skip-submission".*"reason":"Exact duplicate/.test(readFileSync(join(workflowDir, "journal.jsonl"), "utf8"))],
	]);

	writeFileSync(join(workflowDir, "workflow.json"), JSON.stringify({ agyEnabled: true, agyModel: "old-model" }));
	const beforeAgy = agentCalls().length;
	await scenario("23. Old AGY opt-in config is ignored with a warning", ["+fake-agents", "--approve", "-p", "/run stop", "/run start classic-demo --fresh", "/autoloop on"], (out) => [
		["classic two-turn order", agentCalls().slice(beforeAgy).join() === "scout:r0.scout,solver:r0.validation,reviewer:r0.validation-review,researcher:r1.research.t1,critic:r1.critic.t1,researcher:r1.research.t2,critic:r1.critic.t2,planner:r1.plan,solver:r1.e1.solve,trainer:r1.e1.train"],
		["helpful ignored-option warning", /agyEnabled is ignored.*removed/.test(out) && /agyModel is ignored.*removed/.test(out)],
		["no reviewer step or CLI", !state().steps.some((s) => s.kind === "agy") && !existsSync(AGY_INVOKED)],
	]);
	const seedLegacy = (status) => {
		const s = state();
		s.status = "active"; s.autoloop = false; s.round = 1; s.rounds = [];
		s.steps = s.steps.slice(0, 5); // scout, validation, validation-review, research.t1, critic.t1
		const critic = s.steps[4];
		critic.input = { ...critic.input, agyEnabled: true, debateTurns: 3, final: false };
		critic.result = { summary: "disputed", verdicts: [{ proposal: "proposal01", verdict: "disputed" }], consensus: true };
		const old = { key: "r1.agy.t1", kind: "agy", agent: "agy", round: 1, input: { ...critic.input }, status, retries: 2, createdAt: new Date().toISOString() };
		if (status === "sleeping") old.wait = { reason: "retry", check: { kind: "command", command: "MUST_NOT_RUN" }, nextCheckAt: "2020-01-01T00:00:00Z", checkEverySec: 30 };
		if (status === "waiting_user") old.userAction = "legacy failure";
		const history = { ...old, key: "r1.agy.history", status: "done", result: { summary: "historical review", verdicts: [] } };
		s.steps.push(history, old);
		writeFileSync(join(workflowDir, "state.json"), JSON.stringify(s));
		writeFileSync(join(workflowDir, "results/r1.agy.t1.json"), '{"summary":"unconfirmed evidence","consensus":true}');
		return JSON.stringify(history);
	};
	for (const status of ["pending", "running", "sleeping", "waiting_user"]) {
		const history = seedLegacy(status);
		const before = agentCalls().length;
		await scenario(`24.${status}. Restart migrates obsolete review, not its result`, ["+fake-agents", "--approve", "-p", "/run resume"], () => [
			["obsolete step explicitly skipped, never done", state().steps.find((s) => s.key === "r1.agy.t1")?.status === "skipped" && !state().steps.find((s) => s.key === "r1.agy.t1")?.result],
			["completed history unchanged", JSON.stringify(state().steps.find((s) => s.key === "r1.agy.history")) === history],
			["continues from critic through remaining classic cycles", agentCalls().slice(before).join() === "researcher:r1.research.t2,critic:r1.critic.t2,researcher:r1.research.t3,critic:r1.critic.t3,planner:r1.plan,solver:r1.e1.solve,trainer:r1.e1.train"],
			["no false consensus or removed CLI", state().steps.find((s) => s.kind === "plan")?.input.consensus !== true && !existsSync(AGY_INVOKED)],
			["migration journal preserves original status", readFileSync(join(workflowDir, "journal.jsonl"), "utf8").split("\n").some((line) => line.includes('"event":"legacy-agy-bypassed"') && JSON.parse(line).evidence.status === status)],
			["result file remains evidence", readFileSync(join(workflowDir, "results/r1.agy.t1.json"), "utf8") === '{"summary":"unconfirmed evidence","consensus":true}'],
		]);
	}
	seedLegacy("running");
	for (const file of ["agy-process-lease.json", "agy-process-unresolved.json"]) writeFileSync(join(workflowDir, file), '{"pid":123456,"reason":"test guard"}');
	const beforeGuard = agentCalls().length;
	const guardedState = readFileSync(join(workflowDir, "state.json"), "utf8");
	await scenario("25. Process guards block restart without any spawning or guard deletion", ["+fake-agents", "--approve", "-p", "/run resume"], (out) => [
		["resume rejected before any state mutation", readFileSync(join(workflowDir, "state.json"), "utf8") === guardedState],
		["user must verify all descendants", /ALL descendants.*restart Pi.*\/run resume/.test(out)],
		["no agents or removed CLI", agentCalls().length === beforeGuard && !existsSync(AGY_INVOKED)],
		["both guards retained", ["agy-process-lease.json", "agy-process-unresolved.json"].every((file) => readFileSync(join(workflowDir, file), "utf8") === '{"pid":123456,"reason":"test guard"}')],
	]);
	for (const guard of ["agy-process-lease.json", "agy-process-unresolved.json"]) for (const stopped of [false, true]) {
		// Disposable fixture only: each guard alone must block non-reviewer commands too.
		for (const file of ["agy-process-lease.json", "agy-process-unresolved.json"]) rmSync(join(workflowDir, file), { force: true });
		writeFileSync(join(workflowDir, guard), "guard evidence");
		const s = state();
		s.status = stopped ? "stopped" : "active"; s.autoloop = false;
		s.stopReason = stopped ? "legacy process guard remains" : undefined;
		const job = (kind) => ({ key: `r1.${kind}`, kind, agent: kind === "train" ? "trainer" : "submitter", round: 1, status: "waiting_user", createdAt: "2026-12-01T00:00:00Z", retries: 2,
			input: { key: "original-key", reviewKey: "r1.review" }, userAction: "verify original work" });
		s.steps = [job("train"), { ...job("submit"), quotaRecovery: { since: "2026-12-01T00:00:00Z", confirmationToken: "preserve-token" } }];
		writeFileSync(join(workflowDir, "state.json"), JSON.stringify(s));
		const before = readFileSync(join(workflowDir, "state.json"), "utf8");
		const journal = readFileSync(join(workflowDir, "journal.jsonl"), "utf8");
		const evidence = join(workflowDir, "results/r1.train.json");
		writeFileSync(evidence, "unconfirmed evidence");
		await scenario(`26.${guard}.${stopped}. Continuation commands cannot bypass process guard`, ["+fake-agents", "--approve", "-p",
			"/run done r1.train", "/run retry r1.train", `/run recheck r1.train '{"kind":"command","command":"echo complete"}'`,
			"/run done r1.submit", "/run retry r1.submit", "/run skip r1.submit decline", "/run resume", "/autoloop on", "/step", "/run start replacement --fresh",
		], (out) => [
			["all continuation commands rejected", (out.match(/legacy process guard remains/g) ?? []).length >= 10],
			["state and quota gate unchanged", readFileSync(join(workflowDir, "state.json"), "utf8") === before],
			["no transition or evidence archiving", readFileSync(join(workflowDir, "journal.jsonl"), "utf8") === journal && readFileSync(evidence, "utf8") === "unconfirmed evidence"],
			["guard retained, no spawning", readFileSync(join(workflowDir, guard), "utf8") === "guard evidence" && agentCalls().length === beforeGuard && !existsSync(AGY_INVOKED)],
		]);
	}
	await scenario("27. Status, disabling autoloop and stop remain available with a guard", ["+fake-agents", "--approve", "-p", "/run status", "/autoloop off", "/run stop"], (out) => [
		["status and stop available", /Competition:/.test(out) && /stopped\. \/run resume continues/.test(out)],
		["no continuation", state().status === "stopped" && !state().autoloop && state().steps[0].status === "waiting_user" && state().steps[1].quotaRecovery.confirmationToken === "preserve-token"],
		["guard retained", readFileSync(join(workflowDir, "agy-process-unresolved.json"), "utf8") === "guard evidence"],
	]);

	// ---- training reports in the main chat (no model, kept out of the model's context) ---------------
	for (const file of ["agy-process-lease.json", "agy-process-unresolved.json"]) rmSync(join(workflowDir, file), { force: true });
	env.FAKE_TRAIN_LAUNCH = "1";
	const checkFile = join(workflowDir, "fake-check.txt");
	writeFileSync(checkFile, ["epoch 3/10 loss 0.412 val_auc 0.801", "KAGGLE_API_TOKEN=KGAT_e2esecret0001", "ETA 1h10m", "running", ""].join("\n"));
	await scenario("28. A launched training posts a START report into the chat (no model request)", ["+fake-agents", "--approve", "-p", "/run stop", "/run start report-demo --fresh", "/autoloop on", "/autoloop off"], (out, seen) => [
		["training launched with a command check", state().steps.find((s) => s.key === "r1.e1.train")?.status === "sleeping" && state().steps.find((s) => s.key === "r1.e1.train")?.wait?.check?.kind === "command"],
		["start report", /🚀 Training started · r1\.e1\.train · report-demo\r?\nproposal proposal01 · on ssh\r?\npushed the training job\r?\ncheck: command `cat \.pi\/competition\/fake-check\.txt` · every 10m00s\r?\nnext check \d\d:\d\d · started \d\d:\d\d/.test(out)],
		["no model request for it", seen.length === 0],
	]);
	await scenario("29. A training check posts a PROGRESS report with the check's own lines, redacted; /run status shows the setting", ["+fake-agents", "--approve", "-p", "/run report-every 30m", "/run report-every default", "/run recheck r1.e1.train", "/run status"], (out, seen) => [
		["report-every accepted", /training progress reports: at most every 30m/.test(out) && /training progress reports: at every check/.test(out)],
		["progress report with the check's lines", /⏳ Training progress · r1\.e1\.train · report-demo\r?\nstatus running · running for \d+[sm]\S* · next check \d\d:\d\d\r?\nepoch 3\/10 loss 0\.412 val_auc 0\.801\r?\nKAGGLE_API_TOKEN=\*\*\*\r?\nETA 1h10m/.test(out)],
		["the key never shown", !out.includes("e2esecret0001")],
		["status shows the report setting", /Training reports in the chat: at every check \(\/run report-every/.test(out)],
		["no model request", seen.length === 0],
	]);
	writeFileSync(checkFile, ["epoch 10/10 loss 0.30 val_auc 0.830", "complete", ""].join("\n"));
	await scenario("30. The check says complete: FINAL report, then collect is next", ["+fake-agents", "--approve", "-p", "/run recheck r1.e1.train"], (out, seen) => [
		["final report", /✅ Training finished · r1\.e1\.train · report-demo\r?\nstatus complete · ran \d+[sm]\S* · next: collect the results\r?\nepoch 10\/10 loss 0\.30 val_auc 0\.830/.test(out)],
		["collect created", state().steps.find((s) => s.key === "r1.e1.collect")?.status === "pending"],
		["no model request", seen.length === 0],
	]);
	delete env.FAKE_TRAIN_LAUNCH;

	// ---- the round loop: several experiments, no pointless steps, a deferred submission, /run validation ----
	delete env.FAKE_SUBMIT_BLOCK;
	env.FAKE_TWO = "1";
	const beforeLoop = agentCalls().length;
	await scenario("31. A round of two CPU-only experiments: no trainer; e1's submission waits for the daily limit while e2 runs", ["+fake-agents", "--approve", "-p", "/run stop", "/run start loop-demo --fresh", "/autoloop on"], (out) => {
		const s = state();
		const round = s.rounds.find((r) => r.round === 1);
		return [
			["experiments one after another, straight from the solver to the reviewer", agentCalls().slice(beforeLoop).slice(-7).join() === "planner:r1.plan,solver:r1.e1.solve,reviewer:r1.e1.review,submitter:r1.e1.submit,solver:r1.e2.solve,reviewer:r1.e2.review,submitter:r1.e2.submit"],
			["no trainer ran", !agentCalls().slice(beforeLoop).some((c) => c.startsWith("trainer:"))],
			["e1 deferred (same step sleeps until the reset), e2 scored", round?.experiments.map((e) => e.status).join() === "deferred,scored" && s.steps.find((x) => x.key === "r1.e1.submit")?.status === "sleeping"],
			["the round is still open", s.round === 1 && !round?.closedAt && !s.steps.some((x) => x.round === 2)],
			["said so", /r1\.e1\.submit: daily submission limit reached; it is submitted after \d\d:\d\d \(same key\), the round continues meanwhile/.test(out)],
			["a report in the chat says the submission is deferred, and until when", /⏸ Submission deferred · r1\.e1\.submit · loop-demo\r?\nproposal proposal01 · key loop-demo-r1-e1-a1\r?\ndaily submission limit reached: no submissions left today\r?\nnothing was uploaded; it is submitted after [\d: -]+ with the same key\r?\nnext: round 1 goes on with e2 \(proposal02\), in progress/.test(out)],
			["a report gives e2's score: LB, rank, gap, CV, what is next", /🏁 Score · r1\.e2\.submit · loop-demo\r?\nproposal proposal02 · key loop-demo-r1-e2-a1\r?\nLB 0\.86 · rank 2 · rank-1 score 0\.85 \(gap 0\.01\)\r?\nfirst scored submission — new best\r?\nCV 0\.78 · LB − CV \+0\.08\r?\nnext: round 1 closes when e1 \(submission deferred\) is settled/.test(out)],
			// The fake submitter named a reset 8 seconds away: the step still waits at least 30 minutes (no spinning).
			["the wait is at least 30 minutes, whatever reset time the agent names", Date.parse(s.steps.find((x) => x.key === "r1.e1.submit")?.wait?.nextCheckAt ?? 0) - Date.now() > 25 * 60_000],
		];
	});
	{
		// The daily limit "resets": move the wake time of the waiting step into the past (as if 30 minutes had gone by).
		const s = state();
		s.steps.find((x) => x.key === "r1.e1.submit").wait.nextCheckAt = new Date(Date.now() - 1000).toISOString();
		writeFileSync(join(workflowDir, "state.json"), JSON.stringify(s));
	}
	await scenario("32. After the reset the deferred submission runs; the round closes on its best score; round 2 starts with one discussions check", ["+fake-agents", "--approve", "-p", "/autoloop on", "/run status", "/run validation", "/run validation rebuild", "/run validation"], (out) => {
		const s = state();
		const round = s.rounds.find((r) => r.round === 1);
		const after = agentCalls().slice(beforeLoop);
		return [
			["the deferred submission ran first, with the same key", after.filter((c) => c === "submitter:r1.e1.submit").length === 2 && s.steps.find((x) => x.key === "r1.e1.submit")?.input.key === "loop-demo-r1-e1-a1"],
			["round 1 closed: both scored, best LB 0.9", round?.experiments.map((e) => `${e.status}:${e.lb}`).join() === "scored:0.9,scored:0.86" && s.best.lb === 0.9 && /round 1 finished: 2 of 2 experiment\(s\) scored, best LB 0\.9 \(e1 proposal01\) — new best/.test(out)],
			["round 2: discussions exactly once, then the debate", after.filter((c) => c.startsWith("scout:")).join() === "scout:r0.scout,scout:r2.discussions" && after.indexOf("scout:r2.discussions") < after.indexOf("researcher:r2.research.t1")],
			["the round-2 researcher was given round 1's recorded table", /\| e1 \| proposal01 \| ssh \| scored \| 0\.81 \| 0\.9 \| 2 \|/.test(readFileSync(join(root, "tasks", "r2.research.t1.md"), "utf8"))],
			["the score report compares with the previous best", /🏁 Score · r1\.e1\.submit · loop-demo\r?\nproposal proposal01 · key loop-demo-r1-e1-a1\r?\nLB 0\.9 · rank 2 · rank-1 score 0\.85 \(gap 0\.05\)\r?\nprevious best LB 0\.86 \(round 1\): \+0\.04 — new best\r?\nCV 0\.81 · LB − CV \+0\.09\r?\nnext: round 1 is finished; round 2 starts with the discussions check/.test(out)],
			["/run status shows the round", /Round 2 experiments: e1 proposal01 \(colab\) running/.test(out)],
			["/run validation shows the standard", /Evaluation standard: ready — 5-fold stratified, seed 42/.test(out) && /built by r0\.validation, verified by r0\.validation-review/.test(out)],
			["/run validation rebuild is recorded for the next round", /built and verified at the start of the next round \(now: ready\)/.test(out) && s.evaluation.rebuild === true && /rebuild requested/.test(out)],
			["Progress.md has both submissions", /\| 1 \| proposal01 \| 0\.81 \| 0\.9 \|/.test(readFileSync(join(project, "docs", "Progress.md"), "utf8")) && /\| 1 \| proposal02 \| 0\.78 \| 0\.86 \|/.test(readFileSync(join(project, "docs", "Progress.md"), "utf8"))],
		];
	});

	// ---- a score that comes later: checked by code at the configured interval, reported in the chat ----
	env.FAKE_SCORE_LATER = "1";
	const scoreFile = join(workflowDir, "fake-score.txt");
	const journal = () => readFileSync(join(workflowDir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	await scenario("33. A submission whose score is not there yet: a SUBMITTED report, a code check every 30 minutes, the next experiment not held back", ["+fake-agents", "--approve", "-p", "/run stop", "/run start score-demo --fresh", "/autoloop on", "/run status"], (out, seen) => {
		const s = state();
		const report = s.steps.find((x) => x.key === "r1.e1.report");
		return [
			["both experiments submitted, one after another; nobody waits for a score", agentCalls().slice(-6).join() === "solver:r1.e1.solve,reviewer:r1.e1.review,submitter:r1.e1.submit,solver:r1.e2.solve,reviewer:r1.e2.review,submitter:r1.e2.submit"],
			["the score step sleeps on the submitter's code check, every 30 minutes (scoreCheckMinutes)", report?.status === "sleeping" && report.wait.check.kind === "command" && report.wait.checkEverySec === 1800 && Date.parse(report.wait.nextCheckAt) - Date.now() > 25 * 60_000],
			["submitted report: key, file, how and when the score is looked for", /📤 Submitted · r1\.e1\.submit · score-demo\r?\nproposal proposal01 · key score-demo-r1-e1-a1 · submission\.csv\r?\nuploaded, the platform is scoring it\r?\nscore check: command `cat \.pi\/competition\/fake-score\.txt` \(no model\) · every 30m00s · first at [\d: -]+ · asks you after 24h without a score\r?\nnext: round 1 goes on with e2 \(proposal02\), in progress/.test(out)],
			["/run status lists the pending score checks and their next check", /Score checks \(every 30m, for 24h at most\):\r?\n\s+⏳ r1\.e1\.report · proposal01 · key score-demo-r1-e1-a1 · command \(no model\) · next check [\d: -]+ · waiting \d+s\r?\n\s+⏳ r1\.e2\.report · proposal02 · key score-demo-r1-e2-a1 · command \(no model\) · next check [\d: -]+/.test(out)],
			["no model request", seen.length === 0],
		];
	});
	writeFileSync(scoreFile, "complete\n");
	await scenario("34. The check finds the score: the submitter reads it once, a SCORE report says what it is worth and what happens next", ["+fake-agents", "--approve", "-p", "/run recheck r1.e1.report"], (out, seen) => [
		["the submitter read the score (one run)", agentCalls().at(-1) === "submitter:r1.e1.report" && state().rounds[0].experiments.map((e) => e.status).join() === "scored,scoring"],
		["score report", /🏁 Score · r1\.e1\.report · score-demo\r?\nproposal proposal01 · key score-demo-r1-e1-a1\r?\nLB 0\.88 · rank 3 · rank-1 score 0\.95 \(gap 0\.07\)\r?\nfirst scored submission — new best\r?\nCV 0\.81 · LB − CV \+0\.07\r?\nnext: round 1 closes when e2 \(score awaited\) is settled/.test(out)],
		["the report made no model request of the main chat", seen.length === 0],
	]);

	// ---- the deadline notice: 5 days before the deadline the user decides how to go on ----------------
	{
		// The deadline is 4.9 days away (as if the project were opened again late), and e2's score check is due.
		const s = state();
		s.competition.deadline = new Date(Date.now() + 4.9 * 86_400_000).toISOString();
		s.steps.find((x) => x.key === "r1.e2.report").wait.nextCheckAt = new Date(Date.now() - 1000).toISOString();
		writeFileSync(join(workflowDir, "state.json"), JSON.stringify(s));
	}
	const beforeNotice = agentCalls().length;
	const WAITING = /the deadline is in 4d 2\dh: WAITING FOR YOUR DECISION — \/run deadline continue \| final \| stop \(what is in progress finishes; no new experiment and no new round starts until then\)/;
	await scenario("35. Resumed 4.9 days before the deadline: ONE notice; what is in progress finishes; round 2 is not started by /run resume, /autoloop on or /step", ["+fake-agents", "--approve", "-p", "/run resume", "/autoloop on", "/step", "/run status", "/run deadline"], (out, seen) => {
		const s = state();
		const notice = /⏰ Deadline in 4d 2\dh · score-demo\r?\nfinal deadline: \d{4}-\d\d-\d\d \d\d:\d\d \(local time\) · this notice comes 5 days before it \(deadlineNoticeDays\)\r?\nbest LB 0\.88 \(round 1 e1, proposal01\) · rank 3 · rank-1 score 0\.95, gap 0\.07 · leaderboard read [\d: -]+\r?\nsubmissions today \(UTC day\): \d of 5, counted from this workflow\r?\nexperiments: 1 in progress, 0 queued — round 1: e1 proposal01 \(ssh\) scored LB 0\.88 · e2 proposal02 \(ssh\) scoring[^\r\n]*\r?\nThe workflow finishes what is in progress \(the experiment being worked on, launched trainings, score checks, deferred submissions\) and starts NO new experiment and NO new round until you decide:\r?\n\s+\/run deadline continue   keep running rounds as before \(the final phase still starts 48h before the deadline\)\r?\n\s+\/run deadline final      switch to the final phase now: choose and secure the final submissions\r?\n\s+\/run deadline stop       stop the workflow after collecting and cleaning up what is launched/;
		return [
			["the notice: time left, deadline in local time, best LB, rank, gap, submissions today, experiments, the three commands", notice.test(out)],
			["what was in progress finished: e2's due score check ran and its score was read", agentCalls().slice(beforeNotice).join() === "submitter:r1.e2.report" && s.rounds[0].experiments.map((e) => e.status).join() === "scored,scored" && !!s.rounds[0].closedAt],
			["round 2 was NOT started (no step, no agent), whatever was typed", !s.steps.some((x) => x.round === 2) && s.rounds.find((r) => r.round === 2)?.held === true && s.status === "active"],
			["the log says so", /round 2 is NOT started: the deadline is in 4d 2\dh: WAITING FOR YOUR DECISION/.test(out)],
			["/step says what it waits for", new RegExp("nothing to run now: " + WAITING.source).test(out)],
			["/run status says it too", new RegExp("⏰ Deadline \\(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d local\\): " + WAITING.source).test(out)],
			["posted once as a report; /run deadline shows it again", out.split("⏰ Deadline in 4d").length - 1 === 2 && journal().filter((e) => e.event === "deadline-notice").length === 1],
			["state: noticed, not decided", !!s.deadlineNotice?.at && s.deadlineNotice.decision === undefined],
			["no model request", seen.length === 0],
		];
	});
	console.log("=== 36. With a UI: the status line and a line above the editor say that the workflow waits for /run deadline");
	{
		const events = await rpc(["/run status"], (evs) => evs.some((e) => e.method === "setWidget" && e.widgetKey === "competition-deadline" && Array.isArray(e.widgetLines)), 30_000);
		const widget = events.filter((e) => e.method === "setWidget" && e.widgetKey === "competition-deadline" && Array.isArray(e.widgetLines)).at(-1)?.widgetLines ?? [];
		const checks = [
			["the line above the editor", widget.length === 1 && new RegExp("^⏰ competition: " + WAITING.source + "$").test(widget[0])],
			["the status line", events.some((e) => e.method === "setStatus" && e.statusText === "🏁 ⏰ waits for /run deadline continue|final|stop")],
			["still nothing started", !state().steps.some((x) => x.round === 2) && agentCalls().length === beforeNotice + 1],
		];
		for (const [label, ok] of checks) {
			console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
			if (!ok) failures++;
		}
		console.log();
	}
	delete env.FAKE_TWO;
	delete env.FAKE_SCORE_LATER;
	await scenario("37. /run deadline final: journaled; round 2 starts and every agent is told it is the final phase", ["+fake-agents", "--approve", "-p", "/run deadline final", "/run status"], (out) => {
		const s = state();
		const decisions = journal().filter((e) => e.event === "deadline-decision");
		const task = (key) => (existsSync(join(root, "tasks", `${key}.md`)) ? readFileSync(join(root, "tasks", `${key}.md`), "utf8") : "");
		return [
			["the answer says what happens", /deadline decision: final — the final phase starts now \(4d 2\dh to the deadline\): every agent is told to favour choosing and securing the final submissions over new long experiments\. Started: r2\.discussions\./.test(out)],
			["journaled", decisions.length === 1 && decisions[0].decision === "final" && decisions[0].previous === null && s.deadlineNotice.decision === "final"],
			["round 2 ran: discussions, debate, plan, the experiment", agentCalls().slice(beforeNotice + 1, beforeNotice + 3).join() === "scout:r2.discussions,researcher:r2.research.t1" && s.steps.some((x) => x.key === "r2.e1.solve" && x.status === "done")],
			["the planner (and the others) were told it is the final phase", [task("r2.discussions"), task("r2.plan"), task("r2.e1.solve")].every((t) => /\*\*Final phase:\*\* the user switched to the final phase \(about 11\d hours left\)/.test(t))],
			["/run status shows the decision", /⏰ Deadline \(\d{4}-\d\d-\d\d \d\d:\d\d local, in 4d 2\dh\): your decision: final \(final phase\)/.test(out)],
			["the notice was not posted again", !/⏰ Deadline in 4d/.test(out)],
		];
	});
} finally {
	server.close();
	if (KEEP) console.log(`Kept: ${root}`);
	else rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
