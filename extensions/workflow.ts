/**
 * Pi glue for the durable competition workflow:
 *
 *   /run start <url|name> [...]   start the workflow in this repository (see START_USAGE)
 *   /run status                   where it is: running, sleeping (next check), waiting for you, recent steps
 *   /run done <step>              you did what a waiting step asked (Colab run, manual cleanup, …)
 *   /run retry <step>             run a step's agent again
 *   /run skip <step> <reason>     explicitly skip a blocked submission without uploading
 *   /run stop [--now]             stop (--now also stops the agent working now; its step re-runs later)
 *   /run resume                   continue a stopped workflow, automatically (Pi's own /resume is for sessions)
 *   /step                         run exactly one step now
 *   /autoloop [on|off]            keep running steps by itself (resumed when Pi starts)
 *   /run report-every <d|off|default>  how often training progress is reported in the chat
 *   /run validation [rebuild]     the shared evaluation standard; rebuild = build and verify it at the next round start
 *   /run deadline [continue|final|stop]  the deadline notice, and your answer to it (nothing new starts until you answer)
 *
 * Reports (training start, progress at each check and end; submissions, scores; the deadline
 * notice) are posted into the main chat as custom messages ("competition-report"): no model call,
 * no turn, and removed from the model's context.
 *
 * Agents run through custom-pi-subagent-package (pi.events "subagents:run"): each keeps its own
 * session, model/account and MCP servers. Waiting (training, scores, quotas, busy GPUs, the daily
 * submission limit) uses a timer inside Pi: nothing runs while Pi is closed; when it starts again, overdue checks run
 * at once.
 */
import { type ExtensionAPI, type ExtensionContext, getAgentDir, getShellConfig, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasEarlierWork, scanProject } from "../src/adopt.ts";
import { type CheckShell, defaultExec, parseCheck } from "../src/engine/checkers.ts";
import { HEARTBEAT_MS } from "../src/engine/store.ts";
import { type AgentRun, DEADLINE_CHOICES, Engine } from "../src/workflow/engine.ts";
import { clock, type LiveView, renderLive, STEP_TITLES } from "../src/workflow/live.ts";
import { REPORT_TYPE, type ReportMeta, withoutReports } from "../src/workflow/reports.ts";
import { parseStartArgs } from "../src/workflow/start-args.ts";

const PREFIX = "competition";
const SUBAGENTS_RUN = "subagents:run";
const MAX_TIMER_MS = 60 * 60_000;
const BUSY_RETRY_MS = 30_000;
const LIVE_KEY = "competition-live";
const HOLD_KEY = "competition-deadline";
const LIVE_REFRESH_MS = 1000;
const REQUIRED_AGENTS = ["scout", "researcher", "critic", "planner", "solver", "trainer", "reviewer", "submitter"];

