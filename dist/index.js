// src/index.ts
import { performance } from "node:perf_hooks";
import { Type } from "typebox";
import { getAgentDir as getAgentDir4 } from "@earendil-works/pi-coding-agent";

// src/commands.ts
import { existsSync as existsSync5 } from "node:fs";

// src/config.ts
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
var CONFIG_VERSION = 1;
var DEFAULT_AFTER_START_INITIAL_DELAY_MS = 750;
function getLazyConfigPath(agentDir = getAgentDir()) {
  return join(agentDir, "lazy.json");
}
function getSettingsPath(agentDir = getAgentDir()) {
  return join(agentDir, "settings.json");
}
function defaultConfig() {
  return {
    version: 1,
    defaults: { lazy: true },
    auto: false,
    autoLoadLimit: 1,
    afterStartInitialDelayMs: DEFAULT_AFTER_START_INITIAL_DELAY_MS,
    bootQuiet: true,
    specs: []
  };
}
function normalizeMode(value, fallback = true) {
  if (value === false || value === true || value === "after-start") return value;
  return fallback;
}
function normalizePositiveInteger(value, fallback) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}
function normalizeNonNegativeInteger(value, fallback) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}
function normalizeBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function normalizeStringArray(value, field, issues) {
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) {
    issues.push(`${field} must be an array of strings`);
    return void 0;
  }
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push(`${field} contains an empty or non-string value`);
      continue;
    }
    const normalized = item.trim();
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result.length > 0 ? result : void 0;
}
function normalizeSpec(value, index, defaultsLazy, issues) {
  const field = `specs[${index}]`;
  if (!isRecord(value)) {
    issues.push(`${field} must be an object`);
    return null;
  }
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const source = typeof value.source === "string" ? value.source.trim() : "";
  if (!name) issues.push(`${field}.name must be a non-empty string`);
  if (!source) issues.push(`${field}.source must be a non-empty string`);
  if (!name || !source) return null;
  const lazy = value.lazy === void 0 ? defaultsLazy : normalizeMode(value.lazy, defaultsLazy);
  if (value.lazy !== void 0 && lazy === defaultsLazy && value.lazy !== defaultsLazy) {
    issues.push(`${field}.lazy must be false, true, or "after-start"`);
  }
  let priority;
  if (value.priority !== void 0) {
    if (typeof value.priority === "number" && Number.isFinite(value.priority) && Number.isInteger(value.priority)) {
      priority = value.priority;
    } else {
      issues.push(`${field}.priority must be a finite integer`);
    }
  }
  const description = value.description === void 0 || typeof value.description === "string" ? value.description : void 0;
  if (value.description !== void 0 && description === void 0) {
    issues.push(`${field}.description must be a string`);
  }
  let disabled;
  if (value.disabled !== void 0) {
    if (typeof value.disabled === "boolean") {
      if (value.disabled) disabled = true;
    } else {
      issues.push(`${field}.disabled must be a boolean`);
    }
  }
  return {
    name,
    source,
    lazy,
    ...disabled ? { disabled: true } : {},
    ...priority === void 0 ? {} : { priority },
    ...description === void 0 ? {} : { description },
    cmd: normalizeStringArray(value.cmd, `${field}.cmd`, issues),
    tools: normalizeStringArray(value.tools, `${field}.tools`, issues),
    keys: normalizeStringArray(value.keys, `${field}.keys`, issues),
    event: normalizeStringArray(value.event, `${field}.event`, issues),
    keywords: normalizeStringArray(value.keywords, `${field}.keywords`, issues),
    dependencies: normalizeStringArray(value.dependencies, `${field}.dependencies`, issues)
  };
}
function reportConfigIssues(path, issues) {
  for (const issue of issues) console.error(`[pi-lazy] invalid ${path}: ${issue}`);
}
function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  let fd;
  try {
    const mode = existsSync(path) ? statSync(path).mode : 384;
    fd = openSync(tempPath, "wx", mode);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}
`, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = void 0;
    renameSync(tempPath, path);
    try {
      const dirFd = openSync(dirname(path), "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
    }
  } catch (err) {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
    }
    throw err;
  }
}
function loadConfig(agentDir = getAgentDir()) {
  const path = getLazyConfigPath(agentDir);
  if (!existsSync(path)) {
    const cfg = defaultConfig();
    try {
      saveConfig(cfg, agentDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[pi-lazy] failed to create lazy.json: ${message}`);
    }
    return cfg;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (!isRecord(parsed)) throw new Error("root must be a JSON object");
    const raw = parsed;
    const issues = [];
    const supportedVersion = raw.version === void 0 || raw.version === CONFIG_VERSION;
    if (!supportedVersion) {
      issues.push(`unsupported version ${String(raw.version)} (expected ${CONFIG_VERSION})`);
    }
    const defaults = isRecord(raw.defaults) ? raw.defaults : {};
    if (raw.defaults !== void 0 && !isRecord(raw.defaults)) issues.push("defaults must be an object");
    const defaultsLazy = normalizeMode(defaults.lazy, true);
    if (defaults.lazy !== void 0 && defaultsLazy === true && defaults.lazy !== true) {
      issues.push('defaults.lazy must be false, true, or "after-start"');
    }
    const specs = [];
    const names = /* @__PURE__ */ new Set();
    if (!supportedVersion) {
      issues.push("unsupported configuration is disabled until it is migrated");
    } else if (!Array.isArray(raw.specs)) {
      issues.push("specs must be an array; no packages will be managed until it is fixed");
    } else {
      for (let i = 0; i < raw.specs.length; i++) {
        const spec = normalizeSpec(raw.specs[i], i, defaultsLazy, issues);
        if (!spec) continue;
        if (names.has(spec.name)) {
          issues.push(`duplicate spec name '${spec.name}' at specs[${i}]`);
          continue;
        }
        names.add(spec.name);
        specs.push(spec);
      }
    }
    for (const spec of specs) {
      for (const dependency of spec.dependencies ?? []) {
        if (!names.has(dependency)) issues.push(`spec '${spec.name}' references unknown dependency '${dependency}'`);
      }
    }
    reportConfigIssues(path, issues);
    return {
      version: 1,
      defaults: { lazy: defaultsLazy },
      auto: normalizeBoolean(raw.auto, false),
      autoLoadLimit: normalizePositiveInteger(raw.autoLoadLimit, 1),
      afterStartInitialDelayMs: normalizeNonNegativeInteger(
        raw.afterStartInitialDelayMs,
        DEFAULT_AFTER_START_INITIAL_DELAY_MS
      ),
      bootQuiet: normalizeBoolean(raw.bootQuiet, true),
      specs
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[pi-lazy] failed to parse lazy.json: ${message}`);
    return defaultConfig();
  }
}
function saveConfig(config, agentDir = getAgentDir()) {
  const path = getLazyConfigPath(agentDir);
  atomicWriteJson(path, config);
  return path;
}
function isManagedLazy(spec) {
  return !spec.disabled && spec.lazy !== false;
}

// src/doctor.ts
import { readFileSync as readFileSync4 } from "node:fs";
import { join as join4 } from "node:path";

// src/resolve.ts
import { existsSync as existsSync2, readdirSync, readFileSync as readFileSync2, realpathSync, statSync as statSync2 } from "node:fs";
import { isAbsolute, join as join2, relative, resolve, sep } from "node:path";
import { getAgentDir as getAgentDir2 } from "@earendil-works/pi-coding-agent";
function isRecord2(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function safeIsDirectory(path) {
  try {
    return statSync2(path).isDirectory();
  } catch {
    return false;
  }
}
function safeIsFile(path) {
  try {
    return statSync2(path).isFile();
  } catch {
    return false;
  }
}
function isPathWithin(parent, child) {
  const check = (p, c) => {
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
function npmPackageName(source) {
  if (source.startsWith("npm:")) {
    const rest = source.slice(4);
    if (rest.startsWith("@")) {
      const m = rest.match(/^(@[^/]+\/[^@]+)/);
      return m?.[1] ?? rest;
    }
    return rest.split("@")[0] ?? rest;
  }
  const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(source) || source.startsWith("\\\\");
  if (!source.includes(":") && !source.startsWith(".") && !source.startsWith("/") && !source.startsWith("~") && !windowsAbsolute) {
    return source.startsWith("@") ? source.match(/^(@[^/]+\/[^@]+)/)?.[1] ?? source : source.split("@")[0];
  }
  return null;
}
function npmPackageIdentity(source) {
  const name = npmPackageName(source);
  if (!name) return null;
  const rest = source.startsWith("npm:") ? source.slice(4) : source;
  const selector = rest.slice(name.length);
  return { name, ...selector.startsWith("@") && selector.length > 1 ? { selector: selector.slice(1) } : {} };
}
function isLocalExtensionSource(source, agentDir = getAgentDir2()) {
  const trimmed = source.trim();
  if (!trimmed || npmPackageName(trimmed)) return false;
  if (trimmed.startsWith("git:") || trimmed.startsWith("https://") || trimmed.startsWith("http://") || trimmed.startsWith("ssh://")) {
    return false;
  }
  return isPathWithin(join2(agentDir, "extensions"), resolve(agentDir, trimmed));
}
function resolvePackageRoot(source, agentDir = getAgentDir2(), cwd = process.cwd()) {
  const npmName = npmPackageName(source);
  if (npmName) {
    const candidates = [
      join2(agentDir, "npm", "node_modules", npmName),
      join2(cwd, ".pi", "npm", "node_modules", npmName)
    ];
    for (const c of candidates) {
      if (safeIsDirectory(c)) return c;
    }
    return null;
  }
  if (source.startsWith("git:") || source.startsWith("https://") || source.startsWith("http://") || source.startsWith("ssh://")) {
    return null;
  }
  for (const candidate of [resolve(agentDir, source), resolve(cwd, source)]) {
    if (safeIsDirectory(candidate) || safeIsFile(candidate) && isExtensionFile(candidate)) {
      return candidate;
    }
  }
  return null;
}
function readPiManifest(packageRoot) {
  const pj = join2(packageRoot, "package.json");
  if (!existsSync2(pj)) return null;
  try {
    const pkg = JSON.parse(readFileSync2(pj, "utf-8"));
    if (!isRecord2(pkg) || !isRecord2(pkg.pi)) return null;
    const extensions = Array.isArray(pkg.pi.extensions) ? pkg.pi.extensions.filter((entry) => typeof entry === "string" && entry.length > 0) : void 0;
    return { extensions };
  } catch {
    return null;
  }
}
function isExtensionFile(name) {
  return name.endsWith(".ts") || name.endsWith(".js") || name.endsWith(".mts") || name.endsWith(".mjs");
}
var PROBE_MAX_BYTES = 15e5;
var QUOTE_CLASS = `[\\x60"']`;
var REGISTER_CMD_LITERAL_RE = new RegExp(`(?<![\\w$])registerCommand\\s*\\(\\s*${QUOTE_CLASS}([\\w][\\w:.-]{0,79})${QUOTE_CLASS}`, "g");
function probeStaticCommands(packageRoot) {
  const found = /* @__PURE__ */ new Set();
  for (const file of resolveExtensionEntries(packageRoot)) {
    let text;
    try {
      if (statSync2(file).size > PROBE_MAX_BYTES) continue;
      text = readFileSync2(file, "utf-8");
    } catch {
      continue;
    }
    collectStaticCommands(text, found);
  }
  return [...found].sort();
}
function collectStaticCommands(text, into) {
  for (const m of text.matchAll(REGISTER_CMD_LITERAL_RE)) into.add(m[1]);
}
function findIndexEntry(dir) {
  for (const name of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
    const candidate = join2(dir, name);
    if (safeIsFile(candidate)) return candidate;
  }
  return null;
}
function resolveExtensionEntries(packageRoot) {
  if (safeIsFile(packageRoot) && isExtensionFile(packageRoot)) {
    return [packageRoot];
  }
  const manifest = readPiManifest(packageRoot);
  if (manifest?.extensions?.length) {
    const entries = [];
    for (const extPath of manifest.extensions) {
      const resolved = resolve(packageRoot, extPath);
      const withinRoot = relative(packageRoot, resolved);
      if (withinRoot === ".." || withinRoot.startsWith(`..${sep}`) || isAbsolute(withinRoot)) continue;
      if (!existsSync2(resolved)) continue;
      let st;
      try {
        st = statSync2(resolved);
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
          try {
            for (const item of readdirSync(resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              if (item.isFile() && isExtensionFile(item.name)) {
                entries.push(join2(resolved, item.name));
              }
            }
          } catch {
          }
        }
      }
    }
    if (entries.length > 0) return entries;
  }
  const rootIdx = findIndexEntry(packageRoot);
  return rootIdx ? [rootIdx] : [];
}
function resolveSpecPaths(spec, agentDir = getAgentDir2(), cwd = process.cwd()) {
  const packageRoot = resolvePackageRoot(spec.source, agentDir, cwd);
  if (!packageRoot) {
    return { packageRoot: null, extensionPaths: [] };
  }
  return {
    packageRoot,
    extensionPaths: resolveExtensionEntries(packageRoot)
  };
}
function toAgentRelativePosix(filePath, agentDir = getAgentDir2()) {
  const normalizeRel = (base, target) => {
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
function localExtensionExcludeRule(entryFilePath, agentDir = getAgentDir2()) {
  const rel = toAgentRelativePosix(entryFilePath, agentDir);
  return rel ? `-${rel}` : null;
}
function matchesExcludeRule(entry, relPosix) {
  if (typeof entry !== "string" || !entry.startsWith("-")) return false;
  const normalizedPattern = entry.slice(1).replace(/^(?:\.\/|\.\\)+/, "").replace(/\\/g, "/");
  return foldFilesystemCase(normalizedPattern) === foldFilesystemCase(relPosix);
}
function isModuleLazyInSettings(source, settingsPackages, agentDir = getAgentDir2(), settingsExtensions) {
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
    const legacyIndices = findSettingsPackageIndices(settingsPackages, source, agentDir);
    if (legacyIndices.length > 1) return false;
    if (legacyIndices.length === 1) {
      const match2 = settingsPackages[legacyIndices[0]];
      const ok = !!match2 && typeof match2 === "object" && Array.isArray(match2.extensions) && match2.extensions.length === 0;
      if (!ok) return false;
    }
    return true;
  }
  const matches = [];
  for (const entry of settingsPackages) {
    if (typeof entry === "string") {
      if (sourcesMatch(entry, source, agentDir)) matches.push(entry);
      continue;
    }
    if (entry && typeof entry === "object") {
      const obj = entry;
      if (typeof obj.source === "string" && sourcesMatch(obj.source, source, agentDir)) matches.push(entry);
    }
  }
  if (matches.length !== 1) return false;
  const match = matches[0];
  return !!match && typeof match === "object" && Array.isArray(match.extensions) && match.extensions.length === 0;
}
function normalizeSourceKey(source, agentDir = getAgentDir2(), cwd = process.cwd()) {
  const trimmed = source.trim();
  const npm = npmPackageName(trimmed);
  if (npm) return `npm:${trimmed.startsWith("npm:") ? trimmed.slice(4) : trimmed}`;
  try {
    return foldFilesystemCase(realpathSync(resolvePackageRoot(trimmed, agentDir, cwd) ?? trimmed)).replace(/[\\\/]+$/, "");
  } catch {
    return foldFilesystemCase(trimmed).replace(/[\\\/]+$/, "");
  }
}
function foldFilesystemCase(value) {
  const windowsStyle = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
  return process.platform === "win32" || windowsStyle ? value.toLowerCase() : value;
}
function sourcesMatch(left, right, agentDir = getAgentDir2(), cwd = process.cwd()) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftNpm = npmPackageIdentity(left);
  const rightNpm = npmPackageIdentity(right);
  if (leftNpm || rightNpm) {
    if (!leftNpm || !rightNpm || leftNpm.name !== rightNpm.name) return false;
    return !leftNpm.selector || !rightNpm.selector || leftNpm.selector === rightNpm.selector;
  }
  return normalizeSourceKey(left, agentDir, cwd) === normalizeSourceKey(right, agentDir, cwd);
}
function findSettingsPackageIndex(settingsPackages, source, agentDir = getAgentDir2()) {
  return findSettingsPackageIndices(settingsPackages, source, agentDir)[0] ?? -1;
}
function probeStaticCommandsForSource(source, agentDir = getAgentDir2()) {
  try {
    const root = resolvePackageRoot(source, agentDir);
    return root ? probeStaticCommands(root) : [];
  } catch {
    return [];
  }
}
function discoverSpecsFromSettings(settingsPackages, existing, agentDir = getAgentDir2()) {
  const covered = new Set(existing.map((spec) => normalizeSourceKey(spec.source, agentDir)));
  const discovered = [];
  const seen = /* @__PURE__ */ new Set();
  settingsPackages.forEach((entry) => {
    let source;
    let extensionFilter;
    if (typeof entry === "string") {
      source = entry;
    } else if (entry && typeof entry === "object" && typeof entry.source === "string") {
      source = entry.source;
      extensionFilter = entry.extensions;
    } else {
      return;
    }
    const key = normalizeSourceKey(source, agentDir);
    if (covered.has(key) || seen.has(key)) return;
    seen.add(key);
    if (Array.isArray(extensionFilter) && extensionFilter.length > 0) return;
    discovered.push({
      name: specNameFromSource(source),
      source,
      lazy: false,
      keywords: [specNameFromSource(source)],
      cmd: probeStaticCommandsForSource(source, agentDir),
      description: "auto-discovered from settings.json \u2014 stays eager; set lazy/after-start to defer it"
    });
  });
  return discovered;
}
function discoverLocalExtensions(agentDir, existing) {
  const extensionsDir = join2(agentDir, "extensions");
  if (!existsSync2(extensionsDir)) return [];
  const covered = new Set(existing.map((spec) => normalizeSourceKey(spec.source, agentDir)));
  const found = [];
  let entries;
  try {
    entries = readdirSync(extensionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join2(extensionsDir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync2(fullPath);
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
        description: "local extension file under extensions/ \u2014 stays eager; set lazy/after-start to defer it"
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
        description: "local extension under extensions/ \u2014 stays eager; set lazy/after-start to defer it"
      });
    }
  }
  return found;
}
function specNameFromSource(source) {
  const bare = source.startsWith("npm:") ? source.slice(4) : source;
  const name = npmPackageName(source);
  if (name) return name;
  const normalized = bare.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? bare;
}
function findSettingsPackageIndices(settingsPackages, source, agentDir = getAgentDir2()) {
  const indices = [];
  settingsPackages.forEach((entry, index) => {
    if (typeof entry === "string") {
      if (sourcesMatch(entry, source, agentDir)) indices.push(index);
      return;
    }
    if (entry && typeof entry === "object" && typeof entry.source === "string") {
      if (sourcesMatch(entry.source, source, agentDir)) indices.push(index);
      return;
    }
  });
  return indices;
}

// src/settings-store.ts
import { copyFileSync, existsSync as existsSync3, mkdirSync as mkdirSync2, readdirSync as readdirSync2, readFileSync as readFileSync3, statSync as statSync3, unlinkSync as unlinkSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { basename, dirname as dirname2, join as join3 } from "node:path";
var MAX_BACKUPS_PER_FILE = 3;
var BACKUP_STAMP_RE = /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?$/;
function sourceOf(entry) {
  const raw = typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.source : void 0;
  return typeof raw === "string" ? raw : null;
}
function readSettingsObject(agentDir) {
  const path = getSettingsPath(agentDir);
  if (!existsSync3(path)) {
    return { ok: true, path, exists: false, settings: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync3(path, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, path, error: "settings.json root must be an object" };
    }
    return { ok: true, path, exists: true, settings: parsed };
  } catch (err) {
    return { ok: false, path, error: err instanceof Error ? err.message : String(err) };
  }
}
function readSettingsPackages(agentDir) {
  const res = readSettingsObject(agentDir);
  if (!res.ok) return [];
  return Array.isArray(res.settings.packages) ? res.settings.packages : [];
}
function readSettingsExtensions(agentDir) {
  const res = readSettingsObject(agentDir);
  if (!res.ok) return [];
  return Array.isArray(res.settings.extensions) ? res.settings.extensions : [];
}
function backupSortKey(dir, filename) {
  const match = filename.match(BACKUP_STAMP_RE);
  if (match) {
    return { stamp: match[1], seq: match[2] ? Number(match[2]) : 0, mtimeMs: 0 };
  }
  try {
    return { stamp: "", seq: 0, mtimeMs: statSync3(join3(dir, filename)).mtimeMs };
  } catch {
    return { stamp: "", seq: 0, mtimeMs: 0 };
  }
}
function createRollingBackup(filePath, tag, maxKeep = MAX_BACKUPS_PER_FILE) {
  if (!existsSync3(filePath)) return void 0;
  const dir = dirname2(filePath);
  const base = basename(filePath);
  const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
  let backupPath = `${filePath}.bak.${tag}-${stamp}`;
  let seq = 1;
  while (existsSync3(backupPath)) {
    backupPath = `${filePath}.bak.${tag}-${stamp}-${String(seq).padStart(2, "0")}`;
    seq++;
  }
  copyFileSync(filePath, backupPath);
  try {
    const prefix = `${base}.bak.`;
    const existing = readdirSync2(dir).filter((name) => name.startsWith(prefix)).sort((a, b) => {
      const ka = backupSortKey(dir, a);
      const kb = backupSortKey(dir, b);
      if (ka.stamp !== kb.stamp) return ka.stamp < kb.stamp ? 1 : -1;
      if (ka.seq !== kb.seq) return kb.seq - ka.seq;
      if (ka.mtimeMs !== kb.mtimeMs) return kb.mtimeMs - ka.mtimeMs;
      return b.localeCompare(a);
    });
    for (const stale of existing.slice(Math.max(0, maxKeep))) {
      try {
        unlinkSync2(join3(dir, stale));
      } catch {
      }
    }
  } catch {
  }
  return backupPath;
}
function resolveSpecByName(config, name, agentDir) {
  const exact = config.specs.find((s) => s.name === name);
  if (exact) return { spec: exact };
  const bySource = config.specs.find((s) => sourcesMatch(s.source, name, agentDir));
  if (bySource) return { spec: bySource };
  const needle = name.toLowerCase();
  const bySubstring = config.specs.filter((s) => s.name.toLowerCase().includes(needle));
  if (bySubstring.length === 1) return { spec: bySubstring[0] };
  if (bySubstring.length > 1) {
    return { error: `'${name}' is ambiguous \u2014 matches: ${bySubstring.map((s) => s.name).join(", ")}` };
  }
  return { error: `no package named '${name}' in the lazy catalog` };
}
function lazyLog(agentDir, line) {
  try {
    const dir = join3(agentDir, "logs");
    mkdirSync2(dir, { recursive: true });
    writeFileSync2(join3(dir, "pi-lazy.log"), `[${(/* @__PURE__ */ new Date()).toISOString()}] ${line}
`, { flag: "a" });
  } catch {
  }
}

// src/doctor.ts
function runDoctor(agentDir, rt) {
  const lines = [];
  try {
    const rawCfg = JSON.parse(readFileSync4(getLazyConfigPath(agentDir), "utf-8"));
    const rawSpecs = Array.isArray(rawCfg?.specs) ? rawCfg.specs : [];
    for (const s of rawSpecs) {
      const v = s?.lazy;
      if (v !== void 0 && v !== false && v !== true && v !== "after-start") {
        lines.push(
          `X spec "${String(s?.name ?? "?")}": lazy \u503C\u975E\u6CD5 ${JSON.stringify(v)}\uFF08\u53EA\u80FD false / true / "after-start"\uFF09\u2192 \u8BE5 spec \u88AB\u9759\u9ED8\u4E22\u5F03`
        );
      }
    }
  } catch (err) {
    lines.push(
      `X lazy.json \u89E3\u6790\u5931\u8D25\uFF08\u6B63\u5728\u7528\u5185\u7F6E\u515C\u5E95\u76EE\u5F55\uFF0C\u90E8\u5206\u5305\u4E0D\u4F1A\u52A0\u8F7D\uFF09: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const settingsRead = readSettingsObject(agentDir);
  if (!settingsRead.ok) {
    lines.push(`X settings.json \u8BFB\u53D6\u5931\u8D25: ${settingsRead.error}`);
    return lines;
  }
  if (!settingsRead.exists) {
    lines.push("X settings.json \u4E0D\u5B58\u5728");
    return lines;
  }
  const packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
  const extensions = Array.isArray(settingsRead.settings.extensions) ? settingsRead.settings.extensions : [];
  const counts = /* @__PURE__ */ new Map();
  for (const p of packages) {
    const src = sourceOf(p);
    if (src) counts.set(src, (counts.get(src) ?? 0) + 1);
  }
  for (const [src, n] of counts) {
    if (n > 1) lines.push(`X settings \u91CD\u590D\u6761\u76EE x${n}: ${src}`);
  }
  const extDir = join4(agentDir, "extensions");
  for (const p of packages) {
    const src = sourceOf(p);
    if (src && (src.startsWith(extDir) || isLocalExtensionSource(src, agentDir))) {
      lines.push(`! \u672C\u5730\u6269\u5C55\u65E0\u9700\u653E\u5728 settings.packages\uFF08\u5E94\u7531 settings.extensions \u6392\u9664\u89C4\u5219\u63A7\u5236\uFF09: ${src}`);
    }
  }
  for (const spec of rt.config.specs) {
    if (spec.disabled) {
      lines.push(`- ${spec.name}: disabled\uFF08\u5DF2\u5728 lazy.json \u4E2D\u7981\u7528\uFF09`);
      continue;
    }
    const managed = spec.lazy !== false;
    const isLocal = isLocalExtensionSource(spec.source, agentDir);
    if (isLocal) {
      const entryPaths = resolveSpecPaths(spec, agentDir).extensionPaths;
      if (entryPaths.length === 0) {
        lines.push(`X ${spec.name}: \u672A\u627E\u5230\u672C\u5730\u6269\u5C55\u5165\u53E3 (${spec.source})`);
        continue;
      }
      const allExcluded = entryPaths.every((file) => {
        const rule = localExtensionExcludeRule(file, agentDir);
        return rule ? extensions.some((item) => matchesExcludeRule(item, rule.slice(1))) : false;
      });
      if (!managed && allExcluded) {
        lines.push(`! ${spec.name}: lazy=false \u4F46\u5F53\u524D\u5728 settings.extensions \u88AB\u6392\u9664 \u2192 /lazy migrate \u6062\u590D\u542F\u52A8\u52A0\u8F7D`);
      } else if (managed && !allExcluded) {
        lines.push(`\xB7 ${spec.name}: \u672C\u5730\u6269\u5C55\u5F53\u524D\u968F Pi \u542F\u52A8\u52A0\u8F7D\uFF08lazy=${JSON.stringify(spec.lazy)} \u5C1A\u672A\u63A5\u7BA1\uFF09\uFF1B\u8DD1 /lazy migrate \u5199\u5165\u6392\u9664\u89C4\u5219`);
      }
    } else {
      const idx = findSettingsPackageIndices(packages, spec.source, agentDir);
      if (idx.length === 0) {
        lines.push(`- ${spec.name}: \u672A\u6CE8\u518C\u5728 settings\uFF08lazy \u4E0D\u4F1A\u78B0\u5B83\uFF09`);
        continue;
      }
      if (idx.length > 1) {
        lines.push(`X ${spec.name}: settings \u91CC\u6709 ${idx.length} \u6761\u91CD\u590D`);
        continue;
      }
      const entry = packages[idx[0]];
      if (typeof entry === "string") {
        if (managed) {
          lines.push(
            `\xB7 ${spec.name}: \u7EAF\u5B57\u7B26\u4E32 = pi \u542F\u52A8\u5373\u52A0\u8F7D\uFF08\u73B0\u5728\u5C31\u662F\u53EF\u7528\u72B6\u6001\uFF09\u3002lazy=${JSON.stringify(spec.lazy)} \u5C1A\u672A\u63A5\u7BA1\uFF1B\u8DD1 /lazy migrate \u4F1A\u6539\u5199\u6210 [] \u4EA4\u7ED9 lazy\uFF0C\u5C4A\u65F6\u8981\u7B49 after-start/\u89E6\u53D1\u624D\u51FA\u73B0`
          );
        }
        continue;
      }
      const obj = entry;
      const filters = Array.isArray(obj.extensions) ? obj.extensions : [];
      const blocking = filters.some(
        (t) => typeof t === "string" && (t.trim().startsWith("-") || t.trim().startsWith("!"))
      );
      if (filters.length === 0) {
        if (!managed) lines.push(`! ${spec.name}: \u5DF2\u88AB lazy \u63A5\u7BA1\u4F46 lazy=false \u2192 /lazy migrate \u6062\u590D\u542F\u52A8\u52A0\u8F7D`);
      } else if (blocking) {
        lines.push(`! ${spec.name}: \u5E26\u6392\u9664\u6807\u8BB0 ${JSON.stringify(filters)} \u2192 lazy \u8BA9\u4F4D`);
      } else {
        lines.push(`! ${spec.name}: \u5E26\u653E\u884C\u6807\u8BB0 ${JSON.stringify(filters)} \u2192 \u4E0B\u6B21 /lazy migrate \u4F1A\u6536\u56DE\u4E3A []`);
      }
    }
    const triggers = (spec.cmd ?? []).length + (spec.tools ?? []).length + (spec.keys ?? []).length + (spec.keywords ?? []).length + (spec.event ?? []).length;
    if (spec.lazy === true && triggers === 0) {
      lines.push(`   \u21B3 \u65E0\u89E6\u53D1\u5165\u53E3\uFF08lazy=true\uFF09\uFF1A\u53EA\u80FD /lazy load ${spec.name}\uFF08\u6216\u6A21\u578B\u8C03 lazy_load\uFF09`);
    }
  }
  const specSources = rt.config.specs.map((s) => s.source);
  const outside = packages.filter((p) => {
    const src = sourceOf(p);
    return !!src && !specSources.some((s) => sourcesMatch(src, s, agentDir));
  });
  const nobodyLoads = [];
  const eagerOutside = [];
  for (const p of outside) {
    const src = sourceOf(p);
    if (!src) continue;
    const ext = typeof p === "object" && p !== null ? p.extensions : void 0;
    if (Array.isArray(ext) && ext.length === 0) nobodyLoads.push(src);
    else eagerOutside.push(src);
  }
  if (nobodyLoads.length) {
    lines.push(`X \u6CA1\u4EBA\u52A0\u8F7D\uFF08settings \u662F extensions:[] \u4F46 lazy.json \u91CC\u6CA1\u6709\u5B83 \u2192 pi \u4E0D\u52A0\u8F7D\u3001lazy \u4E5F\u4E0D\u7BA1\uFF09: ${nobodyLoads.join(", ")}`);
    lines.push("   \u21B3 \u540E\u679C\uFF1A\u8FD9\u4E9B\u5305\u7684\u547D\u4EE4/\u5DE5\u5177\u90FD\u4E0D\u4F1A\u6CE8\u518C");
    lines.push("   \u21B3 \u4FEE\u6CD5\u4E8C\u9009\u4E00\uFF1A\u2460 settings \u91CC\u6539\u56DE\u666E\u901A\u5B57\u7B26\u4E32\uFF0C\u8BA9 pi \u542F\u52A8\u5373\u52A0\u8F7D\uFF1B\u2461 \u52A0\u8FDB lazy.json \u5E76\u5199\u5BF9\u89E6\u53D1\u540D");
  }
  if (eagerOutside.length) lines.push(`- \u672A\u7EB3\u5165 lazy\uFF08\u542F\u52A8\u5373\u52A0\u8F7D\uFF09: ${eagerOutside.join(", ")}`);
  if (rt.entries && typeof rt.entries.values === "function") {
    const all = [...rt.entries.values()];
    for (const e of all) {
      for (const warning of e.initializationWarnings ?? []) {
        lines.push(`! ${e.spec.name}: \u521D\u59CB\u5316\u8B66\u544A (${e.state}) ${warning}`);
      }
      if (e.state === "error" || e.state === "poisoned") {
        lines.push(`X ${e.spec.name}: \u52A0\u8F7D\u5931\u8D25 (${e.state}) ${e.error ?? ""}`.trim());
      }
    }
    const stuck = all.filter((e) => e.state === "pending" && e.spec.lazy === "after-start");
    if (stuck.length && !rt.afterStartQueued) {
      lines.push(
        `X after-start \u961F\u5217\u5DF2\u7ED3\u675F\u4F46\u4ECD\u6709 ${stuck.length} \u4E2A pending\uFF08= \u61D2\u52A0\u8F7D\u6CA1\u751F\u6548\uFF09: ${stuck.map((e) => e.spec.name).join(", ")}`
      );
    }
    const loaded = all.filter((e) => e.state === "loaded").length;
    const pending = all.filter((e) => e.state === "pending").length;
    const eager = all.filter((e) => e.state === "eager").length;
    const disabled = all.filter((e) => e.state === "disabled").length;
    lines.push(
      `\xB7 \u8FD0\u884C\u6001: ${loaded} loaded / ${pending} pending / ${eager} eager${disabled ? ` / ${disabled} disabled` : ""}${rt.afterStartQueued ? " (after-start \u961F\u5217\u8FDB\u884C\u4E2D)" : ""}`
    );
  }
  return lines.length ? lines : ["clean: \u672A\u53D1\u73B0\u5F02\u5E38"];
}

// src/migrate.ts
import { getAgentDir as getAgentDir3 } from "@earendil-works/pi-coding-agent";
function packageSource(spec) {
  if (spec.source.startsWith("npm:") || spec.source.startsWith("git:") || spec.source.startsWith("http://") || spec.source.startsWith("https://") || spec.source.startsWith("ssh://") || spec.source.startsWith("/") || spec.source.startsWith(".")) {
    return spec.source;
  }
  return `npm:${spec.source}`;
}
var RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"];
function isFullyDeferred(entry) {
  return RESOURCE_KEYS.every((key) => Array.isArray(entry[key]) && entry[key].length === 0);
}
function hasExclusions(entry) {
  return RESOURCE_KEYS.some((key) => {
    const value = entry[key];
    return Array.isArray(value) && value.some((token) => typeof token === "string" && (token.trim().startsWith("-") || token.trim().startsWith("!")));
  });
}
function deferPackageEntry(packages, idx, source) {
  const current = packages[idx];
  if (typeof current === "string") {
    packages[idx] = { source: current, extensions: [], skills: [], prompts: [], themes: [] };
    return "changed";
  }
  if (current && typeof current === "object") {
    const entry = current;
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
function restorePackageEntry(packages, idx) {
  const current = packages[idx];
  if (!current || typeof current !== "object") return false;
  const obj = current;
  if (!(Array.isArray(obj.extensions) && obj.extensions.length === 0 && typeof obj.source === "string")) {
    return false;
  }
  const restored = { ...obj };
  for (const key of RESOURCE_KEYS) {
    if (Array.isArray(restored[key]) && restored[key].length === 0) delete restored[key];
  }
  packages[idx] = Object.keys(restored).length === 1 ? restored.source : restored;
  return true;
}
function migrateSettings(agentDir = getAgentDir3()) {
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
  let extensions = hadExtensionsKey ? [...settings.extensions] : [];
  let extensionsDirty = false;
  const changed = [];
  const skipped = [];
  const added = [];
  for (const spec of config.specs) {
    const matches = findSettingsPackageIndices(packages, spec.source, agentDir);
    if (matches.length > 1) {
      return {
        ok: false,
        settingsPath,
        changed,
        skipped,
        added,
        error: `duplicate settings.packages entries for ${spec.source} at indices ${matches.join(", ")}`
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
        const outcome2 = deferPackageEntry(packages, legacyIdx, packageSource(spec));
        if (outcome2 === "changed") localChanged = true;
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
      const rels = entryPaths.map((f) => localExtensionExcludeRule(f, agentDir)).filter((r) => r !== null).map((r) => r.slice(1));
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
  let backupPath;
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

// src/snapshot.ts
import { copyFileSync as copyFileSync2, existsSync as existsSync4, mkdirSync as mkdirSync3, readdirSync as readdirSync3, readFileSync as readFileSync5, unlinkSync as unlinkSync3 } from "node:fs";
import { join as join5 } from "node:path";
function snapshotDir(agentDir) {
  return join5(agentDir, "lazy-snapshots");
}
function snapshotPathFor(agentDir, name) {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/:*?"<>|]/.test(trimmed)) return null;
  return join5(snapshotDir(agentDir), `${trimmed}.json`);
}
function snapshotSave(agentDir, name) {
  const path = snapshotPathFor(agentDir, name);
  const fail = (error) => ({ ok: false, path: path ?? "", specCount: 0, packageCount: 0, overwrote: false, error });
  if (!path) return fail(`invalid snapshot name "${name}" (avoid / \\ : * ? " < > | )`);
  const config = loadConfig(agentDir);
  const settingsRead = readSettingsObject(agentDir);
  if (!settingsRead.ok) {
    return fail(`settings.json unreadable, cannot capture packages: ${settingsRead.error}`);
  }
  if (!settingsRead.exists) {
    return fail("settings.json not found \u2014 cannot capture a loading scheme without it");
  }
  const packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
  const extensions = Array.isArray(settingsRead.settings.extensions) ? settingsRead.settings.extensions : void 0;
  try {
    mkdirSync3(snapshotDir(agentDir), { recursive: true });
    let previous;
    if (existsSync4(path)) {
      previous = `${path}.bak-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync2(path, previous);
    }
    atomicWriteJson(path, {
      name: name.trim(),
      savedAt: (/* @__PURE__ */ new Date()).toISOString(),
      version: 2,
      config,
      settings: {
        packages,
        ...extensions !== void 0 ? { extensions } : {}
      }
    });
    return {
      ok: true,
      path,
      specCount: config.specs.length,
      packageCount: packages.length,
      overwrote: previous !== void 0,
      previous
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
function snapshotRestore(agentDir, name) {
  const path = snapshotPathFor(agentDir, name);
  const empty = { ok: false, specCount: 0, packageCount: 0, added: [], removed: [], migrated: 0, backups: [] };
  if (!path || !existsSync4(path)) return { ...empty, error: `no saved snapshot named "${name}"` };
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync5(path, "utf-8"));
  } catch (err) {
    return { ...empty, error: `snapshot unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!snapshot.config || !Array.isArray(snapshot.config.specs)) {
    return { ...empty, error: "snapshot has no spec list \u2014 was it written by an older version?" };
  }
  if (!Array.isArray(snapshot.settings?.packages)) {
    return {
      ...empty,
      error: "snapshot carries no settings.packages \u2014 save it again with this version (a spec-only snapshot cannot register its packages)"
    };
  }
  const current = loadConfig(agentDir);
  const settingsRead = readSettingsObject(agentDir);
  const currentPackages = settingsRead.ok && Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
  const nextSources = new Set(snapshot.settings.packages.map(sourceOf).filter((s) => s !== null));
  const removed = currentPackages.map(sourceOf).filter((s) => s !== null && !nextSources.has(s));
  const currentNames = new Set(current.specs.map((s) => s.name));
  const added = snapshot.config.specs.map((s) => s.name).filter((n) => !currentNames.has(n));
  const backups = [];
  try {
    const lazyBak = createRollingBackup(getLazyConfigPath(agentDir), "snapshot");
    if (lazyBak) backups.push(lazyBak);
    if (settingsRead.ok && settingsRead.exists) {
      const settingsBak = createRollingBackup(settingsRead.path, "snapshot");
      if (settingsBak) backups.push(settingsBak);
      const nextSettings = { ...settingsRead.settings, packages: snapshot.settings.packages };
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
      ...migration.ok ? {} : { error: `migrate failed: ${migration.error}` }
    };
  } catch (err) {
    return { ...empty, backups, error: err instanceof Error ? err.message : String(err) };
  }
}
function snapshotDelete(agentDir, name) {
  const path = snapshotPathFor(agentDir, name);
  if (!path || !existsSync4(path)) return { ok: false, error: `no saved snapshot named "${name}"` };
  try {
    unlinkSync3(path);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
function snapshotList(agentDir) {
  const dir = snapshotDir(agentDir);
  if (!existsSync4(dir)) return [];
  try {
    return readdirSync3(dir).filter((f) => f.endsWith(".json") && !f.includes(".bak-")).map((f) => {
      try {
        const parsed = JSON.parse(readFileSync5(join5(dir, f), "utf-8"));
        return {
          name: f.replace(/\.json$/, ""),
          specCount: parsed.config?.specs?.length ?? 0,
          packageCount: parsed.settings?.packages?.length ?? 0,
          savedAt: parsed.savedAt ?? "unknown"
        };
      } catch {
        return { name: f.replace(/\.json$/, ""), specCount: 0, packageCount: 0, savedAt: "unreadable" };
      }
    }).sort((a, b) => a.savedAt < b.savedAt ? 1 : -1);
  } catch {
    return [];
  }
}
function mergeLiveIntoSnapshots(agentDir) {
  const dir = snapshotDir(agentDir);
  if (!existsSync4(dir)) return { updated: [], added: 0 };
  const liveSpecs = loadConfig(agentDir).specs;
  const settingsRead = readSettingsObject(agentDir);
  if (!settingsRead.ok) {
    return { updated: [], added: 0, error: `settings.json unreadable, snapshots left alone: ${settingsRead.error}` };
  }
  const livePackages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
  const updated = [];
  let added = 0;
  for (const file of readdirSync3(dir).filter((f) => f.endsWith(".json") && !f.includes(".bak-"))) {
    const path = join5(dir, file);
    let snap;
    try {
      snap = JSON.parse(readFileSync5(path, "utf-8"));
    } catch {
      continue;
    }
    if (!snap.config || !Array.isArray(snap.config.specs)) continue;
    if (!Array.isArray(snap.settings?.packages)) continue;
    const savedSpecs = snap.config.specs;
    const savedPackages = snap.settings.packages;
    const missingSpecs = liveSpecs.filter(
      (s) => !savedSpecs.some((k) => k.name === s.name || sourcesMatch(k.source, s.source, agentDir))
    );
    const knownSources = savedPackages.map(sourceOf).filter((s) => s !== null);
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

// src/commands.ts
var SETTABLE_MODES = ["true", "false", "after-start"];
var MODE_HELP = {
  true: "load on demand (cmd / tool / keyword / manual)",
  false: "always load with Pi (eager)",
  "after-start": "load right after session start"
};
function modeText(mode) {
  return mode === false ? "false (eager)" : mode === "after-start" ? "after-start" : "true (on demand)";
}
function effectiveMode(config, spec) {
  return spec.lazy ?? config.defaults?.lazy ?? true;
}
function specSummaryMode(config, spec) {
  if (spec.disabled) return "disabled";
  const mode = effectiveMode(config, spec);
  return mode === false ? "eager" : mode === "after-start" ? "after-start" : "lazy";
}
function parseLazyMode(raw) {
  const v = raw.trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (v === "true" || v === "on" || v === "lazy") return true;
  if (v === "false" || v === "off" || v === "eager") return false;
  if (v === "after-start" || v === "afterstart" || v === "very-lazy" || v === "verylazy") return "after-start";
  return null;
}
function formatCatalogForToggle(config, verb) {
  if (config.specs.length === 0) return "no packages recorded \u2014 run /lazy init first";
  return [
    `packages for /lazy ${verb} (${config.specs.length}):`,
    ...config.specs.map((s) => `  ${s.name}  [${specSummaryMode(config, s)}]  ${s.source}`),
    "",
    `usage: /lazy ${verb} <name>`
  ].join("\n");
}
function scanIntoConfig(rt, agentDir, helpers) {
  const currentPath = getLazyConfigPath(agentDir);
  const hadExisting = existsSync5(currentPath);
  const existingConfig = hadExisting ? loadConfig(agentDir) : defaultConfig();
  const before = existingConfig.specs.length;
  const settingsRead = readSettingsObject(agentDir);
  let packages = [];
  let settingsWarning = "";
  if (!settingsRead.ok) {
    settingsWarning = `settings.json could not be read: ${settingsRead.error}`;
  } else if (!settingsRead.exists) {
    settingsWarning = "settings.json not found \u2014 no packages could be scanned.";
  } else {
    packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
  }
  const discovered = discoverSpecsFromSettings(packages, existingConfig.specs, agentDir);
  const localExts = discoverLocalExtensions(agentDir, [...existingConfig.specs, ...discovered]);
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
    }
  }
  const mergedSpecs = [...existingConfig.specs, ...discovered, ...localExts];
  const next = { ...existingConfig, specs: mergedSpecs };
  const backup = hadExisting ? createRollingBackup(currentPath, "init") : void 0;
  const path = saveConfig(next, agentDir);
  rt.restartRequired = true;
  rt.config = next;
  helpers.refreshStatus(rt);
  const lines = [];
  if (!hadExisting) {
    lines.push(`no lazy.json found \u2014 created ${path} with default specs (${before}).`);
  } else {
    lines.push(`kept ${before} existing spec${before === 1 ? "" : "s"} \u2192 ${path}${backup ? `
backup: ${backup}` : ""}`);
  }
  if (discovered.length === 0) {
    lines.push("no new packages to add \u2014 config already covers settings.json.");
  } else {
    lines.push(`added ${discovered.length} discovered package${discovered.length === 1 ? "" : "s"}:`);
    for (const spec of discovered) lines.push(`  + ${spec.name}`);
    lines.push("left eager (lazy:false) \u2014 use /lazy set <name> true|after-start to defer them.");
  }
  if (localExts.length > 0) {
    lines.push(`added ${localExts.length} local extension${localExts.length === 1 ? "" : "s"} from extensions/:`);
    for (const spec of localExts) lines.push(`  + ${spec.name}  (${spec.source})`);
    lines.push("left eager (lazy:false) \u2014 use /lazy set <name> true|after-start to defer them.");
  }
  if (settingsWarning) lines.push(settingsWarning);
  if (seeded > 0) lines.push(`seeded command stubs for ${seeded} existing spec${seeded === 1 ? "" : "s"} from static source probe.`);
  return lines;
}
function disablePackage(agentDir, name) {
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
  const backups = [];
  const configBak = createRollingBackup(configPath, "disable");
  if (configBak) backups.push(configBak);
  try {
    const next = {
      ...config,
      specs: config.specs.map((s) => s === spec ? { ...s, disabled: true } : s)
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
    migrateError: migration.ok ? void 0 : migration.error,
    backups
  };
}
function enablePackage(agentDir, name) {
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
  const backups = [];
  const configBak = createRollingBackup(configPath, "enable");
  if (configBak) backups.push(configBak);
  try {
    const next = {
      ...config,
      specs: config.specs.map((s) => {
        if (s !== spec) return s;
        const { disabled: _, ...rest } = s;
        return rest;
      })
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
    migrateError: migration.ok ? void 0 : migration.error,
    backups
  };
}
function setLazyMode(agentDir, name, mode) {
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
    const next = {
      ...config,
      specs: config.specs.map((s) => s === spec ? { ...s, lazy: mode } : s)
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
    migrateError: migration.ok ? void 0 : migration.error,
    backup
  };
}
function rescueNative(agentDir) {
  const configPath = getLazyConfigPath(agentDir);
  const config = loadConfig(agentDir);
  const specsCleared = config.specs.length;
  const handedBack = [];
  const keptOverrides = [];
  const settingsRead = readSettingsObject(agentDir);
  if (!settingsRead.ok) {
    return { ok: false, handedBack, keptOverrides, specsCleared, backups: [], error: `settings.json unreadable: ${settingsRead.error}` };
  }
  const backups = [];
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
        settings.packages = settings.packages.map((entry) => {
          if (!entry || typeof entry !== "object") return entry;
          const obj = entry;
          if (!(Array.isArray(obj.extensions) && obj.extensions.length === 0)) {
            const src = typeof obj.source === "string" ? obj.source : null;
            if (src && Array.isArray(obj.extensions)) keptOverrides.push(src);
            return entry;
          }
          const restored = { ...obj };
          for (const key of RESOURCE_KEYS) {
            if (Array.isArray(restored[key]) && restored[key].length === 0) delete restored[key];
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
        const localRules = /* @__PURE__ */ new Set();
        for (const spec of config.specs) {
          if (!isLocalExtensionSource(spec.source, agentDir)) continue;
          for (const file of resolveSpecPaths(spec, agentDir).extensionPaths) {
            const rule = localExtensionExcludeRule(file, agentDir);
            if (rule) localRules.add(rule.slice(1));
          }
        }
        if (localRules.size > 0) {
          const keptExt = [];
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
function registerLazyCommand(pi, rt, agentDir, helpers) {
  pi.registerCommand("lazy", {
    description: "LazyVim-style extension manager (list|load|set|disable|enable|rescue|snapshot|restore|delete|migrate|auto|init|scan|status|quiet|doctor)",
    getArgumentCompletions: (prefix) => {
      const rawPrefix = (prefix ?? "").trimStart();
      const [head, arg1, arg2, ...extra] = rawPrefix.split(/\s+/);
      if ((head ?? "").toLowerCase() === "set" && extra.length === 0) {
        const config2 = loadConfig(agentDir);
        if (arg2 === void 0) {
          const fragment = (arg1 ?? "").toLowerCase();
          const names = config2.specs.filter((s) => s.name.toLowerCase().includes(fragment)).map((s) => ({
            value: `set ${s.name} `,
            label: s.name,
            description: `now: ${modeText(effectiveMode(config2, s))}`
          }));
          return names.length ? names : null;
        }
        const modeFragment = (arg2 ?? "").toLowerCase();
        const modes = SETTABLE_MODES.filter((m) => m.startsWith(modeFragment)).map((m) => ({
          value: `set ${arg1} ${m}`,
          label: m,
          description: MODE_HELP[m]
        }));
        return modes.length ? modes : null;
      }
      const sub = [
        "status",
        "list",
        "load",
        "set",
        "migrate",
        "auto",
        "init",
        "scan",
        "disable",
        "enable",
        "rescue",
        "restore",
        "snapshot",
        "delete",
        "config",
        "quiet",
        "profile",
        "doctor"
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
          ...helpers.listLines(rt)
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
          "info"
        );
        return;
      }
      if (sub === "profile") {
        const lines = rt.profile.length ? rt.profile.map((item) => `${item.label.padEnd(24)} ${item.ms.toFixed(1)}ms`) : ["no timings recorded"];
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
          const lines = [...scanLines, "", "\u2500\u2500 migrate \u2500\u2500"];
          if (!result.ok) {
            lines.push(`migrate failed: ${result.error}`);
          } else {
            lines.push(`settings \u2192 ${result.settingsPath}`);
            if (result.changed.length > 0) {
              lines.push(`updated (${result.changed.length}): ${result.changed.join(", ")}`);
            } else {
              lines.push("nothing to change in settings.json \u2014 already in sync.");
            }
            if (result.skipped.length > 0) {
              lines.push(`skipped (${result.skipped.length}): ${result.skipped.join(", ")}`);
            }
            lines.push("Reload or restart Pi to apply it.");
          }
          const synced = mergeLiveIntoSnapshots(agentDir);
          if (synced.error) {
            lines.push("", "\u2500\u2500 snapshots \u2500\u2500", synced.error);
          } else if (synced.updated.length > 0) {
            lines.push("", "\u2500\u2500 snapshots \u2500\u2500", `updated ${synced.updated.length}: ${synced.updated.join(", ")}`);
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
          "Restart pi to apply deferred settings."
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
            listed.length === 0 ? `no snapshots saved \u2014 nothing to delete
(storage: ${snapshotDir(agentDir)})` : [
              "saved snapshots:",
              ...listed.map((s) => `  ${s.name}  (${s.specCount} specs, ${s.packageCount} packages, ${s.savedAt})`),
              "",
              "usage: /lazy delete <name>"
            ].join("\n"),
            "info"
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
            listed.length === 0 ? `no snapshots saved \u2014 create one with /lazy snapshot <name>
(storage: ${snapshotDir(agentDir)})` : [
              "saved snapshots:",
              ...listed.map((s) => `  ${s.name}  (${s.specCount} specs, ${s.packageCount} packages, ${s.savedAt})`),
              "",
              `storage: ${snapshotDir(agentDir)}`
            ].join("\n"),
            "info"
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
            `saved snapshot "${snapshotName}" \u2014 ${result.specCount} specs + ${result.packageCount} settings packages`,
            `  \u2192 ${result.path}`,
            result.overwrote ? `  overwrote previous (kept as ${result.previous})` : ""
          ].filter(Boolean).join("\n"),
          "info"
        );
        return;
      }
      if (sub === "restore") {
        const snapshotName = rest.join(" ").trim();
        if (!snapshotName) {
          ctx.ui.notify("usage: /lazy restore <name>   \xB7   /lazy snapshot   to list saved snapshots", "warning");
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
            `restored snapshot "${snapshotName}" \u2014 scheme replaced (not merged)`,
            `  lazy.json:     ${result.specCount} specs`,
            `  settings.json: ${result.packageCount} packages registered`,
            `  migrate:       ${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated`,
            result.added.length ? `  new specs:      ${result.added.join(", ")}` : "",
            result.removed.length ? `  no longer registered: ${result.removed.join(", ")}` : "",
            "  node_modules untouched \u2014 `pi install npm:<name>` brings any of them back",
            ...result.backups.map((b) => `  backup: ${b}`),
            "Not in effect yet \u2014 run /reload for the change to take effect."
          ].filter(Boolean).join("\n"),
          "info"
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
        const lines = ["rescued \u2014 every package handed back to native Pi"];
        lines.push(`  lazy.json: ${result.specsCleared} spec${result.specsCleared === 1 ? "" : "s"} cleared`);
        if (result.handedBack.length > 0) {
          lines.push(`  settings.json: ${result.handedBack.length} entr${result.handedBack.length === 1 ? "y" : "ies"} restored to eager:`);
          for (const s of result.handedBack) lines.push(`    ${s}`);
        } else {
          lines.push("  settings.json: no lazy-written filters found \u2014 nothing to restore");
        }
        if (result.keptOverrides.length > 0) {
          lines.push("  kept explicit entry filters (not written by lazy):");
          for (const s of result.keptOverrides) lines.push(`    ${s}`);
        }
        for (const p of result.backups) lines.push(`  backup: ${p}`);
        lines.push("Not in effect yet \u2014 run /reload for the change to take effect.");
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
          ctx.ui.notify(`enabled ${result.name ?? name} \u2014 already enabled [${result.mode}], nothing to do`, "info");
          return;
        }
        const lines = [`enabled ${result.name} \u2014 cleared disabled flag [${result.mode}]`];
        lines.push(`  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`);
        if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
        for (const p of result.backups) lines.push(`  backup: ${p}`);
        lines.push("Not in effect yet \u2014 run /reload for the change to take effect.");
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
          ctx.ui.notify(`disabled ${result.name ?? name} \u2014 already disabled, nothing to do`, "info");
          return;
        }
        const lines = [`disabled ${result.name} \u2014 kept spec in lazy.json (disabled: true) and deferred in settings.json`];
        lines.push(`  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`);
        if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
        for (const p of result.backups) lines.push(`  backup: ${p}`);
        lines.push("Not in effect yet \u2014 run /reload for the change to take effect.");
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
              ...config.specs.map((s) => `  ${s.name.padEnd(28)} ${modeText(effectiveMode(config, s))}${s.disabled ? " (disabled)" : ""}`)
            ].join("\n"),
            "info"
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
            `${resolved.spec.name}: ${modeText(effectiveMode(config, resolved.spec))}
usage: /lazy set ${resolved.spec.name} ${SETTABLE_MODES.join("|")}`,
            "info"
          );
          return;
        }
        const mode = parseLazyMode(modeRaw);
        if (mode === null) {
          ctx.ui.notify(`unknown mode '${modeRaw}' \u2014 pick one of: ${SETTABLE_MODES.join(", ")}`, "warning");
          return;
        }
        const result = setLazyMode(agentDir, targetName, mode);
        if (!result.ok) {
          ctx.ui.notify(`set failed: ${result.error}`, "error");
          return;
        }
        rt.config = loadConfig(agentDir);
        const entry = result.name ? rt.entries.get(result.name) : void 0;
        if (entry) entry.spec.lazy = mode;
        if (!result.noop) rt.restartRequired = true;
        helpers.refreshStatus(rt);
        if (result.noop) {
          ctx.ui.notify(`${result.name} already ${modeText(mode)} \u2014 nothing to do`, "info");
          return;
        }
        const lines = [`${result.name}: ${modeText(result.previous ?? true)} \u2192 ${modeText(mode)}`];
        lines.push("  lazy.json: spec updated");
        lines.push(
          `  migrate: ${(result.migrated ?? 0) > 0 ? `${result.migrated} entr${result.migrated === 1 ? "y" : "ies"} updated` : "nothing to change"}`
        );
        if (result.migrateError) lines.push(`  migrate error: ${result.migrateError}`);
        if (result.backup) lines.push(`  backup: ${result.backup}`);
        lines.push(
          mode === false ? "Not in effect yet \u2014 eager loading happens at startup: run /reload (or restart pi)." : "Takes effect on the next session or after /reload."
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
          `loaded ${res.name}${res.loadMs != null ? ` in ${res.loadMs}ms` : ""}${res.tools?.length ? ` \u2014 tools: ${res.tools.join(", ")}` : ""}`,
          "info"
        );
        return;
      }
      ctx.ui.notify(
        "usage: /lazy [status|list|profile|load <name>|set <name> true|false|after-start|disable <name>|enable <name>|rescue|snapshot <name>|restore <name>|delete <name>|init|scan|migrate|auto on|off|quiet on|off|config|doctor]",
        "warning"
      );
    }
  });
}

// src/loader.ts
import { existsSync as existsSync6, readFileSync as readFileSync6, realpathSync as realpathSync2 } from "node:fs";
import { createRequire } from "node:module";
import { dirname as dirname3, join as join6 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
function fileUrl(path) {
  return pathToFileURL(path).href;
}
function asFactory(mod) {
  if (typeof mod === "function") return mod;
  if (mod && typeof mod === "object") {
    const d = mod.default;
    if (typeof d === "function") return d;
  }
  return null;
}
var cachedPiPackageJson;
var cachedCreateJiti;
var aliasesPromise;
var jitiInstance;
function resolvePiPackageJson() {
  if (cachedPiPackageJson !== void 0) return cachedPiPackageJson;
  const finish = (value) => cachedPiPackageJson = value;
  try {
    const bin = realpathSync2(process.argv[1] ?? "");
    let dir = dirname3(bin);
    for (let i = 0; i < 10; i++) {
      const pkgPath = join6(dir, "package.json");
      if (existsSync6(pkgPath)) {
        try {
          const name = JSON.parse(readFileSync6(pkgPath, "utf-8")).name;
          if (name === "@earendil-works/pi-coding-agent" || name === "@mariozechner/pi-coding-agent") {
            return finish(pkgPath);
          }
        } catch {
        }
      }
      const parent = dirname3(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
  }
  try {
    const url = import.meta.resolve("@earendil-works/pi-coding-agent/package.json");
    return finish(fileURLToPath(url));
  } catch {
  }
  try {
    const require2 = createRequire(import.meta.url);
    return finish(require2.resolve("@earendil-works/pi-coding-agent/package.json"));
  } catch {
  }
  for (const guess of [
    join6(dirname3(process.execPath), "../lib/node_modules/@earendil-works/pi-coding-agent/package.json"),
    join6(dirname3(process.execPath), "../lib/node_modules/@mariozechner/pi-coding-agent/package.json")
  ]) {
    if (existsSync6(guess)) return finish(guess);
  }
  return finish(null);
}
function resolveJitiCreate() {
  if (cachedCreateJiti !== void 0) return cachedCreateJiti;
  const candidates = [];
  const pushResolve = (from) => {
    try {
      const require2 = createRequire(from);
      candidates.push(require2.resolve("jiti"));
    } catch {
    }
  };
  const piPkg = resolvePiPackageJson();
  if (piPkg) pushResolve(piPkg);
  pushResolve(fileURLToPath(import.meta.url));
  if (piPkg) {
    let dir = dirname3(piPkg);
    for (let i = 0; i < 6; i++) {
      const nested = join6(dir, "node_modules", "jiti", "lib", "jiti.cjs");
      const nestedPkg = join6(dir, "node_modules", "jiti", "package.json");
      if (existsSync6(nestedPkg)) {
        try {
          const require2 = createRequire(nestedPkg);
          candidates.push(require2.resolve("jiti"));
        } catch {
          if (existsSync6(nested)) candidates.push(nested);
        }
        break;
      }
      const parent = dirname3(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const jitiPath of [...new Set(candidates)]) {
    try {
      const require2 = createRequire(jitiPath);
      const jitiMod = require2(jitiPath);
      if (typeof jitiMod?.createJiti === "function") {
        return cachedCreateJiti = jitiMod.createJiti.bind(jitiMod);
      }
      if (typeof jitiMod === "function") {
        return cachedCreateJiti = jitiMod;
      }
    } catch {
    }
  }
  return cachedCreateJiti = null;
}
async function importFactory(extensionPath) {
  if (/\.(js|mjs|cjs)$/.test(extensionPath)) {
    try {
      const mod = await import(fileUrl(extensionPath));
      const factory = asFactory(mod);
      if (factory) return factory;
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (!(err instanceof SyntaxError) && ![
        "ERR_MODULE_NOT_FOUND",
        "ERR_PACKAGE_PATH_NOT_EXPORTED",
        "ERR_UNKNOWN_FILE_EXTENSION"
      ].includes(code)) {
        throw new Error(`Failed to import extension module ${extensionPath}: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err
        });
      }
    }
  }
  const createJiti = resolveJitiCreate();
  if (!createJiti) {
    throw new Error("jiti not available \u2014 cannot load TypeScript extensions at runtime");
  }
  try {
    const aliases = await (aliasesPromise ??= buildAliases());
    const jiti = jitiInstance ??= createJiti(import.meta.url, {
      interopDefault: true,
      // Keep transformed extension modules fresh across reloads.
      moduleCache: false,
      alias: aliases
    });
    if (jiti && typeof jiti.import === "function") {
      try {
        const mod2 = await jiti.import(extensionPath, { default: true });
        const factory = asFactory(mod2);
        if (factory) return factory;
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (/does not provide an export named|default/i.test(msg)) {
          const mod2 = await jiti.import(extensionPath);
          return asFactory(mod2);
        }
        throw firstErr;
      }
      const mod = await jiti.import(extensionPath);
      return asFactory(mod);
    }
    throw new Error("jiti instance missing async import()");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to import extension module ${extensionPath}: ${message}`, { cause: err });
  }
}
function tryResolveFrom(fromPkgJson, spec) {
  if (!fromPkgJson) return null;
  try {
    const require2 = createRequire(fromPkgJson);
    return require2.resolve(spec);
  } catch {
    return null;
  }
}
function firstExisting(...paths) {
  for (const p of paths) {
    if (p && existsSync6(p)) return p;
  }
  return null;
}
async function buildAliases() {
  const aliases = {};
  const piPkg = resolvePiPackageJson();
  const piRoot = piPkg ? dirname3(piPkg) : null;
  const piModuleRoots = piRoot ? [join6(piRoot, "node_modules"), dirname3(dirname3(piRoot))] : [];
  const requireFromPi = piPkg ? createRequire(piPkg) : null;
  const piModule = (pkg, file) => firstExisting(...piModuleRoots.map((root) => join6(root, pkg, file)));
  const set = (spec, path) => {
    if (path) aliases[spec] = path;
  };
  const resolveSpec = (spec) => {
    try {
      const resolved = import.meta.resolve(spec);
      return resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
    } catch {
    }
    if (requireFromPi) {
      try {
        return requireFromPi.resolve(spec);
      } catch {
      }
    }
    return tryResolveFrom(piPkg, spec);
  };
  const piCoding = firstExisting(
    resolveSpec("@earendil-works/pi-coding-agent"),
    piRoot ? join6(piRoot, "dist/index.js") : null
  );
  set("@earendil-works/pi-coding-agent", piCoding);
  set("@mariozechner/pi-coding-agent", piCoding);
  const agentCore = firstExisting(
    resolveSpec("@earendil-works/pi-agent-core"),
    piModule("@earendil-works/pi-agent-core", "dist/index.js")
  );
  set("@earendil-works/pi-agent-core", agentCore);
  set("@mariozechner/pi-agent-core", agentCore);
  const tui = firstExisting(
    resolveSpec("@earendil-works/pi-tui"),
    piModule("@earendil-works/pi-tui", "dist/index.js")
  );
  set("@earendil-works/pi-tui", tui);
  set("@mariozechner/pi-tui", tui);
  const aiCompat = firstExisting(
    resolveSpec("@earendil-works/pi-ai/compat"),
    piModule("@earendil-works/pi-ai", "dist/compat.js")
  );
  const aiOauth = firstExisting(
    resolveSpec("@earendil-works/pi-ai/oauth"),
    piModule("@earendil-works/pi-ai", "dist/oauth.js")
  );
  const aiProviders = firstExisting(
    resolveSpec("@earendil-works/pi-ai/providers/all"),
    piModule("@earendil-works/pi-ai", "dist/providers/all.js")
  );
  set("@earendil-works/pi-ai/providers/all", aiProviders);
  set("@mariozechner/pi-ai/providers/all", aiProviders);
  set("@earendil-works/pi-ai/oauth", aiOauth);
  set("@mariozechner/pi-ai/oauth", aiOauth);
  set("@earendil-works/pi-ai/compat", aiCompat);
  set("@mariozechner/pi-ai/compat", aiCompat);
  const ai = firstExisting(
    resolveSpec("@earendil-works/pi-ai"),
    piModule("@earendil-works/pi-ai", "dist/index.js")
  );
  set("@earendil-works/pi-ai", ai);
  set("@mariozechner/pi-ai", ai);
  const typebox = resolveSpec("typebox");
  const typeboxCompile = resolveSpec("typebox/compile");
  const typeboxValue = resolveSpec("typebox/value");
  set("typebox", typebox);
  set("typebox/compile", typeboxCompile);
  set("typebox/value", typeboxValue);
  set("@sinclair/typebox", typebox);
  set("@sinclair/typebox/compile", typeboxCompile);
  set("@sinclair/typebox/value", typeboxValue);
  return aliases;
}
function createTrackingApi(pi, track) {
  const on = (event, handler) => {
    if (event === "session_start") track.sessionStartHandlers.push(handler);
    if (event === "resources_discover") track.resourcesDiscoverHandlers.push(handler);
    return pi.on(event, handler);
  };
  const registerTool = (tool) => {
    track.tools.push(tool.name);
    return pi.registerTool(tool);
  };
  const registerCommand = (name, options) => {
    track.commands.push(name);
    const handler = options?.handler;
    if (typeof handler === "function") track.commandHandlers.set(name, handler);
    return pi.registerCommand(name, options);
  };
  return new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "on") return on;
      if (prop === "registerTool") return registerTool;
      if (prop === "registerCommand") return registerCommand;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}
async function importEntryFactories(entry) {
  const factories = [];
  for (const extPath of entry.extensionPaths) {
    const factory = await importFactory(extPath);
    if (!factory) throw new Error(`Extension does not export a default factory: ${extPath}`);
    factories.push(factory);
  }
  return factories;
}
async function loadResolvedEntry(entry, pi, ctx, deps) {
  const { spec } = entry;
  const ancestry = deps.ancestry ?? [];
  if (ancestry.includes(spec.name)) {
    return {
      ok: false,
      name: spec.name,
      error: `dependency cycle: ${[...ancestry, spec.name].join(" -> ")}`
    };
  }
  if (entry.state === "loaded") {
    return {
      ok: true,
      name: spec.name,
      alreadyLoaded: true,
      tools: entry.loadedTools,
      commands: entry.loadedCommands,
      // IMPORTANT: LoadResult must stay structuredClone-safe. Never include
      // commandHandlers (Map<string, Function>) here — pi structuredClones
      // tool-result `details` for the transcript and functions throw
      // DataCloneError: "... could not be cloned."
      loadMs: entry.loadMs
    };
  }
  if (entry.state === "poisoned") {
    return { ok: false, name: spec.name, error: entry.error ?? "partial activation failed \u2014 restart required" };
  }
  if (entry.loadPromise) return entry.loadPromise;
  if (entry.state === "loading") {
    return { ok: false, name: spec.name, error: "already loading" };
  }
  if (!entry.moduleLazyReady) {
    return {
      ok: false,
      name: spec.name,
      error: "not module-lazy ready \u2014 run /lazy migrate and restart pi (package still eager-loaded by settings)"
    };
  }
  if (!entry.packageRoot || entry.extensionPaths.length === 0) {
    return {
      ok: false,
      name: spec.name,
      error: entry.packageRoot ? "no extension entrypoints found in package" : `package not installed for ${spec.source}`
    };
  }
  entry.state = "loading";
  const loadPromise = (async () => {
    const started = Date.now();
    entry.initializationWarnings = [];
    entry.deferredResources = void 0;
    const track = {
      tools: [],
      commands: [],
      commandHandlers: /* @__PURE__ */ new Map(),
      sessionStartHandlers: [],
      resourcesDiscoverHandlers: []
    };
    const api = createTrackingApi(pi, track);
    let activationStarted = false;
    try {
      for (const dep of spec.dependencies ?? []) {
        const depResult = await deps.loadDependency(dep, [...ancestry, spec.name]);
        if (!depResult.ok && !depResult.alreadyLoaded) {
          throw new Error(`dependency ${dep} failed: ${depResult.error}`);
        }
      }
      const factories = await importEntryFactories(entry);
      for (const factory of factories) {
        activationStarted = true;
        await factory(api);
      }
      if (ctx && track.sessionStartHandlers.length > 0) {
        const event = { type: "session_start", reason: "startup" };
        for (const handler of track.sessionStartHandlers) {
          try {
            await handler(event, ctx);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            entry.initializationWarnings.push(`session_start: ${message}`);
            console.error(`[pi-lazy] session_start handler error in ${spec.name}: ${message}`);
          }
        }
      }
      if (ctx && track.resourcesDiscoverHandlers.length > 0) {
        const event = { type: "resources_discover", cwd: ctx.cwd, reason: "startup" };
        const deferred = { skillPaths: [], promptPaths: [], themePaths: [] };
        for (const handler of track.resourcesDiscoverHandlers) {
          try {
            const result = await handler(event, ctx);
            for (const key of ["skillPaths", "promptPaths", "themePaths"]) {
              const paths = result?.[key];
              if (Array.isArray(paths)) deferred[key].push(...paths.filter((path) => typeof path === "string"));
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            entry.initializationWarnings.push(`resources_discover: ${message}`);
          }
        }
        if (deferred.skillPaths.length + deferred.promptPaths.length + deferred.themePaths.length > 0) {
          entry.deferredResources = deferred;
          const summary = `${deferred.skillPaths.length} skill, ${deferred.promptPaths.length} prompt, ${deferred.themePaths.length} theme`;
          const warning = `resources_discover: ${summary} path(s) returned but not applied; set ${spec.name} to lazy:false and /reload to let Pi register them`;
          entry.initializationWarnings.push(warning);
          console.error(`[pi-lazy] ${spec.name}: ${warning}`);
        }
      }
      if (track.tools.length > 0 && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
        try {
          const active = pi.getActiveTools();
          const merged = [.../* @__PURE__ */ new Set([...active, ...track.tools])];
          pi.setActiveTools(merged);
        } catch {
        }
      }
      const loadMs = Date.now() - started;
      entry.state = "loaded";
      entry.loadedAt = Date.now();
      entry.loadMs = loadMs;
      entry.loadedTools = [...new Set(track.tools)];
      entry.loadedCommands = [...new Set(track.commands)];
      entry.loadedCommandHandlers = track.commandHandlers;
      entry.error = void 0;
      return {
        ok: true,
        name: spec.name,
        loadMs,
        tools: entry.loadedTools,
        commands: entry.loadedCommands
        // IMPORTANT: LoadResult must stay structuredClone-safe. Never include
        // commandHandlers (Map<string, Function>) here — pi structuredClones
        // tool-result `details` for the transcript and functions throw
        // DataCloneError: "... could not be cloned."
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      entry.state = activationStarted ? "poisoned" : "error";
      entry.error = activationStarted ? `${message} (partial activation may have occurred \u2014 restart required)` : message;
      return { ok: false, name: spec.name, error: entry.error };
    }
  })();
  entry.loadPromise = loadPromise;
  try {
    return await loadPromise;
  } finally {
    entry.loadPromise = void 0;
  }
}

// src/index.ts
var MAX_ADAPTIVE_YIELD_MS = 250;
var PAUSE_TIMEOUT_MS = 6e4;
function sleep(ms) {
  return new Promise((resolve2) => {
    setTimeout(resolve2, ms);
  });
}
function drainResumeWaiters(rt) {
  const waiters = rt.resumeWaiters;
  rt.resumeWaiters = [];
  for (const resolve2 of waiters) resolve2();
}
function waitWhilePaused(rt, generation) {
  if (!rt.turnActive) return Promise.resolve();
  if (rt.queueCancelled || generation !== rt.sessionGeneration) return Promise.resolve();
  return new Promise((resolve2) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve2();
    };
    const timer = setTimeout(finish, PAUSE_TIMEOUT_MS);
    timer.unref?.();
    rt.resumeWaiters.push(finish);
  });
}
function buildCatalog(config, agentDir) {
  const packages = readSettingsPackages(agentDir);
  const extensions = readSettingsExtensions(agentDir);
  const map = /* @__PURE__ */ new Map();
  for (const spec of config.specs) {
    if (spec.disabled) {
      map.set(spec.name, {
        spec,
        packageRoot: "",
        extensionPaths: [],
        moduleLazyReady: false,
        state: "disabled",
        normalizedKeywords: (spec.keywords ?? []).map((keyword) => keyword.toLowerCase())
      });
      continue;
    }
    const managed = isManagedLazy(spec);
    const moduleLazyReady = managed && isModuleLazyInSettings(spec.source, packages, agentDir, extensions);
    const state = !managed || !moduleLazyReady ? "eager" : "pending";
    map.set(spec.name, {
      spec,
      packageRoot: "",
      extensionPaths: [],
      moduleLazyReady,
      state,
      normalizedKeywords: (spec.keywords ?? []).map((keyword) => keyword.toLowerCase())
    });
  }
  return map;
}
function formatStatus(rt) {
  const all = [...rt.entries.values()];
  const loaded = all.filter((e) => e.state === "loaded").length;
  const pending = all.filter((e) => e.state === "pending").length;
  const eager = all.filter((e) => e.state === "eager").length;
  const errors = all.filter((e) => e.state === "error" || e.state === "poisoned").length;
  const parts = [`lazy ${loaded}\u2191`, `${pending}\xB7`, `${eager}\u26A1`];
  if (errors) parts.push(`${errors}\u2717`);
  if (rt.restartRequired) parts.push("restart required");
  return parts.join(" ");
}
function refreshStatus(rt) {
  rt.status = formatStatus(rt);
  globalThis.__piLazyStatus = rt.status;
}
function notifySafe(ctx, message, type) {
  if (!ctx) return;
  try {
    ctx.ui.notify(message, type);
  } catch {
  }
}
function recordTiming(rt, label, started) {
  rt.profile.push({ label, ms: performance.now() - started });
  if (rt.profile.length > 100) rt.profile.shift();
}
function ensureResolved(rt, entry, agentDir, ctx) {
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
function learnCommandsToSpec(rt, entry, result, agentDir) {
  try {
    if (!result.ok || !result.commands?.length) return;
    const spec = entry.spec;
    const declared = new Set(spec.cmd ?? []);
    const missing = [...new Set(result.commands)].filter((c) => !declared.has(c));
    if (!missing.length) return;
    const configSpec = rt.config.specs.find((s) => s.name === spec.name);
    if (!configSpec) return;
    configSpec.cmd = [...configSpec.cmd ?? [], ...missing];
    saveConfig(rt.config, agentDir);
    const line = `[pi-lazy] learned cmd [${missing.join(", ")}] for '${spec.name}' \u2014 saved to lazy.json`;
    if (rt.config.bootQuiet !== false) lazyLog(agentDir, line);
    else console.error(line);
  } catch (err) {
    console.error(
      `[pi-lazy] learn-cmd save failed for '${entry.spec.name}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
async function loadByName(pi, rt, agentDir, name, ctx, ancestry = []) {
  const key = name.trim();
  if (!key) return { ok: false, name: key, error: "spec name must not be empty" };
  const entry = rt.entries.get(key) ?? [...rt.entries.values()].find(
    (e) => e.spec.source === key || e.spec.name.toLowerCase() === key.toLowerCase()
  );
  if (!entry) {
    return { ok: false, name: key, error: `unknown spec '${key}' \u2014 see /lazy list` };
  }
  if (entry.state === "disabled") {
    return {
      ok: false,
      name: entry.spec.name,
      error: `'${entry.spec.name}' is disabled \u2014 run /lazy enable ${entry.spec.name} first`
    };
  }
  if (entry.state === "eager") {
    return {
      ok: true,
      name: entry.spec.name,
      alreadyLoaded: true,
      error: void 0
    };
  }
  if (!ensureResolved(rt, entry, agentDir, ctx)) {
    return { ok: false, name: entry.spec.name, error: entry.error };
  }
  const started = performance.now();
  const result = await loadResolvedEntry(entry, pi, ctx ?? rt.sessionCtx, {
    ancestry,
    loadDependency: (dep, nextAncestry) => loadByName(pi, rt, agentDir, dep, ctx, nextAncestry)
  });
  recordTiming(rt, `load:${entry.spec.name}`, started);
  refreshStatus(rt);
  learnCommandsToSpec(rt, entry, result, agentDir);
  return result;
}
function registerStubs(pi, rt, agentDir) {
  const cmdOwners = /* @__PURE__ */ new Map();
  const toolOwners = /* @__PURE__ */ new Map();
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
        pi.registerShortcut(key, {
          description: `Load lazy package ${spec.name}`,
          handler: async (ctx) => {
            const res = await loadByName(pi, rt, agentDir, spec.name, ctx);
            ctx.ui.notify(
              res.ok ? res.alreadyLoaded ? `${spec.name} already loaded` : `loaded ${spec.name}${res.loadMs != null ? ` (${res.loadMs}ms)` : ""}` : `failed ${spec.name}: ${res.error}`,
              res.ok ? "info" : "error"
            );
          }
        });
      } catch {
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
          "error"
        );
      }
    });
  }
  for (const [toolName, owner] of toolOwners) {
    pi.registerTool({
      name: toolName,
      label: `Lazy: ${toolName}`,
      description: `Lazy stub for ${toolName}. Loads package '${owner}' on first use, then activates the real tool. Call again after activation if needed.`,
      parameters: Type.Object(
        {
          _lazy: Type.Optional(Type.String({ description: "Ignored. Present so the tool is valid before load." }))
        },
        { additionalProperties: true }
      ),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const res = await loadByName(pi, rt, agentDir, owner, ctx);
        if (!res.ok) {
          return {
            content: [{ type: "text", text: `Failed to load '${owner}': ${res.error}` }],
            details: { ok: false, error: res.error }
          };
        }
        const tools = res.tools?.length ? res.tools.join(", ") : "(see package)";
        return {
          content: [
            {
              type: "text",
              text: res.alreadyLoaded ? `Package '${owner}' already available. Use the real tools now.` : `Loaded '${owner}'${res.loadMs != null ? ` in ${res.loadMs}ms` : ""}. Registered tools: ${tools}. Call the real tool again on the next turn.`
            }
          ],
          details: { ok: true, loaded: owner, tools: res.tools ?? [], alreadyLoaded: !!res.alreadyLoaded }
        };
      }
    });
  }
}
function registerEventTriggers(pi, rt, agentDir) {
  const eventMap = /* @__PURE__ */ new Map();
  for (const entry of rt.entries.values()) {
    if (entry.state !== "pending") continue;
    for (const ev of entry.spec.event ?? []) {
      const list = eventMap.get(ev) ?? [];
      list.push(entry.spec.name);
      eventMap.set(ev, list);
    }
  }
  const loadTriggered = async (names, ctx) => {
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
    const toLoad = /* @__PURE__ */ new Set();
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
      pi.on(eventName, async (_event, ctx) => {
        if (rt.auto) await loadTriggered(owners, ctx);
      });
    } catch (err) {
      console.error(
        `[pi-lazy] unsupported event trigger '${eventName}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
async function runAfterStart(pi, rt, agentDir, ctx, generation) {
  const queue = [...rt.entries.values()].filter((e) => e.state === "pending" && e.spec.lazy === "after-start").sort((a, b) => (a.spec.priority ?? 100) - (b.spec.priority ?? 100));
  const stale = () => rt.queueCancelled || generation !== rt.sessionGeneration;
  for (let i = 0; i < queue.length && !stale(); i++) {
    await waitWhilePaused(rt, generation);
    if (stale()) return;
    const entry = queue[i];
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
function listLines(rt) {
  const order = ["pending", "loading", "loaded", "disabled", "error", "poisoned", "eager"];
  const sorted = [...rt.entries.values()].sort((a, b) => {
    const ai = order.indexOf(a.state);
    const bi = order.indexOf(b.state);
    if (ai !== bi) return ai - bi;
    return a.spec.name.localeCompare(b.spec.name);
  });
  const lines = [];
  for (const e of sorted) {
    const mode = e.spec.disabled ? "disabled" : e.spec.lazy === false ? "eager" : e.spec.lazy === "after-start" ? "after-start" : "on-demand";
    const ms = e.loadMs != null ? ` ${e.loadMs}ms` : "";
    const err = e.error ? ` \u2014 ${e.error}` : "";
    const ready = e.moduleLazyReady || e.spec.disabled ? "" : e.state === "eager" && isManagedLazy(e.spec) ? " (migrate+restart needed)" : "";
    lines.push(`${e.state.padEnd(8)} ${e.spec.name.padEnd(16)} ${mode.padEnd(12)} ${e.spec.source}${ms}${ready}${err}`);
  }
  return lines;
}
function createPiLazy(pi, agentDir = getAgentDir4()) {
  const config = loadConfig(agentDir);
  const catalogStarted = performance.now();
  const rt = {
    config,
    entries: buildCatalog(config, agentDir),
    auto: config.auto === true,
    afterStartQueued: false,
    status: "lazy \u2026",
    profile: [],
    queueCancelled: false,
    sessionGeneration: 0,
    restartRequired: false,
    turnActive: false,
    resumeWaiters: []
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
      void runAfterStart(pi, rt, agentDir, ctx, generation).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[pi-lazy] after-start queue failed: ${message}`);
        notifySafe(rt.sessionCtx, `lazy: after-start queue failed: ${message}`, "warning");
      }).finally(() => {
        if (generation === rt.sessionGeneration) rt.afterStartQueued = false;
      });
    }, initialDelayMs);
  });
  pi.on("session_shutdown", () => {
    rt.sessionGeneration++;
    rt.sessionCtx = void 0;
    rt.afterStartQueued = false;
    rt.queueCancelled = true;
    rt.turnActive = false;
    drainResumeWaiters(rt);
  });
  registerLazyCommand(pi, rt, agentDir, {
    formatStatus,
    listLines,
    refreshStatus,
    loadByName: (p, r, name, ctx) => loadByName(p, r, agentDir, name, ctx)
  });
  pi.registerTool({
    name: "lazy_load",
    label: "Lazy Load",
    description: "Load a deferred Pi extension package managed by pi-lazy (LazyVim-style). Use when a capability is pending/on-demand (web, mcp, lens, plannotator, context-mode, etc.). Prefer /lazy list names.",
    promptSnippet: "Load a deferred pi-lazy extension package on demand",
    parameters: Type.Object({
      name: Type.String({ description: "Spec name from /lazy list (e.g. web, mcp, lens, plannotator)" })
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
        error: res.error ?? void 0
      };
      if (!res.ok) {
        return {
          content: [{ type: "text", text: `Failed: ${res.error}` }],
          details
        };
      }
      return {
        content: [
          {
            type: "text",
            text: res.alreadyLoaded ? `'${res.name}' already loaded or eager.` : `Loaded '${res.name}' in ${res.loadMs ?? "?"}ms. tools=[${(res.tools ?? []).join(", ")}] commands=[${(res.commands ?? []).join(", ")}]`
          }
        ],
        details
      };
    }
  });
}
function piLazy(pi) {
  return createPiLazy(pi, getAgentDir4());
}
export {
  createPiLazy,
  piLazy as default,
  learnCommandsToSpec
};
