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
	| "discussions"; // scheduled scout check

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
	/** Best leaderboard score so far, to count rounds without improvement. */
	best?: { lb: number; round: number };
	noImprovement: number;
	/** New research already done during the current no-improvement streak. */
	researchedInStreak: boolean;
	discussionsNextAt?: string;
	/** Remote resources that cleanup must never delete (code-competition submissions). */
	protected: string[];
}
