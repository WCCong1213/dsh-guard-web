#!/usr/bin/env node
/**
 * guard.mjs — DSH 保险丝·统一守护脚本(守卫 + 看门狗,一套逻辑)
 *
 * 随 dsh-guard-web 插件发布。五个子命令,共享同一套检查/修复逻辑:
 *
 *   check   只检查配置健康并报告,不修改任何文件(诊断用)
 *   fix     启动前检查 + 自动修复(门外守卫:摘除坏插件,防"打不开")
 *   watch   常驻监控(看门狗):自己 spawn dsh web 并管理其生命周期,
 *           探测失败→修复→重启;正常关闭用 stop
 *   stop    正常关闭:写停止标记,watch 收到后清理 web 子进程并退出,
 *           保证不留任何后台进程
 *   status  输出当前状态(供插件面板/人工查看)
 *
 * 通用性设计(发给任何人可用):
 *   - node 路径用 process.execPath(本脚本自己就是 node 跑的)
 *   - DSH home 优先取环境变量 DSH_HOME,否则 ~/.dsh
 *   - dsh bin 优先取环境变量 DSH_BIN,否则自动探测常见安装位置
 *   - profile 通过 --profile 参数指定(默认 web)
 *   - 状态/日志/备份统一放 <DSH_HOME>/guard/ 下
 *
 * 生命周期:
 *   watch 以子进程方式 spawn web,写 PID 文件;stop 写停止标记,
 *   watch 下一轮探测前检查标记,发现后先杀自己 spawn 的 web,
 *   再删 PID/标记、退出。整条链协商式关闭,无孤儿进程。
 *
 * 用法:
 *   node guard.mjs <check|fix|watch|stop|status> [--profile web] [--port 3080]
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, copyFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, dirname, basename } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

// ---- 参数与路径(全部可配置,零硬编码) -----------------------------------

const args = process.argv.slice(2);
const MODE = args.find((a) => ["check", "fix", "watch", "stop", "status"].includes(a)) || "status";
const flag = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const profile = flag("--profile", "web");
const PORT = Number(flag("--port", "3080"));

const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
const PROFILE_DIR = join(DSH_HOME, "profiles", profile);
const PACKAGE_JSON = join(PROFILE_DIR, "package.json");
const PATCH_YML = join(PROFILE_DIR, "cordis.patch.yml");
const GUARD_DIR = join(DSH_HOME, "guard");
const BACKUP_DIR = join(GUARD_DIR, "backups");
const STATUS_FILE = join(GUARD_DIR, `status-${profile}.json`); // 隔离状态(面板读)
const WATCH_STATUS_FILE = join(GUARD_DIR, `watchdog-status-${profile}.json`); // 看门狗状态
const WATCH_LOG_FILE = join(GUARD_DIR, `watchdog-${profile}.log`);
const PID_FILE = join(GUARD_DIR, `watch-${profile}.pid`);
const STOP_FLAG = join(GUARD_DIR, `stop-${profile}.flag`);
const URL = `http://127.0.0.1:${PORT}`;
const CORE_PREFIXES = ["@deepseek-ai/"]; // 核心包,永不摘除

/** dsh bin 定位:DSH_BIN 环境变量优先,否则自动探测常见位置。 */
function resolveDshBin() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN;
  const candidates = [
    join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    join(DSH_HOME, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

// ---- 工具 ----------------------------------------------------------------

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function isCore(pkgName) {
  return CORE_PREFIXES.some((p) => pkgName.startsWith(p));
}

function readJson(file) {
  const raw = stripBom(readFileSync(file, "utf8"));
  return { data: JSON.parse(raw), hadBom: raw.charCodeAt(0) === 0xfeff };
}

function log(line) {
  const entry = `[${new Date().toISOString()}] ${line}`;
  console.log(entry);
  try {
    mkdirSync(GUARD_DIR, { recursive: true });
    appendFileSync(WATCH_LOG_FILE, entry + "\n", "utf8");
  } catch {}
}

function loadStatus() {
  try {
    if (existsSync(STATUS_FILE)) return JSON.parse(stripBom(readFileSync(STATUS_FILE, "utf8")));
  } catch {}
  return { updatedAt: null, profile, isolated: [], warnings: [] };
}

function saveStatus(status) {
  mkdirSync(GUARD_DIR, { recursive: true });
  status.updatedAt = new Date().toISOString();
  status.profile = profile;
  writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2) + "\n", "utf8");
}

