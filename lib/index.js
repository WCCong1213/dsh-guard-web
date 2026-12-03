// dsh-guard-web — DSH 保险丝·门内保护壳 (Host 半端)
//
// 实时体检 profile 内每个已挂载插件:
//   ① 声明与实现一致 (dsh.client / main 指向的文件必须存在)
//   ② 与 cordis.patch.yml 的 insert 重复挂载 (官方 bug duplicate loader entry id)
//   ③ 工具名跨包冲突 (defineTool 同名)
// 并合并门外守卫 dsh-guard 的隔离状态 (guard/status-web.json)。
// 结果通过 webServer 路由暴露给 Client 面板 (浏览器 fetch)。
//
// 设计原则:本插件只读文件 + 提供报告,绝不修改任何配置;任何异常都降级为
// "报告不可用",绝不 throw 影响主体。

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const name = "dsh-guard-web";

/** Client 半端拉取体检结果的 HTTP 端点。lib/client.js 里复述,改一处改两处。 */
const STATUS_ENDPOINT = "/dsh-guard-web/status";

export function apply(ctx, config = {}) {
  const log = ctx.logger ?? console;
  const profile = config.profile ?? "web";
  const home = homedir();
  const profileDir = join(home, ".dsh", "profiles", profile);
  const statusFile = join(home, ".dsh", "guard", `status-${profile}.json`);

  function readJson(absPath) {
    try {
      if (!existsSync(absPath)) return null;
      return JSON.parse(readFileSync(absPath, "utf8"));
    } catch {
      return null;
    }
  }

  function readText(absPath) {
    try {
      if (!existsSync(absPath)) return null;
      return readFileSync(absPath, "utf8");
    } catch {
      return null;
    }
  }

  /** 提取 YAML 全部 "- id: xxx" (含 insert 块,用于 bundle 包自身声明) */
  function extractAllIds(text) {
    const ids = [];
    if (!text) return ids;
    for (const m of text.matchAll(/^\s*-?\s*id:\s*['"]?([^'"\s#]+)/gm)) ids.push(m[1]);
    return [...new Set(ids)];
  }

  /** 只提取 - insert: 块内缩进的 id (profile patch 的手动挂载点) */
  function extractInsertIds(text) {
    const ids = [];
    if (!text) return ids;
    let inInsert = false;
    for (const raw of text.split(/\r?\n/)) {
      const indent = (raw.match(/^\s*/) || [""])[0].length;
      const line = raw.trim();
      if (/^-?\s*insert\s*:\s*$/.test(line)) { inInsert = true; continue; }
      if (inInsert) {
        if (indent === 0 && /^-/.test(line)) { inInsert = false; continue; }
        const m = line.match(/^-\s*id:\s*['"]?([^'"\s#]+)/);
        if (m && indent > 0) ids.push(m[1]);
      }
    }
    return [...new Set(ids)];
  }

  /** 递归收集某目录下所有 .js 文本,限制深度 (用 fs 原生递归) */
  function collectJs(dir, depth) {
    if (depth > 4) return [];
    const out = [];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        out.push(...collectJs(p, depth + 1));
      } else if (e.name.endsWith(".js")) {
        const t = readText(p);
        if (t !== null) out.push(t);
      }
    }
    return out;
  }

  function scanToolsInSources(sources) {
    const names = new Set();
    for (const src of sources) {
      for (const m of src.matchAll(/defineTool\(\s*(?:['"`]([^'"`]+)['"`]|\{[^}]*?\bname\s*:\s*['"`]([^'"`]+)['"`])/g)) {
        const n = m[1] || m[2];
        if (n) names.add(n);
      }
    }
    return [...names];
  }

  /** 体检一个 bundle 包 */
  function inspectPlugin(name, patchIds, toolOwners) {
    const issues = [];
    const base = join(profileDir, "node_modules", name);
    const pkg = readJson(join(base, "package.json"));
    if (!pkg) return { name, ok: false, issues: ["包未找到或 package.json 无法解析"] };

    // ① 声明与实现一致
    if (pkg.dsh && pkg.dsh.client) {
      const clientRel = pkg.exports && pkg.exports["./client"];
      if (typeof clientRel === "string") {
        if (readText(join(base, clientRel)) === null) {
          issues.push(`声明 dsh.client 但 exports["./client"] 文件不存在: ${clientRel}`);
        }
      }
    }
    if (typeof pkg.main === "string") {
      if (readText(join(base, pkg.main)) === null) {
        issues.push(`main 指向的文件不存在: ${pkg.main}`);
      }
    }

    // ② 重复挂载
    const patchRel = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch;
    let declared = [];
    if (typeof patchRel === "string") {
      declared = extractAllIds(readText(join(base, patchRel)) ?? "");
    }
    const dup = declared.filter((id) => patchIds.includes(id));
    if (dup.length) {
      issues.push(`重复挂载: 插件 id [${dup.join(", ")}] 同时存在于 cordis.patch.yml 的 insert(官方 bug duplicate loader entry id)`);
    }

    // ③ 工具名冲突
    const sources = collectJs(join(base, "lib"), 0);
    for (const tool of scanToolsInSources(sources)) {
      if (toolOwners[tool] && toolOwners[tool] !== name) {
        issues.push(`工具名 "${tool}" 与 ${toolOwners[tool]} 重复注册`);
      } else {
        toolOwners[tool] = name;
      }
    }

    return { name, ok: issues.length === 0, issues };
  }

  function runInspection() {
    const pkg = readJson(join(profileDir, "package.json"));
    const bundles = (pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles))
      ? pkg.dsh.profile.bundles
      : [];
    const patchIds = extractInsertIds(readText(join(profileDir, "cordis.patch.yml")) ?? "");

    const toolOwners = {};
    const plugins = bundles
      .filter((n) => !n.startsWith("@deepseek-ai/")) // 核心包是主体模块,不属于插件,不体检
      .map((n) => inspectPlugin(n, patchIds, toolOwners));

    const status = readJson(statusFile);
    const isolated = (status && Array.isArray(status.isolated))
      ? status.isolated.map((i) => ({
          name: String(i.name || ""),
          reason: String(i.reason || ""),
          at: String(i.at || ""),
        }))
      : [];

    // 合并看门狗状态(上次自动恢复 + 修复摘要),供面板显示
    const watchdogFile = join(home, ".dsh", "guard", `watchdog-status-${profile}.json`);
    const watchdog = readJson(watchdogFile) || {};
    const watchdogInfo = {
      state: String(watchdog.state || ""),
      lastOutage: String(watchdog.lastOutage || ""),
      lastRecovery: String(watchdog.lastRecovery || ""),
      restarts: Number(watchdog.restarts || 0),
      message: String(watchdog.message || ""),
    };

    return {
      plugins,
      isolated,
      watchdog: watchdogInfo,
      updatedAt: String((status && status.updatedAt) || ""),
      profile: String((status && status.profile) || profile),
      error: "",
    };
  }

  // ---- webServer 路由 ----
  // 用 ctx.inject 只挂一个小 child fiber:无 webServer 的 profile 不影响本体。
  try {
    ctx.inject(["webServer"], (webCtx) => {
      webCtx.effect(() => {
        let disposeRoute;
        try {
          disposeRoute = webCtx.webServer.register({
            kind: "exact",
            path: STATUS_ENDPOINT,
            handler: (req, res) => {
              if (req.method !== "GET") {
                res.writeHead(405);
                res.end();
                return;
              }
              try {
                const body = JSON.stringify(runInspection());
                res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
                res.end(body);
              } catch (err) {
                res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ plugins: [], isolated: [], error: String(err && err.message ? err.message : err) }));
              }
            },
          });
        } catch (err) {
          log.warn?.("dsh-guard-web: could not register status route; panel disabled");
          log.warn?.(err);
          return () => {};
        }
        return () => {
          try {
            disposeRoute();
          } catch {}
        };
      }, "dsh-guard-web: status route");
    });
  } catch (err) {
    log.warn?.("dsh-guard-web: could not set up status route; panel disabled");
    log.warn?.(err);
  }

  log.info?.(`dsh-guard-web: 保护壳体检就绪, profile=${profile} (${STATUS_ENDPOINT})`);
}
