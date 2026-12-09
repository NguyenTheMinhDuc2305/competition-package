/**
 * The durable competition workflow. Each step is run by one agent (through an injected runner, in
 * Pi: custom-pi-subagent-package's subagents:run channel), which writes a JSON result; the engine
 * records the step as done only when that result is valid, then creates the next steps.
 *
 *   round 0   scout (or adopt-scout) → evaluation standard: validation (solver) → validation-review (reviewer)
 *             [adopting: → adopt-research → critic]
 *   round N   discussions (scout, once; not in the first round) → researcher ⇄ critic debate ending
 *             with proposalsPerRound runnable proposals → plan (orders them, assigns locations)
 *             → experiments e1..eK, strictly one after another:
 *                 solve → train ⏳ → collect → [cleanup] → review → submit → [report ⏳]
 *               a fixable problem → solve again (bounded); invalid / nothing to fix → the experiment
 *               is closed and the next one starts; busy GPUs → the training step waits; a submission
 *               stopped by the daily limit waits for the reset while the next experiment runs
 *             → round summary (best LB of the round counts for the no-improvement rules) → round N+1
 *
 * A score that is not there at once is looked for every scoreCheckMinutes (the submitter's code
 * check when it gave one: no model), for scoreCheckMaxHours at most. deadlineNoticeDays before the
 * final deadline the user is told once and decides (/run deadline continue | final | stop): until
 * then what is in progress finishes and no new experiment or round starts.
 *
 * There is no timed schedule: the scout reads the forum once per round, and requests it did not
 * handle wait for the next round. Steps created before this loop (rN.<kind>, no `exp`) finish their
 * round with the old one-experiment semantics; the next round uses the loop.
 *
 * Durable: state.json + journal.jsonl are written before and after every agent run; a step found
 * "running" after a crash is re-run, unless its valid result was already written (never autoaccepted
 * for train/submit or quota recovery: those require successful fresh agent confirmation). Waiting (training,
 * scores, quotas, retry backoff) is a "sleeping" step with a checker: plain commands, no model.
 * No Pi imports.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { type CheckOutcome, type CheckShell, type ExecRunner, parseCsv, runCheck } from "../engine/checkers.ts";
import { readJson, RunStore, WORKFLOW_VERSION, writeFileAtomic } from "../engine/store.ts";
import type { CheckSpec, Competition, DeadlineNotice, EvaluationState, ExperimentInfo, RoundInfo, RunState, Step, StepKind } from "../engine/types.ts";
import { loadConfig, reportEveryText, setReportEvery, type WorkflowConfig, writeDefaultConfig } from "./config.ts";
import { localTime, reportFormat, type ReportMeta, timeLeft } from "./reports.ts";
import { appendProgress, type ProgressEntry, readProgress, writeProgressDocs } from "./progress.ts";
import { experimentsOf, validateResult } from "./results.ts";
import { evaluationLine, experimentsLine, submissionKey, TERMINAL } from "./rounds.ts";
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
	 * Post a report to the main chat: training, submissions and scores, the deadline notice (in Pi:
	 * a custom message kept out of the model's context). Optional; a throwing callback never affects
	 * the workflow.
	 */
	report?: (text: string, meta: ReportMeta) => void;
}

