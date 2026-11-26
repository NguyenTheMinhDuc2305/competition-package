/**
 * pi-competition-package
 *
 * /init [--force] [--dry-run]
 *     Copy the package's prompt templates (templates/prompts/*.md) into <repo>/.pi/prompts/, where
 *     Pi loads them as project commands (/brief, /plan, /solve, …). Edit them there; /init never
 *     overwrites an edited file unless --force (which keeps a .bak copy).
 *
 * The templates are not loaded by Pi straight from the package: only the copies in the repository
 * are, so a command never exists twice.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyInit, formatInitReport, type InitItem, listTemplates, planInit } from "../src/init.ts";

const PREFIX = "competition";
const TEMPLATES_DIR = fileURLToPath(new URL("../templates/prompts/", import.meta.url));
const INIT_FLAGS = ["--force", "--dry-run"];
/** Project files that make Pi ask for project trust (docs/security.md). */
const TRUST_GATED = [".pi/settings.json", ".pi/mcp.json", ".pi/extensions", ".pi/skills", ".pi/prompts", ".pi/themes", ".pi/SYSTEM.md", ".pi/APPEND_SYSTEM.md"];

export default function competition(pi: ExtensionAPI) {
	/** Show in the TUI, or print when there is no UI (`pi -p "/init"`). */
	const say = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(message, level);
		else (level === "error" ? console.error : console.log)(message);
	};

	// ---- /init ---------------------------------------------------------------------------------

	pi.registerCommand("init", {
		description: "Copy the competition prompt templates into this repo's .pi/prompts/ (editable there): /init [--force] [--dry-run]",
		getArgumentCompletions: (prefix) => {
			const typing = prefix.split(/\s+/).pop() ?? "";
			const done = prefix.slice(0, prefix.length - typing.length);
			const items = INIT_FLAGS.filter((f) => f.startsWith(typing) && !done.includes(f)).map((f) => ({ value: done + f, label: f }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const words = args.trim().split(/\s+/).filter(Boolean);
			const unknown = words.filter((w) => !INIT_FLAGS.includes(w));
			if (unknown.length > 0) {
				say(ctx, `${PREFIX}: unknown option ${unknown.join(" ")}. Usage: /init [--force] [--dry-run]`, "warning");
				return;
			}
			const force = words.includes("--force");
			const dryRun = words.includes("--dry-run");
			const targetDir = join(ctx.cwd, ".pi", "prompts");

			try {
				// A project with nothing trust-gated counts as trusted only because there was nothing to
				// trust; once .pi/prompts exists, Pi asks. Only a real trust decision loads the prompts.
				const trustRequiredBefore = TRUST_GATED.some((p) => existsSync(join(ctx.cwd, p)));
				const templates = listTemplates(TEMPLATES_DIR);
				let items: InitItem[] = planInit(templates, targetDir, force);
				const replacing = items.filter((i) => i.action === "overwrite").map((i) => i.name);
				if (!dryRun && replacing.length > 0 && ctx.hasUI) {
					const ok = await ctx.ui.confirm(
						"Replace edited prompts?",
						`${replacing.join(", ")} differ from the package's templates. Replace them? (a .bak copy of each is kept)`,
					);
					if (!ok) {
						say(ctx, `${PREFIX}: nothing replaced`);
						return;
					}
				}
				if (!dryRun) items = applyInit(items, templates, targetDir);

				const trusted = ctx.isProjectTrusted() && trustRequiredBefore;
				const changed = items.some((i) => i.action === "create" || i.action === "overwrite");
				const reload = !dryRun && changed && trusted && ctx.hasUI;
				say(ctx, `${PREFIX}: ${formatInitReport(items, targetDir, { dryRun, trusted, reloaded: reload })}`);
				if (reload) {
					// Make the new project commands available now. Terminal for this handler.
					try {
						await ctx.reload();
					} catch (error) {
						say(ctx, `${PREFIX}: run /reload to use the new commands (${error instanceof Error ? error.message : String(error)})`, "warning");
					}
				}
			} catch (error) {
				say(ctx, `${PREFIX}: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
