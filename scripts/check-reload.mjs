// Real-Pi check: /reload while a workflow step's agent is running.
//
//   node scripts/check-reload.mjs [--keep]
//   SUBAGENT_PKG=<path> MULTI_ACCOUNT_PKG=<path> COMPETITION_PKG=<path> node scripts/check-reload.mjs
//
// Runs real `pi` (RPC mode, so there is a UI and the workflow runs in the background) with the REAL
// custom-pi-subagent-package and custom-multi-account-package (sibling folders) and a fake Anthropic
// upstream. Touches nothing in your real ~/.pi.
//
// Scenario (what happened in a real project): autoloop runs r0.scout; while the scout's model request
// is open, Pi reloads its extensions. Expected:
//   - the agent of the old extension is stopped (its request is closed) and its session lock released
//   - the reloaded workflow resumes the step by itself and finishes it; the next step starts
//   - the step never fails with `agent "scout" is already running`, never needs the user
//   - no engine of the old extension keeps working (no "ctx is stale" attempts, one writer)
// The env variables let the same check run against older package versions (it fails before
// subagent 0.4.2 / competition 0.3.10).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sibling = (names) => names.map((n) => join(HERE, "..", n)).find((p) => existsSync(join(p, "extensions", "index.ts")));
const COMP = resolve(process.env.COMPETITION_PKG ?? HERE);
const SUB = resolve(process.env.SUBAGENT_PKG ?? sibling(["custom-pi-subagent-package", "pi-subagent-package"]) ?? "");
const MULTI = resolve(process.env.MULTI_ACCOUNT_PKG ?? sibling(["custom-multi-account-package", "multi-account-package"]) ?? "");
for (const [name, p] of [["subagent package", SUB], ["multi-account package", MULTI], ["competition package", COMP]]) {
	if (!existsSync(join(p, "extensions", "index.ts"))) {
		console.error(`${name} not found at ${p}`);
		process.exit(1);
	}
}
const KEEP = process.argv.includes("--keep");
const version = (p) => JSON.parse(readFileSync(join(p, "package.json"), "utf8")).version;
/** The zombie run of an unfixed version answers after this long (so the check also ends there). */
const HOLD_MS = 25_000;
const LIMIT_MS = 280_000;
/** A step asking for the user ("… needs you: …"), not the autoloop text "… or needs you". */
const NEEDS_USER = /rd+.[w.]+ needs you:/;

// ---- fake Anthropic upstream --------------------------------------------------------------------
// An agent's first request for r0.scout is held open (the agent "works"). Every later request is
// answered: first a `write` tool call with the step's result file, then a closing text.
const RESULTS = {
	scout: { summary: "read the page", dataReady: true, metricName: "AUC", metricDirection: "max", codeCompetition: false, deadline: "2099-01-01T00:00:00Z", dailySubmissionLimit: 5 },
	// The step after the scout: the solver builds the shared evaluation standard.
	validation: { summary: "5-fold split and scorer", status: "ready", scheme: "5-fold stratified, seed 42", command: "python eval.py", metricsPath: "outputs/metrics.json" },
};
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const upstreamLog = [];
let held; // the held request: { closedEarly, answered }
let onFirstAgentRequest = () => {};
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? (typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => c.text ?? "").join(""))).join(" "));
const server = http.createServer((req, res) => {
	let raw = "";
	req.on("data", (c) => (raw += c));
	req.on("end", () => {
		const body = JSON.parse(raw || "{}");
		const all = (body.messages ?? []).map((m) => textOf(m.content)).join("\n");
		const step = /`\.pi\/competition\/results\/([^`]+)\.json`/.exec(all)?.[1];
		// Pi may append a trailing system message: the last user/assistant message decides.
		const last = (body.messages ?? []).filter((m) => m.role !== "system").at(-1);
		const afterTool = Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_result");
		const entry = { at: at(), step: step ?? "(main)", afterTool, outcome: "open" };
		if (process.env.DEBUG_RELOAD) entry.last = JSON.stringify(last).slice(0, 400);
		upstreamLog.push(entry);
		const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		const answer = () => {
			if (res.writableEnded || res.destroyed) return;
			res.writeHead(200, { "content-type": "text/event-stream" });
			send("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
			if (step && !afterTool) {
				const kind = step.includes(".scout") ? "scout" : "validation";
				const input = { path: `.pi/competition/results/${step}.json`, content: JSON.stringify(RESULTS[kind]) };
				send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${upstreamLog.length}`, name: "write", input: {} } });
				send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
				send("content_block_stop", { type: "content_block_stop", index: 0 });
				send("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
			} else {
				send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
				send("content_block_stop", { type: "content_block_stop", index: 0 });
				send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
			}
			send("message_stop", { type: "message_stop" });
			res.end();
			entry.outcome = "answered";
		};
		if (step === "r0.scout" && !afterTool && !held) {
			held = entry;
			entry.outcome = "held";
			const timer = setTimeout(() => {
				entry.outcome = "answered late (the agent was never stopped)";
				answer();
			}, HOLD_MS);
			res.on("close", () => {
				if (entry.outcome !== "held") return;
				clearTimeout(timer);
				entry.outcome = "closed by Pi (agent stopped)";
				entry.closedAt = at();
			});
			onFirstAgentRequest();
			return;
		}
		setTimeout(answer, 300);
	});
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const upstream = `http://127.0.0.1:${server.address().port}`;

