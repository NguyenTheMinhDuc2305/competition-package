/**
 * docs/Progress.md: our rank and score over time, from the scores the workflow recorded
 * (.pi/competition/progress.json). Charts are SVG files written by code (docs/assets/), so the
 * numbers are exactly the recorded ones and no plotting library is needed. No Pi imports.
 */
import { join } from "node:path";
import { readJson, writeFileAtomic } from "../engine/store.ts";
import type { Competition } from "../engine/types.ts";

export interface ProgressEntry {
	at: string;
	round: number;
	/** Experiment of the round (rounds of the round loop). */
	exp?: number;
	proposal?: string;
	cv?: number;
	lb: number;
	rank?: number;
	top1?: number;
	key?: string;
}

export function readProgress(path: string): ProgressEntry[] {
	return readJson<ProgressEntry[]>(path) ?? [];
}

export function appendProgress(path: string, entry: ProgressEntry): ProgressEntry[] {
	const all = readProgress(path).filter((e) => !entry.key || e.key !== entry.key);
	all.push(entry);
	writeFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`);
	return all;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n: number) => (Math.abs(n) >= 1000 || Number.isInteger(n) ? String(n) : n.toPrecision(5).replace(/\.?0+$/, ""));

interface Series {
	name: string;
	color: string;
	values: (number | undefined)[];
	dashed?: boolean;
}

/** A simple line chart; x is the submission index, labelled with dates. */
export function lineChart(title: string, labels: string[], series: Series[], options: { invert?: boolean; yLabel: string }): string {
	const W = 760;
	const H = 360;
	const L = 70;
	const R = 20;
	const T = 40;
	const B = 70;
	const all = series.flatMap((s) => s.values.filter((v): v is number => v !== undefined));
	let lo = all.length ? Math.min(...all) : 0;
	let hi = all.length ? Math.max(...all) : 1;
	if (lo === hi) {
		lo -= Math.abs(lo) * 0.05 || 1;
		hi += Math.abs(hi) * 0.05 || 1;
	}
	const pad = (hi - lo) * 0.08;
	lo -= pad;
	hi += pad;
	const n = Math.max(labels.length, 1);
	const x = (i: number) => L + (n === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
	const y = (v: number) => {
		const t = (v - lo) / (hi - lo);
		return T + (options.invert ? t : 1 - t) * (H - T - B);
	};
	const out = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="sans-serif" font-size="12">`,
		`<rect width="${W}" height="${H}" fill="white"/>`,
		`<text x="${W / 2}" y="22" text-anchor="middle" font-size="15" font-weight="bold">${esc(title)}</text>`,
	];
	for (let k = 0; k <= 4; k++) {
		const v = lo + ((hi - lo) * k) / 4;
		const yy = y(v);
		out.push(`<line x1="${L}" x2="${W - R}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="#e5e5e5"/>`, `<text x="${L - 6}" y="${(yy + 4).toFixed(1)}" text-anchor="end" fill="#555">${esc(fmt(Number(v.toPrecision(4))))}</text>`);
	}
	out.push(`<text x="16" y="${(T + H - B) / 2}" transform="rotate(-90 16 ${(T + H - B) / 2})" text-anchor="middle" fill="#333">${esc(options.yLabel)}</text>`);
	const step = Math.max(1, Math.ceil(labels.length / 10));
	labels.forEach((label, i) => {
		if (i % step === 0 || i === labels.length - 1) out.push(`<text x="${x(i).toFixed(1)}" y="${H - B + 18}" text-anchor="end" transform="rotate(-35 ${x(i).toFixed(1)} ${H - B + 18})" fill="#555">${esc(label)}</text>`);
	});
	series.forEach((s, si) => {
		const pts = s.values.map((v, i) => (v === undefined ? undefined : [x(i), y(v)] as const)).filter((p): p is readonly [number, number] => p !== undefined);
		if (pts.length > 1) out.push(`<polyline fill="none" stroke="${s.color}" stroke-width="2"${s.dashed ? ' stroke-dasharray="6 4"' : ""} points="${pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ")}"/>`);
		for (const [a, b] of pts) out.push(`<circle cx="${a.toFixed(1)}" cy="${b.toFixed(1)}" r="3.5" fill="${s.color}"/>`);
		out.push(`<rect x="${L + si * 150}" y="${H - 18}" width="12" height="3" fill="${s.color}"/>`, `<text x="${L + si * 150 + 18}" y="${H - 13}" fill="#333">${esc(s.name)}</text>`);
	});
	out.push("</svg>");
	return `${out.join("\n")}\n`;
}

