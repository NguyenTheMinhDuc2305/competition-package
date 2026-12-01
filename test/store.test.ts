import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RunStore } from "../src/engine/store.ts";

/** Two real Node processes start lock acquisition at the same instant. Exactly one may own it. */
test("workflow lock acquisition across simultaneous Pi processes is exclusive", async () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-lock-race-"));
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const project = join(dir, String(attempt));
			const barrier = join(dir, `go-${attempt}`);
			const source = `import { existsSync } from "node:fs";
import { RunStore } from ${JSON.stringify(new URL("../src/engine/store.ts", import.meta.url).href)};
console.log("READY");
while (!existsSync(${JSON.stringify(barrier)})) { const until = Date.now() + 2; while (Date.now() < until) {} }
const s = new RunStore(${JSON.stringify(project)});
const got = s.acquire();
console.log(JSON.stringify({ pid: process.pid, ok: got.ok }));
await new Promise((resolve) => setTimeout(resolve, 500));`;
			let ready = 0;
			// Both children announce readiness; the second announcement opens the barrier.
			const children = [0, 1].map(() => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
				return new Promise<string>((resolve, reject) => {
					const timeout = setTimeout(() => { child.kill(); reject(new Error("lock child timed out")); }, 10_000);
					let out = "", err = "", announced = false;
					child.stdout.on("data", (chunk: Buffer) => {
						out += chunk;
						if (!announced && out.includes("READY")) { announced = true; if (++ready === 2) writeFileSync(barrier, "go"); }
					});
					child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
					child.on("close", (code) => { clearTimeout(timeout); code === 0 ? resolve(out) : reject(new Error(`lock child exited ${code}: ${err}`)); });
					child.on("error", reject);
				});
			});
			const results = (await Promise.all(children)).map((out) => JSON.parse(out.trim().split("\n").at(-1)!));
			assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
			const lock = new RunStore(project).readLock()!;
			assert.equal(lock.pid, results.find((r) => r.ok)!.pid);
			assert.equal(existsSync(join(project, ".pi", "competition", "lock.claim")), false);
		}
		const orphan = join(dir, "orphan");
		const claim = join(orphan, ".pi", "competition", "lock.claim");
		mkdirSync(claim, { recursive: true });
		utimesSync(claim, new Date(0), new Date(0));
		assert.throws(() => new RunStore(orphan).acquire(), /lock is being changed/);
		assert.equal(existsSync(claim), true, "even an old claim cannot be safely removed automatically");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
