import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	atomicWriteJson,
	defaultConfig,
	getLazyConfigPath,
	loadConfig,
	saveConfig,
} from "./config.ts";
import { runDoctor } from "./doctor.ts";
import { migrateSettings, RESOURCE_KEYS } from "./migrate.ts";
import {
	discoverLocalExtensions,
	discoverSpecsFromSettings,
	isLocalExtensionSource,
	localExtensionExcludeRule,
	matchesExcludeRule,
	probeStaticCommands,
	resolvePackageRoot,
	resolveSpecPaths,
} from "./resolve.ts";
import {
	createRollingBackup,
	readSettingsObject,
	resolveSpecByName,
} from "./settings-store.ts";
import {
	mergeLiveIntoSnapshots,
	snapshotDelete,
	snapshotDir,
	snapshotList,
	snapshotRestore,
	snapshotSave,
} from "./snapshot.ts";
import type { LazyConfig, LazyMode, LazySpec, LoadResult, Runtime } from "./types.ts";

export interface CommandHelpers {
	formatStatus: (rt: Runtime) => string;
	listLines: (rt: Runtime) => string[];
	refreshStatus: (rt: Runtime) => void;
	loadByName: (pi: ExtensionAPI, rt: Runtime, name: string, ctx?: ExtensionContext) => Promise<LoadResult>;
}

interface ToggleResult {
	ok: boolean;
	noop?: boolean;
	name?: string;
	mode?: string;
	migrated?: number;
	migrateError?: string;
	backups: string[];
	error?: string;
}

interface RescueResult {
	ok: boolean;
	handedBack: string[];
	keptOverrides: string[];
	specsCleared: number;
	backups: string[];
	error?: string;
}

interface SetResult {
	ok: boolean;
	noop?: boolean;
	name?: string;
	previous?: LazyMode;
	mode?: LazyMode;
	migrated?: number;
	migrateError?: string;
	backup?: string;
	error?: string;
}

const SETTABLE_MODES = ["true", "false", "after-start"] as const;
type SettableMode = (typeof SETTABLE_MODES)[number];

const MODE_HELP: Record<SettableMode, string> = {
	true: "load on demand (cmd / tool / keyword / manual)",
	false: "always load with Pi (eager)",
	"after-start": "load right after session start",
};

function modeText(mode: LazyMode): string {
	return mode === false ? "false (eager)" : mode === "after-start" ? "after-start" : "true (on demand)";
}

function effectiveMode(config: LazyConfig, spec: LazySpec): LazyMode {
	return spec.lazy ?? config.defaults?.lazy ?? true;
}

function specSummaryMode(config: LazyConfig, spec: LazySpec): string {
	if (spec.disabled) return "disabled";
	const mode = effectiveMode(config, spec);
	return mode === false ? "eager" : mode === "after-start" ? "after-start" : "lazy";
}

function parseLazyMode(raw: string): LazyMode | null {
	const v = raw.trim().toLowerCase().replace(/[_\s]+/g, "-");
	if (v === "true" || v === "on" || v === "lazy") return true;
	if (v === "false" || v === "off" || v === "eager") return false;
	if (v === "after-start" || v === "afterstart" || v === "very-lazy" || v === "verylazy") return "after-start";
	return null;
}

function formatCatalogForToggle(config: LazyConfig, verb: string): string {
	if (config.specs.length === 0) return "no packages recorded — run /lazy init first";
	return [
		`packages for /lazy ${verb} (${config.specs.length}):`,
		...config.specs.map((s) => `  ${s.name}  [${specSummaryMode(config, s)}]  ${s.source}`),
		"",
		`usage: /lazy ${verb} <name>`,
	].join("\n");
}

