/**
 * Numbers the workflow engine needs, in .pi/competition/workflow.json (written with defaults by
 * /run start; edit freely). Resource limits stay in resources.md, in words, for the planner.
 * No Pi imports.
 */
import { existsSync } from "node:fs";
import { readJson, writeFileAtomic } from "../engine/store.ts";

export interface WorkflowConfig {
	/** Researcher → critic debate turns (default 2), snapshotted at debate start. */
	debateTurns: number;
	/** Runnable proposals each round's debate must end with, and experiments the planner orders (default 3). */
	proposalsPerRound: number;
	/** Rounds without a better leaderboard score before new research is forced, then before stopping. */
	noImprovementRounds: number;
	/** Automatic retries of a step whose agent failed or wrote no valid result. */
	maxStepRetries: number;
	/** Extra solve attempts of an experiment after a failed training or a review asking for a fix (also: rebuilds of a rejected evaluation standard). */
	maxFixAttempts: number;
	/** Total hours a training step may wait for busy resources (trainer status blocked) before asking the user. */
	maxResourceWaitHours: number;
	/** Minutes between two checks of a submission's score (a code check when there is one, else the submitter). */
	scoreCheckMinutes: number;
	/** Hours of waiting for a score before the step asks the user. */
	scoreCheckMaxHours: number;
	/** Days before the final deadline when the user is told and asked how to go on (0 = never). */
	deadlineNoticeDays: number;
	/** Stop when our rank is 1. */
	stopAtRank1: boolean;
	/** Hours before the deadline when the planner switches to choosing final submissions. */
	finalPhaseHours: number;
	/** Default interval for checks agents do not specify. */
	defaultCheckEverySec: number;
	/** Consecutive inconclusive checks (network, CLI errors) before asking the user. */
	maxCheckErrors: number;
	/**
	 * Training progress reports in the main chat: at most one per this many seconds; undefined =
	 * at every check; "off" = no progress reports (start and final reports are always posted).
	 * `reportEverySec` in workflow.json (absent or null = every check); set with /run report-every.
	 */
	reportEverySec?: number | "off";
}

export const REPORT_EVERY_MIN_SEC = 60;
export const REPORT_EVERY_MAX_SEC = 7 * 24 * 3600;

export const DEFAULT_CONFIG: WorkflowConfig = {
	debateTurns: 2,
	proposalsPerRound: 3,
	noImprovementRounds: 3,
	maxStepRetries: 2,
	maxFixAttempts: 2,
	maxResourceWaitHours: 12,
	scoreCheckMinutes: 30,
	scoreCheckMaxHours: 24,
	deadlineNoticeDays: 5,
	stopAtRank1: true,
	finalPhaseHours: 48,
	defaultCheckEverySec: 900,
	maxCheckErrors: 6,
};

const LIMITS: Record<Exclude<keyof WorkflowConfig, "reportEverySec">, [number, number] | "boolean"> = {
	debateTurns: [1, 6],
	proposalsPerRound: [1, 10],
	noImprovementRounds: [1, 50],
	maxStepRetries: [0, 10],
	maxFixAttempts: [0, 10],
	maxResourceWaitHours: [0.25, 24 * 14],
	scoreCheckMinutes: [5, 720],
	scoreCheckMaxHours: [1, 168],
	deadlineNoticeDays: [0, 60],
	stopAtRank1: "boolean",
	finalPhaseHours: [0, 24 * 30],
	defaultCheckEverySec: [30, 24 * 3600],
	maxCheckErrors: [1, 100],
};

const INTEGERS: ReadonlySet<string> = new Set(["debateTurns", "proposalsPerRound"]);

