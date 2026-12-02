import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { createPiLazy } from "../src/index.ts";
import { loadResolvedEntry } from "../src/loader.ts";
import { migrateSettings } from "../src/migrate.ts";
import { isModuleLazyInSettings, normalizeSourceKey, probeStaticCommands, resolveExtensionEntries } from "../src/resolve.ts";
import type { LazySpec, LoadResult, ResolvedEntry } from "../src/types.ts";

const tempRoots: string[] = [];

function tempDir(prefix = "pi-lazy-test-"): string {
	const path = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(path);
	return path;
}

test.after(() => {
	for (const path of tempRoots) rmSync(path, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown) {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function createPackage(root: string, files: Record<string, string>, extensions = Object.keys(files)) {
	mkdirSync(root, { recursive: true });
	for (const [name, body] of Object.entries(files)) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, body, "utf8");
	}
	writeJson(join(root, "package.json"), { type: "module", pi: { extensions } });
}

function resolvedEntry(spec: LazySpec, packageRoot: string, extensionPaths: string[]): ResolvedEntry {
	return { spec, packageRoot, extensionPaths, moduleLazyReady: true, state: "pending" };
}

function mockPi() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const userMessages: string[] = [];
	let activeTools: string[] = [];
	const api: any = {
		on(event: string, handler: (event: any, ctx: any) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand(name: string, options: any) { commands.set(name, options); },
		registerShortcut() {},
		getActiveTools() { return [...activeTools]; },
		setActiveTools(names: string[]) { activeTools = [...names]; },
		sendUserMessage(message: string) { userMessages.push(message); },
	};
	const ctx: any = {
		cwd: process.cwd(),
		ui: {
			notify(message: string, type?: string) { notifications.push({ message, type }); },
			setStatus() {},
		},
	};
	return {
		api,
		ctx,
		handlers,
		commands,
		tools,
		notifications,
		userMessages,
		async emit(event: string, payload: any = {}) {
			for (const handler of [...(handlers.get(event) ?? [])]) await handler(payload, ctx);
		},
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000) {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("config validation retains valid specs and rejects duplicate names", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		specs: [
			{ name: "one", source: "npm:one", cmd: "not-an-array" },
			{ name: "one", source: "npm:duplicate" },
			{ name: "two", source: "npm:two", tools: ["ok", "", 4] },
		],
	});
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	let config: ReturnType<typeof loadConfig>;
	try {
		config = loadConfig(agent);
	} finally {
		console.error = originalError;
	}
	assert.deepEqual(config.specs.map((spec) => spec.name), ["one", "two"]);
	assert.equal(config.specs[0]?.cmd, undefined);
	assert.deepEqual(config.specs[1]?.tools, ["ok"]);
	assert.equal(config.specs.some((spec) => spec.name === "grok-cli"), false);
	assert.ok(errors.some((message) => /duplicate spec name/.test(message)));
});

test("disable rejects ambiguous substrings without changing either config file", async () => {
	const agent = tempDir();
	writeJson(join(agent, "settings.json"), { packages: ["npm:pi-one", "npm:pi-two"] });
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		specs: [
			{ name: "pi-one", source: "npm:pi-one", lazy: false },
			{ name: "pi-two", source: "npm:pi-two", lazy: false },
		],
	});
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.commands.get("lazy").handler("disable pi", pi.ctx);
	assert.deepEqual(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).packages, ["npm:pi-one", "npm:pi-two"]);
	assert.equal(JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8")).specs.length, 2);
	assert.ok(pi.notifications.some((item) => /ambiguous/.test(item.message) && item.type === "error"));
});

test("rescue removes only empty lazy filters and preserves package metadata and exclusions", async () => {
	const agent = tempDir();
	writeJson(join(agent, "settings.json"), {
		packages: [
			{ source: "npm:one", extensions: [], skills: [], prompts: [], themes: [], enabled: false },
			{ source: "npm:two", extensions: [], skills: ["-keep"], prompts: [], themes: [] },
		],
	});
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		specs: [
			{ name: "one", source: "npm:one", lazy: true },
			{ name: "two", source: "npm:two", lazy: true },
		],
	});
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.commands.get("lazy").handler("rescue", pi.ctx);
	assert.deepEqual(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).packages, [
		{ source: "npm:one", enabled: false },
		{ source: "npm:two", skills: ["-keep"] },
	]);
	assert.deepEqual(JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8")).specs, []);
});

