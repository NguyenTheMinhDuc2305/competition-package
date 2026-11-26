/**
 * `/init`: copy the package's prompt templates into a repository's `.pi/prompts/`, where Pi loads
 * them as project commands and the user can edit them.
 *
 * Never loses an edit: a file that already exists and differs from the template is kept, unless
 * `force` is set, and then it is backed up first (`<name>.md.bak`, which Pi does not load).
 * No Pi imports.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Template {
	/** File name, e.g. "plan.md"; the command is its stem (/plan). */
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

/** The `.md` files directly in `dir`, sorted by name. */
export function listTemplates(dir: string): Template[] {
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
	mkdirSync(targetDir, { recursive: true });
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

const stem = (name: string) => `/${name.replace(/\.md$/, "")}`;

export function formatInitReport(
	items: readonly InitItem[],
	targetDir: string,
	options: { dryRun: boolean; trusted: boolean; reloaded?: boolean },
): string {
	const of = (action: InitAction) => items.filter((i) => i.action === action);
	const verb = (done: string, would: string) => (options.dryRun ? would : done);
	const lines = [`${options.dryRun ? "Dry run: nothing written. " : ""}Prompt templates in ${targetDir}`];
	const section = (title: string, list: InitItem[], extra = (_i: InitItem) => "") => {
		if (list.length > 0) lines.push(`  ${title}: ${list.map((i) => `${stem(i.name)}${extra(i)}`).join(", ")}`);
	};
	section(verb("created", "would create"), of("create"));
	section(verb("replaced", "would replace"), of("overwrite"), (i) => (i.backup ? ` (old version: ${i.backup})` : ""));
	section("already up to date", of("unchanged"));
	section("kept your edits", of("kept"));
	if (of("kept").length > 0) lines.push("  (/init --force replaces edited files, keeping a .bak copy)");
	if (items.length === 0) lines.push("  the package has no templates");

	const changed = of("create").length + of("overwrite").length > 0;
	if (!options.dryRun && changed) {
		if (!options.trusted) lines.push("Pi loads a project's prompts only once you trust the project: run /trust, then /reload.");
		else if (options.reloaded) lines.push("Reloaded: the commands are ready.");
		else lines.push("Run /reload (or start Pi again) to use them.");
	}
	lines.push("Edit them in place; /init never overwrites an edited file without --force.");
	return lines.join("\n");
}
