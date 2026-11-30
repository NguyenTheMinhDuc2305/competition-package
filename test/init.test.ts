import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	applyInit,
	asAgent,
	asCommand,
	asFile,
	ensureGitignore,
	formatInitReport,
	GITIGNORE_ENTRIES,
	listTemplates,
	missingGitignoreEntries,
	planInit,
	sameText,
	type Template,
} from "../src/init.ts";

const templatesDir = (name: string) => fileURLToPath(new URL(`../templates/${name}/`, import.meta.url));
/** Templates may be checked out with CRLF (core.autocrlf); compare text with LF. */
const lf = (s: string) => s.replace(/\r\n/g, "\n");
const templates: Template[] = [
	{ name: "a.md", content: "---\ndescription: A\n---\nA body\n" },
	{ name: "b.md", content: "---\ndescription: B\n---\nB body\n" },
];

function withDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "competition-init-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("first run creates every template (and the folder)", () => {
	withDir((dir) => {
		const target = join(dir, ".pi", "prompts");
		const plan = planInit(templates, target, false);
		assert.deepEqual(plan.map((i) => i.action), ["create", "create"]);
		applyInit(plan, templates, target);
		assert.equal(readFileSync(join(target, "a.md"), "utf8"), templates[0]!.content);
		assert.deepEqual(planInit(templates, target, false).map((i) => i.action), ["unchanged", "unchanged"], "second run: nothing to do");
	});
});

test("nothing to copy creates no folder; a missing template folder is no templates", () => {
	withDir((dir) => {
		const target = join(dir, "never");
		applyInit([], [], target);
		assert.equal(existsSync(target), false);
		assert.deepEqual(listTemplates(join(dir, "missing")), []);
	});
});

test("an edited file is kept; --force replaces it and keeps a .bak that Pi does not load", () => {
	withDir((dir) => {
		const target = join(dir, ".pi", "prompts");
		applyInit(planInit(templates, target, false), templates, target);
		writeFileSync(join(target, "a.md"), "my own version\n");
		assert.deepEqual(planInit(templates, target, false).map((i) => i.action), ["kept", "unchanged"]);

		const forced = applyInit(planInit(templates, target, true), templates, target, new Date("2026-11-26T09:00:00Z"));
		assert.deepEqual(forced[0], { name: "a.md", action: "overwrite", backup: "a.md.bak" });
		assert.equal(readFileSync(join(target, "a.md.bak"), "utf8"), "my own version\n");
		assert.equal(readFileSync(join(target, "a.md"), "utf8"), templates[0]!.content);

		writeFileSync(join(target, "a.md"), "second edit\n");
		const again = applyInit(planInit(templates, target, true), templates, target, new Date("2026-11-26T10:00:00Z"));
		assert.equal(again[0]!.backup, "a.md.2026-11-26T10-00-00-000Z.bak");
		assert.ok(readdirSync(target).every((f) => !f.endsWith(".bak") || !f.endsWith(".md")), "backups never end in .md");
	});
});

test("files that are not templates are left alone; CRLF copies count as unchanged", () => {
	withDir((dir) => {
		const target = join(dir, ".pi", "prompts");
		applyInit(planInit(templates, target, false), templates, target);
		writeFileSync(join(target, "mine.md"), "my extra prompt\n");
		writeFileSync(join(target, "b.md"), templates[1]!.content.replace(/\n/g, "\r\n"));
		assert.deepEqual(planInit(templates, target, true).map((i) => [i.name, i.action]), [["a.md", "unchanged"], ["b.md", "unchanged"]]);
		assert.ok(existsSync(join(target, "mine.md")));
		assert.ok(sameText("x\r\ny\r\n", "x\ny\n"));
	});
});