test("quiet on and off persist the requested bootQuiet value", async () => {
	const agent = tempDir();
	writeJson(join(agent, "settings.json"), { packages: [] });
	writeJson(join(agent, "lazy.json"), { version: 1, bootQuiet: true, specs: [] });
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");
	await lazy.handler("quiet off", pi.ctx);
	assert.equal(JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8")).bootQuiet, false);
	await lazy.handler("quiet on", pi.ctx);
	assert.equal(JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8")).bootQuiet, true);
});

test("migration restores eager extensions without losing package metadata", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: "npm:pkg", lazy: false }] });
	writeJson(join(agent, "settings.json"), {
		packages: [{ source: "npm:pkg", extensions: [], enabled: false, prompts: ["prompt.md"] }],
	});
	const result = migrateSettings(agent);
	assert.equal(result.ok, true);
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages[0], { source: "npm:pkg", enabled: false, prompts: ["prompt.md"] });
	assert.ok(result.backupPath);
});

test("migration defers all four resource types, not just extensions", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: "npm:pkg", lazy: true }] });
	writeJson(join(agent, "settings.json"), { packages: ["npm:pkg"] });
	const result = migrateSettings(agent);
	assert.equal(result.ok, true);
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	// An absent key means "load everything the package declares", so deferring
	// only `extensions` would leave skills, prompts and themes live.
	assert.deepEqual(settings.packages[0], { source: "npm:pkg", extensions: [], skills: [], prompts: [], themes: [] });
});

test("migration upgrades an extensions-only entry to all four keys", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: "npm:pkg", lazy: true }] });
	writeJson(join(agent, "settings.json"), { packages: [{ source: "npm:pkg", extensions: [] }] });
	migrateSettings(agent);
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages[0], { source: "npm:pkg", extensions: [], skills: [], prompts: [], themes: [] });
});

test("migration yields when any resource key carries an exclusion", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: "npm:pkg", lazy: true }] });
	const entry = { source: "npm:pkg", extensions: [], skills: ["-skills/legacy"] };
	writeJson(join(agent, "settings.json"), { packages: [entry] });
	const result = migrateSettings(agent);
	assert.equal(result.ok, true);
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages[0], entry);
	assert.ok(result.skipped.some((s) => /exclusions/.test(s)));
});

test("migration refuses ambiguous duplicate package entries", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: "npm:pkg", lazy: true }] });
	writeJson(join(agent, "settings.json"), { packages: ["npm:pkg", { source: "pkg", extensions: [] }] });
	const before = readFileSync(join(agent, "settings.json"), "utf8");
	const result = migrateSettings(agent);
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /duplicate/);
	assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), before);
});

test("module-lazy readiness fails closed for duplicates and distinguishes explicit versions", () => {
	assert.equal(isModuleLazyInSettings("npm:pkg", [{ source: "npm:pkg", extensions: [] }]), true);
	assert.equal(isModuleLazyInSettings("npm:pkg", [{ source: "npm:pkg", extensions: [] }, "npm:pkg"]), false);
	assert.equal(isModuleLazyInSettings("npm:pkg@2", [{ source: "npm:pkg@1", extensions: [] }]), false);
});

test("extension resolution ignores traversal and returns deterministic directory entries", () => {
	const base = tempDir();
	const root = join(base, "pkg");
	writeFileSync(join(base, "outside.js"), "export default () => {}", "utf8");
	createPackage(root, {
		"extensions/z.js": "export default () => {}",
		"extensions/a.js": "export default () => {}",
	}, ["../outside.js", "extensions"]);
	assert.deepEqual(resolveExtensionEntries(root), [join(root, "extensions/a.js"), join(root, "extensions/z.js")]);
});

test("static probe finds literal registerCommand calls without false-positive wrapper matches", () => {
	const root = tempDir();
	createPackage(
		root,
		{
			"src/extension.ts": [
				`export default (pi) => {`,
				`  pi.registerCommand("direct", { handler: () => {} });`,
				`  log("not-a-command");`,
				`  function log(name) { console.log(name); }`,
				`  function registerDynamic(name) { pi.registerCommand(name, { handler: () => {} }); }`,
				`  const computed = dynamicName(); pi.registerCommand(computed, { handler: () => {} });`,
				`}`,
			].join("\n"),
		},
		["./src/extension.ts"],
	);
	assert.deepEqual(probeStaticCommands(root), ["direct"]);
});

