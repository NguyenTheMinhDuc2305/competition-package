/** Process-lifetime containment for the CLI reviewer, NOT a read-only/security sandbox.
 * Windows: a native suspended child is assigned to a kill-on-close Job before it can run.
 * The wrapper monitors a pinned parent-process handle and closes the Job if Pi dies.
 * POSIX: a private process group; descendants that deliberately setsid()/detach can escape.
 * Call cleanup on EVERY completion, including a successful root exit. Never infer cleanup
 * success from the root's close event alone. Cancellation should call cleanup(), not kill().
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLEANUP_MS = 15_000;
const POLL_MS = 40;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Windows CRT/CommandLineToArgvW quoting: always quote, doubling backslashes before
 * quotes and the closing quote. No shell participates, including for &, %, $, and newlines.
 */
export function quoteWindowsArgument(arg: string): string {
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

export interface ContainedProcess {
	child: ChildProcess;
	/** Idempotent and bounded. False means cleanup is unconfirmed: do NOT release a
	 * single-flight guard or retry automatically. The caller must surface this failure.
	 */
	cleanup: () => Promise<boolean>;
}

/** Last-resort wrapper termination closes its Job handle even if PowerShell is wedged.
 * taskkill success is NOT a Job cleanup confirmation and never produces true by itself.
 */
async function killWrapper(pid: number, timeoutMs: number): Promise<void> {
	await new Promise<void>((resolve) => {
		let done = false;
		const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
		const killer = spawn(join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { shell: false, stdio: "ignore", windowsHide: true });
		const timer = setTimeout(() => { killer.kill(); finish(); }, timeoutMs);
		killer.once("error", finish);
		killer.once("close", finish);
	});
}

export function spawnContained(file: string, args: string[], options: SpawnOptions): ContainedProcess {
	if (options.shell) throw new Error("AGY containment does not support shell execution");
	if ([file, ...args].some((value) => value.includes("\0"))) throw new Error("Invalid AGY process argument");
	const windows = process.platform === "win32";
	if (windows && /\.(?:cmd|bat)$/i.test(file)) throw new Error("AGY containment requires a native executable, not a shell wrapper");
	let control: string | undefined;
	let child: ChildProcess;
	try {
		if (windows) {
			control = mkdtempSync(join(tmpdir(), "pi-agy-job-"));
			const env = { ...(options.env ?? process.env) };
			// Windows environment keys are case-insensitive. Remove aliases before overriding.
			for (const key of Object.keys(env)) if (/^PI_AGY_(COMMAND|CONTROL)$/i.test(key)) delete env[key];
			env.PI_AGY_COMMAND = Buffer.from(JSON.stringify({
				file, commandLine: [file, ...args].map(quoteWindowsArgument).join(" "),
				parentPid: process.pid,
				// Reject a recycled PID belonging to a process born after this launch request.
				parentCreatedBeforeUnixMs: Date.now(),
			}), "utf8").toString("base64");
			env.PI_AGY_CONTROL = control;
			const powershell = join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
			child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("./agy-job.ps1", import.meta.url))], {
				...options, env, shell: false, windowsHide: true, detached: false,
			});
		} else {
			child = spawn(file, args, { ...options, shell: false, detached: true });
		}
	} catch (error) {
		if (control) rmSync(control, { recursive: true, force: true });
		throw error;
	}
	let closed = false;
	let spawnFailed = false;
	child.once("error", () => { if (!child.pid) spawnFailed = true; });
	child.once("close", () => { closed = true; });
	let pending: Promise<boolean> | undefined;
	const performCleanup = async (): Promise<boolean> => {
		if (!windows) {
			if (!child.pid) return spawnFailed; // an unknown outcome is not a successful cleanup
			try { process.kill(-child.pid, "SIGKILL"); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
			const until = Date.now() + CLEANUP_MS;
			do {
				try { process.kill(-child.pid, 0); }
				catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
				await sleep(POLL_MS);
			} while (Date.now() < until);
			return false;
		}
		const dir = control!;
		let confirmed = false;
		try {
			// Out-of-band cancellation leaves stdin exclusively for the one prompt. The helper
			// sees this even when cancellation arrives before Add-Type/CreateProcess finishes.
			writeFileSync(join(dir, "stop"), "");
			const until = Date.now() + CLEANUP_MS;
			// Reserve the final three seconds for fallback; the TOTAL budget stays 15s.
			while (!closed && !spawnFailed && Date.now() < until - 3000) await sleep(POLL_MS);
			if (!closed && !spawnFailed && child.pid) await killWrapper(child.pid, Math.max(1, until - Date.now()));
			// Marker is emitted only after TerminateJobObject, ActiveProcesses == 0, and
			// closing the Job. An external kill/crash cannot forge successful confirmation.
			confirmed = spawnFailed || (closed && readFileSync(join(dir, "clean"), "utf8") === "clean");
		} catch { confirmed = false; }
		finally {
			// If the wrapper might still run, retain its cancellation marker for late startup.
			if (closed || spawnFailed) {
				try { rmSync(dir, { recursive: true, force: true }); } catch { /* no process-lifetime consequence */ }
			}
		}
		return confirmed;
	};
	return { child, cleanup: () => pending ??= performCleanup() };
}