test(".gitignore: missing local-only entries are appended once, equivalent lines count, line endings kept", () => {
	withDir((dir) => {
		const first = ensureGitignore(dir, false);
		assert.deepEqual(first.added, [...GITIGNORE_ENTRIES]);
		const text = readFileSync(join(dir, ".gitignore"), "utf8");
		assert.match(text, /^# custom-competition-package/);
		assert.deepEqual(ensureGitignore(dir, false).added, [], "second run adds nothing");

		writeFileSync(join(dir, ".gitignore"), "node_modules/\r\n/docs\r\n");
		const second = ensureGitignore(dir, false);
		assert.ok(!second.added.includes("docs/"), "/docs already ignores docs/");
		const crlf = readFileSync(join(dir, ".gitignore"), "utf8");
		assert.ok(crlf.startsWith("node_modules/\r\n/docs\r\n"), "existing content kept");
		assert.ok(!/[^\r]\n/.test(crlf), "CRLF file stays CRLF");

		assert.deepEqual(missingGitignoreEntries("# docs/\n"), [...GITIGNORE_ENTRIES], "comments do not count");
	});
	withDir((dir) => {
		assert.equal(ensureGitignore(dir, true).added.length, GITIGNORE_ENTRIES.length);
		assert.equal(existsSync(join(dir, ".gitignore")), false, "dry run writes nothing");
	});
});

test("the report covers every group, the .gitignore, and what to do next", () => {
	const groups = [
		{ title: "Prompt templates", targetDir: "/r/.pi/prompts", show: asCommand, items: [{ name: "brief.md", action: "create" as const }, { name: "plan.md", action: "kept" as const }] },
		{ title: "Agents", targetDir: "/r/.pi/agents", show: asAgent, items: [{ name: "scout.md", action: "overwrite" as const, backup: "scout.md.bak" }, { name: "critic.md", action: "unchanged" as const }] },
		{ title: "Workflow files", targetDir: "/r/.pi/competition", show: asFile, items: [{ name: "resources.md", action: "create" as const }] },
	];
	const text = formatInitReport(groups, { dryRun: false, trusted: false, gitignore: { path: "/r/.gitignore", added: ["docs/"] } });
	assert.match(text, /Prompt templates in \/r\/.pi\/prompts\n {2}created: \/brief\n {2}kept your edits: \/plan/);
	assert.match(text, /Agents in \/r\/.pi\/agents\n {2}replaced: scout \(old version: scout\.md\.bak\)\n {2}already up to date: critic/);
	assert.match(text, /Workflow files in \/r\/.pi\/competition\n {2}created: resources\.md/);
	assert.match(text, /--force replaces edited files/);
	assert.match(text, /Added to \/r\/.gitignore: docs\//);
	assert.match(text, /prompts and agents only once you trust the project: run \/trust, then \/reload/);
	const dry = formatInitReport(groups, { dryRun: true, trusted: true, gitignore: { path: "/r/.gitignore", added: [] } });
	assert.match(dry, /^Dry run: nothing written\.[\s\S]*would create: \/brief[\s\S]*local-only paths already ignored/);
	assert.match(formatInitReport(groups, { dryRun: false, trusted: true, reloaded: true }), /Reloaded: the commands and agents are ready/);
});

test("the shipped prompts are valid prompt templates with safe command names", () => {
	const shipped = listTemplates(templatesDir("prompts"));
	assert.ok(shipped.length >= 5, "ships a starter set");
	// Pi's built-in commands (docs/slash-commands.md) and this package's /init must not be shadowed.
	const builtins = new Set(["settings", "model", "thinking", "scoped-models", "login", "logout", "llama", "new", "resume", "name", "session", "tree", "fork", "clone", "compact", "import", "copy", "export", "share", "bug", "trust", "mcp", "reload", "hotkeys", "changelog", "quit", "init"]);
	for (const t of shipped) {
		const command = t.name.replace(/\.md$/, "");
		assert.match(command, /^[a-z][a-z0-9-]*$/, `${t.name}: command name`);
		assert.ok(!builtins.has(command), `${t.name}: shadows a built-in or package command`);
		assert.match(lf(t.content), /^---\n(?:.*\n)*?description: .+\n(?:.*\n)*?---\n/, `${t.name}: frontmatter with a description`);
		const body = lf(t.content).replace(/^---[\s\S]*?---\n/, "").trim();
		assert.ok(body.length > 40, `${t.name}: has a prompt body`);
	}
});

test("the shipped agents: the eight roles, valid frontmatter, the rank-1 goal and file-based sharing", () => {
	const shipped = listTemplates(templatesDir("agents"));
	assert.deepEqual(
		shipped.map((t) => t.name).sort(),
		["critic.md", "planner.md", "researcher.md", "reviewer.md", "scout.md", "solver.md", "submitter.md", "trainer.md"],
	);
	const browsing = new Set(["scout", "researcher", "critic", "submitter"]);
	const models: Record<string, [string, string]> = {
		researcher: ["anthropic/claude-fable-5-2", "high"],
		critic: ["openai-codex/gpt-6-astra", "high"],
		planner: ["anthropic/claude-opus-5-5", "high"],
		solver: ["anthropic/claude-opus-5-5", "high"],
		reviewer: ["openai-codex/gpt-6-astra", "high"],
		scout: ["anthropic/claude-sonnet-5-5", "medium"],
		trainer: ["anthropic/claude-sonnet-5-5", "medium"],
		submitter: ["anthropic/claude-sonnet-5-5", "medium"],
	};
	for (const t of shipped) {
		const { frontmatter, body } = parseFrontmatter<{ name?: string; description?: string; mcp?: unknown; tools?: string; model?: string; thinking?: string }>(lf(t.content));
		assert.deepEqual([frontmatter.model, frontmatter.thinking], models[frontmatter.name!], `${t.name}: model and thinking per role`);
		assert.equal(frontmatter.name, asAgent(t.name), `${t.name}: name matches the file`);
		assert.ok(typeof frontmatter.description === "string" && frontmatter.description.length > 20, `${t.name}: description`);
		assert.ok(typeof frontmatter.tools === "string" && frontmatter.tools.includes("read"), `${t.name}: tools allowlist`);
		for (const search of ["anthropic_web_search", "codex_web_search"]) {
			assert.equal(frontmatter.tools.includes(search), !["trainer", "submitter"].includes(frontmatter.name!), `${t.name}: ${search} is explicitly allowlisted for research roles only`);
		}
		if (browsing.has(frontmatter.name!)) assert.deepEqual(frontmatter.mcp, ["browsermcp"], `${t.name}: browser`);
		else assert.equal(frontmatter.mcp, undefined, `${t.name}: no browser`);
		if (frontmatter.name === "submitter") {
			assert.ok(frontmatter.tools.includes("bash"), "submitter can call supported APIs/CLIs");
			assert.match(body, /authorized to submit autonomously/);
			assert.match(body, /Preparing a CSV\/notebook or writing instructions is NOT submission/);
			assert.match(body, /status needs_user/);
		}
		assert.match(body, /rank 1/, `${t.name}: states the rank-1 goal`);
		assert.match(body, /do not see other agents' conversations/, `${t.name}: shares through files`);
	}
});

test("the shipped workflow files: resources.md and the proposal template", () => {
	const shipped = listTemplates(templatesDir("competition"));
	assert.deepEqual(shipped.map((t) => t.name), ["proposal-template.md", "resources.md"]);
	const resources = lf(shipped.find((t) => t.name === "resources.md")!.content);
	for (const section of ["## SSH server", "## Kaggle", "## Colab", "## Local storage", "discussionCheckHours"]) assert.ok(resources.includes(section), section);
});