test("concurrent callers share one factory activation", async () => {
	const root = tempDir();
	createPackage(root, {
		"index.mjs": `export default async function(pi){ globalThis.__piLazyConcurrent=(globalThis.__piLazyConcurrent||0)+1; await new Promise(r=>setTimeout(r,30)); pi.registerTool({name:"once"}); }`,
	});
	(globalThis as any).__piLazyConcurrent = 0;
	const entry = resolvedEntry({ name: "concurrent", source: root, lazy: true }, root, [join(root, "index.mjs")]);
	const pi = mockPi();
	const deps = { loadDependency: async () => ({ ok: false, name: "unused" }) as LoadResult };
	const [first, second] = await Promise.all([
		loadResolvedEntry(entry, pi.api, pi.ctx, deps),
		loadResolvedEntry(entry, pi.api, pi.ctx, deps),
	]);
	assert.equal(first.ok, true);
	assert.equal(second.ok, true);
	assert.equal((globalThis as any).__piLazyConcurrent, 1);
});

test("doctor retains initialization warnings without failing or reactivating loaded packages", async (t) => {
	t.mock.method(console, "error", () => {});
	const agent = tempDir();
	const warned = join(agent, "warned");
	const clean = join(agent, "clean");
	createPackage(warned, {
		"index.mjs": `export default function(pi) {
			pi.on("session_start", async () => { throw new Error("startup failed"); });
			pi.on("session_start", () => { pi.registerTool({ name: "after_start" }); });
			pi.on("resources_discover", async () => { throw "discovery failed"; });
			pi.on("resources_discover", () => { pi.registerTool({ name: "after_discover" }); });
		}`,
	});
	createPackage(clean, {
		"index.mjs": `export default function(pi) {
			pi.on("session_start", () => {});
			pi.on("resources_discover", () => {});
		}`,
	});
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		specs: [
			{ name: "warned", source: warned, lazy: true },
			{ name: "clean", source: clean, lazy: true },
		],
	});
	writeJson(join(agent, "settings.json"), {
		packages: [{ source: warned, extensions: [] }, { source: clean, extensions: [] }],
	});
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");
	await lazy.handler("doctor", pi.ctx);
	assert.doesNotMatch(pi.notifications.at(-1)!.message, /初始化警告/);
	await lazy.handler("load warned", pi.ctx);
	await lazy.handler("load clean", pi.ctx);
	assert.ok(pi.tools.has("after_start"));
	assert.ok(pi.tools.has("after_discover"));
	await lazy.handler("list", pi.ctx);
	assert.match(pi.notifications.at(-1)!.message, /loaded\s+warned/);
	assert.match(pi.notifications.at(-1)!.message, /loaded\s+clean/);
	await lazy.handler("doctor", pi.ctx);
	const report = pi.notifications.at(-1)!.message;
	assert.match(report, /! warned: 初始化警告 \(loaded\) session_start: startup failed/);
	assert.match(report, /! warned: 初始化警告 \(loaded\) resources_discover: discovery failed/);
	assert.equal(report.match(/初始化警告/g)?.length, 2);
	assert.doesNotMatch(report, /! clean: 初始化警告|加载失败/);
	const handlerCount = pi.handlers.get("session_start")!.length;
	await lazy.handler("load warned", pi.ctx);
	assert.equal(pi.handlers.get("session_start")!.length, handlerCount);
	await lazy.handler("doctor", pi.ctx);
	assert.equal(pi.notifications.at(-1)!.message, report);
});

test("late resource discovery preserves returned paths and reports the eager-mode requirement", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, {
		"index.mjs": `export default function(pi){
			pi.on("resources_discover",()=>({
				skillPaths:["/tmp/skill"],
				promptPaths:["/tmp/prompt"],
				themePaths:["/tmp/theme"]
			}));
		}`,
	});
	const entry = resolvedEntry({ name: "resources", source: pkg, lazy: true }, pkg, [join(pkg, "index.mjs")]);
	const pi = mockPi();
	const result = await loadResolvedEntry(entry, pi.api, pi.ctx, {
		loadDependency: async () => ({ ok: true, name: "noop" }) as LoadResult,
	});
	assert.equal(result.ok, true);
	assert.deepEqual(entry.deferredResources, {
		skillPaths: ["/tmp/skill"],
		promptPaths: ["/tmp/prompt"],
		themePaths: ["/tmp/theme"],
	});
	assert.match(entry.initializationWarnings?.join("\n") ?? "", /1 skill.*1 prompt.*1 theme.*lazy:false.*\/reload/);
});

