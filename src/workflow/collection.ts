/** Conservative compatibility check for agents that confuse a failed training with a failed download. */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function within(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Presence is not proof of completeness: a fresh, explicit agent verification is also required. */
export function verifiedFailedCollection(projectDir: string, round: number, input: Record<string, unknown>, result: Record<string, unknown>): boolean {
	if (input.trainingFailed !== true || result.downloadVerified !== true || typeof result.localPath !== "string") return false;
	const cleanup = result.cleanup as { done?: boolean } | undefined;
	if (cleanup?.done !== true) return false;
	try {
		const root = resolve(projectDir, ".pi", "competition", "runs", `r${round}`);
		const path = resolve(projectDir, result.localPath);
		// Reject path escapes, including junctions/symlinks in any ancestor.
		const canonicalRoot = resolve(realpathSync(projectDir), ".pi", "competition", "runs", `r${round}`);
		if (!within(root, path) || relative(canonicalRoot, realpathSync(root)) !== "" || !within(canonicalRoot, realpathSync(path))) return false;
		if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) return false;
		const pending = [path];
		let visited = 0;
		while (pending.length && visited++ < 10_000) {
			const dir = pending.pop()!;
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.isSymbolicLink()) continue;
				const child = join(dir, entry.name);
				if (entry.isFile() && lstatSync(child).size > 0) return true;
				if (entry.isDirectory()) pending.push(child);
			}
		}
	} catch {
		// Missing/unreadable local outputs are never silently accepted.
	}
	return false;
}
