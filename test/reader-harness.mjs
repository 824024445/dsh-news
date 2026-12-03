/**
 * 阅读器 + 7 天保留策略的黑盒验证。
 *
 * 和 host-harness 的区别:这里不抓订阅源,直接往临时数据根里种条目
 * (新/旧/收藏/AI 消费/历史简报引用),验证:
 *   - 7 天保留:普通过期条目被清,收藏与 AI 消费豁免
 *   - 历史简报回填 aiAt(老数据升级不丢条目)
 *   - /api/news/article 抓真实原文、抽块、落缓存、二次命中缓存
 *   - 参数防护(id 非法 / 条目不存在)
 *
 * 用法: node test/reader-harness.mjs [--keep]
 */

import http from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDigestDue } from "../lib/index.js";

const KEEP = process.argv.includes("--keep");
const results = [];
function check(label, ok, detail) {
  results.push({ label, ok, detail });
  console.log("[" + (ok ? "PASS" : "FAIL") + "] " + label + (detail ? "  → " + detail : ""));
}

function makeCtx() {
  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    effect(fn) { const d = fn(); if (typeof d === "function") ctx.__disposers.push(d); },
  };
  ctx.__disposers = [];
  ctx.__routes = routes;
  return ctx;
}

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

async function api(base, path, body) {
  const res = await fetch(base + path, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

function seedItems() {
  const base = {
    sourceId: "s_seed",
    sourceIds: ["s_seed"],
    sourceName: "种子源",
    category: "测试",
    summary: "这是订阅源里带的摘要,用来在正文抓取失败时兜底。",
    read: false,
    starred: false,
    guid: "",
    fetchedAt: iso(1 * HOUR),
  };
  return {
    version: 1,
    updatedAt: iso(0),
    items: [
      {
        ...base, id: "i_fresh01", title: "新条目:界面新闻投资早报", author: "",
        link: "https://www.jiemian.com/article/15378934.html", publishedAt: iso(2 * HOUR),
      },
      {
        ...base, id: "i_oldttl1", title: "8 天前的普通条目(应被清理)", guid: "g1",
        link: "https://example.com/old", publishedAt: iso(8 * DAY),
      },
      {
        ...base, id: "i_oldstar", title: "30 天前但已收藏(应保留)", starred: true, guid: "g2",
        link: "https://example.com/starred", publishedAt: iso(30 * DAY),
      },
      {
        ...base, id: "i_oldai01", title: "30 天前但 AI 消费过(应保留)", guid: "g3",
        link: "https://example.com/ai", publishedAt: iso(30 * DAY), aiAt: iso(20 * DAY), aiDigestId: "d_seed01",
      },
      {
        ...base, id: "i_nodate1", title: "没有发布时间且 30 天前入库(应清理)", guid: "g4",
        link: "https://example.com/nodate", publishedAt: "", fetchedAt: iso(30 * DAY),
      },
      {
        ...base, id: "i_backfill1", title: "历史简报引用过但没打标记(回填后应保留)", guid: "g5",
        link: "https://example.com/backfill", publishedAt: iso(20 * DAY),
      },
    ],
  };
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "dsh-news-reader-"));
  process.env.DSH_NEWS_ROOT = root;
  await mkdir(join(root, "digests"), { recursive: true });
  await writeFile(join(root, "items.json"), JSON.stringify(seedItems(), null, 2));
  await writeFile(join(root, "sources.json"), JSON.stringify({
    version: 1,
    updatedAt: iso(0),
    settings: { autoRefreshMinutes: 0 },
    sources: [{ id: "s_seed", name: "种子源", url: "https://example.com/feed", category: "测试", enabled: true }],
  }, null, 2));

  // 历史简报:引用 i_backfill1,升级后应该自动补 aiAt
  const digestCreatedAt = iso(10 * DAY);
  await writeFile(join(root, "digests", "index.json"), JSON.stringify({
    version: 1, items: [{ id: "d_seed01", createdAt: digestCreatedAt, title: "历史简报 1", scope: "unread", itemCount: 1, topicCount: 1, provider: "seed", model: "seed", preview: "" }],
  }, null, 2));
  await writeFile(join(root, "digests", "d_seed01.json"), JSON.stringify({
    id: "d_seed01", createdAt: digestCreatedAt, title: "历史简报 1", brief: "种子简报", topics: [],
    items: [{ id: "i_backfill1", ref: 1, title: "历史简报引用过但没打标记(回填后应保留)", oneLine: "x", importance: 3, duplicateOf: null }],
    priorities: ["i_backfill1"], model: { provider: "seed", model: "seed" }, itemCount: 1,
  }, null, 2));

  const PORT = Number(process.env.DSH_NEWS_TEST_PORT || 18881);
  const ctx = makeCtx();
  const mod = await import("../lib/index.js?" + Date.now());
  mod.apply(ctx, {});
  const server = await serve(ctx.__routes, PORT);
  const base = "http://127.0.0.1:" + PORT;
  console.log("dataRoot =", root, "\n");

  check("路由注册:15 条(含 /api/news/article)", ctx.__routes.size === 15, ctx.__routes.size + " 条");

  // 等启动维护(回填 + 裁剪)跑完
  let health = null;
  for (let i = 0; i < 40; i++) {
    health = (await api(base, "/api/news/health")).json;
    if (health && health.items !== undefined && health.items <= 4) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  check("health 暴露 7 天保留策略", health?.retention?.itemTtlDays === 7 && health?.retention?.keepStarred === true && health?.retention?.keepAiConsumed === true,
    JSON.stringify(health?.retention));

  const list = (await api(base, "/api/news/items?filter=all&limit=50")).json;
  const ids = (list?.items || []).map((it) => it.id);
  check("7 天修剪:过期普通条目被清理", !ids.includes("i_oldttl1") && !ids.includes("i_nodate1"), "剩下 " + ids.length + " 条: " + ids.join(","));
  check("7 天修剪:收藏条目保留", ids.includes("i_oldstar"));
  check("7 天修剪:AI 消费条目保留", ids.includes("i_oldai01"));
  check("历史简报回填 aiAt 后条目保留", ids.includes("i_backfill1") &&
    (list?.items || []).find((it) => it.id === "i_backfill1")?.aiAt === digestCreatedAt,
    "aiAt=" + (list?.items || []).find((it) => it.id === "i_backfill1")?.aiAt);

  const fresh = (list?.items || []).find((it) => it.id === "i_fresh01");
  check("条目返回 retention/expiresAt", fresh?.retention === "ttl" && typeof fresh?.expiresAt === "string",
    "retention=" + fresh?.retention + " expiresAt=" + String(fresh?.expiresAt).slice(0, 10));
  const starred = (list?.items || []).find((it) => it.id === "i_oldstar");
  check("收藏条目 retention=starred 且无过期时间", starred?.retention === "starred" && !starred?.expiresAt);

  /* ---------- 自动更新设置 ---------- */
  const set = await api(base, "/api/news/settings", { autoRefreshMinutes: 1440 });
  check("自动更新可设为每天(1440 分钟)", set.status === 200 && set.json?.settings?.autoRefreshMinutes === 1440,
    "settings=" + JSON.stringify(set.json?.settings));
  const health2 = (await api(base, "/api/news/health")).json;
  check("health 暴露自动更新与上次/下次刷新时间",
    health2?.autoRefreshMinutes === 1440 && typeof health2?.lastRefreshAt === "string" && health2.lastRefreshAt !== "",
    "last=" + String(health2?.lastRefreshAt).slice(0, 19) + " next=" + String(health2?.nextRefreshAt).slice(0, 19));
  const persisted = JSON.parse(await readFile(join(root, "sources.json"), "utf8"));
  check("自动更新设置落盘 sources.json",
    persisted?.settings?.autoRefreshMinutes === 1440 && persisted?.settings?.lastRefreshAt === health2.lastRefreshAt);

  /* ---------- 订阅源分类 ---------- */
  const recat = await api(base, "/api/news/sources-upsert", { source: { id: "s_seed", url: "https://example.com/feed", name: "种子源", category: "新分类", enabled: true } });
  const afterCat = (await api(base, "/api/news/items?filter=all&limit=50")).json;
  const catSet = new Set((afterCat?.items || []).map((it) => it.category));
  check("改源分类后已有条目同步", recat.status === 200 && catSet.has("新分类") && !catSet.has("测试"),
    "条目分类=" + Array.from(catSet).join(","));

  /* ---------- 每日简报 ---------- */
  const setDigest = await api(base, "/api/news/settings", { digestAutoTime: "08:30" });
  check("每日简报可设定生成时间", setDigest.status === 200 && setDigest.json?.settings?.digestAutoTime === "08:30",
    "settings=" + JSON.stringify(setDigest.json?.settings || setDigest.json));
  const health3 = (await api(base, "/api/news/health")).json;
  check("health 暴露简报定时与下次时间",
    health3?.digestAutoTime === "08:30" && typeof health3?.nextDigestAt === "string" && health3.nextDigestAt !== "",
    "next=" + String(health3?.nextDigestAt).slice(0, 19));
  const beforePartial = (await api(base, "/api/news/health")).json;
  await api(base, "/api/news/settings", { digestAutoTime: "09:15" });
  const afterPartial = (await api(base, "/api/news/health")).json;
  check("只改简报时间不会重置自动更新",
    afterPartial?.autoRefreshMinutes === 1440 && beforePartial?.autoRefreshMinutes === 1440,
    "autoRefresh " + beforePartial?.autoRefreshMinutes + "→" + afterPartial?.autoRefreshMinutes + ", digest=" + afterPartial?.digestAutoTime);

  const badTime = await api(base, "/api/news/settings", { digestAutoTime: "25:99" });
  check("非法时间被拒(400)", badTime.status === 400, badTime.json?.error);

  const nowMs = Date.now();
  const dayAgo = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  check("到期判断:今天已过点且昨天生成过 → 该生成",
    isDigestDue({ digestAutoTime: "00:01", lastDigestAt: dayAgo }, nowMs) === true);
  check("到期判断:今天已生成过 → 不重复",
    isDigestDue({ digestAutoTime: "00:01", lastDigestAt: new Date(nowMs).toISOString() }, nowMs) === false);
  const ahead = new Date(nowMs + 10 * 60 * 1000);
  const aheadTime = String(ahead.getHours()).padStart(2, "0") + ":" + String(ahead.getMinutes()).padStart(2, "0");
  check("到期判断:还没到点 → 不生成",
    isDigestDue({ digestAutoTime: aheadTime, lastDigestAt: dayAgo }, nowMs) === false, "time=" + aheadTime);
  check("到期判断:刚失败过 30 分钟内不重试",
    isDigestDue({ digestAutoTime: "00:01", lastDigestAt: dayAgo, lastDigestAttemptAt: new Date(nowMs - 5 * 60000).toISOString() }, nowMs) === false);
  check("到期判断:未配置时间 → 关闭",
    isDigestDue({ digestAutoTime: "" }, nowMs) === false);

  /* ---------- 正文抽取 ---------- */
  const t0 = Date.now();
  let art = await api(base, "/api/news/article?id=i_fresh01");
  const took = Date.now() - t0;
  check("GET /article 抓取并抽取正文", art.status === 200 && art.json?.blocks?.length > 2 && art.json?.textLength > 200,
    "status=" + art.status + " blocks=" + art.json?.blocks?.length + " 字数=" + art.json?.textLength + " 用时=" + took + "ms 抽取器=" + art.json?.extractor);
  const firstParagraph = (art.json?.blocks || []).find((b) => b.type === "p");
  check("抽取结果第一段是正文而不是导航", Boolean(firstParagraph && !/^(登录|首页|消息|我的)/.test(firstParagraph.text)),
    String(firstParagraph?.text || "").slice(0, 60));
  check("首次抓取 cached=false", art.json?.cached === false);

  const second = await api(base, "/api/news/article?id=i_fresh01");
  check("二次打开命中本地缓存", second.status === 200 && second.json?.cached === true && second.json?.blocks?.length === art.json?.blocks?.length,
    "cached=" + second.json?.cached + " 用时=" + (Date.now() - t0) + "ms(累计)");

  const cachedFiles = await readdir(join(root, "articles")).catch(() => []);
  check("正文缓存落盘到 news/articles/", cachedFiles.includes("i_fresh01.json"), cachedFiles.join(","));

  const forced = await api(base, "/api/news/article?id=i_fresh01&force=1");
  check("force=1 重新抓取(不读缓存)", forced.status === 200 && forced.json?.cached === false);

  const badId = await api(base, "/api/news/article?id=../../etc/passwd");
  check("非法条目 id 被拒(400)", badId.status === 400, badId.json?.error);
  const missing = await api(base, "/api/news/article?id=i_deadbeef");
  check("不存在的条目返回 404 + 可读提示", missing.status === 404, missing.json?.error);

  /* ---------- 清理 ---------- */
  server.close();
  for (const d of ctx.__disposers) { try { d(); } catch { /* ignore */ } }

  const failed = results.filter((r) => !r.ok);
  console.log("\n" + "=".repeat(60));
  console.log("总计 " + results.length + " 项," + (results.length - failed.length) + " 通过," + failed.length + " 失败");
  for (const f of failed) console.log("  FAILED: " + f.label + " → " + f.detail);
  console.log("=".repeat(60));
  if (!KEEP) await rm(root, { recursive: true, force: true });
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error("harness crashed:", e); process.exit(2); });
