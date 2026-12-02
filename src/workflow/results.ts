/**
 * The JSON result each step's agent writes last, to .pi/competition/results/<step>.json. The engine
 * records a step as done only when its result is valid, so a crash after the agent wrote it is
 * recovered without running the agent again. No Pi imports.
 */
import { parseCheck } from "../engine/checkers.ts";
import type { CheckSpec, StepKind } from "../engine/types.ts";

type R = Record<string, unknown>;
export type Validation = { ok: true; value: R } | { ok: false; error: string };

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIso = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v));
const strList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
/** Empty active sets are allowed (no defensible proposals), but never empty or duplicate IDs. */
const proposalIds = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr) && new Set(v).size === v.length;

function oneOf<T extends string>(v: unknown, values: readonly T[]): v is T {
	return typeof v === "string" && (values as readonly string[]).includes(v);
}

export const DEBATE_VERDICTS = ["accepted", "revised", "rejected", "changes_requested", "disputed"] as const;

/** The schema shown to the agent, per step kind (also the contract checked below). */
export const RESULT_SCHEMAS: Record<StepKind, string> = {
	scout: `{"summary": string, "dataReady": boolean, "metricName": string, "metricDirection": "max" | "min", "codeCompetition": boolean, "deadline"?: ISO date-time of the final deadline, "dailySubmissionLimit"?: number, "important"?: string[]}`,
	"adopt-scout": `{"summary": string, "dataReady": boolean, "metricName": string, "metricDirection": "max" | "min", "codeCompetition": boolean, "deadline"?: ISO date-time, "dailySubmissionLimit"?: number, "pastSubmissions"?: number, "important"?: string[]}`,
	"adopt-research": `{"summary": string, "proposals": string[] (ids of the active proposal files written, e.g. "proposal03")}`,
	research: `{"summary": string, "proposals": string[] (ids of active runnable proposals you stand behind after this turn)}`,
	critic: `{"summary": string, "verdicts"?: [{"proposal": string, "verdict": "accepted" | "revised" | "rejected" | "changes_requested" | "disputed"}] (required on final turn and every AGY-enabled turn), "consensus"?: boolean, "sources"?: string[]}`,
	agy: `{"summary": string, "verdicts": [{"proposal": string, "verdict": "accepted" | "revised" | "rejected" | "changes_requested" | "disputed"}], "consensus"?: boolean, "sources"?: string[]}`,
	plan: `{"summary": string, "action": "run" | "research" | "wait" | "stop", "proposal"?: string (for run), "location"?: "ssh" | "kaggle" | "colab" (for run), "until"?: ISO date-time (for wait), "reason": string}`,
	solve: `{"summary": string, "commit": string (git commit hash pushed to GitHub)}`,
	train: `{"summary": string, "status": "launched" | "completed" | "failed" | "needs_user", "location": "ssh" | "kaggle" | "colab", "check"?: CHECK (required for launched), "checkEverySec"?: number, "deadline"?: ISO date-time, "message"?: string (for needs_user: what the user must do), "remoteResources"?: string[]}`,
	collect: `{"summary": string, "status": "ok" | "failed" (collection outcome ONLY, not training outcome), "downloadVerified"?: boolean (true only after verifying local outputs/logs against this run's handoff; cleanup.done is not verification), "localPath": string, "cv"?: number, "wandb"?: string, "usage"?: {"location": string, "gpuHours"?: number, "start"?: ISO, "end"?: ISO}, "cleanup": {"done": boolean, "remaining": string[]}}`,
	cleanup: `{"summary": string, "done": boolean, "remaining": string[]}`,
	review: `{"summary": string, "verdict": "pass" | "fail", "issues"?: string[]}`,
	submit: `{"summary": string, "status": "scored" | "submitted" | "limit_reached" | "skipped" | "needs_user", "message"?: string (required for needs_user: concrete access blocker and minimal user action), "lb"?: number, "rank"?: number, "top1"?: number, "check"?: CHECK, "checkEverySec"?: number, "resetAt"?: ISO date-time (for limit_reached), "protected"?: string[]}`,
	report: `{"summary": string, "status": "scored" | "pending" | "failed", "lb"?: number, "rank"?: number, "top1"?: number, "cv"?: number}`,
	discussions: `{"summary": string, "important": boolean, "handledRequests"?: string[] (ids like "q-003" posted or answered)}`,
};

