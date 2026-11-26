import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyInit, formatInitReport, listTemplates, planInit, sameText, type Template } from "../src/init.ts";

const TEMPLATES_DIR = fileURLToPath(new URL("../templates/prompts/", import.meta.url));
const templates: Template[] = [
	{ name: "a.md", content: "---\ndescription: A\n---\nA body\n" },
	{ name: "b.md", content: "---\ndescription: B\n---\nB body\n" },
];

function withDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "competition-init-"));
	try {
		fn(join(dir, ".pi", "prompts"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("first run creates every template (and the .pi/prompts folder)", () => {
	withDir((target) => {
		const plan = planInit(templates, target, false);
		assert.deepEqual(plan.map((i) => i.action), ["create", "create"]);
		applyInit(plan, templates, target);
		assert.equal(readFileSync(join(target, "a.md"), "utf8"), templates[0]!.content);
		assert.deepEqual(planInit(templates, target, false).map((i) => i.action), ["unchanged", "unchanged"], "second run: nothing to do");
	});
});

test("an edited prompt is kept; --force replaces it and keeps a .bak that Pi does not load", () => {
	withDir((target) => {
		applyInit(planInit(templates, target, false), templates, target);
		writeFileSync(join(target, "a.md"), "my own version\n");
		assert.deepEqual(planInit(templates, target, false).map((i) => i.action), ["kept", "unchanged"]);

		const forced = applyInit(planInit(templates, target, true), templates, target, new Date("2026-11-26T09:00:00Z"));
		assert.deepEqual(forced[0], { name: "a.md", action: "overwrite", backup: "a.md.bak" });
		assert.equal(readFileSync(join(target, "a.md.bak"), "utf8"), "my own version\n");
		assert.equal(readFileSync(join(target, "a.md"), "utf8"), templates[0]!.content);

		// a second forced replace does not clobber the first backup
		writeFileSync(join(target, "a.md"), "second edit\n");
		const again = applyInit(planInit(templates, target, true), templates, target, new Date("2026-11-26T10:00:00Z"));
		assert.equal(again[0]!.backup, "a.md.2026-11-26T10-00-00-000Z.bak");
		assert.ok(readdirSync(target).every((f) => !f.endsWith(".bak") || !f.endsWith(".md")), "backups never end in .md");
	});
});

test("files that are not templates are left alone; CRLF copies count as unchanged", () => {
	withDir((target) => {
		applyInit(planInit(templates, target, false), templates, target);
		writeFileSync(join(target, "mine.md"), "my extra prompt\n");
		writeFileSync(join(target, "b.md"), templates[1]!.content.replace(/\n/g, "\r\n"));
		const plan = planInit(templates, target, true);
		assert.deepEqual(plan.map((i) => [i.name, i.action]), [["a.md", "unchanged"], ["b.md", "unchanged"]]);
		assert.ok(existsSync(join(target, "mine.md")));
		assert.ok(sameText("x\r\ny\r\n", "x\ny\n"));
	});
});

test("the report says what happened and what to do next", () => {
	const items = [
		{ name: "brief.md", action: "create" as const },
		{ name: "plan.md", action: "kept" as const },
		{ name: "solve.md", action: "overwrite" as const, backup: "solve.md.bak" },
		{ name: "test.md", action: "unchanged" as const },
	];
	const text = formatInitReport(items, "/repo/.pi/prompts", { dryRun: false, trusted: false });
	assert.match(text, /created: \/brief/);
	assert.match(text, /replaced: \/solve \(old version: solve\.md\.bak\)/);
	assert.match(text, /already up to date: \/test/);
	assert.match(text, /kept your edits: \/plan\n.*--force/);
	assert.match(text, /only once you trust the project: run \/trust, then \/reload/);
	assert.match(formatInitReport(items, "/r", { dryRun: true, trusted: true }), /^Dry run: nothing written\.[\s\S]*would create: \/brief/);
	assert.match(formatInitReport(items, "/r", { dryRun: false, trusted: true, reloaded: true }), /Reloaded: the commands are ready/);
});

test("the shipped templates are valid prompt templates with safe command names", () => {
	const shipped = listTemplates(TEMPLATES_DIR);
	assert.ok(shipped.length >= 5, "ships a starter set");
	// Pi's built-in commands (docs/slash-commands.md) must not be shadowed.
	const builtins = new Set(["settings", "model", "thinking", "scoped-models", "login", "logout", "llama", "new", "resume", "name", "session", "tree", "fork", "clone", "compact", "import", "copy", "export", "share", "bug", "trust", "mcp", "reload", "hotkeys", "changelog", "quit", "init"]);
	for (const t of shipped) {
		const command = t.name.replace(/\.md$/, "");
		assert.match(command, /^[a-z][a-z0-9-]*$/, `${t.name}: command name`);
		assert.ok(!builtins.has(command), `${t.name}: shadows a built-in or package command`);
		assert.match(t.content, /^---\n(?:.*\n)*?description: .+\n(?:.*\n)*?---\n/, `${t.name}: frontmatter with a description`);
		const body = t.content.replace(/^---[\s\S]*?---\n/, "").trim();
		assert.ok(body.length > 40, `${t.name}: has a prompt body`);
	}
});
