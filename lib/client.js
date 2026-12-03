/**
 * @module @wangduo829/dsh-news/client v0.2.0
 *
 * 浏览器半:向 DSH Web GUI 官方插槽注册「资讯」入口与页面。
 *
 *   sidebar.panellist → 左侧栏入口行(图标 + 名称,order 40)
 *   main              → 主区页面(订阅源 / 条目流 / 多选 / 应用内阅读 / 简报 / 历史)
 *
 * 右栏是「阅读器 + AI 简报」双页签:点条目在右栏读正文(宿主半已抽好块),
 * 只有显式点「原文」才会打开新标签页。
 *
 * 数据全部经宿主半同源路由 api/news/* 读写(文档相对路径,兼容子路径部署)。
 * 官方 slots 不可用时回退到 DOM 注入(与 dsh-content 同款自愈挂载),保证老壳子也能用。
 *
 * 视觉沿用 dsh-content 的既有风格:--dsw-alias-* 设计令牌 + #5E6AD2 强调色,
 * 圆角 8/9999,13px 正文,分组标题 11px 大写色号。
 */

window.__ModuleLoader__.load({
  id: "@wangduo829/dsh-news",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var ReactDOMClient = require("react-dom/client");
    var jsx = require("react/jsx-runtime");

    var e = jsx.jsx;
    var ee = jsx.jsxs;
    var Frag = React.Fragment;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useMemo = React.useMemo;
    var useRef = React.useRef;
    var useCallback = React.useCallback;

    /* ============================================================
     * 常量
     * ============================================================ */

    var PANEL_ID = "dsh-news";
    var PANEL_ORDER = 40;
    var PANEL_LABEL = "资讯";
    /** 会话区标签页的排序位;dsh-context / zotero 用 30,这里排到它们后面。 */
    var TAB_ORDER = 60;

    /** 文档相对路径:DSH 用 <base href="./">,子路径部署下也能命中宿主路由。 */
    var API = {
      health: "api/news/health",
      sources: "api/news/sources",
      sourcesUpsert: "api/news/sources-upsert",
      sourcesDelete: "api/news/sources-delete",
      opmlImport: "api/news/opml-import",
      opmlExport: "api/news/opml-export",
      refresh: "api/news/refresh",
      items: "api/news/items",
      itemsUpdate: "api/news/items-update",
      article: "api/news/article",
      digest: "api/news/digest",
      digestGet: "api/news/digest-get",
      digests: "api/news/digests",
      settings: "api/news/settings",
      aiConfig: "api/news/ai-config",
    };

    /** 自动更新间隔(分钟)。1440 = 每天。 */
    var AUTO_OPTIONS = [
      { value: 0, label: "不自动更新" },
      { value: 360, label: "每 6 小时" },
      { value: 720, label: "每 12 小时" },
      { value: 1440, label: "每天" },
    ];

    var FILTERS = [
      { id: "all", label: "全部" },
      { id: "unread", label: "未读" },
      { id: "starred", label: "标星" },
    ];

    var ICON_SVG =
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z"/>' +
      '<path d="M2 5l6 4 6-4"/>' +
      "</svg>";

    /* ============================================================
     * API 层
     * ============================================================ */

    function parseResponse(res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (_err) { data = null; }
        if (!res.ok) {
          var message = (data && data.error) || ("HTTP " + res.status);
          if (data && data.detail) message += "(" + data.detail + ")";
          throw new Error(message);
        }
        if (data === null) throw new Error("服务端返回不是 JSON");
        return data;
      });
    }

    function apiGet(path) {
      return fetch(path, { headers: { accept: "application/json" } }).then(parseResponse);
    }

    function apiPost(path, body) {
      return fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then(parseResponse);
    }

    function qs(params) {
      var parts = [];
      Object.keys(params).forEach(function (key) {
        var value = params[key];
        if (value === undefined || value === null || value === "") return;
        parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
      });
      return parts.length === 0 ? "" : "?" + parts.join("&");
    }

    /* ============================================================
     * 小工具
     * ============================================================ */

    function pad2(n) { return n < 10 ? "0" + n : String(n); }

    function fmtTime(iso) {
      if (!iso) return "";
      var ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return "";
      var date = new Date(ms);
      var now = new Date();
      var sameDay = date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
      if (sameDay) return pad2(date.getHours()) + ":" + pad2(date.getMinutes());
      return (date.getMonth() + 1) + "/" + date.getDate();
    }

    function fmtDateTime(iso) {
      if (!iso) return "";
      var ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return "";
      var date = new Date(ms);
      return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
        " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
    }

    function hostOf(url) {
      try { return new URL(url).hostname.replace(/^www\./, ""); } catch (_e) { return url; }
    }

    /** 外链箭头(SVG,不用 ↗ 字符,避免字体差异)。 */
    function ExtIcon() {
      return e("svg", {
        className: "dn_extIcon", width: 10, height: 10, viewBox: "0 0 12 12", fill: "none",
        "aria-hidden": "true", focusable: "false", children: [
          e("path", { key: "a", d: "M4.4 2.2h5.4v5.4", stroke: "currentColor", strokeWidth: 1.25, strokeLinecap: "round", strokeLinejoin: "round" }),
          e("path", { key: "b", d: "M9.8 2.2 2.4 9.6", stroke: "currentColor", strokeWidth: 1.25, strokeLinecap: "round" }),
        ],
      });
    }

    /** 简报渲染失败时的兜底:显示错误信息,避免整块白屏。 */
    class DigestBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error: error };
      }
      componentDidCatch(error, info) {
        try { console.error("[dsh-news] 简报渲染失败", error, info); } catch (_err) { /* ignore */ }
      }
      render() {
        if (this.state.error) {
          return ee("div", { className: "dn_error", children: [
            e("div", { key: "t", children: "简报渲染失败(详情已打印到控制台)" }),
            e("div", { key: "m", className: "dn_errorDetail", children: String((this.state.error && this.state.error.message) || this.state.error) }),
          ]});
        }
        return this.props.children;
      }
    }

    /** 主题折叠箭头。 */
    function CaretIcon() {
      return e("svg", {
        width: 12, height: 12, viewBox: "0 0 16 16", fill: "none",
        "aria-hidden": "true", focusable: "false",
        children: e("path", { d: "M6 3.6 10.4 8 6 12.4", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }),
      });
    }

    /* ============================================================
     * 样式
     * ============================================================ */

    var CSS =
      ".dsh-news-root{display:flex;flex-direction:column;height:100%;min-height:0;width:100%;container-type:inline-size;background:var(--dsw-alias-bg-base,#fdfdfd);color:var(--dsw-alias-label-primary,#1c1e26);font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;font-size:13px;line-height:1.6;--dn-ink:var(--dsw-alias-label-primary,#18181b);--dn-ink2:var(--dsw-alias-label-secondary,#52525b);--dn-brand:var(--dsw-alias-brand-primary,#4f5ac0);--dn-hair:var(--dsw-alias-separator-primary,rgba(0,0,0,.07));--dn-serif:'Songti SC','STSong','Noto Serif CJK SC','Noto Serif SC',serif}" +
      ".dn_top{flex:none;display:flex;align-items:center;flex-wrap:wrap;row-gap:4px;min-width:0;gap:10px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#f7f8fa)}" +
      ".dn_topTitle{font-size:14px;font-weight:600;letter-spacing:.02em}" +
      ".dn_backBtn{flex:none;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#e0e3e9);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#5a5f6b);font-size:12px;cursor:pointer;transition:background .15s ease,color .15s ease}" +
      ".dn_backBtn:hover{background:var(--dsw-alias-bg-layer-2,#eef0f4);color:var(--dsw-alias-label-primary,#22252c)}" +
      ".dn_backArrow{font-size:13px;line-height:1}" +
      // 标签页模式:不再铺满整列(z-index/absolute 只留给 main 兜底),按容器正常排版
      ".dsh-news-intab{position:relative;inset:auto;z-index:auto;overflow:hidden}" +
      ".dsh-news-intab .dn_top{padding:8px 14px}" +
      ".dn_autoWrap{position:relative;display:inline-flex;align-items:center;flex:none}" +
      ".dn_auto{appearance:none;-webkit-appearance:none;height:28px;border:1px solid var(--dsw-alias-border-l1,#d7dae0);border-radius:9999px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#5a606b);font-size:12px;line-height:1;padding:0 22px 0 11px;cursor:pointer;max-width:118px;transition:border-color .15s ease,color .15s ease}" +
      ".dn_auto:hover{border-color:#5E6AD2;color:var(--dsw-alias-label-primary,#1c1e26)}" +
      ".dn_auto:focus-visible{outline:none;border-color:#5E6AD2;box-shadow:0 0 0 2px rgba(94,106,210,.18)}" +
      ".dn_autoCaret{position:absolute;right:8px;top:50%;transform:translateY(-50%);pointer-events:none;font-size:9px;line-height:1;color:var(--dsw-alias-label-tertiary,#a0a4ad)}" +
      ".dn_topMeta{font-size:11px;color:var(--dsw-alias-label-tertiary,#a0a4ad);min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_topSpacer{flex:1}" +
      ".dn_body{flex:1;display:flex;min-height:0;min-width:0;overflow-x:auto;overflow-y:hidden;--dn-list-w:320px}" +
      /* 通用按钮 */
      ".dn_btn{border:1px solid var(--dsw-alias-border-l1,#d7dae0);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1e26);cursor:pointer;border-radius:9999px;padding:4px 12px;font-size:12px;transition:background .15s ease,border-color .15s ease,color .15s ease;white-space:nowrap}" +
      ".dn_btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#eef1f5);border-color:#5E6AD2}" +
      ".dn_btn:focus-visible{outline:2px solid #5E6AD2;outline-offset:1px}" +
      ".dn_btn:disabled{opacity:.45;cursor:not-allowed}" +
      ".dn_btnPrimary{border:none;background:#5E6AD2;color:#fff}" +
      ".dn_btnPrimary:hover:not(:disabled){background:#4f5ac0;border-color:transparent}" +
      ".dn_btnGhost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#5a606b);padding:3px 8px}" +
      ".dn_btnDanger{color:#c0392b}" +
      /* 左栏 */
      ".dn_side{flex:none;width:222px;border-right:1px solid var(--dsw-alias-border-l1,#e5e7eb);display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-layer-1,#fbfbfc)}" +
      ".dn_sideScroll{flex:1;overflow-y:auto;padding:10px 10px 14px;min-height:0}" +
      ".dn_sideSec{margin-bottom:14px}" +
      ".dn_secTitle{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#a0a4ad);text-transform:uppercase;letter-spacing:.06em;margin:0 4px 6px}" +
      ".dn_statRow{display:flex;gap:6px;margin:0 2px 10px}" +
      ".dn_stat{flex:1;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-base,#fff);border-radius:8px;padding:6px 8px;cursor:pointer;text-align:left;transition:border-color .15s ease}" +
      ".dn_stat:hover{border-color:#5E6AD2}" +
      ".dn_stat[data-on]{border-color:#5E6AD2;background:rgba(94,106,210,.06)}" +
      ".dn_statNum{display:block;font-size:15px;font-weight:600;line-height:1.2}" +
      ".dn_statLabel{display:block;font-size:10px;line-height:1.3;color:var(--dsw-alias-label-tertiary,#a0a4ad);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".dn_chips{display:flex;flex-wrap:wrap;gap:4px;margin:0 2px}" +
      ".dn_chip{border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#5a606b);border-radius:9999px;padding:1px 9px;font-size:11px;cursor:pointer}" +
      ".dn_chip[data-on]{border-color:#5E6AD2;color:#4f5ac0;background:rgba(94,106,210,.08)}" +
      ".dn_srcList{display:flex;flex-direction:column;gap:2px;margin:0 2px}" +
      ".dn_src{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:8px;cursor:pointer;border:1px solid transparent}" +
      ".dn_src:hover{background:var(--dsw-specific-sidebar-nav-item-hover,rgba(0,0,0,.04))}" +
      ".dn_src[data-on]{background:var(--dsw-specific-sidebar-nav-item-active,rgba(94,106,210,.09));border-color:rgba(94,106,210,.35)}" +
      ".dn_src[data-off] .dn_srcName{color:var(--dsw-alias-label-tertiary,#a0a4ad)}" +
      ".dn_dot{flex:none;width:6px;height:6px;border-radius:9999px;background:#9ca3af}" +
      ".dn_dot[data-status=ok]{background:#27ae60}" +
      ".dn_dot[data-status=error]{background:#e74c3c}" +
      ".dn_dot[data-status=new]{background:#5E6AD2}" +
      ".dn_srcBody{flex:1;min-width:0}" +
      ".dn_srcName{display:block;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_srcSub{display:block;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#a0a4ad);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_srcCount{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,#a0a4ad);font-variant-numeric:tabular-nums}" +
      ".dn_srcTools{flex:none;display:none;gap:2px}" +
      ".dn_src:hover .dn_srcTools{display:flex}" +
      ".dn_iconBtn{border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#a0a4ad);cursor:pointer;border-radius:6px;padding:1px 4px;font-size:12px;line-height:1.4}" +
      ".dn_iconBtn:hover{background:var(--dsw-alias-interactive-bg-hover,#eef1f5);color:var(--dsw-alias-label-primary,#1c1e26)}" +
      ".dn_sideFoot{flex:none;display:flex;flex-wrap:wrap;gap:4px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb)}" +
      /* 中栏 */
      ".dn_main{flex:1 1 0;display:flex;flex-direction:column;min-width:280px;min-height:0}" +
      ".dn_body[data-right=none] .dn_stream .dn_card{max-width:760px;margin-left:auto;margin-right:auto}" +
      ".dn_body:not([data-right=none]) .dn_main{flex:0 0 var(--dn-list-w);width:var(--dn-list-w);min-width:240px;max-width:640px}" +
      ".dn_split{flex:0 0 10px;cursor:col-resize;position:relative;background:transparent;touch-action:none}" +
      ".dn_split::after{content:'';position:absolute;top:0;bottom:0;left:50%;transform:translateX(-50%);width:2px;border-radius:2px;background:var(--dsw-alias-border-l1,#d7dae0);transition:background .15s ease,width .15s ease}" +
      ".dn_split:hover::after,.dn_split:focus-visible::after,.dn_split[data-dragging]::after{background:#5E6AD2;width:3px}" +
      ".dn_split:focus-visible{outline:none}" +
      ".dn_toolbar{flex:none;display:flex;align-items:center;gap:6px;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);flex-wrap:wrap}" +
      ".dn_tabs{display:flex;gap:2px;background:var(--dsw-specific-sidebar-nav-item-hover,rgba(0,0,0,.04));border-radius:9999px;padding:2px}" +
      ".dn_tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#5a606b);cursor:pointer;border-radius:9999px;padding:3px 11px;font-size:12px}" +
      ".dn_tab[data-on]{background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1e26);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.06)}" +
      ".dn_search{flex:1;min-width:120px;max-width:260px;border:1px solid var(--dsw-alias-border-l1,#d7dae0);border-radius:9999px;padding:4px 12px;font-size:12px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1e26)}" +
      ".dn_search:focus{outline:none;border-color:#5E6AD2;box-shadow:inset 0 0 0 1px #5E6AD2}" +
      ".dn_selInfo{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#a0a4ad)}" +
      ".dn_stream{flex:1;overflow-y:auto;padding:8px 14px 20px;min-height:0}" +
      ".dn_card{border:1px solid var(--dsw-alias-border-l1,#e8eaee);border-radius:10px;padding:9px 11px;margin-bottom:7px;background:var(--dsw-alias-bg-base,#fff);display:flex;gap:9px;transition:border-color .15s ease,box-shadow .15s ease}" +
      ".dn_card:hover{border-color:#c9cdf0;box-shadow:0 1px 3px rgba(30,32,40,.06)}" +
      ".dn_card[data-selected]{border-color:#5E6AD2;background:rgba(94,106,210,.04)}" +
      ".dn_card[data-read] .dn_cardTitle{color:var(--dsw-alias-label-secondary,#6b7280);font-weight:500}" +
      ".dn_card[data-active]{border-color:#5E6AD2;background:rgba(94,106,210,.05);box-shadow:inset 0 0 0 1px rgba(94,106,210,.35)}" +
      ".dn_check{flex:none;margin-top:3px;width:14px;height:14px;accent-color:#5E6AD2;cursor:pointer}" +
      ".dn_cardBody{flex:1;min-width:0}" +
      ".dn_cardHead{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,#a0a4ad);margin-bottom:1px}" +
      ".dn_cardSource{color:#4f5ac0}" +
      ".dn_cardBody2{display:flex;align-items:flex-start;gap:6px}" +
      ".dn_cardTitle{display:block;width:100%;box-sizing:border-box;padding:0;border:none;background:none;font-family:inherit;text-align:left;font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,#1c1e26);line-height:1.45;cursor:pointer}" +
      ".dn_cardTitle:hover{color:#4f5ac0;text-decoration:underline}" +
      ".dn_cardTitle:focus-visible{outline:2px solid #5E6AD2;outline-offset:2px;border-radius:4px}" +
      ".dn_summary{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}" +
      ".dn_cardActions{display:flex;gap:2px;align-items:center;flex:none}" +
      ".dn_starOn{color:#f59e0b}" +
      ".dn_empty{padding:40px 20px;text-align:center;color:var(--dsw-alias-label-tertiary,#a0a4ad);font-size:12.5px;line-height:2}" +
      ".dn_emptyBig{font-size:15px;color:var(--dsw-alias-label-secondary,#5a606b);margin-bottom:6px}" +
      ".dn_error{border:1px solid rgba(231,76,60,.4);background:rgba(231,76,60,.07);color:#a53225;border-radius:8px;padding:7px 10px;margin:8px 14px;font-size:12px}" +
      ".dn_errorDetail{display:block;color:#8a4a42;font-size:11px;margin-top:2px;word-break:break-all}" +
      /* 右栏:AI 简报(内容列,760px 上限,亮/暗主题都走设计令牌) */
      ".dn_digestCol{--dn-ink:var(--dsw-alias-label-primary,#18181b);--dn-ink2:var(--dsw-alias-label-secondary,#52525b);--dn-ink3:var(--dsw-alias-label-tertiary,#8b8d98);--dn-brand:var(--dsw-alias-brand-primary,#4f5ac0);--dn-line:var(--dsw-alias-border-l1,#e4e4e7);--dn-line2:var(--dsw-alias-border-l2,#d4d4d8);--dn-hair:var(--dsw-alias-separator-primary,rgba(0,0,0,.07));--dn-card:var(--dsw-alias-bg-base,#fafafa);max-width:620px;margin:0 auto;color:var(--dn-ink);font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif}" +
      ".dn_rightBody[data-pane=digest]{padding:28px 36px 48px}" +
      /* 编辑式标题:衬线、大字、紧字距 */
      ".dn_digestCol .dn_digestName{font-family:'Songti SC','STSong','Noto Serif CJK SC','Noto Serif SC',serif;font-size:26px;font-weight:600;line-height:1.42;letter-spacing:.005em;margin:0 0 12px;color:var(--dn-ink);text-wrap:balance}" +
      ".dn_digestCol .dn_digestMeta{display:flex;flex-wrap:wrap;align-items:center;gap:0 8px;font-size:12px;line-height:1.6;color:var(--dn-ink2);margin:0 0 28px;font-variant-numeric:tabular-nums}" +
      ".dn_digestCol .dn_metaDot{color:var(--dn-line2)}" +
      /* 正文:16px 级、2.0 行高、约 36 字/行 */
      ".dn_digestCol .dn_brief{font-size:15.5px;line-height:2;margin:0 0 36px;color:var(--dn-ink);letter-spacing:.012em;white-space:pre-wrap;text-wrap:pretty}" +
      /* 引用:纯上标数字,无框无底 */
      ".dn_digestCol .dn_ref{display:inline;padding:0 1px;margin:0 0 0 2px;border:none;background:none;color:var(--dn-brand);font-family:inherit;font-size:10.5px;font-weight:600;line-height:1;vertical-align:5px;font-variant-numeric:tabular-nums;cursor:pointer;transition:color .15s ease}" +
      ".dn_digestCol .dn_ref:hover{text-decoration:underline;text-underline-offset:2px}" +
      ".dn_digestCol .dn_ref:focus-visible{outline:2px solid var(--dn-brand);outline-offset:2px;border-radius:2px}" +
      ".dn_digestCol .dn_sec{margin:0 0 36px}" +
      ".dn_digestCol .dn_sec:last-child{margin-bottom:8px}" +
      ".dn_digestCol .dn_secHead{display:flex;align-items:baseline;gap:10px;margin:0 0 14px}" +
      ".dn_digestCol .dn_secTitle{font-size:12px;font-weight:600;letter-spacing:.1em;margin:0;color:var(--dn-ink2)}" +
      ".dn_digestCol .dn_secCount{font-size:11px;color:var(--dn-ink2);opacity:.75;font-variant-numeric:tabular-nums}" +
      /* 主题:无卡片,靠细分隔线和留白分组 */
      ".dn_digestCol .dn_topicList{display:flex;flex-direction:column}" +
      ".dn_digestCol .dn_topic{border:none;border-top:1px solid var(--dn-hair);border-radius:0;background:none;padding:16px 0}" +
      ".dn_digestCol .dn_topic:first-child{border-top:none;padding-top:0}" +
      ".dn_digestCol .dn_topicHead{display:flex;align-items:center;gap:10px;cursor:pointer;list-style:none;outline:none}" +
      ".dn_digestCol .dn_topicHead::-webkit-details-marker{display:none}" +
      ".dn_digestCol .dn_topicHead:focus-visible{outline:2px solid var(--dn-brand);outline-offset:3px;border-radius:4px}" +
      ".dn_digestCol .dn_topicCaret{flex:none;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dn-ink2);transition:transform .18s ease}" +
      ".dn_digestCol .dn_topic[open] .dn_topicCaret{transform:rotate(90deg)}" +
      ".dn_digestCol .dn_topicName{font-size:15px;font-weight:600;line-height:1.6;color:var(--dn-ink)}" +
      ".dn_digestCol .dn_topicCount{margin-left:auto;font-size:12px;color:var(--dn-ink2);font-variant-numeric:tabular-nums}" +
      ".dn_digestCol .dn_topicSum{font-size:14px;line-height:1.95;color:var(--dn-ink2);margin:8px 0 0;max-width:40em;white-space:pre-wrap;text-wrap:pretty}" +
      ".dn_digestCol .dn_topicItems{display:flex;flex-direction:column;gap:2px;margin-top:10px;padding-left:24px}" +
      ".dn_digestCol .dn_topicItem{display:flex;align-items:flex-start;gap:12px;padding:5px 0}" +
      ".dn_digestCol .dn_topicItemMain{flex:1;min-width:0;padding:0;border:none;background:none;font-family:inherit;font-size:13px;line-height:1.8;text-align:left;color:var(--dn-ink2);cursor:pointer;transition:color .15s ease}" +
      ".dn_digestCol .dn_topicItemMain:hover{color:var(--dn-brand)}" +
      ".dn_digestCol .dn_topicExt{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:20px;color:var(--dn-ink2);opacity:.55;text-decoration:none;transition:opacity .15s ease,color .15s ease}" +
      ".dn_digestCol .dn_topicExt:hover{color:var(--dn-brand);opacity:1}" +
      /* 逐条要点:序号 + 细分隔线 */
      ".dn_digestCol .dn_row{display:flex;gap:16px;padding:16px 0;border-top:1px solid var(--dn-hair)}" +
      ".dn_digestCol .dn_row:first-child{border-top:none;padding-top:0}" +
      ".dn_digestCol .dn_rowIdx{flex:none;width:20px;padding-top:4px;font-size:12px;line-height:1.7;text-align:right;color:var(--dn-ink2);opacity:.8;font-variant-numeric:tabular-nums}" +
      ".dn_digestCol .dn_row[data-imp='5'] .dn_rowIdx{color:var(--dn-brand);opacity:1;font-weight:600}" +
      ".dn_digestCol .dn_rowBody{flex:1;min-width:0}" +
      ".dn_digestCol .dn_rowMain{display:block;width:100%;box-sizing:border-box;padding:0;border:none;background:none;font-family:inherit;font-size:15px;line-height:1.75;text-align:left;color:var(--dn-ink);cursor:pointer;transition:color .15s ease}" +
      ".dn_digestCol .dn_rowMain:hover{color:var(--dn-brand)}" +
      ".dn_digestCol .dn_rowMain:focus-visible{outline:2px solid var(--dn-brand);outline-offset:2px;border-radius:3px}" +
      ".dn_digestCol .dn_rowMeta{display:flex;align-items:baseline;gap:10px;margin-top:6px;min-width:0}" +
      ".dn_digestCol .dn_rowTitle{flex:1;min-width:0;font-size:12px;line-height:1.6;color:var(--dn-ink2);opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_digestCol .dn_rowSrc{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dn-ink2);text-decoration:none;opacity:.75;transition:opacity .15s ease,color .15s ease}" +
      ".dn_digestCol .dn_rowSrc:hover{color:var(--dn-brand);opacity:1}" +
      ".dn_digestCol .dn_rowSrcName{max-width:12em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_digestCol .dn_rowDup{margin-left:8px;font-size:11px;line-height:1.6;color:var(--dn-ink2);opacity:.65;white-space:nowrap}" +
      ".dn_digestCol .dn_extIcon{display:block;flex:none}" +
      ".dn_dupTag{font-size:10px;color:#b45309;background:rgba(245,158,11,.12);border-radius:4px;padding:0 4px;margin-left:4px}" +
      /* 历史简报 */
      ".dn_digestCol .dn_histHead{margin:44px 0 8px}" +
      ".dn_digestCol .dn_histList{display:flex;flex-direction:column;border-top:1px solid var(--dn-hair)}" +
      ".dn_digestCol .dn_histItem{display:flex;flex-direction:column;gap:3px;padding:12px 12px;border:none;border-bottom:1px solid var(--dn-hair);border-radius:0;background:none;cursor:pointer;text-align:left;transition:background .15s ease}" +
      ".dn_digestCol .dn_histItem:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.035))}" +
      ".dn_digestCol .dn_histItem[data-on]{background:color-mix(in srgb,var(--dn-brand) 5%,transparent)}" +
      ".dn_digestCol .dn_histItem[data-on] .dn_histTitle{color:var(--dn-brand)}" +
      ".dn_digestCol .dn_histTitle{display:block;font-size:14px;line-height:1.6;color:var(--dn-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".dn_digestCol .dn_histSub{display:block;font-size:12px;line-height:1.5;color:var(--dn-ink2);opacity:.8}" +
      "@media (prefers-reduced-motion: reduce){.dn_digestCol *{transition:none!important}}" +
      ".dn_spin{display:inline-block;width:9px;height:9px;border:1.5px solid #c9cdf0;border-top-color:#5E6AD2;border-radius:9999px;animation:dn_spin .8s linear infinite;margin-right:5px;vertical-align:-1px}" +
      "@keyframes dn_spin{to{transform:rotate(360deg)}}" +
      /* 右栏:阅读器 / AI 简报 */
      ".dn_right{flex:1 1 auto;min-width:420px;max-width:none;border-left:1px solid var(--dsw-alias-border-l1,#e5e7eb);display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-layer-1,#fbfbfc)}" +
      ".dn_rightHead{flex:none;display:flex;align-items:center;gap:6px;padding:7px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}" +
      ".dn_rightTabs{display:flex;gap:2px;background:var(--dsw-specific-sidebar-nav-item-hover,rgba(0,0,0,.04));border-radius:9999px;padding:2px}" +
      ".dn_rightBody{flex:1;overflow-y:auto;padding:12px 14px 24px;min-height:0}" +
      ".dn_rightBody[data-pane=read]{padding:28px 36px 48px}" +
      ".dn_rightBody[data-pane=read] .dn_reader{max-width:620px;margin:0 auto}" +
      ".dn_reader{display:flex;flex-direction:column;min-height:0}" +
      ".dn_readerBar{position:sticky;top:-28px;z-index:2;display:flex;align-items:center;gap:2px;padding:0 0 12px;margin-bottom:16px;background:var(--dsw-alias-bg-layer-1,#fbfbfc);border-bottom:1px solid var(--dn-hair)}" +
      ".dn_readerBar .dn_btn{border-color:transparent;background:transparent;padding:2px 7px;font-size:12px;color:var(--dn-ink2);border-radius:5px}" +
      ".dn_readerBar .dn_tag{height:auto;padding:0 2px;background:none;font-size:12px;color:var(--dn-ink2)}" +
      ".dn_readerBar .dn_btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dn-ink)}" +
      ".dn_readerBack{display:inline-flex;align-items:center;gap:6px;border:none;background:none;padding:2px 7px;margin-right:4px;border-radius:5px;font-family:inherit;font-size:12.5px;color:var(--dn-ink2);cursor:pointer;transition:background .15s ease,color .15s ease}" +
      ".dn_readerBack:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dn-ink)}" +
      ".dn_readerBack:focus-visible{outline:2px solid var(--dn-brand);outline-offset:2px}" +
      ".dn_tag{display:inline-flex;align-items:center;height:19px;border-radius:9999px;padding:0 8px;font-size:10.5px;white-space:nowrap}" +
      ".dn_tagTtl{color:var(--dsw-alias-label-secondary,#5a606b);background:rgba(0,0,0,.055)}" +
      ".dn_tagStar{color:#b45309;background:rgba(245,158,11,.16)}" +
      ".dn_tagAi{color:#4f5ac0;background:rgba(94,106,210,.13)}" +
      ".dn_readerTitle{font-family:var(--dn-serif);font-size:24px;font-weight:600;line-height:1.5;letter-spacing:.004em;margin:2px 0 10px;color:var(--dn-ink);word-break:break-word}" +
      ".dn_readerMeta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:var(--dn-ink2);margin-bottom:14px}" +
      ".dn_readerMeta a{color:var(--dn-brand);text-decoration:none}" +
      ".dn_readerMeta a:hover{text-decoration:underline}" +
      ".dn_article{font-size:15.5px;line-height:2;color:var(--dn-ink);max-width:620px;letter-spacing:.008em}" +
      ".dn_article p{margin:0 0 10px;word-break:break-word;overflow-wrap:anywhere}" +
      ".dn_article .dn_h2{font-family:var(--dn-serif);font-size:19px;font-weight:600;line-height:1.5;margin:22px 0 8px;color:var(--dn-ink)}" +
      ".dn_article .dn_h3{font-family:var(--dn-serif);font-size:16.5px;font-weight:600;line-height:1.55;margin:18px 0 6px;color:var(--dn-ink)}" +
      ".dn_article .dn_li{position:relative;padding-left:14px;margin:0 0 6px;word-break:break-word}" +
      ".dn_article .dn_li::before{content:'·';position:absolute;left:2px;top:0;color:#5E6AD2;font-weight:700}" +
      ".dn_article .dn_quote{margin:10px 0;padding:6px 12px;border-left:3px solid #c9cdf0;background:rgba(94,106,210,.05);border-radius:0 6px 6px 0;color:var(--dsw-alias-label-secondary,#4b5160);font-size:13px}" +
      ".dn_article .dn_pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.6;background:rgba(0,0,0,.045);padding:8px 10px;border-radius:8px;overflow-x:auto;white-space:pre-wrap;word-break:break-word;margin:10px 0}" +
      ".dn_article img{display:block;max-width:100%;height:auto;border-radius:8px;margin:12px 0;background:rgba(0,0,0,.03)}" +
      ".dn_readerFoot{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:22px;padding-top:12px;border-top:1px solid var(--dn-hair);font-size:11.5px;color:var(--dn-ink2);opacity:.85}" +
      ".dn_digestCol .dn_digestAuto{display:flex;align-items:center;gap:8px;margin:0 0 26px;padding:0 0 14px;border-bottom:1px solid var(--dn-hair);font-size:12px;color:var(--dn-ink2)}" +
      ".dn_digestCol .dn_digestAutoLabel{white-space:nowrap;flex:none;letter-spacing:.01em}" +
      ".dn_digestCol .dn_time{height:24px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--dn-ink);font-family:inherit;font-size:12px;padding:0 4px;cursor:pointer;font-variant-numeric:tabular-nums}" +
      ".dn_digestCol .dn_time:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}" +
      ".dn_digestCol .dn_time:focus{outline:none;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dn-ink)}" +
      ".dn_digestCol .dn_digestAuto .dn_btn{padding:1px 8px;font-size:11px;border-color:transparent;background:transparent;color:var(--dn-ink3)}" +
      ".dn_digestCol .dn_digestAuto .dn_btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dn-ink)}" +
      ".dn_readerEmpty{padding:44px 18px;text-align:center;color:var(--dsw-alias-label-tertiary,#a0a4ad);font-size:12.5px;line-height:2}" +
      ".dn_fallbackText{margin:8px 0 0;font-size:12.5px;line-height:1.85;color:var(--dsw-alias-label-secondary,#5a606b);white-space:pre-wrap}" +
      ".dn_warn{border:1px solid rgba(245,158,11,.4);background:rgba(245,158,11,.08);color:#8a5a00;border-radius:8px;padding:6px 9px;margin:0 0 10px;font-size:11px;line-height:1.65}" +
      ".dn_skel{display:flex;flex-direction:column;gap:9px;padding:6px 0}" +
      "@container (max-width:1120px){.dn_side{width:190px}.dn_right{min-width:400px}}" +
      "@container (max-width:960px){.dn_side{width:168px}.dn_right{min-width:380px}.dn_readerTitle{font-size:16px}}" +
      "@container (max-width:820px){.dn_side{display:none}.dn_right{min-width:360px}.dn_topAI{display:none}.dn_rightBody[data-pane=digest]{padding:18px 20px 30px}.dn_rightBody[data-pane=read]{padding:20px 20px 36px}}" +
      "@container (max-width:700px){.dn_right{min-width:300px}.dn_rightBody[data-pane=digest]{padding:16px 16px 26px}.dn_rightBody[data-pane=read]{padding:18px 16px 30px}.dn_digestCol .dn_digestName{font-size:22px}}" +
      ".dn_skelLine{height:11px;border-radius:6px;background:linear-gradient(90deg,rgba(0,0,0,.05),rgba(0,0,0,.1),rgba(0,0,0,.05));background-size:200% 100%;animation:dn_skel 1.2s ease-in-out infinite}" +
      "@keyframes dn_skel{0%{background-position:200% 0}100%{background-position:-200% 0}}" +
      /* 弹层 */
      ".dn_modalBack{position:fixed;inset:0;background:rgba(20,22,30,.42);display:flex;align-items:center;justify-content:center;z-index:4000}" +
      ".dn_modal{width:min(520px,92vw);max-height:82vh;overflow:auto;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1e26);border-radius:12px;box-shadow:0 18px 48px rgba(0,0,0,.24);padding:16px 18px}" +
      ".dn_modalTitle{margin:0 0 12px;font-size:14px;font-weight:600}" +
      ".dn_checkField{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#5a606b);margin:2px 0 4px}" +
      ".dn_checkField input{width:14px;height:14px;accent-color:#5E6AD2}" +
      ".dn_field{display:block;margin-bottom:9px}" +
      ".dn_fieldLabel{display:block;font-size:11px;color:var(--dsw-alias-label-secondary,#5a606b);margin-bottom:3px}" +
      ".dn_input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,#d7dae0);border-radius:8px;padding:6px 10px;font-size:12.5px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1e26)}" +
      ".dn_input:focus{outline:none;border-color:#5E6AD2;box-shadow:inset 0 0 0 1px #5E6AD2}" +
      ".dn_textarea{min-height:120px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;resize:vertical}" +
      ".dn_modalFoot{display:flex;justify-content:flex-end;gap:6px;margin-top:12px}" +
      ".dn_hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#a0a4ad);margin:0 0 10px;line-height:1.7}" +
      ".dn_toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(16px);background:rgba(28,30,38,.94);color:#fff;padding:8px 16px;border-radius:8px;font-size:12.5px;opacity:0;transition:all .25s ease;z-index:5000;pointer-events:none;max-width:70vw}" +
      ".dn_toast[data-show]{opacity:1;transform:translateX(-50%) translateY(0)}" +
      ".dn_toast[data-tone=error]{background:rgba(192,57,43,.95)}" +
      /* DOM 回退挂载层 */
      // 回退模式下覆盖层默认隐藏,只有 <html data-dsh-news-active> 时才铺开
      "[data-dsh-news-view]{position:absolute;inset:0;display:none;flex-direction:column;z-index:60;background:var(--dsw-alias-bg-base,#fdfdfd)}" +
      "html[data-dsh-news-active] [data-dsh-news-view]{display:flex}" +
      "[data-dsh-news-page]{position:static;inset:auto;z-index:auto;display:flex;flex-direction:column;" +
      "flex:1 1 auto;min-width:0;min-height:0;width:100%;height:100%;overflow:hidden;" +
      "background:var(--dsw-alias-bg-base,#fdfdfd)}" +
      ".dn_legacyEntry{width:100%;display:flex;align-items:center;gap:8px;height:32px;padding:0 12px;border:none;background:transparent;border-radius:8px;cursor:pointer;font-size:14px;color:var(--dsw-alias-label-primary,#1c1e26);text-align:left}" +
      ".dn_legacyEntry:hover{background:var(--dsw-specific-sidebar-nav-item-hover,rgba(0,0,0,.04))}" +
      ".dn_legacyEntry[data-active]{background:var(--dsw-specific-sidebar-nav-item-active,rgba(0,0,0,.06));font-weight:600}";

    function injectCss() {
      if (typeof document === "undefined") return;
      var tagId = "@wangduo829/dsh-news/style";
      if (document.querySelector('style[data-plugin-css="' + tagId + '"]')) return;
      var tag = document.createElement("style");
      tag.dataset.pluginCss = tagId;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    /* ============================================================
     * 应用状态(一个页面一个 store,尽量少的状态)
     * ============================================================ */

    function useNewsData() {
      var _health = useState(null); var health = _health[0]; var setHealth = _health[1];
      var _sources = useState([]); var sources = _sources[0]; var setSources = _sources[1];
      var _cats = useState([]); var categories = _cats[0]; var setCategories = _cats[1];
      var _items = useState([]); var items = _items[0]; var setItems = _items[1];
      var _stats = useState({ all: 0, unread: 0, starred: 0 }); var stats = _stats[0]; var setStats = _stats[1];
      var _loading = useState(true); var loading = _loading[0]; var setLoading = _loading[1];
      var _error = useState(""); var error = _error[0]; var setError = _error[1];
      var _total = useState(0); var total = _total[0]; var setTotal = _total[1];

      var _filter = useState("all"); var filter = _filter[0]; var setFilter = _filter[1];
      var _sourceId = useState(""); var sourceId = _sourceId[0]; var setSourceId = _sourceId[1];
      var _category = useState(""); var category = _category[0]; var setCategory = _category[1];
      var _query = useState(""); var query = _query[0]; var setQuery = _query[1];

      var loadSources = useCallback(function () {
        return apiGet(API.sources).then(function (data) {
          setSources(data.sources || []);
          setCategories(data.categories || []);
          return data;
        });
      }, []);

      var loadItems = useCallback(function (override) {
        var opts = override || {};
        var nextFilter = opts.filter !== undefined ? opts.filter : filter;
        var nextSource = opts.sourceId !== undefined ? opts.sourceId : sourceId;
        var nextCategory = opts.category !== undefined ? opts.category : category;
        var nextQuery = opts.query !== undefined ? opts.query : query;
        setLoading(true);
        return apiGet(API.items + qs({
          filter: nextFilter,
          sourceId: nextSource,
          category: nextCategory,
          q: nextQuery,
          limit: 200,
        })).then(function (data) {
          setItems(data.items || []);
          setTotal(data.total || 0);
          if (data.stats) setStats(data.stats);
          setError("");
          return data;
        }).catch(function (err) {
          setError(err.message || String(err));
        }).then(function (data) {
          setLoading(false);
          return data;
        });
      }, [filter, sourceId, category, query]);

      var reloadAll = useCallback(function () {
        return Promise.all([
          loadSources().catch(function () {}),
          loadItems().catch(function () {}),
          apiGet(API.health).then(setHealth).catch(function () {}),
        ]);
      }, [loadSources, loadItems]);

      useEffect(function () {
        reloadAll();
        // 首次进入拉一次;后续靠用户操作触发
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      return {
        health: health, setHealth: setHealth,
        sources: sources, categories: categories,
        items: items, stats: stats, total: total, loading: loading, error: error, setError: setError,
        filter: filter, setFilter: setFilter,
        sourceId: sourceId, setSourceId: setSourceId,
        category: category, setCategory: setCategory,
        query: query, setQuery: setQuery,
        loadSources: loadSources, loadItems: loadItems, reloadAll: reloadAll,
      };
    }

    /* ============================================================
     * 子组件
     * ============================================================ */

    function Toast(props) {
      return e("div", { className: "dn_toast", "data-show": props.show ? "" : undefined, "data-tone": props.tone || "info", role: "status", children: props.text });
    }

    function StatBox(props) {
      return ee("button", {
        type: "button",
        className: "dn_stat",
        "data-on": props.active ? "" : undefined,
        onClick: props.onClick,
        title: props.title || props.label,
        children: [
          e("span", { className: "dn_statNum", children: props.value }),
          e("span", { className: "dn_statLabel", children: props.label }),
        ],
      });
    }

    function SourceRow(props) {
      var source = props.source;
      var status = source.lastStatus || "new";
      var category = source.category || "未分类";
      var subtitle = status === "error"
        ? (source.lastError || "抓取失败")
        : category + (source.lastOkAt ? " · 上次成功 " + fmtTime(source.lastOkAt) : " · 尚未抓取");
      return ee("div", {
        className: "dn_src",
        "data-on": props.active ? "" : undefined,
        "data-off": source.enabled === false ? "" : undefined,
        onClick: props.onSelect,
        title: source.url,
        role: "button",
        tabIndex: 0,
        onKeyDown: function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); props.onSelect(); } },
        children: [
          e("span", { className: "dn_dot", "data-status": status }),
          ee("span", { className: "dn_srcBody", children: [
            e("span", { className: "dn_srcName", children: source.name }),
            e("span", { className: "dn_srcSub", children: subtitle }),
          ]}),
          props.active ? null : e("span", { className: "dn_srcCount", children: source.unread > 0 ? source.unread : "" }),
          ee("span", { className: "dn_srcTools", children: [
            e("button", {
              type: "button",
              className: "dn_iconBtn",
              title: "编辑源 / 改分类",
              "aria-label": "编辑订阅源",
              onClick: function (ev) { ev.stopPropagation(); props.onEdit(); },
              children: "✎",
            }),
            e("button", {
              type: "button",
              className: "dn_iconBtn",
              title: source.enabled === false ? "启用" : "停用",
              "aria-label": source.enabled === false ? "启用该订阅源" : "停用该订阅源",
              onClick: function (ev) { ev.stopPropagation(); props.onToggle(); },
              children: source.enabled === false ? "○" : "●",
            }),
            e("button", {
              type: "button",
              className: "dn_iconBtn",
              title: "刷新该源",
              "aria-label": "刷新该订阅源",
              onClick: function (ev) { ev.stopPropagation(); props.onRefresh(); },
              children: "↻",
            }),
            e("button", {
              type: "button",
              className: "dn_iconBtn dn_btnDanger",
              title: "删除该源",
              "aria-label": "删除该订阅源",
              onClick: function (ev) { ev.stopPropagation(); props.onDelete(); },
              children: "✕",
            }),
          ]}),
        ],
      });
    }

    /**
     * 条目卡:整卡可点 = 在右栏打开阅读器(不再跳原网页)。
     * 勾选 / 标星 / 已读按钮各自 stopPropagation,避免误触打开。
     */
    function ItemCard(props) {
      var item = props.item;
      var aiConsumed = Boolean(item.aiAt) || item.retention === "ai";
      return ee("div", {
        className: "dn_card",
        "data-selected": props.selected ? "" : undefined,
        "data-read": item.read ? "" : undefined,
        "data-active": props.active ? "" : undefined,
        onClick: props.onOpen,
        title: item.link || "",
        children: [
          e("input", {
            type: "checkbox",
            className: "dn_check",
            checked: props.selected,
            "aria-label": "选择资讯:" + item.title,
            onClick: function (ev) { ev.stopPropagation(); },
            onChange: props.onToggleSelect,
          }),
          ee("div", { className: "dn_cardBody", children: [
            ee("div", { className: "dn_cardHead", children: [
              e("span", { className: "dn_cardSource", children: item.sourceName }),
              e("span", { children: "·" }),
              e("span", { children: fmtTime(item.publishedAt) }),
              aiConsumed ? e("span", { className: "dn_dupTag", children: "AI" }) : null,
              item.duplicateHint ? e("span", { className: "dn_dupTag", children: item.duplicateHint }) : null,
            ]}),
            e("span", {
              className: "dn_cardTitle",
              role: "button",
              tabIndex: 0,
              onKeyDown: function (ev) {
                if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); props.onOpen(); }
              },
              children: item.title,
            }),
            item.summary ? e("div", { className: "dn_summary", children: item.summary }) : null,
          ]}),
          ee("div", { className: "dn_cardActions", children: [
            e("button", {
              type: "button",
              className: "dn_iconBtn" + (item.starred ? " dn_starOn" : ""),
              title: item.starred ? "取消标星" : "标星",
              "aria-label": item.starred ? "取消标星" : "标星",
              onClick: function (ev) { ev.stopPropagation(); props.onToggleStar(); },
              children: item.starred ? "★" : "☆",
            }),
            e("button", {
              type: "button",
              className: "dn_iconBtn",
              title: item.read ? "标记未读" : "标记已读",
              "aria-label": item.read ? "标记为未读" : "标记为已读",
              onClick: function (ev) { ev.stopPropagation(); props.onToggleRead(); },
              children: item.read ? "◌" : "✓",
            }),
          ]}),
        ],
      });
    }

    /** 保留策略徽标:收藏 / AI 消费 / 按 7 天到期。 */
    function retentionBadge(item) {
      var mode = item.retention || (item.starred === true ? "starred" : (item.aiAt ? "ai" : "ttl"));
      if (mode === "starred") return { label: "已收藏 · 长期保留", cls: "dn_tagStar" };
      if (mode === "ai") return { label: "AI 已消费 · 长期保留", cls: "dn_tagAi" };
      var until = item.expiresAt ? Date.parse(item.expiresAt) : 0;
      if (!until) return { label: "保留 7 天", cls: "dn_tagTtl" };
      var days = Math.ceil((until - Date.now()) / 86400000);
      return { label: days > 0 ? "剩 " + days + " 天" : "即将清理", cls: "dn_tagTtl" };
    }

    /** 结构化正文块 → React 元素(服务端已抽好块,这里不注入任何 HTML)。 */
    function ArticleBody(props) {
      var blocks = props.blocks || [];
      if (blocks.length === 0) return e("div", { className: "dn_hint", children: "这条没有可读正文,点「原文」查看。" });
      return e("div", { className: "dn_article", children: blocks.map(function (block, index) {
        var key = "b" + index;
        if (block.type === "h2") return e("div", { key: key, className: "dn_h2", children: block.text });
        if (block.type === "h3") return e("div", { key: key, className: "dn_h3", children: block.text });
        if (block.type === "li") return e("div", { key: key, className: "dn_li", children: block.text });
        if (block.type === "quote") return e("div", { key: key, className: "dn_quote", children: block.text });
        if (block.type === "pre") return e("pre", { key: key, className: "dn_pre", children: block.text });
        if (block.type === "img") {
          return e("img", {
            key: key,
            src: block.src,
            alt: block.alt || "",
            loading: "lazy",
            referrerPolicy: "no-referrer",
            onError: function (ev) { ev.currentTarget.style.display = "none"; },
          });
        }
        return e("p", { key: key, children: block.text });
      })});
    }

    /**
     * 右栏阅读器。
     *
     * 正文由宿主半 /api/news/article 抓取并抽取成块,这里只负责渲染:
     * 失败时退回订阅摘要,绝不自动打开原网页(只有「原文」按钮会)。
     */
    function Reader(props) {
      var item = props.item;
      if (!item) {
        return ee("div", { className: "dn_readerEmpty", children: [
          e("div", { key: "t", className: "dn_emptyBig", children: "选一条资讯开始阅读" }),
          e("div", { key: "d1", children: "点中间列表里的任意一条,正文直接显示在这里,不再跳走。" }),
          e("div", { key: "d2", children: "收藏和 AI 消费过的条目,不受 " + (props.itemTtlDays || 7) + " 天保留期限制。" }),
        ]});
      }
      var article = props.article || {};
      var mine = article.forId === item.id;
      var data = mine ? article.data : null;
      var loading = Boolean(mine && article.loading);
      var error = mine ? article.error : "";
      var badge = retentionBadge(item);
      var title = (data && data.title) || item.title;
      return ee("div", { className: "dn_reader", children: [
        ee("div", { className: "dn_readerBar", children: [
          props.fromDigest
            ? e("button", { key: "back", type: "button", className: "dn_readerBack", onClick: props.onBackToDigest, children: "← 返回简报" })
            : null,
          e("span", { key: "badge", className: "dn_tag " + badge.cls, children: badge.label }),
          e("span", { key: "spacer", className: "dn_topSpacer" }),
          e("button", {
            key: "star",
            type: "button", className: "dn_btn dn_btnGhost",
            title: item.starred ? "取消收藏(收藏后长期保留)" : "收藏(收藏后长期保留)",
            onClick: props.onToggleStar,
            children: item.starred ? "★ 已收藏" : "☆ 收藏",
          }),
          e("button", {
            key: "read",
            type: "button", className: "dn_btn dn_btnGhost",
            title: item.read ? "标记为未读" : "标记为已读",
            onClick: props.onToggleRead,
            children: item.read ? "◌ 未读" : "✓ 已读",
          }),
          e("button", { key: "reload", type: "button", className: "dn_btn dn_btnGhost", title: "重新抓取正文", onClick: props.onReload, children: "↻" }),
          e("button", { key: "close", type: "button", className: "dn_btn dn_btnGhost", title: "收起阅读栏", "aria-label": "收起阅读栏", onClick: props.onClose, children: "✕" }),
          e("a", {
            key: "origin",
            className: "dn_btn", href: item.link || "#", target: "_blank", rel: "noopener noreferrer",
            title: "在浏览器里打开原网页", children: "↗ 原文",
          }),
        ]}),
        e("h2", { className: "dn_readerTitle", children: title }),
        ee("div", { className: "dn_readerMeta", children: [
          e("span", { key: "source", children: item.sourceName }),
          data && data.author ? e("span", { key: "d1", children: "·" }) : null,
          data && data.author ? e("span", { key: "author", children: data.author }) : null,
          e("span", { key: "d2", children: "·" }),
          e("span", { key: "time", children: fmtDateTime((data && data.publishedAt) || item.publishedAt) }),
          e("span", { key: "d3", children: "·" }),
          e("a", { key: "host", href: item.link || "#", target: "_blank", rel: "noopener noreferrer", title: item.link || "", children: hostOf(item.link) }),
        ]}),
        data && data.extractNote ? e("div", { className: "dn_warn", children: data.extractNote }) : null,
        loading ? ee("div", { className: "dn_skel", children: [
          e("div", { key: "s1", className: "dn_skelLine", style: { width: "92%" } }),
          e("div", { key: "s2", className: "dn_skelLine", style: { width: "100%" } }),
          e("div", { key: "s3", className: "dn_skelLine", style: { width: "86%" } }),
          e("div", { key: "s4", className: "dn_skelLine", style: { width: "96%" } }),
          e("div", { key: "s5", className: "dn_skelLine", style: { width: "72%" } }),
          e("div", { key: "hint", className: "dn_hint", style: { marginTop: "10px" }, children: "正在抓取并抽取正文…" }),
        ]}) : null,
        error ? ee("div", { className: "dn_error", children: [
          e("span", { key: "msg", children: "正文拉取失败:" + error }),
          e("div", { key: "hint", className: "dn_hint", style: { marginTop: "6px" }, children: "下面是订阅源里的摘要,完整内容点右上角「原文」。" }),
          item.summary ? e("div", { key: "summary", className: "dn_fallbackText", children: item.summary }) : null,
        ]}) : null,
        !loading && !error && data ? e(ArticleBody, { blocks: data.blocks }) : null,
        !loading && !error && !data && item.summary ? e("p", { className: "dn_fallbackText", children: item.summary }) : null,
        data ? ee("div", { className: "dn_readerFoot", children: [
          e("span", { key: "cache", children: (data.cached ? "本地缓存" : "刚刚抓取") + " · " + fmtDateTime(data.fetchedAt) }),
          e("span", { key: "d1", children: "·" }),
          e("span", { key: "len", children: "正文 " + (data.textLength || 0) + " 字" }),
          data.truncated ? e("span", { key: "trunc", children: "· 已截断" }) : null,
        ]}) : null,
      ]});
    }

    /**
     * 把简报文本里的 [编号] 引用渲染成可点的来源条目。
     * 兼容 [3] 【3】 [1,4] [2-4];编号对不上条目的保持纯文本。
     */
    function renderRefText(text, byRef, onOpen) {
      var source = String(text || "");
      var re = /[\[【［]\s*(\d{1,3}(?:\s*(?:,|，|、|-|–)\s*\d{1,3})*)\s*[\]】］]/g;
      var out = [];
      var last = 0;
      var seq = 0;
      var match;
      while ((match = re.exec(source)) !== null) {
        if (match.index > last) out.push(e("span", { key: "s" + (seq++), children: source.slice(last, match.index) }));
        var refs = [];
        String(match[1]).split(/\s*(?:,|，|、)\s*/).forEach(function (part) {
          var range = /^(\d{1,3})\s*[-–]\s*(\d{1,3})$/.exec(part);
          if (range) {
            var from = Number(range[1]);
            var to = Number(range[2]);
            for (var n = from; n <= to && n - from < 20; n++) refs.push(n);
            return;
          }
          if (/^\d{1,3}$/.test(part)) refs.push(Number(part));
        });
        refs.forEach(function (ref) {
          var row = byRef[ref];
          var label = "[" + ref + "]";
          if (!row) { out.push(e("span", { key: "s" + (seq++), children: label })); return; }
          out.push(e("button", {
            key: "r" + (seq++),
            type: "button",
            className: "dn_ref",
            title: "在右栏打开来源:" + (row.title || ""),
            "aria-label": "查看来源 " + ref + ":" + (row.title || ""),
            onClick: function () { onOpen(row); },
            children: String(ref),
          }));
        });
        last = match.index + match[0].length;
      }
      if (last < source.length) out.push(e("span", { key: "s" + (seq++), children: source.slice(last) }));
      return out;
    }

    function DigestView(props) {
      var digest = props.digest;
      if (!digest) return null;
      var openItem = typeof props.onOpenItem === "function" ? props.onOpenItem : function () {};
      var byId = {};
      var byRef = {};
      (digest.items || []).forEach(function (it) {
        if (!it || !it.id) return;
        byId[it.id] = it;
        if (it.ref) byRef[Number(it.ref)] = it;
      });
      var ordered = (digest.priorities || []).map(function (id) { return byId[id]; }).filter(Boolean);
      var rest = (digest.items || []).filter(function (it) { return ordered.indexOf(it) < 0; });
      var rows = ordered.concat(rest);
      var topics = digest.topics || [];
      var refText = function (text) { return renderRefText(text, byRef, openItem); };

      var topicList = topics.map(function (topic, index) {
        var topicRows = (topic.itemIds || []).map(function (id) { return byId[id]; }).filter(Boolean);
        return e("details", { key: "t" + index, className: "dn_topic", children: [
          e("summary", { key: "head", className: "dn_topicHead", children: [
            e("span", { key: "caret", className: "dn_topicCaret", children: e(CaretIcon, {}) }),
            e("span", { key: "name", className: "dn_topicName", children: topic.name }),
            e("span", { key: "count", className: "dn_topicCount", children: (topic.itemIds || []).length + " 条" }),
          ]}),
          topic.summary ? e("p", { key: "sum", className: "dn_topicSum", children: refText(topic.summary) }) : null,
          topicRows.length > 0 ? e("div", { key: "items", className: "dn_topicItems", children: topicRows.map(function (row, i) {
            return ee("div", { className: "dn_topicItem", children: [
              e("button", {
                key: "main",
                type: "button",
                className: "dn_topicItemMain",
                title: (row.title || "") + " · 点开在右栏阅读",
                onClick: function () { openItem(row); },
                children: row.oneLine || row.title || "(无标题)",
              }),
              row.link ? e("a", {
                key: "ext",
                className: "dn_topicExt",
                href: row.link,
                target: "_blank",
                rel: "noopener noreferrer",
                title: "在浏览器打开原网页",
                "aria-label": "打开原文:" + (row.title || ""),
                children: e(ExtIcon, {}),
              }) : null,
            ]}, "ti" + i);
          })}) : null,
        ]});
      });

      var rowList = rows.map(function (row, index) {
        var imp = Math.max(1, Math.min(5, Number(row.importance) || 3));
        return ee("div", { className: "dn_row", "data-imp": String(imp), children: [
          e("span", { key: "idx", className: "dn_rowIdx", "aria-hidden": "true", children: ("0" + (index + 1)).slice(-2) }),
          ee("div", { key: "body", className: "dn_rowBody", children: [
            e("button", {
              key: "main",
              type: "button",
              className: "dn_rowMain",
              title: "在右栏阅读这条的正文",
              onClick: function () { openItem(row); },
              children: row.oneLine || row.title || "(模型未给出要点)",
            }),
            ee("div", { key: "meta", className: "dn_rowMeta", children: [
              row.duplicateOf ? e("span", { key: "dup", className: "dn_rowDup", children: "重复" }) : null,
              e("span", {
                key: "ttl",
                className: "dn_rowTitle",
                title: row.title || "",
                children: row.title || "(无标题)",
              }),
              row.link ? e("a", {
                key: "src",
                className: "dn_rowSrc",
                href: row.link,
                target: "_blank",
                rel: "noopener noreferrer",
                title: "在浏览器打开原网页",
                children: [
                  e("span", { key: "n", className: "dn_rowSrcName", children: row.sourceName || hostOf(row.link) }),
                  e(ExtIcon, { key: "i" }),
                ],
              }) : null,
            ]}),
          ]}),
        ]}, "o" + index);
      });

      return ee(Frag, { children: [
        e("h2", { key: "title", className: "dn_digestName", children: digest.title || "资讯简报" }),
        ee("div", { key: "meta", className: "dn_digestMeta", children: [
          e("span", { key: "time", children: fmtDateTime(digest.createdAt) }),
          e("span", { key: "d1", className: "dn_metaDot", children: "·" }),
          e("span", { key: "count", children: (digest.itemCount || 0) + " 条" }),
          e("span", { key: "d2", className: "dn_metaDot", children: "·" }),
          e("span", { key: "model", children: (digest.model && digest.model.model) || "" }),
        ]}),
        digest.parseNote ? e("div", { key: "note", className: "dn_error", children: digest.parseNote }) : null,
        digest.brief ? e("p", { key: "brief", className: "dn_brief", children: refText(digest.brief) }) : null,
        topics.length > 0 ? ee("section", { key: "topics", className: "dn_sec", children: [
          ee("div", { key: "head", className: "dn_secHead", children: [
            e("span", { key: "t", className: "dn_secTitle", children: "主题归类" }),
            e("span", { key: "c", className: "dn_secCount", children: topics.length + " 组" }),
          ]}),
          e("div", { key: "list", className: "dn_topicList", children: topicList }),
        ]}) : null,
        rows.length > 0 ? ee("section", { key: "rows", className: "dn_sec", children: [
          ee("div", { key: "head", className: "dn_secHead", children: [
            e("span", { key: "t", className: "dn_secTitle", children: "逐条要点" }),
            e("span", { key: "c", className: "dn_secCount", children: rows.length + " 条" }),
          ]}),
          e("div", { key: "list", className: "dn_rowList", children: rowList }),
        ]}) : null,
      ]});
    }

    function AddSourceDialog(props) {
      var _name = useState(""); var name = _name[0]; var setName = _name[1];
      var _url = useState(""); var url = _url[0]; var setUrl = _url[1];
      var _cat = useState(""); var cat = _cat[0]; var setCat = _cat[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _err = useState(""); var err = _err[0]; var setErr = _err[1];

      var submit = function () {
        if (busy) return;
        setBusy(true);
        setErr("");
        apiPost(API.sourcesUpsert, { source: { name: name, url: url, category: cat } })
          .then(function () { setBusy(false); props.onDone(); })
          .catch(function (e2) { setBusy(false); setErr(e2.message || String(e2)); });
      };

      return ee("div", { className: "dn_modalBack", onClick: function (ev) { if (ev.target === ev.currentTarget) props.onClose(); }, children: [
        ee("div", { className: "dn_modal", role: "dialog", "aria-modal": "true", "aria-label": "添加订阅源", children: [
          e("h3", { className: "dn_modalTitle", children: "添加订阅源" }),
          e("p", { className: "dn_hint", children: "填 RSS / Atom 地址,例如 https://sspai.com/feed。保存后可立刻点「刷新」抓取。" }),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "订阅地址(必填)" }),
            e("input", {
              className: "dn_input",
              placeholder: "https://example.com/feed.xml",
              value: url,
              autoFocus: true,
              onChange: function (ev) { setUrl(ev.target.value); },
              onKeyDown: function (ev) { if (ev.key === "Enter") submit(); },
            }),
          ]}),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "名称(留空自动取域名)" }),
            e("input", { className: "dn_input", value: name, onChange: function (ev) { setName(ev.target.value); } }),
          ]}),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "分类(留空为「未分类」)" }),
            e("input", { className: "dn_input", value: cat, onChange: function (ev) { setCat(ev.target.value); }, placeholder: "科技 / 工程 / 财经…" }),
          ]}),
          err ? e("div", { className: "dn_error", children: err }) : null,
          ee("div", { className: "dn_modalFoot", children: [
            e("button", { type: "button", className: "dn_btn", onClick: props.onClose, children: "取消" }),
            e("button", { type: "button", className: "dn_btn dn_btnPrimary", disabled: busy || url.trim() === "", onClick: submit, children: busy ? "保存中…" : "保存" }),
          ]}),
        ]}),
      ]});
    }

    /** 编辑订阅源:名称 / 分类 / 启用。分类改了会同步已有条目的分类。 */
    function EditSourceDialog(props) {
      var source = props.source;
      var _name = useState(source.name || ""); var name = _name[0]; var setName = _name[1];
      var _cat = useState(source.category || ""); var cat = _cat[0]; var setCat = _cat[1];
      var _enabled = useState(source.enabled !== false); var enabled = _enabled[0]; var setEnabled = _enabled[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _err = useState(""); var err = _err[0]; var setErr = _err[1];

      var submit = function () {
        if (busy) return;
        setBusy(true);
        setErr("");
        apiPost(API.sourcesUpsert, { source: { id: source.id, url: source.url, name: name, category: cat, enabled: enabled } })
          .then(function () { setBusy(false); props.onDone(); })
          .catch(function (e2) { setBusy(false); setErr(e2.message || String(e2)); });
      };

      return ee("div", { className: "dn_modalBack", onClick: function (ev) { if (ev.target === ev.currentTarget) props.onClose(); }, children: [
        ee("div", { className: "dn_modal", role: "dialog", "aria-modal": "true", "aria-label": "编辑订阅源", children: [
          e("h3", { className: "dn_modalTitle", children: "编辑订阅源" }),
          e("p", { className: "dn_hint", children: "改分类后,该源已入库的资讯会一起换到新分类。" }),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "名称" }),
            e("input", { className: "dn_input", value: name, autoFocus: true, onChange: function (ev) { setName(ev.target.value); }, onKeyDown: function (ev) { if (ev.key === "Enter") submit(); } }),
          ]}),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "分类(留空为「未分类」)" }),
            e("input", { className: "dn_input", value: cat, placeholder: "科技 / 工程 / 财经…", onChange: function (ev) { setCat(ev.target.value); }, onKeyDown: function (ev) { if (ev.key === "Enter") submit(); } }),
          ]}),
          e("label", { className: "dn_checkField", children: [
            e("input", { type: "checkbox", checked: enabled, onChange: function (ev) { setEnabled(ev.target.checked); } }),
            e("span", { children: "启用该源(停用后定时更新会跳过)" }),
          ]}),
          e("p", { className: "dn_hint", style: { marginTop: "8px" }, children: "地址:" + source.url }),
          err ? e("div", { className: "dn_error", children: err }) : null,
          ee("div", { className: "dn_modalFoot", children: [
            e("button", { type: "button", className: "dn_btn", onClick: props.onClose, children: "取消" }),
            e("button", { type: "button", className: "dn_btn dn_btnPrimary", disabled: busy, onClick: submit, children: busy ? "保存中…" : "保存" }),
          ]}),
        ]}),
      ]});
    }

    function OpmlDialog(props) {
      var _text = useState(""); var text = _text[0]; var setText = _text[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _err = useState(""); var err = _err[0]; var setErr = _err[1];
      var fileRef = useRef(null);

      var submit = function () {
        if (busy || text.trim() === "") return;
        setBusy(true);
        setErr("");
        apiPost(API.opmlImport, { opml: text })
          .then(function () { setBusy(false); props.onDone(); })
          .catch(function (e2) { setBusy(false); setErr(e2.message || String(e2)); });
      };

      var onFile = function (ev) {
        var file = ev.target.files && ev.target.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () { setText(String(reader.result || "")); };
        reader.readAsText(file);
      };

      return ee("div", { className: "dn_modalBack", onClick: function (ev) { if (ev.target === ev.currentTarget) props.onClose(); }, children: [
        ee("div", { className: "dn_modal", role: "dialog", "aria-modal": "true", "aria-label": "导入 OPML", children: [
          e("h3", { className: "dn_modalTitle", children: "导入 OPML" }),
          e("p", { className: "dn_hint", children: "从 Feedly / Inoreader / 各类 RSS 阅读器导出的 OPML 订阅文件都可以直接导入;已存在的源会自动跳过。" }),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "选择 .opml / .xml 文件" }),
            e("input", { ref: fileRef, type: "file", accept: ".opml,.xml,text/xml,application/xml", onChange: onFile }),
          ]}),
          ee("label", { className: "dn_field", children: [
            e("span", { className: "dn_fieldLabel", children: "或直接粘贴 OPML 内容" }),
            e("textarea", { className: "dn_input dn_textarea", value: text, onChange: function (ev) { setText(ev.target.value); } }),
          ]}),
          err ? e("div", { className: "dn_error", children: err }) : null,
          ee("div", { className: "dn_modalFoot", children: [
            e("button", { type: "button", className: "dn_btn", onClick: props.onClose, children: "取消" }),
            e("button", { type: "button", className: "dn_btn dn_btnPrimary", disabled: busy || text.trim() === "", onClick: submit, children: busy ? "导入中…" : "导入" }),
          ]}),
        ]}),
      ]});
    }

    /* ============================================================
     * 退出面板
     * ============================================================ */

    /**
     * 让中栏切回会话。
     *
     * main 插槽铺满整列,一旦选中就没有"外面"可点,必须自己提供一个出口。
     * 官方 ui-layout 服务的 `selectPanel(null)` 就是切回会话的开关
     * (对照 @linxin666/dsh-client-ui-task-board 的 closeBoard)。
     *
     * layout 服务可能还没就绪、也可能在别的壳子里压根没有,所以每层都
     * 独立兜住,最坏情况只是按钮没反应,绝不能让插件抛错。
     */
    var layoutRef = null;

    /** apply 时留一份 ctx,供 layout 句柄缺失时兜底查找。 */
    var ctxRef = null;

    function backToConversation() {
      try {
        var layout = layoutRef;
        if (!layout && typeof ctxRef === "object" && ctxRef && typeof ctxRef.get === "function") {
          layout = ctxRef.get("layout");
        }
        if (layout && typeof layout.selectPanel === "function") {
          layout.selectPanel(null);
          return true;
        }
      } catch (_e) { /* 服务缺失 / 队列未就绪,静默降级 */ }
      return false;
    }

    /* ============================================================
     * 主页面
     * ============================================================ */

    function NewsApp(props) {
      var inTab = !!(props && props.inTab);
      var data = useNewsData();
      var _selected = useState({}); var selected = _selected[0]; var setSelected = _selected[1];
      var _digest = useState(null); var digest = _digest[0]; var setDigest = _digest[1];
      var _history = useState([]); var history = _history[0]; var setHistory = _history[1];
      var _digesting = useState(false); var digesting = _digesting[0]; var setDigesting = _digesting[1];
      var _refreshing = useState(false); var refreshing = _refreshing[0]; var setRefreshing = _refreshing[1];
      var _addOpen = useState(false); var addOpen = _addOpen[0]; var setAddOpen = _addOpen[1];
      var _opmlOpen = useState(false); var opmlOpen = _opmlOpen[0]; var setOpmlOpen = _opmlOpen[1];
      var _editing = useState(null); var editing = _editing[0]; var setEditing = _editing[1];
      var _toast = useState({ text: "", tone: "info", show: false }); var toast = _toast[0]; var setToast = _toast[1];
      var toastTimer = useRef(null);
      var searchTimer = useRef(null);
      // 右栏:阅读器选中的条目 + 正文请求状态 + 页签
      var _active = useState(null); var active = _active[0]; var setActive = _active[1];
      // 中间列表宽度(px):可拖拽,存在 localStorage,默认 300
      var LIST_WIDTH_KEY = "dsh-news:listWidth";
      var LIST_WIDTH_DEFAULT = 320;
      var _listWidth = useState(function () {
        try {
          var raw = localStorage.getItem(LIST_WIDTH_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && parsed.v === 2 && parsed.w >= 220 && parsed.w <= 640) return parsed.w;
            // v1 是纯数字:如果正好是旧默认 280,说明没手动调过,升级到新默认
            var legacy = Number(raw);
            if (Number.isFinite(legacy) && legacy >= 220 && legacy <= 640 && legacy !== 280) return legacy;
          }
        } catch (_e) { /* 隐私模式等 */ }
        return LIST_WIDTH_DEFAULT;
      }); var listWidth = _listWidth[0]; var setListWidth = _listWidth[1];
      var bodyRef = useRef(null);
      var rightBodyRef = useRef(null);
      var dragRef = useRef(null);

      useEffect(function () {
        try { localStorage.setItem(LIST_WIDTH_KEY, JSON.stringify({ v: 2, w: listWidth })); } catch (_e) { /* ignore */ }
      }, [listWidth]);

      /** 拖拽分隔条:拖动期间直接改 CSS 变量(不触发整页重渲染),松手再落状态。 */
      var onSplitDown = useCallback(function (ev) {
        var body = bodyRef.current;
        if (!body) return;
        ev.preventDefault();
        var current = parseFloat(getComputedStyle(body).getPropertyValue("--dn-list-w")) || listWidth;
        dragRef.current = { startX: ev.clientX, startWidth: current };
        body.setAttribute("data-dragging", "");
        var prevCursor = document.body.style.cursor;
        var prevSelect = document.body.style.userSelect;
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        var onMove = function (moveEv) {
          var drag = dragRef.current;
          if (!drag) return;
          var next = Math.round(Math.max(220, Math.min(640, drag.startWidth + (moveEv.clientX - drag.startX))));
          body.style.setProperty("--dn-list-w", next + "px");
        };
        var onUp = function () {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevSelect;
          var body2 = bodyRef.current;
          if (body2) {
            body2.removeAttribute("data-dragging");
            var finalWidth = Math.round(parseFloat(getComputedStyle(body2).getPropertyValue("--dn-list-w")) || listWidth);
            setListWidth(Math.max(220, Math.min(640, finalWidth)));
          }
          dragRef.current = null;
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      }, [listWidth]);
      var _rightTab = useState("read"); var rightTab = _rightTab[0]; var setRightTab = _rightTab[1];
      var _fromDigest = useState(false); var fromDigest = _fromDigest[0]; var setFromDigest = _fromDigest[1];
      var _article = useState({ forId: "", loading: false, error: "", data: null }); var article = _article[0]; var setArticle = _article[1];
      var articleSeq = useRef(0);

      // 阅读器和简报共用右栏滚动容器:切页签/换一期时把滚动位置归零,
      // 否则阅读长文后切到简报会停在旧位置,看起来是一整片空白。
      var digestId = digest ? digest.id : "";
      useEffect(function () {
        var el = rightBodyRef.current;
        if (el && el.scrollTop !== 0) el.scrollTop = 0;
      }, [rightTab, digestId]);

      var showToast = useCallback(function (text, tone) {
        setToast({ text: text, tone: tone || "info", show: true });
        if (toastTimer.current) clearTimeout(toastTimer.current);
        toastTimer.current = setTimeout(function () {
          setToast(function (prev) { return { text: prev.text, tone: prev.tone, show: false }; });
        }, 2600);
      }, []);

      useEffect(function () {
        return function () {
          if (toastTimer.current) clearTimeout(toastTimer.current);
          if (searchTimer.current) clearTimeout(searchTimer.current);
        };
      }, []);

      var loadHistory = useCallback(function () {
        return apiGet(API.digests).then(function (res) { setHistory(res.items || []); }).catch(function () {});
      }, []);

      useEffect(function () { loadHistory(); }, [loadHistory]);

      var selectedIds = useMemo(function () {
        return Object.keys(selected).filter(function (key) { return selected[key]; });
      }, [selected]);

      var visibleItems = data.items;

      /* ---- 操作 ---- */

      var doRefresh = useCallback(function (opts) {
        if (refreshing) return;
        setRefreshing(true);
        apiPost(API.refresh, opts || {})
          .then(function (res) {
            var added = res.added || 0;
            var failed = (res.results || []).filter(function (r) { return r.ok === false; });
            showToast(added > 0 ? "刷新完成:新增 " + added + " 条" : "刷新完成:没有新条目",
              failed.length > 0 ? "error" : "info");
            if (failed.length > 0) {
              showToast("刷新完成,但 " + failed.length + " 个源失败:" + failed[0].name + " — " + (failed[0].error || ""), "error");
            }
            return data.reloadAll();
          })
          .catch(function (err) { showToast("刷新失败:" + (err.message || err), "error"); })
          .then(function () { setRefreshing(false); });
      }, [refreshing, data, showToast]);

      var patchItems = useCallback(function (ids, patch) {
        if (ids.length === 0) return Promise.resolve();
        return apiPost(API.itemsUpdate, { ids: ids, patch: patch })
          .then(function () { return data.loadItems(); })
          .catch(function (err) { showToast("更新失败:" + (err.message || err), "error"); });
      }, [data, showToast]);

      /** 拉一条资讯的正文(force=true 忽略本地缓存重新抓)。 */
      var loadArticle = useCallback(function (item, force) {
        if (!item) return;
        var seq = articleSeq.current + 1;
        articleSeq.current = seq;
        setArticle({ forId: item.id, loading: true, error: "", data: null });
        apiGet(API.article + qs({ id: item.id, force: force ? 1 : "" }))
          .then(function (res) {
            if (articleSeq.current !== seq) return;
            setArticle({ forId: item.id, loading: false, error: "", data: res });
          })
          .catch(function (err) {
            if (articleSeq.current !== seq) return;
            setArticle({ forId: item.id, loading: false, error: err.message || String(err), data: null });
          });
      }, []);

      /** 点条目:右栏打开阅读器(不再跳原网页),顺手标已读。 */
      var openItem = useCallback(function (item, from) {
        setFromDigest(from === "digest");
        setActive(item);
        setRightTab("read");
        loadArticle(item, false);
        if (!item.read) patchItems([item.id], { read: true });
      }, [loadArticle, patchItems]);

      // 列表重新加载后,让右栏的 active 跟上最新的已读/收藏/保留状态
      useEffect(function () {
        if (!active) return;
        var fresh = null;
        for (var i = 0; i < data.items.length; i++) {
          if (data.items[i].id === active.id) { fresh = data.items[i]; break; }
        }
        if (!fresh) return;
        if (fresh.read !== active.read || fresh.starred !== active.starred || fresh.retention !== active.retention) {
          setActive(fresh);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [data.items]);

      var toggleSelect = useCallback(function (id) {
        setSelected(function (prev) {
          var next = Object.assign({}, prev);
          if (next[id]) delete next[id]; else next[id] = true;
          return next;
        });
      }, []);

      var selectAll = function () {
        if (selectedIds.length === visibleItems.length && visibleItems.length > 0) { setSelected({}); return; }
        var next = {};
        visibleItems.forEach(function (it) { next[it.id] = true; });
        setSelected(next);
      };

      var setAutoRefresh = useCallback(function (minutes) {
        var label = minutes === 1440 ? "每天" : (minutes > 0 ? "每 " + Math.round(minutes / 60) + " 小时" : "关闭");
        apiPost(API.settings, { autoRefreshMinutes: minutes })
          .then(function () {
            showToast(minutes > 0 ? "自动更新已设为:" + label : "自动更新已关闭");
            return data.reloadAll();
          })
          .catch(function (err) { showToast("设置失败:" + (err.message || err), "error"); });
      }, [data, showToast]);

      var setDigestAutoTime = useCallback(function (time) {
        apiPost(API.settings, { digestAutoTime: time })
          .then(function () {
            showToast(time ? "已开启每天 " + time + " 自动生成简报" : "已关闭每日自动生成");
            return data.reloadAll();
          })
          .catch(function (err) { showToast("设置失败:" + (err.message || err), "error"); });
      }, [data, showToast]);

      var generate = useCallback(function (scope) {
        if (digesting) return;
        var ids = selectedIds;
        if (scope === "selected" && ids.length === 0) { showToast("先勾选要消费的资讯", "error"); return; }
        setDigesting(true);
        var startedAt = Date.now();
        apiPost(API.digest, scope === "selected" ? { scope: "selected", ids: ids, markRead: true } : { scope: "unread", markRead: true })
          .then(function (res) {
            setDigest(res);
            setRightTab("digest");
            showToast("简报已生成 · " + Math.round((Date.now() - startedAt) / 1000) + "s");
            setSelected({});
            loadHistory();
            data.reloadAll();
          })
          .catch(function (err) { showToast("生成失败:" + (err.message || err), "error"); })
          .then(function () { setDigesting(false); });
      }, [digesting, selectedIds, showToast, loadHistory, data]);

      var openDigest = useCallback(function (id) {
        apiGet(API.digestGet + qs({ id: id }))
          .then(function (res) { setDigest(res); setRightTab("digest"); })
          .catch(function (err) { showToast("读取简报失败:" + (err.message || err), "error"); });
      }, [showToast]);

      /**
       * 简报里点某条:切到阅读页签打开正文。
       * 简报里存了标题/链接/来源,条目已被清理出列表时也能兜一个最小条目,
       * 正文仍由宿主半按 id 现抓。
       */
      var openDigestItem = useCallback(function (row) {
        if (!row || !row.id) return;
        var found = null;
        for (var i = 0; i < data.items.length; i++) {
          if (data.items[i].id === row.id) { found = data.items[i]; break; }
        }
        var item = found || {
          id: row.id,
          title: row.title || "(无标题)",
          link: row.link || "",
          sourceName: row.sourceName || "",
          publishedAt: row.publishedAt || "",
          read: true,
          starred: false,
          // 简报引用过的条目本来就是 AI 消费豁免,别兜成"保留 7 天"
          retention: "ai",
        };
        openItem(item, "digest");
      }, [data.items, openItem]);

      var addSourceDone = function () {
        setAddOpen(false);
        showToast("订阅源已保存");
        data.reloadAll();
        doRefresh({});
      };

      var opmlDone = function () {
        setOpmlOpen(false);
        showToast("OPML 已导入");
        data.reloadAll();
        doRefresh({});
      };

      var exportOpml = function () {
        fetch(API.opmlExport)
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.text();
          })
          .then(function (text) {
            var blob = new Blob([text], { type: "application/xml" });
            var url = URL.createObjectURL(blob);
            var link = document.createElement("a");
            link.href = url;
            link.download = "dsh-news-subscriptions.opml";
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
            showToast("已导出 OPML");
          })
          .catch(function (err) { showToast("导出失败:" + (err.message || err), "error"); });
      };

      var deleteSource = function (source) {
        if (!window.confirm("删除订阅源「" + source.name + "」?\n(已抓到的条目会保留,除非再手动清理)")) return;
        apiPost(API.sourcesDelete, { id: source.id, dropItems: false })
          .then(function () {
            showToast("已删除 " + source.name);
            if (data.sourceId === source.id) { data.setSourceId(""); data.loadItems({ sourceId: "" }); }
            data.reloadAll();
          })
          .catch(function (err) { showToast("删除失败:" + (err.message || err), "error"); });
      };

      var toggleSourceEnabled = function (source) {
        apiPost(API.sourcesUpsert, { source: { id: source.id, url: source.url, name: source.name, category: source.category, enabled: source.enabled === false } })
          .then(function () { data.reloadAll(); })
          .catch(function (err) { showToast("操作失败:" + (err.message || err), "error"); });
      };

      var aiError = data.health && data.health.ai && data.health.ai.configured === false ? data.health.ai.error : "";

      /* ---- 渲染 ---- */

      var filterButtons = FILTERS.map(function (f) {
        return e("button", {
          type: "button",
          className: "dn_tab",
          "data-on": data.filter === f.id ? "" : undefined,
          onClick: function () { data.setFilter(f.id); data.loadItems({ filter: f.id }); },
          children: f.label,
        }, f.id);
      });

      // 选中的分类同时过滤左侧订阅源列表
      var sideSources = data.category
        ? data.sources.filter(function (s) { return (s.category || "未分类") === data.category; })
        : data.sources;

      var sidePanel = ee("div", { className: "dn_side", children: [
        ee("div", { className: "dn_sideScroll", children: [
          ee("div", { className: "dn_statRow", children: [
            e(StatBox, { label: "全部", value: data.stats.all, active: data.filter === "all", onClick: function () { data.setFilter("all"); data.loadItems({ filter: "all" }); } }),
            e(StatBox, { label: "未读", value: data.stats.unread, active: data.filter === "unread", onClick: function () { data.setFilter("unread"); data.loadItems({ filter: "unread" }); } }),
            e(StatBox, { label: "标星", value: data.stats.starred, active: data.filter === "starred", onClick: function () { data.setFilter("starred"); data.loadItems({ filter: "starred" }); } }),
          ]}),
          data.categories.length > 0 ? ee("div", { className: "dn_sideSec", children: [
            e("h4", { className: "dn_secTitle", children: "分类" }),
            ee("div", { className: "dn_chips", children: [
              e("button", {
                type: "button", className: "dn_chip", "data-on": data.category === "" ? "" : undefined,
                onClick: function () { data.setCategory(""); data.loadItems({ category: "" }); },
                children: "全部",
              }),
              data.categories.map(function (cat) {
                return e("button", {
                  type: "button",
                  className: "dn_chip",
                  "data-on": data.category === cat.name ? "" : undefined,
                  onClick: function () {
                    var next = data.category === cat.name ? "" : cat.name;
                    // 切分类时清掉来源筛选:那个源可能不在新分类里,否则会筛出空列表
                    var nextSource = next ? "" : data.sourceId;
                    data.setCategory(next);
                    data.setSourceId(nextSource);
                    data.loadItems({ category: next, sourceId: nextSource });
                  },
                  children: cat.name + " " + cat.count,
                }, "c" + cat.name);
              }),
            ]}),
          ]}) : null,
          ee("div", { className: "dn_sideSec", children: [
            e("h4", { className: "dn_secTitle", children: "订阅源 (" + sideSources.length + ")" }),
            sideSources.length === 0
              ? e("div", { className: "dn_hint", children: data.category
                  ? "这个分类下还没有订阅源。点来源行「✎」改分类,或点上方「全部」。"
                  : "还没有订阅源。点下方「+ 源」或导入 OPML。" })
              : ee("div", { className: "dn_srcList", children: [
                  sideSources.map(function (source) {
                    return e(SourceRow, {
                      key: source.id,
                      source: source,
                      active: data.sourceId === source.id,
                      onSelect: function () {
                        var next = data.sourceId === source.id ? "" : source.id;
                        data.setSourceId(next);
                        data.loadItems({ sourceId: next });
                      },
                      onEdit: function () { setEditing(source); },
                      onToggle: function () { toggleSourceEnabled(source); },
                      onRefresh: function () { doRefresh({ id: source.id, force: true }); },
                      onDelete: function () { deleteSource(source); },
                    });
                  }),
                ]}),
          ]}),
        ]}),
        ee("div", { className: "dn_sideFoot", children: [
          e("button", { type: "button", className: "dn_btn", onClick: function () { setAddOpen(true); }, children: "+ 源" }),
          e("button", { type: "button", className: "dn_btn", onClick: function () { setOpmlOpen(true); }, children: "导入" }),
          e("button", { type: "button", className: "dn_btn", onClick: exportOpml, children: "导出" }),
        ]}),
      ]});

      var mainPanel = ee("div", { className: "dn_main", children: [
        ee("div", { className: "dn_toolbar", children: [
          e("div", { className: "dn_tabs", children: filterButtons }),
          e("input", {
            className: "dn_search",
            type: "search",
            placeholder: "搜索标题 / 摘要…",
            "aria-label": "搜索资讯",
            value: data.query,
            onChange: function (ev) {
              var value = ev.target.value;
              data.setQuery(value);
              if (searchTimer.current) clearTimeout(searchTimer.current);
              searchTimer.current = setTimeout(function () { data.loadItems({ query: value }); }, 260);
            },
          }),
          e("button", { type: "button", className: "dn_btn", onClick: selectAll, disabled: visibleItems.length === 0, children: selectedIds.length === visibleItems.length && visibleItems.length > 0 ? "取消全选" : "全选" }),
          e("button", { type: "button", className: "dn_btn", disabled: digesting, onClick: function () { setRightTab("digest"); }, title: "打开右侧 AI 简报面板", children: "AI 简报" }),
          e("span", { className: "dn_selInfo", children: selectedIds.length > 0 ? "已选 " + selectedIds.length + " 条" : (data.loading ? "加载中…" : data.total + " 条") }),
          e("span", { className: "dn_topSpacer" }),
          e("button", { type: "button", className: "dn_btn", disabled: refreshing, onClick: function () { doRefresh({}); }, children: refreshing ? "刷新中…" : "↻ 刷新" }),
          e("button", {
            type: "button",
            className: "dn_btn dn_btnPrimary",
            disabled: digesting,
            onClick: function () { generate(selectedIds.length > 0 ? "selected" : "unread"); },
            title: selectedIds.length > 0 ? "对选中的 " + selectedIds.length + " 条生成简报" : "对全部未读生成简报",
            children: digesting ? "生成中…" : (selectedIds.length > 0 ? "🤖 消费选中" : "🤖 生成简报"),
          }),
        ]}),
        aiError ? ee("div", { className: "dn_error", children: ["AI 未就绪:", aiError] }) : null,
        data.error ? ee("div", { className: "dn_error", children: ["接口报错:", data.error] }) : null,
        e("div", { className: "dn_stream", children:
          data.loading && data.items.length === 0
            ? e("div", { className: "dn_empty", children: "加载中…" })
            : visibleItems.length === 0
              ? ee("div", { className: "dn_empty", children: [
                  e("div", { className: "dn_emptyBig", children: data.sources.length === 0 ? "先添加一个订阅源" : "这里是空的" }),
                  e("div", { children: data.sources.length === 0
                    ? "点左下角「+ 源」填一个 RSS 地址(例如 https://sspai.com/feed),保存后会自动抓取。"
                    : "当前筛选条件下没有资讯,换个筛选或点「↻ 刷新」。" }),
                ]})
              : visibleItems.map(function (item) {
                  return e(ItemCard, {
                    key: item.id,
                    item: item,
                    selected: Boolean(selected[item.id]),
                    active: Boolean(active && active.id === item.id),
                    onToggleSelect: function () { toggleSelect(item.id); },
                    onOpen: function () { openItem(item); },
                    onToggleStar: function () { patchItems([item.id], { starred: !item.starred }); },
                    onToggleRead: function () { patchItems([item.id], { read: !item.read }); },
                  });
                }),
        }),
      ]});

      var digestAutoTime = (data.health && data.health.digestAutoTime) || "";
      var digestAutoBar = ee("div", { className: "dn_digestAuto", children: [
        e("span", { className: "dn_digestAutoLabel", children: "每日自动生成" }),
        e("input", {
          type: "time",
          className: "dn_time",
          value: digestAutoTime,
          title: "到点自动生成一期简报(未读为空时跳过);清空即关闭",
          "aria-label": "每天自动生成简报的时间",
          onChange: function (ev) { setDigestAutoTime(ev.target.value); },
        }),
        digestAutoTime
          ? e("button", { type: "button", className: "dn_btn dn_btnGhost", onClick: function () { setDigestAutoTime(""); }, children: "关闭" })
          : e("span", { children: "未开启" }),
        e("span", { className: "dn_topSpacer" }),
        data.health && data.health.lastDigestAt
          ? e("span", { title: "上次生成", children: "上次 " + fmtDateTime(data.health.lastDigestAt).slice(5) })
          : null,
      ]});

      var digestContent = e("div", { className: "dn_digestCol", children: [
        digestAutoBar,
        digest
          ? e(DigestBoundary, { children: e(DigestView, { digest: digest, onOpenItem: openDigestItem }) })
          : ee("div", { className: "dn_empty", children: [
              e("div", { className: "dn_emptyBig", children: "还没有简报" }),
              e("div", { children: "勾选几条资讯(或直接对全部未读)点「🤖 生成简报」,AI 会一次性给出今日简报、主题归类和逐条要点。" }),
            ]}),
        history.length > 0 ? ee(Frag, { children: [
          ee("div", { key: "head", className: "dn_secHead dn_histHead", children: [
            e("span", { key: "t", className: "dn_secTitle", children: "历史简报" }),
            e("span", { key: "c", className: "dn_secCount", children: history.length + " 期" }),
          ]}),
          e("div", { key: "list", className: "dn_histList", children: history.map(function (row) {
            return ee("button", {
              type: "button",
              className: "dn_histItem",
              "data-on": digest && digest.id === row.id ? "" : undefined,
              onClick: function () { openDigest(row.id); },
              children: [
                e("span", { key: "t", className: "dn_histTitle", children: row.title }),
                e("span", { key: "s", className: "dn_histSub", children: fmtDateTime(row.createdAt) + " · " + row.itemCount + " 条 · " + row.topicCount + " 主题" }),
              ],
            }, row.id);
          })}),
        ]}) : null,
      ]});

      var rightPanel = rightTab === "none" ? null : ee("div", { className: "dn_right", children: [
        ee("div", { className: "dn_rightHead", children: [
          ee("div", { className: "dn_rightTabs", children: [
            e("button", {
              type: "button",
              className: "dn_tab",
              "data-on": rightTab === "read" ? "" : undefined,
              onClick: function () { setRightTab("read"); },
              children: "阅读",
            }),
            e("button", {
              type: "button",
              className: "dn_tab",
              "data-on": rightTab === "digest" ? "" : undefined,
              onClick: function () { setRightTab("digest"); },
              children: "AI 简报" + (digesting ? " ···" : ""),
            }),
          ]}),
          e("span", { className: "dn_topSpacer" }),
          rightTab === "digest"
            ? e("button", {
                key: "gen",
                type: "button",
                className: "dn_btn",
                disabled: digesting,
                onClick: function () { generate("unread"); },
                children: digesting ? "生成中…" : "未读全部",
              })
            : null,
          e("button", {
            key: "close",
            type: "button",
            className: "dn_btn dn_btnGhost",
            title: "收起右侧面板",
            "aria-label": "收起右侧面板",
            onClick: function () { setRightTab("none"); },
            children: "✕",
          }),
        ]}),
        e("div", { ref: rightBodyRef, className: "dn_rightBody", "data-pane": rightTab, children: rightTab === "digest"
          ? digestContent
          : e(Reader, {
              item: active,
              fromDigest: fromDigest,
              onBackToDigest: function () { setRightTab("digest"); },
              article: article,
              itemTtlDays: data.health && data.health.retention ? data.health.retention.itemTtlDays : 7,
              onToggleStar: function () { if (active) patchItems([active.id], { starred: !active.starred }); },
              onToggleRead: function () { if (active) patchItems([active.id], { read: !active.read }); },
              onReload: function () { if (active) loadArticle(active, true); },
              onClose: function () { setRightTab("none"); },
            }) }),
      ]});

      return ee(Frag, { children: [
        ee("div", { className: "dsh-news-root", children: [
          ee("div", { className: "dn_top", children: [
            // 退出按钮已不需要:左栏导航本身就是一级入口,点「对话」即可回去。
            null ? null : e("button", {
              type: "button",
              className: "dn_backBtn",
              "data-dsh-center-view-back": "",
              title: "返回会话",
              "aria-label": "返回会话",
              onClick: function () { backToConversation(); },
              children: [
                e("span", { className: "dn_backArrow", children: "←" }),
                e("span", { children: "返回会话" }),
              ],
            }),
            e("span", { className: "dn_topTitle", children: "资讯" }),
            e("span", { className: "dn_topMeta", title: "数据默认保留 " + (data.health && data.health.retention ? data.health.retention.itemTtlDays : 7) + " 天;收藏与 AI 消费过的条目永久保留", children: data.sources.length + " 个源 · " + data.stats.all + " 条 · " + data.stats.unread + " 未读" }),
            e("span", { className: "dn_topSpacer" }),
            ee("span", { className: "dn_autoWrap", children: [
              e("select", {
              className: "dn_auto",
              "aria-label": "自动更新频率",
              value: String((data.health && data.health.autoRefreshMinutes) || 0),
              title: data.health && data.health.lastRefreshAt
                ? "上次更新 " + fmtDateTime(data.health.lastRefreshAt) + (data.health.nextRefreshAt ? " · 下次约 " + fmtDateTime(data.health.nextRefreshAt) : "")
                : "选择自动更新频率",
              onChange: function (ev) { setAutoRefresh(Number(ev.target.value)); },
              children: AUTO_OPTIONS.map(function (opt) {
                return e("option", { value: String(opt.value), children: opt.label }, String(opt.value));
              }),
              }),
              e("span", { className: "dn_autoCaret", "aria-hidden": "true", children: "▾" }),
            ]}),
            data.health && data.health.ai && data.health.ai.configured
              ? e("span", { className: "dn_topMeta dn_topAI", title: (data.health.ai.providerLabel || data.health.ai.provider) + " / " + data.health.ai.model, children: "AI:" + data.health.ai.model })
              : e("span", { className: "dn_topMeta dn_topAI", children: "AI 未配置" }),
            data.health && data.health.autoRefreshMinutes > 0
              ? e("span", { className: "dn_topMeta", children: "自动刷新:" + data.health.autoRefreshMinutes + " 分钟" })
              : null,
          ]}),
          ee("div", {
            className: "dn_body",
            "data-right": rightTab,
            ref: bodyRef,
            style: { "--dn-list-w": listWidth + "px" },
            children: [
              sidePanel,
              mainPanel,
              rightTab === "none" ? null : e("div", {
                className: "dn_split",
                role: "separator",
                "aria-orientation": "vertical",
                "aria-label": "拖动调整列表宽度",
                tabIndex: 0,
                title: "拖动调整列表宽度,双击恢复默认",
                onPointerDown: onSplitDown,
                onDoubleClick: function () { setListWidth(320); },
                onKeyDown: function (ev) {
                  var step = ev.shiftKey ? 40 : 16;
                  if (ev.key === "ArrowLeft") { ev.preventDefault(); setListWidth(Math.max(220, listWidth - step)); }
                  else if (ev.key === "ArrowRight") { ev.preventDefault(); setListWidth(Math.min(640, listWidth + step)); }
                },
              }),
              rightPanel,
            ].filter(Boolean),
          }),
        ]}),
        addOpen ? e(AddSourceDialog, { onClose: function () { setAddOpen(false); }, onDone: addSourceDone }) : null,
        editing ? e(EditSourceDialog, {
          source: editing,
          onClose: function () { setEditing(null); },
          onDone: function () { setEditing(null); showToast("订阅源已保存"); data.reloadAll(); },
        }) : null,
        opmlOpen ? e(OpmlDialog, { onClose: function () { setOpmlOpen(false); }, onDone: opmlDone }) : null,
        e(Toast, { text: toast.text, tone: toast.tone, show: toast.show }),
      ]});
    }

    /* ============================================================
     * 官方插槽:图标 + 页面
     * ============================================================ */

    function NewsPanelIcon(props) {
      var size = typeof props?.size === "number" ? props.size : 16;
      return ee("svg", {
        "data-dsh-panel-entry": PANEL_ID,
        viewBox: "0 0 16 16",
        width: size,
        height: size,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: "1.3",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        children: [
          e("path", { d: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z" }),
          e("path", { d: "M2.5 5.5l5.5 3.7 5.5-3.7" }),
        ],
      });
    }

    /**
     * 官方插槽(`main`)的主区页面。
     *
     * `main` 槽的容器由壳体提供,高度是否确定不可控;这里显式给一个
     * flex 撑满的外层:容器有高度就铺满,没高度也能按内容正常渲染。
     * 不用绝对定位,因为壳体容器的 position 未知(见 makePositioned 的说明)。
     */
    function NewsPage() {
      return e("div", {
        "data-dsh-news-page": "",
        className: "dsh-news-root dsh-news-inmain",
        style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, height: "100%" },
        children: e(NewsApp, {}),
      });
    }

    /**
     * 会话区标签页版本的资讯视图。
     *
     * 与 NewsPage 的区别:标签页天然有「对话 / 资讯」切换器,
     * 不需要也不该再塞一个"返回会话"按钮,所以这里把顶栏那个
     * 退出按钮隐掉,只留干净的资讯界面。
     */
    function NewsTabView() {
      return e("div", {
        "data-dsh-news-tab": "",
        className: "dsh-news-root dsh-news-intab",
        style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, height: "100%" },
        children: e(NewsApp, { inTab: true }),
      });
    }

    /* ============================================================
     * 挂载:官方 slots 优先,失败回退 DOM 注入
     * ============================================================ */

    /**
     * 探测官方插槽:分别看 `sidebar.panellist`(侧边栏入口)与 `main`(主区页面)。
     * 两个都在才是完整形态;只有一个时也照常注册那一个(比如壳体只放了入口),
     * 只有两个都没有时才认为这是老壳子、改走 DOM 注入。
     *
     * @param {any} ctx 客户端上下文
     * @returns {{main:boolean,panelList:boolean,service:any}|undefined}
     */
    /**
     * 取出插槽服务。
     *
     * 不同壳子把它放在三个位置之一:
     *   1) ctx.slots            —— 常见的服务直接属性
     *   2) ctx.get("slots")     —— cordis 服务容器(未定义时可能 throw)
     *   3) ctx 本身             —— 少数壳把 inject/register 直接挂在 ctx 上
     * 任何一个位置能拿到带 inject+register 的对象就用它。
     *
     * @param {any} ctx 客户端上下文
     * @returns {any} 插槽服务或 undefined
     */
    function resolveSlots(ctx) {
      if (!ctx) return undefined;
      var usable = function (s) {
        return s && typeof s.inject === "function" && typeof s.register === "function" ? s : undefined;
      };
      // 只有在 inject 里声明过 "slots",cordis 才允许读 ctx.slots;
      // 否则读属性会直接抛 `cannot get property "slots" without inject`,
      // 把整个插件打成 failed。这里用 try 兜住,靠 get() 走服务容器。
      try {
        var direct = usable(ctx.slots);
        if (direct) return direct;
      } catch (_e1) { /* 未声明或服务未就绪 */ }
      try {
        if (typeof ctx.get === "function") {
          var viaGet = usable(ctx.get("slots"));
          if (viaGet) return viaGet;
        }
      } catch (_e2) { /* 服务未定义会 throw,忽略 */ }
      return usable(ctx);
    }

    /**
     * 探测官方插槽。
     *
     * 早期实现用 `slots.spec(name)` 判断插槽是否存在,但 spec() 并非各壳子都提供
     * (桌面壳里几乎不出现),导致探测恒失败、永远退化到 DOM 注入。这里改成:
     * spec() 可用就用它精确定位;不可用时**乐观地**认为插槽存在,交给
     * registerOfficialPanel 去实际注册,注册失败再由调用方回落。
     *
     * @param {any} ctx 客户端上下文
     * @returns {{main:boolean,panelList:boolean,service:any}|undefined}
     */
    function probeSlots(ctx) {
      var slots = resolveSlots(ctx);
      if (!slots) return undefined;
      // 乐观判定:默认认为有 conversation.view(首选座位)。
      // 真注册失败时 registerOfficialPanel 会自己退到 main 分支。
      // 实测:桌面壳的 slots.spec() 对所有插槽一律返回 null(不区分存在与否),
      // 拿它做判据等于全部判为「存在」,没有意义。所以这里不预判,
      // 直接把三个座位都标为「可试」,由 registerOfficialPanel 按优先级实际注册,
      // 注册不成就换下一个。
      return { service: slots, conversationView: true, main: true, panelList: true };
    }

    /**
     * 官方插槽注册。
     *
     * 首选 `conversation.view` —— 会话区自己的**标签页**。挂在这里,
     * 左侧栏 / 会话列表 / 对话本体全都保持原样,只是会话区顶部多一个
     * 「资讯」页签,想看就点、不想看切回对话即可。官方 dsh-context、
     * dsh-image-gen、dsh-zotero 都走这个座位。
     *
     * 早先版本挂的是 `main`(主区整列)+ `sidebar.panellist`(左侧栏入口),
     * 那会让资讯页把整个中栏顶掉、必须自带"返回"按钮才能逃出来。
     * 这里保留 `main` 分支只作为老壳子的兜底:只要 conversation.view
     * 注册成功,就绝不再去占用主区。
     *
     * @param {{service:any, conversationView?:boolean, main:boolean, panelList:boolean}} found
     * @returns {function|undefined} dispose
     */
    function registerOfficialPanel(found) {
      var slots = found.service;
      var disposers = [];
      var seats = [];

      // 座位一:左侧栏顶层导航(sidebar.panellist)
      // —— 和「插件」「自动化任务」并排的一个入口。
      // 实测契约:该插槽每个条目对应内容区的一个整列页面,点击后
      // 条目带 aria-current="page",左侧栏保持不动、右侧内容整体替换。
      try {
        var dPanel = slots.inject("sidebar.panellist", function () {
          return slots.register({
            name: "sidebar.panellist",
            id: PANEL_ID,
            order: PANEL_ORDER,
            label: function () { return PANEL_LABEL; },
            icon: function (props) { return NewsPanelIcon(props); },
          }, NewsPanelIcon);
        });
        if (typeof dPanel === "function") seats.push("sidebar.panellist"), disposers.push(dPanel);
      } catch (err) {
        found.plError = String((err && err.message) || err);
        try { console.error("[dsh-news] sidebar.panellist 注册失败:", err); } catch (_e0) { /* ignore */ }
      }

      // 座位二:内容区(main)
      // —— 顶层导航点进来之后,右侧整列显示资讯页;左栏不受影响。
      try {
        var dMain = slots.inject("main", function () {
          return slots.register({ name: "main", key: PANEL_ID }, NewsPage);
        });
        if (typeof dMain === "function") seats.push("main"), disposers.push(dMain);
      } catch (err) {
        found.mainError = String((err && err.message) || err);
        try { console.error("[dsh-news] main 注册失败:", err); } catch (_e1) { /* ignore */ }
      }

      // 座位三:会话区标签页(conversation.view)—— 附带提供,便于在对话里直接切
      try {
        var dCv = slots.inject("conversation.view", function () {
          return slots.register({
            name: "conversation.view",
            id: PANEL_ID,
            order: TAB_ORDER,
            registrant: "dsh-news",
            label: function () { return PANEL_LABEL; },
          }, NewsTabView);
        });
        if (typeof dCv === "function") seats.push("conversation.view"), disposers.push(dCv);
      } catch (err) {
        found.cvError = String((err && err.message) || err);
        try { console.error("[dsh-news] conversation.view 注册失败(不影响左栏入口):", err); } catch (_e2) { /* ignore */ }
      }

      if (disposers.length === 0) return undefined;
      found.seat = seats.join(" + ");
      return function () {
        for (var j = 0; j < disposers.length; j++) { try { disposers[j](); } catch (_e) { /* ignore */ } }
      };
    }

    /** DOM 回退:自绘侧边栏入口 + 覆盖层(仅在官方 slots 缺失时启用)。 */
    function mountLegacy() {
      var ENTRY_ATTR = "data-dsh-news-entry";
      var ACTIVE_ATTR = "data-dsh-news-active";
      var viewLayer = null;
      var root = null;
      var entry = null;
      var restorePane = function () {};

      function findPane() {
        return document.querySelector("[data-pane=conversation]") || document.querySelector("[class*=centerCol]");
      }
      /**
       * 找侧边栏容器。
       *
       * 老壳子(`dsh-content` 时代的 web GUI)用 `[data-pane="sidebar"]` 或
       * `sidebarCol` 类名;桌面 App 换了结构,这两个都可能不存在。所以按
       * 从精确到宽泛的顺序依次尝试,最后退到「任何含新建会话按钮的父容器」。
       *
       * @returns {Element|undefined} 可以插入入口按钮的容器
       */
      function findSidebar() {
        var candidates = [
          '[data-pane="sidebar"]',
          '[class*="sidebarCol"]',
          '[class*="sidebar_col"]',
          '[data-sidebar]',
          'aside',
          'nav',
        ];
        for (var i = 0; i < candidates.length; i++) {
          var column = document.querySelector(candidates[i]);
          if (!column) continue;
          var logoRow = column.querySelector("[class*='logoRow']");
          var target = logoRow ? logoRow.parentElement : column.firstElementChild;
          if (target) return target;
        }
        // 兜底:从「新建会话」按钮反向找它的容器
        var newBtn = document.querySelector("button[class*='newSession'], [class*='newSession']");
        if (newBtn) {
          var node = newBtn.parentElement;
          for (var k = 0; k < 4 && node; k++) {
            if (node.children && node.children.length >= 1) return node;
            node = node.parentElement;
          }
        }
        return undefined;
      }

      /**
       * 让挂载点成为定位容器。
       *
       * 覆盖层用 `position:absolute; inset:0` 铺满中栏,这依赖父级是定位元素;
       * 有些壳子的中栏是 `position:static`,此时 absolute 会退化成相对视口,
       * 覆盖层就会从左边缘 start、把侧边栏盖住(入口点不到)。所以父级不是
       * 定位元素时先给它 `position:relative`,并在卸载时还原原值。
       *
       * @returns {() => void} 还原函数
       */
      function makePositioned(el) {
        var style = window.getComputedStyle(el);
        if (style.position !== "static") return function () {};
        var previous = el.style.position;
        el.style.position = "relative";
        return function () { el.style.position = previous; };
      }

      function close() {
        document.documentElement.removeAttribute(ACTIVE_ATTR);
        if (entry) entry.removeAttribute("data-active");
      }

      function open() {
        if (!viewLayer || !viewLayer.isConnected) {
          var pane = findPane();
          if (!pane) return;
          viewLayer = document.createElement("div");
          viewLayer.setAttribute("data-dsh-news-view", "");
          viewLayer.style.position = "absolute";
          viewLayer.style.inset = "0";
          pane.appendChild(viewLayer);
          restorePane = makePositioned(pane);
          ReactDOMClient.createRoot(viewLayer).render(e(NewsApp, {}));
        }
        document.documentElement.setAttribute(ACTIVE_ATTR, "");
        if (entry) entry.setAttribute("data-active", "");
        document.dispatchEvent(new CustomEvent("dsh-panel-activate", { detail: "news" }));
      }

      function createEntry() {
        var button = document.createElement("button");
        button.type = "button";
        button.setAttribute(ENTRY_ATTR, "");
        button.className = "dn_legacyEntry";
        button.setAttribute("aria-label", PANEL_LABEL);
        button.innerHTML = '<span style="width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center">' + ICON_SVG + "</span><span>" + PANEL_LABEL + "</span>";
        button.addEventListener("click", function () {
          if (document.documentElement.hasAttribute(ACTIVE_ATTR)) close();
          else open();
        });
        return button;
      }

      function place() {
        var sidebar = findSidebar();
        if (!sidebar) {
          // 不再静默:记录失败次数,便于通过 __DSH_NEWS_DIAG__ 排查
          mountLegacy.failures = (mountLegacy.failures || 0) + 1;
          setDiag("failed", "legacy: 找不到侧栏容器(试过 data-pane/sidebarCol/aside/nav/newSession,都未命中)");
          return;
        }
        mountLegacy.failures = 0;
        if (root !== sidebar) root = sidebar;
        if (!entry) entry = createEntry();
        if (entry.parentElement !== root) {
          var newSession = root.querySelector("button[class*='newSession']");
          var anchor = newSession ? newSession.nextElementSibling : root.firstElementChild;
          if (anchor) root.insertBefore(entry, anchor);
          else root.appendChild(entry);
        }
        setDiag("legacy", "侧栏入口已注入 DOM");
      }

      var observer = new MutationObserver(function () { place(); });
      observer.observe(document.body, { childList: true, subtree: true });

      var onOtherPanel = function (event) {
        if (!document.documentElement.hasAttribute(ACTIVE_ATTR)) return;
        if (!event || !event.detail || event.detail === "news") return;
        close();
      };
      document.addEventListener("dsh-panel-activate", onOtherPanel);

      place();

      return function () {
        observer.disconnect();
        document.removeEventListener("dsh-panel-activate", onOtherPanel);
        close();
        if (viewLayer) { viewLayer.remove(); viewLayer = null; }
        restorePane();
        restorePane = function () {};
        if (entry) { entry.remove(); entry = null; }
      };
    }

    /* ============================================================
     * 插件入口
     * ============================================================ */

    // 必须声明 "slots": cordis 对未声明的服务属性直接抛错
    // (`cannot get property "slots" without inject`),会把整个插件打成 failed。
    // 服务没就绪时 apply 不会被调用,正好等价于"等壳子装好插槽再挂"。
    var inject = ["slots"];

    /**
     * 当前壳子走了哪条挂载路径 —— 排查「装了但侧边栏没出现」时先看这个
     * (浏览器控制台执行 `__DSH_NEWS_DIAG__`):
     *   mode = "official"  官方插槽(sidebar.panellist + main),壳体自己管按钮与切页
     *   mode = "legacy"    DOM 注入(老壳子没有那两个插槽)
     *   mode = "failed"    两条路都没挂上,reason 里是原因
     */
    var diag = { mode: "pending", reason: "", at: "" };
    try {
      Object.defineProperty(window, "__DSH_NEWS_DIAG__", { value: diag, configurable: true });
    } catch (_e) { /* ignore */ }

    function setDiag(mode, reason) {
      diag.mode = mode;
      diag.reason = reason || "";
      diag.at = new Date().toISOString();
    }

    function apply(ctx) {
      injectCss();
      var disposers = [];
      var disposed = false;

      // 记住 ctx,并尝试拿一次 layout 服务——返回按钮靠它切回会话。
      // 这里不声明 inject 依赖:拿不到就只是按钮没反应,不该让整个插件
      // 因为缺一个服务而卡在 pending。
      ctxRef = ctx;
      try {
        if (ctx && typeof ctx.get === "function") {
          var l = ctx.get("layout");
          if (l && typeof l.selectPanel === "function") layoutRef = l;
        }
      } catch (_e) { /* 服务未就绪,保持 null */ }

      var teardown = function () {
        for (var i = 0; i < disposers.length; i++) {
          try { disposers[i](); } catch (_e) { /* ignore */ }
        }
        disposers.length = 0;
      };

      // 先尝试官方插槽。壳子装 slots 有先后,所以失败后短轮询重试;
      // 轮询用尽仍挂不上 → 立刻降级 DOM 注入。降级条件是「官方没挂上」,
      // 而不是「插槽探测不到」——探测已改为乐观判定,不能再拿它当依据。
      var attempts = 0;
      var mounted = false;
      var tryOfficial = function () {
        if (disposed || mounted) return true;
        var found = probeSlots(ctx);
        if (!found) return false;
        var dispose = registerOfficialPanel(found);
        if (!dispose) return false;
        disposers.push(dispose);
        mounted = true;
        // 说明实际落到了哪个座位:conversation.view 标签页 / main 主区 / 侧栏入口
        var seat = found.conversationView && !found.__fellBack ? "conversation.view(会话区标签页)" : "main(主区兜底)";
        setDiag("official", PANEL_ID + " @ " + seat);
        try { console.info("[dsh-news] registered @", seat, JSON.stringify(found.found || found)); } catch (_e) { /* ignore */ }
        return true;
      };

      var goLegacy = function () {
        if (disposed || mounted) return;
        try {
          var unmount = mountLegacy();
          disposers.push(unmount);
          mounted = true;
          try { console.info("[dsh-news] legacy DOM mount"); } catch (_e) { /* ignore */ }
        } catch (err) {
          setDiag("failed", String((err && err.message) || err));
          try { console.warn("[dsh-news] mount failed:", err); } catch (_e) { /* ignore */ }
        }
      };

      if (!tryOfficial()) {
        var timer = setInterval(function () {
          attempts += 1;
          if (tryOfficial() || attempts >= 6) {
            clearInterval(timer);
            goLegacy();
          }
        }, 400);
        disposers.push(function () { clearInterval(timer); });
      }

      // 别的面板被激活时收尾(仅老壳子需要;官方模式由壳体管理)
      var onPanelActivate = function (event) {
        if (!event || !event.detail || event.detail === "news") return;
        // 官方模式下无需处理
      };
      document.addEventListener("dsh-panel-activate", onPanelActivate);
      disposers.push(function () { document.removeEventListener("dsh-panel-activate", onPanelActivate); });

      ctx.effect(function () {
        return function () {
          disposed = true;
          teardown();
        };
      }, "dsh-news: ui mounts");
    }

    exports.apply = apply;
    // 测试入口:Node 侧可以直接渲染这家组件,用真实 react/jsx-runtime 复现白屏
    exports.__test = { DigestView: DigestView, renderRefText: renderRefText };
    exports.inject = inject;
    exports.name = "dsh-news";
    return module.exports;
  },
});
