/**
 * Reports for the main chat: trainings (start, progress, end), submissions and scores, and the
 * deadline notice. Written by code from the step, its check and what the checker saw (no model,
 * no tokens). The extension posts them as custom messages of type
 * REPORT_TYPE, which are shown but kept out of the model's context. No Pi imports.
 */
import type { CheckOutcome } from "../engine/checkers.ts";
import type { CheckSpec, Step } from "../engine/types.ts";
import { clock, elapsed } from "./live.ts";

export const REPORT_TYPE = "competition-report";

export type ReportKind = "start" | "progress" | "final" | "submission" | "score" | "deadline";

export interface ReportMeta {
	kind: ReportKind;
	step: string;
	round: number;
	status?: "launched" | "running" | "complete" | "failed" | "unknown" | "submitted" | "deferred" | "scored" | "no-score" | "notice";
	/** Deadline notice: the deadline it is about. */
	deadline?: string;
	nextCheckAt?: string;
}

/** How a check finds the job: "kaggle-kernel me/r1 (key kaggle_training_token1)". Never a key. */
export function describeCheck(check: CheckSpec): string {
	switch (check.kind) {
		case "kaggle-kernel":
			return `kaggle-kernel ${check.slug}${check.token ? ` (key ${check.token})` : ""}`;
		case "kaggle-submission":
			return `kaggle-submission ${check.competition} · ${check.key}`;
		case "ssh-file":
			return `ssh-file ${check.host}:${check.done}${check.failed ? ` (failed: ${check.failed})` : ""}`;
		case "command":
			return `command \`${check.command.length > 120 ? `${check.command.slice(0, 117)}…` : check.command}\``;
		default:
			return check.kind;
	}
}

/** "every 10m", "every 1h00m". */
export function every(sec: number): string {
	return `every ${elapsed(sec * 1000)}`;
}

const header = (icon: string, title: string, step: Step, competition: string) => `${icon} ${title} · ${step.key} · ${competition}`;

export function startReport(step: Step, competition: string, now: number): string {
	const w = step.wait!;
	const r = step.result ?? {};
	const lines = [header("🚀", "Training started", step, competition)];
	const what = [
		typeof step.input.proposal === "string" ? `proposal ${step.input.proposal}` : "",
		typeof r.location === "string" ? `on ${r.location}` : typeof step.input.location === "string" ? `on ${step.input.location}` : "",
		typeof step.input.attempt === "number" && step.input.attempt > 1 ? `attempt ${step.input.attempt}` : "",
	].filter(Boolean);
	if (what.length) lines.push(what.join(" · "));
	if (typeof r.summary === "string" && r.summary.trim()) lines.push(r.summary.replace(/\s+/g, " ").slice(0, 200));
	lines.push(`check: ${describeCheck(w.check)} · ${every(w.checkEverySec)}`);
	lines.push(`next check ${clock(w.nextCheckAt)}${w.deadline ? ` · deadline ${w.deadline.slice(0, 16).replace("T", " ")}` : ""} · started ${clock(now)}`);
	return lines.join("\n");
}

/** The checker's own lines: a command check's report, else what the built-in checker saw. */
export function checkerLines(check: CheckSpec, outcome: CheckOutcome): string[] {
	if ("report" in outcome && outcome.report) return outcome.report.split("\n");
	const detail = outcome.detail?.replace(/\s+$/g, "");
	switch (check.kind) {
		case "kaggle-kernel":
			return detail ? [`kaggle: ${detail.split(/\r?\n/).at(-1)!.slice(0, 200)}`] : [];
		case "ssh-file":
			return [
				outcome.state === "complete"
					? `${check.host}: ${check.done} exists`
					: outcome.state === "failed"
						? `${check.host}: ${check.failed ?? "failure marker"} exists`
						: outcome.state === "running"
							? `${check.host}: ${check.done} not there yet`
							: `${check.host}: ${(detail ?? "").slice(0, 200)}`,
			];
		default:
			return detail ? [detail.slice(0, 300)] : [];
	}
}

