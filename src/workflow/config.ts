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
	/** Scheduled discussion checks by the scout. */
	discussionCheckHours: number;
	/** Rounds without a better leaderboard score before new research is forced, then before stopping. */
	noImprovementRounds: number;
	/** Automatic retries of a step whose agent failed or wrote no valid result. */
	maxStepRetries: number;
	/** Extra solve attempts in a round after a failed training or review. */
	maxFixAttempts: number;
	/** Stop when our rank is 1. */
	stopAtRank1: boolean;
	/** Hours before the deadline when the planner switches to choosing final submissions. */
	finalPhaseHours: number;
	/** Default interval for checks agents do not specify. */
	defaultCheckEverySec: number;
	/** Consecutive inconclusive checks (network, CLI errors) before asking the user. */
	maxCheckErrors: number;
}

export const DEFAULT_CONFIG: WorkflowConfig = {
	debateTurns: 2,
	discussionCheckHours: 6,
	noImprovementRounds: 3,
	maxStepRetries: 2,
	maxFixAttempts: 2,
	stopAtRank1: true,
	finalPhaseHours: 48,
	defaultCheckEverySec: 900,
	maxCheckErrors: 6,
};

const LIMITS: Record<keyof WorkflowConfig, [number, number] | "boolean"> = {
	debateTurns: [1, 6],
	discussionCheckHours: [0.25, 24 * 7],
	noImprovementRounds: [1, 50],
	maxStepRetries: [0, 10],
	maxFixAttempts: [0, 10],
	stopAtRank1: "boolean",
	finalPhaseHours: [0, 24 * 30],
	defaultCheckEverySec: [30, 24 * 3600],
	maxCheckErrors: [1, 100],
};

/** Defaults overridden by valid values from the file; invalid values are reported and ignored. */
export function loadConfig(path: string): { config: WorkflowConfig; problems: string[] } {
	const raw = readJson<Record<string, unknown>>(path) ?? {};
	const config = { ...DEFAULT_CONFIG };
	const problems: string[] = [];
	for (const key of ["agyEnabled", "agyModel"]) {
		if (key in raw) problems.push(`${key} is ignored: the AGY reviewer was removed; remove this key. Debates use researcher → critic (debateTurns defaults to 2).`);
	}
	for (const [key, limit] of Object.entries(LIMITS) as [keyof WorkflowConfig, (typeof LIMITS)[keyof WorkflowConfig]][]) {
		if (!(key in raw)) continue;
		const value = raw[key];
		if (limit === "boolean") {
			if (typeof value === "boolean") (config as Record<string, unknown>)[key] = value;
			else problems.push(`${key} must be true or false`);
		} else if (typeof value === "number" && (key !== "debateTurns" || Number.isInteger(value)) && value >= limit[0] && value <= limit[1]) (config as Record<string, unknown>)[key] = value;
		else problems.push(`${key} must be a number from ${limit[0]} to ${limit[1]}`);
	}
	return { config, problems };
}

export function writeDefaultConfig(path: string): boolean {
	if (existsSync(path)) return false;
	writeFileAtomic(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
	return true;
}
