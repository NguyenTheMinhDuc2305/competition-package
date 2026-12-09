/**
 * The live progress panel shown above the editor while a workflow step's agent works: step, agent,
 * elapsed time, model/account, its latest actions, and usage. Built from the progress the subagent
 * package reports (its RunView). Plain text lines. No Pi imports.
 */

/** The parts of custom-pi-subagent-package's RunView the panel uses (all optional: older versions send less). */
export interface LiveView {
	status?: string;
	model?: string;
	thinking?: string;
	pool?: string;
	switches?: string[];
	priorMessages?: number;
	items?: ({ kind: "tool"; name?: string; summary?: string } | { kind: "text"; text?: string })[];
	usage?: { turns?: number; input?: number; output?: number; cacheRead?: number; cost?: number };
	error?: string;
}

export interface LiveStep {
	key: string;
	agent: string;
	round: number;
	/** What the step is for, one line. */
	title: string;
}

export const MAX_ACTIONS = 6;
const WIDTH = 110;

export function elapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : m > 0 ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

/** Local time as HH:MM (24-hour), whatever the system locale. */
export function clock(time: string | number | undefined): string {
	if (time === undefined) return "?";
	const d = new Date(time);
	return Number.isNaN(d.getTime()) ? "?" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const tokens = (n = 0) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** One line, at most `max` characters; the leading indentation is kept. */
const cut = (text: string, max = WIDTH) => {
	const indent = /^ */.exec(text)![0];
	const one = indent + text.slice(indent.length).replace(/\s+/g, " ").trim();
	return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
};

/** One line per step kind, so the panel says what the agent is doing it for. */
export const STEP_TITLES: Record<string, string> = {
	scout: "reading the competition, downloading and processing the data",
	"adopt-scout": "documenting the existing work and the competition",
	"adopt-research": "rebuilding the proposals from past experiments",
	validation: "building the shared evaluation standard (validation split, scoring command)",
	"validation-review": "verifying the evaluation standard",
	research: "proposing directions (debate)",
	critic: "challenging the proposals (Codex debate)",
	agy: "removed reviewer (legacy history only)",
	plan: "ordering the round's experiments and where to train",
	solve: "implementing the experiment",
	train: "launching training",
	collect: "downloading and checking the results, cleaning up",
	cleanup: "cleaning up remote resources",
	review: "reviewing the results",
	submit: "submitting",
	report: "reading the score and rank",
	discussions: "reading the discussions (once per round)",
};

export function renderLive(step: LiveStep, view: LiveView | undefined, startedAt: number, now: number): string[] {
	const head = `🏁 ${step.key} · ${step.agent} · ${elapsed(now - startedAt)} — ${step.title}`;
	if (!view) return [cut(head), "   starting the agent…"];
	const lines = [cut(head)];
	const model = view.model ? `${view.model}${view.thinking && view.thinking !== "off" ? `:${view.thinking}` : ""}` : undefined;
	const facts = [
		model,
		view.pool ? `pool ${view.pool}` : undefined,
		view.priorMessages ? `continues its session (${view.priorMessages} msgs)` : view.status === "running" ? "new session" : undefined,
	].filter(Boolean);
	if (facts.length) lines.push(cut(`   ${facts.join(" · ")}`));
	for (const s of view.switches ?? []) lines.push(cut(`   ⇄ ${s}`));

	const items = view.items ?? [];
	const tools = items.filter((i): i is { kind: "tool"; name?: string; summary?: string } => i.kind === "tool");
	const shown = tools.slice(-MAX_ACTIONS);
	if (tools.length > shown.length) lines.push(`   … ${tools.length - shown.length} earlier action(s)`);
	shown.forEach((t, i) => lines.push(cut(`   ${i === shown.length - 1 && items.at(-1)?.kind === "tool" ? "▸" : "✓"} ${t.summary || t.name || "tool"}`)));
	const last = items.at(-1);
	if (last?.kind === "text" && last.text?.trim()) lines.push(cut(`   💬 ${last.text}`));

	const u = view.usage;
	if (u && (u.turns || u.input || u.output)) {
		lines.push(`   turns ${u.turns ?? 0} · in ${tokens(u.input)} · out ${tokens(u.output)}${u.cacheRead ? ` · cache ${tokens(u.cacheRead)}` : ""}${u.cost ? ` · $${u.cost.toFixed(2)}` : ""}`);
	}
	if (view.error) lines.push(cut(`   ⚠ ${view.error}`));
	return lines;
}
