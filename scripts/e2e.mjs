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

// ---- run pi -----------------------------------------------------------------------------------
const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
delete env.PI_PROVIDER; // set by a parent Pi for its shell commands; would select its model here
delete env.PI_MODEL;

function killTree(child) {
	if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
	else child.kill("SIGKILL");
}

function pi(...args) {
	const extra = args[0] === "+subagents" ? (args.shift(), ["-e", SUBAGENTS]) : [];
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
		[".gitignore keeps docs/ and results local", /^docs\/$/m.test(gitignore()) && /^\.pi\/competition\/runs\/$/m.test(gitignore())],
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
} finally {
	server.close();
	if (KEEP) console.log(`Kept: ${root}`);
	else rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
