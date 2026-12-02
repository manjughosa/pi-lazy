import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getLazyConfigPath } from "./config.ts";
import {
	findSettingsPackageIndices,
	isLocalExtensionSource,
	localExtensionExcludeRule,
	matchesExcludeRule,
	resolveSpecPaths,
	sourcesMatch,
} from "./resolve.ts";
import { readSettingsObject, sourceOf } from "./settings-store.ts";
import type { Runtime } from "./types.ts";

export function runDoctor(agentDir: string, rt: Runtime): string[] {
	const lines: string[] = [];

	try {
		const rawCfg = JSON.parse(readFileSync(getLazyConfigPath(agentDir), "utf-8")) as {
			specs?: Array<{ name?: unknown; lazy?: unknown }>;
		};
		const rawSpecs = Array.isArray(rawCfg?.specs) ? rawCfg.specs : [];
		for (const s of rawSpecs) {
			const v = s?.lazy;
			if (v !== undefined && v !== false && v !== true && v !== "after-start") {
				lines.push(
					`X spec "${String(s?.name ?? "?")}": lazy 值非法 ${JSON.stringify(v)}（只能 false / true / "after-start"）→ 该 spec 被静默丢弃`,
				);
			}
		}
	} catch (err) {
		lines.push(
			`X lazy.json 解析失败（正在用内置兜底目录，部分包不会加载）: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const settingsRead = readSettingsObject(agentDir);
	if (!settingsRead.ok) {
		lines.push(`X settings.json 读取失败: ${settingsRead.error}`);
		return lines;
	}
	if (!settingsRead.exists) {
		lines.push("X settings.json 不存在");
		return lines;
	}

	const packages = Array.isArray(settingsRead.settings.packages) ? settingsRead.settings.packages : [];
	const extensions = Array.isArray(settingsRead.settings.extensions) ? settingsRead.settings.extensions : [];

	const counts = new Map<string, number>();
	for (const p of packages) {
		const src = sourceOf(p);
		if (src) counts.set(src, (counts.get(src) ?? 0) + 1);
	}
	for (const [src, n] of counts) {
		if (n > 1) lines.push(`X settings 重复条目 x${n}: ${src}`);
	}

	const extDir = join(agentDir, "extensions");
	for (const p of packages) {
		const src = sourceOf(p);
		if (src && (src.startsWith(extDir) || isLocalExtensionSource(src, agentDir))) {
			lines.push(`! 本地扩展无需放在 settings.packages（应由 settings.extensions 排除规则控制）: ${src}`);
		}
	}

	for (const spec of rt.config.specs) {
		if (spec.disabled) {
			lines.push(`- ${spec.name}: disabled（已在 lazy.json 中禁用）`);
			continue;
		}

		const managed = spec.lazy !== false;
		const isLocal = isLocalExtensionSource(spec.source, agentDir);
		if (isLocal) {
			const entryPaths = resolveSpecPaths(spec, agentDir).extensionPaths;
			if (entryPaths.length === 0) {
				lines.push(`X ${spec.name}: 未找到本地扩展入口 (${spec.source})`);
				continue;
			}
			const allExcluded = entryPaths.every((file) => {
				const rule = localExtensionExcludeRule(file, agentDir);
				return rule ? extensions.some((item) => matchesExcludeRule(item, rule.slice(1))) : false;
			});
			if (!managed && allExcluded) {
				lines.push(`! ${spec.name}: lazy=false 但当前在 settings.extensions 被排除 → /lazy migrate 恢复启动加载`);
			} else if (managed && !allExcluded) {
				lines.push(`· ${spec.name}: 本地扩展当前随 Pi 启动加载（lazy=${JSON.stringify(spec.lazy)} 尚未接管）；跑 /lazy migrate 写入排除规则`);
			}
		} else {
			const idx = findSettingsPackageIndices(packages, spec.source, agentDir);
			if (idx.length === 0) {
				lines.push(`- ${spec.name}: 未注册在 settings（lazy 不会碰它）`);
				continue;
			}
			if (idx.length > 1) {
				lines.push(`X ${spec.name}: settings 里有 ${idx.length} 条重复`);
				continue;
			}
			const entry = packages[idx[0]];
			if (typeof entry === "string") {
				if (managed) {
					lines.push(
						`· ${spec.name}: 纯字符串 = pi 启动即加载（现在就是可用状态）。lazy=${JSON.stringify(spec.lazy)} 尚未接管；跑 /lazy migrate 会改写成 [] 交给 lazy，届时要等 after-start/触发才出现`,
					);
				}
				continue;
			}
			const obj = entry as { extensions?: unknown };
			const filters = Array.isArray(obj.extensions) ? obj.extensions : [];
			const blocking = filters.some(
				(t: unknown) => typeof t === "string" && (t.trim().startsWith("-") || t.trim().startsWith("!")),
			);
			if (filters.length === 0) {
				if (!managed) lines.push(`! ${spec.name}: 已被 lazy 接管但 lazy=false → /lazy migrate 恢复启动加载`);
			} else if (blocking) {
				lines.push(`! ${spec.name}: 带排除标记 ${JSON.stringify(filters)} → lazy 让位`);
			} else {
				lines.push(`! ${spec.name}: 带放行标记 ${JSON.stringify(filters)} → 下次 /lazy migrate 会收回为 []`);
			}
		}

		const triggers =
			(spec.cmd ?? []).length +
			(spec.tools ?? []).length +
			(spec.keys ?? []).length +
			(spec.keywords ?? []).length +
			(spec.event ?? []).length;
		if (spec.lazy === true && triggers === 0) {
			lines.push(`   ↳ 无触发入口（lazy=true）：只能 /lazy load ${spec.name}（或模型调 lazy_load）`);
		}
	}

	const specSources = rt.config.specs.map((s) => s.source);
	const outside = packages.filter((p: unknown) => {
		const src = sourceOf(p);
		return !!src && !specSources.some((s) => sourcesMatch(src, s, agentDir));
	});
	const nobodyLoads: string[] = [];
	const eagerOutside: string[] = [];
	for (const p of outside) {
		const src = sourceOf(p);
		if (!src) continue;
		const ext = typeof p === "object" && p !== null ? (p as { extensions?: unknown }).extensions : undefined;
		if (Array.isArray(ext) && ext.length === 0) nobodyLoads.push(src);
		else eagerOutside.push(src);
	}
	if (nobodyLoads.length) {
		lines.push(`X 没人加载（settings 是 extensions:[] 但 lazy.json 里没有它 → pi 不加载、lazy 也不管）: ${nobodyLoads.join(", ")}`);
		lines.push("   ↳ 后果：这些包的命令/工具都不会注册");
		lines.push("   ↳ 修法二选一：① settings 里改回普通字符串，让 pi 启动即加载；② 加进 lazy.json 并写对触发名");
	}
	if (eagerOutside.length) lines.push(`- 未纳入 lazy（启动即加载）: ${eagerOutside.join(", ")}`);

	if (rt.entries && typeof rt.entries.values === "function") {
		const all = [...rt.entries.values()];
		for (const e of all) {
			for (const warning of e.initializationWarnings ?? []) {
				lines.push(`! ${e.spec.name}: 初始化警告 (${e.state}) ${warning}`);
			}
			if (e.state === "error" || e.state === "poisoned") {
				lines.push(`X ${e.spec.name}: 加载失败 (${e.state}) ${e.error ?? ""}`.trim());
			}
		}
		const stuck = all.filter((e) => e.state === "pending" && e.spec.lazy === "after-start");
		if (stuck.length && !rt.afterStartQueued) {
			lines.push(
				`X after-start 队列已结束但仍有 ${stuck.length} 个 pending（= 懒加载没生效）: ${stuck.map((e) => e.spec.name).join(", ")}`,
			);
		}
		const loaded = all.filter((e) => e.state === "loaded").length;
		const pending = all.filter((e) => e.state === "pending").length;
		const eager = all.filter((e) => e.state === "eager").length;
		const disabled = all.filter((e) => e.state === "disabled").length;
		lines.push(
			`· 运行态: ${loaded} loaded / ${pending} pending / ${eager} eager${disabled ? ` / ${disabled} disabled` : ""}${rt.afterStartQueued ? " (after-start 队列进行中)" : ""}`,
		);
	}

	return lines.length ? lines : ["clean: 未发现异常"];
}
