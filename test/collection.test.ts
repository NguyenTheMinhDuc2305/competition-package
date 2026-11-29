import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifiedFailedCollection } from "../src/workflow/collection.ts";
import { validateResult } from "../src/workflow/results.ts";

test("legacy collection recovery requires attestation, failed training, cleanup and nonempty in-round local files", () => {
	const project = mkdtempSync(join(tmpdir(), "collect-check-"));
	const localPath = ".pi/competition/runs/r2";
	const result = { summary: "gate failed", status: "failed", localPath, downloadVerified: true, cleanup: { done: true, remaining: [] } };
	const check = (r = result, input = { trainingFailed: true }) => verifiedFailedCollection(project, 2, input, r);
	try {
		assert.equal(check(), false, "missing directory");
		mkdirSync(join(project, localPath), { recursive: true });
		assert.equal(check(), false, "empty directory");
		writeFileSync(join(project, localPath, "empty.log"), "");
		assert.equal(check(), false, "empty files");
		mkdirSync(join(project, localPath, "outputs"));
		writeFileSync(join(project, localPath, "outputs", "run.log"), "failure details");
		assert.equal(check(), true);
		assert.equal(check({ ...result, downloadVerified: false }), false);
		assert.equal(check({ ...result, cleanup: { done: false, remaining: [] } }), false);
		assert.equal(check(result, { trainingFailed: false }), false);
		assert.equal(check({ ...result, localPath: "." }), false, "project root is not an artifact directory");
		assert.equal(check({ ...result, localPath: "../../" }), false);
		const other = join(project, ".pi/competition/runs/r1");
		mkdirSync(other); writeFileSync(join(other, "old.log"), "old run");
		assert.equal(check({ ...result, localPath: other }), false, "another round does not count");
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("junctions cannot make unrelated local files count as collected outputs", () => {
	const project = mkdtempSync(join(tmpdir(), "collect-links-"));
	try {
		const runs = join(project, ".pi/competition/runs");
		mkdirSync(runs, { recursive: true });
		const other = join(project, "other"); mkdirSync(other); writeFileSync(join(other, "old.log"), "not collected");
		const root = join(runs, "r2"); mkdirSync(root);
		symlinkSync(other, join(root, "link"), "junction");
		const base = { downloadVerified: true, cleanup: { done: true } };
		assert.equal(verifiedFailedCollection(project, 2, { trainingFailed: true }, { ...base, localPath: root }), false);
		assert.equal(verifiedFailedCollection(project, 2, { trainingFailed: true }, { ...base, localPath: join(root, "link") }), false);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("collection verification contract rejects wrong types and contradictory success", () => {
	const base = { summary: "collected", status: "ok", localPath: "x", cleanup: { done: true, remaining: [] } };
	assert.equal(validateResult("collect", base).ok, true, "older success results remain valid");
	assert.equal(validateResult("collect", { ...base, downloadVerified: "true" }).ok, false);
	assert.equal(validateResult("collect", { ...base, downloadVerified: false }).ok, false);
	assert.equal(validateResult("collect", { ...base, downloadVerified: true }).ok, true);
});