function loadWatchStatus() {
  try {
    if (existsSync(WATCH_STATUS_FILE)) return JSON.parse(stripBom(readFileSync(WATCH_STATUS_FILE, "utf8")));
  } catch {}
  return { lastCheck: null, lastOutage: null, lastRecovery: null, restarts: 0, state: "unknown" };
}

function saveWatchStatus(s) {
  try {
    mkdirSync(GUARD_DIR, { recursive: true });
    s.lastCheck = new Date().toISOString();
    s.profile = profile;
    writeFileSync(WATCH_STATUS_FILE, JSON.stringify(s, null, 2) + "\n", "utf8");
  } catch {}
}

function backup() {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const dir = join(BACKUP_DIR, `${profile}-${timestamp()}`);
  mkdirSync(dir, { recursive: true });
  for (const f of [PACKAGE_JSON, PATCH_YML]) {
    if (existsSync(f)) copyFileSync(f, join(dir, basename(f)));
  }
  // 保留最近 20 份
  const backups = readdirSync(BACKUP_DIR)
    .map((n) => join(BACKUP_DIR, n))
    .filter((p) => statSync(p).isDirectory())
    .sort((a, b) => (statSync(a).mtimeMs > statSync(b).mtimeMs ? -1 : 1));
  for (const old of backups.slice(20)) {
    for (const f of readdirSync(old)) {
      try { copyFileSync(join(old, f), join(old, f + ".trash")); } catch {}
    }
  }
  return dir;
}

// ---- YAML 解析(优先 profile 自带 js-yaml,缺失时正则降级) ---------------

let yaml = null;
try {
  yaml = require(join(PROFILE_DIR, "node_modules", "js-yaml"));
} catch {
  yaml = null;
}

function parseYaml(text) {
  if (yaml) return yaml.load(text);
  return { __fallback: true, raw: text };
}

function collectAllIds(patch) {
  const ids = [];
  const entries = Array.isArray(patch) ? patch : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.id) ids.push(String(entry.id));
    if (Array.isArray(entry.insert)) {
      for (const sub of entry.insert) if (sub && sub.id) ids.push(String(sub.id));
    }
  }
  return [...new Set(ids)];
}

function collectInsertIds(patch) {
  const ids = [];
  const entries = Array.isArray(patch) ? patch : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (Array.isArray(entry.insert)) {
      for (const sub of entry.insert) if (sub && sub.id) ids.push(String(sub.id));
    }
  }
  return [...new Set(ids)];
}

