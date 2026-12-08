/**
 * Checkers decide whether a sleeping step can continue. Plain commands, no model calls, read-only.
 * The command runner is injected (tests use a fake). No Pi imports.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { CheckSpec } from "./types.ts";

export type CheckOutcome =
	| { state: "running"; detail?: string; report?: string }
	| { state: "complete"; detail?: string; data?: Record<string, unknown>; report?: string }
	| { state: "failed"; detail?: string; report?: string }
	/** Could not tell (network, missing CLI): try again later. */
	| { state: "unknown"; detail: string };

export type ExecRunner = (
	command: string,
	args: readonly string[],
	options?: { timeoutMs?: number; shell?: boolean; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The shell a `command` check runs in: Pi's bash (Git Bash on Windows), the one Pi's bash tool uses,
 * so a check runs exactly as the agent tried it. `args` come before the command (`-c`).
 */
export interface CheckShell {
	shell: string;
	args: readonly string[];
}

/** Arguments that mean the same to cmd.exe as to a program started directly (no quoting needed). */
const PLAIN_ARG = /^[\w@%+=:,./-]+$/;

export const defaultExec: ExecRunner = (command, args, options = {}) =>
	new Promise((resolve) => {
		let file = command;
		let argv = [...args];
		let verbatim = false;
		// Windows starts .cmd/.bat launchers (pyenv, npm-style shims) only through cmd.exe: Node refuses
		// them otherwise (spawn EINVAL). Only with arguments cmd.exe cannot read differently.
		if (process.platform === "win32" && !options.shell && /\.(cmd|bat)$/i.test(command)) {
			if (/"/.test(command) || argv.some((a) => !PLAIN_ARG.test(a))) {
				resolve({ code: 1, stdout: "", stderr: `${command}: these arguments cannot be passed to a .cmd/.bat launcher; set KAGGLE_CLI to the .exe, or use a command check` });
				return;
			}
			file = process.env.ComSpec ?? "cmd.exe";
			argv = ["/d", "/s", "/c", `""${command}" ${argv.join(" ")}"`];
			verbatim = true;
		}
		const done = (error: (Error & { code?: unknown }) | null, stdout: unknown, stderr: unknown) => {
			const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
			const err = String(stderr ?? "");
			// A command that could not start (not found, …) has no output: say why instead of a bare "exit 1".
			const why = error && !err.trim() && !String(stdout ?? "").trim() ? (error.code === "ENOENT" ? `${command}: command not found` : error.message) : "";
			resolve({ code, stdout: String(stdout ?? ""), stderr: err || why });
		};
		try {
			execFile(file, argv, { timeout: options.timeoutMs ?? 60_000, shell: options.shell ?? false, cwd: options.cwd, env: options.env, windowsHide: true, windowsVerbatimArguments: verbatim, maxBuffer: 8 * 1024 * 1024 }, done);
		} catch (error) {
			// Some failures to start are thrown instead of reported (e.g. EINVAL): same result shape.
			done(error instanceof Error ? error : new Error(String(error)), "", "");
		}
	});

export const SSH_ATTEMPTS = 3;
let SSH_RETRY_MS = 5000;
/** Tests: no real waiting between attempts. */
export function setSshRetryMs(ms: number) {
	SSH_RETRY_MS = ms;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const lastLine = (text: string) => text.trim().split(/\r?\n/).pop()?.trim().toLowerCase() ?? "";
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Parse `kaggle competitions submissions --csv` output. */
export function parseCsv(text: string): Record<string, string>[] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (quoted) {
			if (c === '"' && text[i + 1] === '"') {
				cell += '"';
				i++;
			} else if (c === '"') quoted = false;
			else cell += c;
		} else if (c === '"') quoted = true;
		else if (c === ",") {
			row.push(cell);
			cell = "";
		} else if (c === "\n" || c === "\r") {
			if (c === "\r" && text[i + 1] === "\n") i++;
			row.push(cell);
			if (row.some((v) => v !== "")) rows.push(row);
			row = [];
			cell = "";
		} else cell += c;
	}
	row.push(cell);
	if (row.some((v) => v !== "")) rows.push(row);
	const header = rows.shift() ?? [];
	return rows.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

export interface CheckOptions {
	/** Bash for `command` checks; without it the platform shell is used (cmd.exe on Windows). */
	shell?: CheckShell;
	/** Folder `command` checks run in (the project). */
	cwd?: string;
}

// ---- which Kaggle key a job was launched with -------------------------------------------------------

/**
 * A Kaggle `token` in a check is the NAME of a variable, e.g. `kaggle_training_token1`, never the
 * key: letters, digits and _, and no part long enough to be a key itself.
 */
export function tokenNameProblem(name: string): string | undefined {
	if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || /^KGAT/i.test(name) || name.split("_").some((part) => part.length > 24)) {
		return "token must be the NAME of the variable holding the Kaggle key (e.g. kaggle_training_token1, from the environment or the project's .env), never the key itself";
	}
	return undefined;
}

/** `KEY=value` lines of a .env file (`export`, quotes and comment lines handled). Missing file: empty. */
export function readDotEnv(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	let text = "";
	try {
		text = readFileSync(join(dir, ".env"), "utf8").replace(/^\uFEFF/, "");
	} catch {
		return out;
	}
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim().replace(/^export\s+/, "");
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const value = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/s, "$2");
		out.set(line.slice(0, eq).trim(), value);
	}
	return out;
}