test("dependency cycles return an explicit error", async () => {
	const root = tempDir();
	createPackage(root, { "index.mjs": "export default () => {}" });
	const entries = new Map<string, ResolvedEntry>([
		["a", resolvedEntry({ name: "a", source: root, lazy: true, dependencies: ["b"] }, root, [join(root, "index.mjs")])],
		["b", resolvedEntry({ name: "b", source: root, lazy: true, dependencies: ["a"] }, root, [join(root, "index.mjs")])],
	]);
	const pi = mockPi();
	const load = (name: string, ancestry: string[] = []): Promise<LoadResult> => {
		const entry = entries.get(name)!;
		return loadResolvedEntry(entry, pi.api, pi.ctx, {
			ancestry,
			loadDependency: (dependency, next) => load(dependency, next),
		});
	};
	const result = await load("a");
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /dependency cycle: a -> b -> a/);
});

test("a failed partial activation is poisoned and cannot be retried", async () => {
	const root = tempDir();
	createPackage(root, {
		"first.mjs": `export default function(pi){ globalThis.__piLazyPartial=(globalThis.__piLazyPartial||0)+1; pi.registerTool({name:"partial"}); }`,
		"second.mjs": "export default function(){ throw new Error('factory exploded'); }",
	});
	(globalThis as any).__piLazyPartial = 0;
	const entry = resolvedEntry({ name: "partial", source: root, lazy: true }, root, [join(root, "first.mjs"), join(root, "second.mjs")]);
	const pi = mockPi();
	const deps = { loadDependency: async () => ({ ok: false, name: "unused" }) as LoadResult };
	const first = await loadResolvedEntry(entry, pi.api, pi.ctx, deps);
	const second = await loadResolvedEntry(entry, pi.api, pi.ctx, deps);
	assert.equal(first.ok, false);
	assert.equal(entry.state, "poisoned");
	assert.match(second.error ?? "", /restart required/);
	assert.equal((globalThis as any).__piLazyPartial, 1);
});

test("loaded factories survive later sessions without duplicate activation", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, {
		"index.mjs": `export default function(pi){ globalThis.__piLazySessions=(globalThis.__piLazySessions||0)+1; pi.on("session_start",()=>{}); }`,
	});
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		afterStartDelayMs: 0,
		afterStartInitialDelayMs: 0,
		specs: [{ name: "pkg", source: pkg, lazy: "after-start" }],
	});
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	(globalThis as any).__piLazySessions = 0;
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.emit("session_start", { type: "session_start", reason: "startup" });
	await waitFor(() => (globalThis as any).__piLazySessions === 1);
	await pi.emit("session_shutdown", { type: "session_shutdown" });
	await pi.emit("session_start", { type: "session_start", reason: "switch" });
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal((globalThis as any).__piLazySessions, 1);
});

test("migration does not enable a second in-process activation", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){ globalThis.__piLazyMigrated=(globalThis.__piLazyMigrated||0)+1; }" });
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: pkg, lazy: true }] });
	writeJson(join(agent, "settings.json"), { packages: [pkg] });
	(globalThis as any).__piLazyMigrated = 0;
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.commands.get("lazy").handler("migrate", pi.ctx);
	await pi.commands.get("lazy").handler("load pkg", pi.ctx);
	assert.equal((globalThis as any).__piLazyMigrated, 0);
	assert.ok(pi.notifications.some((item) => /already loaded\/eager/.test(item.message)));
});

test("missing real command reports an error without recursive redispatch", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){}" });
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: pkg, lazy: true, cmd: ["demo"] }] });
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.commands.get("demo").handler("args", pi.ctx);
	assert.deepEqual(pi.userMessages, []);
	assert.ok(pi.notifications.some((item) => /did not register \/demo/.test(item.message)));
});

