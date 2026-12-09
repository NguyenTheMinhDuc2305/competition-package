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
const someText = (v: unknown) => strList(v) && (v as string[]).some((x) => x.trim() !== "");

function oneOf<T extends string>(v: unknown, values: readonly T[]): v is T {
	return typeof v === "string" && (values as readonly string[]).includes(v);
}

export const DEBATE_VERDICTS = ["accepted", "revised", "rejected", "changes_requested", "disputed"] as const;
export const LOCATIONS = ["ssh", "kaggle", "colab"] as const;
export const CV_RELIABILITY = ["high", "medium", "low", "unknown"] as const;

/** Most experiments a plan may list when its step carries no proposalsPerRound (a plan step of an older version). */
const MAX_EXPERIMENTS = 10;

/**
 * The experiments of a plan result, in the order to run: `experiments: [{proposal, location}]`, or
 * the single `proposal` + `location` of older results as one experiment. Undefined when neither is valid.
 */
export function experimentsOf(v: R): { proposal: string; location: string }[] | undefined {
	if (Array.isArray(v.experiments)) {
		const list = v.experiments as R[];
		if (list.length === 0 || !list.every((x) => x && typeof x === "object" && isStr(x.proposal) && oneOf(x.location, LOCATIONS))) return undefined;
		return list.map((x) => ({ proposal: (x.proposal as string).trim(), location: x.location as string }));
	}
	if (v.experiments === undefined && isStr(v.proposal) && oneOf(v.location, LOCATIONS)) return [{ proposal: v.proposal.trim(), location: v.location }];
	return undefined;
}

