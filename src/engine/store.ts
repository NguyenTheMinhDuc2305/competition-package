/**
 * Files of a run under <repo>/.pi/competition/: state.json (atomic), journal.jsonl (append-only),
 * lock.json (one Pi process drives the run). No Pi imports.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunState, Step } from "./types.ts";

export const WORKFLOW_VERSION = 1;
export const LOCK_STALE_MS = 2 * 60_000;
export const HEARTBEAT_MS = 30_000;

export function writeFileAtomic(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text);
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(tmp, path);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt < 10 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
				const until = Date.now() + 20 * (attempt + 1);
				while (Date.now() < until) {
					// Windows: another process holds the file for a moment
				}
				continue;
			}
			try {
				unlinkSync(tmp);
			} catch {
				// ignore
			}
			throw error;
		}
	}
}

export function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as T;
	} catch {
		return undefined;
	}
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface LockInfo {
	pid: number;
	startedAt: string;
	heartbeat: number;
}

export class RunStore {
	readonly dir: string;
	readonly projectDir: string;
	#now: () => number;
	#alive: (pid: number) => boolean;
	#pid: number;
	/** Closed (its engine was disposed on reload or exit): nothing is written any more. */
	#closed = false;

	constructor(projectDir: string, options: { now?: () => number; isAlive?: (pid: number) => boolean; pid?: number } = {}) {
		this.projectDir = projectDir;
		this.dir = join(projectDir, ".pi", "competition");
		this.#now = options.now ?? Date.now;
		this.#alive = options.isAlive ?? processAlive;
		this.#pid = options.pid ?? process.pid;
	}

	path(...parts: string[]): string {
		return join(this.dir, ...parts);
	}
	get statePath() {
		return this.path("state.json");
	}

	exists(): boolean {
		return existsSync(this.statePath);
	}

	load(): RunState | undefined {
		return readJson<RunState>(this.statePath);
	}

	/** Stop writing for good: a disposed engine must not overwrite what its successor saves. */
	close(): void {
		this.#closed = true;
	}
	get closed(): boolean {
		return this.#closed;
	}

	/** Save the whole state and journal what changed. */
	save(state: RunState, event: string, detail?: Record<string, unknown>): void {
		if (this.#closed) return;
		state.updatedAt = new Date(this.#now()).toISOString();
		this.journal(event, detail);
		writeFileAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
	}

	journal(event: string, detail?: Record<string, unknown>): void {
		if (this.#closed) return;
		mkdirSync(this.dir, { recursive: true });
		appendFileSync(this.path("journal.jsonl"), `${JSON.stringify({ at: new Date(this.#now()).toISOString(), pid: this.#pid, event, ...detail })}\n`);
	}

	// ---- results written by agents ------------------------------------------------------------------

	resultPath(step: Step): string {
		return this.path("results", `${step.key}.json`);
	}

	readResult(step: Step): { value?: Record<string, unknown>; error?: string } {
		const path = this.resultPath(step);
		if (!existsSync(path)) return { error: `no result file at ${path}` };
		try {
			const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
			if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "the result file is not a JSON object" };
			return { value };
		} catch (error) {
			return { error: `the result file is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
		}
	}

	/** Move a result aside so a re-run cannot accept it (explicit /run retry). */
	staleResult(step: Step): void {
		if (this.#closed) return;
		const path = this.resultPath(step);
		if (existsSync(path)) renameSync(path, `${path}.${this.#now()}.stale`);
	}

	// ---- lock -------------------------------------------------------------------------------------

	readLock(): LockInfo | undefined {
		return readJson<LockInfo>(this.path("lock.json"));
	}

	lockHolder(): LockInfo | undefined {
		const lock = this.readLock();
		if (!lock || lock.pid === this.#pid) return undefined;
		const stale = this.#now() - lock.heartbeat > LOCK_STALE_MS || !this.#alive(lock.pid);
		return stale ? undefined : lock;
	}

	/** Take the lock unless another live process holds it. Returns the holder when refused. */
	acquire(): { ok: true; tookOverFrom?: number } | { ok: false; holder: LockInfo } {
		const holder = this.lockHolder();
		if (holder) return { ok: false, holder };
		const previous = this.readLock();
		const mine = previous?.pid === this.#pid;
		writeFileAtomic(this.path("lock.json"), JSON.stringify({ pid: this.#pid, startedAt: mine ? previous!.startedAt : new Date(this.#now()).toISOString(), heartbeat: this.#now() }));
		return previous && !mine ? { ok: true, tookOverFrom: previous.pid } : { ok: true };
	}

	heartbeat(): void {
		const lock = this.readLock();
		if (lock?.pid === this.#pid) writeFileAtomic(this.path("lock.json"), JSON.stringify({ ...lock, heartbeat: this.#now() }));
	}

	release(): void {
		const lock = this.readLock();
		if (lock?.pid === this.#pid) {
			try {
				unlinkSync(this.path("lock.json"));
			} catch {
				// already gone
			}
		}
	}
}