export function progressReport(step: Step, competition: string, outcome: CheckOutcome, now: number): string {
	const w = step.wait!;
	const since = w.launchedAt ?? step.startedAt;
	const final = outcome.state === "complete" || outcome.state === "failed";
	const icon = outcome.state === "complete" ? "✅" : outcome.state === "failed" ? "❌" : outcome.state === "unknown" ? "❔" : "⏳";
	const title = outcome.state === "complete" ? "Training finished" : outcome.state === "failed" ? "Training FAILED" : "Training progress";
	const lines = [header(icon, title, step, competition)];
	lines.push(
		[
			`status ${outcome.state}`,
			since ? `${final ? "ran" : "running for"} ${elapsed(now - Date.parse(since))}` : "",
			final ? (outcome.state === "failed" ? "next: collect the logs, then a fix" : "next: collect the results") : `next check ${clock(w.nextCheckAt)}`,
		]
			.filter(Boolean)
			.join(" · "),
	);
	lines.push(...checkerLines(w.check, outcome));
	return lines.join("\n");
}

/** Local date and time, "2026-12-06 07:00" (or only "07:00" when it is today). */
export function localTime(time: string | number, now?: number): string {
	const d = new Date(time);
	if (Number.isNaN(d.getTime())) return "?";
	const p = (n: number) => String(n).padStart(2, "0");
	const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
	const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
	return now !== undefined && new Date(now).toDateString() === d.toDateString() ? hm : `${day} ${hm}`;
}

