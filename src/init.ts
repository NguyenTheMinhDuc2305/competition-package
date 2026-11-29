/**
 * `/init`: copy the package's templates into a repository, where the user can edit them:
 *
 *   templates/prompts/*.md     → <repo>/.pi/prompts/      (Pi loads them as project commands)
 *   templates/agents/*.md      → <repo>/.pi/agents/       (custom-pi-subagent-package loads them)
 *   templates/competition/*.md → <repo>/.pi/competition/  (workflow files the user edits, e.g. resources.md)
 *
 * Never loses an edit: a file that already exists and differs from the template is kept, unless
 * `force` is set, and then it is backed up first (`<name>.md.bak`, which Pi does not load).
 * Also adds the workflow's local-only paths to the repository's `.gitignore`.
 * No Pi imports.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Template {
	/** File name, e.g. "plan.md". */
	name: string;
	content: string;
}

/**
 * create:    not in the repository yet → copied
 * unchanged: identical to the template → nothing to do
 * kept:      edited in the repository → left alone (use force to replace)
 * overwrite: edited, replaced because of force (a backup is written first)
 */
export type InitAction = "create" | "unchanged" | "kept" | "overwrite";

export interface InitItem {
	name: string;
	action: InitAction;
	/** Backup file name, for overwrite. */
	backup?: string;
}

/** Line endings do not count as an edit (git on Windows may convert them). */
export const sameText = (a: string, b: string): boolean => a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");

/** The `.md` files directly in `dir`, sorted by name (none when the folder does not exist). */
export function listTemplates(dir: string): Template[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && e.name.endsWith(".md"))
		.map((e) => e.name)
		.sort()
		.map((name) => ({ name, content: readFileSync(join(dir, name), "utf8") }));
}

export function planInit(templates: readonly Template[], targetDir: string, force: boolean): InitItem[] {
	return templates.map((t) => {
		const path = join(targetDir, t.name);
		if (!existsSync(path)) return { name: t.name, action: "create" };
		if (sameText(readFileSync(path, "utf8"), t.content)) return { name: t.name, action: "unchanged" };
		return { name: t.name, action: force ? "overwrite" : "kept" };
	});
}

/** A free backup name: `<name>.bak`, else `<name>.<stamp>.bak`. */
function backupName(targetDir: string, name: string, now: Date): string {
	const plain = `${name}.bak`;
	if (!existsSync(join(targetDir, plain))) return plain;
	return `${name}.${now.toISOString().replace(/[:.]/g, "-")}.bak`;
}

/** Carry out a plan. Returns the plan with backup names filled in. */
export function applyInit(plan: readonly InitItem[], templates: readonly Template[], targetDir: string, now = new Date()): InitItem[] {
	const byName = new Map(templates.map((t) => [t.name, t]));
	if (plan.some((i) => i.action === "create" || i.action === "overwrite")) mkdirSync(targetDir, { recursive: true });
	return plan.map((item) => {
		const template = byName.get(item.name);
		if (!template) return item;
		const path = join(targetDir, item.name);
		if (item.action === "create") {
			writeFileSync(path, template.content);
			return item;
		}
		if (item.action === "overwrite") {
			const backup = backupName(targetDir, item.name, now);
			copyFileSync(path, join(targetDir, backup));
			writeFileSync(path, template.content);
			return { ...item, backup };
		}
		return item;
	});
}

// ---- groups ---------------------------------------------------------------------------------------

export interface InitGroup {
	/** "Prompt templates", "Agents", … */
	title: string;
	targetDir: string;
	items: InitItem[];
	/** How one file is shown: "/plan" for prompts, "scout" for agents, "resources.md" for files. */
	show: (name: string) => string;
}

export const asCommand = (name: string) => `/${name.replace(/\.md$/, "")}`;
export const asAgent = (name: string) => name.replace(/\.md$/, "");
export const asFile = (name: string) => name;

