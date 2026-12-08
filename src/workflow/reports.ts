/**
 * Training reports for the main chat: written by code from the step, its check and what the
 * checker saw (no model, no tokens). The extension posts them as custom messages of type
 * REPORT_TYPE, which are shown but kept out of the model's context. No Pi imports.
 */
import type { CheckOutcome } from "../engine/checkers.ts";
import type { CheckSpec, Step } from "../engine/types.ts";
import { clock, elapsed } from "./live.ts";

export const REPORT_TYPE = "competition-report";

export type ReportKind = "start" | "progress" | "final";

export interface ReportMeta {
	kind: ReportKind;
	step: string;
	round: number;
	status?: "launched" | "running" | "complete" | "failed" | "unknown";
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

/** The report builders the engine uses (tests replace them to inject a failing builder). */
export const reportFormat = { start: startReport, progress: progressReport };

/** Messages for the model without the reports (they are for the user only). */
export function withoutReports<T>(messages: readonly T[]): T[] | undefined {
	const kept = messages.filter((m) => {
		const x = m as { role?: unknown; customType?: unknown };
		return !(x.role === "custom" && x.customType === REPORT_TYPE);
	});
	return kept.length === messages.length ? undefined : kept;
}