function scanIntoConfig(rt: Runtime, agentDir: string, helpers: CommandHelpers): string[] {
	const currentPath = getLazyConfigPath(agentDir);
	const hadExisting = existsSync(currentPath);
	const existingConfig = hadExisting ? loadConfig(agentDir) : defaultConfig();
	const before = existingConfig.specs.length;

	const settingsRead = readSettingsObject(agentDir);
	let packages: unknown[] = [];
	let settingsWarning = "";
	if (!settingsRead.ok) {
		settingsWarning = `settings.json could not be read: ${settingsRead.error}`;
	} else if (!settingsRead.exists) {
		settingsWarning = "settings.json not found — no packages could be scanned.";
	} else {
		packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
	}

	const discovered = discoverSpecsFromSettings(packages, existingConfig.specs, agentDir);
	const localExts = discoverLocalExtensions(agentDir, [...existingConfig.specs, ...discovered]);

	// Backfill static command stubs for existing specs that still lack cmd.
	// Newly discovered specs already ran probeStaticCommands during discovery.
	let seeded = 0;
	for (const spec of existingConfig.specs) {
		if (spec.cmd && spec.cmd.length > 0) continue;
		try {
			const root = resolvePackageRoot(spec.source, agentDir);
			const names = root ? probeStaticCommands(root) : [];
			if (names.length > 0) {
				spec.cmd = names;
				seeded++;
			}
		} catch {
			/* probe is best effort */
		}
	}

	const mergedSpecs = [...existingConfig.specs, ...discovered, ...localExts];
	const next: LazyConfig = { ...existingConfig, specs: mergedSpecs };

	const backup = hadExisting ? createRollingBackup(currentPath, "init") : undefined;
	const path = saveConfig(next, agentDir);
	rt.restartRequired = true;
	rt.config = next;
	helpers.refreshStatus(rt);

	const lines: string[] = [];
	if (!hadExisting) {
		lines.push(`no lazy.json found — created ${path} with default specs (${before}).`);
	} else {
		lines.push(`kept ${before} existing spec${before === 1 ? "" : "s"} → ${path}${backup ? `\nbackup: ${backup}` : ""}`);
	}

	if (discovered.length === 0) {
		lines.push("no new packages to add — config already covers settings.json.");
	} else {
		lines.push(`added ${discovered.length} discovered package${discovered.length === 1 ? "" : "s"}:`);
		for (const spec of discovered) lines.push(`  + ${spec.name}`);
		lines.push("left eager (lazy:false) — use /lazy set <name> true|after-start to defer them.");
	}
	if (localExts.length > 0) {
		lines.push(`added ${localExts.length} local extension${localExts.length === 1 ? "" : "s"} from extensions/:`);
		for (const spec of localExts) lines.push(`  + ${spec.name}  (${spec.source})`);
		lines.push("left eager (lazy:false) — use /lazy set <name> true|after-start to defer them.");
	}
	if (settingsWarning) lines.push(settingsWarning);
	if (seeded > 0) lines.push(`seeded command stubs for ${seeded} existing spec${seeded === 1 ? "" : "s"} from static source probe.`);
	return lines;
}

function disablePackage(agentDir: string, name: string): ToggleResult {
	const configPath = getLazyConfigPath(agentDir);
	const config = loadConfig(agentDir);
	const resolved = resolveSpecByName(config, name, agentDir);
	if (!resolved.spec) {
		return { ok: false, backups: [], error: resolved.error };
	}
	const spec = resolved.spec;
	if (spec.disabled) {
		return { ok: true, noop: true, name: spec.name, backups: [] };
	}

	const backups: string[] = [];
	const configBak = createRollingBackup(configPath, "disable");
	if (configBak) backups.push(configBak);

	try {
		const next: LazyConfig = {
			...config,
			specs: config.specs.map((s) => (s === spec ? { ...s, disabled: true } : s)),
		};
		saveConfig(next, agentDir);
	} catch (err) {
		return { ok: false, name: spec.name, backups, error: err instanceof Error ? err.message : String(err) };
	}

	const migration = migrateSettings(agentDir);
	if (migration.backupPath) backups.push(migration.backupPath);
	return {
		ok: true,
		name: spec.name,
		mode: modeText(effectiveMode(config, spec)),
		migrated: migration.ok ? migration.changed.length : 0,
		migrateError: migration.ok ? undefined : migration.error,
		backups,
	};
}