/** Write docs/Progress.md and its charts. */
export function writeProgressDocs(projectDir: string, competition: Competition, entries: ProgressEntry[], now = new Date()): string {
	const docs = join(projectDir, "docs");
	const labels = entries.map((e) => e.at.slice(0, 16).replace("T", " "));
	const hasRank = entries.some((e) => e.rank !== undefined);
	if (hasRank) {
		writeFileAtomic(join(docs, "assets", "progress-rank.svg"), lineChart(`Leaderboard rank — ${competition.name}`, labels, [{ name: "our rank", color: "#d62728", values: entries.map((e) => e.rank) }], { invert: true, yLabel: "rank (1 = top)" }));
	}
	const scoreSeries: Series[] = [
		{ name: "public LB", color: "#1f77b4", values: entries.map((e) => e.lb) },
		{ name: "CV", color: "#2ca02c", values: entries.map((e) => e.cv), dashed: true },
		{ name: "rank-1 score", color: "#ff7f0e", values: entries.map((e) => e.top1), dashed: true },
	].filter((s) => s.values.some((v) => v !== undefined));
	writeFileAtomic(
		join(docs, "assets", "progress-score.svg"),
		lineChart(`Score — ${competition.name}${competition.metricName ? ` (${competition.metricName}, ${competition.metricDirection === "min" ? "lower" : "higher"} is better)` : ""}`, labels, scoreSeries, { invert: competition.metricDirection === "min", yLabel: competition.metricName ?? "score" }),
	);

	const latest = entries.at(-1);
	const better = (a: number, b: number) => (competition.metricDirection === "min" ? a < b : a > b);
	const best = entries.reduce<ProgressEntry | undefined>((acc, e) => (!acc || better(e.lb, acc.lb) ? e : acc), undefined);
	const gap = latest?.top1 !== undefined ? Math.abs(latest.top1 - latest.lb) : undefined;
	const lines = [
		`# Progress — ${competition.name}`,
		"",
		"> Generated by the competition workflow from recorded results; edits are overwritten.",
		`> Updated ${now.toISOString()}. **Goal: rank 1.**`,
		"",
		latest
			? `Latest: LB **${fmt(latest.lb)}**${latest.rank !== undefined ? `, rank **${latest.rank}**` : ""}${latest.top1 !== undefined ? `, rank-1 score ${fmt(latest.top1)} (gap ${fmt(Number(gap!.toPrecision(4)))})` : ""}. Best LB: ${best ? `${fmt(best.lb)} (round ${best.round}${best.proposal ? `, ${best.proposal}` : ""})` : "-"}.`
			: "No scored submission yet.",
		"",
		...(hasRank ? ["## Rank", "", "![rank](assets/progress-rank.svg)", ""] : []),
		"## Score",
		"",
		"![score](assets/progress-score.svg)",
		"",
		"## Submissions",
		"",
		"| Date | Round | Proposal | CV | LB | Rank | Rank-1 score | Gap |",
		"|---|---|---|---|---|---|---|---|",
		...entries.map((e) => `| ${e.at.slice(0, 16).replace("T", " ")} | ${e.round} | ${e.proposal ?? ""} | ${e.cv !== undefined ? fmt(e.cv) : ""} | ${fmt(e.lb)} | ${e.rank ?? ""} | ${e.top1 !== undefined ? fmt(e.top1) : ""} | ${e.top1 !== undefined ? fmt(Number(Math.abs(e.top1 - e.lb).toPrecision(4))) : ""} |`),
		"",
	];
	const path = join(docs, "Progress.md");
	writeFileAtomic(path, lines.join("\n"));
	return path;
}
