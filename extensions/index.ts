/**
 * custom-competition-package
 *
 * /init [--force] [--dry-run]
 *     Copy the package's templates into the repository, where they are edited per competition:
 *       templates/prompts/*.md     → .pi/prompts/      project commands (/brief, /plan, …)
 *       templates/agents/*.md      → .pi/agents/       competition agents for custom-pi-subagent-package
 *       templates/competition/*.md → .pi/competition/  resources.md, proposal template
 *     adds local-only workflow paths (docs/, results, state) to .gitignore, and detects work already
 *     done in the repository (a running competition being adopted), listed in
 *     .pi/competition/adopt-inventory.json for the agents to read.
 *     Never overwrites an edited file unless --force (which keeps a .bak copy).
 *
 * At startup it warns when the packages the workflow relies on are not loaded:
 * custom-pi-subagent-package (the `subagent` tool) and custom-multi-account-package (`/pool`).
 *
 * The durable workflow (/run, /step, /autoloop) is in ./workflow.ts; see DESIGN.md.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatInventory, hasEarlierWork, scanProject } from "../src/adopt.ts";
import { applyInit, asAgent, asCommand, asFile, ensureGitignore, formatInitReport, type InitGroup, listTemplates, planInit } from "../src/init.ts";
import { missingPrerequisites } from "../src/prereqs.ts";
import { registerWorkflow } from "./workflow.ts";

const PREFIX = "competition";
const templatesDir = (name: string) => fileURLToPath(new URL(`../templates/${name}/`, import.meta.url));
const INIT_FLAGS = ["--force", "--dry-run"];
/** Project files that make Pi ask for project trust (docs/security.md). */
const TRUST_GATED = [".pi/settings.json", ".pi/mcp.json", ".pi/extensions", ".pi/skills", ".pi/prompts", ".pi/themes", ".pi/SYSTEM.md", ".pi/APPEND_SYSTEM.md", ".pi/agents"];

const GROUPS = [
	{ title: "Prompt templates", source: "prompts", target: [".pi", "prompts"], show: asCommand },
	{ title: "Agents", source: "agents", target: [".pi", "agents"], show: asAgent },
	{ title: "Workflow files", source: "competition", target: [".pi", "competition"], show: asFile },
] as const;

export default function competition(pi: ExtensionAPI) {
	registerWorkflow(pi);

	/** Show in the TUI, or print when there is no UI (`pi -p "/init"`). */
	const say = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(message, level);
		else (level === "error" ? console.error : console.log)(message);
	};

	// ---- required packages ------------------------------------------------------------------------

	pi.on("session_start", (_event, ctx) => {
		const missing = missingPrerequisites(
			pi.getAllTools().map((t) => t.name),
			pi.getCommands().map((c) => c.name),
		);
		if (missing.length > 0) say(ctx, `${PREFIX}: the competition workflow needs ${missing.join(" and ")}. Install it, then restart Pi.`, "warning");
	});

	// ---- /init ------------------------------------------------------------------------------------

	pi.registerCommand("init", {
		description: "Copy the competition prompts, agents and workflow files into this repo (editable there): /init [--force] [--dry-run]",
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

			try {
				// Before copying anything: what was already in the repository.
				const inventory = scanProject(ctx.cwd);
				const adopting = hasEarlierWork(inventory);

				// A project with nothing trust-gated counts as trusted only because there was nothing to
				// trust; once .pi/prompts exists, Pi asks. Only a real trust decision loads the files.
				const trustRequiredBefore = TRUST_GATED.some((p) => existsSync(join(ctx.cwd, p)));
				const planned = GROUPS.map((g) => {
					const templates = listTemplates(templatesDir(g.source));
					const targetDir = join(ctx.cwd, ...g.target);
					return { group: g, templates, targetDir, items: planInit(templates, targetDir, force) };
				});

				const replacing = planned.flatMap((p) => p.items.filter((i) => i.action === "overwrite").map((i) => `${p.group.title.toLowerCase()}: ${p.group.show(i.name)}`));
				if (!dryRun && replacing.length > 0 && ctx.hasUI) {
					const ok = await ctx.ui.confirm("Replace edited files?", `${replacing.join(", ")} differ from the package's templates. Replace them? (a .bak copy of each is kept)`);
					if (!ok) {
						say(ctx, `${PREFIX}: nothing replaced`);
						return;
					}
				}

				const groups: InitGroup[] = planned.map((p) => ({
					title: p.group.title,
					targetDir: p.targetDir,
					show: p.group.show,
					items: dryRun ? p.items : applyInit(p.items, p.templates, p.targetDir),
				}));
				const gitignore = ensureGitignore(ctx.cwd, dryRun);

				let adoptNote = "";
				if (adopting) {
					const inventoryPath = join(ctx.cwd, ".pi", "competition", "adopt-inventory.json");
					if (!dryRun) {
						mkdirSync(join(ctx.cwd, ".pi", "competition"), { recursive: true });
						writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
					}
					adoptNote = [
						"",
						"Earlier work found in this repository (adopting a running competition):",
						formatInventory(inventory),
						`${dryRun ? "Would list" : "Listed"} in ${inventoryPath}.`,
						"`/run start <competition url>` then adopts it: the agents fill docs/ and rebuild the proposals from what exists, without changing your files.",
					].join("\n");
				}

				const trusted = ctx.isProjectTrusted() && trustRequiredBefore;
				const changed = groups.some((g) => g.items.some((i) => i.action === "create" || i.action === "overwrite"));
				const reload = !dryRun && changed && trusted && ctx.hasUI;
				say(ctx, `${PREFIX}: ${formatInitReport(groups, { dryRun, trusted, reloaded: reload, gitignore })}${adoptNote}`);
				if (reload) {
					// Make the new project commands and agents available now. Terminal for this handler.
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
