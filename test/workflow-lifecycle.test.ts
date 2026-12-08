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
		registerWorkflow({ on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerCommand: () => {}, registerMessageRenderer: () => {} } as unknown as ExtensionAPI);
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

test("the extension removes its report messages from the model's context and renders them compactly", () => {
	const hooks = new Map<string, (...args: any[]) => any>();
	const renderers = new Map<string, (...args: any[]) => any>();
	registerWorkflow({
		on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler),
		registerCommand: () => {},
		registerMessageRenderer: (type: string, r: (...args: any[]) => any) => renderers.set(type, r),
	} as unknown as ExtensionAPI);
	const messages = [
		{ role: "user", content: "go", timestamp: 1 },
		{ role: "custom", customType: "competition-report", content: "⏳ Training progress · r1.train", display: true, timestamp: 2 },
		{ role: "custom", customType: "something-else", content: "x", display: true, timestamp: 3 },
	];
	assert.deepEqual(hooks.get("context")!({ type: "context", messages }).messages.map((m: { timestamp: number }) => m.timestamp), [1, 3]);
	assert.equal(hooks.get("context")!({ type: "context", messages: [messages[0]] }), undefined, "unchanged context is left alone");
	const theme = { fg: (_c: string, t: string) => t };
	const text = ["head", ...Array.from({ length: 10 }, (_, i) => `l${i}`)].join("\n");
	const lines = renderers.get("competition-report")!({ role: "custom", customType: "competition-report", content: text, display: true, timestamp: 1 }, { expanded: false, outputPad: 0 }, theme).render(80).map((l: string) => l.trim()).filter(Boolean);
	assert.deepEqual(lines, ["head", "l0", "l1", "l2", "l3", "l4", "l5", "… 4 more line(s)"]);
});
