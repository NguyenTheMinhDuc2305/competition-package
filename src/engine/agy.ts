/** Headless AGY reviewer. One stdin turn per process; explicit saved conversation on resume.
 * Only the workflow engine publishes canonical reviews. CLI permissions are NOT an OS read-only boundary.
 */
import type { ChildProcess } from "node:child_process";
import { spawnContained } from "./agy-process.ts";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readJson, writeFileAtomic } from "./store.ts";

export const DEFAULT_AGY_MODEL = "gemini-4-carbon-high";
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT = 2 * 1024 * 1024;
const active = new Set<string>();

export interface AgySession {
	conversationId: string;
	model: string;
	runs: number;
	updatedAt: string;
}
export interface AgyProgress {
	status: "running" | "done" | "failed" | "aborted";
	model: string;
	priorMessages?: number;
	items?: ({ kind: "tool"; name?: string; summary?: string } | { kind: "text"; text?: string })[];
	usage?: { turns?: number; input?: number; output?: number; cacheRead?: number };
	error?: string;
}
export interface AgyRunOptions {
	projectDir: string;
	task: string;
	model?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	/** Production workflow supplies an ownership-fenced synchronous writer. */
	writeSession?: (text: string) => void;
	/** Injectable containment only for lifecycle tests. */
	spawnContained?: typeof spawnContained;
	onProgress?: (view: AgyProgress) => void;
}
export interface AgyRunResult {
	status: "done" | "failed" | "aborted";
	output: string;
	error?: string;
	model: string;
	conversationId?: string;
	/** Cleanup is unconfirmed: no automatic retry, including after an abort. */
	cleanupFailed?: boolean;
}

/** Explicit overrides fail visibly instead of silently selecting a different installation. */
export function findAgy(env: NodeJS.ProcessEnv = process.env): string {
	if (env.AGY_CLI) return env.AGY_CLI;
	const win = process.platform === "win32";
	const names = win ? ["agy.exe"] : ["agy"];
	const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const home = env.USERPROFILE || env.HOME || homedir();
	const local = env.LOCALAPPDATA || (win ? join(home, "AppData", "Local") : "");
	const dirs = [
		...String(env[pathKey] ?? "").split(delimiter).filter(Boolean),
		...(win ? [join(local, "agy", "bin"), join(local, "Programs", "Antigravity CLI"), join(local, "Programs", "antigravity-cli"), join(local, "Antigravity CLI"), join(local, "Microsoft", "WinGet", "Links")] : [join(home, ".local", "bin"), "/usr/local/bin"]),
		join(home, ".gemini", "antigravity-cli", "bin"),
	];
	for (const dir of dirs) for (const name of names) if (existsSync(join(dir, name))) return join(dir, name);
	return "agy";
}

/** Do not forward Pi, cloud, SSH, Kaggle, or API credentials (nor NODE_OPTIONS code hooks).
 * HOME/APPDATA are retained for AGY's own login. This is not filesystem isolation.
 */
export function agyEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const allowed = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|TZ|TERM|NO_COLOR|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
	return Object.fromEntries(Object.entries(env).filter(([key, value]) => allowed.test(key) && value !== undefined));
}

/** Prompt is deliberately absent from argv: one NDJSON message is sent on stdin instead. */
export function buildAgyCommand(bin: string, _task: string, model: string, conversationId?: string): { file: string; args: string[] } {
	if (/\.(cmd|bat)$/i.test(bin)) throw new Error("AGY .cmd/.bat wrappers are unsupported: set AGY_CLI to agy.exe (or a .js/.mjs entrypoint)");
	const args = ["--print=", "--model", model, "--sandbox", "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json", ...(conversationId ? ["--conversation", conversationId] : [])];
	return /\.(mjs|cjs|js)$/i.test(bin) ? { file: process.execPath, args: [resolve(bin), ...args] } : { file: bin, args };
}

type Envelope = { status?: string; response?: string; error?: string; conversation_id?: string; num_turns?: number; usage?: Record<string, number> };
type Attempt = { envelope?: Envelope; error?: string; aborted?: boolean; stale?: boolean; cleanupFailed?: boolean; pid?: number };

