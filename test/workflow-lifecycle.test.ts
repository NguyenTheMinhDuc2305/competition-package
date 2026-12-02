import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerWorkflow } from "../extensions/workflow.ts";
import { Engine } from "../src/workflow/engine.ts";
import { HEARTBEAT_MS, RunStore } from "../src/engine/store.ts";

for (const heartbeat of [false, true]) test(`${heartbeat ? "heartbeat exception" : "shutdown release exception"} always disposes the engine`, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "competition-lifecycle-"));
	const hooks = new Map<string, (...args: any[]) => any>();
	const messages: string[] = [];
	const bootstrap = new Engine({ projectDir: dir, exec: async () => ({ code: 0, stdout: "", stderr: "" }), runAgent: async () => ({ status: "done", output: "" }) });
	try {
		await bootstrap.start({ name: "test", platform: "other", adopt: false });
		bootstrap.store.release();
		bootstrap.dispose();
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const dispose = t.mock.method(Engine.prototype, "dispose");
		t.mock.method(RunStore.prototype, "release", () => { throw new Error("release failure"); });
		if (heartbeat) t.mock.method(RunStore.prototype, "heartbeat", () => { throw new Error("heartbeat failure"); });
		registerWorkflow({ on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerCommand: () => {} } as unknown as ExtensionAPI);
		const ctx = { cwd: dir, hasUI: true, isIdle: () => true, ui: { setStatus: () => {}, setWidget: () => {}, notify: (m: string) => messages.push(m) } } as unknown as ExtensionContext;
		await hooks.get("session_start")!({}, ctx);
		if (heartbeat) t.mock.timers.tick(HEARTBEAT_MS);
		else hooks.get("session_shutdown")!();
		assert.equal(dispose.mock.callCount(), 1);
		const disposed = dispose.mock.calls[0]!.this as Engine;
		assert.equal(disposed.disposed, true);
		assert.equal(disposed.store.closed, true);
		assert.ok(messages.some((m) => m.includes("release failure")));
		if (heartbeat) assert.ok(messages.some((m) => m.includes("heartbeat failed")));
		hooks.get("session_shutdown")!();
		t.mock.timers.tick(HEARTBEAT_MS * 2);
		assert.equal(dispose.mock.callCount(), 1, "cleanup is idempotent; failed heartbeat cannot leave a zombie interval");
	} finally {
		t.mock.restoreAll();
		t.mock.timers.reset();
		rmSync(dir, { recursive: true, force: true });
	}
});
