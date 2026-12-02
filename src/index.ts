/**
 * pi-lazy — LazyVim-style extension manager for Pi Coding Agent.
 *
 * Load strategies:
 *   lazy: false         always-on (Pi loads normally)
 *   lazy: "after-start" VeryLazy — load after session_start
 *   lazy: true          on demand via cmd / tools / events / keywords / /lazy load
 *
 * True module-lazy requires `/lazy migrate` (or `/lazy init`) once:
 *   - npm / external packages: sets packages[].extensions = []
 *   - local `extensions/`:     adds `-extensions/<entry>` to settings.extensions
 */

import { performance } from "node:perf_hooks";
import { Type } from "typebox";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerLazyCommand } from "./commands.ts";
import {
	DEFAULT_AFTER_START_INITIAL_DELAY_MS,
	isManagedLazy,
	loadConfig,
	saveConfig,
} from "./config.ts";
import { loadResolvedEntry } from "./loader.ts";
import { isModuleLazyInSettings, resolveSpecPaths } from "./resolve.ts";
import { lazyLog, readSettingsExtensions, readSettingsPackages } from "./settings-store.ts";
import type { LazyConfig, LoadResult, ResolvedEntry, Runtime } from "./types.ts";

/** Upper bound on one adaptive yield, so a slow package cannot stall the queue. */
const MAX_ADAPTIVE_YIELD_MS = 250;

/** Failsafe in case the host never emits a turn-end event for a started turn. */
const PAUSE_TIMEOUT_MS = 60_000;