function enablePackage(agentDir: string, name: string): ToggleResult {
	const configPath = getLazyConfigPath(agentDir);
	const config = loadConfig(agentDir);
	const resolved = resolveSpecByName(config, name, agentDir);
	if (!resolved.spec) {
		return { ok: false, backups: [], error: resolved.error };
	}
	const spec = resolved.spec;
	const mode = modeText(effectiveMode(config, spec));
	if (!spec.disabled) {
		return { ok: true, noop: true, name: spec.name, mode, backups: [] };
	}

	const backups: string[] = [];
	const configBak = createRollingBackup(configPath, "enable");
	if (configBak) backups.push(configBak);

	try {
		const next: LazyConfig = {
			...config,
			specs: config.specs.map((s) => {
				if (s !== spec) return s;
				const { disabled: _, ...rest } = s;
				return rest;
			}),
		};
		saveConfig(next, agentDir);
	} catch (err) {
		return { ok: false, name: spec.name, backups, error: err instanceof Error ? err.message : String(err) };
	}

	const migration = migrateSettings(agentDir);
	if (migration.backupPath) backups.push(migration.backupPath);
	return {
		ok: true,
		name: spec.name,
		mode,
		migrated: migration.ok ? migration.changed.length : 0,
		migrateError: migration.ok ? undefined : migration.error,
		backups,
	};
}

function setLazyMode(agentDir: string, name: string, mode: LazyMode): SetResult {
	const configPath = getLazyConfigPath(agentDir);
	const config = loadConfig(agentDir);
	const resolved = resolveSpecByName(config, name, agentDir);
	if (!resolved.spec) {
		return { ok: false, error: resolved.error };
	}
	const spec = resolved.spec;
	const previous = effectiveMode(config, spec);
	if (previous === mode) {
		return { ok: true, noop: true, name: spec.name, previous, mode };
	}

	const backup = createRollingBackup(configPath, "set");
	try {
		const next: LazyConfig = {
			...config,
			specs: config.specs.map((s) => (s === spec ? { ...s, lazy: mode } : s)),
		};
		saveConfig(next, agentDir);
	} catch (err) {
		return { ok: false, name: spec.name, previous, mode, backup, error: err instanceof Error ? err.message : String(err) };
	}

	const migration = migrateSettings(agentDir);
	return {
		ok: true,
		name: spec.name,
		previous,
		mode,
		migrated: migration.ok ? migration.changed.length : 0,
		migrateError: migration.ok ? undefined : migration.error,
		backup,
	};
}