export function registerWorkflow(pi: ExtensionAPI) {
	let engine: Engine | undefined;
	let ctxRef: ExtensionContext | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let driving = false;

	const say = (ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" | "error" = "info") => {
		try {
			if (ctx?.hasUI) ctx.ui.notify(message, level);
			else (level === "error" ? console.error : console.log)(message);
		} catch {
			// UI gone
		}
	};
	const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

	const setStatus = (text: string | undefined) => {
		try {
			if (ctxRef?.hasUI) ctxRef.ui.setStatus(PREFIX, text);
		} catch {
			// UI gone
		}
	};

	const statusLine = (e: Engine): string | undefined => {
		const s = e.state;
		if (!s) return undefined;
		if (e.busy) return `🏁 ${e.busy.key} · ${e.busy.agent}`;
		if (s.status !== "active") return `🏁 ${s.status}`;
		if (e.holdText() && !s.draining) return "🏁 ⏰ waits for /run deadline continue|final|stop";
		const waiting = s.steps.find((x) => x.status === "waiting_user");
		if (waiting) return `🏁 ⏸ ${waiting.key} needs you`;
		const next = e.nextWakeAt();
		const sleeping = s.steps.find((x) => x.status === "sleeping");
		if (sleeping && next) return `🏁 ⏳ ${sleeping.key} · ${clock(next)}`;
		return `🏁 round ${s.round}${s.autoloop ? " · auto" : ""}`;
	};
	/** The line above the editor while the workflow waits for the user's answer to the deadline notice. */
	const refreshHold = () => {
		try {
			const e = engine;
			const hold = e?.state?.status === "active" && !e.state.draining ? e.holdText() : undefined;
			if (ctxRef?.hasUI) ctxRef.ui.setWidget(HOLD_KEY, hold ? [`⏰ competition: ${hold}`] : undefined);
		} catch {
			// UI gone
		}
	};
	const refreshStatus = () => {
		if (!engine) return;
		setStatus(statusLine(engine));
		refreshHold();
	};

	// ---- live progress panel (above the editor, while an agent works) ------------------------------------

	let live: { step: { key: string; agent: string; round: number; title: string }; view?: LiveView; startedAt: number; timer: ReturnType<typeof setInterval> } | undefined;

	const renderPanel = () => {
		if (!live) return;
		try {
			if (ctxRef?.hasUI) ctxRef.ui.setWidget(LIVE_KEY, renderLive(live.step, live.view, live.startedAt, Date.now()));
		} catch {
			// UI gone
		}
	};
	const openPanel = (agent: string) => {
		closePanel();
		const busy = engine?.busy;
		if (!busy || !ctxRef?.hasUI) return;
		const timer = setInterval(renderPanel, LIVE_REFRESH_MS);
		timer.unref?.();
		live = { step: { key: busy.key, agent, round: busy.round, title: STEP_TITLES[busy.kind] ?? busy.kind }, startedAt: Date.now(), timer };
		renderPanel();
	};
	const closePanel = () => {
		if (!live) return;
		clearInterval(live.timer);
		live = undefined;
		try {
			if (ctxRef?.hasUI) ctxRef.ui.setWidget(LIVE_KEY, undefined);
		} catch {
			// UI gone
		}
	};

	/** Run one agent through custom-pi-subagent-package, with the live panel. */
	const runAgent = (agent: string, task: string, signal?: AbortSignal): Promise<AgentRun> => {
		const forwardProgress = (key: string | undefined) => (view: LiveView) => {
			if (live && live.step.key === key) {
				live.view = view;
				renderPanel();
			}
			const last = view.items?.at(-1);
			const what = last?.kind === "tool" ? last.summary : undefined;
			if (key) setStatus(`🏁 ${key} · ${agent}${what ? ` · ${what.slice(0, 40)}` : ""}`);
		};
		return new Promise((resolve) => {
			if (!pi.getAllTools().some((t) => t.name === "subagent")) {
				resolve({ status: "failed", output: "", error: "custom-pi-subagent-package is not loaded" });
				return;
			}
			openPanel(agent);
			const key = engine?.busy?.key;
			pi.events.emit(SUBAGENTS_RUN, {
				agent,
				task,
				signal,
				onProgress: forwardProgress(key),
				reply: (r: AgentRun) => {
					closePanel();
					resolve(r);
				},
			});
		});
	};

	/**
	 * The bash Pi's bash tool uses (settings `shellPath`, else Git Bash on Windows): `command` checks run
	 * in it, so they behave as when the agent tried them. Resolved once per engine.
	 */
	const bashFor = (ctx: ExtensionContext): (() => CheckShell | undefined) => {
		let resolved: { shell?: CheckShell } | undefined;
		return () => {
			if (!resolved) {
				try {
					const custom = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() }).getShellPath();
					const config = getShellConfig(custom);
					// Only bash that takes the command as an argument (-c); the legacy WSL launcher reads stdin.
					resolved = config.commandTransport === "stdin" ? {} : { shell: { shell: config.shell, args: config.args } };
				} catch {
					resolved = {}; // no bash: the platform shell, as before
				}
			}
			return resolved.shell;
		};
	};

	/**
	 * A training report into the main chat: shown, never sent to the model (see the context handler),
	 * and it never starts a turn. Idle: appended at once. While a turn streams: Pi appends it when the
	 * turn ends (triggerTurn: false). Without a UI (pi -p) it is also printed. Errors reach the engine,
	 * which logs them and carries on.
	 */
	const postReport = (text: string, meta: ReportMeta) => {
		pi.sendMessage({ customType: REPORT_TYPE, content: text, display: true, details: meta }, { triggerTurn: false });
		if (ctxRef && !ctxRef.hasUI) console.log(text);
	};

	const getEngine = (ctx: ExtensionContext): Engine => {
		ctxRef = ctx;
		if (!engine || engine.store.projectDir !== ctx.cwd) {
			engine = new Engine({ projectDir: ctx.cwd, runAgent, exec: defaultExec, checkShell: bashFor(ctx), log: (m, level) => say(ctxRef, m, level), report: postReport });
		}
		return engine;
	};

	// ---- training reports in the main chat -------------------------------------------------------------

	// Reports are for the user: keep them out of every model request (no tokens, no influence).
	pi.on("context", (event) => {
		const kept = withoutReports(event.messages);
		return kept ? { messages: kept } : undefined;
	});

	// Compact view: the first line highlighted, up to 6 more lines (all when expanded).
	pi.registerMessageRenderer(REPORT_TYPE, (message, { expanded }, theme) => {
		const raw = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		const [head = "", ...rest] = raw.split("\n");
		// The deadline notice is always shown whole: its last lines are the commands to answer with.
		const whole = expanded || (message.details as ReportMeta | undefined)?.kind === "deadline";
		const shown = whole ? rest : rest.slice(0, 6);
		const more = rest.length - shown.length;
		const body = [...shown.map((l) => theme.fg("muted", `  ${l}`)), ...(more > 0 ? [theme.fg("dim", `  … ${more} more line(s)`)] : [])];
		return new Text([theme.fg("accent", head), ...body].join("\n"), 1, 0);
	});

	const startHeartbeat = () => {
		if (heartbeat) return;
		heartbeat = setInterval(() => {
			try {
				engine?.store.heartbeat();
			} catch (error) {
				// Fail closed: an unhealthy/lost lock must not leave a background agent alive.
				say(ctxRef, `${PREFIX}: heartbeat failed; stopping this instance: ${errorText(error)}`, "error");
				shutdown();
			}
		}, HEARTBEAT_MS);
		heartbeat.unref?.();
	};

	/** Arm the timer for the earliest sleeping step or discussion check (option A: inside Pi). */
	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		const e = engine;
		const at = e?.nextWakeAt();
		if (!e || e.disposed || at === undefined) return refreshStatus();
		const delay = Math.min(Math.max(at - Date.now(), 1000), MAX_TIMER_MS);
		timer = setTimeout(() => void wake(), delay);
		timer.unref?.();
		refreshStatus();
	};

	/** Timer fired: run due checks; continue automatically when autoloop is on. */
	const wake = async () => {
		const e = engine;
		if (!e) return;
		if (driving) return schedule();
		try {
			if (ctxRef && !ctxRef.isIdle()) {
				// Do not start agents while the user's own turn is running; look again shortly.
				timer = setTimeout(() => void wake(), BUSY_RETRY_MS);
				timer.unref?.();
				return;
			}
		} catch {
			// This context was replaced by /reload. The new extension instance starts its own timer;
			// continuing with the old one would race its workflow and use a stale ctx.
			return;
		}
		if (e.disposed || engine !== e) return;
		try {
			e.reload();
			if (!e.state || e.state.status !== "active") return refreshStatus();
			e.lock();
			await e.tick();
			if (e.disposed || engine !== e) return;
			if (e.state.autoloop) await drive("loop");
			else {
				const ready = e.nextRunnable();
				if (ready) say(ctxRef, `${PREFIX}: ${ready.key} (${ready.agent}) is ready — /step to run it, or /autoloop on`);
			}
		} catch (error) {
			say(ctxRef, `${PREFIX}: ${errorText(error)}`, "warning");
		} finally {
			if (!e.disposed && engine === e) schedule();
		}
	};

	const drive = async (mode: "one" | "loop"): Promise<string> => {
		const e = engine!;
		if (driving) return `a step is already running (${e.busy?.key ?? "…"}); /run status`;
		driving = true;
		startHeartbeat();
		try {
			if (mode === "one") {
				const step = await e.runOne();
				if (step) return `${step.key} (${step.agent}): ${e.step(step.key)?.status}`;
				const hold = e.holdText();
				return `nothing to run now${hold ? `: ${hold}` : "."}\n${e.status()}`;
			}
			const ran = await e.loop();
			return `ran ${ran} step(s).`;
		} finally {
			driving = false;
			schedule();
		}
	};

	/** Continue running steps: in the background with a UI; in the foreground for pi -p (which exits after the command). */
	const continueLoop = async (ctx: ExtensionContext) => {
		if (ctx.hasUI) void drive("loop").catch((error) => say(ctx, `${PREFIX}: ${errorText(error)}`, "warning"));
		else say(ctx, `${PREFIX}: ${await drive("loop")}`);
	};

	/** Checks before agents can run: required package, copied agents, trusted project. */
	const readiness = (ctx: ExtensionContext): string | undefined => {
		if (!pi.getAllTools().some((t) => t.name === "subagent")) return "custom-pi-subagent-package is not loaded (pi install git:github.com/NguyenTheMinhDuc2305/pi-subagent-package)";
		const missing = REQUIRED_AGENTS.filter((a) => !existsSync(join(ctx.cwd, ".pi", "agents", `${a}.md`)));
		if (missing.length > 0) return `the competition agents are missing in .pi/agents/ (${missing.join(", ")}): run /init first`;
		if (!ctx.isProjectTrusted()) return "this project is not trusted, so its agents are not loaded: run /trust, then /reload";
		return undefined;
	};

	// ---- startup / shutdown ---------------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		const e = getEngine(ctx);
		const s = e.state;
		if (!s) return;
		refreshStatus();
		if (s.status !== "active" || !ctx.hasUI) return; // pi -p never starts agents by itself
		const holder = e.store.lockHolder();
		if (holder) {
			say(ctx, `${PREFIX}: this workflow is driven by another Pi window (pid ${holder.pid}); /run status shows it`, "info");
			return;
		}
		try {
			e.lock();
			startHeartbeat();
			await e.tick(); // catch up on checks that came due while Pi was closed
			say(ctx, `${PREFIX}: workflow for ${s.competition.name} — ${statusLine(e) ?? ""}${s.autoloop ? " (autoloop on: continuing)" : " (/step or /autoloop on to continue)"}`);
			if (s.autoloop) void drive("loop").catch((error) => say(ctx, `${PREFIX}: ${errorText(error)}`, "warning"));
			else schedule();
		} catch (error) {
			say(ctx, `${PREFIX}: ${errorText(error)}`, "warning");
		}
	});

	const shutdown = () => {
		closePanel();
		if (timer) clearTimeout(timer);
		if (heartbeat) clearInterval(heartbeat);
		timer = heartbeat = undefined;
		// A step running now stays "running" in state.json and runs again next time (durable).
		try {
			engine?.store.release();
		} catch (error) {
			say(ctxRef, `${PREFIX}: could not release workflow lock: ${errorText(error)}`, "warning");
		} finally {
			// Always abort the runner and close the store, even if lock release failed.
			engine?.dispose();
			engine = undefined;
			ctxRef = undefined;
		}
	};
	pi.on("session_shutdown", shutdown);

	// ---- commands --------------------------------------------------------------------------------------

	const RUN_SUBS = ["start", "status", "done", "retry", "skip", "recheck", "stop", "resume", "report-every", "validation", "deadline"];

	pi.registerCommand("run", {
		description: "Competition workflow: /run start <url|name> | status | done <step> | retry <step> | skip <submit-step> <reason> | recheck <step> [check JSON] | stop [--now] | resume | report-every <duration|off|default> | validation [rebuild] | deadline [continue|final|stop]",
		getArgumentCompletions: (prefix) => {
			const words = prefix.split(/\s+/);
			if (words.length <= 1) return RUN_SUBS.filter((s) => s.startsWith(words[0] ?? "")).map((s) => ({ value: s, label: s }));
			if (words[0] === "deadline" && words.length === 2) return DEADLINE_CHOICES.filter((c) => c.startsWith(words[1]!)).map((c) => ({ value: `deadline ${c}`, label: c }));
			if (words[0] === "validation" && words.length === 2) return "rebuild".startsWith(words[1]!) ? [{ value: "validation rebuild", label: "rebuild" }] : null;
			if ((words[0] === "done" || words[0] === "retry" || words[0] === "skip" || words[0] === "recheck") && words.length === 2 && engine?.state) {
				const keys = engine.state.steps.filter((s) => words[0] === "skip" ? s.kind === "submit" && s.status === "waiting_user" : s.status !== "done").map((s) => s.key);
				return keys.filter((k) => k.startsWith(words[1]!)).map((k) => ({ value: `${words[0]} ${k}`, label: k }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const e = getEngine(ctx);
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			try {
				switch (sub) {
					case "deadline": {
						// No argument: the notice again. With one: the user's decision (journaled by the engine).
						const out = e.deadline(rest[0]);
						say(ctx, rest[0] ? `${PREFIX}: ${out}` : out);
						if (!rest[0]) return refreshStatus();
						if (e.state?.status === "active" && e.state.autoloop && !driving) await continueLoop(ctx);
						else schedule();
						return;
					}
					case "validation":
						if (!rest[0]) {
							e.reload();
							return say(ctx, e.validationStatus());
						}
						if (rest[0] !== "rebuild") return say(ctx, `${PREFIX}: usage: /run validation [rebuild]`, "warning");
						return say(ctx, `${PREFIX}: ${e.rebuildValidation()}`);
					case "report-every":
						if (!rest[0]) return say(ctx, `${PREFIX}: usage: /run report-every <duration|off|default> (e.g. 30m, 2h; default = at every check; off = start and final reports only)`, "warning");
						return say(ctx, `${PREFIX}: ${e.setReportEvery(rest[0])}`);
					case "recheck": {
						if (!rest[0]) return say(ctx, `${PREFIX}: usage: /run recheck <step> [check JSON, e.g. '{"kind":"command","command":"…"}']`, "warning");
						// The check is the text after the step key (it may contain spaces), with optional quotes.
						const rawCheck = args.trim().slice(args.trim().indexOf(rest[0]) + rest[0].length).trim().replace(/^'(.*)'$/s, "$1");
						let check;
						if (rawCheck) {
							let parsed: unknown;
							try {
								parsed = JSON.parse(rawCheck);
							} catch {
								return say(ctx, `${PREFIX}: the check must be JSON, e.g. '{"kind":"command","command":"python -m tool status"}'`, "warning");
							}
							const spec = parseCheck(parsed);
							if (typeof spec === "string") return say(ctx, `${PREFIX}: ${spec}`, "warning");
							check = spec;
						}
						say(ctx, `${PREFIX}: ${e.recheck(rest[0], check)}`);
						await e.tick();
						const w = e.step(rest[0])?.wait;
						if (w?.lastCheck) say(ctx, `${PREFIX}: ${rest[0]}: ${w.lastCheck.outcome}${w.lastCheck.detail ? ` (${w.lastCheck.detail.replace(/\s+/g, " ").slice(0, 160)})` : ""}`, w.lastCheck.outcome === "unknown" ? "warning" : "info");
						if (e.state?.autoloop) await continueLoop(ctx);
						else schedule();
						return;
					}
					case "start": {
						const parsed = parseStartArgs(rest.join(" "));
						if ("error" in parsed) return say(ctx, `${PREFIX}: ${parsed.error}`, "warning");
						const notReady = readiness(ctx);
						if (notReady) return say(ctx, `${PREFIX}: cannot start: ${notReady}`, "warning");
						const adopt = parsed.adopt ?? hasEarlierWork(scanProject(ctx.cwd));
						if (adopt && !existsSync(join(ctx.cwd, ".pi", "competition", "adopt-inventory.json"))) return say(ctx, `${PREFIX}: earlier work found but not listed yet: run /init first (or /run start … --fresh)`, "warning");
						await e.start({ name: parsed.name, platform: parsed.platform, adopt, ...(parsed.url ? { url: parsed.url } : {}), ...(parsed.slug ? { slug: parsed.slug } : {}) });
						startHeartbeat();
						schedule();
						return say(ctx, `${PREFIX}: workflow started for ${parsed.name} (${parsed.platform}${adopt ? ", adopting the existing work" : ""}). First step: ${e.state!.steps[0]!.key} (${e.state!.steps[0]!.agent}). Run /step for one step, or /autoloop on to let it run.\nSettings: .pi/competition/workflow.json · resources: .pi/competition/resources.md`);
					}
					case "status":
						e.reload();
						refreshStatus();
						return say(ctx, e.status());
					case "done":
						if (!rest[0]) return say(ctx, `${PREFIX}: usage: /run done <step>`, "warning");
						say(ctx, `${PREFIX}: ${e.userDone(rest[0])}`);
						if (e.state?.autoloop) await continueLoop(ctx);
						else schedule();
						return;
					case "retry":
						if (!rest[0]) return say(ctx, `${PREFIX}: usage: /run retry <step>`, "warning");
						say(ctx, `${PREFIX}: ${e.retry(rest[0])}`);
						if (e.state?.autoloop) await continueLoop(ctx);
						else schedule();
						return;
					case "skip": {
						if (!rest[0] || rest.length < 2) return say(ctx, `${PREFIX}: usage: /run skip <waiting-submit-step> <reason>`, "warning");
						if (driving) return say(ctx, `${PREFIX}: a step is running; wait for it to finish or /run stop --now before skipping`, "warning");
						// Only the named waiting submission is skipped; no submitter is invoked. With autoloop on,
						// the next round may start immediately. /autoloop off first to inspect it yourself.
						say(ctx, `${PREFIX}: ${e.skipSubmission(rest[0], rest.slice(1).join(" "))}`);
						if (e.state?.autoloop) await continueLoop(ctx);
						else schedule();
						return;
					}
					case "stop":
						e.stop();
						if (rest.includes("--now") && e.abortCurrent()) say(ctx, `${PREFIX}: stopping the agent working now; its step runs again on /run resume`);
						schedule();
						return say(ctx, `${PREFIX}: stopped. /run resume continues.`);
					case "resume":
						return autoloop(ctx, true, "resumed");
					default:
						return say(ctx, `${PREFIX}: unknown /run ${sub}. Use: /run start | status | done <step> | retry <step> | skip <submit-step> <reason> | recheck <step> [check] | stop [--now] | resume | report-every <duration|off|default> | validation [rebuild] | deadline [continue|final|stop]`, "warning");
				}
			} catch (error) {
				say(ctx, `${PREFIX}: ${errorText(error)}`, "error");
			}
		},
	});

	pi.registerCommand("step", {
		description: "Competition workflow: run exactly one step now (also after /run stop)",
		handler: async (_args, ctx) => {
			const e = getEngine(ctx);
			const notReady = readiness(ctx);
			if (notReady) return say(ctx, `${PREFIX}: ${notReady}`, "warning");
			if (driving) return say(ctx, `${PREFIX}: a step is already running (${e.busy?.key ?? "…"}); /run status, or /run stop --now`, "warning");
			try {
				const why = e.prepareStep();
				if (why) return say(ctx, `${PREFIX}: ${why}`, "warning");
			} catch (error) {
				return say(ctx, `${PREFIX}: ${errorText(error)}`, "error");
			}
			const run = drive("one").then(
				(text) => say(ctx, `${PREFIX}: ${text}`),
				(error) => say(ctx, `${PREFIX}: ${errorText(error)}`, "error"),
			);
			// With a UI the step runs in the background, so /run stop --now and other commands work meanwhile.
			if (ctx.hasUI) say(ctx, `${PREFIX}: running the next step in the background (live panel above the editor) — /run stop --now stops it`);
			else await run;
			refreshStatus();
		},
	});

	async function autoloop(ctx: ExtensionContext, on: boolean, verb: string): Promise<void> {
		const e = getEngine(ctx);
		const notReady = on ? readiness(ctx) : undefined;
		if (notReady) return say(ctx, `${PREFIX}: ${notReady}`, "warning");
		const noticed = e.state?.deadlineNotice?.at;
		try {
			e.setAutoloop(on);
		} catch (error) {
			return say(ctx, `${PREFIX}: ${errorText(error)}`, "error");
		}
		if (!on) {
			schedule();
			return say(ctx, `${PREFIX}: autoloop off; the step running now finishes. /step runs one step.`);
		}
		say(ctx, `${PREFIX}: ${verb}; it keeps going until it must wait or needs you (/run status, /autoloop off).`);
		// Still waiting for the answer to the deadline notice (said by the engine when the notice is posted just now).
		const hold = e.holdText();
		if (hold && e.state?.deadlineNotice?.at === noticed) say(ctx, `${PREFIX}: ${hold}`, "warning");
		await continueLoop(ctx);
	}

	pi.registerCommand("autoloop", {
		description: "Competition workflow: keep running steps by itself: /autoloop [on|off]",
		getArgumentCompletions: (prefix) => ["on", "off"].filter((x) => x.startsWith(prefix.trim())).map((x) => ({ value: x, label: x })),
		handler: async (args, ctx) => {
			const v = args.trim() || "on";
			if (v !== "on" && v !== "off") return say(ctx, `${PREFIX}: usage: /autoloop [on|off]`, "warning");
			await autoloop(ctx, v === "on", "autoloop on");
		},
	});

}