/** The schema shown to the agent, per step kind (also the contract checked below). See resultSchema for the variants. */
export const RESULT_SCHEMAS: Record<Exclude<StepKind, "agy">, string> = {
	scout: `{"summary": string, "dataReady": boolean, "metricName": string, "metricDirection": "max" | "min", "codeCompetition": boolean, "deadline"?: ISO date-time of the final deadline, "dailySubmissionLimit"?: number, "important"?: string[]}`,
	"adopt-scout": `{"summary": string, "dataReady": boolean, "metricName": string, "metricDirection": "max" | "min", "codeCompetition": boolean, "deadline"?: ISO date-time, "dailySubmissionLimit"?: number, "pastSubmissions"?: number, "important"?: string[]}`,
	"adopt-research": `{"summary": string, "proposals": string[] (ids of the ACTIVE runnable proposal files you stand behind, e.g. "proposal03"; never past or rejected experiments), "fewerReason"?: string (required when you list fewer than the number your task asks for)}`,
	validation: `{"summary": string, "status": "ready" | "unavailable", "reason"?: string (required for unavailable: why no sound local validation is possible), "scheme"?: string (required for ready: the split in one or two sentences — folds, groups or time order, seed), "command"?: string (required for ready: the ONE scoring command, run from the repository root), "metricsPath"?: string (required for ready: where that command writes the metrics JSON with per-fold and mean scores), "baseline"?: {"cv": number}, "commit"?: string}`,
	"validation-review": `{"summary": string, "verdict": "pass" | "fail", "issues"?: string[] (required for fail: concrete, checkable defects the solver must fix)}`,
	research: `{"summary": string, "proposals": string[] (ids of the runnable proposals you stand behind after this turn), "fewerReason"?: string (required when you list fewer than the number your task asks for: why no more are defensible)}`,
	critic: `{"summary": string, "verdicts"?: [{"proposal": string, "verdict": "accepted" | "revised" | "rejected" | "changes_requested" | "disputed"}] (required on final turn), "consensus"?: boolean, "sources"?: string[]}`,
	plan: `{"summary": string, "action": "run" | "research" | "wait" | "stop", "experiments"?: [{"proposal": string (id, e.g. "proposal04"), "location": "ssh" | "kaggle" | "colab"}] (required for run: this round's experiments IN THE ORDER TO RUN, one per proposal), "until"?: ISO date-time (for wait), "reason": string}`,
	solve: `{"summary": string, "commit": string (git commit hash pushed to GitHub), "needsTraining"?: boolean (false ONLY when the whole experiment is CPU work you already ran here, with its outputs in the run folder: no trainer run follows, the reviewer comes next; default true), "cv"?: number (with needsTraining false: from the standard scoring command), "cvUnavailableReason"?: string, "localPath"?: string (with needsTraining false: where the outputs are)}`,
	train: `{"summary": string, "status": "launched" | "completed" | "failed" | "needs_user" | "blocked", "location": "ssh" | "kaggle" | "colab", "check"?: CHECK (required for launched), "checkEverySec"?: number, "deadline"?: ISO date-time, "message"?: string (required for needs_user: what the user must do; required for blocked: which resource is busy), "retryAfterSec"?: number (for blocked: when to try again), "retryAt"?: ISO date-time (for blocked, instead of retryAfterSec), "remoteResources"?: string[]}`,
	collect: `{"summary": string, "status": "ok" | "failed" (collection outcome ONLY, not training outcome), "downloadVerified"?: boolean (true only after verifying local outputs/logs against this run's handoff; cleanup.done is not verification), "localPath": string, "cv"?: number (from the standard scoring command when the evaluation standard is ready), "cvUnavailableReason"?: string (why the standard command gave no CV), "wandb"?: string, "usage"?: {"location": string, "gpuHours"?: number, "start"?: ISO, "end"?: ISO}, "cleanup": {"done": boolean, "remaining": string[]}}`,
	cleanup: `{"summary": string, "done": boolean, "remaining": string[]}`,
	review: `{"summary": string, "verdict": "pass" | "fail", "fixable"?: boolean (for fail: false = nothing to fix, e.g. an honest negative result: the experiment is closed instead of going back to the solver; default true), "issues"?: string[]}`,
	submit: `{"summary": string, "status": "scored" | "submitted" | "limit_reached" | "skipped" | "needs_user", "message"?: string (required for needs_user: concrete access blocker and minimal user action), "file"?: string (what was submitted: file name or notebook version), "lb"?: number, "rank"?: number, "top1"?: number, "check"?: CHECK (for submitted: how the score can be read WITHOUT a model, e.g. kaggle-submission or a command; leave it out only when no such check exists — you are then woken to look yourself), "resetAt"?: ISO date-time (for limit_reached), "protected"?: string[]}`,
	report: `{"summary": string, "status": "scored" | "pending" | "failed", "lb"?: number, "rank"?: number, "top1"?: number, "cv"?: number}`,
	discussions: `{"summary": string, "important": boolean, "handledRequests"?: string[] (ids like "q-003" posted or answered), "deadline"?: ISO date-time (ONLY when the final deadline was changed: the new one)}`,
};

/** Review result when the shared evaluation standard is ready: validity decides, not the size of the CV. */
export const REVIEW_READY_SCHEMA = `{"summary": string, "verdict": "pass" | "fix" | "invalid" (pass = valid: within the rules, no leakage, correct format — it is SUBMITTED even when its CV is weak; fix = a concrete engineering defect the solver can fix; invalid = cannot be made valid: closed without a submission), "cv"?: number (from the standard scoring command), "cvDelta"?: number (cv minus the best CV so far), "cvReliability": "high" | "medium" | "low" | "unknown" (how well CV has predicted LB so far, from the CV–LB history), "recommendation": "submit" | "hold" (advice for the submitter and the planner; a pass is submitted either way), "issues"?: string[] (required for fix: what exactly to fix)}`;

