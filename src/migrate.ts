import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { atomicWriteJson, isManagedLazy, loadConfig } from "./config.ts";
import {
	findSettingsPackageIndex,
	findSettingsPackageIndices,
	isLocalExtensionSource,
	localExtensionExcludeRule,
	matchesExcludeRule,
	resolveSpecPaths,
} from "./resolve.ts";
import { createRollingBackup, readSettingsObject } from "./settings-store.ts";
import type { LazySpec } from "./types.ts";

export interface MigrateResult {
	ok: boolean;
	backupPath?: string;
	settingsPath: string;
	changed: string[];
	skipped: string[];
	added: string[];
	error?: string;
}

function packageSource(spec: LazySpec): string {
	if (
		spec.source.startsWith("npm:") ||
		spec.source.startsWith("git:") ||
		spec.source.startsWith("http://") ||
		spec.source.startsWith("https://") ||
		spec.source.startsWith("ssh://") ||
		spec.source.startsWith("/") ||
		spec.source.startsWith(".")
	) {
		return spec.source;
	}
	return `npm:${spec.source}`;
}

export const RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"] as const;

function isFullyDeferred(entry: Record<string, unknown>): boolean {
	return RESOURCE_KEYS.every((key) => Array.isArray(entry[key]) && (entry[key] as unknown[]).length === 0);
}

function hasExclusions(entry: Record<string, unknown>): boolean {
	return RESOURCE_KEYS.some((key) => {
		const value = entry[key];
		return (
			Array.isArray(value) &&
			value.some((token) => typeof token === "string" && (token.trim().startsWith("-") || token.trim().startsWith("!")))
		);
	});
}

function deferPackageEntry(
	packages: unknown[],
	idx: number,
	source: string,
): "changed" | "skipped" | "exclusions" | "ignored" {
	const current = packages[idx];
	if (typeof current === "string") {
		packages[idx] = { source: current, extensions: [], skills: [], prompts: [], themes: [] };
		return "changed";
	}
	if (current && typeof current === "object") {
		const entry = current as Record<string, unknown>;
		if (isFullyDeferred(entry)) return "skipped";
		if (hasExclusions(entry)) return "exclusions";
		const obj = { ...entry };
		for (const key of RESOURCE_KEYS) obj[key] = [];
		if (typeof obj.source !== "string") obj.source = source;
		packages[idx] = obj;
		return "changed";
	}
	return "ignored";
}

function restorePackageEntry(packages: unknown[], idx: number): boolean {
	const current = packages[idx];
	if (!current || typeof current !== "object") return false;
	const obj = current as Record<string, unknown>;
	if (!(Array.isArray(obj.extensions) && obj.extensions.length === 0 && typeof obj.source === "string")) {
		return false;
	}
	const restored = { ...obj };
	for (const key of RESOURCE_KEYS) {
		if (Array.isArray(restored[key]) && (restored[key] as unknown[]).length === 0) delete restored[key];
	}
	packages[idx] = Object.keys(restored).length === 1 ? restored.source : restored;
	return true;
}

/**
 * Rewrite settings.json so managed lazy / disabled specs stay deferred:
 *  - npm / external packages: `settings.packages` gets empty resource arrays `[]`
 *  - local `extensions/`: top-level `settings.extensions` gets `-extensions/<entry>`
 */
