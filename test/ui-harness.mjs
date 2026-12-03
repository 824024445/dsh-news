/**
 * 浏览器半的「真实渲染」冒烟台。
 *
 * 不依赖完整 DSH 外壳:自己起一个同源 HTTP 服务,一边把宿主半(lib/index.js)
 * 的真路由挂上去,一边用 React 18 UMD 把 lib/client.js 注册出来的 main 页面
 * 渲染出来。于是 点条目 → 右栏阅读器 → 抓正文 这条链路是真的在跑,
 * 只是外壳(侧边栏/标签页)被最小化了。
 *
 * 用法:
 *   node test/ui-harness.mjs            # 起在 http://127.0.0.1:18960
 *   node test/ui-harness.mjs --keep     # 保留临时数据根
 *
 * 打开页面后可以用浏览器点开任意条目,检查右栏是否显示正文。
 */

import http from "node:http";
import { readFile, mkdtemp, mkdir, writeFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const KEEP = process.argv.includes("--keep");
const PORT = Number(process.env.DSH_NEWS_UI_PORT || 18960);
const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_FILE = join(HERE, "..", "lib", "client.js");

function makeCtx() {
  const routes = new Map();
  const ctx = {
    logger: { info: (...a) => console.log("[host]", ...a), warn: (...a) => console.warn("[host]", ...a), error: (...a) => console.error("[host]", ...a) },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    effect(fn) { const d = fn(); if (typeof d === "function") ctx.__disposers.push(d); },
    __disposers: [],
    __routes: routes,
  };
  return ctx;
}

function harnessHtml(width) {
  const frameOpen = width ? '<div id="frame" style="width:' + width + 'px;height:100%;outline:1px dashed #bbb"><div id="root"></div></div><pre id="dbg" style="position:fixed;left:0;bottom:0;z-index:9999;margin:0;padding:4px 6px;font:11px ui-monospace,monospace;background:#fff;border-top:1px solid #ddd"></pre>' : '<div id="root"></div>';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>dsh-news 阅读器冒烟台</title>
<style>html,body,#root{margin:0;padding:0;height:100%;background:#fff}</style>
</head><body>${frameOpen}
<script src="https://unpkg.com/react@18.3.1/umd/react.development.js"></script>
<script src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.development.js"></script>
<script>window.__ModuleLoader__ = { load: function (mod) { window.__pendingModule = mod; } };</script>
<script src="/client.js"></script>
<script>
(function () {
  var React = window.React;
  var ReactDOM = window.ReactDOM;
  function el(type, props, key) {
    var next = {};
    var children;
    var propKey;
    if (props) {
      for (var k in props) {
        if (k === "children") { children = props[k]; continue; }
        if (k === "key") { propKey = props[k]; continue; }
        next[k] = props[k];
      }
    }
    var finalKey = key !== undefined && key !== null ? key : propKey;
    if (finalKey !== undefined && finalKey !== null) next.key = finalKey;
    if (children === undefined) return React.createElement(type, next);
    return React.createElement(type, next, children);
  }
  var jsxRuntime = { jsx: el, jsxs: el, Fragment: React.Fragment };
  var requireShim = function (name) {
    if (name === "react") return React;
    if (name === "react-dom/client") return ReactDOM;
    if (name === "react/jsx-runtime") return jsxRuntime;
    throw new Error("harness: unknown module " + name);
  };
  var mod = window.__pendingModule;
  if (!mod) { document.body.textContent = "client bundle did not register"; return; }
  var exported = mod.factory(requireShim);
  var registrations = {};
  var slots = {
    inject: function (name, cb) { var d = cb(); return typeof d === "function" ? d : function () {}; },
    register: function (spec, component) { registrations[spec.name] = component; return function () {}; },
  };
  var ctx = {
    slots: slots,
    get: function () { return undefined; },
    effect: function (fn) { var d = fn(); if (typeof d === "function") window.addEventListener("unload", d); },
  };
  window.__HARNESS_DIAG__ = { ready: false, slots: Object.keys(registrations) };
  exported.apply(ctx);
  var Page = registrations["main"];
  window.__HARNESS_DIAG__.ready = Boolean(Page);
  window.__HARNESS_DIAG__.slots = Object.keys(registrations);
  if (!Page) { document.body.textContent = "main slot not registered"; return; }
  ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(Page));
  setInterval(function () {
    var dbg = document.getElementById("dbg");
    if (!dbg) return;
    function w(sel) {
      var el = document.querySelector(sel);
      if (!el) return "-";
      var r = el.getBoundingClientRect();
      return Math.round(r.width) + "@" + Math.round(r.left);
    }
    dbg.textContent = "side=" + w(".dn_side") + " main=" + w(".dn_main") + " right=" + w(".dn_right") +
      " stream=" + w(".dn_stream") + " card=" + w(".dn_stream .dn_card") + " article=" + w(".dn_article") +
      " | scrollX=" + document.documentElement.scrollWidth +
      " | digestAuto=" + (document.querySelector(".dn_time") ? document.querySelector(".dn_time").value : "-") +
      " | dialog=" + (document.querySelector(".dn_modal") ? (document.querySelector(".dn_modalTitle") || {}).textContent : "-") +
      " | srcRows=" + document.querySelectorAll(".dn_src").length +
      " | srcTitle=" + ((document.querySelectorAll(".dn_secTitle")[1] || {}).textContent || "-");
    if (window.__dbgLast !== dbg.textContent) {
      window.__dbgLast = dbg.textContent;
      console.log("[dbg] " + dbg.textContent);
    }
  }, 400);
  if (location.search.indexOf("cat=1") >= 0) {
    setTimeout(function () {
      var chip = document.querySelectorAll(".dn_chips .dn_chip")[1];
      if (chip) chip.click();
      console.log("cat: clicked chip", chip ? chip.textContent : "none");
    }, 900);
  }
  if (location.search.indexOf("digest=1") >= 0) {
    setTimeout(function () {
      var tab = document.querySelectorAll(".dn_rightTabs .dn_tab")[1];
      if (tab) tab.click();
    }, 900);
    setTimeout(function () {
      var hist = document.querySelector(".dn_histItem");
      if (hist) { hist.click(); console.log("digest: opened history item"); }
      else console.log("digest: no history item");
    }, 2200);
    setTimeout(function () {
      var brief = document.querySelector(".dn_brief");
      var firstRow = document.querySelector(".dn_rowMain");
      console.log("digest: rows=" + document.querySelectorAll(".dn_row").length +
        " refs=" + document.querySelectorAll(".dn_ref").length +
        " topics=" + document.querySelectorAll(".dn_topic").length +
        " topicItems=" + document.querySelectorAll(".dn_topicItem").length +
        " extLinks=" + document.querySelectorAll(".dn_rowSrc, .dn_topicExt").length +
        " | brief=" + (brief ? brief.textContent.slice(0, 80) : "-") +
        " | row1=" + (firstRow ? firstRow.textContent.slice(0, 40) : "-"));
      var secT = document.querySelector(".dn_digestCol .dn_secTitle");
      var secHead = document.querySelector(".dn_digestCol .dn_secHead");
      var sidebarH4 = document.querySelector(".dn_side h4");
      console.log("styles: secTitle x=" + (secT ? Math.round(secT.getBoundingClientRect().left) : "-") +
        " headX=" + (secHead ? Math.round(secHead.getBoundingClientRect().left) : "-") +
        " secTitleFs=" + (secT ? getComputedStyle(secT).fontSize : "-") +
        " secTitleMargin=" + (secT ? getComputedStyle(secT).margin : "-") +
        " sideFs=" + (sidebarH4 ? getComputedStyle(sidebarH4).fontSize : "-") +
        " briefW=" + (brief ? Math.round(brief.getBoundingClientRect().width) : "-") +
        " nameFs=" + (document.querySelector(".dn_digestName") ? getComputedStyle(document.querySelector(".dn_digestName")).fontSize : "-") +
        " | refBorder=" + (document.querySelector(".dn_ref") ? getComputedStyle(document.querySelector(".dn_ref")).borderTopWidth : "-") +
        " refBg=" + (document.querySelector(".dn_ref") ? getComputedStyle(document.querySelector(".dn_ref")).backgroundColor : "-") +
        " refValign=" + (document.querySelector(".dn_ref") ? getComputedStyle(document.querySelector(".dn_ref")).verticalAlign : "-") +
        " topicBorder=" + (document.querySelector(".dn_topic") ? getComputedStyle(document.querySelector(".dn_topic")).borderTopWidth : "-") +
        " topicBg=" + (document.querySelector(".dn_topic") ? getComputedStyle(document.querySelector(".dn_topic")).backgroundColor : "-") +
        " idx=" + (document.querySelector(".dn_rowIdx") ? document.querySelector(".dn_rowIdx").textContent : "-") +
        " | titleFont=" + (document.querySelector(".dn_digestName") ? getComputedStyle(document.querySelector(".dn_digestName")).fontFamily : "-") +
        " titleSize=" + (document.querySelector(".dn_digestName") ? getComputedStyle(document.querySelector(".dn_digestName")).fontSize : "-") +
        " briefSize=" + (brief ? getComputedStyle(brief).fontSize : "-") +
        " metaColor=" + (document.querySelector(".dn_digestMeta") ? getComputedStyle(document.querySelector(".dn_digestMeta")).color : "-") +
        " icons=" + document.querySelectorAll(".dn_extIcon").length);
    }, 3000);
  }
  if (location.search.indexOf("click=1") >= 0) {
    setTimeout(function () {
      var ref = document.querySelector(".dn_ref");
      if (ref) { ref.click(); console.log("click: ref " + ref.textContent); }
      else { console.log("click: no ref found"); }
    }, 3600);
    setTimeout(function () {
      var on = document.querySelector(".dn_rightTabs .dn_tab[data-on]");
      console.log("click: tab=" + (on ? on.textContent : "-") +
        " reader=" + Boolean(document.querySelector(".dn_reader")) +
        " article=" + Boolean(document.querySelector(".dn_article")));
    }, 6000);
  }
  if (location.search.indexOf("scrollfix=1") >= 0) {
    setTimeout(function () {
      var card = document.querySelector(".dn_stream .dn_cardTitle");
      if (card) card.click();
    }, 1200);
    setTimeout(function () {
      var body = document.querySelector(".dn_rightBody");
      if (body) body.scrollTop = 900;
      var tab = document.querySelectorAll(".dn_rightTabs .dn_tab")[1];
      if (tab) tab.click();
    }, 2200);
    setTimeout(function () {
      var hist = document.querySelector(".dn_histItem");
      if (hist) hist.click();
    }, 2600);
    setTimeout(function () {
      var body = document.querySelector(".dn_rightBody");
      console.log("scrollfix: scrollTop=" + (body ? Math.round(body.scrollTop) : "-") +
        " rows=" + document.querySelectorAll(".dn_row").length +
        " error=" + Boolean(document.querySelector(".dn_error")));
    }, 4200);
  }
  if (location.search.indexOf("backtest=1") >= 0) {
    setTimeout(function () {
      var tab = document.querySelectorAll(".dn_rightTabs .dn_tab")[1];
      if (tab) tab.click();
    }, 900);
    setTimeout(function () {
      var hist = document.querySelector(".dn_histItem");
      if (hist) hist.click();
    }, 1800);
    setTimeout(function () {
      var row = document.querySelector(".dn_rowMain");
      if (row) { row.click(); console.log("backtest: clicked row"); }
    }, 3000);
    setTimeout(function () {
      var on = document.querySelector(".dn_rightTabs .dn_tab[data-on]");
      var back = document.querySelector(".dn_readerBack");
      console.log("backtest: tab=" + (on ? on.textContent : "-") +
        " back=" + Boolean(back) +
        " titleFs=" + (document.querySelector(".dn_readerTitle") ? getComputedStyle(document.querySelector(".dn_readerTitle")).fontSize : "-") +
        " articleFs=" + (document.querySelector(".dn_article") ? getComputedStyle(document.querySelector(".dn_article")).fontSize : "-"));
      if (back) back.click();
    }, 4200);
    setTimeout(function () {
      var on = document.querySelector(".dn_rightTabs .dn_tab[data-on]");
      console.log("backtest: afterBack tab=" + (on ? on.textContent : "-") + " rows=" + document.querySelectorAll(".dn_row").length);
    }, 5200);
  }
  if (location.search.indexOf("edit=1") >= 0) {
    setTimeout(function () {
      var row = document.querySelector(".dn_src");
      if (!row) { console.log("edit: no source row"); return; }
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      var btn = row.querySelector(".dn_srcTools button");
      if (btn) btn.click();
      console.log("edit: clicked", Boolean(btn));
    }, 900);
  }
  if (location.search.indexOf("drag=1") >= 0) {
    setTimeout(function () {
      var handle = document.querySelector(".dn_split");
      if (!handle) { console.log("drag: no splitter"); return; }
      var r = handle.getBoundingClientRect();
      var x = r.left + r.width / 2;
      var y = r.top + 120;
      function ev(type, cx) {
        return new PointerEvent(type, { bubbles: true, cancelable: true, clientX: cx, clientY: y, pointerId: 1 });
      }
      handle.dispatchEvent(ev("pointerdown", x));
      window.dispatchEvent(ev("pointermove", x + 140));
      window.dispatchEvent(ev("pointerup", x + 140));
      console.log("drag: dispatched, main now", Math.round(document.querySelector(".dn_main").getBoundingClientRect().width));
    }, 1500);
  }
  if (location.search.indexOf("auto=1") >= 0) {
    setTimeout(function () {
      var first = document.querySelector(".dn_stream .dn_card .dn_cardTitle");
      if (first) first.click();
    }, 600);
  }
})();
</script>
</body></html>`;
}

function seedFromWorkspace() {
  const src = join(process.env.HOME || "", "CodeBuddy", "个人成长", "news", "items.json");
  // 优先用工作区里的真实条目,没有就退回两条固定样本
  return readFile(src, "utf8").then((text) => {
    const db = JSON.parse(text);
    const items = (db.items || [])
      .filter((it) => it.link && /^https?:/.test(it.link))
      .slice(0, 14)
      .map((it, index) => Object.assign({}, it, {
        read: index > 4,
        starred: index === 3,
        aiAt: index === 5 ? new Date(Date.now() - 3 * 86400000).toISOString() : it.aiAt,
        aiDigestId: index === 5 ? "d_seedui" : it.aiDigestId,
      }));
    return { version: 1, updatedAt: new Date().toISOString(), items };
  }).catch(() => ({
    version: 1,
    updatedAt: new Date().toISOString(),
    items: [{
      id: "i_ui_seed1", sourceId: "s_ui", sourceIds: ["s_ui"], sourceName: "界面新闻",
      category: "测试", title: "UI 冒烟:投资早报", link: "https://www.jiemian.com/article/15378934.html",
      guid: "ui1", author: "", publishedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(),
      summary: "订阅摘要兜底文本。", read: false, starred: false,
    }],
  }));
}

/** 一期固定简报:用于验证「简报里的要点/引用能跳回原文」。 */
function seedDigest(items) {
  const picked = items.slice(0, 6);
  const rows = picked.map((it, i) => ({
    id: it.id,
    ref: i + 1,
    title: it.title,
    link: it.link,
    sourceName: it.sourceName,
    publishedAt: it.publishedAt,
    oneLine: "要点 " + (i + 1) + ":" + String(it.title || "").slice(0, 22),
    importance: 5 - (i % 3),
    duplicateOf: i === 4 ? picked[0].id : null,
  }));
  return {
    id: "d_seedui",
    createdAt: new Date().toISOString(),
    scope: "unread",
    note: "",
    title: "冒烟简报:今日主线",
    brief: "验证用简报。第一条给出主线A[1],第二条补充B[2],后面几条合起来看C[3,5]。",
    topics: [
      { name: "主题一", summary: "主题一的一句话结论[1][2]", itemIds: rows.slice(0, 3).map((r) => r.id) },
      { name: "主题二", summary: "主题二的一句话结论[4]", itemIds: rows.slice(3).map((r) => r.id) },
    ],
    items: rows,
    priorities: rows.map((r) => r.id),
    model: { provider: "seed", model: "seed" },
    usage: null,
    itemCount: rows.length,
    jsonOk: true,
    parseNote: "",
    rawText: "",
  };
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "dsh-news-ui-"));
  process.env.DSH_NEWS_ROOT = root;
  const seeded = await seedFromWorkspace();
  await mkdir(root, { recursive: true });
  await mkdir(join(root, "digests"), { recursive: true });
  const useWorkspace = process.env.DSH_NEWS_UI_WORKSPACE === "1";
  const digest = seedDigest(seeded.items);
  if (!useWorkspace) {
  await writeFile(join(root, "digests", digest.id + ".json"), JSON.stringify(digest, null, 2));
  await writeFile(join(root, "digests", "index.json"), JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    items: [{
      id: digest.id,
      createdAt: digest.createdAt,
      title: digest.title,
      scope: digest.scope,
      itemCount: digest.itemCount,
      topicCount: digest.topics.length,
      provider: digest.model.provider,
      model: digest.model.model,
      preview: digest.brief.slice(0, 120),
    }],
  }, null, 2));
  }
  await writeFile(join(root, "items.json"), JSON.stringify(seeded, null, 2));
  await writeFile(join(root, "sources.json"), JSON.stringify({
    version: 1, updatedAt: new Date().toISOString(), settings: { autoRefreshMinutes: 1440, digestAutoTime: "08:30" },
    sources: [
      { id: "s_ui", name: "测试源A", url: "https://example.com/a", category: "科技", enabled: true, lastStatus: "ok" },
      { id: "s_ui2", name: "测试源B", url: "https://example.com/b", category: "工程", enabled: true, lastStatus: "ok" },
      { id: "s_ui3", name: "测试源C", url: "https://example.com/c", category: "科技", enabled: false, lastStatus: "ok" },
    ],
  }, null, 2));
  if (useWorkspace) {
    // 用工作区真实数据渲染(含 40 条简报),排查"只有真实数据才白屏"的问题
    const src = join(process.env.HOME || "", "CodeBuddy", "个人成长", "news");
    try {
      await copyFile(join(src, "items.json"), join(root, "items.json"));
      const srcDb = JSON.parse(await readFile(join(src, "sources.json"), "utf8"));
      srcDb.settings = Object.assign({}, srcDb.settings, { autoRefreshMinutes: 0, digestAutoTime: "" });
      await writeFile(join(root, "sources.json"), JSON.stringify(srcDb, null, 2));
      const versions = JSON.parse(await readFile(join(src, "digests", "index.json"), "utf8"));
      await writeFile(join(root, "digests", "index.json"), JSON.stringify(versions, null, 2));
      for (const row of (versions.items || []).slice(0, 5)) {
        await copyFile(join(src, "digests", row.id + ".json"), join(root, "digests", row.id + ".json"));
      }
      console.log("ui harness: 使用工作区真实数据 root=" + root);
    } catch (e) {
      console.error("workspace seed failed:", e.message);
    }
  }

  const ctx = makeCtx();
  const mod = await import("../lib/index.js?" + Date.now());
  mod.apply(ctx, {});

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(harnessHtml(Number(url.searchParams.get("w")) || 0));
      return;
    }
    if (url.pathname === "/client.js") {
      const text = await readFile(CLIENT_FILE, "utf8");
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
      return;
    }
    const handler = ctx.__routes.get(url.pathname);
    if (!handler) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "route not found", path: url.pathname }));
      return;
    }
    try {
      await handler(req, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
      }
    }
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  console.log("ui harness: http://127.0.0.1:" + PORT + "/");
  console.log("dataRoot =", root);
  console.log("条目数 =", seeded.items.length, "(点开第一条看右栏阅读器)");

  const shutdown = async () => {
    server.close();
    for (const d of ctx.__disposers) { try { d(); } catch { /* ignore */ } }
    if (!KEEP) await rm(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => { console.error("ui harness crashed:", e); process.exit(2); });
