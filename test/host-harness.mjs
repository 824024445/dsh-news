/**
 * 宿主半集成验证:用一个假的 cordis ctx(只提供 webServer.register + effect)
 * 把 lib/index.js 按真实插件方式挂起来,再起一个真实 HTTP 服务,
 * 用真实请求验证 抓取 / 去重 / 退避 / SSRF / OPML / AI 简报 / 落盘持久化。
 *
 * 用法:
 *   node test/host-harness.mjs            # 全量(含一次真实 AI 调用)
 *   node test/host-harness.mjs --no-ai    # 跳过 AI 环节(无凭据时)
 *
 * 数据目录默认写工作区 news/,可用 DSH_NEWS_ROOT 指到临时目录避免污染。
 */

import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NO_AI = process.argv.includes("--no-ai");
const USE_TMP = process.argv.includes("--tmp");

const results = [];
function check(label, ok, detail) {
  results.push({ label, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log("[" + mark + "] " + label + (detail ? "  → " + detail : ""));
}

/** 记录一条跳过项:不计入通过也不计入失败。 */
function skip(label, why) {
  results.push({ label, ok: true, skipped: true, detail: why });
  console.log("[SKIP] " + label + (why ? "  → " + why : ""));
}

/** 假 cordis ctx:webServer.register 收集路由,effect 收集清理函数。 */
function makeCtx() {
  const routes = new Map();
  const disposers = [];
  const logs = [];
  const ctx = {
    logger: {
      info: (...args) => { logs.push(["info", args.join(" ")]); },
      warn: (...args) => { logs.push(["warn", args.join(" ")]); },
      error: (...args) => { logs.push(["error", args.join(" ")]); },
    },
    webServer: {
      register(route) {
        if (!route || route.kind !== "exact" || typeof route.path !== "string") throw new Error("bad route");
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
    },
  };
  return { ctx, routes, disposers, logs };
}

/** 把收集到的 exact 路由挂到真实 node:http 服务上。 */
function serve(routes, port) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handler = routes.get(url.pathname);
    if (!handler) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "route not found", path: url.pathname }));
      return;
    }
    Promise.resolve(handler(req, res)).catch((e) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
      }
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

async function boot(port) {
  const { ctx, routes, disposers, logs } = makeCtx();
  const mod = await import("../lib/index.js?" + Date.now()); // 每次全新实例,模拟重启
  mod.apply(ctx, {});
  const server = await serve(routes, port);
  return {
    mod,
    routes,
    logs,
    base: "http://127.0.0.1:" + port,
    async close() {
      await new Promise((r) => server.close(r));
      for (const d of disposers) { try { d(); } catch { /* ignore */ } }
    },
  };
}

async function api(base, path, body) {
  const res = await fetch(base + path, body === undefined
    ? undefined
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 可能是 OPML 文本 */ }
  return { status: res.status, json, text };
}