function invokeOnce(bin: string, options: AgyRunOptions, model: string, conversationId: string | undefined, cwd: string): Promise<Attempt> {
	return new Promise((resolveAttempt) => {
		if (options.signal?.aborted) { resolveAttempt({ aborted: true }); return; }
		let child: ChildProcess;
		let cleanup: () => Promise<boolean>;
		try {
			const { file, args } = buildAgyCommand(bin, options.task, model, conversationId);
			({ child, cleanup } = (options.spawnContained ?? spawnContained)(file, args, {
				cwd, env: agyEnvironment(options.env ?? process.env), stdio: ["pipe", "pipe", "pipe"],
				shell: false, windowsHide: true,
			}));
		} catch (e) { resolveAttempt({ error: String(e) }); return; }
		let settled = false, stopping = false, cleanupFailed = false;
		let pending = "", stderr = "", bytes = 0;
		let envelope: Envelope | undefined;
		let terminalError: string | undefined;
		let aborted = false;
		let grace: ReturnType<typeof setTimeout> | undefined;
		const finish = (error?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer); clearTimeout(grace);
			options.signal?.removeEventListener("abort", onAbort);
			child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
			const detail = error ?? terminalError;
			resolveAttempt({ ...(detail ? { error: detail } : {}), ...(envelope ? { envelope } : {}), aborted, cleanupFailed, pid: child.pid,
				stale: !aborted && /conversation[^\n]*(?:not found|does not exist|invalid|unknown|missing)|no such conversation/i.test(detail ?? ""),
			});
		};
		const stop = async (reason?: string) => {
			if (settled || stopping) return;
			stopping = true;
			terminalError = reason;
			clearTimeout(grace); clearTimeout(timer);
			try { cleanupFailed = !(await cleanup()); } catch { cleanupFailed = true; }
			// The Windows wrapper may still be draining its Job when the grace period ends.
			// Preserve a real nonzero root exit; 143 is our own requested cleanup exit.
			if (!terminalError && child.exitCode !== null && child.exitCode !== 0 && child.exitCode !== 143) terminalError = `agy exited with code ${child.exitCode}`;
			// Root exit is NOT proof descendants exited. Only the containment helper can confirm.
			finish(cleanupFailed ? "AGY process cleanup failed; inspect the process before retrying" : terminalError);
		};
		const onAbort = () => { aborted = true; void stop("aborted"); };
		const timer = setTimeout(() => { void stop(`agy timed out after ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s`); }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) onAbort();
		const consume = (line: string) => {
			if (!line.trim() || settled || stopping) return;
			let value: { event?: string; result?: Envelope };
			try { value = JSON.parse(line); }
			catch { void stop("AGY emitted malformed stream JSON"); return; }
			if (value?.event !== "result") return;
			if (envelope) { void stop("AGY returned multiple final results for one prompt"); return; }
			const r = value.result;
			if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.status !== "string") { void stop("AGY returned an invalid final envelope"); return; }
			envelope = r;
			// Observed in AGY 1.5.22: final SUCCESS but process remains open indefinitely.
			// Allow normal exit, then clean up the tree; never wait another model timeout.
			clearTimeout(timer);
			grace = setTimeout(() => { void stop(); }, 1500);
		};
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > MAX_OUTPUT) { void stop("AGY output exceeded 2 MiB"); return; }
			pending += chunk;
			let i: number;
			while ((i = pending.indexOf("\n")) >= 0) { const line = pending.slice(0, i); pending = pending.slice(i + 1); consume(line); }
		});
		child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-65536); });
		child.on("error", (e: NodeJS.ErrnoException) => { void stop(e.code === "ENOENT" ? "agy CLI not found; install Antigravity CLI or set AGY_CLI to its executable" : `could not start agy: ${e.message}`); });
		child.on("close", (code) => {
			if (stopping) return;
			if (pending.trim()) consume(pending);
			if (stopping) return;
			void stop(code !== 0 ? (typeof envelope?.error === "string" ? envelope.error : stderr.trim().slice(0, 1000) || `agy exited with code ${String(code)}`) : !envelope ? "AGY exited without a final result" : undefined);
		});
		child.stdin?.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") void stop(`AGY stdin failed: ${e.code ?? "unknown error"}`); });
		child.stdin?.end(JSON.stringify({ event: "user", message: { role: "user", content: options.task } }) + "\n");
	});
}