test("custom event names trigger configured packages", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){ globalThis.__piLazyEvent=(globalThis.__piLazyEvent||0)+1; }" });
	writeJson(join(agent, "lazy.json"), { version: 1, auto: true, specs: [{ name: "pkg", source: pkg, lazy: true, event: ["custom_event"] }] });
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	(globalThis as any).__piLazyEvent = 0;
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.emit("custom_event", { type: "custom_event" });
	assert.equal((globalThis as any).__piLazyEvent, 1);
});

test("the after-start queue waits for the initial delay before loading", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){ globalThis.__piLazyDelayed=(globalThis.__piLazyDelayed||0)+1; }" });
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		afterStartInitialDelayMs: 200,
		specs: [{ name: "pkg", source: pkg, lazy: "after-start" }],
	});
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	(globalThis as any).__piLazyDelayed = 0;
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.emit("session_start", { type: "session_start", reason: "startup" });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal((globalThis as any).__piLazyDelayed, 0, "must not load during the initial delay");
	await waitFor(() => (globalThis as any).__piLazyDelayed === 1, 2_000);
});

test("the after-start queue is held for the duration of an agent turn", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){ globalThis.__piLazyTurn=(globalThis.__piLazyTurn||0)+1; }" });
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		afterStartInitialDelayMs: 50,
		specs: [{ name: "pkg", source: pkg, lazy: "after-start" }],
	});
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	(globalThis as any).__piLazyTurn = 0;
	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.emit("session_start", { type: "session_start", reason: "startup" });
	// The user types straight away: the turn opens inside the initial delay,
	// before the queue's first slice gets to run.
	await pi.emit("before_agent_start", { type: "before_agent_start", prompt: "hello" });
	await new Promise((resolve) => setTimeout(resolve, 250));
	assert.equal((globalThis as any).__piLazyTurn, 0, "must not load while a turn is active");
	await pi.emit("agent_end", { type: "agent_end" });
	await waitFor(() => (globalThis as any).__piLazyTurn === 1);
});

test("init brings every saved snapshot up to the live plugin set", async () => {
	const agent = tempDir();
	const p1 = join(agent, "p1");
	const p2 = join(agent, "p2");
	createPackage(p1, { "index.mjs": "export default function(){}" });
	createPackage(p2, { "index.mjs": "export default function(){}" });

	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "p1", source: p1, lazy: false }] });
	writeJson(join(agent, "settings.json"), { packages: [p1] });

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");

	// Two schemes saved while p1 was the only package.
	await lazy.handler("snapshot base", pi.ctx);
	await lazy.handler("snapshot alt", pi.ctx);

	// p2 is already in the live catalog, so this init discovers nothing new — the
	// snapshots must still be synced. Propagating only newly discovered packages
	// would leave them stale here, which is the case this test exists for.
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "p1", source: p1, lazy: false }, { name: "p2", source: p2, lazy: false }] });
	writeJson(join(agent, "settings.json"), { packages: [p1, p2] });
	await lazy.handler("init", pi.ctx);

	const sourceOf = (e: unknown) => (typeof e === "string" ? e : (e as { source: string }).source);
	for (const name of ["base", "alt"]) {
		const snap = JSON.parse(readFileSync(join(agent, "lazy-snapshots", `${name}.json`), "utf8"));
		assert.ok(
			snap.config.specs.some((s: LazySpec) => s.name === "p2"),
			`snapshot "${name}" should carry the p2 spec`,
		);
		assert.ok(
			snap.settings.packages.some((e: unknown) => sourceOf(e) === p2),
			`snapshot "${name}" should carry the p2 package entry`,
		);
		// p1 was saved by the snapshot itself and must survive untouched.
		assert.ok(snap.config.specs.some((s: LazySpec) => s.name === "p1"));
	}
});

test("P13: defaultConfig ships an empty spec catalog", async () => {
	const { defaultConfig } = await import("../src/config.ts");
	const cfg = defaultConfig();
	assert.deepEqual(cfg.specs, [], "no bundled package may survive a blank init");
	assert.equal(cfg.defaults?.lazy, true);
});

