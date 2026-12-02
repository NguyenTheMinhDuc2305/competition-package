import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agyEnvironment, buildAgyCommand, DEFAULT_AGY_MODEL, findAgy, runAgy } from "../src/engine/agy.ts";
import { spawnContained } from "../src/engine/agy-process.ts";

const fakeSource = `import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const get = f => args[args.indexOf(f)+1];
if (get('--input-format') !== 'stream-json' || get('--output-format') !== 'stream-json') throw Error('wrong flags');
let input = ''; for await (const c of process.stdin) input += c;
const msg = JSON.parse(input.trim());
if (msg.event !== 'user' || msg.message.role !== 'user') throw Error('wrong message');
const task = msg.message.content;
const conv = args.includes('--conversation') ? get('--conversation') : undefined;
if (conv === 'stale-id') { console.error('conversation not found: stale-id'); process.exit(1); }
if (task === 'slow' || task === 'tree') {
 if (task === 'tree') spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'});
 setInterval(()=>{},1000);
} else {
 if (task === 'invalid') console.log('not JSON');
 else if (task === 'no-result') console.log(JSON.stringify({event:'init'}));
 else {
 let orphanPid;
 if (task === 'orphan') { const orphan=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:process.platform==='win32',stdio:'ignore'});orphanPid=orphan.pid;orphan.unref(); }
 const r = {status: task === 'error' ? 'ERROR' : 'SUCCESS', error: task === 'error' ? 'quota exhausted' : undefined,
  response: JSON.stringify({task, orphanPid, conv: conv ?? 'new', cwd: process.cwd(), envKeys:Object.keys(process.env)}),
  conversation_id: task === 'no-id' ? undefined : (conv ?? 'conv-001'), num_turns:2,
  usage:{input_tokens:12,output_tokens:6,cache_read_tokens:5}};
 const line = JSON.stringify({event:'result',result:r});
 if (task === 'split') { process.stdout.write(line.slice(0,15)); await new Promise(r=>setTimeout(r,25)); process.stdout.write(line.slice(15)+'\\n'); }
 else console.log(line);
 if (task === 'duplicate') console.log(line);
 if (task === 'nonzero') process.exitCode=3;
 if (task === 'linger') setInterval(()=>{},1000);
 }
}
`;
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "competition-agy-test-"));
	const fake = join(dir, "fake.mjs"); writeFileSync(fake, fakeSource);
	return { dir, env: { ...process.env, AGY_CLI: fake }, session: join(dir, ".pi", "competition", "agy-session.json"), clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test("findAgy resolves native executable, explicit override, and fallback", () => {
	const dir = mkdtempSync(join(tmpdir(), "competition-agy-find-"));
	try {
		const exe = process.platform === "win32" ? "agy.exe" : "agy";
		const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, PATH: dir };
		assert.equal(findAgy(env), "agy");
		writeFileSync(join(dir, exe), "");
		assert.equal(findAgy(env), join(dir, exe));
		assert.equal(findAgy({ ...env, AGY_CLI: join(dir, "missing.exe") }), join(dir, "missing.exe"));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
test("prompt never appears in argv; no shell wrappers or permission bypass", () => {
	const task = 'Review "quotes" & | < > %PATH% $(echo no)\nUnicode: tiếng Việt';
	const c = buildAgyCommand("agy.exe", task, DEFAULT_AGY_MODEL, "id-1");
	assert.ok(!c.args.includes(task));
	assert.ok(c.args.includes("--print="));
	assert.ok(c.args.includes("stream-json"));
	assert.ok(!c.args.includes("accept-edits"));
	assert.ok(!c.args.includes("--dangerously-skip-permissions"));
	assert.equal(c.args.at(-1), "id-1");
	assert.throws(() => buildAgyCommand("unsafe.cmd", task, DEFAULT_AGY_MODEL), /unsupported/);
	assert.throws(() => buildAgyCommand("unsafe.bat", task, DEFAULT_AGY_MODEL), /unsupported/);
	assert.equal(buildAgyCommand("fake.mjs", task, DEFAULT_AGY_MODEL).file, process.execPath);
});
test("environment allowlist excludes infrastructure secrets and Node code hooks", () => {
	assert.deepEqual(agyEnvironment({ PATH: "bin", USERPROFILE: "home", KAGGLE_API_TOKEN: "secret", ANTHROPIC_API_KEY: "secret", SSH_AUTH_SOCK: "sock", NODE_OPTIONS: "--import bad", AWS_SECRET_ACCESS_KEY: "secret", CUSTOM_SECRET: "secret" }), { PATH: "bin", USERPROFILE: "home" });
});
test("headless turns preserve prompt and conversation, neutral cwd, usage and UI callback isolation", async () => {
	const f = fixture();
	try {
		const task = 'Review "quotes" & | < > %PATH% $(echo no)\nUnicode: tiếng Việt';
		const progress: any[] = [];
		const r1 = await runAgy({ projectDir: f.dir, env: { ...f.env, SECRET_TRAINING_TOKEN: "not forwarded" }, task, onProgress: p => { progress.push(p); if(p.status==='running') throw Error('UI'); } });
		assert.equal(r1.status, "done", r1.error);
		assert.equal(r1.conversationId, "conv-001");
		const out = JSON.parse(r1.output);
		assert.equal(out.task, task);
		assert.equal(out.conv, "new");
		assert.notEqual(out.cwd, f.dir);
		assert.ok(!out.envKeys.includes("SECRET_TRAINING_TOKEN"));
		assert.equal(progress.at(-1).usage.cacheRead, 5);
		const r2 = await runAgy({ projectDir: f.dir, env: f.env, task: "next" });
		assert.equal(r2.status, "done");
		assert.equal(JSON.parse(r2.output).conv, r1.conversationId);
		assert.equal(JSON.parse(readFileSync(f.session, "utf8")).runs, 2);
		assert.ok(!existsSync(join(f.dir, ".pi", "competition", "results")));
	} finally { f.clean(); }
});
test("stale conversation retries once fresh, never resurrects stale ID", async () => {
	const f = fixture();
	try {
		mkdirSync(join(f.dir, ".pi", "competition"), { recursive: true });
		const save = () => writeFileSync(f.session, JSON.stringify({ conversationId: "stale-id", model: DEFAULT_AGY_MODEL, runs: 3 }));
		save();
		const r = await runAgy({ projectDir: f.dir, env: f.env, task: "retry" });
		assert.equal(r.status, "done", r.error);
		assert.equal(JSON.parse(r.output).conv, "new");
		assert.equal(JSON.parse(readFileSync(f.session, "utf8")).runs, 1);
		save();
		const missing = await runAgy({ projectDir: f.dir, env: f.env, task: "no-id" });
		assert.equal(missing.status, "failed");
		assert.match(missing.error!, /conversation_id/);
		assert.equal(JSON.parse(readFileSync(f.session, "utf8")), null);
	} finally { f.clean(); }
});
test("model change starts a fresh conversation", async () => {
	const f = fixture();
	try {
		await runAgy({ projectDir: f.dir, env: f.env, task: "first" });
		const r = await runAgy({ projectDir: f.dir, env: f.env, task: "next", model: "other-model" });
		assert.equal(r.status, "done");
		assert.equal(JSON.parse(r.output).conv, "new");
	} finally { f.clean(); }
});
for (const task of ["error", "invalid", "no-result", "duplicate", "nonzero", "no-id"]) {
	test(`reject ${task} without session or accepted output`, async () => {
		const f = fixture();
		try {
			const r = await runAgy({ projectDir: f.dir, env: f.env, task });
			assert.equal(r.status, "failed", JSON.stringify(r));
			assert.equal(r.output, "");
			assert.ok(!existsSync(f.session));
		} finally { f.clean(); }
	});
}
test("split stream records parse correctly and completed-but-lingering process is cleaned up", async () => {
	const f = fixture();
	try {
		assert.equal((await runAgy({ projectDir: f.dir, env: f.env, task: "split" })).status, "done");
		const start = Date.now();
		const r = await runAgy({ projectDir: f.dir, env: f.env, task: "linger", timeoutMs: 10000 });
		assert.equal(r.status, "done", r.error);
		assert.ok(Date.now() - start < 8500);
	} finally { f.clean(); }
});
test("timeout and abort clean up process tree, pre-abort does not start", async () => {
	const f = fixture();
	try {
		const timeout = await runAgy({ projectDir: f.dir, env: f.env, task: "tree", timeoutMs: 400 });
		assert.equal(timeout.status, "failed");
		assert.match(timeout.error!, /timed out/);
		const ac = new AbortController();
		const promise = runAgy({ projectDir: f.dir, env: f.env, task: "slow", signal: ac.signal });
		setTimeout(() => ac.abort(), 200);
		assert.equal((await promise).status, "aborted");
		assert.equal((await runAgy({ projectDir: f.dir, env: f.env, task: "first", signal: ac.signal })).status, "aborted");
		assert.ok(!existsSync(f.session));
	} finally { f.clean(); }
});
test("normal completion also kills surviving descendants before returning done", async () => {
	const f = fixture();
	try {
		const r = await runAgy({ projectDir: f.dir, env: f.env, task: "orphan" });
		assert.equal(r.status, "done", r.error);
		const pid = JSON.parse(r.output).orphanPid;
		assert.equal(typeof pid, "number");
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	} finally { f.clean(); }
});

test("unconfirmed cleanup persists a blocking guard and never publishes a session or retries", async () => {
	const f = fixture();
	try {
		let calls = 0;
		const r = await runAgy({ projectDir: f.dir, env: f.env, task: "ok", spawnContained: (...args) => {
			calls++;
			const p = spawnContained(...args);
			return { child: p.child, cleanup: async () => { await p.cleanup(); return false; } };
		} });
		assert.equal(r.cleanupFailed, true);
		assert.equal(r.status, "failed");
		assert.equal(r.output, "");
		assert.ok(!existsSync(f.session));
		assert.ok(existsSync(join(f.dir, ".pi", "competition", "agy-process-unresolved.json")));
		assert.equal((await runAgy({ projectDir: f.dir, env: f.env, task: "retry" })).cleanupFailed, true);
		assert.equal(calls, 1);
	} finally { f.clean(); }
});

test("persisted lease blocks a replacement module while old cleanup is pending", async () => {
	const f = fixture();
	let release!: () => void;
	const held = new Promise<void>(r => { release = r; });
	let entered!: () => void;
	const cleaning = new Promise<void>(r => { entered = r; });
	const ac = new AbortController();
	const old = runAgy({ projectDir: f.dir, env: f.env, task: "slow", signal: ac.signal, spawnContained: (...args) => {
		const p = spawnContained(...args);
		return { child: p.child, cleanup: async () => { const ok = await p.cleanup(); entered(); await held; return ok; } };
	} });
	try {
		ac.abort();
		await cleaning;
		const freshModule = await import(`../src/engine/agy.ts?reload-test=${Date.now()}`);
		const replacement = await freshModule.runAgy({ projectDir: f.dir, env: f.env, task: "replacement" });
		assert.equal(replacement.status, "failed");
		assert.equal(replacement.cleanupFailed, true);
		assert.match(replacement.error!, /lease/);
		assert.ok(!existsSync(f.session));
		release();
		assert.equal((await old).status, "aborted");
		assert.ok(!existsSync(join(f.dir, ".pi", "competition", "agy-process-lease.json")));
		const next = await freshModule.runAgy({ projectDir: f.dir, env: f.env, task: "safe now" });
		assert.equal(next.status, "done", next.error);
	} finally { release(); await old; f.clean(); }
});

test("one active turn per project; missing executable and wrapper fail clearly", async () => {
	const f = fixture();
	try {
		const ac = new AbortController();
		const one = runAgy({ projectDir: f.dir, env: f.env, task: "slow", signal: ac.signal });
		assert.match((await runAgy({ projectDir: f.dir, env: f.env, task: "second" })).error!, /already running/);
		ac.abort(); await one;
		assert.match((await runAgy({ projectDir: f.dir, env: { AGY_CLI: join(f.dir, "missing.exe") }, task: "x" })).error!, /not found/);
		writeFileSync(join(f.dir, "wrapper.cmd"), "");
		assert.match((await runAgy({ projectDir: f.dir, env: { AGY_CLI: join(f.dir, "wrapper.cmd") }, task: "x" })).error!, /unsupported/);
	} finally { f.clean(); }
});
