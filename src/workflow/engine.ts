/**
 * The durable competition workflow. Each step is run by one agent (through an injected runner, in
 * Pi: custom-pi-subagent-package's subagents:run channel), which writes a JSON result; the engine
 * records the step as done only when that result is valid, then creates the next steps.
 *
 *   round 0   scout (or adopt-scout → adopt-research) → researcher ⇄ critic debate → plan
 *   round N   plan → solve → train ⏳ → collect → [cleanup] → review → submit → [report ⏳] → plan N+1
 *             failed training / failed review → solve again (bounded), else the round is abandoned
 *   schedule  discussions (scout) every few hours, or at once when an agent wrote a request
 *
 * Durable: state.json + journal.jsonl are written before and after every agent run; a step found
 * "running" after a crash is re-run, unless its valid result was already written (never autoaccepted
 * for train/submit or quota recovery: those require successful fresh agent confirmation). Waiting (training,
 * scores, quotas, retry backoff) is a "sleeping" step with a checker: plain commands, no model.
 * No Pi imports.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { type CheckOutcome, type CheckShell, type ExecRunner, parseCsv, runCheck } from "../engine/checkers.ts";
import { readJson, RunStore, WORKFLOW_VERSION, writeFileAtomic } from "../engine/store.ts";
import type { CheckSpec, Competition, RunState, Step, StepKind } from "../engine/types.ts";
import { loadConfig, reportEveryText, setReportEvery, type WorkflowConfig, writeDefaultConfig } from "./config.ts";
import { reportFormat, type ReportMeta } from "./reports.ts";
import { appendProgress, type ProgressEntry, writeProgressDocs } from "./progress.ts";
import { validateResult } from "./results.ts";
import { clock, elapsed } from "./live.ts";
import { buildTask } from "./tasks.ts";
import { verifiedFailedCollection } from "./collection.ts";

export interface AgentRun {
	status: "done" | "failed" | "aborted";
	output: string;
	error?: string;
	model?: string;
}
export type AgentRunner = (agent: string, task: string, signal?: AbortSignal) => Promise<AgentRun>;
export type Log = (message: string, level?: "info" | "warning" | "error") => void;

export interface EngineDeps {
	projectDir: string;
	runAgent: AgentRunner;
	exec: ExecRunner;
	/** Bash for `command` checks (Pi's bash); undefined = the platform shell. */
	checkShell?: () => CheckShell | undefined;
	now?: () => Date;
	log?: Log;
	pid?: number;
	isAlive?: (pid: number) => boolean;
	/**
	 * Post a training report to the main chat (in Pi: a custom message kept out of the model's
	 * context). Optional; a throwing callback never affects the workflow.
	 */
	report?: (text: string, meta: ReportMeta) => void;
}

export const AGENT_OF: Record<Exclude<StepKind, "agy">, string> = {
	scout: "scout",
	"adopt-scout": "scout",
	discussions: "scout",
	"adopt-research": "researcher",
	research: "researcher",
	critic: "critic",
	plan: "planner",
	solve: "solver",
	train: "trainer",
	collect: "trainer",
	cleanup: "trainer",
	review: "reviewer",
	submit: "submitter",
	report: "submitter",
};

const OPEN: ReadonlySet<Step["status"]> = new Set(["pending", "running", "sleeping", "waiting_user"]);
const RETRY_BASE_SEC = 60;
/** Wait before trying again when the agent is busy with another run of its session. */
export const AGENT_BUSY_RECHECK_SEC = 120;
/** The subagent package's error when an agent's session is locked by another run. */
const AGENT_BUSY = /is already running \(process \d+\)/;
/**
 * Pi's error for an extension instance used after /reload or a session replacement. An engine that
 * gets it is itself left over from the old instance: its step is not at fault, and the new
 * instance's engine runs the workflow.
 */
const STALE_CTX = /extension ctx is stale after session replacement or reload/;
/** custom-multi-account-package: every account of the model's pool is cooling down (limit, billing, login). */
const POOL_EXHAUSTED = /quota exceeded or unavailable on every account of pool "([^"]+)"/;
/**
 * custom-multi-account-package refused the agent run BEFORE any model request (project limits,
 * usage threshold, every account cooling; the project waits in its queue): nothing ran.
 * Disjoint from POOL_EXHAUSTED: that one says "quota exceeded or unavailable on every account".
 */
const ACCOUNT_WAIT = /no account available yet in pool "([^"]+)" \((.*)\); not started, retry in (\d+)s/;
export const ACCOUNT_WAIT_MIN_SEC = 15;
export const ACCOUNT_WAIT_MAX_SEC = 15 * 60;

/** The queue's retry, from the refusal: pool, reason and seconds (clamped); undefined when it is not one. */
export function accountWait(error: string): { pool: string; reason: string; waitSec: number } | undefined {
	if (POOL_EXHAUSTED.test(error)) return undefined;
	const m = ACCOUNT_WAIT.exec(error);
	if (!m) return undefined;
	return { pool: m[1]!, reason: m[2]!, waitSec: Math.min(Math.max(Number(m[3]), ACCOUNT_WAIT_MIN_SEC), ACCOUNT_WAIT_MAX_SEC) };
}
/** Bounds of the wait for a pool to have a usable account again. */
const POOL_WAIT_MIN_SEC = 60;
const POOL_WAIT_MAX_SEC = 6 * 3600;

/**
 * When the first account of an exhausted pool is usable again, from the router's message
 * ("…usable again in 7m17s; …usable again in 1h27m"), in seconds. Undefined when no account says
 * (e.g. none is logged in): that needs the user, it is a real failure.
 */
export function poolWaitSec(error: string): number | undefined {
	if (!POOL_EXHAUSTED.test(error)) return undefined;
	const secs = [...error.matchAll(/usable again in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/g)]
		.filter((m) => m[1] || m[2] || m[3])
		.map((m) => Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0));
	if (secs.length === 0) return undefined;
	// A little after the cooldown ends, so the account is free when the step runs again.
	return Math.min(Math.max(Math.min(...secs) + 30, POOL_WAIT_MIN_SEC), POOL_WAIT_MAX_SEC);
}
const REPORT_CHECK_SEC = 300;
const UNKNOWN_RECHECK_SEC = 120;

export class Engine {
	readonly store: RunStore;
	state: RunState | undefined;
	#deps: EngineDeps;
	#busy: Step | undefined;
	#ticking = false;
	#abort: AbortController | undefined;
	#disposed = false;
	#configWarnings = new Set<string>();

	constructor(deps: EngineDeps) {
		this.#deps = deps;
		this.store = new RunStore(deps.projectDir, { now: () => this.#now().getTime(), pid: deps.pid, isAlive: deps.isAlive });
		this.state = this.store.load();
	}

	#now(): Date {
		return this.#deps.now?.() ?? new Date();
	}
	#iso(offsetMs = 0): string {
		return new Date(this.#now().getTime() + offsetMs).toISOString();
	}
	#log(message: string, level: "info" | "warning" | "error" = "info") {
		this.#deps.log?.(message, level);
	}
	/**
	 * Build and post a report. Building happens inside the guard too: a failure there (bad data in
	 * an old state file) or in posting (e.g. a stale Pi context) is logged, never thrown, so it can
	 * never keep a step from finishing.
	 */
	#report(build: () => string, meta: ReportMeta) {
		if (!this.#deps.report || this.#disposed) return;
		try {
			this.#deps.report(build(), meta);
		} catch (error) {
			try {
				this.#log(`competition: could not post the ${meta.kind} report of ${meta.step}: ${error instanceof Error ? error.message : String(error)}`, "warning");
			} catch {
				// logging is best effort too
			}
		}
	}

	get config(): WorkflowConfig {
		const { config, problems } = loadConfig(this.store.path("workflow.json"));
		for (const problem of problems) {
			if (!this.#configWarnings.has(problem)) this.#log(`competition config: ${problem}`, "warning");
			this.#configWarnings.add(problem);
		}
		return config;
	}
	get busy(): Step | undefined {
		return this.#busy;
	}

	/**
	 * Stop for good (Pi is reloading or closing): stop the agent working now, run nothing more and
	 * never write the run again, so this engine cannot race the one that replaces it. A step that
	 * was running stays "running" in state.json: the next engine resumes it (and accepts its result
	 * if the agent had written a valid one, except train/submit and quota recovery).
	 */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.store.close();
		this.#abort?.abort();
	}
	get disposed(): boolean {
		return this.#disposed;
	}