test("P14: normalizeSourceKey folds path spellings of one directory", () => {
	// A junction (C:\Users\<user>\.pi\agent -> E:\pi-agent\agent) makes one directory
	// appear under two paths; realpath folds them. Tests use realpathSync directly
	// so the suite passes wherever it runs.
	const real = realpathSync(tempDir());
	assert.equal(normalizeSourceKey(real + sep), normalizeSourceKey(real));
	assert.equal(normalizeSourceKey(real + "/"), normalizeSourceKey(real));
	// npm sources keep their previous shape entirely
	assert.equal(normalizeSourceKey("npm:pi-web-access"), "npm:pi-web-access");
	// missing paths fall back without throwing, deterministically, trailing slashes trimmed
	const missing = join(real, "definitely-missing");
	assert.equal(normalizeSourceKey(missing + "/"), normalizeSourceKey(missing));
});

test("loadConfig matches defaultConfig defaults and ignores legacy fields cleanly", () => {
	const agent = tempDir();
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		afterStartBatchSize: 3,
		afterStartDelayMs: 50,
		afterStartPauseDuringTurn: false,
		afterStartAdaptiveYield: false,
		afterStartPrefetch: false,
		managerCompat: true,
		footerCompat: false,
		specs: [],
	});
	const loaded = loadConfig(agent);
	const defaults = defaultConfig();
	assert.equal(loaded.auto, defaults.auto);
	assert.equal(loaded.autoLoadLimit, defaults.autoLoadLimit);
	assert.equal(loaded.afterStartInitialDelayMs, defaults.afterStartInitialDelayMs);
	assert.equal(loaded.bootQuiet, defaults.bootQuiet);
});

test("/lazy scan notifies discovered packages and learns commands into custom agentDir", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, {
		"index.mjs": `export default function(pi){ pi.registerCommand("learned_cmd", { handler: async () => {} }); }`,
	});
	writeJson(join(agent, "settings.json"), { packages: [pkg] });
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [] });

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");

	await lazy.handler("scan", pi.ctx);
	assert.ok(pi.notifications.some((n) => /added 1 discovered package/.test(n.message)));

	// Flip to lazy, migrate, and start a fresh instance to test learnCommandsToSpec writing into `agent`.
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: pkg, lazy: true }] });
	migrateSettings(agent);

	const pi2 = mockPi();
	createPiLazy(pi2.api, agent);
	await pi2.commands.get("lazy").handler("load pkg", pi2.ctx);
	const updated = JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8"));
	assert.deepEqual(updated.specs[0].cmd, ["learned_cmd"]);
});

test("local single-file extension lifecycle via settings.extensions exclusions", async () => {
	const agent = tempDir();
	const extDir = join(agent, "extensions");
	mkdirSync(extDir, { recursive: true });
	writeFileSync(
		join(extDir, "rtk.mjs"),
		`export default function(pi){
			globalThis.__piLazySingleFile = (globalThis.__piLazySingleFile || 0) + 1;
			pi.registerCommand("rtk", { handler: async () => { globalThis.__piLazyRtkRan = true; } });
		}`,
		"utf8",
	);
	(globalThis as any).__piLazySingleFile = 0;
	(globalThis as any).__piLazyRtkRan = false;

	writeJson(join(agent, "settings.json"), { extensions: ["-builtin:mcp"], packages: [] });
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [] });

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");

	await lazy.handler("init", pi.ctx);
	assert.equal(existsSync(join(agent, "lazy-roster.json")), false, "no lazy-roster.json disk file should be written");

	const afterInit = JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8"));
	assert.equal(afterInit.specs[0].name, "rtk");
	assert.equal(afterInit.specs[0].source, "./extensions/rtk.mjs");
	assert.equal(afterInit.specs[0].lazy, false);
	assert.deepEqual(afterInit.specs[0].cmd, ["rtk"]);
	assert.deepEqual(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).packages, []);

	await lazy.handler("set rtk true", pi.ctx);
	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(settings.extensions, ["-builtin:mcp", "-extensions/rtk.mjs"]);
	assert.deepEqual(settings.packages, []);
	assert.equal(isModuleLazyInSettings("./extensions/rtk.mjs", settings.packages, agent, settings.extensions), true);

	// New session loads stub and triggers single-file extension on command.
	const pi2 = mockPi();
	createPiLazy(pi2.api, agent);
	await pi2.commands.get("rtk").handler("", pi2.ctx);
	assert.equal((globalThis as any).__piLazySingleFile, 1);
	assert.equal((globalThis as any).__piLazyRtkRan, true);

	// Rescue restores native loading while preserving unrelated settings.extensions exclusions.
	await pi2.commands.get("lazy").handler("rescue", pi2.ctx);
	const rescued = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(rescued.extensions, ["-builtin:mcp"]);
});

