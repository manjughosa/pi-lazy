import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, getLazyConfigPath, loadConfig, saveConfig } from "./config.ts";
import { migrateSettings } from "./migrate.ts";
import { sourcesMatch } from "./resolve.ts";
import { createRollingBackup, readSettingsObject, sourceOf } from "./settings-store.ts";
import type { LazyConfig } from "./types.ts";

export interface SnapshotRestoreResult {
	ok: boolean;
	specCount: number;
	packageCount: number;
	added: string[];
	removed: string[];
	migrated: number;
	backups: string[];
	error?: string;
}

/** Directory holding saved plugin snapshots. */
export function snapshotDir(agentDir: string): string {
	return join(agentDir, "lazy-snapshots");
}

/** Snapshot names are used as filenames, so restrict them to a safe subset. */
export function snapshotPathFor(agentDir: string, name: string): string | null {
	const trimmed = name.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/:*?"<>|]/.test(trimmed)) return null;
	return join(snapshotDir(agentDir), `${trimmed}.json`);
}

export function snapshotSave(
	agentDir: string,
	name: string,
): { ok: boolean; path: string; specCount: number; packageCount: number; overwrote: boolean; previous?: string; error?: string } {
	const path = snapshotPathFor(agentDir, name);
	const fail = (error: string) => ({ ok: false, path: path ?? "", specCount: 0, packageCount: 0, overwrote: false, error });
	if (!path) return fail(`invalid snapshot name "${name}" (avoid / \\ : * ? " < > | )`);

	const config = loadConfig(agentDir);
	const settingsRead = readSettingsObject(agentDir);
	if (!settingsRead.ok) {
		return fail(`settings.json unreadable, cannot capture packages: ${settingsRead.error}`);
	}
	if (!settingsRead.exists) {
		return fail("settings.json not found — cannot capture a loading scheme without it");
	}
	const packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
	const extensions = Array.isArray(settingsRead.settings.extensions) ? settingsRead.settings.extensions : undefined;

	try {
		mkdirSync(snapshotDir(agentDir), { recursive: true });
		let previous: string | undefined;
		if (existsSync(path)) {
			previous = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
			copyFileSync(path, previous);
		}
		atomicWriteJson(path, {
			name: name.trim(),
			savedAt: new Date().toISOString(),
			version: 2,
			config,
			settings: {
				packages,
				...(extensions !== undefined ? { extensions } : {}),
			},
		});
		return {
			ok: true,
			path,
			specCount: config.specs.length,
			packageCount: packages.length,
			overwrote: previous !== undefined,
			previous,
		};
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
}

export function snapshotRestore(agentDir: string, name: string): SnapshotRestoreResult {
	const path = snapshotPathFor(agentDir, name);
	const empty: SnapshotRestoreResult = { ok: false, specCount: 0, packageCount: 0, added: [], removed: [], migrated: 0, backups: [] };
	if (!path || !existsSync(path)) return { ...empty, error: `no saved snapshot named "${name}"` };

	let snapshot: { config?: LazyConfig; settings?: { packages?: unknown; extensions?: unknown } };
	try {
		snapshot = JSON.parse(readFileSync(path, "utf-8")) as typeof snapshot;
	} catch (err) {
		return { ...empty, error: `snapshot unreadable: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (!snapshot.config || !Array.isArray(snapshot.config.specs)) {
		return { ...empty, error: "snapshot has no spec list — was it written by an older version?" };
	}
	if (!Array.isArray(snapshot.settings?.packages)) {
		return {
			...empty,
			error: "snapshot carries no settings.packages — save it again with this version (a spec-only snapshot cannot register its packages)",
		};
	}

	const current = loadConfig(agentDir);
	const settingsRead = readSettingsObject(agentDir);
	const currentPackages = settingsRead.ok && Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];

	const nextSources = new Set(snapshot.settings.packages.map(sourceOf).filter((s): s is string => s !== null));
	const removed = currentPackages
		.map(sourceOf)
		.filter((s): s is string => s !== null && !nextSources.has(s));
	const currentNames = new Set(current.specs.map((s) => s.name));
	const added = snapshot.config.specs.map((s) => s.name).filter((n) => !currentNames.has(n));

	const backups: string[] = [];
	try {
		const lazyBak = createRollingBackup(getLazyConfigPath(agentDir), "snapshot");
		if (lazyBak) backups.push(lazyBak);
		if (settingsRead.ok && settingsRead.exists) {
			const settingsBak = createRollingBackup(settingsRead.path, "snapshot");
			if (settingsBak) backups.push(settingsBak);
			const nextSettings: Record<string, unknown> = { ...settingsRead.settings, packages: snapshot.settings.packages };
			if (Array.isArray(snapshot.settings.extensions)) {
				nextSettings.extensions = snapshot.settings.extensions;
			}
			atomicWriteJson(settingsRead.path, nextSettings);
		}

		saveConfig(snapshot.config, agentDir);
		const migration = migrateSettings(agentDir);
		return {
			ok: migration.ok,
			specCount: snapshot.config.specs.length,
			packageCount: snapshot.settings.packages.length,
			added,
			removed,
			migrated: migration.changed.length,
			backups,
			...(migration.ok ? {} : { error: `migrate failed: ${migration.error}` }),
		};
	} catch (err) {
		return { ...empty, backups, error: err instanceof Error ? err.message : String(err) };
	}
}

export function snapshotDelete(agentDir: string, name: string): { ok: boolean; error?: string } {
	const path = snapshotPathFor(agentDir, name);
	if (!path || !existsSync(path)) return { ok: false, error: `no saved snapshot named "${name}"` };
	try {
		unlinkSync(path);
		return { ok: true };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export function snapshotList(agentDir: string): Array<{ name: string; specCount: number; packageCount: number; savedAt: string }> {
	const dir = snapshotDir(agentDir);
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.filter((f) => f.endsWith(".json") && !f.includes(".bak-"))
			.map((f) => {
				try {
					const parsed = JSON.parse(readFileSync(join(dir, f), "utf-8")) as {
						savedAt?: string;
						config?: { specs?: unknown[] };
						settings?: { packages?: unknown[] };
					};
					return {
						name: f.replace(/\.json$/, ""),
						specCount: parsed.config?.specs?.length ?? 0,
						packageCount: parsed.settings?.packages?.length ?? 0,
						savedAt: parsed.savedAt ?? "unknown",
					};
				} catch {
					return { name: f.replace(/\.json$/, ""), specCount: 0, packageCount: 0, savedAt: "unreadable" };
				}
			})
			.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
	} catch {
		return [];
	}
}

export function mergeLiveIntoSnapshots(agentDir: string): { updated: string[]; added: number; error?: string } {
	const dir = snapshotDir(agentDir);
	if (!existsSync(dir)) return { updated: [], added: 0 };

	const liveSpecs = loadConfig(agentDir).specs;
	const settingsRead = readSettingsObject(agentDir);
	if (!settingsRead.ok) {
		return { updated: [], added: 0, error: `settings.json unreadable, snapshots left alone: ${settingsRead.error}` };
	}
	const livePackages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];

	const updated: string[] = [];
	let added = 0;
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.includes(".bak-"))) {
		const path = join(dir, file);
		let snap: { config?: LazyConfig; settings?: { packages?: unknown[] } };
		try {
			snap = JSON.parse(readFileSync(path, "utf-8")) as typeof snap;
		} catch {
			continue;
		}
		if (!snap.config || !Array.isArray(snap.config.specs)) continue;
		if (!Array.isArray(snap.settings?.packages)) continue;

		const savedSpecs = snap.config.specs;
		const savedPackages = snap.settings.packages;
		const missingSpecs = liveSpecs.filter(
			(s) => !savedSpecs.some((k) => k.name === s.name || sourcesMatch(k.source, s.source, agentDir)),
		);
		const knownSources = savedPackages.map(sourceOf).filter((s): s is string => s !== null);
		const missingPackages = livePackages.filter((e) => {
			const s = sourceOf(e);
			return s !== null && !knownSources.some((k) => sourcesMatch(k, s, agentDir));
		});
		if (missingSpecs.length === 0 && missingPackages.length === 0) continue;

		snap.config.specs = [...savedSpecs, ...missingSpecs];
		snap.settings.packages = [...savedPackages, ...missingPackages];
		atomicWriteJson(path, snap);
		updated.push(`${file.replace(/\.json$/, "")} (+${missingSpecs.length} spec, +${missingPackages.length} pkg)`);
		added += missingSpecs.length + missingPackages.length;
	}
	return { updated, added };
}