export async function runAgy(options: AgyRunOptions): Promise<AgyRunResult> {
	const model = options.model || DEFAULT_AGY_MODEL;
	const modelTag = `agy/${model}`;
	const sessionPath = join(resolve(options.projectDir), ".pi", "competition", "agy-session.json");
	const fail = (error: string, aborted = false): AgyRunResult => ({ status: aborted ? "aborted" : "failed", output: "", error, model: modelTag });
	const unresolvedPath = join(resolve(options.projectDir), ".pi", "competition", "agy-process-unresolved.json");
	if (existsSync(unresolvedPath)) return { ...fail("AGY process cleanup is unresolved; inspect prior processes, remove agy-process-unresolved.json only when safe, then restart Pi and explicitly retry"), cleanupFailed: true };
	const writeSession = options.writeSession ?? ((text: string) => writeFileAtomic(sessionPath, text));
	let keepGuard = false;
	if (active.has(sessionPath)) return fail("An AGY turn for this project is already running");
	if (options.signal?.aborted) return fail("aborted", true);
	// Persist BEFORE any spawn. Unlike module-local state this spans reloads and windows,
	// including the entire interval while the old instance is still awaiting cleanup.
	const leasePath = join(dirname(sessionPath), "agy-process-lease.json");
	const leaseToken = randomUUID();
	try {
		mkdirSync(dirname(leasePath), { recursive: true });
		writeFileSync(leasePath, JSON.stringify({ token: leaseToken, pid: process.pid, at: new Date().toISOString() }) + "\n", { flag: "wx" });
	} catch {
		return { ...fail("AGY process lease exists or cannot be persisted; another turn may still be running/cleaning up. Wait for it; if stuck, inspect prior processes before removing agy-process-lease.json and explicitly retrying"), cleanupFailed: true };
	}
	active.add(sessionPath);
	let saved: AgySession | undefined;
	const emit = (patch: Partial<AgyProgress>) => {
		try { options.onProgress?.({ status: "running", model: modelTag, priorMessages: (saved?.runs ?? 0) * 2, ...patch }); } catch { /* UI cannot fail the run */ }
	};
	try {
		const raw = readJson<AgySession>(sessionPath);
		if (raw && typeof raw.conversationId === "string" && /^[\w-]{1,200}$/.test(raw.conversationId) && raw.model === model) saved = raw;
		const bin = findAgy(options.env);
		if (bin !== "agy" && !existsSync(bin)) throw new Error("agy CLI not found; install Antigravity CLI or set AGY_CLI to its executable");
		// Neutral workspace avoids accidentally loading the project's instructions, credentials or MCP config.
		// AGY still runs as this OS user: this is NOT a security sandbox.
		const cwd = join(tmpdir(), "pi-agy-review", createHash("sha256").update(sessionPath).digest("hex").slice(0, 24));
		mkdirSync(cwd, { recursive: true });
		emit({ items: [{ kind: "tool", name: "agy", summary: "Headless review: one stdin turn, explicit conversation resume" }] });
		let attempt = await invokeOnce(bin, options, model, saved?.conversationId, cwd);
		const invalidConversation = (a: Attempt) => a.stale || (a.envelope?.status !== "SUCCESS" && /conversation[^\n]*(?:not found|does not exist|invalid|unknown|missing)|no such conversation/i.test(String(a.envelope?.error ?? "")));
		if (!attempt.cleanupFailed && !attempt.aborted && !options.signal?.aborted && saved && invalidConversation(attempt)) {
			saved = undefined;
			// Tombstone before retry; an absent ID in the replacement cannot resurrect the old ID.
			writeSession("null\n");
			attempt = await invokeOnce(bin, options, model, undefined, cwd);
		}
		if (attempt.cleanupFailed) {
			keepGuard = true;
			const error = "AGY process cleanup is unconfirmed; inspect prior processes, remove agy-process-unresolved.json only when safe, then restart Pi and explicitly retry";
			// A safety interlock, not a review/session write: even a displaced owner must block
			// another invocation while its subprocess may remain alive. Never auto-remove it.
			try { writeFileAtomic(unresolvedPath, JSON.stringify({ pid: attempt.pid, at: new Date().toISOString(), error }) + "\n"); } catch { /* in-memory guard remains */ }
			emit({ status: "failed", error });
			return { ...fail(error), cleanupFailed: true };
		}
		if (attempt.aborted || options.signal?.aborted) { emit({ status: "aborted", error: "aborted" }); return fail("aborted", true); }
		const result = attempt.envelope;
		const error = attempt.error || (result?.status !== "SUCCESS" ? String(result?.error || "AGY did not return SUCCESS") : typeof result.response !== "string" || !result.response.trim() ? "AGY returned an empty response" : undefined);
		if (error) { emit({ status: "failed", error }); return fail(error); }
		const id = typeof result?.conversation_id === "string" && /^[\w-]{1,200}$/.test(result.conversation_id) ? result.conversation_id : undefined;
		if (!id) { const error = "AGY success omitted conversation_id; refusing an unresumable turn"; emit({ status: "failed", error }); return fail(error); }
		writeSession(`${JSON.stringify({ conversationId: id, model, runs: (saved?.conversationId === id ? saved.runs : 0) + 1, updatedAt: new Date().toISOString() } satisfies AgySession, null, 2)}\n`);
		const usage = result?.usage;
		emit({ status: "done", usage: { turns: result?.num_turns, input: usage?.input_tokens, output: usage?.output_tokens, cacheRead: usage?.cache_read_tokens ?? usage?.cache_read_input_tokens } });
		return { status: "done", output: result!.response!, model: modelTag, conversationId: id };
	} catch (e) {
		const error = `AGY runner failed: ${e instanceof Error ? e.message : String(e)}`;
		emit({ status: "failed", error }); return fail(error);
	} finally {
		if (!keepGuard) {
			// Never remove a replacement owner's lease (e.g. after explicit operator repair).
			try { if (readJson<{ token: string }>(leasePath)?.token === leaseToken) unlinkSync(leasePath); } catch { /* fail closed: a retained lease blocks further launches */ }
			active.delete(sessionPath);
		}
	}
}