	reload(): RunState | undefined {
		if (!this.#busy && !this.#ticking) this.state = this.store.load();
		return this.state;
	}

	// ---- lock -------------------------------------------------------------------------------------

	/** Take the run's lock (one Pi process drives it). Throws when another live process holds it. */
	lock(): void {
		const got = this.store.acquire();
		if (!got.ok) throw new Error(`another Pi window (pid ${got.holder.pid}) is running this workflow; use it, or close it first`);
	}

	// ---- start --------------------------------------------------------------------------------------

	async start(options: { name: string; url?: string; platform: Competition["platform"]; slug?: string; adopt: boolean }): Promise<RunState> {
		const current = this.#prepareMutation();
		if (current?.status === "active") throw new Error("a workflow is already running in this repository (/run status)");
		writeDefaultConfig(this.store.path("workflow.json"));
		for (const d of ["results", "handoff", "debate", "requests", "runs"]) mkdirSync(this.store.path(d), { recursive: true });
		const now = this.#iso();
		this.state = {
			version: 1,
			workflowVersion: WORKFLOW_VERSION,
			createdAt: now,
			updatedAt: now,
			competition: { name: options.name, platform: options.platform, ...(options.url ? { url: options.url } : {}), ...(options.slug ? { slug: options.slug } : {}) },
			status: "active",
			autoloop: false,
			adopt: options.adopt,
			round: 0,
			steps: [],
			noImprovement: 0,
			researchedInStreak: false,
			protected: [],
		};
		if (options.adopt) await this.#collectAdoptFacts();
		this.#add(options.adopt ? "adopt-scout" : "scout", 0, {});
		this.store.save(this.state, "start", { competition: this.state.competition, adopt: options.adopt });
		return this.state;
	}

	/** Facts for adopting, collected with code so the agents use real numbers. */
	async #collectAdoptFacts(): Promise<void> {
		const c = this.state!.competition;
		const lines = ["# Facts collected by the workflow (code, not a model)", ""];
		const git = await this.#deps.exec("git", ["log", "-n", "200", "--date=iso", "--pretty=format:%h %ad %s"], {
			timeoutMs: 20_000,
			cwd: this.#deps.projectDir,
			env: { ...process.env, GIT_CEILING_DIRECTORIES: join(this.#deps.projectDir, "..") },
		});
		lines.push("## Git history (newest first, up to 200)", "", git.code === 0 && git.stdout.trim() ? ["```", git.stdout.trim(), "```"].join("\n") : "not available", "");
		if (c.platform === "kaggle" && c.slug) {
			const subs = await this.#deps.exec("kaggle", ["competitions", "submissions", "-c", c.slug, "--csv"], { timeoutMs: 60_000 });
			const rows = subs.code === 0 ? parseCsv(subs.stdout) : [];
			lines.push("## Kaggle submissions", "");
			if (rows.length > 0) {
				const cols = Object.keys(rows[0]!);
				lines.push(`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${cols.map((k) => (r[k] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`));
			} else lines.push(`not available${subs.code !== 0 ? ` (${(subs.stderr || subs.stdout).trim().slice(0, 200)})` : ""}`);
			lines.push("");
		}
		writeFileAtomic(this.store.path("adopt-facts.md"), `${lines.join("\n")}\n`);
	}

	// ---- steps ----------------------------------------------------------------------------------------

	#add(kind: Exclude<StepKind, "agy">, round: number, input: Record<string, unknown>, name?: string, extra: Partial<Step> = {}): Step {
		const base = `r${round}.${name ?? kind}`;
		let key = base;
		for (let n = 2; this.state!.steps.some((s) => s.key === key); n++) key = `${base}.${n}`;
		// Never propagate removed options from legacy input snapshots to new steps.
		const { agyEnabled: _enabled, agyModel: _model, ...currentInput } = input;
		const step: Step = { key, kind, agent: AGENT_OF[kind], round, input: currentInput, status: "pending", createdAt: this.#iso(), retries: 0, ...extra };
		this.state!.steps.push(step);
		return step;
	}

	step(key: string): Step | undefined {
		return this.state?.steps.find((s) => s.key === key);
	}

	#sleep(step: Step, reason: string, check: CheckSpec, everySec: number, firstAt?: string, deadline?: string) {
		step.status = "sleeping";
		step.wait = { reason, check, checkEverySec: everySec, nextCheckAt: firstAt ?? this.#iso(everySec * 1000), ...(deadline ? { deadline } : {}), checkErrors: 0 };
	}

	#waitUser(step: Step, action: string) {
		step.status = "waiting_user";
		step.userAction = action;
		delete step.wait;
		this.#log(`competition: ${step.key} needs you: ${action}`, "warning");
	}

	/** Persist the gate before moving evidence: a crash at either boundary cannot accept it.
	 * Also recognises old-format pool waits before retry/done can erase their error. A crashed
	 * train/submit may have hit quota BEFORE we could save that fact: treat its outcome as unknown,
	 * not successful just because it wrote a result. Other non-quota crash recovery is unchanged.
	 */
	#ensureQuotaRecovery(step: Step, quotaError?: string): void {
		const legacy = OPEN.has(step.status) && (POOL_EXHAUSTED.test(step.error ?? "") || /^every account of pool ".*" is at its limit$/.test(step.wait?.reason ?? ""));
		const uncertainJob = step.status === "running" && (step.kind === "train" || step.kind === "submit");
		let changed = false;
		if (quotaError !== undefined || (!step.quotaRecovery && (legacy || uncertainJob))) {
			step.quotaRecovery ??= { since: this.#iso() };
			if (quotaError !== undefined) step.error = quotaError;
			changed = true;
		}
		// Older states may pair a quota error/gate with a real job checker. Preserve that
		// checker for the agent, but only a confirmation timer may wake this step now.
		if (step.quotaRecovery && step.wait && step.wait.check.kind !== "time") {
			step.quotaRecovery.previousWait ??= step.wait;
			const delay = poolWaitSec(step.error ?? "") ?? 0;
			this.#sleep(step, "quota recovery requires agent confirmation", { kind: "time" }, delay, this.#iso(delay * 1000));
			changed = true;
		}
		if (changed) this.store.save(this.state!, "quota-recovery-required", { step: step.key });
		if (step.quotaRecovery) this.store.preserveUnconfirmed(step);
	}

	/** Re-queue a step to run its agent again (its old result can no longer be accepted). */
	#requeue(step: Step) {
		// After a busy agent, the other run may have written this step's result: keep it (see #runStep).
		if (!step.agentBusy || step.quotaRecovery) this.store.staleResult(step);
		step.status = "pending";
		delete step.wait;
		delete step.userAction;
		delete step.parkedWait;
	}

	#stop(reason: string, status: "stopped" | "done" = "stopped") {
		const s = this.state!;
		s.status = status;
		s.stopReason = reason;
		s.autoloop = false;
		this.#log(`competition: workflow ${status === "done" ? "finished" : "stopped"}: ${reason}`, status === "done" ? "info" : "warning");
	}

	// ---- choosing and running a step ---------------------------------------------------------------

	nextRunnable(): Step | undefined {
		const s = this.state;
		if (!s || s.status !== "active" || this.#busy || this.#ticking || this.#disposed) return undefined;
		return (
			s.steps.find((x) => x.status === "running") ?? // interrupted by a crash or close
			s.steps.find((x) => x.status === "pending" && x.kind === "discussions") ??
			s.steps.find((x) => x.status === "pending")
		);
	}

	/** Run one runnable step. Returns it, or undefined when nothing can run now. */
	async runOne(): Promise<Step | undefined> {
		if (this.#disposed || this.#busy || this.#ticking) return undefined;
		this.lock();
		this.reload();
		if (!this.state) throw new Error("no workflow in this repository: /run start <competition url>");
		await this.tick();
		if (this.#disposed) return undefined;
		this.store.assertOwned();
		const step = this.nextRunnable();
		if (!step) return undefined;
		await this.#runStep(step);
		return step;
	}

	/** Run steps until nothing can run now, the run stops, or autoloop is turned off (if `whileAutoloop`). */
	async loop(options: { whileAutoloop: boolean } = { whileAutoloop: true }): Promise<number> {
		let ran = 0;
		for (;;) {
			if (this.#disposed) break;
			this.reload();
			if (!this.state || this.state.status !== "active" || (options.whileAutoloop && !this.state.autoloop)) break;
			const step = await this.runOne();
			if (!step) break;
			ran++;
		}
		return ran;
	}

	abortCurrent(): boolean {
		if (!this.#abort) return false;
		this.#abort.abort();
		return true;
	}

	async #runStep(step: Step): Promise<void> {
		const s = this.state!;
		if (step.kind === "agy" || step.agent === "agy") throw new Error("AGY was removed; resume to migrate the legacy step, never replay it");
		const interrupted = step.status === "running";
		this.#ensureQuotaRecovery(step);
		if (!step.quotaRecovery && (interrupted || step.agentBusy)) {
			// Crash after the agent wrote a valid result, or the run that kept the agent busy wrote it:
			// accept it without running the agent again.
			const got = this.store.readResult(step);
			const valid = got.value ? validateResult(step.kind, got.value, step.input) : undefined;
			if (valid?.ok) {
				delete step.agentBusy;
				delete step.error;
				this.store.journal("recovered", { step: step.key });
				this.#complete(step, valid.value);
				this.#announce(step);
				this.store.save(s, "done", { step: step.key, recovered: true });
				return;
			}
		}
		delete step.agentBusy;
		this.store.staleResult(step);
		step.status = "running";
		step.startedAt = this.#iso();
		if (step.quotaRecovery) step.quotaRecovery.confirmationToken = randomUUID();
		this.store.save(s, "running", { step: step.key, agent: step.agent, interrupted });
		this.#log(`competition: ${step.key} → ${step.agent}`);

		const task = buildTask(step, {
			state: s,
			config: { ...this.config, debateTurns: this.#debateTurns(step) },
			now: this.#now(),
			resultPath: `.pi/competition/results/${step.key}.json`,
			interrupted,
			...(step.kind === "discussions" ? { requests: this.pendingRequests() } : {}),
		});
		this.#busy = step;
		this.#abort = new AbortController();
		let run: AgentRun;
		try {
			run = await this.#deps.runAgent(step.agent, task, this.#abort.signal);
		} catch (error) {
			run = { status: "failed", output: "", error: error instanceof Error ? error.message : String(error) };
		} finally {
			const aborted = this.#abort.signal.aborted;
			this.#busy = undefined;
			this.#abort = undefined;
			if (aborted && !this.#disposed) {
				this.store.assertOwned();
				step.status = "pending";
				step.error = "stopped by the user before finishing";
				this.store.save(s, "aborted", { step: step.key });
				this.#log(`competition: ${step.key} stopped; it runs again on /step or /run resume`, "warning");
			}
		}
		if (this.#disposed) return; // Pi reloaded or closed: the next engine resumes this step
		this.store.assertOwned(); // never process an old agent reply after another window took over
		if (step.status !== "running") { // aborted; a simultaneous quota failure still needs confirmation
			if (run.status === "failed" && POOL_EXHAUSTED.test(run.error ?? "")) this.#ensureQuotaRecovery(step, run.error ?? "");
			return;
		}

		// This engine belongs to an extension instance Pi has replaced (a reload it missed): stop for
		// good without writing. Not the step's failure; the current engine resumes the step.
		if (run.status === "failed" && STALE_CTX.test(run.error ?? "")) {
			this.#log(`competition: ${step.key}: this workflow instance is left over from before a reload; it stops (the current one continues the step, not counted as a failure)`, "warning");
			this.dispose();
			return;
		}

		// The agent's session was locked by another run (another window, or a run that outlived a
		// reload): not this step's failure. Wait for it; its result may be this step's (see above).
		if (run.status === "failed" && AGENT_BUSY.test(run.error ?? "")) {
			step.agentBusy = true;
			this.#sleep(step, `${step.agent} is busy with another run of its session`, { kind: "time" }, AGENT_BUSY_RECHECK_SEC);
			this.#log(`competition: ${step.key}: ${run.error}; trying again in ${AGENT_BUSY_RECHECK_SEC}s (not counted as a failure)`, "warning");
			this.store.save(s, "agent-busy", { step: step.key, error: run.error });
			return;
		}

		// The account package refused to start the agent (its pool's queue, limits, every account
		// cooling): nothing ran, so no side effects even for train/submit. A plain timed retry, not a
		// failure and no quota recovery. (No early wake when the pool frees: /run resume, or the timer.)
		const queued = run.status === "failed" ? accountWait(run.error ?? "") : undefined;
		if (queued) {
			this.#sleep(step, `waiting for an account of pool "${queued.pool}" (${queued.reason})`, { kind: "time" }, queued.waitSec);
			this.#log(`competition: ${step.key}: no account available yet in pool "${queued.pool}" (${queued.reason}); ${step.agent} was not started and runs again at ${clock(step.wait!.nextCheckAt)} (not counted as a failure)`, "warning");
			this.store.save(s, "account-wait", { step: step.key, pool: queued.pool, reason: queued.reason, waitSec: queued.waitSec });
			return;
		}

		// Every account of the model's pool is at its limit for now (shared cooldowns): not this step's
		// failure either. Wait until the first account is usable again, then run the agent again.
		const quotaFailed = run.status === "failed" && POOL_EXHAUSTED.test(run.error ?? "");
		const poolWait = quotaFailed ? poolWaitSec(run.error ?? "") : undefined;
		if (poolWait !== undefined) {
			const pool = POOL_EXHAUSTED.exec(run.error ?? "")?.[1] ?? "?";
			step.error = run.error;
			this.#sleep(step, `every account of pool "${pool}" is at its limit`, { kind: "time" }, poolWait);
			this.#ensureQuotaRecovery(step, run.error ?? ""); // persist gate AND timer before moving evidence
			this.#log(`competition: ${step.key}: every account of pool "${pool}" is at its limit; ${step.agent} runs again at ${clock(step.wait!.nextCheckAt)} (not counted as a failure)`, "warning");
			this.store.save(s, "pool-wait", { step: step.key, pool, waitSec: poolWait });
			return;
		}

		if (quotaFailed) this.#ensureQuotaRecovery(step, run.error ?? "");
		const got = this.store.readResult(step);
		let problem: string | undefined;
		if (step.quotaRecovery && run.status !== "done") {
			problem = `the agent ${run.status}: ${run.error ?? "no details"}; quota recovery still requires successful confirmation`;
		} else if (step.quotaRecovery && got.value && (
			got.value.quotaRecoveryToken !== step.quotaRecovery.confirmationToken ||
			typeof got.value.quotaRecoveryEvidence !== "string" || !got.value.quotaRecoveryEvidence.trim()
		)) {
			problem = "quota recovery requires a fresh result with this attempt's quotaRecoveryToken and quotaRecoveryEvidence";
		} else if (got.value) {
			const valid = validateResult(step.kind, got.value, step.input);
			if (valid.ok) {
				delete step.error;
				// needs_user is not confirmation: keep the gate for /run done or retry.
				if (valid.value.status !== "needs_user") delete step.quotaRecovery;
				this.#complete(step, valid.value);
				this.#announce(step);
				this.store.save(s, (step.status as Step["status"]), { step: step.key, result: valid.value });
				return;
			}
			problem = `the result file is invalid: ${valid.error}`;
		} else problem = run.status !== "done" ? `the agent ${run.status}: ${run.error ?? "no details"}` : `${got.error} (the agent must write it last)`;
		this.#fail(step, problem);
		this.store.save(s, "attempt-failed", { step: step.key, problem, retries: step.retries });
	}

	/** Say that a step's agent finished, with its summary and what comes next. */
	#announce(step: Step) {
		const s = this.state!;
		const took = step.startedAt ? ` after ${elapsed(this.#now().getTime() - Date.parse(step.startedAt))}` : "";
		const summary = typeof step.result?.summary === "string" ? `: ${step.result.summary.replace(/\s+/g, " ").slice(0, 160)}` : "";
		const hhmm = clock;
		if (step.status === "sleeping") {
			this.#log(`competition: ⏳ ${step.key} (${step.agent})${took}: ${step.wait?.reason}; next check ${hhmm(step.wait?.nextCheckAt)}`);
			return;
		}
		if (step.status !== "done") return; // waiting for the user: already said
		const next = s.steps.filter((x) => x !== step && OPEN.has(x.status)).at(-1);
		const then = !next
			? ""
			: next.status === "sleeping"
				? ` — next: ${next.key} (${next.agent}) at ${hhmm(next.wait?.nextCheckAt)}`
				: next.status === "waiting_user"
					? ` — next: ${next.key} needs you`
					: ` — next: ${next.key} (${next.agent})`;
		this.#log(`competition: ✓ ${step.key} (${step.agent}) done${took}${summary}${then}`);
	}

	#fail(step: Step, problem: string) {
		step.retries++;
		step.error = problem;
		this.store.staleResult(step);
		if (step.retries <= this.config.maxStepRetries) {
			const backoff = RETRY_BASE_SEC * 2 ** (step.retries - 1);
			this.#sleep(step, `retry ${step.retries}/${this.config.maxStepRetries} after: ${problem}`, { kind: "time" }, backoff);
			this.#log(`competition: ${step.key} failed (${problem}); retrying in ${backoff}s`, "warning");
		} else this.#waitUser(step, `failed ${step.retries} times: ${problem}. Fix the cause, then /run retry ${step.key}`);
	}

	// ---- what a valid result leads to ------------------------------------------------------------------

	#done(step: Step) {
		step.status = "done";
		step.endedAt = this.#iso();
		delete step.wait;
		delete step.userAction;
		delete step.parkedWait;
	}

	#complete(step: Step, r: Record<string, unknown>) {
		const s = this.state!;
		step.result = r;
		const i = step.input;
		const cfg = this.config;
		switch (step.kind) {
			case "scout":
			case "adopt-scout": {
				this.#done(step);
				const c = s.competition;
				c.metricName = r.metricName as string;
				c.metricDirection = r.metricDirection as "max" | "min";
				c.codeCompetition = r.codeCompetition as boolean;
				if (typeof r.deadline === "string") c.deadline = r.deadline;
				if (typeof r.dailySubmissionLimit === "number") c.dailySubmissionLimit = r.dailySubmissionLimit;
				s.discussionsNextAt = this.#iso(cfg.discussionCheckHours * 3_600_000);
				if (step.kind === "scout") this.#startDebate(0, false);
				else this.#add("adopt-research", 0, { ...this.#debateSettings(), turn: 1, debate: "" });
				return;
			}
			case "adopt-research":
				this.#done(step);
				this.#add("critic", 0, { ...i, turn: 1, debate: "", final: true, expectedProposalIds: r.proposals }, "critic.t1");
				return;
			case "research": {
				this.#done(step);
				if (i.closing === true) {
					if (s.round === 0) s.round = 1;
					this.#add("plan", s.round, { forceResearchDone: i.forced === true, closedByResearcher: true, consensus: false });
					return;
				}
				const turn = Number(i.turn);
				this.#add("critic", step.round, { ...i, turn, final: turn >= this.#debateTurns(step), expectedProposalIds: r.proposals }, `critic.t${turn}`);
				return;
			}
			case "critic": {
				this.#done(step);
				const turn = Number(i.turn);
				if (i.final !== true && turn < this.#debateTurns(step)) this.#add("research", step.round, { ...i, turn: turn + 1 }, `research.t${turn + 1}`);
				else {
					if (s.round === 0) s.round = 1;
					this.#add("plan", s.round, { forceResearchDone: i.forced === true });
				}
				return;
			}
			case "plan": {
				this.#done(step);
				const action = r.action as string;
				if (action === "run") this.#add("solve", step.round, { proposal: r.proposal, location: r.location, planKey: step.key, attempt: 1 });
				else if (action === "research") {
					const debates = s.steps.filter((x) => x.round === step.round && x.kind === "research" && x.input.turn === 1).length;
					if (debates >= 3) this.#stop(`the planner asked for research ${debates} times in round ${step.round} without running anything`);
					else this.#startDebate(step.round, false);
				} else if (action === "wait") {
					const next = this.#add("plan", step.round, { ...i });
					this.#sleep(next, `planner waits: ${r.reason as string}`, { kind: "time" }, 0, r.until as string);
				} else this.#stop(`the planner stopped: ${r.reason as string}`);
				return;
			}
			case "solve":
				this.#done(step);
				this.#add("train", step.round, { solveKey: step.key, proposal: i.proposal, location: i.location, planKey: i.planKey, attempt: i.attempt, commit: r.commit });
				return;
			case "train": {
				const status = r.status as string;
				if (status === "launched") {
					const check = r.check as CheckSpec;
					this.#sleep(step, `training on ${r.location as string}`, check, (r.checkEverySec as number | undefined) ?? cfg.defaultCheckEverySec, undefined, r.deadline as string | undefined);
					step.wait!.launchedAt = step.wait!.lastReportAt = this.#iso();
					this.#report(() => reportFormat.start(step, s.competition.name, this.#now().getTime()), { kind: "start", step: step.key, round: step.round, status: "launched", nextCheckAt: step.wait!.nextCheckAt });
					return;
				}
				if (status === "needs_user") {
					this.#waitUser(step, `${r.message as string} — then /run done ${step.key}`);
					return;
				}
				this.#done(step);
				this.#add("collect", step.round, { ...this.#carry(step), trainKey: step.key, trainingFailed: status === "failed" });
				return;
			}
			case "collect": {
				if (r.status === "failed") {
					if (verifiedFailedCollection(this.store.projectDir, step.round, i, r)) {
						// Keep trainingFailed on the input, but normalize the collection's own outcome.
						r.status = "ok";
						this.#log(`competition: ${step.key}: verified local outputs accepted; training failed, collection succeeded`);
					} else {
						const cleaned = (r.cleanup as { done?: boolean } | undefined)?.done === true;
						this.#waitUser(step, `collection not verified (${r.summary as string}); ${cleaned ? "the agent reports remote resources already cleaned up; do not relaunch training or assume they can be downloaded again" : "do not clean up remote resources until the download is verified"}. Verify the existing outputs in .pi/competition/runs/r${step.round}/, or recover missing files, then /run done ${step.key}. This reruns collection only: report status ok when outputs are verified, even if training failed`);
						return;
					}
				}
				this.#done(step);
				this.#recordUsage(step, r);
				const cleanup = r.cleanup as { done: boolean; remaining: string[] };
				const next = i.trainingFailed ? "fix" : "review";
				const carry = { ...this.#carry(step), collectKey: step.key, cv: r.cv, next, reason: i.trainingFailed ? `training failed: ${r.summary as string}` : undefined };
				if (!cleanup.done) this.#add("cleanup", step.round, { ...carry, remaining: cleanup.remaining });
				else this.#proceed(step, carry);
				return;
			}
			case "cleanup":
				if (r.done !== true) {
					this.#waitUser(step, `remote resources are still there: ${(r.remaining as string[]).join(", ") || "see the handoff"}. Delete them yourself, then /run done ${step.key}`);
					return;
				}
				this.#done(step);
				this.#proceed(step, i);
				return;
			case "review":
				this.#done(step);
				if (r.verdict === "pass") {
					const key = `${s.competition.slug ?? s.competition.name.replace(/[^\w-]+/g, "-")}-r${step.round}-a${String(i.attempt)}`;
					this.#add("submit", step.round, { ...this.#carry(step), reviewKey: step.key, key, cv: i.cv });
				} else this.#fixOrAbandon(step, `review failed: ${r.summary as string}${Array.isArray(r.issues) ? ` (${(r.issues as string[]).join("; ")})` : ""}`);
				return;
			case "submit": {
				for (const p of (r.protected as string[] | undefined) ?? []) if (!s.protected.includes(p)) s.protected.push(p);
				const status = r.status as string;
				if (status === "needs_user") {
					this.#waitUser(step, `submission access blocked: ${r.message as string} — then /run done ${step.key}; the submitter will check submission history and continue`);
					return;
				}
				this.#done(step);
				if (status === "scored") this.#finishRound(step, { lb: r.lb as number, rank: r.rank as number | undefined, top1: r.top1 as number | undefined, cv: i.cv as number | undefined });
				else if (status === "submitted") {
					const report = this.#add("report", step.round, { ...this.#carry(step), submitKey: step.key, key: i.key, cv: i.cv });
					this.#sleep(report, "waiting for the score", (r.check as CheckSpec | undefined) ?? { kind: "agent" }, (r.checkEverySec as number | undefined) ?? REPORT_CHECK_SEC);
				} else if (status === "limit_reached") {
					const again = this.#add("submit", step.round, { ...i });
					this.#sleep(again, "daily submission limit reached", { kind: "time" }, 0, r.resetAt as string);
				} else this.#finishRound(step, undefined, "the submitter skipped the submission");
				return;
			}
			case "report": {
				if (r.status === "pending") {
					this.#sleep(step, "score not available yet", step.wait?.check ?? { kind: "agent" }, REPORT_CHECK_SEC);
					return;
				}
				this.#done(step);
				if (r.status === "scored") this.#finishRound(step, { lb: r.lb as number, rank: r.rank as number | undefined, top1: r.top1 as number | undefined, cv: (r.cv as number | undefined) ?? (i.cv as number | undefined) });
				else this.#finishRound(step, undefined, `the submission failed: ${r.summary as string}`);
				return;
			}
			case "discussions": {
				this.#done(step);
				s.discussionsNextAt = this.#iso(cfg.discussionCheckHours * 3_600_000);
				for (const id of (r.handledRequests as string[] | undefined) ?? []) this.#archiveRequest(id);
				if (r.important === true) this.#log(`competition: the scout flagged IMPORTANT discussion news (${step.key}); the planner reads it next round`, "warning");
				return;
			}
		}
	}

	/** Inputs that follow an experiment from step to step. */
	#carry(step: Step): Record<string, unknown> {
		const { proposal, location, planKey, attempt } = step.input;
		return { proposal, location, planKey, attempt };
	}

	#proceed(step: Step, carry: Record<string, unknown>) {
		if (carry.next === "fix") this.#fixOrAbandon(step, String(carry.reason ?? "training failed"));
		else this.#add("review", step.round, { ...this.#carry(step), collectKey: carry.collectKey, cv: carry.cv });
	}

	#fixOrAbandon(step: Step, reason: string) {
		const attempt = Number(step.input.attempt ?? 1);
		if (attempt < 1 + this.config.maxFixAttempts) this.#add("solve", step.round, { ...this.#carry(step), attempt: attempt + 1, fix: reason });
		else this.#finishRound(step, undefined, `round ${step.round} abandoned after ${attempt} attempt(s): ${reason}`);
	}

	#startDebate(round: number, forced: boolean) {
		const n = this.state!.steps.filter((x) => x.round === round && x.kind === "research" && x.input.turn === 1).length;
		this.#add("research", round, { ...this.#debateSettings(), turn: 1, debate: n === 0 ? "" : `-${n + 1}`, forced }, "research.t1");
	}

	#debateSettings() {
		const cfg = this.config;
		return { debateTurns: cfg.debateTurns };
	}

	#debateTurns(step: Step): number {
		// Preserve explicit/snapshotted turn counts; old reviewer flags have no effect.
		const raw = readJson<Record<string, unknown>>(this.store.path("workflow.json"));
		const legacy = typeof raw?.debateTurns === "number" && Number.isInteger(raw.debateTurns) && raw.debateTurns >= 1 && raw.debateTurns <= 6 ? raw.debateTurns : 2;
		return Number(step.input.debateTurns ?? legacy);
	}

	#finishRound(step: Step, score: { lb: number; rank?: number; top1?: number; cv?: number } | undefined, why?: string) {
		const s = this.state!;
		const cfg = this.config;
		if (score) {
			const entry: ProgressEntry = { at: this.#iso(), round: step.round, lb: score.lb, key: String(step.input.key ?? step.key) };
			if (typeof step.input.proposal === "string") entry.proposal = step.input.proposal;
			if (score.cv !== undefined) entry.cv = score.cv;
			if (score.rank !== undefined) entry.rank = score.rank;
			if (score.top1 !== undefined) entry.top1 = score.top1;
			const all = appendProgress(this.store.path("progress.json"), entry);
			writeProgressDocs(this.store.projectDir, s.competition, all, this.#now());
			const better = !s.best || (s.competition.metricDirection === "min" ? score.lb < s.best.lb : score.lb > s.best.lb);
			if (better) {
				s.best = { lb: score.lb, round: step.round };
				s.noImprovement = 0;
				s.researchedInStreak = false;
			} else s.noImprovement++;
			this.#log(`competition: round ${step.round}: LB ${score.lb}${score.rank !== undefined ? `, rank ${score.rank}` : ""}${score.top1 !== undefined ? `, rank-1 ${score.top1}` : ""}${better ? " (new best)" : ""}`);
			if (score.rank === 1 && cfg.stopAtRank1) {
				this.#stop("rank 1 reached", "done");
				return;
			}
		} else {
			s.noImprovement++;
			if (why) this.#log(`competition: ${why}`, "warning");
		}
		s.round = step.round + 1;
		// N rounds without improvement → new research is forced; N more after it → stop and ask the user.
		if (s.researchedInStreak && s.noImprovement >= 2 * cfg.noImprovementRounds) {
			this.#stop(`no improvement for ${s.noImprovement} rounds, even after new research`);
			return;
		}
		if (!s.researchedInStreak && s.noImprovement >= cfg.noImprovementRounds) {
			s.researchedInStreak = true;
			this.#startDebate(s.round, true);
			return;
		}
		this.#add("plan", s.round, {});
	}

	#recordUsage(step: Step, r: Record<string, unknown>) {
		const usage = r.usage as Record<string, unknown> | undefined;
		const path = this.store.path("usage.json");
		const all = readJson<Record<string, unknown>[]>(path) ?? [];
		all.push({ at: this.#iso(), step: step.key, round: step.round, location: step.input.location, ...(usage ?? {}) });
		writeFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`);
	}

	// ---- requests to the scout -------------------------------------------------------------------------

	pendingRequests(): { id: string; title: string }[] {
		const dir = this.store.path("requests");
		if (!existsSync(dir)) return [];
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() && /^q-[\w-]+\.md$/.test(e.name))
			.map((e) => ({ id: e.name.replace(/\.md$/, ""), title: readFileSync(join(dir, e.name), "utf8").split(/\r?\n/).find((l) => l.trim())?.replace(/^#+\s*/, "").slice(0, 120) ?? "" }))
			.sort((a, b) => a.id.localeCompare(b.id));
	}

	#archiveRequest(id: string) {
		const from = this.store.path("requests", `${id}.md`);
		if (!existsSync(from)) return;
		mkdirSync(this.store.path("requests", "done"), { recursive: true });
		renameSync(from, this.store.path("requests", "done", `${id}.md`));
	}

	// ---- time: checkers, schedule, deadline ----------------------------------------------------------

	/** Wake due sleeping steps (checkers), schedule discussions, enforce the deadline. */
	async tick(): Promise<void> {
		if (this.#disposed || this.#busy || this.#ticking) return;
		this.lock();
		this.reload();
		this.#ticking = true;
		try {
			await this.#tick();
		} finally {
			this.#ticking = false;
		}
	}

	#legacyProcessGuard(): { guards: string[]; action: string } | undefined {
		const guards = ["agy-process-lease.json", "agy-process-unresolved.json"].filter((file) => {
			try { lstatSync(this.store.path(file)); return true; }
			catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
		});
		if (!guards.length) return undefined;
		return { guards, action: "AGY was removed, but a legacy process guard remains. Do not delete an active lease or retry a process. Verify the recorded process and ALL descendants have exited; only then manually remove agy-process-lease.json and agy-process-unresolved.json (if present), restart Pi, and /run resume. No result is autoaccepted." };
	}

	/** Compatibility only: no legacy reviewer may run, recover a result, or execute a checker.
	 * Called under the owned lock before any scheduling/checking. Journal the original record,
	 * retain all files as evidence, and never turn an unfinished review into a successful one.
	 */
	#migrateLegacyReviews(): boolean {
		const s = this.state!;
		this.store.assertOwned();
		const obsolete = s.steps.filter((x) => x.kind === "agy" && x.status !== "done" && x.status !== "skipped");
		const guarded = this.#legacyProcessGuard();
		if (guarded) {
			const { guards, action } = guarded;
			const evidence = structuredClone(obsolete);
			for (const step of obsolete) this.#waitUser(step, action);
			this.#stop(action);
			this.store.save(s, "legacy-agy-guard-blocked", { guards, evidence });
			return false;
		}
		for (const step of obsolete) {
			const turn = Number(step.input.turn ?? 1);
			const critics = s.steps.slice(0, s.steps.indexOf(step)).filter((x) => x.kind === "critic" && x.status === "done" && x.round === step.round &&
				String(x.input.debate ?? "") === String(step.input.debate ?? "") && Number(x.input.turn ?? 1) === turn);
			const critic = critics[0];
			const turns = critic ? this.#debateTurns(critic) : 0;
			const evidence = structuredClone(step);
			if (critics.length !== 1 || !Number.isInteger(turn) || !Number.isInteger(turns) || turn < 1 || turn > turns || turns > 6 ||
				!critic?.result || !validateResult("critic", critic.result, critic.input).ok || obsolete.length > 1) {
				const action = "AGY was removed; legacy continuation is ambiguous or has no valid completed critic. Inspect state.json and journal.jsonl and repair the debate continuation before /run resume. Do not mark this review successful or replay it.";
				this.#waitUser(step, action);
				this.#stop(action);
				this.store.save(s, "legacy-agy-migration-blocked", { evidence });
				return false;
			}
			step.status = "skipped";
			step.userAction = "Obsolete reviewer bypassed by migration, NOT completed or consensus. Original record is in journal.jsonl; result files are unconfirmed evidence only.";
			// A pre-existing continuation (especially train/submit) is never replaced or advanced.
			const existing = s.steps.filter((x) => x !== step && x.kind !== "discussions" && OPEN.has(x.status));
			if (!existing.length) {
				const input = { ...critic.input, debateTurns: turns, turn: turn + 1 };
				if (critic.input.final !== true && turn < turns) {
					this.#add("research", critic.round, input, `research.t${turn + 1}`);
				} else {
					// Preserve all disagreements from the old three-party debate, never infer consensus.
					this.#add("research", critic.round, { ...input, closing: true }, "research.final");
				}
			}
			this.store.save(s, "legacy-agy-bypassed", { evidence, critic: critic.key, continuation: existing.length ? existing.map((x) => x.key) : [s.steps.at(-1)!.key], consensus: false });
			this.#log(`competition: ${step.key} bypassed (AGY removed, not completed); evidence preserved`, "warning");
		}
		return true;
	}

	async #tick(): Promise<void> {
		const s = this.state;
		if (!s || s.status !== "active" || this.#disposed) return;
		if (!this.#migrateLegacyReviews()) return;
		const now = this.#now().getTime();
		let changed = false;

		if (s.competition.deadline && now > Date.parse(s.competition.deadline)) {
			this.#stop(`the final deadline passed (${s.competition.deadline})`, "done");
			this.store.save(s, "deadline");
			return;
		}

		for (const step of s.steps) {
			if (step !== this.#busy && OPEN.has(step.status)) this.#ensureQuotaRecovery(step);
		}
		if (this.#repairUnlaunchedTraining()) changed = true;
		if (this.#resumePoolWaits()) changed = true;

		for (const step of s.steps) {
			if (step.status !== "sleeping" || !step.wait || Date.parse(step.wait.nextCheckAt) > now) continue;
			const outcome = await runCheck(step.wait.check, this.#deps.exec, { shell: this.#deps.checkShell?.(), cwd: this.#deps.projectDir });
			if (this.#disposed) return;
			this.store.assertOwned(); // a checker from an old owner must not advance or archive anything
			this.#onCheck(step, outcome);
			changed = true;
		}

		const scouted = s.steps.some((x) => (x.kind === "scout" || x.kind === "adopt-scout") && x.status === "done");
		const open = s.steps.some((x) => x.kind === "discussions" && OPEN.has(x.status));
		if (scouted && !open && ((s.discussionsNextAt && now >= Date.parse(s.discussionsNextAt)) || this.pendingRequests().length > 0)) {
			this.#add("discussions", s.round, {}, "discussions");
			changed = true;
		}
		if (changed) this.store.save(s, "tick");
	}

	/**
	 * Repair what versions before 0.3.11 could leave behind: a training step that only waited to run
	 * its agent again was marked done ("training finished") although nothing had been launched, and
	 * a collect step was started for it. Such a step is done without any result. It is run again and
	 * its collect step, if not finished, is dropped. (A step the user declared done with /run done is
	 * left alone: its collect step says so.)
	 */
	#repairUnlaunchedTraining(): boolean {
		const s = this.state!;
		let repaired = false;
		for (const train of s.steps) {
			if (train.kind !== "train" || train.status !== "done" || train.result) continue;
			const collect = s.steps.find((x) => x.kind === "collect" && x.input.trainKey === train.key);
			if (!collect || collect.input.userRan === true || collect.status === "done" || collect === this.#busy) continue;
			this.store.staleResult(collect);
			s.steps.splice(s.steps.indexOf(collect), 1);
			train.status = "pending";
			train.retries = 0;
			delete train.error;
			delete train.endedAt;
			delete train.wait;
			delete train.userAction;
			this.store.journal("repair-unlaunched-training", { step: train.key, dropped: collect.key });
			this.#log(`competition: ${train.key} was recorded as finished although no training had been launched (a bug before 0.3.11); it runs again, and ${collect.key} was dropped`, "warning");
			repaired = true;
		}
		return repaired;
	}

	/**
	 * Versions before 0.3.14 counted "every account of the pool is at its limit" as failed attempts
	 * and, after maxStepRetries, handed the step to the user. Such a step runs again by itself (it
	 * waits again if the pool is still at its limit).
	 */
	#resumePoolWaits(): boolean {
		let resumed = false;
		for (const step of this.state!.steps) {
			if (step.kind === "agy" || step.status !== "waiting_user" || !/^failed \d+ times: /.test(step.userAction ?? "") || poolWaitSec(step.error ?? "") === undefined) continue;
			step.retries = 0;
			this.#requeue(step);
			this.store.journal("resume-pool-wait", { step: step.key });
			this.#log(`competition: ${step.key} was waiting for you only because its model's accounts were at their limit (before 0.3.14); it runs again`, "warning");
			resumed = true;
		}
		return resumed;
	}

	#onCheck(step: Step, outcome: CheckOutcome) {
		if (step.quotaRecovery) {
			// Defence in depth: even a legacy/in-flight external checker can only request
			// confirmation, never finish training or create downstream steps.
			this.#ensureQuotaRecovery(step);
			if (step.wait && Date.parse(step.wait.nextCheckAt) > this.#now().getTime()) return;
			this.#requeue(step);
			return;
		}
		const wait = step.wait!;
		wait.lastCheck = { at: this.#iso(), outcome: outcome.state, ...(outcome.detail ? { detail: outcome.detail } : {}) };
		// A training step sleeps for two different reasons: its launched job (a job check: kernel, SSH
		// marker, command; a launched training never has a time check, see validateResult), or to run
		// its agent again (retry backoff, busy agent: a time check). Only the first is a training that
		// ends; the second must run the trainer again, never count as "training finished".
		const external = step.kind === "train" && wait.check.kind !== "time";
		if (outcome.state === "complete" || (outcome.state === "failed" && external)) {
			if (external) {
				// Final report: always posted (also with /run report-every off).
				this.#report(() => reportFormat.progress(step, this.state!.competition.name, outcome, this.#now().getTime()), { kind: "final", step: step.key, round: step.round, status: outcome.state });
				this.#done(step);
				this.#add("collect", step.round, { ...this.#carry(step), trainKey: step.key, trainingFailed: outcome.state === "failed" });
				this.#log(`competition: training ${outcome.state === "failed" ? "FAILED" : "finished"} (${step.key}); collecting the results`, outcome.state === "failed" ? "warning" : "info");
			} else {
				if (step.kind === "report" && outcome.state === "complete" && outcome.data?.lb !== undefined) step.input = { ...step.input, lb: outcome.data.lb };
				this.#requeue(step);
			}
			return;
		}
		if (outcome.state === "failed") {
			// A score check reporting a failed submission: let the agent report it.
			step.input = { ...step.input, checkFailed: outcome.detail ?? true };
			this.#requeue(step);
			return;
		}
		if (outcome.state === "unknown") {
			wait.checkErrors = (wait.checkErrors ?? 0) + 1;
			if (wait.checkErrors > this.config.maxCheckErrors) {
				const job = step.kind === "train" || step.kind === "submit" || step.kind === "report";
				// Only for a check made with the kaggle CLI: its login is missing, or is another account's.
				const kaggle = wait.check.kind === "kaggle-kernel" || wait.check.kind === "kaggle-submission";
				const kaggleLogin = kaggle && /authenticat|kaggle auth login|\b40[13]\b|unauthorized|permission .{0,40}denied|forbidden/i.test(outcome.detail);
				const hint = kaggleLogin
					? ` The kaggle CLI has no login in Pi's environment that can see this job (a project may keep its keys in .env for its own scripts). Name the key it was launched with: /run recheck ${step.key} '${JSON.stringify({ ...wait.check, token: "<NAME of the variable holding that key>" })}'; or use the project's own status command: /run recheck ${step.key} '{"kind":"command","command":"<prints running|complete|failed>"}'; or log the CLI in (kaggle.json or KAGGLE_API_TOKEN).`
					: "";
				const parked = { ...wait };
				this.#waitUser(
					step,
					job
						? `could not check "${wait.reason}" ${wait.checkErrors} times (${outcome.detail}).${hint} Once the check works: /run recheck ${step.key} (keeps waiting, nothing is rerun). Only when the job has really finished: /run done ${step.key}`
						: `could not check "${wait.reason}" ${wait.checkErrors} times (${outcome.detail}). Check it yourself, then /run done ${step.key} (or /run retry ${step.key})`,
				);
				step.parkedWait = parked;
				return;
			}
		} else wait.checkErrors = 0;
		if (wait.deadline && this.#now().getTime() > Date.parse(wait.deadline)) {
			const parked = { ...wait };
			this.#waitUser(step, `still not finished at its deadline (${wait.deadline}): ${wait.reason}. Check it; to keep waiting: /run recheck ${step.key}; when it has finished: /run done ${step.key}; to start it again: /run retry ${step.key}`);
			step.parkedWait = parked;
			return;
		}
		// After an inconclusive check, look again soon instead of after the whole interval.
		// (2, 4, 8 … minutes, never longer than the normal interval), so a short outage costs little and a long one is not hammered.
		const soon = UNKNOWN_RECHECK_SEC * 2 ** Math.max(0, (wait.checkErrors ?? 1) - 1);
		wait.nextCheckAt = this.#iso(Math.min(wait.checkEverySec, outcome.state === "unknown" ? soon : wait.checkEverySec) * 1000);
		const seen = outcome.state === "unknown" ? `could not check (${outcome.detail.slice(0, 100)})` : `still running${outcome.detail ? ` (${outcome.detail.replace(/\s+/g, " ").slice(0, 100)})` : ""}`;
		this.#log(`competition: ⏳ ${step.key} (${step.agent}): ${wait.reason} — ${seen} at ${clock(this.#now().getTime())}; next check ${clock(wait.nextCheckAt)}`);
		if (external) this.#progressReport(step, outcome);
	}

	/** A periodic training report, as often as /run report-every allows. */
	#progressReport(step: Step, outcome: CheckOutcome) {
		const wait = step.wait!;
		const every = this.config.reportEverySec;
		if (every === "off") return;
		const now = this.#now().getTime();
		// A little slack: checks every 10m with reports every 30m must not drift to every 40m.
		if (every !== undefined && wait.lastReportAt && now - Date.parse(wait.lastReportAt) < every * 1000 - 5000) return;
		wait.lastReportAt = this.#iso();
		this.#report(() => reportFormat.progress(step, this.state!.competition.name, outcome, now), { kind: "progress", step: step.key, round: step.round, status: outcome.state, nextCheckAt: wait.nextCheckAt });
	}

	/** /run report-every <duration|off|default>: how often training progress is reported. */
	setReportEvery(arg: string): string {
		if (this.#disposed) throw new Error("this workflow instance was closed; open Pi again");
		const value = setReportEvery(this.store.path("workflow.json"), arg);
		this.store.journal("report-every", { reportEverySec: value });
		return `training progress reports: ${reportEveryText(value ?? undefined)}; start and final reports are always posted`;
	}

	/** Earliest time a sleeping step or the discussion schedule needs attention. */
	nextWakeAt(): number | undefined {
		const s = this.state;
		if (!s || s.status !== "active") return undefined;
		const times = s.steps.filter((x) => x.status === "sleeping" && x.wait).map((x) => Date.parse(x.wait!.nextCheckAt));
		if (s.discussionsNextAt && !s.steps.some((x) => x.kind === "discussions" && OPEN.has(x.status))) times.push(Date.parse(s.discussionsNextAt));
		if (s.competition.deadline) times.push(Date.parse(s.competition.deadline) + 1000);
		return times.length > 0 ? Math.min(...times) : undefined;
	}

	// ---- user actions ----------------------------------------------------------------------------------

	/** Resolve mutations from authoritative state while idle. Never replace an in-flight tick's
	 * snapshot; stop/autoloop alone may update an active agent's shared state (without reloading).
	 * Continuation is forbidden while either legacy process guard exists, even for non-AGY
	 * steps and stopped workflows. Check under ownership before changing state or evidence.
	 * Only stop and disabling autoloop opt out; neither can advance work.
	 */
	#prepareMutation(allowAgent = false, continuation = true): RunState | undefined {
		if (this.#disposed) throw new Error("this workflow instance was closed; open Pi again");
		if (this.#ticking) throw new Error("a workflow check is running; wait for it to finish before changing the workflow");
		if (this.#busy) {
			if (!allowAgent) throw new Error(`a step is running (${this.#busy.key}); wait for it to finish before changing the workflow`);
			this.store.assertOwned();
		} else {
			this.lock();
		}
		if (continuation) {
			const guarded = this.#legacyProcessGuard();
			if (guarded) throw new Error(guarded.action);
		}
		return this.#busy ? this.state : this.reload();
	}

	/** The user finished what a waiting step asked for (Colab run, manual cleanup, manual check). */
	userDone(key: string): string {
		const s = this.#prepareMutation();
		const step = this.step(key);
		if (!s || !step) throw new Error(`no step ${key} (/run status lists them)`);
		if (step.kind === "agy") throw new Error("AGY was removed; use /run resume for safe migration after verifying any process guards, not /run done");
		if (step.status !== "waiting_user" && step.status !== "sleeping") throw new Error(`${key} is ${step.status}, not waiting for you`);
		this.#ensureQuotaRecovery(step);
		if (step.quotaRecovery) {
			step.retries = 0;
			this.#requeue(step); // user acknowledgement cannot confirm a quota-interrupted job
		} else if (step.kind === "train") {
			this.#done(step);
			this.#add("collect", step.round, { ...this.#carry(step), trainKey: step.key, trainingFailed: false, userRan: true });
		} else if (step.kind === "cleanup") {
			this.#done(step);
			this.#proceed(step, step.input);
		} else {
			step.retries = 0;
			delete step.error;
			this.#requeue(step);
		}
		this.store.save(s, "user-done", { step: key });
		return `${key}: continuing`;
	}

	/**
	 * Watch a waiting job again (/run recheck): the step goes back to sleeping on its checker, with
	 * the error count reset and the next check now. `check` replaces the checker (e.g. a command that
	 * uses the project's own Kaggle token). Neither the agent nor the job runs again.
	 */
	recheck(key: string, check?: CheckSpec): string {
		const s = this.#prepareMutation();
		const step = this.step(key);
		if (!s || !step) throw new Error(`no step ${key} (/run status lists them)`);
		if (step.kind === "agy") throw new Error("AGY was removed; use /run resume for safe migration, not a job check");
		if (step.quotaRecovery || POOL_EXHAUSTED.test(step.error ?? "") || /^every account of pool /.test(step.wait?.reason ?? "")) {
			throw new Error(`${key} requires agent confirmation after quota interruption; use /run retry, not a job check`);
		}
		// The wait it had: still sleeping, or parked when it was handed to the user. Older runs did not
		// keep it: the check is then in the step's result (training) or the submit step's result (score).
		const was = step.wait ?? step.parkedWait;
		const submitted = step.kind === "report" && typeof step.input.submitKey === "string" ? this.step(step.input.submitKey)?.result : undefined;
		const previous = was?.check ?? ((step.result?.check ?? submitted?.check) as CheckSpec | undefined);
		const next = check ?? previous;
		if (step.status !== "waiting_user" && step.status !== "sleeping") throw new Error(`${key} is ${step.status}; only a waiting step can be checked again`);
		if (!next || next.kind === "time" || next.kind === "agent") {
			throw new Error(`${key} has no job check to run again; give one: /run recheck ${key} '{"kind":"command","command":"…"}'`);
		}
		const fromResult = (name: string) => step.result?.[name] ?? submitted?.[name];
		const everySec = was?.checkEverySec ?? (typeof fromResult("checkEverySec") === "number" ? (fromResult("checkEverySec") as number) : step.kind === "report" ? REPORT_CHECK_SEC : this.config.defaultCheckEverySec);
		// A deadline that has passed is not applied again: the user chose to keep waiting.
		const limit = was?.deadline ?? (typeof step.result?.deadline === "string" ? step.result.deadline : undefined);
		const deadline = limit && Date.parse(limit) > this.#now().getTime() ? limit : undefined;
		const reason = was?.reason ?? (step.kind === "train" ? `training on ${String(step.result?.location ?? "remote")}` : step.kind === "report" ? "waiting for the score" : `waiting for ${step.key}`);
		if (check && step.result) step.result = { ...step.result, check };
		delete step.userAction;
		delete step.parkedWait;
		this.#sleep(step, reason, next, everySec, this.#iso(), deadline);
		this.store.save(s, "recheck", { step: key, check: next });
		return `${key}: watching again${check ? ` with ${JSON.stringify(check)}` : ""}; first check now`;
	}

	/**
	 * Explicitly abandon a blocked submission without starting the submitter or touching the platform.
	 * This is a user decision, never an inference from an agent's handoff. Only a waiting submit step
	 * with a passing review may be skipped; a second invocation cannot advance the round again.
	 */
	skipSubmission(key: string, reason: string): string {
		if (this.#disposed) throw new Error("this workflow instance was closed; open Pi again");
		if (this.#busy) throw new Error(`a step is running (${this.#busy.key}); wait for it to finish before skipping`);
		const why = reason.trim();
		if (!why) throw new Error(`give a reason: /run skip ${key} <reason>`);
		if (why.length > 1000) throw new Error("skip reason must be at most 1000 characters");
		if (!this.state) throw new Error(`no step ${key} (/run status lists them)`);
		// Another Pi window may have finished the submission since this engine loaded state. Lock
		// first, then read the latest state and revalidate; never overwrite its completed result.
		const s = this.#prepareMutation();
		if (!s) throw new Error(`no step ${key} (/run status lists them)`);
		const step = this.step(key);
		if (!step) throw new Error(`no step ${key} (/run status lists them)`);
		if (s.status !== "active") throw new Error(`workflow is ${s.status}; /run resume first`);
		if (step.kind !== "submit" || step.status !== "waiting_user") throw new Error(`${key} is ${step.kind} (${step.status}); only a waiting submission can be skipped`);
		if (step.quotaRecovery || POOL_EXHAUSTED.test(step.error ?? "")) throw new Error(`${key} requires agent confirmation after quota interruption before it can advance`);
		const review = typeof step.input.reviewKey === "string" ? this.step(step.input.reviewKey) : undefined;
		if (!review || review.kind !== "review" || review.status !== "done" || review.round !== step.round || review.result?.verdict !== "pass") {
			throw new Error(`${key} has no passing review; refusing to skip a submission with an invalid review`);
		}
		// An earlier failed attempt may have left an agent-written result. It must never be recovered
		// after a crash as an actual submission, nor mistaken for this explicit user decision.
		this.store.staleResult(step);
		const previous = step.result;
		const result: Record<string, unknown> = {
			status: "skipped", summary: `Skipped by the user: ${why}`, reason: why, source: "user",
			...(Array.isArray(previous?.protected) ? { protected: previous.protected } : {}),
		};
		step.retries = 0;
		delete step.error;
		this.#complete(step, result);
		this.store.save(s, "user-skip-submission", { step: key, reason: why, review: review.key });
		return `${key}: skipped by your decision (no upload); ${s.status === "active" ? `round ${s.round} ready` : `workflow ${s.status}`}`;
	}

	/** Run a step's agent again (its earlier result is set aside). */
	retry(key: string): string {
		const s = this.#prepareMutation();
		const step = this.step(key);
		if (!s || !step) throw new Error(`no step ${key} (/run status lists them)`);
		if (step.kind === "agy") throw new Error("AGY was removed; use /run resume for safe migration after verifying any process guards, never replay the review");
		if (step.status === "done") throw new Error(`${key} is done; later steps already used its result`);
		this.#ensureQuotaRecovery(step);
		step.retries = 0;
		delete step.error;
		delete step.agentBusy; // an explicit retry starts the agent afresh
		this.#requeue(step);
		this.store.save(s, "retry", { step: key });
		return `${key}: will run again`;
	}

	setAutoloop(on: boolean) {
		const s = this.#prepareMutation(true, on);
		if (!s) throw new Error("no workflow in this repository: /run start <competition url>");
		s.autoloop = on;
		if (on && s.status === "stopped") this.#reactivate();
		this.store.save(s, on ? "autoloop-on" : "autoloop-off");
	}

	/**
	 * Before /step: a workflow the user stopped becomes active again (autoloop stays as it is), so
	 * one step can run. Returns why nothing can run when the workflow is finished.
	 */
	prepareStep(): string | undefined {
		const s = this.#prepareMutation();
		if (!s) return "no workflow in this repository: /run start <competition url>";
		if (s.status === "done") return `the workflow is finished (${s.stopReason ?? "done"}); start a new one with /run start`;
		if (s.status === "stopped") {
			this.#reactivate();
			this.store.save(s, "step-reactivate");
		}
		return undefined;
	}

	/** A stopped workflow continues: active again, with a fresh no-improvement budget and a plan if nothing is open. */
	#reactivate() {
		const s = this.state!;
		s.status = "active";
		delete s.stopReason;
		s.noImprovement = 0;
		s.researchedInStreak = false;
		if (!s.steps.some((x) => OPEN.has(x.status))) this.#add("plan", Math.max(s.round, 1), {});
	}

	stop(reason = "stopped by the user") {
		const s = this.#prepareMutation(true, false);
		if (!s) return;
		this.#stop(reason);
		this.store.save(s, "stop");
	}

	// ---- status -------------------------------------------------------------------------------------------

	status(): string {
		const s = this.state;
		if (!s) return "No competition workflow in this repository. Start one: /run start <competition url> [--name <name>] [--fresh]";
		const c = s.competition;
		const t = (iso?: string) => (iso ? iso.slice(0, 16).replace("T", " ") : "?");
		const lines = [
			`Competition: ${c.name}${c.url ? ` (${c.url})` : ""} · ${c.platform}${c.codeCompetition ? " · code competition" : ""}${c.metricName ? ` · ${c.metricName} (${c.metricDirection})` : ""}${c.deadline ? ` · deadline ${t(c.deadline)}` : ""}`,
			`Workflow: ${s.status}${s.stopReason ? ` (${s.stopReason})` : ""} · autoloop ${s.autoloop ? "on" : "off"} · round ${s.round}${s.best ? ` · best LB ${s.best.lb} (round ${s.best.round})` : ""}${s.noImprovement ? ` · ${s.noImprovement} round(s) without improvement` : ""}`,
		];
		const busy = this.#busy;
		if (busy) lines.push(`Running now: ${busy.key} (${busy.agent})`);
		const by = (st: Step["status"]) => s.steps.filter((x) => x.status === st);
		for (const x of by("waiting_user")) lines.push(`⏸ ${x.key} (${x.agent}) needs you: ${x.userAction}`);
		for (const x of by("sleeping")) lines.push(`⏳ ${x.key} (${x.agent}): ${x.wait?.reason} · next check ${t(x.wait?.nextCheckAt)}${x.wait?.lastCheck ? ` · last: ${x.wait.lastCheck.outcome}${x.wait.lastCheck.detail ? ` (${x.wait.lastCheck.detail.slice(0, 80)})` : ""}` : ""}`);
		for (const x of by("pending")) lines.push(`▶ ${x.key} (${x.agent}) ready${x.error ? ` · last problem: ${x.error}` : ""}`);
		for (const x of s.steps.filter((y) => y.status === "running" && y !== busy)) lines.push(`↻ ${x.key} (${x.agent}) was interrupted; runs again on /step or /run resume`);
		lines.push(`Training reports in the chat: ${reportEveryText(this.config.reportEverySec)} (/run report-every <duration|off|default>)`);
		if (s.discussionsNextAt) lines.push(`Next discussion check: ${t(s.discussionsNextAt)}${this.pendingRequests().length ? ` · ${this.pendingRequests().length} request(s) waiting` : ""}`);
		const uncleaned = s.steps.filter((x) => (x.kind === "cleanup" || x.kind === "collect") && x.status === "waiting_user");
		if (uncleaned.length) lines.push(`Not cleaned up yet: ${uncleaned.map((x) => x.key).join(", ")}`);
		if (s.protected.length) lines.push(`Protected (never deleted): ${s.protected.join(", ")}`);
		const done = s.steps.filter((x) => x.status === "done").slice(-8);
		if (done.length) lines.push("Recent:", ...done.map((x) => `  ✓ ${x.key} (${x.agent})${typeof x.result?.summary === "string" ? `: ${x.result.summary.slice(0, 100)}` : ""}`));
		return lines.join("\n");
	}
}