/** Defaults overridden by valid values from the file; invalid values are reported and ignored. */
export function loadConfig(path: string): { config: WorkflowConfig; problems: string[] } {
	const raw = readJson<Record<string, unknown>>(path) ?? {};
	const config = { ...DEFAULT_CONFIG };
	const problems: string[] = [];
	for (const key of ["agyEnabled", "agyModel"]) {
		if (key in raw) problems.push(`${key} is ignored: the AGY reviewer was removed; remove this key. Debates use researcher → critic (debateTurns defaults to 2).`);
	}
	if ("discussionCheckHours" in raw) {
		problems.push("discussionCheckHours is ignored (deprecated): the scout reads the discussions once at the start of each round, never on a timer; remove this key.");
	}
	if ("reportEverySec" in raw && raw.reportEverySec !== null) {
		const v = raw.reportEverySec;
		if (v === "off" || (typeof v === "number" && Number.isFinite(v) && v >= REPORT_EVERY_MIN_SEC && v <= REPORT_EVERY_MAX_SEC)) config.reportEverySec = v;
		else problems.push(`reportEverySec must be "off", null (every check) or a number of seconds from ${REPORT_EVERY_MIN_SEC} to ${REPORT_EVERY_MAX_SEC}`);
	}
	for (const [key, limit] of Object.entries(LIMITS) as [keyof typeof LIMITS, (typeof LIMITS)[keyof typeof LIMITS]][]) {
		if (!(key in raw)) continue;
		const value = raw[key];
		if (limit === "boolean") {
			if (typeof value === "boolean") (config as Record<string, unknown>)[key] = value;
			else problems.push(`${key} must be true or false`);
		} else if (typeof value === "number" && (!INTEGERS.has(key) || Number.isInteger(value)) && value >= limit[0] && value <= limit[1]) (config as Record<string, unknown>)[key] = value;
		else problems.push(`${key} must be a${INTEGERS.has(key) ? " whole" : ""} number from ${limit[0]} to ${limit[1]}`);
	}
	return { config, problems };
}

/** "30m", "2h", "1h30m", "90s", "45" (seconds) → seconds; undefined when not a duration. */
export function parseDuration(text: string): number | undefined {
	const t = text.trim().toLowerCase();
	if (/^\d+$/.test(t)) return Number(t);
	const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);
	if (!m || !t || !(m[1] || m[2] || m[3] || m[4])) return undefined;
	return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
}

/**
 * /run report-every <duration|off|default>: writes reportEverySec into workflow.json, keeping every
 * other key as the user wrote it. Returns the new value (null = every check).
 */
export function setReportEvery(path: string, arg: string): number | "off" | null {
	const a = arg.trim().toLowerCase();
	let value: number | "off" | null;
	if (a === "off") value = "off";
	else if (a === "default" || a === "every" || a === "each") value = null;
	else {
		const sec = parseDuration(a);
		if (sec === undefined) throw new Error(`usage: /run report-every <duration|off|default>, e.g. 30m, 2h (not "${arg}")`);
		if (sec < REPORT_EVERY_MIN_SEC || sec > REPORT_EVERY_MAX_SEC) throw new Error(`report-every must be from 1m to 7d (got ${arg})`);
		value = sec;
	}
	// Never overwrite a file the user is editing (or broke): only a missing file starts from defaults.
	let raw: Record<string, unknown>;
	if (!existsSync(path)) raw = { ...DEFAULT_CONFIG };
	else {
		const parsed = readJson<unknown>(path);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("fix .pi/competition/workflow.json first: it is not a valid JSON object (nothing was changed)");
		}
		raw = parsed as Record<string, unknown>;
	}
	if (value === null) delete raw.reportEverySec;
	else raw.reportEverySec = value;
	writeFileAtomic(path, `${JSON.stringify(raw, null, 2)}\n`);
	return value;
}

/** "every check", "at most every 30m", "off" — for /run status. */
export function reportEveryText(value: number | "off" | undefined): string {
	if (value === undefined) return "at every check";
	if (value === "off") return "off (start and final reports only)";
	const h = Math.floor(value / 3600);
	const m = Math.floor((value % 3600) / 60);
	const s = value % 60;
	return `at most every ${[h ? `${h}h` : "", m ? `${m}m` : "", s ? `${s}s` : ""].join("") || "0s"}`;
}

export function writeDefaultConfig(path: string): boolean {
	if (existsSync(path)) return false;
	writeFileAtomic(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
	return true;
}