/**
 * Environment for the `kaggle` CLI with the key named by `token`: from Pi's environment, else the
 * project's .env. Only this one process gets it. `{}` = no token: the CLI's own login.
 */
export function kaggleEnv(token: string | undefined, cwd: string | undefined, base: NodeJS.ProcessEnv = process.env): { env?: NodeJS.ProcessEnv; secret?: string; error?: string } {
	if (!token) return {};
	const problem = tokenNameProblem(token);
	if (problem) return { error: problem };
	const lower = token.toLowerCase();
	const fromEnv = base[token] ?? Object.entries(base).find(([k]) => k.toLowerCase() === lower)?.[1];
	const dotenv = cwd ? readDotEnv(cwd) : new Map<string, string>();
	const value = fromEnv || dotenv.get(token) || [...dotenv].find(([k]) => k.toLowerCase() === lower)?.[1];
	if (!value) return { error: `the Kaggle key named "${token}" is not in Pi's environment nor in ${cwd ? join(cwd, ".env") : "the project's .env"}` };
	const env: NodeJS.ProcessEnv = { ...base, KAGGLE_API_TOKEN: value, PYTHONIOENCODING: base.PYTHONIOENCODING ?? "utf-8" };
	// Only this key: an older username/key pair, or the CLI's stored OAuth login (tried first when
	// enabled), must not win over it.
	for (const k of Object.keys(env)) if (/^KAGGLE_(USERNAME|KEY|ENABLE_OAUTH)$/i.test(k)) delete env[k];
	return { env, secret: value };
}

/**
 * The `kaggle` CLI: `KAGGLE_CLI` if set, the project's virtualenv, PATH, then the usual install
 * places: Anaconda and, on Windows, the Scripts folders of python.org installs and of `pip --user`
 * (a Pi started outside an Anaconda prompt, or with Python not on PATH, has no `kaggle` on PATH).
 * Falls back to plain "kaggle" (and its "command not found").
 */
export function findKaggle(cwd: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (env.KAGGLE_CLI && existsSync(env.KAGGLE_CLI)) return env.KAGGLE_CLI;
	const win = process.platform === "win32";
	const names = win ? ["kaggle.exe", "kaggle.cmd", "kaggle.bat"] : ["kaggle"];
	const bin = win ? "Scripts" : "bin";
	const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const home = homedir();
	const dirs = [
		...(cwd ? [join(cwd, ".venv", bin), join(cwd, "venv", bin)] : []),
		...String(env[pathKey] ?? "").split(delimiter).filter(Boolean),
		...["anaconda3", "miniconda3", "miniforge3", "mambaforge"].map((d) => join(home, d, bin)),
		...(win
			? [
					// %LOCALAPPDATA%\Python\pythoncore-3.x-64, %LOCALAPPDATA%\Programs\Python\Python3x, %APPDATA%\Python\Python3x (pip --user)
					...subfolders(env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Python")),
					...subfolders(env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "Python")),
					...subfolders(env.APPDATA && join(env.APPDATA, "Python")),
				].map((d) => join(d, bin))
			: [join(home, ".local", "bin"), "/opt/conda/bin", "/usr/local/bin"]),
	];
	for (const dir of dirs) for (const name of names) if (existsSync(join(dir, name))) return join(dir, name);
	return "kaggle";
}

/** Folders inside `parent`, newest name first (Python314 before Python312). Missing parent: none. */
function subfolders(parent: string | undefined): string[] {
	if (!parent) return [];
	try {
		return readdirSync(parent, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => join(parent, e.name))
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		return [];
	}
}

/** Never let a key reach a message, the journal or the state file. */
const scrub = (text: string, secret: string | undefined) => (secret ? text.split(secret).join("***") : text);

// ---- report lines of a `command` check ----------------------------------------------------------------

/** Bounds of the report a `command` check prints before its status line. */
export const REPORT_MAX_LINES = 20;
export const REPORT_MAX_BYTES = 2048;

/**
 * Secret values a check's output must never show: Kaggle keys in Pi's environment, and values of
 * the project's .env whose names look like keys (token, key, secret, password). Short values are
 * left alone (they would blank out ordinary words).
 */
