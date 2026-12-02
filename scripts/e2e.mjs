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
	`import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const ROOT = ${JSON.stringify(root)};
const answer = (key) => {
	if (key.endsWith(".scout")) return { summary: "read the page", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false, deadline: "2099-01-01T00:00:00Z", dailySubmissionLimit: 5 };
	if (key.includes(".research")) return { summary: "ideas", proposals: ["proposal01"] };
	if (key.includes(".critic")) return { summary: "verdicts", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true };
	if (key.includes(".plan")) return { summary: "run on colab", action: "run", proposal: "proposal01", location: "colab", reason: "needs a big GPU" };
	if (key.includes(".solve")) return { summary: "implemented", commit: "abc123" };
	if (key.includes(".train")) return { summary: "notebook ready", status: "needs_user", location: "colab", message: "Upload colab/r1.ipynb, fill the placeholders, run it, put the zip in .pi/competition/runs/" };
	if (key.includes(".collect")) return { summary: "files verified", status: "ok", localPath: ".pi/competition/runs/r1", cv: 0.79, cleanup: { done: true, remaining: [] } };
	if (key.includes(".review")) return { summary: "sound", verdict: "pass" };
	if (key.includes(".submit")) return process.env.FAKE_SUBMIT_BLOCK ? { summary: "login blocked", status: "needs_user", message: "Sign in to the platform" } : { summary: "submitted", status: "scored", lb: 0.8, rank: 2, top1: 0.85 };
	return { summary: "checked", important: false };
};
export default function (pi) {
	pi.registerTool({ name: "subagent", label: "subagent", description: "fake", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
	pi.events.on("subagents:run", async (req) => {
		const m = /\`(\\.pi\\/competition\\/results\\/([^\`]+)\\.json)\`/.exec(req.task);
		if (!m) return req.reply({ status: "failed", output: "", error: "no result path" });
		appendFileSync(join(ROOT, ${JSON.stringify(CALLS_NAME)}), req.agent + ":" + m[2] + "\\n");
		writeFileSync(join(ROOT, "last-task.md"), req.task);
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
		writeFileSync(path, JSON.stringify(answer(m[2])));
		req.reply({ status: "done", output: "ok", agent: req.agent });
	});
}
`,
);

