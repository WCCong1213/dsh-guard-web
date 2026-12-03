// dsh-guard-web — DSH 保险丝·门内保护壳 (Client 半端 / 浏览器)
//
// 手写 classic-script 格式(与 dsh-hot-reload 相同):注册 factory 到浏览器
// 模块加载器,body 在 materialization 时执行。规则:
//   - 无 JSX、无 import/export(用 React.createElement,返回 exports);
//   - 只能 require 平台种子模块(react / @deepseek-ai/dsh-client-ui-primitives);
//   - id 必须是包名;
//   - 任何 require 失败都必须降级为"面板禁用",绝不能 throw ——
//     否则 web shell 启动扫描会把未激活的 entry 变成整页启动失败。
//
// 面板行为(v2):入口在左侧边栏底部 (sidebar.footer.action),点击展开体检
// 面板(portal 定位在左侧)。按钮本身显示健康状态:
//   - 有问题:红点 + "N" 徽标
//   - 全健康:显示 ✓ 徽标
//   wide 轨显示图标+文字,窄轨(56px)只显示图标。

window.__ModuleLoader__.load({
  id: "dsh-guard-web",
  factory: (require) => {
    let React = null;
    let primitives = null;
    let seedError = null;
    try {
      React = require("react");
      primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    } catch (error) {
      seedError = error;
    }

    /** 必须与 lib/index.js 的 STATUS_ENDPOINT 一致。两半各自打包、无共享模块,
     *  所以常量复制而非共享——改一处必须改两处。 */
    const STATUS_ENDPOINT = "/dsh-guard-web/status";
    /** 左侧边栏底部操作位(list, additive)。 */
    const SLOT = "sidebar.footer.action";
    const name = "dsh-guard-web";
    const inject = ["slots"];

    /** 体检数据加载 hook:返回 { state, load } */
    function useGuardStatus() {
      const [state, setState] = React.useState({
        loading: true,
        plugins: [],
        isolated: [],
        updatedAt: "",
        error: "",
      });
      const load = React.useCallback(() => {
        setState((s) => ({ ...s, loading: true }));
        fetch(STATUS_ENDPOINT, { headers: { accept: "application/json" } })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
          .then((r) => {
            setState({
              loading: false,
              plugins: Array.isArray(r && r.plugins) ? r.plugins : [],
              isolated: Array.isArray(r && r.isolated) ? r.isolated : [],
              watchdog: (r && r.watchdog) || {},
              updatedAt: (r && r.updatedAt) || "",
              error: (r && r.error) || "",
            });
          })
          .catch((e) => {
            setState({
              loading: false,
              plugins: [],
              isolated: [],
              watchdog: {},
              updatedAt: "",
              error: String(e && e.message ? e.message : e),
            });
          });
      }, []);
      React.useEffect(() => {
        load();
      }, [load]);
      return { state, load };
    }

    /** 侧边栏底部入口按钮:显示健康状态,点击展开面板 */
    function GuardEntry(props) {
      const wide = Boolean(props && props.wide);
      const { state, load } = useGuardStatus();
      const [open, setOpen] = React.useState(false);

      if (seedError !== null) return null;
      if (state.loading) {
        return React.createElement(
          "button",
          {
            type: "button",
            "data-dsh-plugin": "dsh-guard-web",
            "data-dsh-part": "entry",
            className: "dsh-guard-entry",
            title: "插件体检",
            "aria-label": "插件体检",
          },
          wide
            ? React.createElement("span", { className: "dsh-guard-entry-label" }, "体检…")
            : React.createElement("span", { className: "dsh-guard-entry-icon" }, "🛡"),
        );
      }

      const bad = state.plugins.filter((p) => !p.ok);
      const totalBad = bad.length + state.isolated.length;

      const trigger = wide
        ? React.createElement(
            "span",
            { className: "dsh-guard-entry-label" },
            "插件体检",
            totalBad > 0
              ? React.createElement("span", { className: "dsh-guard-badge" }, totalBad)
              : React.createElement("span", { className: "dsh-guard-badge dsh-guard-badge-ok" }, "✓"),
          )
        : React.createElement(
            "span",
            { className: "dsh-guard-entry-icon" },
            "🛡",
            totalBad > 0
              ? React.createElement("span", { className: "dsh-guard-badge" }, totalBad)
              : null,
          );

      const panel = open
        ? React.createElement(GuardPanel, {
            state: state,
            onRefresh: load,
            onClose: () => setOpen(false),
          })
        : null;

      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          "button",
          {
            type: "button",
            "data-dsh-plugin": "dsh-guard-web",
            "data-dsh-part": "entry",
            className: "dsh-guard-entry",
            "data-wide": wide ? "wide" : "rail",
            title: "插件体检" + (totalBad > 0 ? "：" + totalBad + " 个问题" : "，全部健康"),
            "aria-label": "插件体检",
            onClick: () => setOpen((v) => !v),
          },
          trigger,
        ),
        panel,
      );
    }

    /** 体检面板:portal 定位在左侧,列出每个插件 ✓/✗ 与原因 */
    function GuardPanel({ state, onRefresh, onClose }) {
      if (state.error) {
        return React.createElement(
          "div",
          { className: "dsh-guard-panel" },
          React.createElement(
            "div",
            { className: "dsh-guard-head" },
            React.createElement("span", null, "🛡️ 插件保护壳"),
            React.createElement("button", { className: "dsh-guard-close", onClick: onClose }, "✕"),
          ),
          React.createElement("div", { className: "dsh-guard-summary" }, "⚠ " + state.error),
          React.createElement(
            "div",
            { className: "dsh-guard-btns" },
            React.createElement("button", { onClick: onRefresh }, "重试"),
          ),
        );
      }

      const bad = state.plugins.filter((p) => !p.ok);
      const totalBad = bad.length + state.isolated.length;

      const rows = state.plugins.map((p) =>
        React.createElement(
          "div",
          { key: p.name, className: "dsh-guard-row" },
          React.createElement(
            "div",
            { className: "pname " + (p.ok ? "ok" : "bad") },
            (p.ok ? "✓ " : "✗ ") + p.name,
          ),
          (p.issues || []).map((iss, idx) =>
            React.createElement("div", { key: idx, className: "pissues" }, "• " + iss),
          ),
        ),
      );
      const isolatedRows = state.isolated.map((i) =>
        React.createElement(
          "div",
          { key: i.name, className: "dsh-guard-row" },
          React.createElement(
            "div",
            { className: "pname bad" },
            "⛔ " + i.name + " (已被守卫拔掉)",
          ),
          React.createElement("div", { className: "pissues" }, "• " + (i.reason || "此插件无法使用,不影响主界面")),
        ),
      );

      const watchdog = state.watchdog || {};
      const watchdogLine =
        watchdog.lastRecovery && watchdog.message
          ? "⏱ " + watchdog.message
          : null;

      return React.createElement(
        "div",
        { className: "dsh-guard-panel" },
        React.createElement(
          "div",
          { className: "dsh-guard-head" },
          React.createElement("span", null, "🛡️ 插件保护壳体检"),
          React.createElement("button", { className: "dsh-guard-close", onClick: onClose }, "✕"),
        ),
        React.createElement(
          "div",
          { className: "dsh-guard-summary" },
          (totalBad > 0 ? "🔌 " + totalBad + " 个问题 · " : "✓ 全部健康 · ") +
            (state.plugins.length - bad.length) + "/" + state.plugins.length +
            " 健康 · 更新于 " + (state.updatedAt || "—"),
        ),
        watchdogLine
          ? React.createElement("div", { className: "dsh-guard-watchdog" }, watchdogLine)
          : null,
        rows,
        isolatedRows,
        React.createElement(
          "div",
          { className: "dsh-guard-btns" },
          React.createElement("button", { onClick: onRefresh }, "刷新体检"),
        ),
      );
    }

    function apply(ctx) {
      if (seedError !== null) {
        ctx.logger?.warn?.("dsh-guard-web: react 平台模块不可用 — 面板禁用");
        return;
      }
      // 注入包内样式(手动 <style> 标签,DSW 主题变量,与 shell 一致)
      try {
        const tagId = "dsh-guard-web/guard.css";
        if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=\"" + tagId + "\"]") === null) {
          const tag = document.createElement("style");
          tag.setAttribute("data-plugin-css", tagId);
          tag.textContent = [
            ".dsh-guard-entry{width:36px;height:36px;color:var(--dsw-alias-label-secondary,#8b8b96);cursor:pointer;background:0 0;border:none;border-radius:50%;flex:none;justify-content:center;align-items:center;padding:0;transition:background-color .12s,color .12s,box-shadow .12s;display:inline-flex;position:relative}",
            ".dsh-guard-entry[data-wide=wide]{border-radius:8px;flex:auto;justify-content:flex-start;gap:8px;width:auto;min-width:0;padding:0 10px}",
            ".dsh-guard-entry:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,140,.12));color:var(--dsw-alias-label-primary,#e8e8ee)}",
            ".dsh-guard-entry:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(128,128,140,.2))}",
            ".dsh-guard-entry:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-2,#1c1c22),0 0 0 4px var(--dsw-alias-brand-primary,#5b8cff)}",
            ".dsh-guard-entry-label{white-space:nowrap;text-overflow:ellipsis;font-size:14px;line-height:20px;display:none;overflow:hidden;align-items:center;gap:6px}",
            ".dsh-guard-entry[data-wide=wide] .dsh-guard-entry-label{display:inline-flex}",
            ".dsh-guard-entry-icon{font-size:16px;line-height:1;position:relative}",
            ".dsh-guard-badge{min-width:16px;height:16px;border-radius:8px;background:#e5484d;color:#fff;font-size:11px;font-weight:600;line-height:16px;text-align:center;padding:0 4px;display:inline-block}",
            ".dsh-guard-badge-ok{background:#46a758;font-size:10px}",
            ".dsh-guard-panel{position:fixed;left:calc(var(--dsw-layout-sidebar-width,240px) + 12px);bottom:72px;z-index:9999;width:400px;max-height:70vh;overflow:auto;box-sizing:border-box;background:var(--dsw-alias-bg-layer-2,#24242c);color:var(--dsw-alias-label-primary,#f0f0f5);border:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.1));border-radius:12px;box-shadow:var(--dsw-shadow-lv3,0 8px 28px rgba(0,0,0,.4));padding:12px;font-size:13px;line-height:1.5;font-family:inherit}",
            ".dsh-guard-panel .dsh-guard-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600;margin-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.08));padding-bottom:6px}",
            ".dsh-guard-close{width:24px;height:24px;color:var(--dsw-alias-label-secondary,#8b8b96);cursor:pointer;background:0 0;border:none;border-radius:6px;font-size:13px;line-height:1}",
            ".dsh-guard-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,140,.12));color:var(--dsw-alias-label-primary,#f0f0f5)}",
            ".dsh-guard-panel .dsh-guard-summary{font-size:12px;color:var(--dsw-alias-label-secondary,#a0a0ac);margin-bottom:8px}",
            ".dsh-guard-panel .dsh-guard-watchdog{font-size:12px;color:#8fd6a0;background:rgba(70,167,88,.12);border:1px solid rgba(70,167,88,.3);border-radius:6px;padding:4px 8px;margin-bottom:8px;word-break:break-all}",
            ".dsh-guard-panel .dsh-guard-row{padding:5px 0;border-top:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.05))}",
            ".dsh-guard-panel .dsh-guard-row .pname{font-weight:600;word-break:break-all}",
            ".dsh-guard-panel .dsh-guard-row .pname.ok{color:#46a758}",
            ".dsh-guard-panel .dsh-guard-row .pname.bad{color:#ff8b7a}",
            ".dsh-guard-panel .dsh-guard-row .pissues{color:var(--dsw-alias-label-secondary,#a0a0ac);font-size:12px;padding-left:14px}",
            ".dsh-guard-panel .dsh-guard-btns{display:flex;gap:8px;margin-top:8px}",
            ".dsh-guard-panel button{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,140,.1));color:var(--dsw-alias-label-primary,#f0f0f5);border:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.15));border-radius:6px;padding:3px 12px;font-size:12px;cursor:pointer}",
            ".dsh-guard-panel button:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,140,.2))}",
          ].join("");
          document.head.appendChild(tag);
        }
      } catch (e) {
        ctx.logger?.warn?.("dsh-guard-web: 样式注入失败", e);
      }
      // 注册到 sidebar.footer.action(左侧边栏底部操作位,additive)
      ctx.slots.inject(SLOT, () => {
        try {
          return ctx.slots.register({ name: SLOT, id: "dsh-guard-web.entry", order: 90 }, (props) =>
            React.createElement(GuardEntry, props),
          );
        } catch (error) {
          // 注册契约变化或 id 重复:丢掉面板,绝不丢页面
          ctx.logger?.warn?.("dsh-guard-web: 无法挂载保护壳入口");
          ctx.logger?.warn?.(error);
          return () => {};
        }
      });
    }

    return { apply, inject, name };
  },
});