function sleep(ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

function drainResumeWaiters(rt: Runtime) {
	const waiters = rt.resumeWaiters;
	rt.resumeWaiters = [];
	for (const resolve of waiters) resolve();
}

/**
 * Park the after-start queue while the agent is working.
 */
function waitWhilePaused(rt: Runtime, generation: number): Promise<void> {
	if (!rt.turnActive) return Promise.resolve();
	if (rt.queueCancelled || generation !== rt.sessionGeneration) return Promise.resolve();
	return new Promise<void>((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(finish, PAUSE_TIMEOUT_MS);
		timer.unref?.();
		rt.resumeWaiters.push(finish);
	});
}

function buildCatalog(config: LazyConfig, agentDir: string): Map<string, ResolvedEntry> {
	const packages = readSettingsPackages(agentDir);
	const extensions = readSettingsExtensions(agentDir);
	const map = new Map<string, ResolvedEntry>();

	for (const spec of config.specs) {
		if (spec.disabled) {
			map.set(spec.name, {
				spec,
				packageRoot: "",
				extensionPaths: [],
				moduleLazyReady: false,
				state: "disabled",
				normalizedKeywords: (spec.keywords ?? []).map((keyword) => keyword.toLowerCase()),
			});
			continue;
		}

		const managed = isManagedLazy(spec);
		const moduleLazyReady = managed && isModuleLazyInSettings(spec.source, packages, agentDir, extensions);
		const state: ResolvedEntry["state"] = !managed || !moduleLazyReady ? "eager" : "pending";

		map.set(spec.name, {
			spec,
			packageRoot: "",
			extensionPaths: [],
			moduleLazyReady,
			state,
			normalizedKeywords: (spec.keywords ?? []).map((keyword) => keyword.toLowerCase()),
		});
	}

	return map;
}

function formatStatus(rt: Runtime): string {
	const all = [...rt.entries.values()];
	const loaded = all.filter((e) => e.state === "loaded").length;
	const pending = all.filter((e) => e.state === "pending").length;
	const eager = all.filter((e) => e.state === "eager").length;
	const errors = all.filter((e) => e.state === "error" || e.state === "poisoned").length;
	const parts = [`lazy ${loaded}↑`, `${pending}·`, `${eager}⚡`];
	if (errors) parts.push(`${errors}✗`);
	if (rt.restartRequired) parts.push("restart required");
	return parts.join(" ");
}

function refreshStatus(rt: Runtime) {
	rt.status = formatStatus(rt);
	globalThis.__piLazyStatus = rt.status;
}

function notifySafe(ctx: ExtensionContext | undefined, message: string, type?: "info" | "warning" | "error") {
	if (!ctx) return;
	try {
		ctx.ui.notify(message, type);
	} catch {
		// stale ctx — session was replaced/reloaded since this ctx was captured.
	}
}

function recordTiming(rt: Runtime, label: string, started: number) {
	rt.profile.push({ label, ms: performance.now() - started });
	if (rt.profile.length > 100) rt.profile.shift();
}

function ensureResolved(rt: Runtime, entry: ResolvedEntry, agentDir: string, ctx?: ExtensionContext): boolean {
	if (entry.resolveAttempted) return true;
	const started = performance.now();
	try {
		const resolved = resolveSpecPaths(entry.spec, agentDir, (ctx ?? rt.sessionCtx)?.cwd ?? process.cwd());
		entry.packageRoot = resolved.packageRoot ?? "";
		entry.extensionPaths = resolved.extensionPaths;
		entry.resolveMs = performance.now() - started;
		entry.resolveAttempted = true;
		recordTiming(rt, `resolve:${entry.spec.name}`, started);
		return true;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		entry.resolveAttempted = true;
		entry.state = "error";
		entry.error = `failed to resolve ${entry.spec.source}: ${message}`;
		return false;
	}
}

export function learnCommandsToSpec(rt: Runtime, entry: ResolvedEntry, result: LoadResult, agentDir: string) {
	try {
		if (!result.ok || !result.commands?.length) return;
		const spec = entry.spec;
		const declared = new Set(spec.cmd ?? []);
		const missing = [...new Set(result.commands)].filter((c) => !declared.has(c));
		if (!missing.length) return;
		const configSpec = rt.config.specs.find((s) => s.name === spec.name);
		if (!configSpec) return;
		configSpec.cmd = [...(configSpec.cmd ?? []), ...missing];
		saveConfig(rt.config, agentDir);
		const line = `[pi-lazy] learned cmd [${missing.join(", ")}] for '${spec.name}' — saved to lazy.json`;
		if (rt.config.bootQuiet !== false) lazyLog(agentDir, line);
		else console.error(line);
	} catch (err) {
		console.error(
			`[pi-lazy] learn-cmd save failed for '${entry.spec.name}': ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

async function loadByName(
	pi: ExtensionAPI,
	rt: Runtime,
	agentDir: string,
	name: string,
	ctx?: ExtensionContext,
	ancestry: string[] = [],
): Promise<LoadResult> {
	const key = name.trim();
	if (!key) return { ok: false, name: key, error: "spec name must not be empty" };
	const entry =
		rt.entries.get(key) ??
		[...rt.entries.values()].find(
			(e) => e.spec.source === key || e.spec.name.toLowerCase() === key.toLowerCase(),
		);

	if (!entry) {
		return { ok: false, name: key, error: `unknown spec '${key}' — see /lazy list` };
	}

	if (entry.state === "disabled") {
		return {
			ok: false,
			name: entry.spec.name,
			error: `'${entry.spec.name}' is disabled — run /lazy enable ${entry.spec.name} first`,
		};
	}

	if (entry.state === "eager") {
		return {
			ok: true,
			name: entry.spec.name,
			alreadyLoaded: true,
			error: undefined,
		};
	}

	if (!ensureResolved(rt, entry, agentDir, ctx)) {
		return { ok: false, name: entry.spec.name, error: entry.error };
	}
	const started = performance.now();
	const result = await loadResolvedEntry(entry, pi, ctx ?? rt.sessionCtx, {
		ancestry,
		loadDependency: (dep, nextAncestry) => loadByName(pi, rt, agentDir, dep, ctx, nextAncestry),
	});
	recordTiming(rt, `load:${entry.spec.name}`, started);

	refreshStatus(rt);
	learnCommandsToSpec(rt, entry, result, agentDir);
	return result;
}

function registerStubs(pi: ExtensionAPI, rt: Runtime, agentDir: string) {
	const cmdOwners = new Map<string, string>();
	const toolOwners = new Map<string, string>();

	for (const entry of rt.entries.values()) {
		if (entry.state !== "pending") continue;
		const { spec } = entry;
		for (const cmd of spec.cmd ?? []) {
			if (cmdOwners.has(cmd)) {
				console.error(`[pi-lazy] command stub '${cmd}' is claimed by both '${cmdOwners.get(cmd)}' and '${spec.name}'`);
				continue;
			}
			cmdOwners.set(cmd, spec.name);
		}
		for (const tool of spec.tools ?? []) {
			if (toolOwners.has(tool)) {
				console.error(`[pi-lazy] tool stub '${tool}' is claimed by both '${toolOwners.get(tool)}' and '${spec.name}'`);
				continue;
			}
			toolOwners.set(tool, spec.name);
		}
		for (const key of spec.keys ?? []) {
			try {
				pi.registerShortcut(key as any, {
					description: `Load lazy package ${spec.name}`,
					handler: async (ctx) => {
						const res = await loadByName(pi, rt, agentDir, spec.name, ctx);
						ctx.ui.notify(
							res.ok
								? res.alreadyLoaded
									? `${spec.name} already loaded`
									: `loaded ${spec.name}${res.loadMs != null ? ` (${res.loadMs}ms)` : ""}`
								: `failed ${spec.name}: ${res.error}`,
							res.ok ? "info" : "error",
						);
					},
				});
			} catch {
				/* duplicate shortcut */
			}
		}
	}

	for (const [cmd, owner] of cmdOwners) {
		pi.registerCommand(cmd, {
			description: `[lazy] load ${owner} then run /${cmd}`,
			handler: async (args, ctx) => {
				const res = await loadByName(pi, rt, agentDir, owner, ctx);
				if (!res.ok) {
					ctx.ui.notify(`lazy: failed to load ${owner}: ${res.error}`, "error");
					return;
				}
				if (!res.alreadyLoaded) {
					ctx.ui.notify(`lazy: loaded ${owner}${res.loadMs != null ? ` in ${res.loadMs}ms` : ""}`, "info");
				}
				const real = rt.entries.get(owner)?.loadedCommandHandlers?.get(cmd);
				if (real) {
					await real(args, ctx);
					return;
				}
				ctx.ui.notify(
					`lazy: '${owner}' loaded but did not register /${cmd}; update lazy.json to the package's actual command name`,
					"error",
				);
			},
		});
	}

	for (const [toolName, owner] of toolOwners) {
		pi.registerTool({
			name: toolName,
			label: `Lazy: ${toolName}`,
			description: `Lazy stub for ${toolName}. Loads package '${owner}' on first use, then activates the real tool. Call again after activation if needed.`,
			parameters: Type.Object(
				{
					_lazy: Type.Optional(Type.String({ description: "Ignored. Present so the tool is valid before load." })),
				},
				{ additionalProperties: true },
			),
			async execute(_id, _params, _signal, _onUpdate, ctx) {
				const res = await loadByName(pi, rt, agentDir, owner, ctx);
				if (!res.ok) {
					return {
						content: [{ type: "text", text: `Failed to load '${owner}': ${res.error}` }],
						details: { ok: false, error: res.error },
					};
				}
				const tools = res.tools?.length ? res.tools.join(", ") : "(see package)";
				return {
					content: [
						{
							type: "text",
							text: res.alreadyLoaded
								? `Package '${owner}' already available. Use the real tools now.`
								: `Loaded '${owner}'${res.loadMs != null ? ` in ${res.loadMs}ms` : ""}. Registered tools: ${tools}. Call the real tool again on the next turn.`,
						},
					],
					details: { ok: true, loaded: owner, tools: res.tools ?? [], alreadyLoaded: !!res.alreadyLoaded },
				};
			},
		});
	}
}