export const AGENT_OF: Record<Exclude<StepKind, "agy">, string> = {
	scout: "scout",
	"adopt-scout": "scout",
	discussions: "scout",
	"adopt-research": "researcher",
	validation: "solver",
	"validation-review": "reviewer",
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
const UNKNOWN_RECHECK_SEC = 120;
/** Busy training resources (trainer status blocked): when to look again without a hint, and the bounds of a hint. */
const BLOCKED_DEFAULT_SEC = 30 * 60;
const BLOCKED_MIN_SEC = 60;
const BLOCKED_MAX_SEC = 6 * 3600;
/**
 * Timed re-runs without progress (see #rerunLater): an agent that answers "later" is run again, but
 * never sooner than a minimum wait, and not for ever. Whatever time the agent names (a reset time
 * in the past, a date without a time) cannot make its step spin.
 */
export const LIMIT_MIN_SEC = 30 * 60; // "daily submission limit reached": never look again sooner
const LIMIT_MAX_SEC = 48 * 3600;
/** The Nth "limit reached" in a row (or this long in total) asks the user instead of waiting again. */
export const LIMIT_MAX_COUNT = 3;
const LIMIT_MAX_TOTAL_MS = 48 * 3_600_000;
export const PLAN_WAIT_MIN_SEC = 15 * 60;
const PLAN_WAIT_MAX_SEC = 14 * 24 * 3600;
export const PLAN_WAIT_MAX_COUNT = 5;
const PLAN_WAIT_MAX_TOTAL_MS = 14 * 24 * 3_600_000;
const DAY_MS = 86_400_000;
/** The answers to the deadline notice (/run deadline <choice>). */
export const DEADLINE_CHOICES = ["continue", "final", "stop"] as const;
const DEADLINE_COMMANDS = "/run deadline continue | final | stop";
/** Finished discussion steps kept in state.json; older ones go to archive/discussions.jsonl. */
export const DISCUSSIONS_KEPT = 20;
/** Compact only when at least this many more have piled up (not on every tick). */
const DISCUSSIONS_SLACK = 5;

/** Experiment of the round loop a step belongs to; undefined for steps created before it. */
const expOf = (step: Step): number | undefined => (typeof step.input.exp === "number" ? step.input.exp : undefined);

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
			loop: 2,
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
		// Keys of archived (compacted) steps are never used again: continue after the highest one.
		const archived = this.state!.archivedKeys?.[base] ?? 0;
		let key = archived > 0 ? `${base}.${archived + 1}` : base;
		for (let n = Math.max(2, archived + 2); this.state!.steps.some((s) => s.key === key); n++) key = `${base}.${n}`;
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
		// A score check survives the agent run it wakes: if the submitter still answers "pending",
		// the step goes back to this check, not to a bare "ask the agent again".
		const was = step.wait ?? step.parkedWait;
		if (step.kind === "report" && was && was.check.kind !== "time") step.input = { ...step.input, scoreCheck: was.check, scoreCheckEverySec: was.checkEverySec };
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
		// In the order the steps were created: a submission that waited for the daily limit (or a
		// score to read) runs between the steps of the experiment that started after it.
		// While the workflow is ending (deadline), only downloads and cleanups still run.
		const allowed = (x: Step) => !s.draining || x.kind === "collect" || x.kind === "cleanup";
		return (
			s.steps.find((x) => x.status === "running" && allowed(x)) ?? // interrupted by a crash or close
			s.steps.find((x) => x.status === "pending" && allowed(x))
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
		if (!this.#disposed && this.state?.status === "active" && this.state.draining && this.#finishDrain()) this.store.save(this.state, "deadline");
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
			...(step.kind === "review" ? { progress: readProgress(this.store.path("progress.json")) } : {}),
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
		// A failure is not "resources busy" or "limit reached" any more. (The time a score has been
		// awaited goes on counting: a failed look does not give it another scoreCheckMaxHours.)
		if (step.rewait?.kind !== "score") delete step.rewait;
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
		delete step.rewait;
		delete step.wait;
		delete step.userAction;
		delete step.parkedWait;
	}

	#complete(step: Step, r: Record<string, unknown>) {
		const s = this.state!;
		step.result = r;
		const i = step.input;
		const cfg = this.config;
		const exp = expOf(step);
		// "Run me again later" counts only while it repeats: any other result starts afresh.
		const rewait = step.rewait;
		delete step.rewait;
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
				this.#deadlineNotice(); // the deadline is known now: it may already be close
				// Before any idea is judged: the shared evaluation standard (validation split + one scoring command).
				this.#add("validation", 0, { attempt: 1 });
				return;
			}
			case "validation": {
				this.#done(step);
				const attempt = Number(i.attempt ?? 1);
				if (r.status === "unavailable") {
					this.#setEvaluation({ mode: "unavailable", reason: r.reason as string, builtBy: step.key });
					this.#log(`competition: no shared evaluation standard (${r.reason as string}); reviews judge each experiment on its own validation. To try again later: /run validation rebuild`, "warning");
					this.#afterValidation(step.round);
				} else this.#add("validation-review", step.round, { validationKey: step.key, attempt }, attempt > 1 ? `validation-review.${attempt}` : "validation-review");
				return;
			}
			case "validation-review": {
				this.#done(step);
				const built = this.step(String(i.validationKey))?.result ?? {};
				const attempt = Number(i.attempt ?? 1);
				if (r.verdict === "pass") {
					const baseline = (built.baseline as { cv?: unknown } | undefined)?.cv;
					this.#setEvaluation({
						mode: "ready",
						scheme: built.scheme as string,
						command: built.command as string,
						metricsPath: built.metricsPath as string,
						...(typeof baseline === "number" ? { baselineCv: baseline } : {}),
						...(typeof built.commit === "string" ? { commit: built.commit } : {}),
						builtBy: String(i.validationKey),
						verifiedBy: step.key,
					});
					this.#log(`competition: the shared evaluation standard is ready and verified (${String(built.scheme)}); every experiment is scored with \`${String(built.command)}\``);
					this.#afterValidation(step.round);
					return;
				}
				const why = `${r.summary as string}${Array.isArray(r.issues) ? ` (${(r.issues as string[]).join("; ")})` : ""}`;
				if (attempt < 1 + cfg.maxFixAttempts) {
					this.#add("validation", step.round, { attempt: attempt + 1, fix: why }, `validation.${attempt + 1}`);
					return;
				}
				this.#setEvaluation({ mode: "unavailable", reason: `verification failed after ${attempt} attempt(s): ${why}`.slice(0, 600), builtBy: String(i.validationKey), verifiedBy: step.key });
				this.#log(`competition: the evaluation standard did not pass verification after ${attempt} attempt(s) (${why}); the workflow continues WITHOUT a shared validation. Fix it and run /run validation rebuild`, "warning");
				this.#afterValidation(step.round);
				return;
			}
			case "adopt-research":
				this.#done(step);
				this.#add("critic", 0, { ...i, turn: 1, debate: "", final: true, expectedProposalIds: r.proposals }, "critic.t1");
				return;
			case "research": {
				this.#done(step);
				if (i.closing === true) {
					this.#addPlan(step, { closedByResearcher: true, consensus: false, candidates: r.proposals });
					return;
				}
				const turn = Number(i.turn);
				this.#add("critic", step.round, { ...i, turn, final: turn >= this.#debateTurns(step), expectedProposalIds: r.proposals }, `critic.t${turn}`);
				return;
			}
			case "critic": {
				this.#done(step);
				const turn = Number(i.turn);
				if (i.final !== true && turn < this.#debateTurns(step)) {
					this.#add("research", step.round, { ...i, turn: turn + 1 }, `research.t${turn + 1}`);
					return;
				}
				// A debate of the round loop ends with its full set of runnable proposals: when the critic
				// did not approve every one, the researcher closes it (repairs or replaces), then the planner.
				const expected = Array.isArray(i.expectedProposalIds) ? (i.expectedProposalIds as unknown[]).map(String) : [];
				const approved = new Set(
					(Array.isArray(r.verdicts) ? (r.verdicts as { proposal?: unknown; verdict?: unknown }[]) : [])
						.filter((v) => v.verdict === "accepted" || v.verdict === "revised")
						.map((v) => String(v.proposal)),
				);
				if (typeof i.proposalsPerRound === "number" && expected.some((id) => !approved.has(id))) {
					const { expectedProposalIds: _ids, final: _final, ...debate } = i;
					this.#add("research", step.round, { ...debate, closing: true }, "research.final");
					return;
				}
				this.#addPlan(step, { candidates: expected.filter((id) => approved.has(id)) });
				return;
			}
			case "plan": {
				this.#done(step);
				const action = r.action as string;
				if (action === "run") this.#startExperiments(step, r);
				else if (action === "research") {
					const debates = s.steps.filter((x) => x.round === step.round && x.kind === "research" && x.input.turn === 1).length;
					if (debates >= 3) this.#stop(`the planner asked for research ${debates} times in round ${step.round} without running anything`);
					else this.#startDebate(step.round, false);
				} else if (action === "wait") {
					const next = this.#add("plan", step.round, { ...i });
					this.#rerunLater(next, {
						kind: "plan-wait",
						carry: rewait,
						reason: `planner waits: ${r.reason as string}`,
						wantAt: Date.parse(r.until as string),
						minSec: PLAN_WAIT_MIN_SEC,
						maxSec: PLAN_WAIT_MAX_SEC,
						maxCount: PLAN_WAIT_MAX_COUNT,
						maxTotalMs: PLAN_WAIT_MAX_TOTAL_MS,
						ask: (waited, count) => `the planner has asked to wait ${count} times in a row (${waited}) without running anything: ${String(r.reason).replace(/\s+/g, " ").slice(0, 300)}. When something can run: /run retry ${next.key}`,
					});
				} else this.#stop(`the planner stopped: ${r.reason as string}`);
				return;
			}
			case "solve": {
				this.#done(step);
				const e = exp !== undefined ? this.#experiment(step) : undefined;
				if (e && r.needsTraining === false) {
					// CPU-only work the solver already ran: no trainer, no download; the reviewer is next.
					if (typeof r.cv === "number") e.cv = r.cv;
					this.#next("review", step, { ...this.#carry(step), solveKey: step.key, commit: r.commit, noTraining: true, cv: r.cv, cvUnavailableReason: r.cvUnavailableReason, localPath: r.localPath });
					return;
				}
				this.#next("train", step, { ...this.#carry(step), solveKey: step.key, commit: r.commit });
				return;
			}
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
				if (status === "blocked") {
					this.#resourcesBusy(step, r, rewait);
					return;
				}
				this.#done(step);
				this.#next("collect", step, { ...this.#carry(step), trainKey: step.key, trainingFailed: status === "failed" });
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
						this.#waitUser(step, `collection not verified (${r.summary as string}); ${cleaned ? "the agent reports remote resources already cleaned up; do not relaunch training or assume they can be downloaded again" : "do not clean up remote resources until the download is verified"}. Verify the existing outputs in .pi/competition/runs/r${step.round}/${exp !== undefined ? `e${exp}/` : ""}, or recover missing files, then /run done ${step.key}. This reruns collection only: report status ok when outputs are verified, even if training failed`);
						return;
					}
				}
				this.#done(step);
				this.#recordUsage(step, r);
				if (exp !== undefined && typeof r.cv === "number") this.#experiment(step).cv = r.cv;
				const cleanup = r.cleanup as { done: boolean; remaining: string[] };
				const next = i.trainingFailed ? "fix" : "review";
				const carry = { ...this.#carry(step), collectKey: step.key, cv: r.cv, cvUnavailableReason: r.cvUnavailableReason, next, reason: i.trainingFailed ? `training failed: ${r.summary as string}` : undefined };
				if (!cleanup.done) this.#next("cleanup", step, { ...carry, remaining: cleanup.remaining });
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
			case "review": {
				this.#done(step);
				const issues = Array.isArray(r.issues) && r.issues.length > 0 ? ` (${(r.issues as string[]).join("; ")})` : "";
				const e = exp !== undefined ? this.#experiment(step) : undefined;
				if (e && typeof r.cv === "number") e.cv = r.cv;
				if (r.verdict === "pass") {
					// Valid: submitted, even when its CV is weak. The reviewer's doubt travels as a note.
					const note = typeof r.recommendation === "string" ? `recommendation ${r.recommendation}; CV reliability ${String(r.cvReliability)}${typeof r.cvDelta === "number" ? `; CV change vs best ${r.cvDelta}` : ""}: ${String(r.summary).replace(/\s+/g, " ").slice(0, 300)}` : undefined;
					if (e && note) e.note = note;
					this.#next("submit", step, {
						...this.#carry(step),
						reviewKey: step.key,
						key: submissionKey(s.competition, step.round, exp, i.attempt),
						cv: typeof r.cv === "number" ? r.cv : i.cv,
						...(note ? { reviewNote: note } : {}),
					});
					return;
				}
				if (r.verdict === "invalid") {
					this.#closeExperiment(step, `invalid, closed without a submission: ${r.summary as string}${issues}`);
					return;
				}
				if (r.verdict === "fail" && r.fixable === false) {
					// Nothing to fix (an honest negative result): no pointless solve → train → review cycles.
					const why = `nothing to fix: ${r.summary as string}${issues}`;
					if (e) this.#closeExperiment(step, why);
					else this.#finishRound(step, undefined, `round ${step.round} closed, ${why}`);
					return;
				}
				this.#fixOrClose(step, `review ${r.verdict === "fix" ? "asked for a fix" : "failed"}: ${r.summary as string}${issues}`);
				return;
			}
			case "submit": {
				for (const p of (r.protected as string[] | undefined) ?? []) if (!s.protected.includes(p)) s.protected.push(p);
				const status = r.status as string;
				if (status === "needs_user") {
					this.#waitUser(step, `submission access blocked: ${r.message as string} — then /run done ${step.key}; the submitter will check submission history and continue`);
					return;
				}
				if (exp !== undefined && status === "limit_reached") {
					// The same step waits for the reset (same key) while the round goes on with the next experiment.
					this.#experiment(step).status = "deferred";
					const sleeping = this.#limitReached(step, r, rewait);
					if (sleeping) this.#log(`competition: ${step.key}: daily submission limit reached; it is submitted after ${clock(step.wait!.nextCheckAt)} (same key), the round continues meanwhile`);
					this.#advanceRound(step.round);
					this.#deferredReport(step, r, sleeping);
					return;
				}
				this.#done(step);
				const score = { lb: r.lb as number, rank: r.rank as number | undefined, top1: r.top1 as number | undefined, cv: i.cv as number | undefined };
				const before = s.best ? { ...s.best } : undefined;
				if (status === "submitted") {
					const report = this.#next("report", step, { ...this.#carry(step), submitKey: step.key, key: i.key, cv: i.cv });
					this.#watchScore(report, r.check as CheckSpec | undefined);
					if (exp !== undefined) {
						// Waiting for a score needs no agent and no GPU: the next experiment starts meanwhile.
						this.#experiment(step).status = "scoring";
						this.#advanceRound(step.round);
					}
					this.#submittedReport(step, report, r);
				} else if (exp !== undefined) {
					if (status === "scored") {
						this.#experimentScored(step, score);
						this.#scoreReport(step, score, before);
					} else this.#endExperiment(step, "skipped", typeof r.reason === "string" ? `submission skipped: ${r.reason}` : `the submitter skipped the submission: ${r.summary as string}`);
				} else if (status === "scored") {
					this.#finishRound(step, score);
					this.#scoreReport(step, score, before);
				} else if (status === "limit_reached") {
					const again = this.#add("submit", step.round, { ...i });
					this.#deferredReport(again, r, this.#limitReached(again, r, rewait));
				} else this.#finishRound(step, undefined, "the submitter skipped the submission");
				return;
			}
			case "report": {
				if (r.status === "pending") {
					this.#scorePending(step, r, rewait);
					return;
				}
				this.#done(step);
				const score = { lb: r.lb as number, rank: r.rank as number | undefined, top1: r.top1 as number | undefined, cv: (r.cv as number | undefined) ?? (i.cv as number | undefined) };
				const before = s.best ? { ...s.best } : undefined;
				if (exp !== undefined) {
					if (r.status === "scored") this.#experimentScored(step, score);
					else this.#endExperiment(step, "closed", `the submission failed: ${r.summary as string}`);
				} else if (r.status === "scored") this.#finishRound(step, score);
				else this.#finishRound(step, undefined, `the submission failed: ${r.summary as string}`);
				if (r.status === "scored") this.#scoreReport(step, score, before);
				else this.#report(() => reportFormat.scoreFailed(step, s.competition.name, { summary: String(r.summary), next: this.#whatNext(step.round) }), { kind: "score", step: step.key, round: step.round, status: "failed" });
				return;
			}
			case "discussions": {
				this.#done(step);
				if (typeof r.deadline === "string" && r.deadline !== s.competition.deadline) {
					this.#log(`competition: ${step.key}: the scout reports a changed final deadline: ${s.competition.deadline ?? "unknown"} → ${r.deadline}`, "warning");
					this.store.journal("deadline-changed", { step: step.key, from: s.competition.deadline, to: r.deadline });
					s.competition.deadline = r.deadline;
					this.#deadlineNotice();
				}
				for (const id of (r.handledRequests as string[] | undefined) ?? []) this.#archiveRequest(id);
				if (r.important === true) this.#log(`competition: the scout flagged IMPORTANT discussion news (${step.key}); the researcher and the planner read it this round`, "warning");
				const left = this.pendingRequests().length;
				if (left > 0) this.#log(`competition: ${left} request(s) to the scout were not handled; they wait for the next round's discussions check (no extra check is run for them)`);
				// Only the check that opens a round continues it. (Steps of the old timed schedule never do.)
				if (i.roundStart === true) this.#afterDiscussions(step.round);
				return;
			}
		}
	}

	// ---- the round loop ----------------------------------------------------------------------------------
	//
	//   round N   discussions (once) → [evaluation standard, when not built yet] → debate → plan
	//             → experiments e1..eK, one after another: solve → train → collect → [cleanup] → review
	//               → submit → score → summary → round N+1
	//
	// Experiment steps carry `exp` (and the round's evaluation mode) in their input and are named
	// rN.eK.<kind>[.attempt]. Steps without `exp` were created before this loop (rN.<kind>): they keep
	// the old one-experiment-per-round semantics to the end of their round (see #finishRound).

	#roundInfo(round: number): RoundInfo {
		const s = this.state!;
		s.rounds ??= [];
		let info = s.rounds.find((x) => x.round === round);
		if (!info) {
			info = { round, startedAt: this.#iso(), evalMode: "unknown", experiments: [] };
			s.rounds.push(info);
		}
		return info;
	}

	/** The record of the experiment a step belongs to. */
	#experiment(step: Step): ExperimentInfo {
		const info = this.#roundInfo(step.round);
		const exp = expOf(step)!;
		let e = info.experiments.find((x) => x.exp === exp);
		if (!e) {
			// Never expected; keeps a hand-edited state usable instead of crashing the workflow.
			e = { exp, proposal: String(step.input.proposal ?? "?"), location: String(step.input.location ?? "?"), status: "running" };
			info.experiments.push(e);
		}
		return e;
	}

	/** Start round `round`: the scout reads the discussions once, then the debate. */
	#startRound(round: number, options: { forced?: boolean; skipDiscussions?: boolean } = {}) {
		const s = this.state!;
		s.round = round;
		const info = this.#roundInfo(round);
		if (options.forced) info.forced = true;
		const skipDiscussions = options.skipDiscussions === true || info.skipDiscussions === true;
		if (this.deadlineHold()) {
			// The deadline is close and the user has not said how to go on: no new round. It starts
			// (with these options) when the user answers: see #releaseHold.
			info.held = true;
			if (skipDiscussions) info.skipDiscussions = true;
			this.#deadlineNotice();
			this.#log(`competition: round ${round} is NOT started: ${this.holdText()}`, "warning");
			return;
		}
		delete info.held;
		delete info.skipDiscussions;
		if (skipDiscussions) {
			this.#afterDiscussions(round);
			return;
		}
		this.#add("discussions", round, { roundStart: true }, "discussions");
	}

	/** After the round's discussions check: build the evaluation standard if there is none yet, then debate. */
	#afterDiscussions(round: number) {
		const e = this.state!.evaluation;
		if (!e || e.mode === "unknown" || e.rebuild === true) {
			this.#add("validation", round, { attempt: 1 });
			return;
		}
		this.#startDebate(round, this.#roundInfo(round).forced === true);
	}

	/** The evaluation standard is settled (ready or unavailable): go on with what waited for it. */
	#afterValidation(round: number) {
		const s = this.state!;
		if (round > 0) {
			this.#startDebate(round, this.#roundInfo(round).forced === true);
			return;
		}
		if (s.steps.some((x) => x.kind === "adopt-scout")) this.#add("adopt-research", 0, { ...this.#debateSettings(), turn: 1, debate: "" });
		else this.#startRound(1, { skipDiscussions: true }); // the scout has just read the forum
	}

	#setEvaluation(evaluation: EvaluationState) {
		const s = this.state!;
		s.evaluation = { ...evaluation, at: this.#iso() };
		writeFileAtomic(this.store.path("evaluation.json"), `${JSON.stringify(s.evaluation, null, 2)}\n`);
		this.store.journal("evaluation", { ...s.evaluation });
	}

	/** The debate is over: the planner orders the round's experiments. */
	#addPlan(from: Step, extra: Record<string, unknown>) {
		const s = this.state!;
		const round = Math.max(from.round, 1); // the first debate of an adopted or older run is in round 0
		if (s.round < round) s.round = round;
		this.#roundInfo(round);
		this.#add("plan", round, { forceResearchDone: from.input.forced === true, proposalsPerRound: this.config.proposalsPerRound, ...extra });
	}

	/** The planner chose to run: record the round's experiments and start the first. */
	#startExperiments(plan: Step, r: Record<string, unknown>) {
		const cfg = this.config;
		const info = this.#roundInfo(plan.round);
		let list = experimentsOf(r) ?? [];
		if (list.length > cfg.proposalsPerRound) {
			this.#log(`competition: ${plan.key}: the planner listed ${list.length} experiments; only the first ${cfg.proposalsPerRound} (proposalsPerRound) run this round`, "warning");
			list = list.slice(0, cfg.proposalsPerRound);
		} else if (list.length < cfg.proposalsPerRound) {
			this.#log(`competition: ${plan.key}: the planner ordered ${list.length} experiment(s) instead of ${cfg.proposalsPerRound} (proposalsPerRound): ${String(r.reason ?? "no reason given")}`, "warning");
		}
		info.planKey = plan.key;
		info.evalMode = this.state!.evaluation?.mode ?? "unknown";
		const base = info.experiments.length;
		list.forEach((x, n) => info.experiments.push({ exp: base + n + 1, proposal: x.proposal, location: x.location, status: "queued" }));
		this.#log(`competition: round ${plan.round}: ${list.length} experiment(s), one after another: ${list.map((x, n) => `e${base + n + 1} ${x.proposal} (${x.location})`).join(", ")}`);
		this.#advanceRound(plan.round);
	}

	/**
	 * Move the round on: nothing while an experiment is being worked on; else start the next queued
	 * one; else, when every experiment is terminal (scored, closed or skipped), close the round.
	 * Experiments whose submission waits for the daily limit, or whose score is awaited, keep the
	 * round open without holding the others back.
	 */
	#advanceRound(round: number) {
		if (this.state!.draining) return; // the workflow is ending: nothing new is started
		const info = this.#roundInfo(round);
		if (info.closedAt || info.experiments.length === 0) return;
		if (info.experiments.some((e) => e.status === "running")) return;
		const next = info.experiments.find((e) => e.status === "queued");
		if (next) {
			if (this.deadlineHold()) {
				// The deadline is close and the user has not said how to go on: the experiment stays
				// queued (see #releaseHold). What is in progress goes on.
				this.#deadlineNotice();
				this.#log(`competition: round ${round} e${next.exp} (${next.proposal}) is NOT started: ${this.holdText()}`, "warning");
				return;
			}
			next.status = "running";
			next.attempts = 1;
			this.#add("solve", round, { proposal: next.proposal, location: next.location, planKey: info.planKey, attempt: 1, exp: next.exp, evalMode: info.evalMode }, `e${next.exp}.solve`);
			return;
		}
		if (info.experiments.every((e) => TERMINAL.has(e.status))) this.#closeRound(info);
	}

	/** An experiment got its leaderboard score. */
	#experimentScored(step: Step, score: { lb: number; rank?: number; top1?: number; cv?: number }) {
		const info = this.#roundInfo(step.round);
		const e = this.#experiment(step);
		const better = this.#recordScore(step, score);
		if (better) info.improved = true;
		Object.assign(e, { status: "scored", lb: score.lb, ...(score.cv !== undefined ? { cv: score.cv } : {}), ...(score.rank !== undefined ? { rank: score.rank } : {}), ...(score.top1 !== undefined ? { top1: score.top1 } : {}) });
		this.#log(`competition: round ${step.round} e${e.exp} (${e.proposal}): LB ${score.lb}${score.rank !== undefined ? `, rank ${score.rank}` : ""}${score.top1 !== undefined ? `, rank-1 ${score.top1}` : ""}${better ? " (new best)" : ""}`);
		if (score.rank === 1 && this.config.stopAtRank1) {
			// Nothing new is started; an experiment already in progress still finishes (and cleans up).
			info.rank1 = true;
			for (const q of info.experiments) if (q.status === "queued") Object.assign(q, { status: "skipped", reason: "rank 1 reached" });
		}
		this.#advanceRound(step.round);
	}

	/** An experiment ends without a score: closed (no submission, or it failed) or skipped (upload declined). */
	#endExperiment(step: Step, status: "closed" | "skipped", reason: string) {
		const e = this.#experiment(step);
		e.status = status;
		e.reason = reason.replace(/\s+/g, " ").slice(0, 400);
		this.#log(`competition: round ${step.round} e${e.exp} (${e.proposal}) ${status}: ${e.reason}`, "warning");
		this.#advanceRound(step.round);
	}

	#closeExperiment(step: Step, reason: string) {
		if (expOf(step) !== undefined) this.#endExperiment(step, "closed", reason);
		else this.#finishRound(step, undefined, `round ${step.round} abandoned: ${reason}`);
	}

	/** Every experiment of the round is terminal: count the round, then start the next one. */
	#closeRound(info: RoundInfo) {
		const s = this.state!;
		const cfg = this.config;
		info.closedAt = this.#iso();
		const scored = info.experiments.filter((e) => e.status === "scored");
		const better = (a: number, b: number) => (s.competition.metricDirection === "min" ? a < b : a > b);
		const best = scored.reduce<ExperimentInfo | undefined>((acc, e) => (!acc || better(e.lb!, acc.lb!) ? e : acc), undefined);
		this.#log(
			`competition: round ${info.round} finished: ${scored.length} of ${info.experiments.length} experiment(s) scored${best ? `, best LB ${best.lb} (e${best.exp} ${best.proposal})` : ""}${info.improved ? " — new best" : " — no improvement"}`,
			info.improved ? "info" : "warning",
		);
		this.store.journal("round-closed", { round: info.round, improved: info.improved === true, experiments: info.experiments });
		if (info.rank1 && cfg.stopAtRank1) {
			this.#stop("rank 1 reached", "done");
			return;
		}
		// The round counts once: improved when any of its scores beat the best before it.
		if (info.improved) {
			s.noImprovement = 0;
			s.researchedInStreak = false;
		} else s.noImprovement++;
		this.#nextRound(info.round + 1);
	}

	/** N rounds without improvement → clearly new research is asked for; N more after it → stop and ask the user. */
	#nextRound(round: number) {
		const s = this.state!;
		const cfg = this.config;
		s.round = round;
		if (s.researchedInStreak && s.noImprovement >= 2 * cfg.noImprovementRounds) {
			this.#stop(`no improvement for ${s.noImprovement} rounds, even after new research`);
			return;
		}
		let forced = false;
		if (!s.researchedInStreak && s.noImprovement >= cfg.noImprovementRounds) {
			s.researchedInStreak = true;
			forced = true;
		}
		this.#startRound(round, { forced });
	}

	/** Record a leaderboard score (progress.json, docs/Progress.md, best so far). Returns whether it is a new best. */
	#recordScore(step: Step, score: { lb: number; rank?: number; top1?: number; cv?: number }): boolean {
		const s = this.state!;
		const exp = expOf(step);
		const entry: ProgressEntry = { at: this.#iso(), round: step.round, lb: score.lb, key: String(step.input.key ?? step.key) };
		if (exp !== undefined) entry.exp = exp;
		if (typeof step.input.proposal === "string") entry.proposal = step.input.proposal;
		if (score.cv !== undefined) entry.cv = score.cv;
		if (score.rank !== undefined) entry.rank = score.rank;
		if (score.top1 !== undefined) entry.top1 = score.top1;
		const all = appendProgress(this.store.path("progress.json"), entry);
		writeProgressDocs(this.store.projectDir, s.competition, all, this.#now());
		const better = !s.best || (s.competition.metricDirection === "min" ? score.lb < s.best.lb : score.lb > s.best.lb);
		if (better) s.best = { lb: score.lb, round: step.round };
		return better;
	}

	/**
	 * A step's agent answered "run me again later" without making progress (resources busy, the daily
	 * limit, a score not there yet, the planner waiting). Sleep, but never less than `minSec` whatever
	 * time the agent named (it may be in the past), and not for ever: at the `maxCount`-th such answer
	 * in a row, or `maxTotalMs` after the first, the user is asked instead. `carry` is the count so far
	 * (the step's own, or that of the step this one replaces). Returns false when the user was asked.
	 */
	#rerunLater(
		step: Step,
		o: {
			kind: NonNullable<Step["rewait"]>["kind"];
			carry: Step["rewait"];
			reason: string;
			/** When the agent asked to be run again (epoch ms; NaN or the past = as soon as allowed). */
			wantAt?: number;
			minSec: number;
			maxSec?: number;
			maxCount?: number;
			maxTotalMs?: number;
			/** Look one last time exactly when the total limit is reached (instead of sleeping past it). */
			lastLookAtLimit?: boolean;
			/** The check to sleep on (default: a plain timer) and its interval once the first wait is over. */
			check?: CheckSpec;
			everySec?: number;
			ask: (waited: string, count: number) => string;
		},
	): boolean {
		const now = this.#now().getTime();
		const before = o.carry?.kind === o.kind ? o.carry : undefined;
		const state = { kind: o.kind, since: before?.since ?? this.#iso(), count: (before?.count ?? 0) + 1 };
		step.rewait = state;
		const waited = now - Date.parse(state.since);
		if ((o.maxCount !== undefined && state.count >= o.maxCount) || (o.maxTotalMs !== undefined && waited >= o.maxTotalMs)) {
			this.#waitUser(step, o.ask(elapsed(waited), state.count));
			this.store.journal("rerun-limit", { step: step.key, kind: o.kind, count: state.count, since: state.since });
			return false;
		}
		const asked = o.wantAt !== undefined && Number.isFinite(o.wantAt) ? (o.wantAt - now) / 1000 : 0;
		let waitSec = Math.max(asked, o.minSec);
		if (o.maxSec !== undefined) waitSec = Math.min(waitSec, o.maxSec);
		if (o.lastLookAtLimit && o.maxTotalMs !== undefined) waitSec = Math.min(waitSec, Math.max((o.maxTotalMs - waited) / 1000, o.minSec));
		waitSec = Math.ceil(waitSec);
		this.#sleep(step, o.reason, o.check ?? { kind: "time" }, o.everySec ?? waitSec, this.#iso(waitSec * 1000));
		return true;
	}

	/**
	 * The trainer found the resources busy and launched nothing: wait on a plain timer and run it
	 * again. Not a failed attempt, no fix attempt, no quota gate (nothing happened). After
	 * maxResourceWaitHours in total the user is asked.
	 */
	#resourcesBusy(step: Step, r: Record<string, unknown>, rewait: Step["rewait"]) {
		const now = this.#now().getTime();
		const hours = this.config.maxResourceWaitHours;
		const message = String(r.message).replace(/\s+/g, " ").slice(0, 300);
		const sleeping = this.#rerunLater(step, {
			kind: "blocked",
			carry: rewait,
			reason: `resources busy: ${message}`,
			wantAt: typeof r.retryAt === "string" ? Date.parse(r.retryAt) : now + (typeof r.retryAfterSec === "number" ? r.retryAfterSec : BLOCKED_DEFAULT_SEC) * 1000,
			minSec: BLOCKED_MIN_SEC,
			maxSec: BLOCKED_MAX_SEC,
			maxTotalMs: hours * 3_600_000,
			lastLookAtLimit: true,
			ask: (waited) => `the training resources have been busy for ${waited} (maxResourceWaitHours ${hours}): ${message}. Nothing was launched. When they are free: /run retry ${step.key}`,
		});
		if (!sleeping) return;
		this.#log(`competition: ${step.key}: training resources are busy (${message}); nothing was launched, ${step.agent} looks again at ${clock(step.wait!.nextCheckAt)} (not counted as a failure)`, "warning");
		this.store.journal("resources-busy", { step: step.key, message, waitSec: Math.round((Date.parse(step.wait!.nextCheckAt) - now) / 1000), since: step.rewait!.since });
	}

	/**
	 * The submitter found the daily limit used up and uploaded nothing: `step` sleeps until the reset
	 * it named, at least LIMIT_MIN_SEC (a reset time in the past, or a bare date, must not make the
	 * submitter run in a loop and starve the next experiment). The LIMIT_MAX_COUNT-th such answer in a
	 * row asks the user. Returns false when the user was asked.
	 */
	#limitReached(step: Step, r: Record<string, unknown>, rewait: Step["rewait"]): boolean {
		return this.#rerunLater(step, {
			kind: "limit",
			carry: rewait,
			reason: "daily submission limit reached",
			wantAt: Date.parse(r.resetAt as string),
			minSec: LIMIT_MIN_SEC,
			maxSec: LIMIT_MAX_SEC,
			maxCount: LIMIT_MAX_COUNT,
			maxTotalMs: LIMIT_MAX_TOTAL_MS,
			ask: (waited, count) =>
				`the submitter reported "daily submission limit reached" ${count} times in a row (${waited}): ${String(r.summary).replace(/\s+/g, " ").slice(0, 200)}. Nothing was uploaded. Check the platform's limit and reset time; then /run retry ${step.key} (same idempotency key), or decline the upload with /run skip ${step.key} <reason>`,
		});
	}

	/** Seconds between two looks for a score (workflow.json: scoreCheckMinutes). */
	#scoreEverySec(): number {
		return Math.round(this.config.scoreCheckMinutes * 60);
	}

	/** How a report step looks for its score: the code check it has (or the submitter gave), else the submitter itself. */
	#scoreCheck(step: Step): CheckSpec {
		const submitted = typeof step.input.submitKey === "string" ? this.step(step.input.submitKey)?.result : undefined;
		const check = (step.input.scoreCheck ?? submitted?.check) as CheckSpec | undefined;
		return check && check.kind !== "time" ? check : { kind: "agent" };
	}

	/**
	 * A submission was made and its score is awaited: `report` sleeps and is looked at every
	 * scoreCheckMinutes, by the code check the submitter gave (no model) or, when there is none, by
	 * waking the submitter. After scoreCheckMaxHours without a score the user is asked.
	 */
	#watchScore(report: Step, given: CheckSpec | undefined) {
		report.rewait = { kind: "score", since: this.#iso(), count: 0 };
		this.#sleep(report, "waiting for the score", given && given.kind !== "time" ? given : { kind: "agent" }, this.#scoreEverySec());
	}

	/**
	 * The submitter says the score is not there yet. Back to the step's own score check (the one it
	 * was created with, or the one /run recheck gave it), which looks again after scoreCheckMinutes;
	 * scoreCheckMaxHours after the submission the user is asked.
	 */
	#scorePending(step: Step, r: Record<string, unknown>, rewait: Step["rewait"]) {
		const check = this.#scoreCheck(step);
		const code = check.kind !== "agent";
		const everySec = this.#scoreEverySec();
		const hours = this.config.scoreCheckMaxHours;
		const detail = String(r.summary).replace(/\s+/g, " ").slice(0, 200);
		const sleeping = this.#rerunLater(step, {
			kind: "score",
			carry: rewait,
			reason: "waiting for the score",
			minSec: everySec,
			maxSec: everySec,
			maxTotalMs: hours * 3_600_000,
			check,
			everySec,
			ask: (waited, n) =>
				`no score after ${waited} (scoreCheckMaxHours ${hours}; the submitter looked ${n} time(s)): ${detail}. Look at the submission on the platform.${code ? ` To keep watching it: /run recheck ${step.key}.` : ""} To ask the submitter again: /run retry ${step.key}`,
		});
		if (sleeping) return;
		// Handed to the user: /run recheck goes back to the same check.
		if (code) step.parkedWait = { reason: "waiting for the score", check, checkEverySec: everySec, nextCheckAt: this.#iso(), checkErrors: 0 };
		this.#noScoreReport(step, detail, code);
	}

	/**
	 * A code check looked and the score is still not there. Returns true when scoreCheckMaxHours
	 * are over and the step was handed to the user; else the check goes on at the configured interval.
	 */
	#scoreTimeUp(step: Step, outcome: CheckOutcome): boolean {
		const wait = step.wait!;
		const hours = this.config.scoreCheckMaxHours;
		// A step that slept before this version has no start time: its time counts from now.
		if (step.rewait?.kind !== "score") step.rewait = { kind: "score", since: this.#iso(), count: 0 };
		const waited = this.#now().getTime() - Date.parse(step.rewait.since);
		wait.checkEverySec = this.#scoreEverySec();
		if (waited < hours * 3_600_000) return false;
		const detail = `the check says "${outcome.state}"${outcome.detail ? ` (${outcome.detail.replace(/\s+/g, " ").slice(0, 150)})` : ""}`;
		const parked = { ...wait };
		this.#waitUser(step, `no score after ${elapsed(waited)} (scoreCheckMaxHours ${hours}): ${detail}. Look at the submission on the platform. To keep watching it: /run recheck ${step.key}. To ask the submitter: /run retry ${step.key}`);
		step.parkedWait = parked;
		this.store.journal("rerun-limit", { step: step.key, kind: "score", count: step.rewait.count, since: step.rewait.since });
		this.#noScoreReport(step, detail, true);
		return true;
	}

	// ---- reports about submissions and scores (main chat, no model) ------------------------------------

	/** What the workflow does next, for a report: one line starting with "next:". */
	#whatNext(round: number): string {
		const s = this.state!;
		if (s.status !== "active") return `next: the workflow ${s.status === "done" ? "is finished" : "has stopped"} (${s.stopReason ?? s.status})`;
		if (s.draining) return `next: nothing new is started (${s.draining.reason})`;
		const hold = this.deadlineHold() ? `the workflow waits for ${DEADLINE_COMMANDS}` : undefined;
		const info = s.rounds?.find((x) => x.round === round);
		if (info && !info.closedAt && info.experiments.length > 0) {
			const running = info.experiments.find((e) => e.status === "running");
			const queued = info.experiments.filter((e) => e.status === "queued");
			const open = info.experiments.filter((e) => e.status === "deferred" || e.status === "scoring");
			if (running) return `next: round ${round} goes on with e${running.exp} (${running.proposal}), in progress${queued.length > 0 ? `; ${queued.length} more queued${hold ? ` (not started: ${hold})` : ""}` : ""}`;
			if (queued.length > 0) return `next: e${queued[0]!.exp} (${queued[0]!.proposal}) is queued${hold ? ` but NOT started: ${hold}` : ""}`;
			if (open.length > 0) return `next: round ${round} closes when ${open.map((e) => `e${e.exp} (${e.status === "deferred" ? "submission deferred" : "score awaited"})`).join(", ")} ${open.length === 1 ? "is" : "are"} settled`;
		}
		if (s.rounds?.find((x) => x.round === s.round)?.held) return `next: round ${s.round} is NOT started: ${hold ?? "held"}`;
		if (s.round > round) return `next: round ${round} is finished; round ${s.round} starts with the discussions check`;
		return `next: round ${s.round} goes on`;
	}

	#submittedReport(submit: Step, report: Step, r: Record<string, unknown>) {
		const w = report.wait;
		if (!w) return;
		this.#report(
			() =>
				reportFormat.submitted(submit, this.state!.competition.name, {
					summary: typeof r.summary === "string" ? r.summary : undefined,
					file: typeof r.file === "string" ? r.file : undefined,
					check: w.check,
					everySec: w.checkEverySec,
					firstAt: w.nextCheckAt,
					maxHours: this.config.scoreCheckMaxHours,
					next: this.#whatNext(submit.round),
					now: this.#now().getTime(),
				}),
			{ kind: "submission", step: submit.key, round: submit.round, status: "submitted", nextCheckAt: w.nextCheckAt },
		);
	}

	#deferredReport(submit: Step, r: Record<string, unknown>, sleeping: boolean) {
		this.#report(
			() =>
				reportFormat.deferred(submit, this.state!.competition.name, {
					summary: typeof r.summary === "string" ? r.summary : undefined,
					count: submit.rewait?.count ?? 1,
					wakeAt: sleeping ? submit.wait?.nextCheckAt : undefined,
					asked: !sleeping,
					next: this.#whatNext(submit.round),
					now: this.#now().getTime(),
				}),
			{ kind: "submission", step: submit.key, round: submit.round, status: "deferred", ...(sleeping && submit.wait ? { nextCheckAt: submit.wait.nextCheckAt } : {}) },
		);
	}

	/** `before` is the best score before this one was recorded. */
	#scoreReport(step: Step, score: { lb: number; rank?: number; top1?: number; cv?: number }, before: RunState["best"]) {
		const s = this.state!;
		const better = !before || (s.competition.metricDirection === "min" ? score.lb < before.lb : score.lb > before.lb);
		// The reviewer's CV change against the best earlier CV, when it judged this experiment by its CV.
		const submit = step.kind === "submit" ? step : typeof step.input.submitKey === "string" ? this.step(step.input.submitKey) : undefined;
		const review = typeof submit?.input.reviewKey === "string" ? this.step(submit.input.reviewKey)?.result : undefined;
		this.#report(
			() =>
				reportFormat.score(step, s.competition.name, {
					...score,
					...(typeof review?.cvDelta === "number" ? { cvDelta: review.cvDelta } : {}),
					...(before ? { previousBest: before } : {}),
					better,
					next: this.#whatNext(step.round),
				}),
			{ kind: "score", step: step.key, round: step.round, status: "scored" },
		);
	}

	#noScoreReport(step: Step, detail: string, code: boolean) {
		const since = step.rewait?.kind === "score" ? Date.parse(step.rewait.since) : this.#now().getTime();
		this.#report(() => reportFormat.noScore(step, this.state!.competition.name, { waited: elapsed(this.#now().getTime() - since), maxHours: this.config.scoreCheckMaxHours, detail, code }), {
			kind: "score",
			step: step.key,
			round: step.round,
			status: "no-score",
		});
	}

	// ---- the deadline notice -----------------------------------------------------------------------------
	//
	// deadlineNoticeDays before the final deadline the user is told (one report in the chat) and
	// decides how the workflow goes on: /run deadline continue | final | stop. Until "continue" or
	// "final", what is in progress finishes (the experiment being worked on, launched trainings, score
	// checks, deferred submissions) and NO new experiment and NO new round starts. The hold is derived
	// from the clock and the recorded decision at the two places that start one (#startRound,
	// #advanceRound), so no command, timer or migration can get round it.

	/** When the notice is due (epoch ms); undefined when off or no deadline is known. */
	#noticeAt(): number | undefined {
		const d = this.state?.competition.deadline;
		const days = this.config.deadlineNoticeDays;
		const at = d ? Date.parse(d) : Number.NaN;
		return Number.isFinite(at) && days > 0 ? at - days * DAY_MS : undefined;
	}

	/** True while the deadline is close and the user has not answered "continue" or "final": nothing new starts. */
	deadlineHold(): boolean {
		const at = this.#noticeAt();
		if (at === undefined || this.#now().getTime() < at) return false;
		const d = this.state!.deadlineNotice?.decision;
		return d !== "continue" && d !== "final";
	}

	/** Why nothing new starts (for /run status, /step, the status line); undefined when not held. */
	holdText(): string | undefined {
		const s = this.state;
		if (!s || !this.deadlineHold()) return undefined;
		const left = Date.parse(s.competition.deadline!) - this.#now().getTime();
		if (left < 0) return "the final deadline has passed: nothing new starts";
		return s.deadlineNotice?.decision === "stop"
			? `the deadline is in ${timeLeft(left)} and you chose /run deadline stop: no new experiment and no new round starts. To go on: /run deadline continue | final`
			: `the deadline is in ${timeLeft(left)}: WAITING FOR YOUR DECISION — ${DEADLINE_COMMANDS} (what is in progress finishes; no new experiment and no new round starts until then)`;
	}

	/** The facts of the notice, from the state and progress.json. */
	#deadlineFacts() {
		const s = this.state!;
		const c = s.competition;
		const cfg = this.config;
		const now = this.#now().getTime();
		let best: string | undefined;
		if (s.best) {
			const progress = readProgress(this.store.path("progress.json"));
			const entry = progress.filter((p) => p.lb === s.best!.lb && p.round === s.best!.round).at(-1);
			const seen = [...progress].reverse().find((p) => p.rank !== undefined || p.top1 !== undefined);
			best = [
				`best LB ${s.best.lb} (round ${s.best.round}${entry?.exp !== undefined ? ` e${entry.exp}` : ""}${entry?.proposal ? `, ${entry.proposal}` : ""})`,
				seen?.rank !== undefined ? `rank ${seen.rank}` : "rank not known",
				seen?.top1 !== undefined ? `rank-1 score ${seen.top1}, gap ${Number(Math.abs(seen.top1 - s.best.lb).toPrecision(4))}` : "gap to rank 1 not known",
				...(seen ? [`leaderboard read ${localTime(seen.at, now)}`] : []),
			].join(" · ");
		}
		const day = new Date(now).toISOString().slice(0, 10);
		const today = s.steps.filter((x) => x.kind === "submit" && x.status === "done" && (x.result?.status === "submitted" || x.result?.status === "scored") && (x.endedAt ?? "").slice(0, 10) === day).length;
		const submissions =
			c.dailySubmissionLimit !== undefined ? `submissions today (UTC day): ${today} of ${c.dailySubmissionLimit}, counted from this workflow` : today > 0 ? `submissions today (UTC day): ${today}, counted from this workflow (daily limit not known)` : undefined;
		const info = s.rounds?.find((x) => x.round === s.round);
		let experiments: string | undefined;
		if (info && !info.closedAt && info.experiments.length > 0) {
			const count = (...st: string[]) => info.experiments.filter((e) => st.includes(e.status)).length;
			experiments = `experiments: ${count("running", "deferred", "scoring")} in progress, ${count("queued")} queued — round ${info.round}: ${experimentsLine(info)}`;
		} else {
			const open = s.steps.filter((x) => OPEN.has(x.status));
			if (open.length > 0) experiments = `experiments: none ordered in round ${s.round} yet · open steps: ${open.map((x) => `${x.key} (${x.status})`).join(", ")}`;
		}
		const n = s.deadlineNotice;
		return {
			competition: c.name,
			deadline: c.deadline!,
			now,
			noticeDays: cfg.deadlineNoticeDays,
			finalPhaseHours: cfg.finalPhaseHours,
			...(best ? { best } : {}),
			...(submissions ? { submissions } : {}),
			...(experiments ? { experiments } : {}),
			...(n?.decision && n.decidedAt ? { decision: { choice: n.decision, at: n.decidedAt } } : {}),
		};
	}

	/**
	 * Keep the notice in step with the deadline and the clock: post it once when it is due, forget it
	 * when the deadline moved so far that it is not due any more, and start what was held when nothing
	 * holds it any longer. Never starts anything while held. Returns whether the state changed.
	 */
	#deadlineNotice(): boolean {
		const s = this.state!;
		const d = s.competition.deadline;
		const due = this.#noticeAt();
		const now = this.#now().getTime();
		let changed = false;
		const n = s.deadlineNotice;
		if (n && d && n.deadline !== d) {
			if (due === undefined || now < due) {
				// Asked for another deadline, and the new one is not close: ask again when it is.
				delete s.deadlineNotice;
				this.store.journal("deadline-notice-reset", { was: n, deadline: d });
				this.#log(`competition: the final deadline moved to ${localTime(d)}; the deadline notice comes again ${this.config.deadlineNoticeDays} day(s) before it${n.decision ? ` (your earlier decision "${n.decision}" no longer applies)` : ""}`, "warning");
			} else {
				n.deadline = d;
				if (!n.decision) delete n.at; // still close: the notice is shown again with the new date
			}
			changed = true;
		}
		if (s.status !== "active" || s.draining) return changed;
		if (due !== undefined && now >= due && d && now <= Date.parse(d) && !s.deadlineNotice?.at) {
			s.deadlineNotice = { ...(s.deadlineNotice ?? {}), deadline: d, at: this.#iso() };
			const facts = this.#deadlineFacts();
			this.store.journal("deadline-notice", { deadline: d, noticeDays: this.config.deadlineNoticeDays, decision: s.deadlineNotice.decision ?? null, best: s.best ?? null });
			this.#report(() => reportFormat.deadline(facts), { kind: "deadline", step: "deadline", round: s.round, status: "notice", deadline: d });
			const hold = this.holdText();
			if (hold) this.#log(`competition: ${hold}`, "warning");
			changed = true;
		}
		if (!this.deadlineHold() && this.#somethingHeld()) {
			this.#releaseHold();
			changed = true;
		}
		return changed;
	}

	/** A round or an experiment that only waits for the user's answer to the deadline notice. */
	#somethingHeld(): boolean {
		const s = this.state!;
		return (s.rounds ?? []).some((info) => !info.closedAt && (info.held === true || (info.round === s.round && info.experiments.some((e) => e.status === "queued") && !info.experiments.some((e) => e.status === "running"))));
	}

	/** Nothing holds the workflow back any more: start the round, or the experiment, that waited. */
	#releaseHold() {
		const s = this.state!;
		if (s.status !== "active" || s.draining || this.deadlineHold()) return;
		for (const info of [...(s.rounds ?? [])]) {
			if (info.closedAt) continue;
			if (info.held) this.#startRound(info.round, { forced: info.forced === true });
			else if (info.round === s.round) this.#advanceRound(info.round);
			if (s.status !== "active") return;
		}
		this.#ensureProgress();
	}

	/** The notice as text (for /run deadline without an argument). */
	#deadlineText(): string {
		const s = this.state!;
		const due = this.#noticeAt();
		const now = this.#now().getTime();
		const text = reportFormat.deadline(this.#deadlineFacts());
		if (due === undefined) return `${text}\n(deadlineNoticeDays is 0: the workflow never waits for this decision; the commands still work)`;
		if (now < due) return `${text}\n(not due yet: the notice comes at ${localTime(due)}, and the workflow waits for your decision only from then on; a decision given now is kept)`;
		return s.draining ? `${text}\n(the workflow is ending: ${s.draining.reason})` : text;
	}

	/**
	 * /run deadline [continue|final|stop]: show the notice, or record the user's decision.
	 *   continue  rounds run as before (the final phase still starts finalPhaseHours before the deadline)
	 *   final     the final phase from now on (every agent is told to secure the final submissions)
	 *   stop      nothing new is started; what is launched is collected and cleaned up, then the workflow stops
	 */
	deadline(arg?: string): string {
		const choice = arg?.trim().toLowerCase();
		if (choice && !(DEADLINE_CHOICES as readonly string[]).includes(choice)) throw new Error(`usage: /run deadline [continue|final|stop] (no argument shows the notice)`);
		if (!choice) {
			if (!this.#busy && !this.#ticking) this.reload();
			const s = this.state;
			if (!s) return "no workflow in this repository: /run start <competition url>";
			if (!s.competition.deadline || !Number.isFinite(Date.parse(s.competition.deadline))) return "no final deadline is known for this competition: there is no deadline notice and nothing to decide";
			return this.#deadlineText();
		}
		const s = this.#prepareMutation(true);
		if (!s) throw new Error("no workflow in this repository: /run start <competition url>");
		const d = s.competition.deadline;
		if (!d || !Number.isFinite(Date.parse(d))) throw new Error("no final deadline is known for this competition: nothing to decide");
		const now = this.#now().getTime();
		if (now > Date.parse(d)) throw new Error(`the final deadline has passed (${localTime(d)}): nothing new can be started`);
		if (s.status === "done") throw new Error(`the workflow is finished (${s.stopReason ?? "done"})`);
		// Stopping because the user said so can be called off by the user (not the end at the deadline itself).
		const stopping = s.draining;
		if (stopping && (choice === "stop" || stopping.status !== "stopped")) throw new Error(`the workflow is already stopping (${stopping.reason})${stopping.status === "stopped" ? "; to call that off: /run deadline continue | final" : ""}`);
		const previous = s.deadlineNotice?.decision;
		const notice: DeadlineNotice = { ...(s.deadlineNotice ?? {}), deadline: d, decision: choice as DeadlineNotice["decision"], decidedAt: this.#iso() };
		s.deadlineNotice = notice;
		const left = timeLeft(Date.parse(d) - now);
		let out: string;
		if (choice === "stop") {
			if (s.status === "active") {
				this.#beginDrain("stopped at the deadline notice (/run deadline stop)", "stopped");
				// While an agent works, the next check decides (its step may be launching a training).
				const stopped = !this.#busy && this.#finishDrain();
				const waiting = this.#drainSteps().map((x) => x.key);
				out = stopped
					? `deadline decision: stop — nothing was launched, the workflow has stopped (${left} to the deadline). /run resume, then /run deadline continue | final, starts it again`
					: `deadline decision: stop — nothing new is started; the workflow stops once ${waiting.length > 0 ? `${waiting.join(", ")} ${waiting.length === 1 ? "is" : "are"} collected and cleaned up` : "the step running now has finished"} (${left} to the deadline)`;
			} else out = `deadline decision: stop — the workflow is already stopped (${left} to the deadline)`;
		} else {
			const steps = s.steps.length;
			if (stopping) {
				// /run deadline stop is called off before the workflow stopped: what is in progress goes on to
				// its end (review, submission) again. Experiments it had skipped stay skipped.
				delete s.draining;
				this.store.journal("deadline-stop-cancelled", { reason: stopping.reason, since: stopping.since });
			}
			if (s.status === "active") this.#releaseHold();
			const started = s.steps.slice(steps).map((x) => x.key);
			const called = stopping ? " The stop is called off (experiments it skipped stay skipped)." : "";
			const then = `${called}${s.status !== "active" ? " The workflow is stopped: /run resume continues it." : started.length > 0 ? ` Started: ${started.join(", ")}.` : " What is in progress goes on; the next experiment or round starts after it."}`;
			out =
				choice === "continue"
					? `deadline decision: continue — rounds run as before (${left} to the deadline; the final phase starts ${this.config.finalPhaseHours}h before it).${then}`
					: `deadline decision: final — the final phase starts now (${left} to the deadline): every agent is told to favour choosing and securing the final submissions over new long experiments.${then}`;
		}
		// The decision is journaled with the state it led to.
		this.store.save(s, "deadline-decision", { decision: choice, previous: previous ?? null, deadline: d, hoursLeft: Math.round((Date.parse(d) - now) / 360_000) / 10, workflow: s.status });
		return out;
	}

	/** Inputs that follow an experiment from step to step. */
	#carry(step: Step): Record<string, unknown> {
		const { proposal, location, planKey, attempt, exp, evalMode } = step.input;
		return { proposal, location, planKey, attempt, ...(typeof exp === "number" ? { exp, evalMode } : {}) };
	}

	/** The next step of the same experiment: rN.eK.<kind>[.attempt] in the round loop, rN.<kind> before it. */
	#next(kind: Exclude<StepKind, "agy">, from: Step, input: Record<string, unknown>): Step {
		const exp = expOf(from);
		if (exp === undefined) return this.#add(kind, from.round, input);
		const attempt = Number(input.attempt ?? 1);
		return this.#add(kind, from.round, input, `e${exp}.${kind}${attempt > 1 ? `.${attempt}` : ""}`);
	}

	#proceed(step: Step, carry: Record<string, unknown>) {
		const draining = this.state!.draining;
		if (draining) {
			// The results are downloaded and the remote resources cleaned up; no review, fix or submission follows.
			if (expOf(step) !== undefined) {
				const e = this.#experiment(step);
				if (!TERMINAL.has(e.status)) Object.assign(e, { status: "closed", reason: `${draining.reason}: results collected, not reviewed or submitted` });
			}
			return;
		}
		if (carry.next === "fix") this.#fixOrClose(step, String(carry.reason ?? "training failed"));
		else this.#next("review", step, { ...this.#carry(step), collectKey: carry.collectKey, cv: carry.cv, cvUnavailableReason: carry.cvUnavailableReason });
	}

	/** A fixable problem: the solver tries again (bounded); then the experiment is closed (before the loop: the round abandoned). */
	#fixOrClose(step: Step, reason: string) {
		const attempt = Number(step.input.attempt ?? 1);
		if (attempt < 1 + this.config.maxFixAttempts) {
			if (expOf(step) !== undefined) this.#experiment(step).attempts = attempt + 1;
			this.#next("solve", step, { ...this.#carry(step), attempt: attempt + 1, fix: reason });
		} else if (expOf(step) !== undefined) this.#endExperiment(step, "closed", `closed after ${attempt} attempt(s): ${reason}`);
		else this.#finishRound(step, undefined, `round ${step.round} abandoned after ${attempt} attempt(s): ${reason}`);
	}

	#startDebate(round: number, forced: boolean) {
		const n = this.state!.steps.filter((x) => x.round === round && x.kind === "research" && x.input.turn === 1).length;
		this.#add("research", round, { ...this.#debateSettings(), turn: 1, debate: n === 0 ? "" : `-${n + 1}`, forced }, "research.t1");
	}

	#debateSettings() {
		const cfg = this.config;
		return { debateTurns: cfg.debateTurns, proposalsPerRound: cfg.proposalsPerRound };
	}

	#debateTurns(step: Step): number {
		// Preserve explicit/snapshotted turn counts; old reviewer flags have no effect.
		const raw = readJson<Record<string, unknown>>(this.store.path("workflow.json"));
		const legacy = typeof raw?.debateTurns === "number" && Number.isInteger(raw.debateTurns) && raw.debateTurns >= 1 && raw.debateTurns <= 6 ? raw.debateTurns : 2;
		return Number(step.input.debateTurns ?? legacy);
	}

	/**
	 * The end of a round started before the round loop (one experiment per round, steps without
	 * `exp`): the old accounting, then the next round uses the loop.
	 */
	#finishRound(step: Step, score: { lb: number; rank?: number; top1?: number; cv?: number } | undefined, why?: string) {
		const s = this.state!;
		const cfg = this.config;
		if (score) {
			const better = this.#recordScore(step, score);
			if (better) {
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
		this.#nextRound(step.round + 1);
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
		let changed = this.#migrateLoop();
		if (this.#compactDiscussions()) changed = true;
		if (changed) this.store.save(s, "tick"); // before anything else can fail: the migration is durable

		// The final deadline: nothing new is started. A training that is already running remotely is
		// still collected and cleaned up (its download and cleanup steps run); then the workflow stops.
		if (s.competition.deadline && now > Date.parse(s.competition.deadline) && !s.draining) {
			this.#beginDrain(`the final deadline passed (${s.competition.deadline})`);
			changed = true;
		}
		if (s.draining && this.#finishDrain()) {
			this.store.save(s, "deadline");
			return;
		}
		// The deadline notice: posted once when it is due; nothing new starts until the user answers.
		if (this.#deadlineNotice()) {
			changed = true;
			this.store.save(s, "tick");
		}

		for (const step of s.steps) {
			if (step !== this.#busy && OPEN.has(step.status)) this.#ensureQuotaRecovery(step);
		}
		if (this.#repairUnlaunchedTraining()) changed = true;
		if (this.#resumePoolWaits()) changed = true;

		for (const step of s.steps) {
			if (step.status !== "sleeping" || !step.wait || Date.parse(step.wait.nextCheckAt) > now) continue;
			if (s.draining && !this.#drainSteps().includes(step)) continue; // ending: no other step is woken
			const outcome = await runCheck(step.wait.check, this.#deps.exec, { shell: this.#deps.checkShell?.(), cwd: this.#deps.projectDir });
			if (this.#disposed) return;
			this.store.assertOwned(); // a checker from an old owner must not advance or archive anything
			this.#onCheck(step, outcome);
			changed = true;
		}

		// No discussions are scheduled here: the scout reads the forum once, at the start of each round
		// (#startRound). A pending request never triggers a check by itself: it waits for the next round.
		if (s.draining && this.#finishDrain()) {
			this.store.save(s, "deadline");
			return;
		}
		if (changed) this.store.save(s, "tick");
	}

	/**
	 * What must still finish when the workflow is ending: a training that was launched (its job runs
	 * remotely and holds resources), and the download and cleanup of one. Steps that need the user,
	 * and trainings that were never launched, do not hold the end back.
	 */
	#drainSteps(): Step[] {
		return this.state!.steps.filter(
			(x) =>
				(x.kind === "train" && x.status === "sleeping" && !!x.wait && x.wait.check.kind !== "time" && !x.quotaRecovery) ||
				((x.kind === "collect" || x.kind === "cleanup") && (x.status === "pending" || x.status === "running" || x.status === "sleeping")),
		);
	}

	/** The workflow is ending: skip what has not started, keep only what must still be collected. */
	#beginDrain(reason: string, status: "done" | "stopped" = "done") {
		const s = this.state!;
		s.draining = { reason, since: this.#iso(), ...(status === "stopped" ? { status } : {}) };
		for (const info of s.rounds ?? []) {
			if (info.closedAt) continue;
			for (const e of info.experiments) if (e.status === "queued") Object.assign(e, { status: "skipped", reason });
		}
		const pending = this.#drainSteps().map((x) => x.key);
		this.store.journal("deadline-draining", { reason, waitingFor: pending });
		if (pending.length > 0) this.#log(`competition: ${reason}: nothing new is started (no solve, training or submission). The workflow stops once ${pending.join(", ")} ${pending.length === 1 ? "is" : "are"} collected and cleaned up`, "warning");
	}

	/** Stop for good once nothing is left to collect or clean up. Returns whether it stopped. */
	#finishDrain(): boolean {
		const s = this.state!;
		if (!s.draining || this.#drainSteps().length > 0) return false;
		const { reason, status } = s.draining;
		const left = s.steps.filter((x) => (x.kind === "train" || x.kind === "collect" || x.kind === "cleanup") && OPEN.has(x.status));
		delete s.draining;
		this.#stop(reason, status ?? "done");
		if (left.length > 0) this.#log(`competition: still open: ${left.map((x) => `${x.key} (${x.status === "waiting_user" ? "needs you" : x.status})`).join(", ")} — check and clean up their remote resources yourself`, "warning");
		return true;
	}

	/**
	 * A state written before the round loop (no `loop: 2`), migrated once, under the lock:
	 *   - open steps of the old timed discussion schedule are retired (skipped, never counted as
	 *     done) and `discussionsNextAt` is dropped: nothing schedules discussions by time any more;
	 *   - every other step is left exactly as it is: an experiment in flight (rN.solve … rN.report,
	 *     no `exp`) finishes its round with the old semantics, and no train/submit is replayed;
	 *   - when nothing is left to do, the next round starts with the loop.
	 */
	#migrateLoop(): boolean {
		const s = this.state!;
		if (s.loop === 2) return false;
		this.store.assertOwned();
		const retired: string[] = [];
		for (const step of s.steps) {
			if (step.kind !== "discussions" || !OPEN.has(step.status) || step === this.#busy) continue;
			retired.push(`${step.key}:${step.status}`);
			step.status = "skipped";
			step.userAction = "Retired by the round-loop migration (discussions are read once at the start of each round); NOT completed.";
			delete step.wait;
			delete step.parkedWait;
		}
		const discussionsNextAt = s.discussionsNextAt;
		delete s.discussionsNextAt;
		s.loop = 2;
		s.rounds ??= [];
		const inFlight = s.steps.filter((x) => OPEN.has(x.status)).map((x) => `${x.key}:${x.status}`);
		void this.config; // say now which old workflow.json keys are ignored (discussionCheckHours)
		this.store.journal("loop-migration", { retired, discussionsNextAt, inFlight, round: s.round, evaluation: s.evaluation?.mode ?? "unknown" });
		this.#log(
			`competition: this workflow was started before the round loop; migrated${retired.length ? ` (retired ${retired.length} scheduled discussion check(s))` : ""}. ${inFlight.length ? `The steps in progress (${inFlight.slice(0, 4).join(", ")}${inFlight.length > 4 ? ", …" : ""}) finish round ${s.round} as before; the next round uses the new loop` : "The next round uses the new loop"}: discussions once per round, a shared evaluation standard (built at the start of that round), several experiments per round.`,
			"warning",
		);
		this.#ensureProgress();
		return true;
	}

	/** An active workflow with nothing left open goes on: the current round, or the next one. */
	#ensureProgress() {
		const s = this.state!;
		if (s.status !== "active" || s.draining || s.steps.some((x) => OPEN.has(x.status))) return;
		// Close to the deadline and no answer from the user yet: nothing is started (see #releaseHold).
		if (this.deadlineHold()) return;
		const round = Math.max(s.round, 1);
		const info = s.rounds?.find((x) => x.round === round);
		if (info && !info.closedAt && info.experiments.length > 0) {
			// Experiments are recorded but none is in progress (e.g. after a stop): go on with them.
			for (const e of info.experiments) if (!TERMINAL.has(e.status) && e.status !== "queued") Object.assign(e, { status: "closed", reason: e.reason ?? "its steps were not found when the workflow continued" });
			this.#advanceRound(round);
			if (s.steps.some((x) => OPEN.has(x.status)) || s.status !== "active") return;
		}
		if (info && !info.closedAt && info.experiments.length === 0 && s.steps.some((x) => x.round === round && x.kind === "plan" && x.status === "done")) {
			// The round's discussions and debate were done and the planner did not run anything: ask it again.
			this.#add("plan", round, { proposalsPerRound: this.config.proposalsPerRound });
			return;
		}
		this.#startRound(info?.closedAt ? round + 1 : round);
	}

	/**
	 * Keep state.json small: finished discussion steps beyond the most recent DISCUSSIONS_KEPT move to
	 * archive/discussions.jsonl (one JSON step per line). Old runs piled up thousands of them, and the
	 * whole state is rewritten on every transition. Their keys are never reused (archivedKeys).
	 */
	#compactDiscussions(): boolean {
		const s = this.state!;
		const finished = s.steps.filter((x) => x.kind === "discussions" && (x.status === "done" || x.status === "skipped") && x !== this.#busy);
		if (finished.length < DISCUSSIONS_KEPT + DISCUSSIONS_SLACK) return false;
		this.store.assertOwned();
		const move = new Set(finished.slice(0, finished.length - DISCUSSIONS_KEPT));
		const file = this.store.path("archive", "discussions.jsonl");
		mkdirSync(this.store.path("archive"), { recursive: true });
		// A crash after appending and before saving the state repeats the move: skip what is there already.
		// Only a complete line counts: a crash in the middle of an append leaves a torn last line, and
		// that step is written again (on a line of its own).
		const already = new Set<string>();
		let tornEnd = false;
		if (existsSync(file)) {
			const text = readFileSync(file, "utf8");
			tornEnd = text.length > 0 && !text.endsWith("\n");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				try {
					const key = (JSON.parse(line) as { key?: unknown }).key;
					if (typeof key === "string") already.add(key);
				} catch {
					// torn or damaged line: not archived
				}
			}
		}
		const lines: string[] = [];
		s.archivedKeys ??= {};
		for (const step of move) {
			if (!already.has(step.key)) lines.push(JSON.stringify(step));
			const m = /^(.*?)(?:\.(\d+))?$/.exec(step.key)!;
			const base = /\.discussions$/.test(m[1]!) ? m[1]! : step.key;
			const n = base === step.key ? 1 : Number(m[2] ?? 1);
			s.archivedKeys[base] = Math.max(s.archivedKeys[base] ?? 0, n);
		}
		if (lines.length > 0) appendFileSync(file, `${tornEnd ? "\n" : ""}${lines.join("\n")}\n`);
		s.steps = s.steps.filter((x) => !move.has(x));
		this.store.journal("compact-discussions", { moved: move.size, kept: DISCUSSIONS_KEPT, file: "archive/discussions.jsonl", steps: s.steps.length });
		this.#log(`competition: moved ${move.size} finished discussion check(s) out of state.json into .pi/competition/archive/discussions.jsonl (the ${DISCUSSIONS_KEPT} most recent stay)`);
		return true;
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
				this.#next("collect", step, { ...this.#carry(step), trainKey: step.key, trainingFailed: outcome.state === "failed" });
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
		// A score that does not come: looked for at the configured interval, for scoreCheckMaxHours.
		if (step.kind === "report" && this.#scoreTimeUp(step, outcome)) return;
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

	/** Earliest time a sleeping step (or the deadline) needs attention. */
	nextWakeAt(): number | undefined {
		const s = this.state;
		if (!s || s.status !== "active") return undefined;
		// Ending: only the checks of what is still being collected (never a wake-up per second for a deadline that has passed).
		const waking = s.draining ? this.#drainSteps() : s.steps;
		const times = waking.filter((x) => x.status === "sleeping" && x.wait).map((x) => Date.parse(x.wait!.nextCheckAt));
		if (s.competition.deadline && !s.draining) times.push(Date.parse(s.competition.deadline) + 1000);
		// The deadline notice, when it has not been given yet.
		const notice = this.#noticeAt();
		if (notice !== undefined && !s.draining && !s.deadlineNotice?.at && this.#now().getTime() <= Date.parse(s.competition.deadline!)) times.push(notice);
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
		} else if (step.kind === "train" && step.rewait?.kind === "blocked" && !step.error && step.result?.status === "blocked") {
			// It is waiting for busy resources right now (its last answer was "blocked", nothing failed
			// since): nothing was launched, so "done" can only mean "try again now".
			delete step.rewait;
			step.retries = 0;
			this.#requeue(step);
		} else if (step.kind === "train") {
			delete step.rewait;
			this.#done(step);
			this.#next("collect", step, { ...this.#carry(step), trainKey: step.key, trainingFailed: false, userRan: true });
		} else if (step.kind === "cleanup") {
			this.#done(step);
			this.#proceed(step, step.input);
		} else {
			step.retries = 0;
			delete step.error;
			delete step.rewait; // the user acted: a fresh count of "later" answers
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
		const everySec = step.kind === "report" ? this.#scoreEverySec() : (was?.checkEverySec ?? (typeof fromResult("checkEverySec") === "number" ? (fromResult("checkEverySec") as number) : this.config.defaultCheckEverySec));
		// A deadline that has passed is not applied again: the user chose to keep waiting.
		const limit = was?.deadline ?? (typeof step.result?.deadline === "string" ? step.result.deadline : undefined);
		const deadline = limit && Date.parse(limit) > this.#now().getTime() ? limit : undefined;
		const reason = was?.reason ?? (step.kind === "train" ? `training on ${String(step.result?.location ?? "remote")}` : step.kind === "report" ? "waiting for the score" : `waiting for ${step.key}`);
		if (check && step.result) step.result = { ...step.result, check };
		delete step.userAction;
		delete step.parkedWait;
		// The user keeps waiting for the score: another scoreCheckMaxHours from now.
		if (step.kind === "report") step.rewait = { kind: "score", since: this.#iso(), count: 0 };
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
		delete step.rewait; // and a fresh count of "run me again later" answers (busy resources, limit, score)
		this.#requeue(step);
		this.store.save(s, "retry", { step: key });
		return `${key}: will run again`;
	}

	setAutoloop(on: boolean) {
		const s = this.#prepareMutation(true, on);
		if (!s) throw new Error("no workflow in this repository: /run start <competition url>");
		s.autoloop = on;
		if (on && s.status === "stopped") this.#reactivate();
		if (on && !this.#busy) this.#deadlineNotice(); // resumed close to the deadline: the notice, once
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
		if (this.#deadlineNotice()) this.store.save(s, "step-prepare");
		return undefined;
	}

	/** A stopped workflow continues: active again, with a fresh no-improvement budget; when nothing is open, the round goes on (or the next starts). */
	#reactivate() {
		const s = this.state!;
		s.status = "active";
		delete s.stopReason;
		s.noImprovement = 0;
		s.researchedInStreak = false;
		// A state from before the round loop is migrated first (it may only have an old timed check open).
		if (!this.#migrateLoop()) this.#ensureProgress();
	}

	// ---- the evaluation standard -----------------------------------------------------------------------

	/** /run validation: the shared evaluation standard, as recorded. */
	validationStatus(): string {
		const s = this.state;
		if (!s) return "no workflow in this repository: /run start <competition url>";
		const open = s.steps.find((x) => (x.kind === "validation" || x.kind === "validation-review") && OPEN.has(x.status));
		return [
			`Evaluation standard: ${evaluationLine(s.evaluation)}`,
			...(s.evaluation?.mode === "ready" ? [`  docs/Evaluation.md · .pi/competition/evaluation.json · built by ${s.evaluation.builtBy ?? "?"}, verified by ${s.evaluation.verifiedBy ?? "?"}${s.evaluation.at ? ` (${s.evaluation.at.slice(0, 16).replace("T", " ")})` : ""}`] : []),
			...(open ? [`  in progress: ${open.key} (${open.agent}, ${open.status})`] : []),
			"  /run validation rebuild — build and verify it (again) at the start of the next round",
		].join("\n");
	}

	/**
	 * /run validation rebuild: the solver builds the standard (again) and the reviewer verifies it at
	 * the start of the next round. Experiments already planned keep the mode they were planned with.
	 */
	rebuildValidation(): string {
		const s = this.#prepareMutation(true, false);
		if (!s) throw new Error("no workflow in this repository: /run start <competition url>");
		s.evaluation = { ...(s.evaluation ?? { mode: "unknown" }), rebuild: true };
		this.store.save(s, "validation-rebuild-requested", { mode: s.evaluation.mode });
		return `the evaluation standard is built and verified at the start of the next round (now: ${s.evaluation.mode}); this round's experiments keep the mode they were planned with`;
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
		if (s.draining) lines.push(`Finishing: ${s.draining.reason} — nothing new is started; waiting for ${this.#drainSteps().map((x) => x.key).join(", ") || "nothing"} to be collected and cleaned up`);
		const hold = s.status === "done" ? undefined : this.holdText();
		const notice = s.deadlineNotice;
		if (hold) lines.push(`⏰ Deadline (${localTime(c.deadline!)} local): ${hold}`);
		else if (notice?.decision && c.deadline && notice.deadline === c.deadline) {
			const left = Date.parse(c.deadline) - this.#now().getTime();
			lines.push(`⏰ Deadline (${localTime(c.deadline)} local${left > 0 ? `, in ${timeLeft(left)}` : ""}): your decision: ${notice.decision}${notice.decision === "final" ? " (final phase)" : ""} — /run deadline shows the notice`);
		}
		lines.push(`Evaluation: ${evaluationLine(s.evaluation)}`);
		const info = s.rounds?.find((x) => x.round === s.round);
		if (info && info.experiments.length > 0) lines.push(`Round ${info.round} experiments: ${experimentsLine(info)}`);
		const busy = this.#busy;
		if (busy) lines.push(`Running now: ${busy.key} (${busy.agent})`);
		const by = (st: Step["status"]) => s.steps.filter((x) => x.status === st);
		for (const x of by("waiting_user")) lines.push(`⏸ ${x.key} (${x.agent}) needs you: ${x.userAction}`);
		const scoreChecks = by("sleeping").filter((x) => x.kind === "report" && x.wait);
		if (scoreChecks.length > 0) {
			const now = this.#now().getTime();
			const cfg = this.config;
			lines.push(`Score checks (every ${cfg.scoreCheckMinutes}m, for ${cfg.scoreCheckMaxHours}h at most):`);
			for (const x of scoreChecks) {
				const w = x.wait!;
				const code = w.check.kind !== "agent" && w.check.kind !== "time";
				const since = x.rewait?.kind === "score" ? ` · waiting ${elapsed(now - Date.parse(x.rewait.since))}` : "";
				lines.push(
					`  ⏳ ${x.key}${typeof x.input.proposal === "string" ? ` · ${x.input.proposal}` : ""}${typeof x.input.key === "string" ? ` · key ${x.input.key}` : ""} · ${code ? `${w.check.kind} (no model)` : "the submitter looks"} · next check ${localTime(w.nextCheckAt, now)}${since}${w.lastCheck ? ` · last: ${w.lastCheck.outcome}` : ""}`,
				);
			}
		}
		for (const x of by("sleeping").filter((y) => !scoreChecks.includes(y))) lines.push(`⏳ ${x.key} (${x.agent}): ${x.wait?.reason} · next check ${t(x.wait?.nextCheckAt)}${x.wait?.lastCheck ? ` · last: ${x.wait.lastCheck.outcome}${x.wait.lastCheck.detail ? ` (${x.wait.lastCheck.detail.slice(0, 80)})` : ""}` : ""}`);
		for (const x of by("pending")) lines.push(`▶ ${x.key} (${x.agent}) ready${x.error ? ` · last problem: ${x.error}` : ""}`);
		for (const x of s.steps.filter((y) => y.status === "running" && y !== busy)) lines.push(`↻ ${x.key} (${x.agent}) was interrupted; runs again on /step or /run resume`);
		lines.push(`Training reports in the chat: ${reportEveryText(this.config.reportEverySec)} (/run report-every <duration|off|default>)`);
		const requests = this.pendingRequests().length;
		lines.push(`Discussions: read once at the start of each round${requests ? ` · ${requests} request(s) to the scout wait for the next round` : ""}`);
		const uncleaned = s.steps.filter((x) => (x.kind === "cleanup" || x.kind === "collect") && x.status === "waiting_user");
		if (uncleaned.length) lines.push(`Not cleaned up yet: ${uncleaned.map((x) => x.key).join(", ")}`);
		if (s.protected.length) lines.push(`Protected (never deleted): ${s.protected.join(", ")}`);
		const done = s.steps.filter((x) => x.status === "done").slice(-8);
		if (done.length) lines.push("Recent:", ...done.map((x) => `  ✓ ${x.key} (${x.agent})${typeof x.result?.summary === "string" ? `: ${x.result.summary.slice(0, 100)}` : ""}`));
		return lines.join("\n");
	}
}
