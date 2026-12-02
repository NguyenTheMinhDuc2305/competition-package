/**
 * Detect work already done in a repository before the workflow was added (adopting a running
 * competition). Plain code, no LLM: it only lists evidence. Reading and interpreting that evidence
 * (writing docs/, rebuilding proposals) is the job of the agents in the adopt step.
 * No Pi imports.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

export interface Inventory {
	scannedAt: string;
	/** Files that look like experiment/training code. */
	code: string[];
	/** Notes from earlier work (e.g. the v0.1 prompts' COMPETITION.md and PLAN.md). */
	notes: string[];
	/** Files already in the shared docs folder. */
	docs: string[];
	/** Weights and model artefacts. */
	weights: string[];
	/** Submission files. */
	submissions: string[];
	/** Local experiment-tracking folders (wandb/, mlruns/). */
	tracking: string[];
	git?: { commits: number; firstCommit?: string; lastCommit?: string };
	/** True when the scan stopped at its limit; the lists are then incomplete. */
	truncated: boolean;
}

const SKIP_DIRS = new Set([".git", ".pi", "node_modules", ".venv", "venv", "env", "__pycache__", ".ipynb_checkpoints", ".mypy_cache", ".pytest_cache", ".tox", "site-packages"]);
const TRACKING_DIRS = new Set(["wandb", "mlruns"]);
const CODE_EXT = new Set([".py", ".ipynb", ".r", ".jl", ".sh", ".scala"]);
const WEIGHT_EXT = new Set([".pt", ".pth", ".ckpt", ".safetensors", ".bin", ".h5", ".keras", ".onnx", ".pkl", ".joblib", ".cbm", ".lgb", ".xgb"]);
const NOTE_NAMES = new Set(["competition.md", "plan.md", "notes.md", "experiments.md", "results.md", "log.md", "todo.md"]);
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 6;
const MAX_LISTED = 200;

const isSubmission = (name: string) => /submission/i.test(name) && /\.(csv|zip|json|parquet|txt)$/i.test(name);

function gitInfo(dir: string): Inventory["git"] {
	if (!existsSync(join(dir, ".git"))) return undefined;
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
	try {
		const commits = Number(git("rev-list", "--count", "HEAD"));
		if (!Number.isFinite(commits) || commits === 0) return undefined;
		const dates = git("log", "--format=%cI", "--reverse").split(/\r?\n/).filter(Boolean);
		return { commits, firstCommit: dates[0], lastCommit: dates.at(-1) };
	} catch {
		return undefined; // not a git repository, no commits, or git missing
	}
}

/** Walk the repository (bounded) and collect evidence of earlier work. */
export function scanProject(dir: string, now = new Date()): Inventory {
	const inv: Inventory = { scannedAt: now.toISOString(), code: [], notes: [], docs: [], weights: [], submissions: [], tracking: [], truncated: false };
	let seen = 0;
	const push = (list: string[], path: string) => {
		if (list.length < MAX_LISTED) list.push(relative(dir, path).replace(/\\/g, "/"));
		else inv.truncated = true;
	};
	const walk = (current: string, depth: number) => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (++seen > MAX_ENTRIES) {
				inv.truncated = true;
				return;
			}
			const path = join(current, e.name);
			if (e.isDirectory()) {
				if (TRACKING_DIRS.has(e.name)) push(inv.tracking, path);
				else if (!SKIP_DIRS.has(e.name) && depth < MAX_DEPTH) walk(path, depth + 1);
				continue;
			}
			if (!e.isFile()) continue;
			const rel = relative(dir, path).replace(/\\/g, "/");
			const lower = e.name.toLowerCase();
			const ext = extname(lower);
			if (rel.startsWith("docs/")) push(inv.docs, path);
			else if (isSubmission(e.name)) push(inv.submissions, path);
			else if (WEIGHT_EXT.has(ext)) push(inv.weights, path);
			else if (CODE_EXT.has(ext)) push(inv.code, path);
			else if (depth <= 1 && NOTE_NAMES.has(lower)) push(inv.notes, path);
		}
	};
	if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir, 0);
	const git = gitInfo(dir);
	if (git) inv.git = git;
	return inv;
}

/** Whether the repository shows earlier competition work worth adopting. A bare README or an empty repo does not. */
export function hasEarlierWork(inv: Inventory): boolean {
	return inv.code.length + inv.notes.length + inv.docs.length + inv.weights.length + inv.submissions.length + inv.tracking.length > 0;
}

export function formatInventory(inv: Inventory): string {
	const count = (label: string, list: string[]) => (list.length > 0 ? [`  ${label}: ${list.length}${list.length <= 3 ? ` (${list.join(", ")})` : ` (e.g. ${list.slice(0, 3).join(", ")})`}`] : []);
	return [
		...count("code/notebooks", inv.code),
		...count("notes", inv.notes),
		...count("existing docs/", inv.docs),
		...count("weights", inv.weights),
		...count("submission files", inv.submissions),
		...count("tracking folders", inv.tracking),
		...(inv.git ? [`  git: ${inv.git.commits} commit(s), last ${inv.git.lastCommit ?? "?"}`] : []),
		...(inv.truncated ? ["  (scan limit reached; lists are incomplete)"] : []),
	].join("\n");
}
