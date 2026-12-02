/**
 * LazyVim-style extension load specs for Pi.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ExtensionFactory = (api: ExtensionAPI) => unknown;

export type LazyMode = false | true | "after-start";

export type SpecState = "eager" | "pending" | "loading" | "loaded" | "disabled" | "error" | "poisoned";

export interface LazySpec {
	/** Stable id used by /lazy load <name> */
	name: string;
	/** Package source as in settings.packages (npm:..., git:..., or local path) */
	source: string;
	/**
	 * false      — always load with Pi (not managed)
	 * true       — load on demand (cmd / tools / event / keywords / manual)
	 * "after-start" — load shortly after session_start (VeryLazy)
	 */
	lazy?: LazyMode;
	/** Load priority for after-start (lower = earlier). Default 100. */
	priority?: number;
	/** Slash-command names that should stub-load this package on first use */
	cmd?: string[];
	/** Tool names to register as load-on-call stubs */
	tools?: string[];
	/** Keyboard shortcuts that load this package then run optional action */
	keys?: string[];
	/** Pi events that trigger load (e.g. "before_agent_start") */
	event?: string[];
	/** Case-insensitive prompt keywords that trigger load */
	keywords?: string[];
	/** When true, pi-lazy keeps the package out of loading and registers no stubs */
	disabled?: boolean;
	/** Other spec names that must load first */
	dependencies?: string[];
	/** Optional human description */
	description?: string;
}

export interface LazyConfig {
	version: 1;
	defaults?: {
		lazy?: LazyMode;
	};
	/** When true, keyword/event auto-load is enabled (default false) */
	auto?: boolean;
	/** Maximum packages auto-loaded before one agent turn (default 1). */
	autoLoadLimit?: number;
	/** Delay before the after-start queue starts, in milliseconds (default 750). */
	afterStartInitialDelayMs?: number;
	/** Routine notices only to log (true, default); false restores chat popups. Failures always surface. */
	bootQuiet?: boolean;
	specs: LazySpec[];
}

export interface ResolvedEntry {
	spec: LazySpec;
	/** Resolved only when the package is first requested. */
	packageRoot: string;
	extensionPaths: string[];
	resolveMs?: number;
	/** True when settings filter keeps extensions[] empty so Pi won't eager-load */
	moduleLazyReady: boolean;
	state: SpecState;
	error?: string;
	/** Best-effort initialization replay failures; retained for /lazy doctor. */
	initializationWarnings?: string[];
	/** Unapplied paths returned by late resources_discover replay; native eager loading is required. */
	deferredResources?: {
		skillPaths: string[];
		promptPaths: string[];
		themePaths: string[];
	};
	loadedAt?: number;
	loadMs?: number;
	loadedTools?: string[];
	loadedCommands?: string[];
	/** Real command handlers captured while loading, keyed by command name. */
	loadedCommandHandlers?: Map<string, (args: string, ctx: any) => Promise<void>>;
	/** Shared by every caller while this entry is being loaded. */
	loadPromise?: Promise<LoadResult>;
	/** True once package resolution ran, so a miss is not rescanned every trigger. */
	resolveAttempted?: boolean;
	/** Normalized once during catalog construction for prompt matching. */
	normalizedKeywords?: string[];
}

export interface LoadResult {
	ok: boolean;
	name: string;
	alreadyLoaded?: boolean;
	loadMs?: number;
	tools?: string[];
	commands?: string[];
	error?: string;
}

export interface Runtime {
	config: LazyConfig;
	entries: Map<string, ResolvedEntry>;
	auto: boolean;
	sessionCtx?: ExtensionContext;
	afterStartQueued: boolean;
	status: string;
	profile: Array<{ label: string; ms: number }>;
	queueCancelled: boolean;
	sessionGeneration: number;
	restartRequired: boolean;
	/** True between before_agent_start and agent_end/agent_settled. */
	turnActive: boolean;
	/** Resolvers for after-start slices parked until the current turn finishes. */
	resumeWaiters: Array<() => void>;
}
