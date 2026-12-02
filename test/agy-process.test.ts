import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { quoteWindowsArgument, spawnContained } from "../src/engine/agy-process.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };
async function until(check: () => boolean, timeout = 12_000): Promise<void> {
	const start = Date.now();
	while (!check()) { if (Date.now() - start > timeout) throw new Error("Timed out waiting for fake process"); await sleep(25); }
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "agy job spaces-"));
	const root = join(dir, "fake root.mjs");
	const leaf = join(dir, "fake leaf.mjs");
	const pids = join(dir, "pids.json");
	writeFileSync(leaf, "setInterval(() => {}, 1000);\n");
	writeFileSync(root, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const leaf = spawn(process.execPath, [${JSON.stringify(leaf)}], { detached: process.platform === 'win32', stdio: 'ignore' });
leaf.unref();
writeFileSync(${JSON.stringify(pids)}, JSON.stringify({root: process.pid, leaf: leaf.pid}));
console.log('SUCCESS');
if (process.argv.includes('stay')) setInterval(() => {}, 1000);
`);
	return { dir, root, pids, ids: () => JSON.parse(readFileSync(pids, "utf8")) as { root: number; leaf: number }, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Only fake node processes are launched. Always reap a failed-test fixture as well. */
async function emergencyKill(pid: number | undefined) {
	if (!pid || !alive(pid)) return;
	if (process.platform === "win32") await new Promise<void>((resolve) => {
		const child = spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"], { shell: false, stdio: "ignore", windowsHide: true });
		const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
		const finish = () => { clearTimeout(timer); resolve(); };
		child.once("error", finish); child.once("close", finish);
	});
	else { try { process.kill(pid, "SIGKILL"); } catch { /* exited */ } }
}

for (const cancelled of [false, true]) test(`contained fake tree: ${cancelled ? "cancellation" : "normal root exit"} kills ${process.platform === "win32" ? "detached" : "group"} descendant`, { timeout: 30_000 }, async () => {
	const f = fixture();
	let contained: ReturnType<typeof spawnContained> | undefined;
	try {
		contained = spawnContained(process.execPath, [f.root, ...(cancelled ? ["stay"] : [])], { cwd: f.dir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
		let closed = false, output = "", errors = "";
		contained.child.stdout?.on("data", (d) => { output += String(d); });
		contained.child.stderr?.on("data", (d) => { errors += String(d); });
		contained.child.once("close", () => { closed = true; });
		contained.child.stdin?.end();
		await until(() => existsSync(f.pids) || closed);
		assert.ok(existsSync(f.pids), errors);
		const ids = f.ids();
		if (cancelled) { assert.equal(alive(ids.root), true); assert.equal(alive(ids.leaf), true); }
		else await until(() => output.includes("SUCCESS") && !alive(ids.root));
		const first = contained.cleanup();
		assert.equal(contained.cleanup(), first, "cleanup is idempotent");
		assert.equal(await first, true, errors);
		await until(() => closed);
		await until(() => !alive(ids.root) && !alive(ids.leaf));
		assert.match(output, /SUCCESS/);
	} finally {
		if (contained) await contained.cleanup();
		if (existsSync(f.pids)) { const ids = f.ids(); await emergencyKill(ids.root); await emergencyKill(ids.leaf); }
		await emergencyKill(contained?.child.pid);
		f.dispose();
	}
});

test("native argument quoting and stdin round-trip without leaking wrapper payload env", { timeout: 30_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy quotes-"));
	const file = join(dir, "argv echo.mjs");
	const args = ["", "a b", 'literal"quote', 'slashes\\\\"quote', "C:\\path with spaces\\", "\\", "& echo injected | %PATH% $HOME", "line\nnext", "Unicode café 日本語"];
	writeFileSync(file, `let input=''; for await (const chunk of process.stdin) input += chunk;
console.log(JSON.stringify({args:process.argv.slice(2),input,command:process.env.PI_AGY_COMMAND,control:process.env.PI_AGY_CONTROL}));`);
	const contained = spawnContained(process.execPath, [file, ...args], { cwd: dir, stdio: "pipe" });
	try {
		let output = "", errors = "";
		contained.child.stdout?.on("data", (d) => { output += String(d); });
		contained.child.stderr?.on("data", (d) => { errors += String(d); });
		const exited = new Promise<number | null>((resolve, reject) => { contained.child.once("error", reject); contained.child.once("close", resolve); });
		const prompt = JSON.stringify({ event: "user", message: { role: "user", content: "stdin only: \" & % secret-shaped text" } }) + "\n";
		contained.child.stdin?.end(prompt);
		assert.equal(await exited, 0, errors);
		assert.equal(await contained.cleanup(), true, errors);
		assert.deepEqual(JSON.parse(output), { args, input: prompt });
	} finally { await contained.cleanup(); await emergencyKill(contained.child.pid); rmSync(dir, { recursive: true, force: true }); }
});

test("Windows quoting examples and shell rejection", () => {
	assert.equal(quoteWindowsArgument(""), '""');
	assert.equal(quoteWindowsArgument("a b"), '"a b"');
	assert.equal(quoteWindowsArgument('a"b'), '"a\\"b"');
	assert.equal(quoteWindowsArgument("C:\\x\\"), '"C:\\x\\\\"');
	assert.throws(() => spawnContained("not-run", [], { shell: true }), /shell/);
	assert.throws(() => spawnContained("not-run", ["nul\0byte"], {}), /Invalid/);
	if (process.platform === "win32") assert.throws(() => spawnContained("unsafe.cmd", [], {}), /native executable/);
});

test("cancellation during Windows wrapper startup cannot launch an uncontained root", { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
	const f = fixture();
	const contained = spawnContained(process.execPath, [f.root, "stay"], { cwd: f.dir, stdio: "pipe" });
	try {
		contained.child.stdout?.resume(); contained.child.stderr?.resume();
		contained.child.stdin?.on("error", () => {});
		contained.child.stdin?.end();
		assert.equal(await contained.cleanup(), true);
		assert.equal(existsSync(f.pids), false, "stop marker is checked before native child creation");
	} finally { await contained.cleanup(); await emergencyKill(contained.child.pid); f.dispose(); }
});

test("failed native launch is bounded, does not echo argv, and leaves no process", { timeout: 30_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy missing-"));
	const contained = spawnContained(join(dir, "missing.exe"), ["SECRET_ARG"], { cwd: dir, stdio: "pipe" });
	try {
		let errors = "";
		contained.child.stderr?.on("data", (d) => { errors += String(d); });
		contained.child.stdout?.resume();
		const closed = new Promise<void>((resolve) => contained.child.once("close", () => resolve()));
		contained.child.stdin?.on("error", () => {});
		contained.child.stdin?.end();
		await closed;
		assert.equal(await contained.cleanup(), true, errors);
		assert.doesNotMatch(errors, /SECRET_ARG/);
	} finally { await contained.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

for (const duringStartup of [false, true]) test(`Windows wrapper follows parent Pi death ${duringStartup ? "before child launch" : "with root and detached child alive"}`, { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
	const f = fixture();
	const parentFile = join(f.dir, "fake parent.mjs");
	const wrapperInfo = join(f.dir, "wrapper.json");
	const moduleUrl = new URL("../src/engine/agy-process.ts", import.meta.url).href;
	writeFileSync(parentFile, `import { spawnContained } from ${JSON.stringify(moduleUrl)};
import { writeFileSync } from 'node:fs';
const contained = spawnContained(process.execPath, [${JSON.stringify(f.root)}, 'stay'], {cwd: ${JSON.stringify(f.dir)}, stdio: 'pipe'});
contained.child.stdout.resume(); contained.child.stderr.resume(); contained.child.stdin.end();
writeFileSync(${JSON.stringify(wrapperInfo)}, JSON.stringify({pid: contained.child.pid}));
setInterval(() => {}, 1000);
`);
	// Keep helper control/compile scratch files inside the disposable fixture, even if Pi dies.
	const parent = spawn(process.execPath, [parentFile], { shell: false, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
		env: { ...process.env, TEMP: f.dir, TMP: f.dir, TMPDIR: f.dir } });
	let errors = "";
	parent.stderr?.on("data", (chunk) => { errors += String(chunk); });
	parent.once("error", (error) => { errors += error.message; });
	let wrapperPid: number | undefined;
	try {
		await until(() => existsSync(wrapperInfo));
		wrapperPid = (JSON.parse(readFileSync(wrapperInfo, "utf8")) as { pid: number }).pid;
		assert.equal(alive(wrapperPid), true, errors);
		if (!duringStartup) {
			await until(() => existsSync(f.pids));
			assert.equal(alive(f.ids().root), true);
			assert.equal(alive(f.ids().leaf), true);
		}
		// Terminate ONLY the Node parent, not /T and not the wrapper. The wrapper itself
		// must detect the signaled process handle and empty/close its Job without cleanup().
		parent.kill("SIGKILL");
		await until(() => !alive(parent.pid!) && !alive(wrapperPid!));
		if (duringStartup) assert.equal(existsSync(f.pids), false, "dead parent during wrapper initialization must prevent any child launch");
		else await until(() => !alive(f.ids().root) && !alive(f.ids().leaf));
	} finally {
		await emergencyKill(parent.pid);
		await emergencyKill(wrapperPid);
		if (existsSync(f.pids)) { const ids = f.ids(); await emergencyKill(ids.root); await emergencyKill(ids.leaf); }
		f.dispose();
	}
});

test("externally killing Windows wrapper kills its Job but cannot fake cleanup confirmation", { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
	const f = fixture();
	const contained = spawnContained(process.execPath, [f.root, "stay"], { cwd: f.dir, stdio: "pipe" });
	try {
		contained.child.stdout?.resume(); contained.child.stderr?.resume(); contained.child.stdin?.end();
		await until(() => existsSync(f.pids));
		const ids = f.ids();
		// Kill ONLY the wrapper (not /T): the Job itself must kill detached descendants.
		contained.child.kill("SIGKILL");
		assert.equal(await contained.cleanup(), false, "no native cleanup marker after external wrapper death");
		await until(() => !alive(ids.root) && !alive(ids.leaf));
	} finally {
		await contained.cleanup();
		if (existsSync(f.pids)) { const ids = f.ids(); await emergencyKill(ids.root); await emergencyKill(ids.leaf); }
		await emergencyKill(contained.child.pid); f.dispose();
	}
});