async function main() {
  let dataRoot = process.env.DSH_NEWS_ROOT;
  let tmpCreated = null;
  if (USE_TMP || !dataRoot) {
    tmpCreated = await mkdtemp(join(tmpdir(), "dsh-news-test-"));
    dataRoot = tmpCreated;
    process.env.DSH_NEWS_ROOT = dataRoot;
  }
  console.log("dataRoot =", dataRoot);
  console.log("node", process.version, "\n");

  const PORT = Number(process.env.DSH_NEWS_TEST_PORT || 18877);
  let app = await boot(PORT);
  check("插件挂载:注册了 15 条路由", app.routes.size === 15, app.routes.size + " 条");

  /* ---------- 1. 探活 ---------- */
  let r = await api(app.base, "/api/news/health");
  check("GET /health 200", r.status === 200 && r.json?.ok === true, "version=" + r.json?.version + " dataRoot=" + r.json?.dataRoot);
  if (NO_AI) {
    skip("AI 配置可解析(已指定 --no-ai)");
  } else {
    check("AI 配置可解析", r.json?.ai?.configured === true,
      r.json?.ai?.configured ? (r.json.ai.provider + "/" + r.json.ai.model) : (r.json?.ai?.error || ""));
  }

  /* ---------- 2. 订阅源管理 ---------- */
  r = await api(app.base, "/api/news/sources-upsert", { source: { name: "少数派", url: "https://sspai.com/feed", category: "科技" } });
  const sspai = r.json?.source;
  check("新增订阅源(真实 RSS)", r.status === 200 && r.json?.created === true, sspai?.name + " → " + sspai?.url);

  const dup = await api(app.base, "/api/news/sources-upsert", { source: { name: "少数派(重复)", url: "https://sspai.com/feed" } });
  check("重复订阅源被识别为更新而非新建", dup.json?.created === false, "sources=" + dup.json?.sources?.length);

  r = await api(app.base, "/api/news/sources-upsert", { source: { name: "Cloudflare Blog", url: "https://blog.cloudflare.com/rss/", category: "工程" } });
  check("新增第二个订阅源", r.status === 200 && r.json?.created === true, r.json?.source?.url);

  /* ---------- 3. SSRF 防护 ---------- */
  const ssrfCases = [
    ["http://127.0.0.1:64278/feed", "回环"],
    ["http://localhost/feed", "localhost"],
    ["http://192.168.1.1/feed", "私网"],
    ["http://169.254.169.254/latest/meta-data/", "云元数据"],
    ["file:///etc/passwd", "非 http 协议"],
  ];
  let ssrfBlocked = 0;
  const ssrfDetail = [];
  for (const [url, label] of ssrfCases) {
    const res = await api(app.base, "/api/news/sources-upsert", { source: { name: "ssrf", url } });
    const blocked = res.status === 400 && typeof res.json?.error === "string";
    if (blocked) ssrfBlocked++;
    ssrfDetail.push(label + ":" + (blocked ? "blocked" : "LEAKED"));
  }
  check("SSRF 防护:5/5 内网与非法目标被拒", ssrfBlocked === 5, ssrfDetail.join(" "));

  /* ---------- 4. 抓取入库 ---------- */
  r = await api(app.base, "/api/news/refresh", {});
  const firstAdded = r.json?.added ?? 0;
  check("手动刷新:真实抓取入库", r.status === 200 && firstAdded > 0,
    "added=" + firstAdded + " total=" + r.json?.total + " 用时=" +
    (r.json?.results || []).map((x) => x.name + ":" + (x.error || (x.fetched + "条"))).join(" / "));

  const items1 = await api(app.base, "/api/news/items?filter=all&limit=5");
  const sample = items1.json?.items?.[0];
  check("条目列表可读", (items1.json?.items?.length ?? 0) > 0,
    "total=" + items1.json?.total + " 首条=[" + sample?.sourceName + "] " + String(sample?.title).slice(0, 40) + " @" + String(sample?.publishedAt).slice(0, 10));
  check("条目结构完整(id/link/summary/publishedAt)",
    Boolean(sample?.id && sample?.link && sample?.publishedAt && typeof sample?.summary === "string"),
    "id=" + sample?.id + " summaryLen=" + (sample?.summary || "").length);

  r = await api(app.base, "/api/news/refresh", {});
  check("增量去重:二次刷新新增 0 条", (r.json?.added ?? -1) === 0, "added=" + r.json?.added + " total=" + r.json?.total);

  r = await api(app.base, "/api/news/refresh", { force: true });
  check("强制刷新仍不重复入库", (r.json?.added ?? -1) === 0, "total=" + r.json?.total);

  /* ---------- 5. 失败退避 ---------- */
  await api(app.base, "/api/news/sources-upsert", { source: { name: "坏源", url: "https://sspai.com/this-path-does-not-exist-404" } });
  r = await api(app.base, "/api/news/refresh", {});
  const bad = (r.json?.results || []).find((x) => x.name === "坏源");
  check("抓取失败有可读错误 + 退避时间", Boolean(bad && bad.ok === false && bad.retryAt),
    (bad?.error || "") + " | retryAt=" + (bad?.retryAt || "").slice(11, 19));

  r = await api(app.base, "/api/news/refresh", {});
  const badSkipped = (r.json?.results || []).find((x) => x.name === "坏源");
  check("退避期内跳过重试(不重复打网络)", badSkipped?.skipped === true, badSkipped?.reason || "");

  /* ---------- 6. 已读/标星 ---------- */
  const unreadBefore = items1.json?.stats?.unread ?? 0;
  const ids = (items1.json?.items || []).slice(0, 2).map((it) => it.id);
  r = await api(app.base, "/api/news/items-update", { ids, patch: { read: true, starred: true } });
  check("批量标记已读/标星", r.json?.updated === ids.length, "updated=" + r.json?.updated);
  const afterMark = await api(app.base, "/api/news/items?filter=unread&limit=1");
  check("未读数按标记数量减少", (afterMark.json?.stats?.unread ?? -1) === unreadBefore - ids.length,
    "unread " + unreadBefore + "→" + afterMark.json?.stats?.unread + ", starred=" + afterMark.json?.stats?.starred);
  const starred = await api(app.base, "/api/news/items?filter=starred&limit=10");
  check("标星筛选可取回", (starred.json?.items?.length ?? 0) === ids.length, "starred=" + starred.json?.items?.length);

  /* ---------- 7. OPML ---------- */
  const opml = `<?xml version="1.0"?><opml version="2.0"><body>
    <outline text="资讯">
      <outline type="rss" text="36氪" xmlUrl="https://www.36kr.com/feed"/>
      <outline type="rss" text="少数派(重复)" xmlUrl="https://sspai.com/feed"/>
      <outline type="rss" text="内网" xmlUrl="http://127.0.0.1/feed"/>
    </outline></body></opml>`;
  r = await api(app.base, "/api/news/opml-import", { opml });
  check("OPML 导入:新增 1 / 跳过 2(重复 + 内网)", r.json?.imported === 1 && r.json?.skipped === 2,
    "imported=" + r.json?.imported + " skipped=" + r.json?.skipped);

  const exported = await fetch(app.base + "/api/news/opml-export");
  const opmlText = await exported.text();
  check("OPML 导出含全部订阅源", (opmlText.match(/xmlUrl=/g) || []).length === 4 && opmlText.includes("<opml"),
    "xmlUrl 节点数=" + (opmlText.match(/xmlUrl=/g) || []).length);

  /* ---------- 8. AI 统一消费 ---------- */
  if (NO_AI) {
    console.log("[SKIP] AI 简报(已指定 --no-ai)");
  } else {
    const t0 = Date.now();
    r = await api(app.base, "/api/news/digest", { scope: "unread", markRead: false });
    const took = Math.round((Date.now() - t0) / 1000) + "s";
    if (r.status === 200 && r.json?.id) {
      const d = r.json;
      check("AI 生成统一消费简报", d.items?.length > 0,
        "id=" + d.id + " 耗时=" + took + " 模型=" + d.model?.provider + "/" + d.model?.model);
      check("简报含今日摘要", typeof d.brief === "string" && d.brief.length > 20, String(d.brief).slice(0, 80) + "…");
      check("按主题归类", Array.isArray(d.topics) && d.topics.length > 0,
        (d.topics || []).map((t) => t.name + "(" + t.itemIds.length + ")").join(", "));
      check("逐条一句话要点", (d.items || []).filter((it) => it.oneLine).length >= Math.min(3, d.items?.length || 0),
        (d.items || []).slice(0, 3).map((it) => "★" + it.importance + " " + it.oneLine).join(" | "));
      check("去重与重要性排序", Array.isArray(d.priorities) && d.priorities.length === d.items.length,
        "priorities=" + d.priorities?.length);
      const consumed = await api(app.base, "/api/news/items?filter=all&limit=300");
      const marked = (consumed.json?.items || []).filter((it) => typeof it.aiAt === "string" && it.aiAt !== "");
      check("简报消费过的条目打上 aiAt(7 天保留豁免)", marked.length > 0,
        "aiAt 条数=" + marked.length + ",其中 retention=ai 的=" + marked.filter((it) => it.retention === "ai").length);
      globalThis.__digestId = d.id;
    } else {
      check("AI 生成统一消费简报", false, "HTTP " + r.status + " " + (r.json?.error || r.text.slice(0, 200)));
    }
  }

  /* ---------- 9. 持久化 + 重启 ---------- */
  const before = {
    items: (await api(app.base, "/api/news/items?limit=1")).json?.total,
    digests: (await api(app.base, "/api/news/digests")).json?.items?.length,
    sources: (await api(app.base, "/api/news/sources")).json?.sources?.length,
  };
  await app.close();

  app = await boot(PORT);
  const after = {
    items: (await api(app.base, "/api/news/items?limit=1")).json?.total,
    digests: (await api(app.base, "/api/news/digests")).json?.items?.length,
    sources: (await api(app.base, "/api/news/sources")).json?.sources?.length,
  };
  check("重启后订阅源/条目/简报历史仍在",
    before.items === after.items && before.sources === after.sources && before.digests === after.digests,
    "items " + before.items + "→" + after.items + ", sources " + before.sources + "→" + after.sources + ", digests " + before.digests + "→" + after.digests);

  if (globalThis.__digestId) {
    const got = await api(app.base, "/api/news/digest-get?id=" + globalThis.__digestId);
    check("重启后可按 id 回看历史简报", got.status === 200 && got.json?.id === globalThis.__digestId,
      "title=" + got.json?.title);
  }

  /* ---------- 10. 路径/参数防护 ---------- */
  const traversal = await api(app.base, "/api/news/digest-get?id=../../etc/passwd");
  check("简报 id 路径穿越被拒", traversal.status === 400, traversal.json?.error);
  const notFound = await api(app.base, "/api/news/sources-delete", { id: "s_not-exist" });
  check("删除不存在的源返回 404 + 可读提示", notFound.status === 404, notFound.json?.error);

  await app.close();

  const failed = results.filter((x) => !x.ok);
  console.log("\n" + "=".repeat(64));
  console.log("总计 " + results.length + " 项," + (results.length - failed.length) + " 通过," + failed.length + " 失败");
  if (failed.length > 0) {
    for (const f of failed) console.log("  FAILED: " + f.label + " → " + f.detail);
  }
  if (tmpCreated && process.argv.includes("--keep") === false) {
    await rm(tmpCreated, { recursive: true, force: true });
  }
  console.log("=".repeat(64));
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("harness crashed:", e);
  process.exit(2);
});