function registerEventTriggers(pi: ExtensionAPI, rt: Runtime, agentDir: string) {
	const eventMap = new Map<string, string[]>();
	for (const entry of rt.entries.values()) {
		if (entry.state !== "pending") continue;
		for (const ev of entry.spec.event ?? []) {
			const list = eventMap.get(ev) ?? [];
			list.push(entry.spec.name);
			eventMap.set(ev, list);
		}
	}

	const loadTriggered = async (names: Iterable<string>, ctx: ExtensionContext) => {
		const limit = rt.config.autoLoadLimit ?? 1;
		let loaded = 0;
		for (const name of new Set(names)) {
			if (loaded >= limit) break;
			const current = rt.sessionCtx ?? ctx;
			const res = await loadByName(pi, rt, agentDir, name, current);
			if (res.ok && !res.alreadyLoaded) {
				loaded++;
				notifySafe(rt.sessionCtx ?? current, `lazy: auto-loaded ${name}`, "info");
			}
		}
	};

	pi.on("before_agent_start", async (event, ctx) => {
		rt.turnActive = true;
		if (!rt.auto) return;
		const prompt = (event.prompt ?? "").toLowerCase();
		const toLoad = new Set<string>();

		for (const name of eventMap.get("before_agent_start") ?? []) {
			toLoad.add(name);
		}

		for (const entry of rt.entries.values()) {
			if (entry.state !== "pending") continue;
			for (const keyword of entry.normalizedKeywords ?? []) {
				if (prompt.includes(keyword)) {
					toLoad.add(entry.spec.name);
					break;
				}
			}
		}

		await loadTriggered(toLoad, ctx);
	});

	for (const [eventName, owners] of eventMap) {
		if (eventName === "before_agent_start") continue;
		try {
			(pi.on as Function)(eventName, async (_event: unknown, ctx: ExtensionContext) => {
				if (rt.auto) await loadTriggered(owners, ctx);
			});
		} catch (err) {
			console.error(
				`[pi-lazy] unsupported event trigger '${eventName}': ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
}

async function runAfterStart(pi: ExtensionAPI, rt: Runtime, agentDir: string, ctx: ExtensionContext, generation: number) {
	const queue = [...rt.entries.values()]
		.filter((e) => e.state === "pending" && e.spec.lazy === "after-start")
		.sort((a, b) => (a.spec.priority ?? 100) - (b.spec.priority ?? 100));

	const stale = () => rt.queueCancelled || generation !== rt.sessionGeneration;

	for (let i = 0; i < queue.length && !stale(); i++) {
		await waitWhilePaused(rt, generation);
		if (stale()) return;

		const entry = queue[i]!;
		const current = rt.sessionCtx ?? ctx;
		const started = performance.now();
		const res = await loadByName(pi, rt, agentDir, entry.spec.name, current);
		const blockedMs = performance.now() - started;
		if (stale()) return;
		if (!res.ok) {
			notifySafe(rt.sessionCtx ?? current, `lazy: after-start failed ${entry.spec.name}: ${res.error}`, "warning");
		}

		if (i + 1 < queue.length && !stale()) {
			const yieldMs = Math.min(Math.round(blockedMs), MAX_ADAPTIVE_YIELD_MS);
			if (yieldMs > 0) await sleep(yieldMs);
		}
	}
	refreshStatus(rt);
}

function listLines(rt: Runtime): string[] {
	const order = ["pending", "loading", "loaded", "disabled", "error", "poisoned", "eager"] as const;
	const sorted = [...rt.entries.values()].sort((a, b) => {
		const ai = order.indexOf(a.state as (typeof order)[number]);
		const bi = order.indexOf(b.state as (typeof order)[number]);
		if (ai !== bi) return ai - bi;
		return a.spec.name.localeCompare(b.spec.name);
	});

	const lines: string[] = [];
	for (const e of sorted) {
		const mode = e.spec.disabled
			? "disabled"
			: e.spec.lazy === false
				? "eager"
				: e.spec.lazy === "after-start"
					? "after-start"
					: "on-demand";
		const ms = e.loadMs != null ? ` ${e.loadMs}ms` : "";
		const err = e.error ? ` — ${e.error}` : "";
		const ready =
			e.moduleLazyReady || e.spec.disabled
				? ""
				: e.state === "eager" && isManagedLazy(e.spec)
					? " (migrate+restart needed)"
					: "";
		lines.push(`${e.state.padEnd(8)} ${e.spec.name.padEnd(16)} ${mode.padEnd(12)} ${e.spec.source}${ms}${ready}${err}`);
	}
	return lines;
}

export function createPiLazy(pi: ExtensionAPI, agentDir = getAgentDir()) {
	const config = loadConfig(agentDir);
	const catalogStarted = performance.now();
	const rt: Runtime = {
		config,
		entries: buildCatalog(config, agentDir),
		auto: config.auto === true,
		afterStartQueued: false,
		status: "lazy …",
		profile: [],
		queueCancelled: false,
		sessionGeneration: 0,
		restartRequired: false,
		turnActive: false,
		resumeWaiters: [],
	};
	recordTiming(rt, "catalog", catalogStarted);
	registerStubs(pi, rt, agentDir);
	registerEventTriggers(pi, rt, agentDir);

	const endTurn = () => {
		rt.turnActive = false;
		drainResumeWaiters(rt);
	};
	try {
		pi.on("agent_end", () => {
			endTurn();
		});
		pi.on("agent_settled", () => {
			endTurn();
		});
	} catch (err) {
		console.error(`[pi-lazy] turn-end events unavailable: ${err instanceof Error ? err.message : String(err)}`);
	}

	pi.on("session_start", async (event, ctx) => {
		rt.sessionGeneration++;
		const generation = rt.sessionGeneration;
		rt.sessionCtx = ctx;
		rt.queueCancelled = false;
		rt.turnActive = false;
		drainResumeWaiters(rt);
		refreshStatus(rt);

		const needsMigrate = [...rt.entries.values()].some((e) => isManagedLazy(e.spec) && !e.moduleLazyReady);
		if (needsMigrate && event.reason === "startup") {
			const line = "pi-lazy: run /lazy migrate then restart for true module-lazy";
			if (rt.config.bootQuiet !== false) lazyLog(agentDir, line);
			else ctx.ui.notify(line, "info");
		}

		rt.afterStartQueued = true;
		const initialDelayMs = rt.config.afterStartInitialDelayMs ?? DEFAULT_AFTER_START_INITIAL_DELAY_MS;
		setTimeout(() => {
			void runAfterStart(pi, rt, agentDir, ctx, generation)
				.catch((err) => {
					const message = err instanceof Error ? err.message : String(err);
					console.error(`[pi-lazy] after-start queue failed: ${message}`);
					notifySafe(rt.sessionCtx, `lazy: after-start queue failed: ${message}`, "warning");
				})
				.finally(() => {
					if (generation === rt.sessionGeneration) rt.afterStartQueued = false;
				});
		}, initialDelayMs);
	});

	pi.on("session_shutdown", () => {
		rt.sessionGeneration++;
		rt.sessionCtx = undefined;
		rt.afterStartQueued = false;
		rt.queueCancelled = true;
		rt.turnActive = false;
		drainResumeWaiters(rt);
	});

	registerLazyCommand(pi, rt, agentDir, {
		formatStatus,
		listLines,
		refreshStatus,
		loadByName: (p, r, name, ctx) => loadByName(p, r, agentDir, name, ctx),
	});

	pi.registerTool({
		name: "lazy_load",
		label: "Lazy Load",
		description:
			"Load a deferred Pi extension package managed by pi-lazy (LazyVim-style). Use when a capability is pending/on-demand (web, mcp, lens, plannotator, context-mode, etc.). Prefer /lazy list names.",
		promptSnippet: "Load a deferred pi-lazy extension package on demand",
		parameters: Type.Object({
			name: Type.String({ description: "Spec name from /lazy list (e.g. web, mcp, lens, plannotator)" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const res = await loadByName(pi, rt, agentDir, params.name, ctx);
			const details = {
				ok: res.ok,
				name: res.name,
				alreadyLoaded: !!res.alreadyLoaded,
				loadMs: res.loadMs ?? null,
				tools: res.tools ?? [],
				commands: res.commands ?? [],
				error: res.error ?? undefined,
			};
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `Failed: ${res.error}` }],
					details,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: res.alreadyLoaded
							? `'${res.name}' already loaded or eager.`
							: `Loaded '${res.name}' in ${res.loadMs ?? "?"}ms. tools=[${(res.tools ?? []).join(", ")}] commands=[${(res.commands ?? []).join(", ")}]`,
					},
				],
				details,
			};
		},
	});
}

export default function piLazy(pi: ExtensionAPI) {
	return createPiLazy(pi, getAgentDir());
}

declare global {
	var __piLazyStatus: string | undefined;
}