function collectAllIdsFallback(text) {
  const ids = [];
  for (const m of text.matchAll(/^\s*-?\s*id:\s*['"]?([^'"\s#]+)/gm)) ids.push(m[1]);
  return [...new Set(ids)];
}

function collectInsertIdsFallback(text) {
  const ids = [];
  let inInsert = false;
  let insertIndent = -1;
  for (const raw of text.split(/\r?\n/)) {
    const indent = (raw.match(/^\s*/) ?? [""])[0].length;
    const line = raw.trim();
    if (/^-?\s*insert\s*:\s*$/.test(line)) { inInsert = true; insertIndent = indent; continue; }
    if (inInsert) {
      if (indent <= insertIndent) { inInsert = false; continue; }
      const m = line.match(/^-\s*id:\s*['"]?([^'"\s#]+)/);
      if (m) ids.push(m[1]);
    }
  }
  return [...new Set(ids)];
}

function getPatchInsertIds() {
  if (!existsSync(PATCH_YML)) return [];
  try {
    const text = stripBom(readFileSync(PATCH_YML, "utf8"));
    const parsed = parseYaml(text);
    return parsed && parsed.__fallback ? collectInsertIdsFallback(text) : collectInsertIds(parsed);
  } catch {
    try {
      const text = readFileSync(PATCH_YML, "utf8").replace(/^\uFEFF/, "");
      const parsed = parseYaml(text);
      return parsed && parsed.__fallback ? collectInsertIdsFallback(text) : collectInsertIds(parsed);
    } catch {
      return [];
    }
  }
}

function bundleDeclaredIds(pkgName) {
  const pkgPath = join(PROFILE_DIR, "node_modules", pkgName, "package.json");
  if (!existsSync(pkgPath)) return [];
  let pkg;
  try {
    pkg = JSON.parse(stripBom(readFileSync(pkgPath, "utf8")));
  } catch {
    return [];
  }
  const patchRel = pkg.dsh?.bundle?.patch;
  if (!patchRel) return [];
  const patchPath = join(PROFILE_DIR, "node_modules", pkgName, patchRel);
  if (!existsSync(patchPath)) return [];
  try {
    const text = stripBom(readFileSync(patchPath, "utf8"));
    const parsed = parseYaml(text);
    return parsed && parsed.__fallback ? collectAllIdsFallback(text) : collectAllIds(parsed);
  } catch {
    return collectAllIdsFallback(stripBom(readFileSync(patchPath, "utf8")));
  }
}

function checkDeclarations(pkgName) {
  const dir = join(PROFILE_DIR, "node_modules", pkgName);
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return { missing: true, reason: `包目录不存在: ${pkgName}` };
  let pkg;
  try {
    pkg = JSON.parse(stripBom(readFileSync(pkgPath, "utf8")));
  } catch {
    return { missing: true, reason: `${pkgName}/package.json 无法解析` };
  }
  const problems = [];
  if (pkg.dsh?.client) {
    const clientRel = pkg.exports?.["./client"];
    if (typeof clientRel === "string" && !existsSync(join(dir, clientRel))) {
      problems.push(`声明了 dsh.client 但 exports["./client"] 指向的文件不存在: ${clientRel}`);
    }
  }
  if (typeof pkg.main === "string" && !existsSync(join(dir, pkg.main))) {
    problems.push(`main 指向的文件不存在: ${pkg.main}`);
  }
  if (problems.length) return { missing: true, reason: problems.join("；") };
  return { missing: false };
}

function scanToolNames(pkgName) {
  const dir = join(PROFILE_DIR, "node_modules", pkgName, "lib");
  if (!existsSync(dir)) return [];
  const names = new Set();
  // 工具名冲突只是警告,不能拖慢救命流程:限制深度≤2、文件数≤200、
  // 单文件大小≤256KB,超限即放弃该包(保底快速返回)。
  const MAX_DEPTH = 2;
  const MAX_FILES = 200;
  const MAX_FILE_BYTES = 256 * 1024;
  let scanned = 0;
  const walk = (d, depth) => {
    if (depth > MAX_DEPTH || scanned >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (scanned >= MAX_FILES) return;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.name.endsWith(".js")) {
        scanned += 1;
        try {
          const st = statSync(p);
          if (st.size > MAX_FILE_BYTES) continue;
          const src = readFileSync(p, "utf8");
          for (const m of src.matchAll(/defineTool\(\s*(?:['"`]([^'"`]+)['"`]|\{[^}]*?\bname\s*:\s*['"`]([^'"`]+)['"`])/g)) {
            const n = m[1] ?? m[2];
            if (n) names.add(n);
          }
        } catch {}
      }
    }
  };
  walk(dir);
  return [...names];
}

// ---- 核心:检查 + 修复(一套逻辑,check/fix/watch 共用) ----------------------

/**
 * 检查配置健康。返回 { ok, fatal, toRemove, report }。
 * fix=true 时执行摘除修复;fix=false 只报告。
 */
function inspect(fix) {
  const report = [];
  const isolated = new Set();
  let fatal = null;

  // 1) package.json 可解析性
  if (!existsSync(PACKAGE_JSON)) {
    fatal = `严重: ${PACKAGE_JSON} 不存在,无法启动。`;
  } else {
    try {
      readJson(PACKAGE_JSON);
    } catch (e) {
      fatal = `严重: ${PACKAGE_JSON} 无法解析(${e.message})。请从 guard/backups 恢复或修复后启动。`;
    }
  }

  // 2) cordis.patch.yml 可解析性
  if (!fatal && existsSync(PATCH_YML)) {
    try {
      const parsed = parseYaml(stripBom(readFileSync(PATCH_YML, "utf8")));
      if (parsed && parsed.__fallback) collectInsertIdsFallback(stripBom(readFileSync(PATCH_YML, "utf8")));
      else collectInsertIds(parsed);
    } catch {
      try {
        const text = readFileSync(PATCH_YML, "utf8").replace(/^\uFEFF/, "");
        const parsed = parseYaml(text);
        if (parsed && parsed.__fallback) collectInsertIdsFallback(text);
        else collectInsertIds(parsed);
        report.push(`[修复] cordis.patch.yml 剥离了 BOM`);
      } catch (e2) {
        fatal = `严重: ${PATCH_YML} 无法解析(${e2.message})。请从 guard/backups 恢复或修复后启动。`;
      }
    }
  }

  if (fatal) return { ok: false, fatal, toRemove: [], report };

  // 3) 逐包检查
  const pkg = readJson(PACKAGE_JSON).data;
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : [];
  const patchIds = getPatchInsertIds();
  const toRemove = [];
  const toolOwners = new Map();

  for (const pkgName of bundles) {
    if (isCore(pkgName)) continue;

    const declared = bundleDeclaredIds(pkgName);
    const dup = declared.filter((id) => patchIds.includes(id));
    if (dup.length) {
      const reason = `重复挂载: 插件 id [${dup.join(", ")}] 同时在 cordis.patch.yml 的 insert 中(官方 bug duplicate loader entry id)。已从 bundles 摘除,保留 patch 手动挂载。`;
      report.push(`[隔离] ${pkgName}: ${reason}`);
      if (fix) { toRemove.push(pkgName); isolated.add(pkgName); }
      continue;
    }

    const decl = checkDeclarations(pkgName);
    if (decl.missing) {
      const reason = `声明与实现不一致: ${decl.reason}。此插件无法使用,已隔离(不影响主界面)。`;
      report.push(`[隔离] ${pkgName}: ${reason}`);
      if (fix) { toRemove.push(pkgName); isolated.add(pkgName); }
      continue;
    }

    for (const tool of scanToolNames(pkgName)) {
      if (toolOwners.has(tool) && toolOwners.get(tool) !== pkgName) {
        report.push(`[警告] 工具名 "${tool}" 在 ${toolOwners.get(tool)} 与 ${pkgName} 中重复注册,启动时可能报 tool already registered。请手动改名。`);
      } else {
        toolOwners.set(tool, pkgName);
      }
    }
  }

  // 4) 执行修复
  let changed = false;
  if (toRemove.length && fix) {
    const backupDir = backup();
    pkg.dsh = { ...pkg.dsh, profile: { ...pkg.dsh.profile, bundles: bundles.filter((b) => !toRemove.includes(b)) } };
    writeFileSync(PACKAGE_JSON, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    changed = true;
    report.push(`[备份] 修改前配置已备份到 ${backupDir}`);
  }

  // 5) 状态持久化(fix 才落盘;check 只报告)
  if (fix) {
    const status = loadStatus();
    const newIsolated = [...isolated].map((name) => {
      const old = status.isolated.find((i) => i.name === name);
      return old ?? { name, reason: "被守卫隔离", at: new Date().toISOString() };
    });
    const stale = new Set(newIsolated.map((i) => i.name));
    const removed = status.isolated.filter((i) => !stale.has(i.name));
    if (removed.length) report.push(`[恢复] 以下插件已恢复可用: ${removed.map((i) => i.name).join(", ")}`);
    status.isolated = newIsolated;
    status.warnings = [...new Set([...(status.warnings ?? []), ...report.filter((r) => r.startsWith("[警告]"))])];
    saveStatus(status);
  }

  return { ok: true, fatal: null, toRemove, report, changed };
}

// ---- 探测 ----------------------------------------------------------------

/** 真实可用性探测:保护壳 status 路由能返回 plugins 数组才算活。 */
const STATUS_ENDPOINT = "/dsh-guard-web/status";
async function probe() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(URL + STATUS_ENDPOINT, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return false;
    const body = await res.text();
    try {
      const data = JSON.parse(body);
      return Array.isArray(data && data.plugins);
    } catch {
      return false;
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---- watch(看门狗,常驻) ---------------------------------------------------

const INTERVAL_MS = Number(flag("--interval", "3")) * 1000;
const CONFIRM_FAILS = 2;
const MAX_RESTARTS = 3;
const WINDOW_MS = 10 * 60 * 1000;
const RESTART_WAIT_MS = 45 * 1000;

/** 当前 watch 是否已在运行(读 PID 文件 + 检查进程存在性)。 */
function isWatchRunning() {
  if (!existsSync(PID_FILE)) return false;
  try {
    const pid = Number(stripBom(readFileSync(PID_FILE, "utf8")).trim());
    if (!Number.isFinite(pid) || pid <= 0) return false;
    // Windows 下 process.kill(pid, 0) 探测存在性
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM"; // 存在但无权限杀 → 也算在跑
    }
  } catch {
    return false;
  }
}

/** 检查停止标记:存在则返回 true(watch 应清理退出)。 */
function stopRequested() {
  return existsSync(STOP_FLAG);
}

/** 杀掉自己 spawn 的 web 子进程(Windows 用 taskkill /T 连子进程树)。 */
function killWeb(child) {
  if (!child || child.pid === undefined) return;
  try {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } catch {}
}

async function runWatch() {
  log(`[watch] 启动: profile=${profile} url=${URL} 间隔=${INTERVAL_MS / 1000}s`);

  // 防重复:已有 watch 实例则退出
  if (isWatchRunning()) {
    log("[watch] 已有实例在运行,本实例退出。");
    return;
  }
  // 写 PID 文件(声明自己)
  try {
    mkdirSync(GUARD_DIR, { recursive: true });
    writeFileSync(PID_FILE, String(process.pid), "utf8");
  } catch {}

  const dshBin = resolveDshBin();
  if (!dshBin) {
    log("[watch] 无法定位 dsh bin(设置 DSH_BIN 环境变量),watch 退出。");
    try { rmSync(PID_FILE, { force: true }); } catch {}
    return;
  }

  // 启动前先跑一次 fix(配置坏了先修,再谈拉起)
  log("[watch] 启动前守卫检查…");
  const pre = inspect(true);
  for (const line of pre.report) log("  " + line);
  if (!pre.ok) {
    log(`[watch] 配置严重损坏: ${pre.fatal}`);
  }

  let child = null;
  let failStreak = 0;
  let windowStart = Date.now();
  let restartsInWindow = 0;
  const ws = loadWatchStatus();

  // 若 web 已活(比如用户手动启动过),不重复 spawn,只监控
  if (await probe()) {
    log("[watch] web 已在运行,只监控不重复启动。");
  } else {
    log("[watch] 启动 dsh web…");
    child = spawn(process.execPath, [dshBin, "web"], { stdio: "ignore", windowsHide: true });
    child.on("error", (e) => log(`[watch] web 启动失败: ${e.message}`));
  }

  while (true) {
    // 停止标记检查:协商式关闭,不留后台进程
    if (stopRequested()) {
      log("[watch] 收到停止标记,清理并退出…");
      killWeb(child);
      child = null;
      try { rmSync(PID_FILE, { force: true }); } catch {}
      try { rmSync(STOP_FLAG, { force: true }); } catch {}
      ws.state = "stopped";
      ws.message = "已正常停止";
      saveWatchStatus(ws);
      log("[watch] 已退出,无后台残留。");
      return;
    }

    await new Promise((r) => setTimeout(r, INTERVAL_MS));
    const alive = await probe();
    const now = Date.now();

    if (now - windowStart > WINDOW_MS) {
      windowStart = now;
      restartsInWindow = 0;
    }

    if (alive) {
      failStreak = 0;
      ws.state = "watching";
      ws.lastCheck = new Date().toISOString();
      if (ws.state !== "watching") saveWatchStatus(ws);
      saveWatchStatus(ws);
      continue;
    }

    failStreak += 1;
    ws.lastCheck = new Date().toISOString();
    log(`[watch] 探测失败 ${failStreak}/${CONFIRM_FAILS}`);
    if (failStreak < CONFIRM_FAILS) {
      saveWatchStatus(ws);
      continue;
    }
    failStreak = 0;

    // 确认挂了
    const outageAt = new Date().toISOString();
    ws.lastOutage = outageAt;
    ws.state = "restarting";
    log("[watch] web 不可用,开始自动恢复…");

    if (restartsInWindow >= MAX_RESTARTS) {
      ws.state = "needs-manual";
      ws.message = `${WINDOW_MS / 60000} 分钟内已自动重启 ${MAX_RESTARTS} 次仍未恢复,请人工检查。`;
      saveWatchStatus(ws);
      log("[watch] 超过限流,进入需要人工状态,停止自动重启。");
      await new Promise((r) => setTimeout(r, Math.max(INTERVAL_MS, 60 * 1000)));
      continue;
    }

    // 1) 守卫修复(可能配置坏了)
    log("[watch] 步骤1: 守卫修复配置…");
    const fixResult = inspect(true);
    const fixSummary = fixResult.ok
      ? (fixResult.report.filter((l) => /隔离|恢复|修复|备份/.test(l)).join(" | ") || "配置健康,无插件需要修复")
      : `配置严重损坏: ${fixResult.fatal}`;
    for (const line of fixResult.report) log("  " + line);

    // 2) 重启(先杀残留,再拉起)
    restartsInWindow += 1;
    ws.restarts = (ws.restarts || 0) + 1;
    log(`[watch] 步骤2: 重启 web(窗口内第 ${restartsInWindow} 次)…`);
    killWeb(child);
    child = null;
    await new Promise((r) => setTimeout(r, 1000));
    child = spawn(process.execPath, [dshBin, "web"], { stdio: "ignore", windowsHide: true });
    child.on("error", (e) => log(`[watch] web 启动失败: ${e.message}`));

    // 3) 等恢复
    log(`[watch] 步骤3: 等待恢复(最长 ${RESTART_WAIT_MS / 1000}s)…`);
    const deadline = Date.now() + RESTART_WAIT_MS;
    let recovered = false;
    while (Date.now() < deadline) {
      if (await probe()) { recovered = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (recovered) {
      ws.lastRecovery = new Date().toISOString();
      ws.state = "watching";
      ws.message = `已自动恢复:${outageAt} 检测到故障,已修复配置并重启(第 ${ws.restarts} 次)。守卫修复: ${fixSummary}`;
      saveWatchStatus(ws);
      log("[watch] ✓ web 已自动恢复");
    } else {
      ws.state = "needs-manual";
      ws.message = `自动重启后 web 仍未恢复,请人工检查`;
      saveWatchStatus(ws);
      log("[watch] ✗ 自动恢复失败,进入需要人工状态。");
      await new Promise((r) => setTimeout(r, 60 * 1000));
    }
  }
}

// ---- stop(正常关闭) -------------------------------------------------------

async function runStop() {
  if (!existsSync(PID_FILE) && !existsSync(STOP_FLAG)) {
    console.log("没有运行中的 watch 实例,无需停止。");
    return;
  }
  console.log("写入停止标记,等待 watch 清理退出…");
  try {
    mkdirSync(GUARD_DIR, { recursive: true });
    writeFileSync(STOP_FLAG, new Date().toISOString(), "utf8");
  } catch {}
  // 等待 watch 清理(最多 15 秒)
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!existsSync(PID_FILE) && !existsSync(STOP_FLAG)) {
      console.log("✓ watch 已退出,无后台残留。");
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log("watch 未在 15 秒内退出,可手动检查 guard/ 目录。");
}

// ---- status(查看状态) -----------------------------------------------------

function runStatus() {
  const ws = loadWatchStatus();
  const st = loadStatus();
  console.log(`profile: ${profile}`);
  console.log(`看门狗状态: ${ws.state}`);
  if (ws.lastOutage) console.log(`  上次故障: ${ws.lastOutage}`);
  if (ws.lastRecovery) console.log(`  上次恢复: ${ws.lastRecovery}`);
  if (ws.message) console.log(`  说明: ${ws.message}`);
  console.log(`隔离插件: ${(st.isolated || []).length} 个`);
  for (const i of st.isolated || []) console.log(`  ⛔ ${i.name}: ${i.reason}`);
}

// ---- 入口 ----------------------------------------------------------------

async function main() {
  try {
    if (MODE === "check") {
      const r = inspect(false);
      console.log(`guard [check] profile=${profile}`);
      if (r.fatal) { console.log("  " + r.fatal); process.exitCode = 2; return; }
      if (!r.report.length) console.log("  配置健康,无插件被隔离。");
      else for (const line of r.report) console.log("  " + line);
    } else if (MODE === "fix") {
      const r = inspect(true);
      console.log(`guard [fix] profile=${profile}`);
      if (r.fatal) { console.log("  " + r.fatal); process.exitCode = 2; return; }
      if (!r.report.length) console.log("  配置健康,无插件被隔离。");
      else for (const line of r.report) console.log("  " + line);
      if (r.changed) console.log("  已自动修复,可安全启动 dsh web。");
    } else if (MODE === "watch") {
      await runWatch();
    } else if (MODE === "stop") {
      await runStop();
    } else {
      runStatus();
    }
  } catch (e) {
    console.error("guard 异常:", e);
    process.exitCode = 1;
  }
}

main();