export function knownSecrets(cwd: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
	// The same names in Pi's environment and in the project's .env (WANDB_API_KEY, DB_PASSWORD, …).
	// Paths of tools and folders (KAGGLE_CLI, KAGGLE_CONFIG_DIR) are not secrets.
	const secretName = (k: string) => /kaggle|token|key|secret|passw|credential/i.test(k) && !/(_CLI|_PATH|_DIR|_HOME)$/i.test(k);
	const values = [
		...Object.entries(env).filter(([k]) => secretName(k)).map(([, v]) => v),
		...[...(cwd ? readDotEnv(cwd) : new Map<string, string>())].filter(([k]) => secretName(k)).map(([, v]) => v),
	];
	return [...new Set(values.filter((v): v is string => typeof v === "string" && v.length >= 8))].sort((a, b) => b.length - a.length);
}

/**
 * The Kaggle-key redaction of the checks, for text a check prints: every known secret value, plus
 * anything that looks like a key (`KGAT_…`, `sk-ant-…`/`sk-…`, `hf_…`, `ghp_…` tokens, `"key": "…"` of
 * kaggle.json, `SOME_TOKEN=…`).
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) out = scrub(out, secret);
	return out
		.replace(/\bKGAT_[A-Za-z0-9_-]+/g, "KGAT_***")
		// API keys by their well-known shapes: Anthropic/OpenAI (sk-ant-…, sk-proj-…, sk-…), Hugging Face, GitHub.
		.replace(/\bsk-ant-[A-Za-z0-9_-]+/g, "sk-ant-***")
		.replace(/\bsk-(?!ant-)[A-Za-z0-9_-]{16,}/g, "sk-***")
		.replace(/\b(hf|ghp|gho|github_pat)_[A-Za-z0-9_]{16,}/g, "$1_***")
		.replace(/("key"\s*:\s*")[^"]+(")/gi, "$1***$2")
		.replace(/\b([A-Za-z0-9_]*(?:token|secret|password|api_key|kaggle_key)[A-Za-z0-9_]*)=\S+/gi, "$1=***");
}

/**
 * The report a `command` check printed: the lines before its last (status) line, without terminal
 * colours, secrets redacted, at most REPORT_MAX_LINES lines and REPORT_MAX_BYTES bytes (the end
 * is kept: the newest lines matter). Undefined when it printed nothing else.
 */
export function commandReport(stdout: string, secrets: readonly string[]): string | undefined {
	const lines = stdout
		.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
		.split(/\r?\n/)
		.map((l) => l.replace(/\r/g, "").trimEnd());
	while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
	lines.pop(); // the status line
	while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
	let kept = lines.slice(-REPORT_MAX_LINES).map((l) => redactSecrets(l, secrets));
	while (kept.length > 1 && Buffer.byteLength(kept.join("\n")) > REPORT_MAX_BYTES) kept = kept.slice(1);
	let text = kept.join("\n");
	if (Buffer.byteLength(text) > REPORT_MAX_BYTES) text = Buffer.from(text).subarray(-REPORT_MAX_BYTES).toString("utf8").replace(/^\uFFFD+/, "");
	return text.trim() ? text : undefined;
}
/** Key removed, and the CLI's "outdated version" notice dropped (it is not the status). */
const clean = (text: string, secret: string | undefined) =>
	scrub(text, secret)
		.split(/\r?\n/)
		.filter((line) => !/outdated .?kaggle.? version|consider upgrading/i.test(line))
		.join("\n");

