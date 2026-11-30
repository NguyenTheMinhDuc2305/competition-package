/**
 * Checkers decide whether a sleeping step can continue. Plain commands, no model calls, read-only.
 * The command runner is injected (tests use a fake). No Pi imports.
 */
import { execFile } from "node:child_process";
import type { CheckSpec } from "./types.ts";

export type CheckOutcome =
	| { state: "running"; detail?: string }
	| { state: "complete"; detail?: string; data?: Record<string, unknown> }
	| { state: "failed"; detail?: string }
	/** Could not tell (network, missing CLI): try again later. */
	| { state: "unknown"; detail: string };

export type ExecRunner = (
	command: string,
	args: readonly string[],
	options?: { timeoutMs?: number; shell?: boolean; cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The shell a `command` check runs in: Pi's bash (Git Bash on Windows), the one Pi's bash tool uses,
 * so a check runs exactly as the agent tried it. `args` come before the command (`-c`).
 */
export interface CheckShell {
	shell: string;
	args: readonly string[];
}

export const defaultExec: ExecRunner = (command, args, options = {}) =>
	new Promise((resolve) => {
		execFile(command, [...args], { timeout: options.timeoutMs ?? 60_000, shell: options.shell ?? false, cwd: options.cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
			resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error ? error.message : "")) });
		});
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

export async function runCheck(check: CheckSpec, exec: ExecRunner, options: CheckOptions = {}): Promise<CheckOutcome> {
	try {
		switch (check.kind) {
			case "time":
			case "agent":
				return { state: "complete" };
			case "kaggle-kernel": {
				const r = await exec("kaggle", ["kernels", "status", check.slug]);
				const text = `${r.stdout}\n${r.stderr}`.toLowerCase();
				if (r.code !== 0) return { state: "unknown", detail: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
				if (/complete/.test(text)) return { state: "complete", detail: r.stdout.trim() };
				if (/error|cancel/.test(text)) return { state: "failed", detail: r.stdout.trim() };
				return { state: "running", detail: r.stdout.trim() };
			}
			case "kaggle-submission": {
				const r = await exec("kaggle", ["competitions", "submissions", "-c", check.competition, "--csv"]);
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
				if (s === "complete" || s === "failed" || s === "running") return { state: s };
				return { state: "unknown", detail: `unexpected output (exit ${r.code}): ${(r.stdout + r.stderr).trim().slice(0, 300)}` };
			}
		}
	} catch (error) {
		return { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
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
			return str("slug") ? { kind: "kaggle-kernel", slug: v.slug as string } : "kaggle-kernel check needs slug";
		case "kaggle-submission":
			return str("competition") && str("key") ? { kind: "kaggle-submission", competition: v.competition as string, key: v.key as string } : "kaggle-submission check needs competition and key";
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