test("local directory extension without package.json and legacy settings.packages compatibility", async () => {
	const agent = tempDir();
	const harnessDir = join(agent, "extensions", "pi-harness");
	mkdirSync(harnessDir, { recursive: true });
	writeFileSync(
		join(harnessDir, "index.mjs"),
		`export default function(pi){ pi.registerTool({ name: "harness_tool" }); }`,
		"utf8",
	);
	writeJson(join(agent, "settings.json"), {
		packages: ["./extensions/pi-harness"],
	});
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [] });

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	await pi.commands.get("lazy").handler("set pi-harness true", pi.ctx); // not discovered yet
	await pi.commands.get("lazy").handler("init", pi.ctx);
	await pi.commands.get("lazy").handler("set pi-harness true", pi.ctx);

	const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.ok(settings.extensions.includes("-extensions/pi-harness/index.mjs"));
	assert.deepEqual(settings.packages[0], {
		source: "./extensions/pi-harness",
		extensions: [],
		skills: [],
		prompts: [],
		themes: [],
	});
	assert.equal(isModuleLazyInSettings("./extensions/pi-harness", settings.packages, agent, settings.extensions), true);

	await pi.commands.get("lazy").handler("set pi-harness false", pi.ctx);
	const restored = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.deepEqual(restored.extensions, []);
	assert.equal(restored.packages[0], "./extensions/pi-harness");
});

test("rolling backups keep at most 3 .bak files per config file", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){}" });
	writeJson(join(agent, "settings.json"), { packages: [pkg] });
	writeJson(join(agent, "lazy.json"), { version: 1, specs: [{ name: "pkg", source: pkg, lazy: false }] });

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");

	for (let i = 0; i < 5; i++) {
		await lazy.handler(`set pkg ${i % 2 === 0 ? "true" : "false"}`, pi.ctx);
	}

	const files = readdirSync(agent);
	const lazyBaks = files.filter((f) => f.startsWith("lazy.json.bak."));
	const settingsBaks = files.filter((f) => f.startsWith("settings.json.bak."));
	assert.ok(lazyBaks.length <= 3, `expected <=3 lazy.json backups, got ${lazyBaks.length}`);
	assert.ok(settingsBaks.length <= 3, `expected <=3 settings.json backups, got ${settingsBaks.length}`);
	assert.equal(lazyBaks.length, 3);
	assert.equal(settingsBaks.length, 3);
});

test("disable and enable toggle spec.disabled in place without deleting spec metadata", async () => {
	const agent = tempDir();
	const pkg = join(agent, "pkg");
	createPackage(pkg, { "index.mjs": "export default function(){}" });
	writeJson(join(agent, "settings.json"), { packages: [{ source: pkg, extensions: [] }] });
	writeJson(join(agent, "lazy.json"), {
		version: 1,
		specs: [{ name: "pkg", source: pkg, lazy: true, cmd: ["pkg_cmd"] }],
	});

	const pi = mockPi();
	createPiLazy(pi.api, agent);
	const lazy = pi.commands.get("lazy");

	await lazy.handler("disable pkg", pi.ctx);
	const afterDisable = JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8"));
	assert.equal(afterDisable.specs.length, 1);
	assert.equal(afterDisable.specs[0].disabled, true);
	assert.equal(afterDisable.specs[0].lazy, true);
	assert.deepEqual(afterDisable.specs[0].cmd, ["pkg_cmd"]);

	await lazy.handler("load pkg", pi.ctx);
	assert.ok(pi.notifications.at(-1)!.message.includes("disabled"));

	await lazy.handler("enable pkg", pi.ctx);
	const afterEnable = JSON.parse(readFileSync(join(agent, "lazy.json"), "utf8"));
	assert.equal(afterEnable.specs[0].disabled, undefined);
	assert.equal(afterEnable.specs[0].lazy, true);
	assert.deepEqual(afterEnable.specs[0].cmd, ["pkg_cmd"]);
});