export async function runCheck(check: CheckSpec, exec: ExecRunner, options: CheckOptions = {}): Promise<CheckOutcome> {
	let secret: string | undefined;
	try {
		switch (check.kind) {
			case "time":
			case "agent":
				return { state: "complete" };
			case "kaggle-kernel": {
				const k = kaggleEnv(check.token, options.cwd);
				if (k.error) return { state: "unknown", detail: k.error };
				secret = k.secret;
				const got = await exec(findKaggle(options.cwd), ["kernels", "status", check.slug], k.env ? { env: k.env } : undefined);
				const r = { ...got, stdout: clean(got.stdout, secret), stderr: clean(got.stderr, secret) };
				if (r.code !== 0) return { state: "unknown", detail: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
				// `user/kernel has status "KernelWorkerStatus.RUNNING"`: read the status itself, never the
				// kernel's name (a kernel called "…-error-analysis" or "…-complete" is not failed or finished).
				const text = `${r.stdout}\n${r.stderr}`.toLowerCase();
				const status = /has status\s+"?(?:kernelworkerstatus\.)?([a-z_]+)/.exec(text)?.[1] ?? text.split(check.slug.toLowerCase()).join("");
				if (/complete/.test(status)) return { state: "complete", detail: r.stdout.trim() };
				if (/error|cancel/.test(status)) return { state: "failed", detail: r.stdout.trim() };
				return { state: "running", detail: r.stdout.trim() };
			}
			case "kaggle-submission": {
				const k = kaggleEnv(check.token, options.cwd);
				if (k.error) return { state: "unknown", detail: k.error };
				secret = k.secret;
				const got = await exec(findKaggle(options.cwd), ["competitions", "submissions", "-c", check.competition, "--csv"], k.env ? { env: k.env } : undefined);
				const r = { ...got, stdout: clean(got.stdout, secret), stderr: clean(got.stderr, secret) };
				if (r.code !== 0) return { state: "unknown", detail: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
				const rows = parseCsv(r.stdout);
				const row = rows.find((x) => (x.description ?? "").includes(check.key));
				if (!row) return { state: "unknown", detail: `no submission with "${check.key}" in its description yet` };
				const status = (row.status ?? "").toLowerCase();
				if (/error|fail/.test(status)) return { state: "failed", detail: `status ${row.status}` };
				const score = Number(row.publicScore ?? row.public_score);
				if (/complete/.test(status) && Number.isFinite(score)) return { state: "complete", detail: `public score ${score}`, data: { lb: score } };
				return { state: "running", detail: `status ${row.status || "pending"}` };
			}
			case "ssh-file": {
				const remote = `if test -e ${shQuote(check.done)}; then echo complete; elif ${check.failed ? `test -e ${shQuote(check.failed)}` : "false"}; then echo failed; else echo running; fi`;
				// Servers drop new connections now and then (sshd MaxStartups, flaky links): try a few times.
				let r = { code: 1, stdout: "", stderr: "" };
				for (let attempt = 0; attempt < SSH_ATTEMPTS; attempt++) {
					if (attempt > 0) await sleep(SSH_RETRY_MS * attempt);
					r = await exec("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=10", check.host, remote]);
					if (r.code === 0) break;
				}
				if (r.code !== 0) return { state: "unknown", detail: `${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`} (${SSH_ATTEMPTS} attempts)` };
				const s = lastLine(r.stdout);
				return s === "complete" ? { state: "complete" } : s === "failed" ? { state: "failed" } : { state: "running" };
			}
			case "command": {
				// In bash, as the agent ran it with the bash tool. Through cmd.exe, `bash …` would start
				// WSL's bash.exe from System32 instead of Git Bash, and fail.
				const r = options.shell
					? await exec(options.shell.shell, [...options.shell.args, check.command], { cwd: options.cwd })
					: await exec(check.command, [], { shell: true, cwd: options.cwd });
				const s = lastLine(r.stdout);
				const secrets = knownSecrets(options.cwd);
				if (s === "complete" || s === "failed" || s === "running") {
					// Lines before the status line: the check's own report (epoch, loss, ETA …), shown as is.
					const report = commandReport(r.stdout, secrets);
					return { state: s, ...(report ? { report } : {}) };
				}
				return { state: "unknown", detail: redactSecrets(`unexpected output (exit ${r.code}): ${(r.stdout + r.stderr).trim().slice(0, 300)}`, secrets) };
			}
		}
	} catch (error) {
		return { state: "unknown", detail: scrub(error instanceof Error ? error.message : String(error), secret) };
	}
}

/** Validate a check spec written by an agent. */
export function parseCheck(value: unknown): CheckSpec | string {
	if (!value || typeof value !== "object") return "check must be an object";
	const v = value as Record<string, unknown>;
	const str = (k: string) => typeof v[k] === "string" && (v[k] as string).trim() !== "";
	switch (v.kind) {
		case "time":
		case "agent":
			return { kind: v.kind };
		case "kaggle-kernel":
		case "kaggle-submission": {
			let token: { token: string } | Record<string, never> = {};
			if (v.token !== undefined) {
				if (!str("token")) return "token must be the NAME of the variable holding the Kaggle key";
				const problem = tokenNameProblem((v.token as string).trim());
				if (problem) return problem;
				token = { token: (v.token as string).trim() };
			}
			if (v.kind === "kaggle-kernel") return str("slug") ? { kind: "kaggle-kernel", slug: v.slug as string, ...token } : "kaggle-kernel check needs slug";
			return str("competition") && str("key")
				? { kind: "kaggle-submission", competition: v.competition as string, key: v.key as string, ...token }
				: "kaggle-submission check needs competition and key";
		}
		case "ssh-file":
			return str("host") && str("done")
				? { kind: "ssh-file", host: v.host as string, done: v.done as string, ...(str("failed") ? { failed: v.failed as string } : {}) }
				: "ssh-file check needs host and done";
		case "command":
			return str("command") ? { kind: "command", command: v.command as string } : "command check needs command";
		default:
			return `unknown check kind ${JSON.stringify(v.kind)} (time, agent, kaggle-kernel, kaggle-submission, ssh-file, command)`;
	}
}