/** The schema an agent is shown for this step: some kinds depend on how the step was created. */
export function resultSchema(kind: Exclude<StepKind, "agy">, input: R = {}): string {
	if (kind === "review" && input.evalMode === "ready") return REVIEW_READY_SCHEMA;
	return RESULT_SCHEMAS[kind];
}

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
		case "research": {
			const ids = strList(v.proposals) ? (v.proposals as string[]).map((x) => x.trim()) : undefined;
			// Debates of the round loop carry the number of runnable proposals they must end with;
			// steps created by an older version do not, and keep the old contract (any list).
			const n = isNum(input.proposalsPerRound) ? input.proposalsPerRound : undefined;
			return need(v, [
				summary,
				[ids !== undefined, "proposals must be a list of proposal ids"],
				[n === undefined || !ids || new Set(ids).size === ids.length, "proposals must not repeat an id"],
				[n === undefined || !ids || ids.length <= n, `proposals must list exactly ${n} runnable proposal(s) (you listed ${ids?.length}): keep the ${n} best and set the others aside in their files`],
				[n === undefined || !ids || ids.length >= n || isStr(v.fewerReason), `proposals must list exactly ${n} runnable proposal(s) (you listed ${ids?.length}); if no more are defensible, say why in fewerReason`],
			]);
		}
		case "validation": {
			const ready = v.status === "ready";
			const baseline = v.baseline as R | undefined;
			return need(v, [
				summary,
				[oneOf(v.status, ["ready", "unavailable"] as const), "status must be ready or unavailable"],
				[v.status !== "unavailable" || isStr(v.reason), "reason is required for unavailable"],
				[!ready || isStr(v.scheme), "scheme (the split, in words) is required for ready"],
				[!ready || isStr(v.command), "command (the ONE scoring command) is required for ready"],
				[!ready || isStr(v.metricsPath), "metricsPath (where the command writes the metrics JSON) is required for ready"],
				[baseline === undefined || (!!baseline && typeof baseline === "object" && isNum(baseline.cv)), "baseline must be {cv: number}"],
				[v.commit === undefined || isStr(v.commit), "commit must be text"],
			]);
		}
		case "validation-review":
			return need(v, [
				summary,
				[oneOf(v.verdict, ["pass", "fail"] as const), "verdict must be pass or fail"],
				[v.issues === undefined || strList(v.issues), "issues must be a list of text"],
				[v.verdict !== "fail" || someText(v.issues), "issues (what the solver must fix) are required for fail"],
			]);
		case "agy":
			return { ok: false, error: "AGY was removed; legacy results are history only, never newly accepted" };
		case "critic": {
			const verdicts = v.verdicts;
			const validList =
				Array.isArray(verdicts) &&
				verdicts.every((x) => x && isStr((x as R).proposal) && oneOf((x as R).verdict, DEBATE_VERDICTS));
			const required = input.final === true;
			// Classic debates require final verdicts, but never infer consensus from a flag.
			return need(v, [
				summary,
				[validList || (!required && verdicts === undefined), "verdicts must be [{proposal, verdict: accepted|revised|rejected|changes_requested|disputed}]; required on the final turn"],
				[v.consensus === undefined || typeof v.consensus === "boolean", "consensus must be true or false when present"],
				[v.sources === undefined || strList(v.sources), "sources must be a list of text"],
			]);
		}
		case "plan": {
			const action = v.action;
			const run = action === "run";
			const experiments = run ? experimentsOf(v) : undefined;
			const max = isNum(input.proposalsPerRound) ? input.proposalsPerRound : MAX_EXPERIMENTS;
			const single = v.experiments === undefined; // the older form: proposal + location
			return need(v, [
				summary,
				[oneOf(action, ["run", "research", "wait", "stop"] as const), "action must be run, research, wait or stop"],
				[isStr(v.reason), "reason is required"],
				[!run || !single || isStr(v.proposal), "experiments ([{proposal, location}], in the order to run) are required for run"],
				[!run || !single || !isStr(v.proposal) || oneOf(v.location, LOCATIONS), "location (ssh, kaggle or colab) is required for run"],
				[!run || single || experiments !== undefined, "experiments must be a non-empty list of {proposal, location: ssh | kaggle | colab}"],
				[!experiments || experiments.length <= max, `at most ${max} experiment(s) per round (you listed ${experiments?.length})`],
				[!experiments || new Set(experiments.map((x) => x.proposal)).size === experiments.length, "each proposal may appear only once in experiments"],
				[action !== "wait" || isIso(v.until), "until (ISO date-time) is required for wait"],
			]);
		}
		case "solve": {
			const noTraining = v.needsTraining === false;
			return need(v, [
				summary,
				[isStr(v.commit), "commit is required"],
				[v.needsTraining === undefined || typeof v.needsTraining === "boolean", "needsTraining must be true or false"],
				[v.cv === undefined || isNum(v.cv), "cv must be a number"],
				[v.cvUnavailableReason === undefined || isStr(v.cvUnavailableReason), "cvUnavailableReason must be text"],
				// CPU-only work is judged like a trained experiment: by the shared evaluation standard.
				[!noTraining || input.evalMode !== "ready" || isNum(v.cv) || isStr(v.cvUnavailableReason), "with needsTraining false and the evaluation standard ready: cv (from the standard scoring command) or cvUnavailableReason is required"],
			]);
		}
		case "train": {
			const status = v.status;
			const check = checkOf(v);
			return need(v, [
				summary,
				[oneOf(status, ["launched", "completed", "failed", "needs_user", "blocked"] as const), "status must be launched, completed, failed, needs_user or blocked"],
				[oneOf(v.location, LOCATIONS), "location must be ssh, kaggle or colab"],
				[status !== "launched" || (check !== undefined && typeof check !== "string"), `a valid check is required for launched${typeof check === "string" ? ` (${check})` : ""}`],
				[status !== "launched" || typeof check !== "object" || (check.kind !== "time" && check.kind !== "agent"), "a launched training needs a job check (kaggle-kernel, ssh-file or command), not time or agent"],
				[typeof check !== "string", typeof check === "string" ? check : ""],
				[status !== "needs_user" || isStr(v.message), "message (what the user must do) is required for needs_user"],
				[status !== "blocked" || isStr(v.message), "message (which resource is busy) is required for blocked"],
				[v.retryAfterSec === undefined || (isNum(v.retryAfterSec) && v.retryAfterSec >= 0), "retryAfterSec must be a number of seconds"],
				[v.retryAt === undefined || isIso(v.retryAt), "retryAt must be an ISO date-time"],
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
				[v.cvUnavailableReason === undefined || isStr(v.cvUnavailableReason), "cvUnavailableReason must be text"],
				// With the shared evaluation standard, every trained experiment reports its CV from the ONE command.
				[input.evalMode !== "ready" || input.trainingFailed === true || v.status !== "ok" || isNum(v.cv) || isStr(v.cvUnavailableReason), "the evaluation standard is ready: cv (from the standard scoring command) or cvUnavailableReason is required"],
				[!!cleanup && typeof cleanup.done === "boolean" && strList(cleanup.remaining), "cleanup must be {done: boolean, remaining: string[]}"],
			]);
		}
		case "cleanup":
			return need(v, [summary, [typeof v.done === "boolean", "done must be true or false"], [strList(v.remaining), "remaining must be a list of text"]]);
		case "review":
			if (input.evalMode === "ready") {
				return need(v, [
					summary,
					[oneOf(v.verdict, ["pass", "fix", "invalid"] as const), "verdict must be pass, fix or invalid"],
					[oneOf(v.cvReliability, CV_RELIABILITY), "cvReliability must be high, medium, low or unknown"],
					[oneOf(v.recommendation, ["submit", "hold"] as const), "recommendation must be submit or hold"],
					[v.cv === undefined || isNum(v.cv), "cv must be a number"],
					[v.cvDelta === undefined || isNum(v.cvDelta), "cvDelta must be a number"],
					[v.issues === undefined || strList(v.issues), "issues must be a list of text"],
					[v.verdict !== "fix" || someText(v.issues), "issues (what exactly to fix) are required for fix"],
				]);
			}
			return need(v, [
				summary,
				[oneOf(v.verdict, ["pass", "fail"] as const), "verdict must be pass or fail"],
				[v.fixable === undefined || typeof v.fixable === "boolean", "fixable must be true or false"],
				[v.issues === undefined || strList(v.issues), "issues must be a list of text"],
			]);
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
				[v.file === undefined || typeof v.file === "string", "file must be text"],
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
			return need(v, [summary, [typeof v.important === "boolean", "important must be true or false"], [v.deadline === undefined || isIso(v.deadline), "deadline must be an ISO date-time"], [v.handledRequests === undefined || strList(v.handledRequests), "handledRequests must be a list of ids"]]);
	}
}
