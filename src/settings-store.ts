import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getSettingsPath } from "./config.ts";
import { sourcesMatch } from "./resolve.ts";
import type { LazyConfig, LazySpec } from "./types.ts";

export const MAX_BACKUPS_PER_FILE = 3;

const BACKUP_STAMP_RE = /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?$/;

export type SettingsReadResult =
	| { ok: true; path: string; exists: boolean; settings: Record<string, unknown> }
	| { ok: false; path: string; error: string };

/**
 * Extract the source string from either a string or object package entry.
 */
export function sourceOf(entry: unknown): string | null {
	const raw = typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { source?: unknown }).source : undefined;
	return typeof raw === "string" ? raw : null;
}

/**
 * Read and validate settings.json as a plain object. Returns an empty object
 * with `exists: false` when the file is absent.
 */
export function readSettingsObject(agentDir: string): SettingsReadResult {
	const path = getSettingsPath(agentDir);
	if (!existsSync(path)) {
		return { ok: true, path, exists: false, settings: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, path, error: "settings.json root must be an object" };
		}
		return { ok: true, path, exists: true, settings: parsed as Record<string, unknown> };
	} catch (err) {
		return { ok: false, path, error: err instanceof Error ? err.message : String(err) };
	}
}

export function readSettingsPackages(agentDir: string): unknown[] {
	const res = readSettingsObject(agentDir);
	if (!res.ok) return [];
	return Array.isArray(res.settings.packages) ? res.settings.packages : [];
}

export function readSettingsExtensions(agentDir: string): unknown[] {
	const res = readSettingsObject(agentDir);
	if (!res.ok) return [];
	return Array.isArray(res.settings.extensions) ? res.settings.extensions : [];
}

function backupSortKey(dir: string, filename: string): { stamp: string; seq: number; mtimeMs: number } {
	const match = filename.match(BACKUP_STAMP_RE);
	if (match) {
		return { stamp: match[1]!, seq: match[2] ? Number(match[2]) : 0, mtimeMs: 0 };
	}
	try {
		return { stamp: "", seq: 0, mtimeMs: statSync(join(dir, filename)).mtimeMs };
	} catch {
		return { stamp: "", seq: 0, mtimeMs: 0 };
	}
}

/**
 * Write a rolling backup in the same directory as `filePath`, keeping at most
 * `maxKeep` backups matching `<basename>.bak.*` sorted newest-first.
 */
export function createRollingBackup(
	filePath: string,
	tag: string,
	maxKeep = MAX_BACKUPS_PER_FILE,
): string | undefined {
	if (!existsSync(filePath)) return undefined;

	const dir = dirname(filePath);
	const base = basename(filePath);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	let backupPath = `${filePath}.bak.${tag}-${stamp}`;
	let seq = 1;
	while (existsSync(backupPath)) {
		backupPath = `${filePath}.bak.${tag}-${stamp}-${String(seq).padStart(2, "0")}`;
		seq++;
	}

	copyFileSync(filePath, backupPath);

	try {
		const prefix = `${base}.bak.`;
		const existing = readdirSync(dir)
			.filter((name) => name.startsWith(prefix))
			.sort((a, b) => {
				const ka = backupSortKey(dir, a);
				const kb = backupSortKey(dir, b);
				if (ka.stamp !== kb.stamp) return ka.stamp < kb.stamp ? 1 : -1;
				if (ka.seq !== kb.seq) return kb.seq - ka.seq;
				if (ka.mtimeMs !== kb.mtimeMs) return kb.mtimeMs - ka.mtimeMs;
				return b.localeCompare(a);
			});
		for (const stale of existing.slice(Math.max(0, maxKeep))) {
			try {
				unlinkSync(join(dir, stale));
			} catch {
				/* best effort pruning */
			}
		}
	} catch {
		/* best effort pruning */
	}

	return backupPath;
}

/**
 * Three-tier spec lookup: exact name, source match, then unambiguous case-insensitive substring.
 */
export function resolveSpecByName(
	config: LazyConfig,
	name: string,
	agentDir: string,
): { spec?: LazySpec; error?: string } {
	const exact = config.specs.find((s) => s.name === name);
	if (exact) return { spec: exact };
	const bySource = config.specs.find((s) => sourcesMatch(s.source, name, agentDir));
	if (bySource) return { spec: bySource };
	const needle = name.toLowerCase();
	const bySubstring = config.specs.filter((s) => s.name.toLowerCase().includes(needle));
	if (bySubstring.length === 1) return { spec: bySubstring[0] };
	if (bySubstring.length > 1) {
		return { error: `'${name}' is ambiguous — matches: ${bySubstring.map((s) => s.name).join(", ")}` };
	}
	return { error: `no package named '${name}' in the lazy catalog` };
}

/**
 * Routine notices when bootQuiet is on: append to logs/pi-lazy.log instead of
 * the terminal or chat notifications.
 */
export function lazyLog(agentDir: string, line: string): void {
	try {
		const dir = join(agentDir, "logs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pi-lazy.log"), `[${new Date().toISOString()}] ${line}\n`, { flag: "a" });
	} catch {
		/* log unavailable */
	}
}