// ---- throwaway config and project ---------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), "pi-reload-check-"));
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const d of [agentDir, project]) mkdirSync(d, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-api03-fake-reload" } }));
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: upstream } } }));
const PROBE = join(root, "probe.ts");
writeFileSync(PROBE, `export default function (pi) {\n\tpi.registerCommand("probe-reload", { handler: async (_args, ctx) => { await ctx.reload(); return; } });\n}\n`);

const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
delete env.PI_PROVIDER;
delete env.PI_MODEL;
const BASE = ["pi", "-e", MULTI, "-e", SUB, "-e", COMP, "-e", PROBE, "--no-session", "--approve", "--model", "anthropic/claude-opus-4-8"];
function killTree(child) {
	if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
	else child.kill("SIGKILL");
}
function print(...args) {
	return new Promise((ok) => {
		const child = spawn([...BASE, "-p", ...args].map(quote).join(" "), { shell: true, cwd: project, stdio: ["ignore", "pipe", "pipe"], env });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const timer = setTimeout(() => killTree(child), 120_000);
		child.on("close", () => {
			clearTimeout(timer);
			ok(out.trim());
		});
	});
}

const W = join(project, ".pi", "competition");
const journal = () => (existsSync(join(W, "journal.jsonl")) ? readFileSync(join(W, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const state = () => JSON.parse(readFileSync(join(W, "state.json"), "utf8"));
const locks = () => {
	const dir = join(agentDir, "subagent-sessions");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((p) => readdirSync(join(dir, p)).filter((f) => f.endsWith(".lock")).map((f) => `${f} ${readFileSync(join(dir, p, f), "utf8").trim()}`));
};

let failures = 0;
try {
	console.log(`competition ${version(COMP)} (${COMP})\nsubagent    ${version(SUB)} (${SUB})\nmulti       ${version(MULTI)} (${MULTI})\n`);
	console.log((await print("/init")).split("\n").slice(0, 3).join("\n"));
	// The copied agents name a browser MCP server that this throwaway config does not have.
	for (const f of readdirSync(join(project, ".pi", "agents"))) {
		const p = join(project, ".pi", "agents", f);
		writeFileSync(p, readFileSync(p, "utf8").replace(/^mcp:.*\r?\n/m, ""));
	}
	console.log((await print("/run start https://www.kaggle.com/competitions/demo-comp --fresh")).split("\n").slice(0, 2).join("\n"));

	// ---- the session with a UI: autoloop, then reload while the scout works --------------------------
	const notes = [];
	const stderr = [];
	let reloadedAt;
	let pid;
	await new Promise((ok) => {
		const child = spawn([...BASE, "--mode", "rpc"].map(quote).join(" "), { shell: true, cwd: project, stdio: ["pipe", "pipe", "pipe"], env });
		const prompt = (message) => child.stdin.write(`${JSON.stringify({ id: `p${Date.now()}`, type: "prompt", message })}\n`);
		let buffer = "";
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(limit);
			clearInterval(watch);
			try {
				pid = state() && JSON.parse(readFileSync(join(W, "lock.json"), "utf8")).pid;
			} catch {}
			child.stdin.end();
			killTree(child);
			setTimeout(ok, 2500);
		};
		const limit = setTimeout(finish, LIMIT_MS);
		child.stderr.on("data", (d) => stderr.push(String(d)));
		child.stdout.on("data", (d) => {
			buffer += d;
			let nl;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line.startsWith("{")) continue;
				try {
					const e = JSON.parse(line);
					if (e.type === "extension_ui_request" && e.method === "notify") notes.push(`${at()} ${e.message}`);
				} catch {}
			}
		});
		onFirstAgentRequest = () =>
			setTimeout(() => {
				reloadedAt = at();
				console.log(`${reloadedAt}  the scout's model request is open → reloading Pi (ctx.reload(), as /reload does)`);
				prompt("/probe-reload");
			}, 1500);
		// End when the outcome is clear: the next step started, or the step needs the user.
		const watch = setInterval(() => {
			const j = journal();
			const researchStarted = j.some((e) => e.event === "running" && e.step === "r0.validation");
			const needsUser = notes.some((n) => NEEDS_USER.test(n));
			if (researchStarted || needsUser) setTimeout(finish, 4000);
		}, 500);
		setTimeout(() => prompt("/autoloop on"), 2500);
	});

	// ---- report -------------------------------------------------------------------------------------
	const j = journal();
	const s = state();
	const scout = s.steps.find((x) => x.key === "r0.scout");
	console.log("\nNotifications:");
	for (const n of notes) console.log(`  ${n.replace(/\s+/g, " ").slice(0, 230)}`);
	console.log("\nModel requests:");
	for (const e of upstreamLog) console.log(`  ${e.at} ${e.step}${e.afterTool ? " (after its tool call)" : ""}: ${e.outcome}${e.closedAt ? ` at ${e.closedAt}` : ""}${e.last ? `
      last: ${e.last}` : ""}`);
	console.log("\nJournal:");
	for (const e of j) console.log(`  ${e.event}${e.step ? ` ${e.step}` : ""}${e.problem ? ` — ${String(e.problem).slice(0, 120)}` : ""}${e.error ? ` — ${String(e.error).slice(0, 120)}` : ""}${e.recovered ? " (recovered)" : ""}`);
	console.log(`\nAgent locks left: ${locks().join("; ") || "none"}`);
	if (stderr.join("").trim()) console.log(`\nstderr:\n${stderr.join("").trim().split("\n").slice(0, 12).map((l) => `  ${l.slice(0, 200)}`).join("\n")}`);

	const scoutLocks = locks().filter((l) => l.startsWith("scout.lock"));
	const all = notes.join("\n");
	const checks = [
		["the reload happened while the scout's request was open", !!reloadedAt && !!held],
		["the old extension's agent was stopped (its request was closed, not answered)", /closed by Pi/.test(held?.outcome ?? "")],
		["the step never failed with `already running`", !/already running/.test(all) && !j.some((e) => /already running/.test(`${e.problem ?? ""}${e.error ?? ""}`))],
		["no attempt by a stale engine (`ctx is stale`)", !/ctx is stale/.test(all) && !j.some((e) => /ctx is stale/.test(`${e.problem ?? ""}${e.error ?? ""}`))],
		["the step did not need the user", !NEEDS_USER.test(all) && scout?.status !== "waiting_user"],
		["r0.scout finished by itself after the reload", scout?.status === "done" && j.some((e) => e.event === "done" && e.step === "r0.scout")],
		["no failed attempt of r0.scout was counted", !j.some((e) => e.event === "attempt-failed" && e.step === "r0.scout") && (scout?.retries ?? 0) === 0],
		["the workflow went on to the next step", j.some((e) => e.event === "running" && e.step === "r0.validation")],
		["the scout's lock is released", scoutLocks.length === 0],
		["no extension error on stderr", !/stale|Unhandled|TypeError/i.test(stderr.join(""))],
	];
	console.log();
	for (const [label, ok] of checks) {
		console.log(`  ${ok ? "PASS" : "FAIL"} ${label}`);
		if (!ok) failures++;
	}
	void pid;
} finally {
	server.close();
	server.closeAllConnections?.();
	if (KEEP) console.log(`Kept: ${root}`);
	else rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