export function migrateSettings(agentDir = getAgentDir()): MigrateResult {
	const settingsRead = readSettingsObject(agentDir);
	const settingsPath = settingsRead.path;
	const config = loadConfig(agentDir);

	if (!settingsRead.ok) {
		return { ok: false, settingsPath, changed: [], skipped: [], added: [], error: settingsRead.error };
	}
	if (!settingsRead.exists) {
		return { ok: false, settingsPath, changed: [], skipped: [], added: [], error: "settings.json not found" };
	}

	const settings = settingsRead.settings;
	const packages = Array.isArray(settings.packages) ? [...settings.packages] : [];
	const hadExtensionsKey = Array.isArray(settings.extensions);
	let extensions = hadExtensionsKey ? [...(settings.extensions as unknown[])] : [];
	let extensionsDirty = false;

	const changed: string[] = [];
	const skipped: string[] = [];
	const added: string[] = [];

	for (const spec of config.specs) {
		const matches = findSettingsPackageIndices(packages, spec.source, agentDir);
		if (matches.length > 1) {
			return {
				ok: false,
				settingsPath,
				changed,
				skipped,
				added,
				error: `duplicate settings.packages entries for ${spec.source} at indices ${matches.join(", ")}`,
			};
		}
	}

	const deferredSpecs = config.specs.filter((s) => s.disabled === true || isManagedLazy(s));
	const eagerSpecs = config.specs.filter((s) => !s.disabled && s.lazy === false);

	for (const spec of deferredSpecs) {
		if (isLocalExtensionSource(spec.source, agentDir)) {
			const entryPaths = resolveSpecPaths(spec, agentDir).extensionPaths;
			if (entryPaths.length === 0) {
				skipped.push(`${spec.name} (no extension entry found)`);
				continue;
			}
			let localChanged = false;
			for (const entryFile of entryPaths) {
				const rule = localExtensionExcludeRule(entryFile, agentDir);
				if (!rule) continue;
				const rel = rule.slice(1);
				if (!extensions.some((item) => matchesExcludeRule(item, rel))) {
					extensions.push(rule);
					localChanged = true;
					extensionsDirty = true;
				}
			}
			const legacyIdx = findSettingsPackageIndex(packages, spec.source, agentDir);
			if (legacyIdx !== -1) {
				const outcome = deferPackageEntry(packages, legacyIdx, packageSource(spec));
				if (outcome === "changed") localChanged = true;
			}
			if (localChanged) changed.push(spec.name);
			else skipped.push(spec.name);
			continue;
		}

		const source = packageSource(spec);
		const idx = findSettingsPackageIndex(packages, spec.source, agentDir);
		if (idx === -1) {
			skipped.push(`${spec.name} (not registered; left alone)`);
			continue;
		}
		const outcome = deferPackageEntry(packages, idx, source);
		if (outcome === "changed") changed.push(spec.name);
		else if (outcome === "exclusions") skipped.push(`${spec.name} (yielded: entry has exclusions)`);
		else skipped.push(spec.name);
	}

	for (const spec of eagerSpecs) {
		if (isLocalExtensionSource(spec.source, agentDir)) {
			const entryPaths = resolveSpecPaths(spec, agentDir).extensionPaths;
			const rels = entryPaths
				.map((f) => localExtensionExcludeRule(f, agentDir))
				.filter((r): r is string => r !== null)
				.map((r) => r.slice(1));
			let localRestored = false;
			if (rels.length > 0 && extensions.length > 0) {
				const filtered = extensions.filter((item) => !rels.some((rel) => matchesExcludeRule(item, rel)));
				if (filtered.length !== extensions.length) {
					extensions = filtered;
					localRestored = true;
					extensionsDirty = true;
				}
			}
			const legacyIdx = findSettingsPackageIndex(packages, spec.source, agentDir);
			if (legacyIdx !== -1 && restorePackageEntry(packages, legacyIdx)) {
				localRestored = true;
			}
			if (localRestored) changed.push(`${spec.name} (restored eager)`);
			continue;
		}

		const idx = findSettingsPackageIndex(packages, spec.source, agentDir);
		if (idx !== -1 && restorePackageEntry(packages, idx)) {
			changed.push(`${spec.name} (restored eager)`);
		}
	}

	if (changed.length === 0) {
		return { ok: true, settingsPath, changed, skipped, added };
	}

	let backupPath: string | undefined;
	try {
		backupPath = createRollingBackup(settingsPath, "lazy");
		settings.packages = packages;
		if (extensionsDirty) {
			if (hadExtensionsKey || extensions.length > 0) settings.extensions = extensions;
			else delete settings.extensions;
		}
		atomicWriteJson(settingsPath, settings);
		return { ok: true, backupPath, settingsPath, changed, skipped, added };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, backupPath, settingsPath, changed, skipped, added, error: message };
	}
}