/** "4d 21h", "9h 05m", "12m" — time left to a deadline. */
export function timeLeft(ms: number): string {
	const m = Math.max(0, Math.floor(ms / 60_000));
	const d = Math.floor(m / 1440);
	const h = Math.floor((m % 1440) / 60);
	return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

const num = (n: number) => (Math.abs(n) >= 1000 || Number.isInteger(n) ? String(n) : n.toPrecision(5).replace(/\.?0+$/, ""));
const signed = (n: number) => `${n > 0 ? "+" : ""}${num(Number(n.toPrecision(4)))}`;
const one = (text: unknown, max = 200) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const what = (step: Step) => [typeof step.input.proposal === "string" ? `proposal ${step.input.proposal}` : "", typeof step.input.key === "string" ? `key ${step.input.key}` : ""].filter(Boolean).join(" · ");

/** A submission was made: how and when its score is looked for. */
export function submittedReport(step: Step, competition: string, o: { summary?: string; file?: string; check: CheckSpec; everySec: number; firstAt: string; maxHours: number; next: string; now: number }): string {
	const code = o.check.kind !== "agent" && o.check.kind !== "time";
	return [
		header("📤", "Submitted", step, competition),
		`${what(step)}${o.file ? ` · ${one(o.file, 120)}` : ""}`,
		...(o.summary ? [one(o.summary)] : []),
		`score check: ${code ? `${describeCheck(o.check)} (no model)` : "the submitter looks (no code check was given)"} · ${every(o.everySec)} · first at ${localTime(o.firstAt, o.now)} · asks you after ${o.maxHours}h without a score`,
		o.next,
	].join("\n");
}

/** A submission could not be made today: when it is tried again. */
export function deferredReport(step: Step, competition: string, o: { summary?: string; count: number; wakeAt?: string; asked: boolean; next: string; now: number }): string {
	return [
		header("⏸", "Submission deferred", step, competition),
		what(step),
		`daily submission limit reached${o.count > 1 ? ` (${o.count} times in a row)` : ""}${o.summary ? `: ${one(o.summary)}` : ""}`,
		o.asked || !o.wakeAt ? `nothing was uploaded; it is not tried again by itself: /run retry ${step.key} (same key) or /run skip ${step.key} <reason>` : `nothing was uploaded; it is submitted after ${localTime(o.wakeAt, o.now)} with the same key`,
		o.next,
	].join("\n");
}

/** The score of a submission arrived. */
export function scoreReport(
	step: Step,
	competition: string,
	o: { lb: number; rank?: number; top1?: number; cv?: number; cvDelta?: number; previousBest?: { lb: number; round: number }; better: boolean; next: string },
): string {
	const gap = o.top1 !== undefined ? ` · rank-1 score ${num(o.top1)} (gap ${num(Number(Math.abs(o.top1 - o.lb).toPrecision(4)))})` : "";
	return [
		header("🏁", "Score", step, competition),
		what(step),
		`LB ${num(o.lb)}${o.rank !== undefined ? ` · rank ${o.rank}` : ""}${gap}`,
		o.previousBest ? `previous best LB ${num(o.previousBest.lb)} (round ${o.previousBest.round}): ${signed(o.lb - o.previousBest.lb)} — ${o.better ? "new best" : "not better"}` : "first scored submission — new best",
		o.cv !== undefined ? `CV ${num(o.cv)}${o.cvDelta !== undefined ? ` (${signed(o.cvDelta)} vs the best earlier CV)` : ""} · LB − CV ${signed(o.lb - o.cv)}` : "CV not recorded",
		o.next,
	].join("\n");
}

/** Waiting for a score was given up (the user decides). */
export function noScoreReport(step: Step, competition: string, o: { waited: string; maxHours: number; detail: string; code: boolean }): string {
	return [
		header("❔", "No score yet", step, competition),
		what(step),
		`no score after ${o.waited} (scoreCheckMaxHours ${o.maxHours})${o.detail ? `: ${one(o.detail)}` : ""}`,
		`the workflow has stopped looking; this experiment stays open until you decide:${o.code ? ` /run recheck ${step.key} keeps watching,` : ""} /run retry ${step.key} asks the submitter again`,
	].join("\n");
}

/** The platform rejected the submission, or scoring failed. */
export function scoreFailedReport(step: Step, competition: string, o: { summary?: string; next: string }): string {
	return [header("❌", "Submission failed", step, competition), what(step), one(o.summary ?? "the platform reported a failed submission", 300), o.next].join("\n");
}

/** The deadline notice: facts first, then the choices with their exact commands. */
export function deadlineNoticeReport(o: {
	competition: string;
	deadline: string;
	now: number;
	noticeDays: number;
	finalPhaseHours: number;
	best?: string;
	submissions?: string;
	experiments?: string;
	decision?: { choice: string; at: string };
}): string {
	return [
		`⏰ Deadline in ${timeLeft(Date.parse(o.deadline) - o.now)} · ${o.competition}`,
		`final deadline: ${localTime(o.deadline)} (local time) · this notice comes ${o.noticeDays} day${o.noticeDays === 1 ? "" : "s"} before it (deadlineNoticeDays)`,
		o.best ?? "no scored submission yet",
		...(o.submissions ? [o.submissions] : []),
		o.experiments ?? "no experiment in progress or queued",
		o.decision
			? `your decision: /run deadline ${o.decision.choice} (${localTime(o.decision.at, o.now)}). You can still change it:`
			: "The workflow finishes what is in progress (the experiment being worked on, launched trainings, score checks, deferred submissions) and starts NO new experiment and NO new round until you decide:",
		`  /run deadline continue   keep running rounds as before (the final phase still starts ${o.finalPhaseHours}h before the deadline)`,
		"  /run deadline final      switch to the final phase now: choose and secure the final submissions",
		"  /run deadline stop       stop the workflow after collecting and cleaning up what is launched",
	].join("\n");
}

/** The report builders the engine uses (tests replace them to inject a failing builder). */
export const reportFormat = { start: startReport, progress: progressReport, submitted: submittedReport, deferred: deferredReport, score: scoreReport, noScore: noScoreReport, scoreFailed: scoreFailedReport, deadline: deadlineNoticeReport };

/** Messages for the model without the reports (they are for the user only). */
export function withoutReports<T>(messages: readonly T[]): T[] | undefined {
	const kept = messages.filter((m) => {
		const x = m as { role?: unknown; customType?: unknown };
		return !(x.role === "custom" && x.customType === REPORT_TYPE);
	});
	return kept.length === messages.length ? undefined : kept;
}