function rescueNative(agentDir: string): RescueResult {
	const configPath = getLazyConfigPath(agentDir);
	const config = loadConfig(agentDir);
	const specsCleared = config.specs.length;

	const handedBack: string[] = [];
	const keptOverrides: string[] = [];

	const settingsRead = readSettingsObject(agentDir);
	if (!settingsRead.ok) {
		return { ok: false, handedBack, keptOverrides, specsCleared, backups: [], error: `settings.json unreadable: ${settingsRead.error}` };
	}

	const backups: string[] = [];
	const configBak = createRollingBackup(configPath, "rescue");
	if (configBak) backups.push(configBak);
	if (settingsRead.exists) {
		const settingsBak = createRollingBackup(settingsRead.path, "rescue");
		if (settingsBak) backups.push(settingsBak);
	}

	try {
		if (settingsRead.exists) {
			const settings = { ...settingsRead.settings };
			let settingsChanged = false;

			if (Array.isArray(settings.packages)) {
				settings.packages = (settings.packages as unknown[]).map((entry) => {
					if (!entry || typeof entry !== "object") return entry;
					const obj = entry as Record<string, unknown>;
					if (!(Array.isArray(obj.extensions) && obj.extensions.length === 0)) {
						const src = typeof obj.source === "string" ? obj.source : null;
						if (src && Array.isArray(obj.extensions)) keptOverrides.push(src);
						return entry;
					}
					const restored = { ...obj };
					for (const key of RESOURCE_KEYS) {
						if (Array.isArray(restored[key]) && (restored[key] as unknown[]).length === 0) delete restored[key];
					}
					if (RESOURCE_KEYS.some((key) => Array.isArray(restored[key]))) {
						keptOverrides.push(String(restored.source ?? "(unnamed)"));
					}
					handedBack.push(typeof restored.source === "string" ? restored.source : "(unnamed)");
					settingsChanged = true;
					return Object.keys(restored).length === 1 && typeof restored.source === "string" ? restored.source : restored;
				});
			}

			if (Array.isArray(settings.extensions)) {
				const localRules = new Set<string>();
				for (const spec of config.specs) {
					if (!isLocalExtensionSource(spec.source, agentDir)) continue;
					for (const file of resolveSpecPaths(spec, agentDir).extensionPaths) {
						const rule = localExtensionExcludeRule(file, agentDir);
						if (rule) localRules.add(rule.slice(1));
					}
				}
				if (localRules.size > 0) {
					const keptExt: unknown[] = [];
					for (const item of settings.extensions) {
						const matched = [...localRules].some((rel) => matchesExcludeRule(item, rel));
						if (matched) {
							handedBack.push(String(item));
							settingsChanged = true;
						} else {
							keptExt.push(item);
						}
					}
					settings.extensions = keptExt;
				}
			}

			if (settingsChanged) {
				atomicWriteJson(settingsRead.path, settings);
			}
		}
		saveConfig({ ...config, specs: [] }, agentDir);
	} catch (err) {
		return { ok: false, handedBack, keptOverrides, specsCleared, backups, error: err instanceof Error ? err.message : String(err) };
	}

	return { ok: true, handedBack, keptOverrides, specsCleared, backups };
}

