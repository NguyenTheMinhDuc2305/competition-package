import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatInventory, hasEarlierWork, scanProject } from "../src/adopt.ts";
import { missingPrerequisites } from "../src/prereqs.ts";

function withDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "competition-adopt-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const put = (dir: string, path: string, text = "x") => {
	mkdirSync(join(dir, path, ".."), { recursive: true });
	writeFileSync(join(dir, path), text);
};

test("a new repository (README only) is not adopted", () => {
	withDir((dir) => {
		put(dir, "README.md", "# My repo");
		const inv = scanProject(dir);
		assert.equal(hasEarlierWork(inv), false);
		assert.equal(inv.git, undefined, "not a git repository");
	});
});

test("earlier work is found and classified; tool folders are skipped", () => {
	withDir((dir) => {
		put(dir, "COMPETITION.md");
		put(dir, "PLAN.md");
		put(dir, "src/train.py");
		put(dir, "notebooks/eda.ipynb");
		put(dir, "models/fold0.pt");
		put(dir, "outputs/lgbm.pkl");
		put(dir, "submissions/submission_v3.csv");
		put(dir, "docs/Overview.md");
		put(dir, "wandb/run-1/files/config.yaml");
		put(dir, "node_modules/x/index.py"); // skipped
		put(dir, ".venv/lib/site.py"); // skipped
		put(dir, ".pi/prompts/plan.md"); // ours, skipped
		put(dir, "deep/notes.md"); // notes only at the top levels
		const inv = scanProject(dir, new Date("2026-11-28T00:00:00Z"));
		assert.equal(inv.scannedAt, "2026-11-28T00:00:00.000Z");
		assert.deepEqual(inv.notes, ["COMPETITION.md", "deep/notes.md", "PLAN.md"]);
		assert.deepEqual(inv.code, ["notebooks/eda.ipynb", "src/train.py"]);
		assert.deepEqual(inv.weights, ["models/fold0.pt", "outputs/lgbm.pkl"]);
		assert.deepEqual(inv.submissions, ["submissions/submission_v3.csv"]);
		assert.deepEqual(inv.docs, ["docs/Overview.md"]);
		assert.deepEqual(inv.tracking, ["wandb"]);
		assert.equal(inv.truncated, false);
		assert.ok(hasEarlierWork(inv));
		const text = formatInventory(inv);
		assert.match(text, /code\/notebooks: 2 \(notebooks\/eda\.ipynb, src\/train\.py\)/);
		assert.match(text, /submission files: 1/);
	});
});

test("git history is summarised when the repository has commits", () => {
	withDir((dir) => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
		try {
			git("init", "-q");
			git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
			git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "two");
		} catch {
			return; // git not installed: nothing to check
		}
		const inv = scanProject(dir);
		assert.equal(inv.git?.commits, 2);
		assert.ok(inv.git?.lastCommit);
		assert.equal(hasEarlierWork(inv), false, "commits alone are not competition work");

		// A subfolder without its own .git does not inherit the parent repository's git history.
		const sub = join(dir, "sub-project");
		mkdirSync(sub, { recursive: true });
		put(sub, "README.md", "# Child");
		assert.equal(scanProject(sub).git, undefined, "parent .git is ignored");
	});
});

test("required packages are recognised by their tool and command", () => {
	assert.deepEqual(missingPrerequisites(["read", "subagent"], ["pool", "init"]), []);
	const both = missingPrerequisites(["read"], ["init"]);
	assert.equal(both.length, 2);
	assert.match(both[0]!, /custom-pi-subagent-package/);
	assert.match(both[1]!, /custom-multi-account-package/);
});
