/**
 * Durable workflow state. One run per repository, in .pi/competition/state.json; every transition is
 * also appended to journal.jsonl. No Pi imports.
 */

export type StepStatus =
	| "pending" // ready to run
	| "running" // an agent works on it (or the process died while it did)
	| "done" // result recorded; never re-run on resume
	| "failed" // gave up after retries (a later step decides what happens)
	| "sleeping" // waiting for a time or an external job; a checker decides when it wakes
	| "waiting_user" // the user must act (Colab, unresolved failure); /run done continues
	| "skipped";

export type StepKind =
	| "scout" // round 0: competition page, data, docs/Overview.md, docs/Data.md
	| "adopt-scout" // adopting a running competition: docs from existing work
	| "adopt-research" // adopting: rebuild proposals from past experiments
	| "validation" // the solver builds the shared evaluation standard (validation split + one scoring command)
	| "validation-review" // the reviewer verifies it independently
	| "research" // debate turn of the researcher (Anthropic) — or final synthesis after max turns
	| "critic" // debate turn of the critic (OpenAI Codex)
	| "agy" // read-only legacy history / safe migration only; never scheduled or executed
	| "plan"
	| "solve"
	| "train" // launch training
	| "collect" // download and verify results, clean up
	| "cleanup" // clean up what collect could not
	| "review"
	| "submit"
	| "report" // read score and rank after a submission
	| "discussions"; // the scout reads the forum once at the start of each round

/** How a sleeping step finds out whether it can continue. */
export type CheckSpec =
	| { kind: "time" } // wake at nextCheckAt
	| { kind: "agent" } // wake the step's agent at nextCheckAt (it checks by itself)
	/**
	 * `token`: NAME of the variable (Pi's environment or the project's .env) holding the Kaggle API key
	 * the kernel was pushed / the submission was made with. Never the key itself. Without it the plain
	 * `kaggle` CLI login is used.
	 */
	| { kind: "kaggle-kernel"; slug: string; token?: string }
	| { kind: "kaggle-submission"; competition: string; key: string; token?: string }
	| { kind: "ssh-file"; host: string; done: string; failed?: string }
	| { kind: "command"; command: string }; // prints running | complete | failed on its last line

export interface WaitInfo {
	reason: string;
	check: CheckSpec;
	checkEverySec: number;
	nextCheckAt: string;
	/** Past this, the step goes to waiting_user. */
	deadline?: string;
	lastCheck?: { at: string; outcome: string; detail?: string };
	/** Consecutive checks that could not tell (network, CLI errors). */
	checkErrors?: number;
	/** Training: when the job was launched (reports say how long it has run). */
	launchedAt?: string;
	/** Training: when the last report was posted to the main chat (/run report-every). */
	lastReportAt?: string;
}

export interface Step {
	key: string;
	kind: StepKind;
	agent: string;
	round: number;
	/** Inputs fixed when the step is created: debate turn, proposal, idempotency key, … */
	input: Record<string, unknown>;
	status: StepStatus;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	/** Failed attempts of this step (agent errors, missing or invalid result). */
	retries: number;
	result?: Record<string, unknown>;
	/** Last problem, shown to the agent on the next attempt and to the user. */
	error?: string;
	wait?: WaitInfo;
	/** For waiting_user: what the user must do. */
	userAction?: string;
	/**
	 * The agent was busy with another run of its session (its lock was held) when this step tried to
	 * start: not a failed attempt. That run may write this step's result, so it is accepted next time.
	 */
	agentBusy?: boolean;
	/** Quota interrupted this step (or a crashed train/submit has an unknown agent outcome):
	 * results are evidence only until a successful fresh confirmation. Persisted before moving
	 * any files; retained across crashes, retries and needs_user.
	 */
	quotaRecovery?: { since: string; confirmationToken?: string; /** Original job checker: evidence only, never permission to advance. */ previousWait?: WaitInfo };
	/**
	 * The wait a job step had when it was handed to the user because its checks kept failing or its
	 * deadline passed. /run recheck goes back to it (same check, interval and reason).
	 */
	parkedWait?: WaitInfo;
	/**
	 * The step's agent asked to be run again later without having made progress, and how often in a
	 * row: resources busy ("blocked": nothing launched), the daily submission limit ("limit"), a
	 * score not there yet ("score"), the planner waiting ("plan-wait"). Every such wait has a minimum
	 * length and a limit (count or total time), after which the user is asked: an agent that keeps
	 * answering "later" can never spin. Cleared by any other result, a failure, or a user action.
	 */
	rewait?: { kind: "blocked" | "limit" | "score" | "plan-wait"; since: string; count: number };
}

/** Whether the shared evaluation standard exists ("unknown": never built, e.g. a project started before it). */
export type EvalMode = "ready" | "unavailable" | "unknown";