export function registerLazyCommand(pi: ExtensionAPI, rt: Runtime, agentDir: string, helpers: CommandHelpers): void {
	pi.registerCommand("lazy", {
		description: "LazyVim-style extension manager (list|load|set|disable|enable|rescue|snapshot|restore|delete|migrate|auto|init|scan|status|quiet|doctor)",
		getArgumentCompletions: (prefix) => {
			const rawPrefix = (prefix ?? "").trimStart();
			const [head, arg1, arg2, ...extra] = rawPrefix.split(/\s+/);

			if ((head ?? "").toLowerCase() === "set" && extra.length === 0) {
				const config = loadConfig(agentDir);
				if (arg2 === undefined) {
					const fragment = (arg1 ?? "").toLowerCase();
					const names = config.specs
						.filter((s) => s.name.toLowerCase().includes(fragment))
						.map((s) => ({
							value: `set ${s.name} `,
							label: s.name,
							description: `now: ${modeText(effectiveMode(config, s))}`,
						}));
					return names.length ? names : null;
				}
				const modeFragment = (arg2 ?? "").toLowerCase();
				const modes = SETTABLE_MODES.filter((m) => m.startsWith(modeFragment)).map((m) => ({
					value: `set ${arg1} ${m}`,
					label: m,
					description: MODE_HELP[m],
				}));
				return modes.length ? modes : null;
			}

			const sub = [
				"status", "list", "load", "set", "migrate", "auto", "init", "scan",
				"disable", "enable", "rescue", "restore", "snapshot", "delete",
				"config", "quiet", "profile", "doctor",
			];
			const items = [...sub, "auto on", "auto off"];

			for (const n of rt.entries.keys()) items.push(`load ${n}`);

			const config = loadConfig(agentDir);
			for (const s of config.specs) {
				items.push(`enable ${s.name}`, `disable ${s.name}`);
			}

			for (const s of snapshotList(agentDir)) {
				items.push(`restore ${s.name}`, `delete ${s.name}`);
			}

			const mapped = items.map((v) => ({ value: v, label: v }));
			const filtered = mapped.filter((i) => i.value.startsWith(prefix) || i.value.includes(prefix));
			return filtered.length ? filtered : null;
		},
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const [head, ...rest] = raw.split(/\s+/);
			const sub = (head || "status").toLowerCase();

			if (sub === "status" || sub === "") {
				const lines = [
					helpers.formatStatus(rt),
					`auto: ${rt.auto ? "on" : "off"}`,
					`config: ${getLazyConfigPath(agentDir)}`,
					"",
					...helpers.listLines(rt),
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "list") {
				ctx.ui.notify(helpers.listLines(rt).join("\n") || "no specs", "info");
				return;
			}

			if (sub === "config") {
				ctx.ui.notify(getLazyConfigPath(agentDir), "info");
				return;
			}

			if (sub === "quiet") {
				const arg = (rest[0] ?? "").toLowerCase();
				if (arg === "on" || arg === "off") {
					rt.config.bootQuiet = arg === "on";
					try {
						saveConfig(rt.config, agentDir);
						ctx.ui.notify(`lazy bootQuiet ${arg === "on" ? "on (routine notices -> logs/pi-lazy.log)" : "off (notices back in chat)"}`, "info");
					} catch (err) {
						ctx.ui.notify(`failed to save config: ${err instanceof Error ? err.message : String(err)}`, "error");
					}
					return;
				}
				ctx.ui.notify(
					`lazy bootQuiet is ${rt.config.bootQuiet !== false ? "on" : "off"} (usage: /lazy quiet on|off; failures always surface)`,
					"info",
				);
				return;
			}

			if (sub === "profile") {
				const lines = rt.profile.length
					? rt.profile.map((item) => `${item.label.padEnd(24)} ${item.ms.toFixed(1)}ms`)
					: ["no timings recorded"];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "scan" || sub === "s") {
				try {
					const lines = scanIntoConfig(rt, agentDir, helpers);
					ctx.ui.notify(lines.join("\n"), "info");
				} catch (err) {
					ctx.ui.notify(`scan failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "init") {
				try {
					const scanLines = scanIntoConfig(rt, agentDir, helpers);
					const result = migrateSettings(agentDir);
					rt.restartRequired = true;
					helpers.refreshStatus(rt);

					const lines: string[] = [...scanLines, "", "── migrate ──"];
					if (!result.ok) {
						lines.push(`migrate failed: ${result.error}`);
					} else {
						lines.push(`settings → ${result.settingsPath}`);
						if (result.changed.length > 0) {
							lines.push(`updated (${result.changed.length}): ${result.changed.join(", ")}`);
						} else {
							lines.push("nothing to change in settings.json — already in sync.");
						}
						if (result.skipped.length > 0) {
							lines.push(`skipped (${result.skipped.length}): ${result.skipped.join(", ")}`);
						}
						lines.push("Reload or restart Pi to apply it.");
					}

					const synced = mergeLiveIntoSnapshots(agentDir);
					if (synced.error) {
						lines.push("", "── snapshots ──", synced.error);
					} else if (synced.updated.length > 0) {
						lines.push("", "── snapshots ──", `updated ${synced.updated.length}: ${synced.updated.join(", ")}`);
					}

					ctx.ui.notify(lines.join("\n"), result.ok ? "info" : "warning");
				} catch (err) {
					ctx.ui.notify(`failed to initialize config: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "auto") {
				const mode = (rest[0] ?? "").toLowerCase();
				if (mode === "on" || mode === "off") {
					const previous = rt.auto;
					try {
						rt.auto = mode === "on";
						rt.config.auto = rt.auto;
						saveConfig(rt.config, agentDir);
						ctx.ui.notify(`lazy auto ${mode}`, "info");
					} catch (err) {
						rt.auto = previous;
						rt.config.auto = previous;
						ctx.ui.notify(`failed to save config: ${err instanceof Error ? err.message : String(err)}`, "error");
					}
					return;
				}
				ctx.ui.notify(`lazy auto is ${rt.auto ? "on" : "off"} (usage: /lazy auto on|off)`, "info");
				return;
			}

			if (sub === "migrate") {
				const result = migrateSettings(agentDir);
				if (!result.ok) {
					ctx.ui.notify(`migrate failed: ${result.error}`, "error");
					return;
				}

				const lines = [
					result.changed.length ? `updated: ${result.changed.join(", ")}` : "no package changes needed",
					result.skipped.length ? `already in sync: ${result.skipped.join(", ")}` : "",
					result.added.length ? `added: ${result.added.join(", ")}` : "",
					result.backupPath ? `backup: ${result.backupPath}` : "",
					"Restart pi to apply deferred settings.",
				].filter(Boolean);
				ctx.ui.notify(lines.join("\n"), "info");
				if (result.changed.length > 0) rt.restartRequired = true;
				helpers.refreshStatus(rt);
				return;
			}

			if (sub === "delete") {
				const target = rest.join(" ").trim();
				if (!target) {
					const listed = snapshotList(agentDir);
					ctx.ui.notify(
						listed.length === 0
							? `no snapshots saved — nothing to delete\n(storage: ${snapshotDir(agentDir)})`
							: [
									"saved snapshots:",
									...listed.map((s) => `  ${s.name}  (${s.specCount} specs, ${s.packageCount} packages, ${s.savedAt})`),
									"",
									"usage: /lazy delete <name>",
								].join("\n"),
						"info",
					);
					return;
				}
				const deleted = snapshotDelete(agentDir, target);
				if (!deleted.ok) {
					ctx.ui.notify(`delete failed: ${deleted.error}`, "error");
					return;
				}
				ctx.ui.notify(`deleted snapshot "${target}"`, "info");
				return;
			}

			if (sub === "snapshot" || sub === "snap") {
				const snapshotName = rest.join(" ").trim();
				if (!snapshotName) {
					const listed = snapshotList(agentDir);
					ctx.ui.notify(
						listed.length === 0
							? `no snapshots saved — create one with /lazy snapshot <name>\n(storage: ${snapshotDir(agentDir)})`
							: [
									"saved snapshots:",
									...listed.map((s) => `  ${s.name}  (${s.specCount} specs, ${s.packageCount} packages, ${s.savedAt})`),
									"",
									`storage: ${snapshotDir(agentDir)}`,
								].join("\n"),
						"info",
					);
					return;
				}
				const result = snapshotSave(agentDir, snapshotName);
				if (!result.ok) {
					ctx.ui.notify(`snapshot failed: ${result.error}`, "error");
					return;
				}
				ctx.ui.notify(
					[
						`saved snapshot "${snapshotName}" — ${result.specCount} specs + ${result.packageCount} settings packages`,
						`  → ${result.path}`,
						result.overwrote ? `  overwrote previous (kept as ${result.previous})` : "",
					]
						.filter(Boolean)
						.join("\n"),
					"info",
				);
				return;
			}

			if (sub === "restore") {
				const snapshotName = rest.join(" ").trim();
				if (!snapshotName) {
					ctx.ui.notify("usage: /lazy restore <name>   ·   /lazy snapshot   to list saved snapshots", "warning");
					return;
				}
				const result = snapshotRestore(agentDir, snapshotName);
				if (!result.ok) {
					ctx.ui.notify(`restore failed: ${result.error}`, "error");
					return;
				}
				rt.config = loadConfig(agentDir);
				rt.restartRequired = true;
				helpers.refreshStatus(rt);
				ctx.ui.notify(
					[
						`restored snapshot "${snapshotName}" — scheme replaced (not merged)`,
						`  lazy.json:     ${result.specCount} specs`,
						`  settings.json: ${result.packageCount} packages registered`,
						`  migrate:       ${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated`,
						result.added.length ? `  new specs:      ${result.added.join(", ")}` : "",
						result.removed.length ? `  no longer registered: ${result.removed.join(", ")}` : "",
						"  node_modules untouched — `pi install npm:<name>` brings any of them back",
						...result.backups.map((b) => `  backup: ${b}`),
						"Not in effect yet — run /reload for the change to take effect.",
					]
						.filter(Boolean)
						.join("\n"),
					"info",
				);
				return;
			}

			if (sub === "rescue" || sub === "panic") {
				const result = rescueNative(agentDir);
				if (!result.ok) {
					ctx.ui.notify(`rescue failed: ${result.error}`, "error");
					return;
				}
				rt.config = loadConfig(agentDir);
				rt.restartRequired = true;
				helpers.refreshStatus(rt);

				const lines = ["rescued — every package handed back to native Pi"];
				lines.push(`  lazy.json: ${result.specsCleared} spec${result.specsCleared === 1 ? "" : "s"} cleared`);
				if (result.handedBack.length > 0) {
					lines.push(`  settings.json: ${result.handedBack.length} entr${result.handedBack.length === 1 ? "y" : "ies"} restored to eager:`);
					for (const s of result.handedBack) lines.push(`    ${s}`);
				} else {
					lines.push("  settings.json: no lazy-written filters found — nothing to restore");
				}
				if (result.keptOverrides.length > 0) {
					lines.push("  kept explicit entry filters (not written by lazy):");
					for (const s of result.keptOverrides) lines.push(`    ${s}`);
				}
				for (const p of result.backups) lines.push(`  backup: ${p}`);
				lines.push("Not in effect yet — run /reload for the change to take effect.");
				lines.push("To come back: /lazy init (rebuild the catalog) or restore a *.bak.rescue-* file.");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "enable" || sub === "en") {
				const name = rest.join(" ").trim();
				if (!name) {
					ctx.ui.notify(formatCatalogForToggle(loadConfig(agentDir), "enable"), "info");
					return;
				}
				const result = enablePackage(agentDir, name);
				if (!result.ok) {
					ctx.ui.notify(`enable failed: ${result.error}`, "error");
					return;
				}
				rt.config = loadConfig(agentDir);
				if (result.name) {
					const entry = rt.entries.get(result.name);
					if (entry) {
						delete entry.spec.disabled;
						if (entry.state === "disabled") {
							entry.state = entry.loadedAt ? "loaded" : entry.moduleLazyReady ? "pending" : "eager";
						}
					}
				}
				if (!result.noop) rt.restartRequired = true;
				helpers.refreshStatus(rt);

				if (result.noop) {
					ctx.ui.notify(`enabled ${result.name ?? name} — already enabled [${result.mode}], nothing to do`, "info");
					return;
				}
				const lines = [`enabled ${result.name} — cleared disabled flag [${result.mode}]`];
				lines.push(`  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`);
				if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
				for (const p of result.backups) lines.push(`  backup: ${p}`);
				lines.push("Not in effect yet — run /reload for the change to take effect.");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "disable" || sub === "d") {
				const name = rest.join(" ").trim();
				if (!name) {
					ctx.ui.notify(formatCatalogForToggle(loadConfig(agentDir), "disable"), "info");
					return;
				}
				const result = disablePackage(agentDir, name);
				if (!result.ok) {
					ctx.ui.notify(`disable failed: ${result.error}`, "error");
					return;
				}
				rt.config = loadConfig(agentDir);
				if (result.name) {
					const entry = rt.entries.get(result.name);
					if (entry) {
						entry.spec.disabled = true;
						if (entry.state === "pending" || entry.state === "eager") entry.state = "disabled";
					}
				}
				if (!result.noop) rt.restartRequired = true;
				helpers.refreshStatus(rt);

				if (result.noop) {
					ctx.ui.notify(`disabled ${result.name ?? name} — already disabled, nothing to do`, "info");
					return;
				}
				const lines = [`disabled ${result.name} — kept spec in lazy.json (disabled: true) and deferred in settings.json`];
				lines.push(`  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`);
				if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
				for (const p of result.backups) lines.push(`  backup: ${p}`);
				lines.push("Not in effect yet — run /reload for the change to take effect.");
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "set") {
				const targetName = (rest[0] ?? "").trim();
				const modeRaw = rest.slice(1).join(" ").trim();

				if (!targetName) {
					const config = loadConfig(agentDir);
					ctx.ui.notify(
						[
							"usage: /lazy set <name> true|false|after-start",
							"",
							...config.specs.map((s) => `  ${s.name.padEnd(28)} ${modeText(effectiveMode(config, s))}${s.disabled ? " (disabled)" : ""}`),
						].join("\n"),
						"info",
					);
					return;
				}

				if (!modeRaw) {
					const config = loadConfig(agentDir);
					const resolved = resolveSpecByName(config, targetName, agentDir);
					if (!resolved.spec) {
						ctx.ui.notify(resolved.error ?? `no package named '${targetName}'`, "warning");
						return;
					}
					ctx.ui.notify(
						`${resolved.spec.name}: ${modeText(effectiveMode(config, resolved.spec))}\nusage: /lazy set ${resolved.spec.name} ${SETTABLE_MODES.join("|")}`,
						"info",
					);
					return;
				}

				const mode = parseLazyMode(modeRaw);
				if (mode === null) {
					ctx.ui.notify(`unknown mode '${modeRaw}' — pick one of: ${SETTABLE_MODES.join(", ")}`, "warning");
					return;
				}

				const result = setLazyMode(agentDir, targetName, mode);
				if (!result.ok) {
					ctx.ui.notify(`set failed: ${result.error}`, "error");
					return;
				}

				rt.config = loadConfig(agentDir);
				const entry = result.name ? rt.entries.get(result.name) : undefined;
				if (entry) entry.spec.lazy = mode;
				if (!result.noop) rt.restartRequired = true;
				helpers.refreshStatus(rt);

				if (result.noop) {
					ctx.ui.notify(`${result.name} already ${modeText(mode)} — nothing to do`, "info");
					return;
				}

				const lines = [`${result.name}: ${modeText(result.previous ?? true)} → ${modeText(mode)}`];
				lines.push("  lazy.json: spec updated");
				lines.push(
					`  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`,
				);
				if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
				if (result.backup) lines.push(`  backup: ${result.backup}`);
				lines.push(
					mode === false
						? "Not in effect yet — eager loading happens at startup: run /reload (or restart pi)."
						: "Takes effect on the next session or after /reload.",
				);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "doctor") {
				ctx.ui.notify(runDoctor(agentDir, rt).join("\n"), "info");
				return;
			}

			if (sub === "load" || sub === "l") {
				const name = rest.join(" ").trim();
				if (!name) {
					ctx.ui.notify("usage: /lazy load <name>", "warning");
					return;
				}
				const res = await helpers.loadByName(pi, rt, name, ctx);
				if (!res.ok) {
					ctx.ui.notify(`load failed: ${res.error}`, "error");
					return;
				}
				if (res.alreadyLoaded) {
					ctx.ui.notify(`${res.name} already loaded/eager`, "info");
					return;
				}
				ctx.ui.notify(
					`loaded ${res.name}${res.loadMs != null ? ` in ${res.loadMs}ms` : ""}${
						res.tools?.length ? ` — tools: ${res.tools.join(", ")}` : ""
					}`,
					"info",
				);
				return;
			}

			ctx.ui.notify(
				"usage: /lazy [status|list|profile|load <name>|set <name> true|false|after-start|disable <name>|enable <name>|rescue|snapshot <name>|restore <name>|delete <name>|init|scan|migrate|auto on|off|quiet on|off|config|doctor]",
				"warning",
			);
		},
	});
}
