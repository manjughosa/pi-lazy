import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { LazySpec } from "./types.ts";

interface PiManifest {
	extensions?: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeIsDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function safeIsFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function isPathWithin(parent: string, child: string): boolean {
	const check = (p: string, c: string) => {
		const rel = relative(foldFilesystemCase(p), foldFilesystemCase(c));
		return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
	};
	if (check(parent, child)) return true;
	try {
		return check(realpathSync(parent), realpathSync(child));
	} catch {
		return false;
	}
}

export function npmPackageName(source: string): string | null {
	if (source.startsWith("npm:")) {
		const rest = source.slice(4);
		// strip version pins: npm:@scope/pkg@1.2.3 or npm:pkg@1.2.3
		if (rest.startsWith("@")) {
			const m = rest.match(/^(@[^/]+\/[^@]+)/);
			return m?.[1] ?? rest;
		}
		return rest.split("@")[0] ?? rest;
	}
	// bare npm name — platform-native absolute paths (drive-rooted, UNC) are local
	// paths, not package names; otherwise a Windows UNC share would be probed
	// under npm/node_modules and silently resolve to null.
	const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(source) || source.startsWith("\\\\");
	if (!source.includes(":") && !source.startsWith(".") && !source.startsWith("/") && !source.startsWith("~") && !windowsAbsolute) {
		return source.startsWith("@") ? (source.match(/^(@[^/]+\/[^@]+)/)?.[1] ?? source) : source.split("@")[0]!;
	}
	return null;
}

function npmPackageIdentity(source: string): { name: string; selector?: string } | null {
	const name = npmPackageName(source);
	if (!name) return null;
	const rest = source.startsWith("npm:") ? source.slice(4) : source;
	const selector = rest.slice(name.length);
	return { name, ...(selector.startsWith("@") && selector.length > 1 ? { selector: selector.slice(1) } : {}) };
}

export function isLocalExtensionSource(source: string, agentDir = getAgentDir()): boolean {
	const trimmed = source.trim();
	if (!trimmed || npmPackageName(trimmed)) return false;
	if (
		trimmed.startsWith("git:") ||
		trimmed.startsWith("https://") ||
		trimmed.startsWith("http://") ||
		trimmed.startsWith("ssh://")
	) {
		return false;
	}
	return isPathWithin(join(agentDir, "extensions"), resolve(agentDir, trimmed));
}

export function resolvePackageRoot(source: string, agentDir = getAgentDir(), cwd = process.cwd()): string | null {
	const npmName = npmPackageName(source);
	if (npmName) {
		const candidates = [
			join(agentDir, "npm", "node_modules", npmName),
			join(cwd, ".pi", "npm", "node_modules", npmName),
		];
		for (const c of candidates) {
			if (safeIsDirectory(c)) return c;
		}
		return null;
	}

	if (source.startsWith("git:") || source.startsWith("https://") || source.startsWith("http://") || source.startsWith("ssh://")) {
		return null;
	}

	// Global settings are agent-relative in Pi itself. Match that base first,
	// retaining cwd fallback for legacy hand-written/project-local lazy specs.
	for (const candidate of [resolve(agentDir, source), resolve(cwd, source)]) {
		if (safeIsDirectory(candidate) || (safeIsFile(candidate) && isExtensionFile(candidate))) {
			return candidate;
		}
	}
	return null;
}

function readPiManifest(packageRoot: string): PiManifest | null {
	const pj = join(packageRoot, "package.json");
	if (!existsSync(pj)) return null;
	try {
		const pkg = JSON.parse(readFileSync(pj, "utf-8")) as unknown;
		if (!isRecord(pkg) || !isRecord(pkg.pi)) return null;
		const extensions = Array.isArray(pkg.pi.extensions)
			? pkg.pi.extensions.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			: undefined;
		return { extensions };
	} catch {
		return null;
	}
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js") || name.endsWith(".mts") || name.endsWith(".mjs");
}

const PROBE_MAX_BYTES = 1_500_000;
const QUOTE_CLASS = "[\\x60\"']";
const REGISTER_CMD_LITERAL_RE = new RegExp(`(?<![\\w$])registerCommand\\s*\\(\\s*${QUOTE_CLASS}([\\w][\\w:.-]{0,79})${QUOTE_CLASS}`, "g");

/**
 * Static probe for literal `registerCommand("name", ...)` calls in entry source files.
 * Computed/wrapped commands stay invisible here and are captured at runtime by learnCommandsToSpec.
 */
export function probeStaticCommands(packageRoot: string): string[] {
	const found = new Set<string>();
	for (const file of resolveExtensionEntries(packageRoot)) {
		let text: string;
		try {
			if (statSync(file).size > PROBE_MAX_BYTES) continue;
			text = readFileSync(file, "utf-8");
		} catch {
			continue; // unreadable source simply means "no static commands"
		}
		collectStaticCommands(text, found);
	}
	return [...found].sort();
}

export function collectStaticCommands(text: string, into: Set<string>): void {
	for (const m of text.matchAll(REGISTER_CMD_LITERAL_RE)) into.add(m[1]);
}

function findIndexEntry(dir: string): string | null {
	for (const name of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
		const candidate = join(dir, name);
		if (safeIsFile(candidate)) return candidate;
	}
	return null;
}

/**
 * Resolve extension entry files for a package root or single-file extension.
 */
export function resolveExtensionEntries(packageRoot: string): string[] {
	if (safeIsFile(packageRoot) && isExtensionFile(packageRoot)) {
		return [packageRoot];
	}
	const manifest = readPiManifest(packageRoot);
	if (manifest?.extensions?.length) {
		const entries: string[] = [];
		for (const extPath of manifest.extensions) {
			const resolved = resolve(packageRoot, extPath);
			const withinRoot = relative(packageRoot, resolved);
			if (withinRoot === ".." || withinRoot.startsWith(`..${sep}`) || isAbsolute(withinRoot)) continue;
			if (!existsSync(resolved)) continue;
			let st;
			try {
				st = statSync(resolved);
			} catch {
				continue;
			}
			if (st.isFile() && isExtensionFile(resolved)) {
				entries.push(resolved);
				continue;
			}
			if (st.isDirectory()) {
				const idx = findIndexEntry(resolved);
				if (idx) entries.push(idx);
				else {
					// directory of extension files (e.g. extensions/*.ts)
					try {
						for (const item of readdirSync(resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
							if (item.isFile() && isExtensionFile(item.name)) {
								entries.push(join(resolved, item.name));
							}
						}
					} catch {
						/* ignore */
					}
				}
			}
		}
		if (entries.length > 0) return entries;
	}

	const rootIdx = findIndexEntry(packageRoot);
	return rootIdx ? [rootIdx] : [];
}

export function resolveSpecPaths(spec: LazySpec, agentDir = getAgentDir(), cwd = process.cwd()) {
	const packageRoot = resolvePackageRoot(spec.source, agentDir, cwd);
	if (!packageRoot) {
		return { packageRoot: null as string | null, extensionPaths: [] as string[] };
	}
	return {
		packageRoot,
		extensionPaths: resolveExtensionEntries(packageRoot),
	};
}

export function toAgentRelativePosix(filePath: string, agentDir = getAgentDir()): string | null {
	const normalizeRel = (base: string, target: string) => {
		const rel = relative(base, target);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
		return rel.split(sep).join("/").replace(/^\.\//, "");
	};
	const direct = normalizeRel(agentDir, filePath);
	if (direct) return direct;
	try {
		return normalizeRel(realpathSync(agentDir), realpathSync(filePath));
	} catch {
		return null;
	}
}

export function localExtensionExcludeRule(entryFilePath: string, agentDir = getAgentDir()): string | null {
	const rel = toAgentRelativePosix(entryFilePath, agentDir);
	return rel ? `-${rel}` : null;
}

export function matchesExcludeRule(entry: unknown, relPosix: string): boolean {
	if (typeof entry !== "string" || !entry.startsWith("-")) return false;
	const normalizedPattern = entry
		.slice(1)
		.replace(/^(?:\.\/|\.\\)+/, "")
		.replace(/\\/g, "/");
	return foldFilesystemCase(normalizedPattern) === foldFilesystemCase(relPosix);
}

/** Detect whether settings keeps this spec deferred (packages[].extensions=[] or settings.extensions exclude). */
export function isModuleLazyInSettings(
	source: string,
	settingsPackages: unknown[],
	agentDir = getAgentDir(),
	settingsExtensions?: unknown[],
): boolean {
	if (isLocalExtensionSource(source, agentDir)) {
		if (!Array.isArray(settingsExtensions)) return false;
		const entryPaths = resolveSpecPaths({ name: "", source }, agentDir).extensionPaths;
		if (entryPaths.length === 0) return false;
		for (const entryFile of entryPaths) {
			const rel = toAgentRelativePosix(entryFile, agentDir);
			if (!rel || !settingsExtensions.some((item) => matchesExcludeRule(item, rel))) {
				return false;
			}
		}
		// If a legacy entry for this local extension still sits in settings.packages,
		// Pi's package loader runs before auto-discovered extensions/ overrides — so it
		// must also be deferred (extensions: []) and unambiguous.
		const legacyIndices = findSettingsPackageIndices(settingsPackages, source, agentDir);
		if (legacyIndices.length > 1) return false;
		if (legacyIndices.length === 1) {
			const match = settingsPackages[legacyIndices[0]];
			const ok =
				!!match &&
				typeof match === "object" &&
				Array.isArray((match as { extensions?: unknown }).extensions) &&
				(match as { extensions: unknown[] }).extensions.length === 0;
			if (!ok) return false;
		}
		return true;
	}

	const matches: unknown[] = [];
	for (const entry of settingsPackages) {
		if (typeof entry === "string") {
			if (sourcesMatch(entry, source, agentDir)) matches.push(entry);
			continue;
		}
		if (entry && typeof entry === "object") {
			const obj = entry as { source?: string; extensions?: unknown };
			if (typeof obj.source === "string" && sourcesMatch(obj.source, source, agentDir)) matches.push(entry);
		}
	}
	if (matches.length !== 1) return false;
	const match = matches[0];
	return (
		!!match &&
		typeof match === "object" &&
		Array.isArray((match as { extensions?: unknown }).extensions) &&
		(match as { extensions: unknown[] }).extensions.length === 0
	);
}

export function normalizeSourceKey(source: string, agentDir = getAgentDir(), cwd = process.cwd()): string {
	const trimmed = source.trim();
	const npm = npmPackageName(trimmed);
	if (npm) return `npm:${trimmed.startsWith("npm:") ? trimmed.slice(4) : trimmed}`;
	// P14: resolve local paths through junctions/symlinks so two spellings of the
	// same directory (E:\pi-agent\agent\... vs C:\Users\...\.pi\agent\...) share one
	// dedup key instead of becoming two specs / two roster entries.
	// Case folding is filesystem-specific: Windows and drive/UNC spellings fold,
	// but a POSIX filesystem may legitimately hold two case-differing packages.
	try {
		return foldFilesystemCase(realpathSync(resolvePackageRoot(trimmed, agentDir, cwd) ?? trimmed)).replace(/[\\\/]+$/, "");
	} catch {
		return foldFilesystemCase(trimmed).replace(/[\\\/]+$/, "");
	}
}

function foldFilesystemCase(value: string): string {
	const windowsStyle = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
	return process.platform === "win32" || windowsStyle ? value.toLowerCase() : value;
}

export function sourcesMatch(left: string, right: string, agentDir = getAgentDir(), cwd = process.cwd()): boolean {
	if (typeof left !== "string" || typeof right !== "string") return false;
	const leftNpm = npmPackageIdentity(left);
	const rightNpm = npmPackageIdentity(right);
	if (leftNpm || rightNpm) {
		if (!leftNpm || !rightNpm || leftNpm.name !== rightNpm.name) return false;
		return !leftNpm.selector || !rightNpm.selector || leftNpm.selector === rightNpm.selector;
	}
	return normalizeSourceKey(left, agentDir, cwd) === normalizeSourceKey(right, agentDir, cwd);
}

export function findSettingsPackageIndex(settingsPackages: unknown[], source: string, agentDir = getAgentDir()): number {
	return findSettingsPackageIndices(settingsPackages, source, agentDir)[0] ?? -1;
}

/**
 * Specs for every package pi is configured to load that no existing spec covers.
 *
 * Scope is deliberately limited to `settings.json`'s `packages` array — the
 * authoritative list of what pi actually loads. Packages merely present in
 * node_modules are NOT returned: lazy never activates a package pi has not
 * registered, so a spec for one would be inert and would confuse `/lazy status`.
 * This mirrors migrate's Guard 1 (never fabricate settings entries).
 *
 * A package is skipped when it cannot be given a meaningful default: a bare
 * `"extensions": ["+..."]` entry is an explicit opt-in to one entrypoint, and
 * inferring lazy's own `cmd`/`keywords` for an unknown extension would be guesswork.
 * Those keep their current behaviour until the operator writes a spec by hand.
 */
/** Probe static commands from a spec source without throwing. */
function probeStaticCommandsForSource(source: string, agentDir = getAgentDir()): string[] {
	try {
		const root = resolvePackageRoot(source, agentDir);
		return root ? probeStaticCommands(root) : [];
	} catch {
		return [];
	}
}

export function discoverSpecsFromSettings(
	settingsPackages: unknown[],
	existing: LazySpec[],
	agentDir = getAgentDir(),
): LazySpec[] {
	const covered = new Set(existing.map((spec) => normalizeSourceKey(spec.source, agentDir)));
	const discovered: LazySpec[] = [];
	const seen = new Set<string>();

	settingsPackages.forEach((entry) => {
		let source: string;
		let extensionFilter: unknown;

		if (typeof entry === "string") {
			source = entry;
		} else if (entry && typeof entry === "object" && typeof (entry as { source?: string }).source === "string") {
			source = (entry as { source: string }).source;
			extensionFilter = (entry as { extensions?: unknown }).extensions;
		} else {
			return;
		}

		const key = normalizeSourceKey(source, agentDir);
		if (covered.has(key) || seen.has(key)) return;
		seen.add(key);

		// Entries that select specific entrypoints are left to the operator.
		if (Array.isArray(extensionFilter) && extensionFilter.length > 0) return;

		discovered.push({
			name: specNameFromSource(source),
			source,
			lazy: false,
			keywords: [specNameFromSource(source)],
			cmd: probeStaticCommandsForSource(source, agentDir),
			description: "auto-discovered from settings.json — stays eager; set lazy/after-start to defer it",
		});
	});

	return discovered;
}

/**
 * Local extensions living directly under `<agent-dir>/extensions/`:
 * both single files (`*.ts`/`*.js`/`*.mts`/`*.mjs`) and subdirectories with
 * either `package.json` `pi.extensions` or `index.ts`/`index.js`.
 *
 * Pi auto-discovers these directly, so deferral uses top-level
 * `settings.extensions` exclusions (`-extensions/...`) rather than duplicating
 * them into `settings.packages`.
 */
export function discoverLocalExtensions(agentDir: string, existing: LazySpec[]): LazySpec[] {
	const extensionsDir = join(agentDir, "extensions");
	if (!existsSync(extensionsDir)) return [];

	const covered = new Set(existing.map((spec) => normalizeSourceKey(spec.source, agentDir)));
	const found: LazySpec[] = [];

	let entries;
	try {
		entries = readdirSync(extensionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}

	for (const entry of entries) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const fullPath = join(extensionsDir, entry.name);
		let isDir = entry.isDirectory();
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			try {
				const st = statSync(fullPath);
				isDir = st.isDirectory();
				isFile = st.isFile();
			} catch {
				continue;
			}
		}

		if (isFile) {
			if (!isExtensionFile(entry.name)) continue;
			const source = `./extensions/${entry.name}`;
			if (covered.has(normalizeSourceKey(source, agentDir))) continue;
			const name = entry.name.replace(/\.(?:ts|js|mts|mjs)$/, "");
			found.push({
				name,
				source,
				lazy: false,
				keywords: [name],
				cmd: probeStaticCommands(fullPath),
				description: "local extension file under extensions/ — stays eager; set lazy/after-start to defer it",
			});
			continue;
		}

		if (isDir) {
			const entryFiles = resolveExtensionEntries(fullPath);
			if (entryFiles.length === 0) continue;
			const source = `./extensions/${entry.name}`;
			if (covered.has(normalizeSourceKey(source, agentDir))) continue;
			const name = specNameFromSource(source);
			found.push({
				name,
				source,
				lazy: false,
				keywords: [name],
				cmd: probeStaticCommands(fullPath),
				description: "local extension under extensions/ — stays eager; set lazy/after-start to defer it",
			});
		}
	}

	return found;
}

/** Derive a readable spec name from a package source (npm:pkg, path, git URL). */
function specNameFromSource(source: string): string {
	const bare = source.startsWith("npm:") ? source.slice(4) : source;
	const name = npmPackageName(source);
	if (name) return name;
	const normalized = bare.replace(/\\/g, "/").replace(/\/+$/, "");
	const segments = normalized.split("/").filter(Boolean);
	return segments[segments.length - 1] ?? bare;
}

export function findSettingsPackageIndices(
	settingsPackages: unknown[],
	source: string,
	agentDir = getAgentDir(),
): number[] {
	const indices: number[] = [];
	settingsPackages.forEach((entry, index) => {
		if (typeof entry === "string") {
			if (sourcesMatch(entry, source, agentDir)) indices.push(index);
			return;
		}
		if (entry && typeof entry === "object" && typeof (entry as { source?: string }).source === "string") {
			if (sourcesMatch((entry as { source: string }).source, source, agentDir)) indices.push(index);
			return;
		}
	});
	return indices;
}