/** The shared evaluation standard, also written to .pi/competition/evaluation.json for the agents. */
export interface EvaluationState {
	mode: EvalMode;
	/** Build it (again) at the start of the next round (/run validation rebuild). */
	rebuild?: boolean;
	/** Why it is unavailable. */
	reason?: string;
	/** Split scheme in words, the ONE scoring command, where it writes the metrics JSON. */
	scheme?: string;
	command?: string;
	metricsPath?: string;
	baselineCv?: number;
	commit?: string;
	/** Steps that built and verified it. */
	builtBy?: string;
	verifiedBy?: string;
	at?: string;
}

/**
 * One experiment of a round. "running": its steps are in progress (one at a time); "deferred": its
 * submission waits for the daily limit to reset; "scoring": submitted, the score is awaited. The
 * last three are terminal: scored, closed (no submission, or it failed), skipped (upload declined).
 */
export type ExperimentStatus = "queued" | "running" | "deferred" | "scoring" | "scored" | "closed" | "skipped";

export interface ExperimentInfo {
	exp: number;
	proposal: string;
	location: string;
	status: ExperimentStatus;
	/** Solve attempts so far (1 + fix attempts). */
	attempts?: number;
	cv?: number;
	lb?: number;
	rank?: number;
	top1?: number;
	/** Why it was closed or skipped. */
	reason?: string;
	/** The reviewer's note for the submitter and the planner (recommendation, CV reliability). */
	note?: string;
}

/** A round of the loop: discussions → debate → plan → experiments → summary. */
export interface RoundInfo {
	round: number;
	startedAt: string;
	/** The evaluation mode its experiments are judged with (fixed when the plan is made). */
	evalMode: EvalMode;
	/** New research was forced because earlier rounds did not improve. */
	forced?: boolean;
	planKey?: string;
	experiments: ExperimentInfo[];
	/** A score of this round beat the best one before it. */
	improved?: boolean;
	rank1?: boolean;
	closedAt?: string;
	/** The round's start is held back until the user answers the deadline notice (/run deadline …). */
	held?: boolean;
	/** The round starts without a discussions check (round 1: the scout has just read the forum). */
	skipDiscussions?: boolean;
}

/**
 * The notice given deadlineNoticeDays before the final deadline, and the user's answer. Until the
 * user answers "continue" or "final", the workflow finishes what is in progress and starts no new
 * experiment or round. Asked once per deadline (reset when the deadline moves far enough away).
 */
export interface DeadlineNotice {
	/** The deadline the notice (or the decision) is about. */
	deadline: string;
	/** When the notice was posted in the chat (absent: decided before the notice was due). */
	at?: string;
	decision?: "continue" | "final" | "stop";
	decidedAt?: string;
}

export interface Competition {
	name: string;
	url?: string;
	platform: "kaggle" | "zindi" | "other";
	slug?: string;
	/** From the scout: final deadline (ISO), metric direction, code competition, daily submissions. */
	deadline?: string;
	metricName?: string;
	metricDirection?: "max" | "min";
	codeCompetition?: boolean;
	dailySubmissionLimit?: number;
}

export interface RunState {
	version: 1;
	workflowVersion: number;
	createdAt: string;
	updatedAt: string;
	competition: Competition;
	status: "active" | "stopped" | "done";
	stopReason?: string;
	/** Keep running steps by itself (resumed automatically when Pi starts). */
	autoloop: boolean;
	adopt: boolean;
	round: number;
	steps: Step[];
	/**
	 * 2: the round loop (discussions once per round, several experiments per round, shared
	 * evaluation standard). Absent: a state written by an earlier version, migrated under the lock.
	 */
	loop?: 2;
	/** The rounds of the new loop and their experiments (the table the next round reads). */
	rounds?: RoundInfo[];
	evaluation?: EvaluationState;
	/**
	 * Finished discussion steps moved to archive/discussions.jsonl: highest number used per base key
	 * (e.g. "r6.discussions": 9000), so a new step never reuses an archived key.
	 */
	archivedKeys?: Record<string, number>;
	/**
	 * The workflow is ending (the final deadline passed, or the user chose to stop at the deadline
	 * notice) but a launched training is still to be collected and cleaned up: nothing new is
	 * started, and it stops when that is done.
	 */
	draining?: { reason: string; since: string; /** How it ends: "done" (the deadline passed), or "stopped" (the user chose /run deadline stop). */ status?: "done" | "stopped" };
	deadlineNotice?: DeadlineNotice;
	/** Best leaderboard score so far, to count rounds without improvement. */
	best?: { lb: number; round: number };
	noImprovement: number;
	/** New research already done during the current no-improvement streak. */
	researchedInStreak: boolean;
	/** Up to 0.3.20: the next timed discussion check. Retired by the migration; never used again. */
	discussionsNextAt?: string;
	/** Remote resources that cleanup must never delete (code-competition submissions). */
	protected: string[];
}
