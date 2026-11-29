/**
 * `/run start <competition url or name> [--name <name>] [--platform kaggle|zindi|other] [--adopt|--fresh]`
 * No Pi imports.
 */
import type { Competition } from "../engine/types.ts";

export interface StartArgs {
	name: string;
	url?: string;
	platform: Competition["platform"];
	slug?: string;
	/** undefined: decide from the repository (earlier work found → adopt). */
	adopt?: boolean;
}

export const START_USAGE = "/run start <competition url or name> [--name <name>] [--platform kaggle|zindi|other] [--adopt | --fresh]";

export function parseStartArgs(text: string): StartArgs | { error: string } {
	const words = text.trim().split(/\s+/).filter(Boolean);
	let name: string | undefined;
	let platform: Competition["platform"] | undefined;
	let adopt: boolean | undefined;
	const rest: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i]!;
		if (w === "--name") name = words[++i];
		else if (w === "--platform") {
			const p = words[++i];
			if (p !== "kaggle" && p !== "zindi" && p !== "other") return { error: `--platform must be kaggle, zindi or other. Usage: ${START_USAGE}` };
			platform = p;
		} else if (w === "--adopt") adopt = true;
		else if (w === "--fresh") adopt = false;
		else if (w.startsWith("--")) return { error: `unknown option ${w}. Usage: ${START_USAGE}` };
		else rest.push(w);
	}
	const target = rest.join(" ");
	if (!target) return { error: `give the competition. Usage: ${START_USAGE}` };

	let url: string | undefined;
	let slug: string | undefined;
	let detected: Competition["platform"] = "other";
	if (/^https?:\/\//i.test(target)) {
		url = target;
		try {
			const u = new URL(target);
			const parts = u.pathname.split("/").filter(Boolean);
			const at = parts.findIndex((p) => p === "competitions" || p === "c");
			if (at >= 0 && parts[at + 1]) slug = decodeURIComponent(parts[at + 1]!);
			if (/(^|\.)kaggle\.com$/i.test(u.hostname)) detected = "kaggle";
			else if (/(^|\.)zindi\.(africa|world)$/i.test(u.hostname)) detected = "zindi";
		} catch {
			return { error: `not a valid URL: ${target}` };
		}
	}
	return {
		name: name ?? slug ?? target,
		platform: platform ?? detected,
		...(url ? { url } : {}),
		...(slug ? { slug } : {}),
		...(adopt !== undefined ? { adopt } : {}),
	};
}