const FAKE_AGY = join(root, "fake-agy.mjs");
writeFileSync(
	FAKE_AGY,
	`import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
if (get("--input-format") !== "stream-json" || get("--output-format") !== "stream-json" || !args.includes("--print=")) throw new Error("requires stream-json input/output and --print=");
const resumed = readFileSync(${JSON.stringify(CALLS)}, "utf8").includes("agy:");
if (resumed ? get("--conversation") !== "agy-e2e-conversation" : args.includes("--conversation")) throw new Error("first print starts new; resume requires explicit saved ID");
let input = "";
for await (const chunk of process.stdin) input += chunk;
const messages = input.trim().split(/\\r?\\n/).map((line) => JSON.parse(line));
if (messages.length !== 1) throw new Error("expected one prompt");
const msg = messages[0].message;
if (messages[0].event !== "user" || msg?.role !== "user" || typeof msg.content !== "string") throw new Error("expected AGY user event with string content");
const task = msg.content;
const m = /# Workflow step (\\S+)/.exec(task);
if (!m || !task.includes("Exact expected active proposal IDs: [\\"proposal01\\"]") || task.includes("write the JSON result to")) throw new Error("invalid output-only review task");
appendFileSync(${JSON.stringify(CALLS)}, "agy:" + m[1] + "\\n");
const review = { summary: "carbon ok", verdicts: [{ proposal: "proposal01", verdict: "accepted" }], consensus: true };
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify(review), conversation_id: get("--conversation") ?? "agy-e2e-conversation", usage: { input_tokens: 1000, output_tokens: 200 } } }));
`,
);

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
		["workflow.json written with AGY disabled and implicit legacy count", JSON.parse(readFileSync(join(workflowDir, "workflow.json"), "utf8")).agyEnabled === false && JSON.parse(readFileSync(join(workflowDir, "workflow.json"), "utf8")).debateTurns === undefined],
	]);

	await scenario("14. /step runs exactly one step (a new Pi process takes over the lock)", ["+fake-agents", "--approve", "-p", "/step"], (out) => [
		["the scout ran", /r0\.scout \(scout\): done/.test(out) && agentCalls().join() === "scout:r0.scout"],
		["the task carried the goal and the result file", readFileSync(join(root, "last-task.md"), "utf8").includes("**Goal: rank 1") && readFileSync(join(root, "last-task.md"), "utf8").includes("`.pi/competition/results/r0.scout.json`")],
		["the debate is next", statuses()["r0.research.t1"] === "pending"],
	]);

	await scenario("15. /autoloop on runs until a step needs the user (Colab)", ["+fake-agents", "--approve", "-p", "/autoloop on"], (out) => {
		const s = statuses();
		return [
			["default legacy two-party debate, plan, solve ran in order", agentCalls().slice(1).join() === "researcher:r0.research.t1,critic:r0.critic.t1,researcher:r0.research.t2,critic:r0.critic.t2,planner:r1.plan,solver:r1.solve,trainer:r1.train"],
			["AGY never invoked when disabled", !existsSync(join(workflowDir, "agy-session.json"))],
			["Colab training waits for the user", s["r1.train"] === "waiting_user" && /needs you: Upload colab\/r1\.ipynb/.test(out)],
			["autoloop stays on", state().autoloop === true],
		];
	});

	await scenario("16. /run status shows what waits for the user", ["+fake-agents", "--approve", "-p", "/run status"], (out) => [
		["competition line", /Competition: demo-comp \(https:\/\/www\.kaggle\.com\/competitions\/demo-comp\) · kaggle · AUC \(max\)/.test(out)],
		["waiting step with the instruction", /⏸ r1\.train \(trainer\) needs you: Upload colab\/r1\.ipynb.*\/run done r1\.train/.test(out)],
		["no agent ran", agentCalls().length === 8],
	]);

	await scenario(
		"16b. /run recheck with a check given as JSON (spaces, quotes) watches the job: checked at once in Pi's bash, nothing runs",
		["+fake-agents", "--approve", "-p", `/run recheck r1.train '{"kind":"command","command":"echo still busy; echo running"}'`, "/run recheck r1.review", "/run recheck r1.train {broken"],
		(out) => {
			const train = state().steps.find((x) => x.key === "r1.train");
			return [
				["accepted with the check", /r1\.train: watching again with \{"kind":"command","command":"echo still busy; echo running"\}; first check now/.test(out)],
				["checked at once: running", /r1\.train: running/.test(out) && train?.wait?.lastCheck?.outcome === "running"],
				["the step waits on its new check", train?.status === "sleeping" && train?.wait?.check?.command === "echo still busy; echo running" && !train?.userAction],
				["an unknown step is refused", /no step r1\.review/.test(out)],
				["a broken check is refused", /the check must be JSON/.test(out)],
				["no agent ran", agentCalls().length === 8],
			];
		},
	);

	await scenario("17. /run done r1.train continues: collect, review, submit (scored) → Progress.md → next round", ["+fake-agents", "--approve", "-p", "/run done r1.train"], () => {
		const s = statuses();
		const progress = existsSync(join(project, "docs", "Progress.md")) ? readFileSync(join(project, "docs", "Progress.md"), "utf8") : "";
		return [
			["round 1 finished", s["r1.collect"] === "done" && s["r1.review"] === "done" && s["r1.submit"] === "done"],
			["Progress.md from the recorded score", /Latest: LB \*\*0\.8\*\*, rank \*\*2\*\*, rank-1 score 0\.85/.test(progress) && existsSync(join(project, "docs", "assets", "progress-rank.svg"))],
			["round 2 reached Colab again and waits", s["r2.train"] === "waiting_user" && state().round === 2],
			["journal has every transition", readFileSync(join(workflowDir, "journal.jsonl"), "utf8").split("\n").filter(Boolean).length > 30],
		];
	});

	await scenario("18. /run stop, then nothing runs", ["+fake-agents", "--approve", "-p", "/run stop"], (out) => [
		["stopped", /stopped\. \/run resume continues/.test(out) && state().status === "stopped" && state().autoloop === false],
	]);

	// With a UI (RPC mode forwards UI calls as JSON events): the live panel and the end-of-step lines.
	console.log("=== 19. With a UI: the live progress panel while an agent works, and a line when each step ends");
	{
		const events = await rpc(["/run resume", "/run done r2.train"], (evs) => evs.some((e) => e.method === "notify" && /needs you/.test(e.message ?? "") && /r3\.train/.test(e.message ?? "")));
		const widgets = events.filter((e) => e.method === "setWidget" && e.widgetKey === "competition-live");
		const shown = widgets.filter((e) => Array.isArray(e.widgetLines));
		const collect = shown.filter((e) => /^🏁 r2\.collect · trainer · \d+s — downloading and checking the results, cleaning up$/.test(e.widgetLines[0]));
		const last = collect.at(-1)?.widgetLines ?? [];
		const notes = events.filter((e) => e.method === "notify").map((e) => e.message);
		const checks = [
			["the panel shows the running step, agent, time and purpose", collect.length > 0],
			["…model and account, pool, session", last[1] === "   anthropic-account-2/claude-opus-5-5:medium · pool anthropic · continues its session (4 msgs)"],
			["…the latest actions, the running one marked", last.includes("   ✓ read docs/Overview.md") && last.includes("   ▸ $ kaggle kernels output me/r2 -p .pi/competition/runs/r2")],
			["…usage", last.includes("   turns 2 · in 30k · out 2k · cache 25k · $0.12")],
			["the panel is removed after each step", widgets.filter((e) => !Array.isArray(e.widgetLines)).length >= 4 && !Array.isArray(widgets.at(-1)?.widgetLines)],
			["a line says when a step ends, and what is next", notes.some((n) => /^competition: ✓ r2\.collect \(trainer\) done after \d+s: files verified — next: r2\.review \(reviewer\)$/.test(n))],
			["the status bar follows the agent's actions", events.some((e) => e.method === "setStatus" && /^🏁 r2\.collect · trainer · \$ kaggle kernels output/.test(e.statusText ?? ""))],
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
		const events = await rpc(["/run stop", "/run retry r3.train", "/step", "/run stop --now"], (evs) => evs.some((e) => e.method === "notify" && /r3\.train stopped; it runs again/.test(e.message ?? "")), 60_000, { FAKE_SLOW_MS: "30000" });
		const seconds = (Date.now() - t0) / 1000;
		const notes = events.filter((e) => e.method === "notify").map((e) => e.message ?? "");
		const s = state();
		const train = s.steps.find((x) => x.key === "r3.train");
		const checks = [
			["/step returned at once and ran in the background", notes.some((n) => /running the next step in the background/.test(n))],
			["the step started even though the workflow had been stopped", notes.some((n) => /r3\.train → trainer/.test(n))],
			["/run stop --now was accepted while the agent worked", notes.some((n) => /stopping the agent working now/.test(n))],
			["the agent stopped long before it would have finished (30 s)", notes.some((n) => /r3\.train stopped; it runs again/.test(n)) && seconds < 25],
			["state: stopped, the step ready to run again", s.status === "stopped" && train?.status === "pending" && s.autoloop === false],
		];
		for (const [label, ok] of checks) {
			console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
			if (!ok) failures++;
		}
		if (checks.some(([, ok]) => !ok)) console.log(`  (${seconds.toFixed(1)}s) notes:\n${notes.map((n) => `    ${n.slice(0, 160)}`).join("\n")}\n  r3.train: ${JSON.stringify(train)}`);
		console.log();
	}

	// No platform client is present: fake submitter returns needs_user. The explicit skip must not
	// invoke the submitter again, write a score, or consume a submission (real Pi command path).
	env.FAKE_SUBMIT_BLOCK = "1";
	await scenario("21. Resume then reach a blocked submission", ["+fake-agents", "--approve", "-p", "/run resume", "/run done r3.train"], (out) => [
		["r3.submit needs user", state().steps.find((s) => s.key === "r3.submit")?.status === "waiting_user" && /r3\.submit needs you/.test(out)],
	]);
	const beforeSkip = agentCalls().length;
	await scenario("22. /run skip r3.submit: the user declines the upload; next round runs without submitter", ["+fake-agents", "--approve", "-p", "/run skip r3.submit Exact duplicate of a previously scored entry"], (out) => [
		["explicit decision recorded", /r3\.submit: skipped by your decision \(no upload\)/.test(out) && state().steps.find((s) => s.key === "r3.submit")?.result?.source === "user"],
		["no submitter ran", !agentCalls().slice(beforeSkip).some((s) => s === "submitter:r3.submit")],
		["next round planned", state().round === 4 && state().steps.find((s) => s.key === "r4.plan")?.status === "done"],
		["best score unchanged", state().best?.lb === 0.8],
		["journal has the reason", /"event":"user-skip-submission".*"reason":"Exact duplicate/.test(readFileSync(join(workflowDir, "journal.jsonl"), "utf8"))],
	]);

	// Opt in only for a NEW debate: the earlier scenarios proved the default legacy path.
	writeFileSync(join(workflowDir, "workflow.json"), JSON.stringify({ agyEnabled: true }));
	const beforeAgy = agentCalls().length;
	await scenario("23. Opt-in AGY uses stdin JSON review, engine publishes it, then planner", ["+fake-agents", "--approve", "-p", "/run stop", "/run start agy-demo --fresh", "/autoloop on"], () => [
		["three-way order", agentCalls().slice(beforeAgy).join() === "scout:r0.scout,researcher:r0.research.t1,critic:r0.critic.t1,agy:r0.agy.t1,planner:r1.plan,solver:r1.solve,trainer:r1.train"],
		["canonical AGY JSON accepted", state().steps.find((s) => s.kind === "agy")?.result?.summary === "carbon ok" && existsSync(join(workflowDir, "results/r0.agy.t1.json"))],
		["engine consensus", state().steps.find((s) => s.kind === "plan")?.input?.consensus === true],
		["AGY headless conversation persisted", existsSync(join(workflowDir, "agy-session.json"))],
	]);
	await scenario("24. Later AGY review resumes the explicit saved conversation", ["+fake-agents", "--approve", "-p", "/run stop", "/run start agy-resume-demo --fresh", "/autoloop on"], () => [
		["resumed review accepted", state().steps.find((s) => s.kind === "agy")?.status === "done"],
		["conversation retained", existsSync(join(workflowDir, "agy-session.json")) && JSON.parse(readFileSync(join(workflowDir, "agy-session.json"), "utf8")).conversationId === "agy-e2e-conversation"],
	]);
} finally {
	server.close();
	if (KEEP) console.log(`Kept: ${root}`);
	else rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
