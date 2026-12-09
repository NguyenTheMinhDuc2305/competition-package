/**
 * Rounds and experiments of the loop, as plain data helpers: which experiments are finished, the
 * tables the workflow builds from recorded facts for the agents (last round's experiments, the
 * CV–LB history) and for /run status. No model writes these numbers. No Pi imports.
 */
import type { Competition, EvaluationState, ExperimentInfo, ExperimentStatus, RoundInfo, RunState } from "../engine/types.ts";
import type { ProgressEntry } from "./progress.ts";

/** An experiment in one of these states needs nothing more: the round ends when all are. */
export const TERMINAL: ReadonlySet<ExperimentStatus> = new Set(["scored", "closed", "skipped"]);

const num = (n: number | undefined) => (n === undefined ? "" : Math.abs(n) >= 1000 || Number.isInteger(n) ? String(n) : n.toPrecision(5).replace(/\.?0+$/, ""));
const cell = (text: string | undefined) => (text ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim().slice(0, 160);

/** Markdown table of a round's experiments (proposal, status, CV, LB, rank, why it was closed). */
export function experimentsTable(info: RoundInfo): string[] {
	if (info.experiments.length === 0) return [];
	return [
		"| # | Proposal | Location | Status | CV | LB | Rank | Closed/skipped because |",
		"|---|---|---|---|---|---|---|---|",
		...info.experiments.map((e) => `| e${e.exp} | ${cell(e.proposal)} | ${cell(e.location)} | ${e.status} | ${num(e.cv)} | ${num(e.lb)} | ${e.rank ?? ""} | ${cell(e.reason)} |`),
	];
}

/** The most recent finished rounds of the new loop (newest last). */
export function lastRounds(state: RunState, before: number, count = 2): RoundInfo[] {
	return (state.rounds ?? []).filter((r) => r.round < before && r.experiments.length > 0).slice(-count);
}

/** Every scored submission with its CV: what the reviewer judges CV reliability from. */
export function cvLbTable(entries: readonly ProgressEntry[], limit = 40): string[] {
	if (entries.length === 0) return [];
	const shown = entries.slice(-limit);
	return [
		...(entries.length > shown.length ? [`(the ${shown.length} most recent of ${entries.length} scored submissions)`] : []),
		"| Round | Proposal | CV | LB | Rank |",
		"|---|---|---|---|---|",
		...shown.map((e) => `| ${e.round}${e.exp !== undefined ? `.e${e.exp}` : ""} | ${cell(e.proposal)} | ${num(e.cv)} | ${num(e.lb)} | ${e.rank ?? ""} |`),
	];
}

/**
 * Best CV recorded so far (scored submissions, experiments, the evaluation baseline), by the metric's
 * direction. `except`: the experiment being judged (its own CV is not "the best so far").
 */
export function bestCv(state: RunState, entries: readonly ProgressEntry[], except?: { round: number; exp: number }): { cv: number; from: string } | undefined {
	const self = (round: number, exp: number | undefined) => except !== undefined && except.round === round && except.exp === exp;
	const better = (a: number, b: number) => (state.competition.metricDirection === "min" ? a < b : a > b);
	const all: { cv: number; from: string }[] = [
		...entries.filter((e) => e.cv !== undefined && !self(e.round, e.exp)).map((e) => ({ cv: e.cv!, from: `${e.proposal ?? "submission"} (round ${e.round})` })),
		...(state.rounds ?? []).flatMap((r) => r.experiments.filter((e) => e.cv !== undefined && !self(r.round, e.exp)).map((e) => ({ cv: e.cv!, from: `${e.proposal} (round ${r.round}, e${e.exp})` }))),
		...(state.evaluation?.baselineCv !== undefined ? [{ cv: state.evaluation.baselineCv, from: "the evaluation baseline" }] : []),
	];
	return all.reduce<{ cv: number; from: string } | undefined>((best, x) => (!best || better(x.cv, best.cv) ? x : best), undefined);
}

/** One line for /run status and the agents: the evaluation mode and what it means. */
export function evaluationLine(evaluation: EvaluationState | undefined): string {
	const e = evaluation;
	const rebuild = e?.rebuild ? " · rebuild requested: built again at the start of the next round" : "";
	if (!e || e.mode === "unknown") return `unknown (no shared validation yet: it is built at the start of the next round)${e?.rebuild && e.mode !== "unknown" ? rebuild : ""}`;
	if (e.mode === "unavailable") return `unavailable (${cell(e.reason) || "no reason recorded"}): reviews judge each experiment on its own validation${rebuild}`;
	return `ready — ${cell(e.scheme)}; scoring command: \`${cell(e.command)}\`${e.baselineCv !== undefined ? `; baseline CV ${num(e.baselineCv)}` : ""}${rebuild}`;
}

/** "e1 proposal04 scored LB 0.81 · e2 proposal05 running · e3 proposal07 queued" */
export function experimentsLine(info: RoundInfo): string {
	return info.experiments
		.map((e: ExperimentInfo) => `e${e.exp} ${e.proposal} (${e.location}) ${e.status}${e.lb !== undefined ? ` LB ${num(e.lb)}` : e.cv !== undefined ? ` CV ${num(e.cv)}` : ""}${e.reason && TERMINAL.has(e.status) && e.status !== "scored" ? `: ${cell(e.reason).slice(0, 60)}` : ""}`)
		.join(" · ");
}

/** Submission idempotency key: unique per competition, round, experiment and attempt. */
export function submissionKey(competition: Competition, round: number, exp: number | undefined, attempt: unknown): string {
	const name = competition.slug ?? competition.name.replace(/[^\w-]+/g, "-");
	return `${name}-r${round}${exp !== undefined ? `-e${exp}` : ""}-a${String(attempt)}`;
}