// ---- .gitignore -----------------------------------------------------------------------------------

/** Paths of the workflow that stay on this machine: shared docs, results, state, inventory. */
export const GITIGNORE_ENTRIES = [
	"docs/",
	".pi/competition/runs/",
	".pi/competition/state.json",
	".pi/competition/journal.jsonl",
	".pi/competition/lock.json",
	".pi/competition/adopt-inventory.json",
] as const;
const GITIGNORE_HEADER = "# custom-competition-package: local-only workflow files (shared docs, results, state)";

/** `docs`, `/docs`, `docs/` and `/docs/` all ignore the same folder for our purpose. */
const normalizeIgnore = (line: string) => line.trim().replace(/^\//, "").replace(/\/$/, "");

/** Entries not yet ignored by an equivalent line of the existing `.gitignore`. */
export function missingGitignoreEntries(existing: string): string[] {
	const have = new Set(existing.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).map(normalizeIgnore));
	return GITIGNORE_ENTRIES.filter((e) => !have.has(normalizeIgnore(e)));
}

/** Append the missing entries (with a header) to `<repo>/.gitignore`, keeping its line endings. */
export function ensureGitignore(projectDir: string, dryRun: boolean): { path: string; added: string[] } {
	const path = join(projectDir, ".gitignore");
	const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
	const added = missingGitignoreEntries(existing);
	if (!dryRun && added.length > 0) {
		const eol = existing.includes("\r\n") ? "\r\n" : "\n";
		const separator = existing.length === 0 ? "" : existing.endsWith("\n") ? eol : eol + eol;
		const header = existing.includes(GITIGNORE_HEADER) ? [] : [GITIGNORE_HEADER];
		writeFileSync(path, `${existing}${separator}${[...header, ...added].join(eol)}${eol}`);
	}
	return { path, added };
}

// ---- report ---------------------------------------------------------------------------------------

export function formatInitReport(
	groups: readonly InitGroup[],
	options: { dryRun: boolean; trusted: boolean; reloaded?: boolean; gitignore?: { path: string; added: string[] } },
): string {
	const lines = [options.dryRun ? "Dry run: nothing written." : "Done."];
	const verb = (done: string, would: string) => (options.dryRun ? would : done);
	let anyKept = false;
	let anyChanged = false;
	for (const group of groups) {
		const of = (action: InitAction) => group.items.filter((i) => i.action === action);
		lines.push(`${group.title} in ${group.targetDir}`);
		const section = (title: string, list: InitItem[], extra = (_i: InitItem) => "") => {
			if (list.length > 0) lines.push(`  ${title}: ${list.map((i) => `${group.show(i.name)}${extra(i)}`).join(", ")}`);
		};
		section(verb("created", "would create"), of("create"));
		section(verb("replaced", "would replace"), of("overwrite"), (i) => (i.backup ? ` (old version: ${i.backup})` : ""));
		section("already up to date", of("unchanged"));
		section("kept your edits", of("kept"));
		if (group.items.length === 0) lines.push("  (the package has none)");
		anyKept ||= of("kept").length > 0;
		anyChanged ||= of("create").length + of("overwrite").length > 0;
	}
	if (anyKept) lines.push("(/init --force replaces edited files, keeping a .bak copy)");

	if (options.gitignore) {
		const { path, added } = options.gitignore;
		lines.push(added.length > 0 ? `${verb("Added to", "Would add to")} ${path}: ${added.join(", ")}` : `${path}: local-only paths already ignored`);
	}

	if (!options.dryRun && anyChanged) {
		if (!options.trusted) lines.push("Pi loads a project's prompts and agents only once you trust the project: run /trust, then /reload.");
		else if (options.reloaded) lines.push("Reloaded: the commands and agents are ready.");
		else lines.push("Run /reload (or start Pi again) to use them.");
	}
	lines.push("Edit them in place; /init never overwrites an edited file without --force.");
	return lines.join("\n");
}