export const CHECK_HELP = `CHECK is one of {"kind":"kaggle-kernel","slug":"user/kernel","token":"<NAME of the variable (environment or .env) holding the Kaggle key it was pushed with; omit for the CLI's own login>"}, {"kind":"kaggle-submission","competition":"slug","key":"<idempotency key in the description>","token":"<NAME of the key variable, optional>"}, {"kind":"ssh-file","host":"user@host","done":"/abs/path/DONE","failed":"/abs/path/FAILED"}, {"kind":"command","command":"a bash command, run from the project folder like your bash tool (Git Bash on Windows), that prints running|complete|failed on its last line"}, {"kind":"agent"} (you are woken to check yourself), {"kind":"time"}`;

function need(v: R, checks: [boolean, string][]): Validation {
	const failed = checks.filter(([ok]) => !ok).map(([, msg]) => msg);
	return failed.length === 0 ? { ok: true, value: v } : { ok: false, error: failed.join("; ") };
}

function checkOf(v: R): CheckSpec | string | undefined {
	return v.check === undefined ? undefined : parseCheck(v.check);
}

export function validateResult(kind: StepKind, v: R, input: R = {}): Validation {
	const summary: [boolean, string] = [isStr(v.summary), "summary (text) is required"];
	switch (kind) {
		case "scout":
		case "adopt-scout":
			return need(v, [
				summary,
				[typeof v.dataReady === "boolean", "dataReady must be true or false"],
				[isStr(v.metricName), "metricName is required"],
				[oneOf(v.metricDirection, ["max", "min"] as const), 'metricDirection must be "max" or "min"'],
				[typeof v.codeCompetition === "boolean", "codeCompetition must be true or false"],
				[v.deadline === undefined || isIso(v.deadline), "deadline must be an ISO date-time"],
				[v.dailySubmissionLimit === undefined || (isNum(v.dailySubmissionLimit) && v.dailySubmissionLimit >= 0), "dailySubmissionLimit must be a number"],
				[v.important === undefined || strList(v.important), "important must be a list of text"],
			]);
		case "adopt-research":
		case "research":
			return need(v, [summary, [strList(v.proposals), "proposals must be a list of proposal ids"],
				[input.agyEnabled !== true || proposalIds(v.proposals), "AGY-enabled proposals must contain unique nonempty string ids"],
			]);
		case "critic":
		case "agy": {
			const verdicts = v.verdicts;
			const validList =
				Array.isArray(verdicts) &&
				verdicts.every((x) => x && isStr((x as R).proposal) && oneOf((x as R).verdict, DEBATE_VERDICTS));
			const required = kind === "agy" || input.agyEnabled === true || input.final === true;
			const checkCoverage = (kind === "agy" || input.agyEnabled === true) && "expectedProposalIds" in input;
			const expected = input.expectedProposalIds;
			const expectedValid = proposalIds(expected);
			const ids = validList ? verdicts.map((x) => (x as R).proposal) : [];
			const coverage = validList && expectedValid && ids.length === expected.length &&
				new Set(ids).size === ids.length && ids.every((id) => expected.includes(id as string));
			// The engine derives consensus, including contradictory flags. Legacy critics need
			// neither a flag nor verdicts before their final turn.
			return need(v, [
				summary,
				[validList || (!required && verdicts === undefined), "verdicts must be [{proposal, verdict: accepted|revised|rejected|changes_requested|disputed}]; required on the final turn and AGY-enabled turns"],
				[!checkCoverage || expectedValid, "expectedProposalIds must be a list of unique nonempty string ids"],
				[!checkCoverage || coverage, "verdicts must cover exactly the expectedProposalIds once each: no duplicate, missing or unknown proposal ids"],
				[v.consensus === undefined || typeof v.consensus === "boolean", "consensus must be true or false when present"],
				[v.sources === undefined || strList(v.sources), "sources must be a list of text"],
			]);
		}
		case "plan": {
			const action = v.action;
			return need(v, [
				summary,
				[oneOf(action, ["run", "research", "wait", "stop"] as const), "action must be run, research, wait or stop"],
				[isStr(v.reason), "reason is required"],
				[action !== "run" || isStr(v.proposal), "proposal is required for run"],
				[action !== "run" || oneOf(v.location, ["ssh", "kaggle", "colab"] as const), "location (ssh, kaggle or colab) is required for run"],
				[action !== "wait" || isIso(v.until), "until (ISO date-time) is required for wait"],
			]);
		}
		case "solve":
			return need(v, [summary, [isStr(v.commit), "commit is required"]]);
		case "train": {
			const status = v.status;
			const check = checkOf(v);
			return need(v, [
				summary,
				[oneOf(status, ["launched", "completed", "failed", "needs_user"] as const), "status must be launched, completed, failed or needs_user"],
				[oneOf(v.location, ["ssh", "kaggle", "colab"] as const), "location must be ssh, kaggle or colab"],
				[status !== "launched" || (check !== undefined && typeof check !== "string"), `a valid check is required for launched${typeof check === "string" ? ` (${check})` : ""}`],
				[status !== "launched" || typeof check !== "object" || (check.kind !== "time" && check.kind !== "agent"), "a launched training needs a job check (kaggle-kernel, ssh-file or command), not time or agent"],
				[typeof check !== "string", typeof check === "string" ? check : ""],
				[status !== "needs_user" || isStr(v.message), "message (what the user must do) is required for needs_user"],
				[v.checkEverySec === undefined || (isNum(v.checkEverySec) && v.checkEverySec >= 30), "checkEverySec must be ≥ 30"],
				[v.deadline === undefined || isIso(v.deadline), "deadline must be an ISO date-time"],
				[v.remoteResources === undefined || strList(v.remoteResources), "remoteResources must be a list of text"],
			]);
		}
		case "collect": {
			const cleanup = v.cleanup as R | undefined;
			return need(v, [
				summary,
				[oneOf(v.status, ["ok", "failed"] as const), "status must be ok or failed"],
				[isStr(v.localPath), "localPath is required"],
				[v.downloadVerified === undefined || typeof v.downloadVerified === "boolean", "downloadVerified must be boolean"],
				[v.status !== "ok" || v.downloadVerified !== false, "status ok contradicts downloadVerified false"],
				[v.cv === undefined || isNum(v.cv), "cv must be a number"],
				[!!cleanup && typeof cleanup.done === "boolean" && strList(cleanup.remaining), "cleanup must be {done: boolean, remaining: string[]}"],
			]);
		}
		case "cleanup":
			return need(v, [summary, [typeof v.done === "boolean", "done must be true or false"], [strList(v.remaining), "remaining must be a list of text"]]);
		case "review":
			return need(v, [summary, [oneOf(v.verdict, ["pass", "fail"] as const), "verdict must be pass or fail"]]);
		case "submit": {
			const status = v.status;
			const check = checkOf(v);
			return need(v, [
				summary,
				[oneOf(status, ["scored", "submitted", "limit_reached", "skipped", "needs_user"] as const), "status must be scored, submitted, limit_reached, skipped or needs_user"],
				[status !== "needs_user" || isStr(v.message), "message is required for needs_user"],
				[status !== "scored" || isNum(v.lb), "lb is required for scored"],
				[status !== "limit_reached" || isIso(v.resetAt), "resetAt (ISO date-time) is required for limit_reached"],
				[typeof check !== "string", typeof check === "string" ? check : ""],
				[v.rank === undefined || isNum(v.rank), "rank must be a number"],
				[v.top1 === undefined || isNum(v.top1), "top1 must be a number"],
				[v.protected === undefined || strList(v.protected), "protected must be a list of text"],
			]);
		}
		case "report":
			return need(v, [
				summary,
				[oneOf(v.status, ["scored", "pending", "failed"] as const), "status must be scored, pending or failed"],
				[v.status !== "scored" || isNum(v.lb), "lb is required for scored"],
				[v.rank === undefined || isNum(v.rank), "rank must be a number"],
				[v.top1 === undefined || isNum(v.top1), "top1 must be a number"],
			]);
		case "discussions":
			return need(v, [summary, [typeof v.important === "boolean", "important must be true or false"], [v.handledRequests === undefined || strList(v.handledRequests), "handledRequests must be a list of ids"]]);
	}
}
