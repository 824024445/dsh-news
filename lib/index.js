/**
 * @module @wangduo829/dsh-news
 *
 * DSH Cordis 插件宿主半:工作区内的「资讯模块」后端。
 *
 * 职责:
 *   1. 订阅源管理(增删改查 + 启用开关 + OPML 导入导出),落盘 news/sources.json
 *   2. 抓取入库(服务端拉 RSS 2.0 / Atom / RDF,guid·link 哈希去重,增量入库,
 *      失败指数退避 + 错误状态),条目落盘 news/items.json
 *   3. AI 统一消费(批量摘要 / 主题归类 / 逐条一句话 / 去重与重要性排序),
 *      结果落盘 news/digests/,可回看历史
 *   4. 同源 HTTP 路由 /api/news/*,供浏览器半(侧边栏「资讯」页)调用
 *
 * 路由(共 14 条):
 *   /api/news/health         — GET  探活 + 计数 + AI 配置可见性
 *   /api/news/sources        — GET  订阅源列表(含状态/失败原因)
 *   /api/news/sources-upsert — POST {source:{id?,name,url,category,enabled}}
 *   /api/news/sources-delete — POST {id}
 *   /api/news/opml-import    — POST {opml} 或 {text} 导入 OPML
 *   /api/news/opml-export    — GET  导出 OPML
 *   /api/news/refresh        — POST {id?|all, force?} 手动刷新
 *   /api/news/items          — GET  ?filter=unread|all|starred&sourceId&category&q&limit&offset
 *   /api/news/items-update   — POST {ids:[], patch:{read?,starred?}}
 *   /api/news/digest         — POST {ids?|scope, note?} 生成一次 AI 统一消费结果
 *   /api/news/digest-get     — GET  ?id= 回看单个简报
 *   /api/news/digests        — GET  简报历史索引
 *   /api/news/settings       — POST {autoRefreshMinutes} 定时刷新开关
 *   /api/news/ai-config      — GET  AI 侧实际使用的 provider/model(不含密钥)
 *
 * 安全:所有路由仅允许回环访问;订阅源抓取做 SSRF 防护(私网/回环/链路本地
 * 目标一律拒绝,含重定向的逐跳校验);报错给可读中文提示,不泄露密钥。
 */

import { readFile, writeFile, readdir, stat, mkdir, rename } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";

/** 稳定的 cordis 插件名。 */
export const name = "dsh-news";

/**
 * 不声明顶层 inject。
 *
 * 早期版本写的是 `export const inject = ["webServer"]`,但那是“我挂载前必须已有
 * webServer”的强声明。桌面 App 的启动栈里服务是渐进就绪的,插件若排在前头就会
 * 一直等下去,entry 永远停在 loading —— 表现为 `web boot: 1 entry did not
 * activate @wangduo829/dsh-news: loading`。
 *
 * 正确做法与 dsh-image-gen 一致:不在顶层声明,inject 放到 apply 里用
 * `ctx.inject([...], cb)` 延迟获取,服务就绪后才注册路由。
 */

/** 插件版本(health 里回显,便于对照加载的是哪一份代码)。 */
const VERSION = "0.1.0";

/* ============================================================
 * 数据根目录:优先级 1) DSH_NEWS_ROOT 2) config.dataRoot 3) 工作区 news/
 * ============================================================ */

function dataRoot(config) {
  if (process.env.DSH_NEWS_ROOT && typeof process.env.DSH_NEWS_ROOT === "string") {
    return process.env.DSH_NEWS_ROOT;
  }
  if (config?.dataRoot && typeof config.dataRoot === "string") return config.dataRoot;
  var here = dirname(fileURLToPath(import.meta.url));
  // 从插件目录向上找「工作区根」:含 .dsh-plugins/dsh-news 的那一层。
  // 直接从 dirname 数层级在「插件被复制进 profile 的 node_modules」时会算错
  // (会把 node_modules/@wangduo13 当成工作区),所以改成逐层探测。
  var probe = dirname(here);
  for (var i = 0; i < 8; i++) {
    if (existsSync(join(probe, ".dsh-plugins", "dsh-news"))) {
      return join(probe, "news");
    }
    var up = dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  // 兜底:用户主目录下的固定位置,至少不会落到 node_modules 里
  try {
    return join(process.env.HOME || probe, "news");
  } catch {
    return join(probe, "news");
  }
}

/* ============================================================
 * 路由表
 * ============================================================ */

const ROUTES = {
  health: "/api/news/health",
  sources: "/api/news/sources",
  sourcesUpsert: "/api/news/sources-upsert",
  sourcesDelete: "/api/news/sources-delete",
  opmlImport: "/api/news/opml-import",
  opmlExport: "/api/news/opml-export",
  refresh: "/api/news/refresh",
  items: "/api/news/items",
  itemsUpdate: "/api/news/items-update",
  digest: "/api/news/digest",
  digestGet: "/api/news/digest-get",
  digests: "/api/news/digests",
  settings: "/api/news/settings",
  aiConfig: "/api/news/ai-config",
};

/* ============================================================
 * 基础工具
 * ============================================================ */

function writeJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  res.end(payload);
}

function writeText(res, status, contentType, text) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  res.end(text);
}

async function readJsonBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw === "") { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("请求体不是合法 JSON")); }
    });
    req.on("error", reject);
  });
}

function sha1(text) {
  return createHash("sha1").update(String(text)).digest("hex");
}

function nowIso() {
  return new Date().toISOString();
}

/** 原子写:先写 .tmp 再 rename,避免进程中断留下半个文件。 */
async function atomicWrite(file, text) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file);
}

function readJsonSafe(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/* ============================================================
 * 回环守卫(仅允许本机 Web GUI 调用)
 * ============================================================ */

function isIPv4Loopback(v4) {
  const parts = v4.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}
function isLoopbackAddress(address) {
  if (address === undefined) return false;
  const n = address.toLowerCase();
  if (n === "::1") return true;
  if (n.startsWith("::ffff:")) return isIPv4Loopback(n.slice(7));
  return isIPv4Loopback(n);
}
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  return isIPv4Loopback(hostname);
}
function isLoopbackRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  let hostUrl;
  try { hostUrl = new URL("http://" + host); } catch { return false; }
  if (!isLoopbackHostname(hostUrl.hostname)) return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  return true;
}

/* ============================================================
 * SSRF 防护:订阅源抓取只允许公网 http(s) 目标
 * ============================================================ */

/** 允许访问内网/回环的主机名白名单(默认空;DSH_NEWS_ALLOW_PRIVATE_HOSTS=a,b)。 */
function privateAllowlist() {
  const raw = process.env.DSH_NEWS_ALLOW_PRIVATE_HOSTS;
  if (!raw || typeof raw !== "string") return new Set();
  return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;                       // 链路本地(含云元数据 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;              // CGNAT
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;                                     // 组播 / 保留
  return false;
}

function isPrivateAddress(ip) {
  const raw = String(ip || "").toLowerCase();
  if (raw === "" ) return true;
  if (raw.includes(":")) {
    const v6 = raw.replace(/^\[|\]$/g, "");
    if (v6 === "::" || v6 === "::1") return true;
    if (v6.startsWith("fe8") || v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb")) return true; // fe80::/10
    if (v6.startsWith("fc") || v6.startsWith("fd")) return true;   // 唯一本地地址
    if (v6.startsWith("::ffff:")) return isPrivateIPv4(v6.slice(7));
    return false;
  }
  return isPrivateIPv4(raw);
}

function isIpLiteral(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * 校验外发目标:协议白名单 + 拒绝私网字面量/私网域名/私网 DNS 解析结果。
 * @param {string} urlStr 待抓取地址
 * @returns {Promise<URL>} 校验通过的 URL
 */
async function assertPublicTarget(urlStr) {
  let url;
  try { url = new URL(String(urlStr)); } catch { throw new Error("链接格式不合法,需要 http(s):// 开头"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http/https 订阅地址");
  if (url.username || url.password) throw new Error("订阅地址不允许携带用户名密码");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "") throw new Error("订阅地址缺少主机名");
  const allow = privateAllowlist();
  if (allow.has(host)) return url;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("出于安全考虑,拒绝抓取内网/本机地址(" + host + ")");
  }
  let addresses;
  if (isIpLiteral(host)) {
    addresses = [host];
  } else {
    try {
      const records = await dnsLookup(host, { all: true, verbatim: true });
      addresses = records.map((r) => r.address);
    } catch (e) {
      throw new Error("域名解析失败(" + host + "):" + (e?.code || e?.message || "unknown"));
    }
  }
  if (addresses.length === 0) throw new Error("域名解析无结果(" + host + ")");
  for (const addr of addresses) {
    if (isPrivateAddress(addr)) {
      throw new Error("出于安全考虑,拒绝抓取内网/回环地址(" + host + " → " + addr + ")");
    }
  }
  return url;
}

/* ============================================================
 * RSS / Atom 解析(服务端,零依赖)
 * ============================================================ */

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function safeCodePoint(code) {
  try { return String.fromCodePoint(code); } catch { return ""; }
}

function stripTags(str) {
  return decodeXmlEntities(
    String(str || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapCdata(raw) {
  return String(raw || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) => inner);
}

/** 取块内第一个 <tag>…</tag> 的原始内容。 */
function pickTag(block, tag) {
  const m = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i").exec(block);
  return m ? m[1] : "";
}

/** 取块内所有 <tag …/> 标签的完整字符串(用于 atom link 的 rel 判定)。 */
function pickTags(block, tag) {
  return block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?/?>", "gi")) || [];
}

function attrValue(tagText, attr) {
  const m = new RegExp("\\b" + attr + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", "i").exec(tagText);
  if (!m) return "";
  return m[1] ? (m[2] !== undefined ? m[2] : m[3]) : "";
}

/** 从一段可能带 CDATA/HTML 的文本里取纯文本摘要。 */
/**
 * 把一段订阅内容压成纯文本摘要。
 *
 * 顺序很关键:很多源把 HTML 当**实体**转义后塞进 <description>(`&lt;a href=…&gt;`),
 * 若先删标签再解实体,转义后的标签会原样留在摘要里。所以这里做两轮
 * 「解实体 → 删标签」,同时覆盖完全转义与二次转义两种写法;轮数固定,
 * 不会因为畸形输入无限展开。
 *
 * @param {string} raw 原始片段(可含 CDATA/实体/HTML)
 * @param {number} max 截断长度
 * @returns {string} 纯文本摘要
 */
function toSummary(raw, max) {
  let text = unwrapCdata(raw);
  for (let round = 0; round < 2; round += 1) {
    text = decodeXmlEntities(text)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ");
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function parseDate(raw) {
  const text = String(raw || "").trim();
  if (text === "") return "";
  const ms = Date.parse(text);
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  // 兼容 "2026-10-26 10:00:00" 这类非标准写法
  const normalized = text.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2:00");
  const ms2 = Date.parse(normalized);
  return Number.isFinite(ms2) ? new Date(ms2).toISOString() : "";
}

/**
 * 解析 RSS 2.0 / RSS 1.0(RDF)/ Atom。
 * @param {string} text 原始 XML
 * @returns {{feedTitle:string, items:Array}} 统一条目结构(未含来源信息)
 */
function parseFeed(text) {
  const xml = String(text || "");
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml) && !/<rdf:RDF[\s>]/i.test(xml);
  const feedTitle = toSummary(pickTag(xml, "title"), 120);

  const blocks = [];
  const reItem = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = reItem.exec(xml)) !== null) blocks.push({ block: m[1], kind: "rss" });
  if (blocks.length === 0) {
    const reEntry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
    while ((m = reEntry.exec(xml)) !== null) blocks.push({ block: m[1], kind: "atom" });
  }

  const items = [];
  for (const { block, kind } of blocks.slice(0, 60)) {
    const title = toSummary(pickTag(block, "title"), 300);
    let link = "";
    let guid = "";
    let published = "";
    let author = "";
    let summary = "";

    if (kind === "atom") {
      // atom: <link rel="alternate" href="..."> 优先,其次任意 href
      const linkTags = pickTags(block, "link");
      let alt = "";
      let any = "";
      for (const tag of linkTags) {
        const href = attrValue(tag, "href");
        if (!href) continue;
        if (!any) any = href;
        const rel = attrValue(tag, "rel") || "alternate";
        if (rel === "alternate") { alt = href; break; }
      }
      link = decodeXmlEntities(alt || any);
      guid = toSummary(pickTag(block, "id"), 400);
      published = pickTag(block, "published") || pickTag(block, "updated");
      author = toSummary(pickTag(block, "name"), 80);
      summary = pickTag(block, "summary") || pickTag(block, "content");
    } else {
      link = decodeXmlEntities(unwrapCdata(pickTag(block, "link")).trim());
      if (link === "") {
        // RDF: <link rdf:resource="..."/> 或 atom:link
        const linkTags = pickTags(block, "link");
        for (const tag of linkTags) {
          const href = attrValue(tag, "href") || attrValue(tag, "rdf:resource") || attrValue(tag, "resource");
          if (href) { link = decodeXmlEntities(href); break; }
        }
      }
      if (link === "") {
        const linkTags = pickTags(block, "atom:link");
        for (const tag of linkTags) {
          const href = attrValue(tag, "href") || attrValue(tag, "rdf:resource") || attrValue(tag, "resource");
          if (href) { link = decodeXmlEntities(href); break; }
        }
      }
      guid = toSummary(pickTag(block, "guid"), 400);
      published = pickTag(block, "pubDate") || pickTag(block, "dc:date") || pickTag(block, "date") || pickTag(block, "published");
      author = toSummary(pickTag(block, "dc:creator") || pickTag(block, "author"), 80);
      summary = pickTag(block, "content:encoded") || pickTag(block, "description") || pickTag(block, "summary");
    }

    const cleanTitle = title || "(无标题)";
    if (!link && !guid && !title) continue;
    items.push({
      title: cleanTitle,
      link: link.trim(),
      guid: guid.trim(),
      author,
      publishedAt: parseDate(published),
      summary: toSummary(summary, 500),
    });
  }

  return { feedTitle, isAtom, items };
}

/* ============================================================
 * 采集:抓取 + 逐跳 SSRF 校验
 * ============================================================ */

const FETCH_UA = "dsh-news/" + VERSION + " (+loopback; feed reader)";
const FETCH_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5";
const MAX_FEED_BYTES = 3 * 1024 * 1024;

async function fetchTextGuarded(urlStr, { timeoutMs = 12000, maxRedirects = 4 } = {}) {
  let current = String(urlStr);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await assertPublicTarget(current);       // 每一跳都重新校验
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let resp;
    try {
      resp = await fetch(target.toString(), {
        signal: ac.signal,
        redirect: "manual",
        headers: { "user-agent": FETCH_UA, accept: FETCH_ACCEPT, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
      });
    } catch (e) {
      clearTimeout(timer);
      if (e?.name === "AbortError") throw new Error("抓取超时(" + timeoutMs + "ms)");
      const cause = e?.cause?.code || e?.code || e?.message || "unknown";
      throw new Error("网络请求失败:" + cause);
    }
    clearTimeout(timer);

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) throw new Error("服务端返回 " + resp.status + " 但没有 Location");
      current = new URL(location, target).toString();
      continue;
    }
    if (!resp.ok) throw new Error("抓取失败:HTTP " + resp.status);

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_FEED_BYTES) throw new Error("订阅内容过大(>" + Math.round(MAX_FEED_BYTES / 1024) + "KB)");
    const contentType = resp.headers.get("content-type") || "";
    return { text: buf.toString("utf8"), contentType, finalUrl: target.toString() };
  }
  throw new Error("重定向次数过多(>" + maxRedirects + ")");
}

/* ============================================================
 * 存储层:news/sources.json + news/items.json + news/digests/
 * ============================================================ */

const MAX_ITEMS = 3000;
const ITEM_TTL_DAYS = 120;

function createStore(root) {
  const sourcesFile = join(root, "sources.json");
  const itemsFile = join(root, "items.json");
  const digestDir = join(root, "digests");
  const digestIndexFile = join(digestDir, "index.json");

  let sources = null;
  let items = null;

  function loadSources() {
    if (sources !== null) return sources;
    const raw = readJsonSafe(sourcesFile, null);
    sources = {
      version: 1,
      updatedAt: raw?.updatedAt || "",
      settings: {
        autoRefreshMinutes: Number(raw?.settings?.autoRefreshMinutes) || 0,
      },
      sources: Array.isArray(raw?.sources) ? raw.sources : [],
    };
    return sources;
  }

  function loadItems() {
    if (items !== null) return items;
    const raw = readJsonSafe(itemsFile, null);
    items = {
      version: 1,
      updatedAt: raw?.updatedAt || "",
      items: Array.isArray(raw?.items) ? raw.items : [],
    };
    return items;
  }

  async function saveSources() {
    const db = loadSources();
    db.updatedAt = nowIso();
    await atomicWrite(sourcesFile, JSON.stringify(db, null, 2));
  }

  async function saveItems() {
    const db = loadItems();
    db.updatedAt = nowIso();
    await atomicWrite(itemsFile, JSON.stringify(db, null, 2));
  }

  function loadDigestIndex() {
    const raw = readJsonSafe(digestIndexFile, null);
    return { version: 1, items: Array.isArray(raw?.items) ? raw.items : [] };
  }

  async function saveDigestIndex(index) {
    await atomicWrite(digestIndexFile, JSON.stringify(index, null, 2));
  }

  /** 读盘后重整:去重 + 按发布时间倒序 + 上限裁剪 + 过期淘汰。 */
  function normalizeItems() {
    const db = loadItems();
    const seen = new Set();
    const list = [];
    for (const it of db.items) {
      if (!it || typeof it.id !== "string" || seen.has(it.id)) continue;
      seen.add(it.id);
      list.push(it);
    }
    const cutoff = Date.now() - ITEM_TTL_DAYS * 24 * 3600 * 1000;
    const kept = list.filter((it) => {
      // 标星的永久保留
      if (it.starred === true) return true;
      const ts = Date.parse(it.publishedAt || "") || 0;
      // 有发布时间的按 TTL 淘汰;没有发布时间的退到入库时间再判。
      // 原先是 ts===0 一律保留,导致恶意 feed 只要省略 <pubDate>
      // 就能让条目永久驻留、且始终排在列表最前(DoS)。
      if (ts !== 0) return ts >= cutoff;
      const fetched = Date.parse(it.fetchedAt || "") || 0;
      return fetched !== 0 && fetched >= cutoff;
    });
    kept.sort((a, b) => (Date.parse(b.publishedAt || b.fetchedAt || "") || 0) - (Date.parse(a.publishedAt || a.fetchedAt || "") || 0));
    db.items = kept.slice(0, MAX_ITEMS);
    return db;
  }

  return {
    root,
    sourcesFile,
    itemsFile,
    digestDir,
    loadSources,
    loadItems,
    saveSources,
    saveItems,
    loadDigestIndex,
    saveDigestIndex,
    normalizeItems,
  };
}

/* ============================================================
 * 订阅源工具
 * ============================================================ */

const MAX_SOURCES = 200;

function normalizeCategory(raw) {
  const text = String(raw || "").trim();
  return text === "" ? "未分类" : text.slice(0, 40);
}

function normalizeSourceName(raw, url) {
  const text = String(raw || "").trim();
  if (text !== "") return text.slice(0, 80);
  try { return new URL(url).hostname.replace(/^www\./, "").slice(0, 80); } catch { return "未命名源"; }
}

function sourceIdOf(url) {
  return "s_" + sha1(url).slice(0, 10);
}

function canonicalFeedUrl(raw) {
  const url = new URL(String(raw).trim());
  url.hash = "";
  // 去掉常见追踪参数,避免同源不同串
  const drop = [];
  url.searchParams.forEach((_v, k) => { if (/^(utm_|spm|from|ref|source)$/i.test(k)) drop.push(k); });
  for (const k of drop) url.searchParams.delete(k);
  return url.toString();
}

/* ============================================================
 * 去重键与条目 ID
 * ============================================================ */

function canonicalLink(raw) {
  const text = String(raw || "").trim();
  if (text === "") return "";
  try {
    const url = new URL(text);
    url.hash = "";
    const drop = [];
    url.searchParams.forEach((_v, k) => { if (/^(utm_|spm|from|ref|fbclid|gclid)$/i.test(k)) drop.push(k); });
    for (const k of drop) url.searchParams.delete(k);
    let out = url.toString();
    if (out.endsWith("/")) out = out.slice(0, -1);
    return out.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

/** 条目 ID:guid > 规范化链接 > 来源+标题。跨源同文只保留一条。 */
function itemIdOf(item) {
  const guidText = String(item.guid || "").trim();
  const linkText = canonicalLink(item.link);
  if (guidText !== "") return "i_" + sha1("guid:" + guidText).slice(0, 16);
  if (linkText !== "") return "i_" + sha1("link:" + linkText).slice(0, 16);
  return "i_" + sha1("title:" + (item.sourceId || "") + "|" + String(item.title || "").toLowerCase()).slice(0, 16);
}

/* ============================================================
 * 刷新(抓取 + 增量入库 + 退避)
 * ============================================================ */

function backoffMs(failCount) {
  const base = 60 * 1000;                    // 1 分钟
  const cap = 6 * 60 * 60 * 1000;            // 6 小时
  return Math.min(cap, base * Math.pow(2, Math.max(0, failCount - 1)));
}

async function refreshOne(store, source, { force = false } = {}) {
  const now = Date.now();
  if (!force && source.nextAllowedAt && (Date.parse(source.nextAllowedAt) || 0) > now) {
    return {
      id: source.id,
      name: source.name,
      skipped: true,
      reason: "失败退避中,下次可重试 " + new Date(source.nextAllowedAt).toLocaleString("zh-CN"),
      added: 0,
    };
  }

  const startedAt = Date.now();
  let result;
  try {
    const { text, finalUrl } = await fetchTextGuarded(source.url);
    const parsed = parseFeed(text);
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) {
      // 抓到了内容却不是 feed:给一个可读判断,避免"成功但 0 条"
      const looksHtml = /<html[\s>]/i.test(text.slice(0, 2000));
      throw new Error(looksHtml ? "该地址返回的是网页而不是 RSS/Atom(检查是否给了订阅地址)" : "订阅内容里没有可解析的条目");
    }
    const added = ingestItems(store, source, parsed.items);
    source.lastStatus = "ok";
    source.lastError = "";
    source.lastFetchAt = nowIso();
    source.lastOkAt = source.lastFetchAt;
    source.failCount = 0;
    source.nextAllowedAt = "";
    source.title = parsed.feedTitle || source.title || source.name;
    source.finalUrl = finalUrl;
    source.itemCount = store.loadItems().items.filter((it) => it.sourceId === source.id).length;
    result = {
      id: source.id,
      name: source.name,
      ok: true,
      added,
      fetched: parsed.items.length,
      feedTitle: parsed.feedTitle,
      ms: Date.now() - startedAt,
    };
  } catch (e) {
    source.failCount = Number(source.failCount || 0) + 1;
    source.lastStatus = "error";
    source.lastError = e?.message || String(e);
    source.lastFetchAt = nowIso();
    source.nextAllowedAt = new Date(Date.now() + backoffMs(source.failCount)).toISOString();
    result = {
      id: source.id,
      name: source.name,
      ok: false,
      added: 0,
      error: source.lastError,
      failCount: source.failCount,
      retryAt: source.nextAllowedAt,
      ms: Date.now() - startedAt,
    };
  }
  return result;
}

/** 把解析出的条目增量写入条目库;返回新增条数。 */
function ingestItems(store, source, parsedItems) {
  const db = store.loadItems();
  const byId = new Map(db.items.map((it) => [it.id, it]));
  const fetchedAt = nowIso();
  let added = 0;
  for (const raw of parsedItems) {
    const base = {
      guid: raw.guid,
      link: raw.link,
      title: raw.title,
      sourceId: source.id,
    };
    const id = itemIdOf(base);
    const existing = byId.get(id);
    if (existing) {
      // 已存在:补全新出现的字段,不覆盖阅读状态
      if (!existing.summary && raw.summary) existing.summary = raw.summary;
      if (!existing.publishedAt && raw.publishedAt) existing.publishedAt = raw.publishedAt;
      if (!existing.author && raw.author) existing.author = raw.author;
      if (Array.isArray(existing.sourceIds) && !existing.sourceIds.includes(source.id)) existing.sourceIds.push(source.id);
      continue;
    }
    const item = {
      id,
      sourceId: source.id,
      sourceIds: [source.id],
      sourceName: source.name,
      category: source.category,
      title: raw.title,
      link: raw.link,
      guid: raw.guid,
      author: raw.author,
      publishedAt: raw.publishedAt || fetchedAt,
      fetchedAt,
      summary: raw.summary,
      read: false,
      starred: false,
    };
    byId.set(id, item);
    db.items.push(item);
    added++;
  }
  store.normalizeItems();
  return added;
}

/* ============================================================
 * OPML 导入导出
 * ============================================================ */

function parseOpml(text) {
  const xml = String(text || "");
  const out = [];
  const re = /<outline\b([^>]*)\/?>/gi;
  let m;
  let pendingCategory = "未分类";
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    const xmlUrl = attrValue(attrs, "xmlUrl") || attrValue(attrs, "xmlurl");
    const textAttr = attrValue(attrs, "text") || attrValue(attrs, "title");
    const category = attrValue(attrs, "category");
    if (!xmlUrl) {
      // 文件夹节点:给后续条目当分类
      if (textAttr) pendingCategory = normalizeCategory(textAttr.split(",")[0]);
      continue;
    }
    out.push({
      name: normalizeSourceName(textAttr, xmlUrl),
      url: xmlUrl,
      category: normalizeCategory(category || pendingCategory),
    });
    if (out.length >= 500) break;
  }
  return out;
}

function buildOpml(sources) {
  const groups = new Map();
  for (const s of sources) {
    const key = normalizeCategory(s.category);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const esc = (v) => String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    "  <head>",
    "    <title>DSH 资讯订阅</title>",
    "    <dateCreated>" + new Date().toUTCString() + "</dateCreated>",
    "  </head>",
    "  <body>",
  ];
  for (const [category, list] of groups) {
    lines.push('    <outline text="' + esc(category) + '" title="' + esc(category) + '">');
    for (const s of list) {
      lines.push(
        '      <outline type="rss" text="' + esc(s.name) + '" title="' + esc(s.name) +
        '" xmlUrl="' + esc(s.url) + '" category="' + esc(s.category) + '" />'
      );
    }
    lines.push("    </outline>");
  }
  lines.push("  </body>", "</opml>", "");
  return lines.join("\n");
}

/* ============================================================
 * AI 侧:复用 DSH 已配置的模型与凭据(只读)
 * ============================================================ */

function dshHome() {
  return process.env.DSH_HOME || join(process.env.HOME || process.env.USERPROFILE || "", ".dsh");
}

/** 缩进宽度(制表符按 2 空格算)。 */
function indentOf(line) {
  const m = /^[ \t]*/.exec(line);
  const raw = m ? m[0] : "";
  let n = 0;
  for (const ch of raw) n += ch === "\t" ? 2 : 1;
  return n;
}

/**
 * 解析 DSH 的 LLM 配置文本。同时兼容两种落点:
 *   - ~/.dsh/settings.yaml           顶层 map(llm-pi-ai: / agent-default-model:)
 *   - ~/.dsh/profiles/<p>/cordis.patch.yml  patch 列表(- id: llm-pi-ai / config:)
 * @param {string} text
 * @returns {{defaultProvider:string, defaultModel:string, providers:Object}}
 */
function parseLlmConfigText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = { defaultProvider: "", defaultModel: "", providers: {} };

  const findBlock = (key) => {
    const keyEsc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reMap = new RegExp("^\\s*" + keyEsc + "\\s*:\\s*$");                       // settings.yaml: key:
    const reList = new RegExp("^\\s*-\\s*id\\s*:\\s*[\"']?" + keyEsc + "[\"']?\\s*$"); // cordis.patch.yml: - id: key
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (reMap.test(line) || reList.test(line)) {
        return { index: i, indent: indentOf(line) };
      }
    }
    return null;
  };

  // agent-default-model → provider / model
  const def = findBlock("agent-default-model");
  if (def) {
    for (let i = def.index + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      if (indentOf(line) <= def.indent) break;
      const m = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1];
      const value = m[2].trim().replace(/^["']|["']$/g, "");
      if (key === "provider" && value && !out.defaultProvider) out.defaultProvider = value;
      if (key === "model" && value && !out.defaultModel) out.defaultModel = value;
    }
  }

  // llm-pi-ai → providers → <name> → {apiKeyEnv, baseURL, api, displayName, models}
  const llm = findBlock("llm-pi-ai");
  if (llm) {
    let providersIndent = -1;
    for (let i = llm.index + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      if (indentOf(line) <= llm.indent) break;
      if (/^\s*providers\s*:\s*$/.test(line)) { providersIndent = indentOf(line); break; }
    }
    if (providersIndent >= 0) {
      let current = null;
      for (let i = llm.index + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() === "") continue;
        const indent = indentOf(line);
        if (indent <= llm.indent) break;
        if (indent <= providersIndent) { if (current) current = null; continue; }

        if (indent === providersIndent + 2) {
          const m = /^\s*([A-Za-z0-9_.-]+)\s*:\s*$/.exec(line);
          if (m) {
            current = m[1];
            out.providers[current] = out.providers[current] || { models: [] };
            continue;
          }
        }
        if (!current) continue;
        const field = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!field) {
          const modelId = /^\s*-\s+id\s*:\s*(.*)$/.exec(line);
          if (modelId) out.providers[current].models.push(modelId[1].trim().replace(/^["']|["']$/g, ""));
          continue;
        }
        const key = field[1];
        const value = field[2].trim().replace(/^["']|["']$/g, "");
        if (key === "apiKeyEnv" || key === "baseURL" || key === "api" || key === "displayName") {
          if (value) out.providers[current][key] = value;
        }
      }
    }
  }
  return out;
}

/** 按修改时间倒序列出候选配置文件。 */
async function llmConfigCandidates() {
  const home = dshHome();
  const list = [join(home, "settings.yaml")];
  const profilesDir = join(home, "profiles");
  try {
    const entries = await readdir(profilesDir, { withFileTypes: true });
    const withTime = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = join(profilesDir, entry.name, "cordis.patch.yml");
      if (!existsSync(file)) continue;
      try {
        const st = await stat(file);
        withTime.push({ file, mtime: st.mtimeMs });
      } catch { /* skip */ }
    }
    withTime.sort((a, b) => b.mtime - a.mtime);
    for (const row of withTime) list.push(row.file);
  } catch { /* 没有 profiles 目录就只用 settings.yaml */ }
  return list.filter((f) => existsSync(f));
}

/** 从凭据文件里按 KEY 名取值(只读;兼容顶层与 refs: 嵌套两种写法)。 */
async function readCredential(keyName) {
  if (!keyName) return "";
  const env = process.env[keyName];
  if (env && String(env).trim() !== "") return String(env).trim();
  const file = join(dshHome(), ".credentials.yaml");
  if (!existsSync(file)) return "";
  let text;
  try { text = await readFile(file, "utf8"); } catch { return ""; }
  const escaped = keyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp("^\\s*" + escaped + "\\s*:\\s*(.+)$", "m").exec(text);
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

/**
 * 解析出可用的 AI 端点配置。
 * @returns {Promise<{ok:boolean, provider?:string, model?:string, baseURL?:string, apiKey?:string, source?:string, models?:string[], error?:string}>}
 */
async function resolveLlm() {
  const candidates = await llmConfigCandidates();
  const merged = { defaultProvider: "", defaultModel: "", providers: {} };
  for (const file of candidates) {
    let text = "";
    try { text = await readFile(file, "utf8"); } catch { continue; }
    const parsed = parseLlmConfigText(text);
    if (!merged.defaultProvider && parsed.defaultProvider) { merged.defaultProvider = parsed.defaultProvider; merged.source = file; }
    if (!merged.defaultModel && parsed.defaultModel) merged.defaultModel = parsed.defaultModel;
    for (const [key, value] of Object.entries(parsed.providers)) {
      if (!merged.providers[key]) merged.providers[key] = value;
      else merged.providers[key] = Object.assign({}, value, merged.providers[key]);
    }
  }

  if (candidates.length === 0) {
    return { ok: false, error: "未找到 DSH 模型配置(" + join(dshHome(), "settings.yaml") + " 或 profiles/*/cordis.patch.yml)" };
  }
  let providerName = merged.defaultProvider;
  if (!providerName || !merged.providers[providerName]) {
    const names = Object.keys(merged.providers);
    if (names.length === 0) {
      // 新版 DSH 的内置 provider 不再写进 cordis.patch.yml(只剩 agent-default-model),
      // 所以这里按已知内置 provider 兜底。
      const builtin = BUILTIN_PROVIDERS[providerName];
      if (!builtin) {
        return {
          ok: false,
          error: "DSH 配置里没有可用的 provider 定义,且「" + (providerName || "未指定") + "」不是已知内置 provider(已知:" + Object.keys(BUILTIN_PROVIDERS).join(", ") + ")",
        };
      }
      return finishResolve(providerName, builtin, merged.defaultModel, merged.source || candidates[0]);
    }
    providerName = names[0];
  }
  const provider = merged.providers[providerName] || {};
  return finishResolve(providerName, provider, merged.defaultModel, merged.source || candidates[0]);
}

/**
 * 内置 provider 兜底表。
 *
 * DSH 0.2.x 起,切模型只往 profile 的 cordis.patch.yml 写 `agent-default-model`,
 * provider 定义收进应用内部,文件里看不到 baseURL/apiKeyEnv。缺了这张表,
 * 「用户切到内置模型」之后 AI 消费就会解析失败。
 */
const BUILTIN_PROVIDERS = {
  "deepseek-official": {
    displayName: "DeepSeek",
    baseURL: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash"],
  },
};

/** 解析出 provider 之后,补齐 key / model 并给出最终结果。 */
async function finishResolve(providerName, provider, defaultModel, source) {
  const baseURL = String(provider.baseURL || "").replace(/\/+$/, "");
  const apiKeyEnv = String(provider.apiKeyEnv || "");
  if (!baseURL) return { ok: false, provider: providerName, error: "provider「" + providerName + "」缺少 baseURL" };
  const apiKey = await readCredential(apiKeyEnv);
  if (!apiKey) {
    return {
      ok: false,
      provider: providerName,
      baseURL,
      error: "未找到 API Key:" + (apiKeyEnv || "(未配置 apiKeyEnv)") + "(环境变量或 " + join(dshHome(), ".credentials.yaml") + " 里都没有)",
    };
  }
  const model = defaultModel || (Array.isArray(provider.models) && provider.models[0]) || "";
  if (!model) return { ok: false, provider: providerName, baseURL, error: "未配置默认 model" };
  return {
    ok: true,
    provider: providerName,
    providerLabel: provider.displayName || providerName,
    model,
    models: Array.isArray(provider.models) ? provider.models : [],
    baseURL,
    apiKey,
    apiKeyEnv,
    source: source || "",
  };
}

/** 调用 OpenAI 兼容 /chat/completions(非流式,读完整结果)。 */
async function callChat(llm, messages, { timeoutMs = 180000, maxTokens = 8000, temperature = 0.3 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(llm.baseURL + "/chat/completions", {
      method: "POST",
      signal: ac.signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + llm.apiKey },
      body: JSON.stringify({ model: llm.model, messages, temperature, max_tokens: maxTokens, stream: false }),
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      let detail = rawText.slice(0, 400);
      try {
        const parsed = JSON.parse(rawText);
        detail = parsed?.error?.message || parsed?.message || detail;
      } catch { /* 保留原文 */ }
      throw new Error("AI 调用失败:HTTP " + resp.status + " " + detail);
    }
    let payload = null;
    try { payload = JSON.parse(rawText); } catch { throw new Error("AI 返回的不是 JSON:" + rawText.slice(0, 200)); }
    const content = payload?.choices?.[0]?.message?.content;
    const text = Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("")
      : String(content || "");
    if (text.trim() === "") throw new Error("AI 返回内容为空");
    return { text, usage: payload?.usage || null, raw: payload };
  } catch (e) {
    if (e?.name === "AbortError") throw new Error("AI 调用超时(" + Math.round(timeoutMs / 1000) + "s)");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================
 * 简报:prompt 组装 / 结果解析 / 落盘
 * ============================================================ */

const DIGEST_MAX_ITEMS = 40;

function buildDigestPrompt(items, note) {
  const lines = [];
  items.forEach((it, index) => {
    const date = (it.publishedAt || "").slice(0, 10);
    lines.push(
      "[" + (index + 1) + "] " + (it.title || "(无标题)") +
      " ｜来源:" + (it.sourceName || "") +
      (date ? " ｜" + date : "") +
      (it.summary ? "\n    摘要:" + String(it.summary).slice(0, 240) : "")
    );
  });

  const system = [
    "你是用户的资讯编辑,负责把一批订阅资讯压缩成一份「可以 3 分钟读完」的简报。",
    "要求:",
    "1. 只使用给定条目里的事实,不要引入外部知识,不要编造;",
    "2. 同一事件被多条报道时合并,选信息最全的一条作为主条,其余标成重复;",
    "3. 重要性按对用户的影响面和信息增量排序,不要按条数平均分配篇幅;",
    "4. 中文输出,克制、具体,不要写「本文介绍了」这类空话。",
    "只输出一个 JSON 对象,不要 Markdown 代码块,不要额外解释。",
  ].join("\n");

  const user = [
    "以下是待消费的资讯条目(共 " + items.length + " 条,编号即 ref):",
    "",
    lines.join("\n"),
    "",
    note ? "用户附加要求:" + note + "\n" : "",
    "请输出如下 JSON:",
    "{",
    '  "title": "简报标题(<=20字,点出今天这批资讯的主线)",',
    '  "brief": "今日资讯简报(150-300字,分 2-4 句讲清主线、关键变化、值得注意的点)",',
    '  "topics": [{"name": "主题名(<=10字)", "summary": "该主题一句话结论(<=60字)", "refs": [编号...]}],',
    '  "items": [{"ref": 编号, "oneLine": "逐条一句话要点(<=40字,具体到事实)", "importance": 1到5的整数, "duplicateOf": null或主条编号}],',
    '  "priorities": [按重要性从高到低排列的编号...]',
    "}",
    "约束:topics 3-6 个;items 必须覆盖全部 " + items.length + " 条;priorities 与 items 的编号一致只是排序不同。",
  ].join("\n");

  return { system, user };
}

/** 从模型输出里尽力取出 JSON 对象(容忍 ```json 围栏与输出被截断)。 */
function extractJsonObject(text) {
  let raw = String(text || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fence) raw = fence[1].trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) raw = raw.slice(start, end + 1);
  try {
    return JSON.parse(raw);
  } catch (e) {
    const repaired = repairTruncatedJson(raw);
    if (repaired !== null) return repaired;
    throw e;
  }
}

/**
 * 修复被 max_tokens 截断的 JSON:从尾部往前找一个合法边界,补全未闭合的括号。
 * @param {string} raw 已去掉围栏的文本
 * @returns {object|null} 解析成功返回对象,失败返回 null
 */
function repairTruncatedJson(raw) {
  const text = String(raw || "");
  const bounded = text.slice(0, 60000);
  let tried = 0;
  for (let index = bounded.length - 1; index >= 0 && tried < 400; index--) {
    const ch = bounded[index];
    if (ch !== "}" && ch !== "]" && ch !== ",") continue;
    tried++;
    let head = bounded.slice(0, index).replace(/[,\s]+$/, "");
    if (head === "") continue;
    const stack = [];
    let inString = false;
    let escaped = false;
    for (const c of head) {
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') { inString = true; continue; }
      if (c === "{" || c === "[") stack.push(c);
      else if (c === "}" || c === "]") stack.pop();
    }
    let attempt = head;
    if (inString) attempt += '"';
    while (stack.length > 0) {
      const open = stack.pop();
      attempt += open === "{" ? "}" : "]";
    }
    try {
      return JSON.parse(attempt);
    } catch { /* 继续往前退 */ }
  }
  return null;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 把模型输出对齐回真实条目(编号 → 条目 id)。 */
function normalizeDigest(parsed, items) {
  const byRef = new Map();
  items.forEach((it, index) => byRef.set(index + 1, it));

  const topics = [];
  if (Array.isArray(parsed?.topics)) {
    for (const topic of parsed.topics) {
      if (!topic) continue;
      const refs = Array.isArray(topic.refs) ? topic.refs.map((r) => Number(r)).filter((r) => byRef.has(r)) : [];
      if (refs.length === 0) continue;
      topics.push({
        name: String(topic.name || "未命名主题").slice(0, 40),
        summary: String(topic.summary || "").slice(0, 300),
        itemIds: refs.map((r) => byRef.get(r).id),
      });
    }
  }

  const itemRows = [];
  const covered = new Set();
  if (Array.isArray(parsed?.items)) {
    for (const row of parsed.items) {
      const ref = Number(row?.ref);
      const item = byRef.get(ref);
      if (!item) continue;
      covered.add(ref);
      const duplicateOf = row?.duplicateOf === null || row?.duplicateOf === undefined || row?.duplicateOf === ""
        ? null
        : (byRef.get(Number(row.duplicateOf))?.id || null);
      itemRows.push({
        id: item.id,
        ref,
        title: item.title,
        link: item.link,
        sourceName: item.sourceName,
        publishedAt: item.publishedAt,
        oneLine: String(row.oneLine || "").slice(0, 200),
        importance: clampInt(row.importance, 1, 5, 3),
        duplicateOf,
      });
    }
  }
  // 模型漏掉的条目补成低优先级,保证"逐条"不掉
  items.forEach((it, index) => {
    if (covered.has(index + 1)) return;
    itemRows.push({
      id: it.id,
      ref: index + 1,
      title: it.title,
      link: it.link,
      sourceName: it.sourceName,
      publishedAt: it.publishedAt,
      oneLine: "",
      importance: 2,
      duplicateOf: null,
    });
  });

  const priorities = [];
  if (Array.isArray(parsed?.priorities)) {
    for (const ref of parsed.priorities) {
      const item = byRef.get(Number(ref));
      if (item && !priorities.includes(item.id)) priorities.push(item.id);
    }
  }
  for (const row of itemRows.slice().sort((a, b) => b.importance - a.importance)) {
    if (!priorities.includes(row.id)) priorities.push(row.id);
  }

  return {
    title: String(parsed?.title || "资讯简报").slice(0, 80),
    brief: String(parsed?.brief || "").slice(0, 2000),
    topics,
    items: itemRows,
    priorities,
  };
}

function digestToMarkdown(digest) {
  const lines = [];
  lines.push("# " + digest.title);
  lines.push("");
  lines.push("> 生成于 " + new Date(digest.createdAt).toLocaleString("zh-CN") +
    " · 覆盖 " + digest.items.length + " 条 · " + digest.model.provider + "/" + digest.model.model);
  lines.push("");
  lines.push("## 今日简报");
  lines.push("");
  lines.push(digest.brief || "(模型未给出简报正文)");
  lines.push("");
  if (digest.topics.length > 0) {
    lines.push("## 主题归类");
    lines.push("");
    for (const topic of digest.topics) {
      lines.push("### " + topic.name);
      lines.push("");
      if (topic.summary) lines.push(topic.summary);
      lines.push("");
      const rows = digest.items.filter((it) => topic.itemIds.includes(it.id));
      for (const row of rows) {
        lines.push("- " + (row.oneLine || row.title) + (row.duplicateOf ? "(重复)" : ""));
      }
      lines.push("");
    }
  }
  lines.push("## 逐条要点(按重要性排序)");
  lines.push("");
  const order = digest.priorities.length > 0 ? digest.priorities : digest.items.map((it) => it.id);
  for (const id of order) {
    const row = digest.items.find((it) => it.id === id);
    if (!row) continue;
    const stars = "★".repeat(row.importance) + "☆".repeat(Math.max(0, 5 - row.importance));
    lines.push("- " + stars + " " + (row.oneLine || row.title) + " · " + (row.sourceName || ""));
    if (row.link) lines.push("  <" + row.link + ">");
  }
  lines.push("");
  return lines.join("\n");
}

/* ============================================================
 * 路由 handler
 * ============================================================ */

function makeHandlers(store, hooks) {
  const { onSettingsChanged } = hooks;

  async function handleHealth(_req, res) {
    const sources = store.loadSources();
    const items = store.normalizeItems();
    const llm = await resolveLlm();
    writeJson(res, 200, {
      ok: true,
      version: VERSION,
      dataRoot: store.root,
      sources: sources.sources.length,
      enabledSources: sources.sources.filter((s) => s.enabled !== false).length,
      items: items.items.length,
      unread: items.items.filter((it) => !it.read).length,
      starred: items.items.filter((it) => it.starred).length,
      digests: store.loadDigestIndex().items.length,
      autoRefreshMinutes: sources.settings.autoRefreshMinutes || 0,
      ai: llm.ok
        ? { configured: true, provider: llm.provider, providerLabel: llm.providerLabel, model: llm.model, source: llm.source }
        : { configured: false, error: llm.error },
      updatedAt: items.updatedAt,
    });
  }

  async function handleSources(_req, res) {
    const db = store.loadSources();
    const items = store.normalizeItems().items;
    const counts = new Map();
    const unread = new Map();
    for (const it of items) {
      counts.set(it.sourceId, (counts.get(it.sourceId) || 0) + 1);
      if (!it.read) unread.set(it.sourceId, (unread.get(it.sourceId) || 0) + 1);
    }
    const categories = new Map();
    for (const s of db.sources) {
      const key = normalizeCategory(s.category);
      categories.set(key, (categories.get(key) || 0) + 1);
    }
    writeJson(res, 200, {
      sources: db.sources.map((s) => Object.assign({}, s, { count: counts.get(s.id) || 0, unread: unread.get(s.id) || 0 })),
      categories: Array.from(categories.entries()).map(([name, count]) => ({ name, count })),
      settings: db.settings,
    });
  }

  async function handleSourcesUpsert(req, res) {
    const body = await readJsonBody(req);
    const input = body?.source || body || {};
    const rawUrl = String(input.url || "").trim();
    if (rawUrl === "") { writeJson(res, 400, { error: "订阅地址不能为空" }); return; }

    let normalized;
    try {
      const target = await assertPublicTarget(rawUrl);
      normalized = canonicalFeedUrl(target.toString());
    } catch (e) {
      writeJson(res, 400, { error: e.message });
      return;
    }

    const db = store.loadSources();
    const existing = input.id
      ? db.sources.find((s) => s.id === input.id)
      : db.sources.find((s) => s.url === normalized);

    if (existing) {
      existing.name = normalizeSourceName(input.name, normalized);
      existing.category = normalizeCategory(input.category);
      if (typeof input.enabled === "boolean") existing.enabled = input.enabled;
      existing.url = normalized;
      existing.updatedAt = nowIso();
      await store.saveSources();
      writeJson(res, 200, { ok: true, created: false, source: existing, sources: db.sources });
      return;
    }

    if (db.sources.length >= MAX_SOURCES) {
      writeJson(res, 400, { error: "订阅源数量已达上限(" + MAX_SOURCES + " 个)" });
      return;
    }

    const source = {
      id: sourceIdOf(normalized),
      name: normalizeSourceName(input.name, normalized),
      url: normalized,
      category: normalizeCategory(input.category),
      enabled: input.enabled === false ? false : true,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      lastStatus: "new",
      lastError: "",
      lastFetchAt: "",
      lastOkAt: "",
      failCount: 0,
      nextAllowedAt: "",
      itemCount: 0,
    };
    db.sources.push(source);
    await store.saveSources();
    writeJson(res, 200, { ok: true, created: true, source, sources: db.sources });
  }

  async function handleSourcesDelete(req, res) {
    const body = await readJsonBody(req);
    const id = String(body?.id || "");
    if (id === "") { writeJson(res, 400, { error: "缺少订阅源 id" }); return; }
    const db = store.loadSources();
    const index = db.sources.findIndex((s) => s.id === id);
    if (index < 0) { writeJson(res, 404, { error: "订阅源不存在(可能已被删除)" }); return; }
    const dropItems = body?.dropItems === true;
    db.sources.splice(index, 1);
    await store.saveSources();
    let removedItems = 0;
    if (dropItems) {
      const items = store.loadItems();
      const before = items.items.length;
      items.items = items.items.filter((it) => it.sourceId !== id);
      removedItems = before - items.items.length;
      await store.saveItems();
    }
    writeJson(res, 200, { ok: true, removedItems, sources: db.sources });
  }

  async function handleOpmlImport(req, res) {
    const body = await readJsonBody(req);
    const text = String(body?.opml || body?.text || "");
    if (text.trim() === "") { writeJson(res, 400, { error: "OPML 内容为空" }); return; }
    const parsed = parseOpml(text);
    if (parsed.length === 0) { writeJson(res, 400, { error: "没有在 OPML 里找到 xmlUrl 订阅节点" }); return; }

    const db = store.loadSources();
    const known = new Set(db.sources.map((s) => s.url));
    const skipped = [];
    const imported = [];
    for (const row of parsed) {
      let normalized;
      try {
        normalized = canonicalFeedUrl((await assertPublicTarget(row.url)).toString());
      } catch (e) {
        skipped.push({ url: row.url, reason: e.message });
        continue;
      }
      if (known.has(normalized)) { skipped.push({ url: row.url, reason: "已存在" }); continue; }
      const source = {
        id: sourceIdOf(normalized),
        name: normalizeSourceName(row.name, normalized),
        url: normalized,
        category: normalizeCategory(row.category),
        enabled: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        lastStatus: "new",
        lastError: "",
        lastFetchAt: "",
        lastOkAt: "",
        failCount: 0,
        nextAllowedAt: "",
        itemCount: 0,
      };
      db.sources.push(source);
      known.add(normalized);
      imported.push(source);
      if (db.sources.length >= MAX_SOURCES) break;
    }
    if (imported.length > 0) await store.saveSources();
    writeJson(res, 200, { ok: true, imported: imported.length, skipped: skipped.length, skippedDetail: skipped.slice(0, 20), sources: db.sources });
  }

  async function handleOpmlExport(_req, res) {
    const db = store.loadSources();
    writeText(res, 200, "application/xml; charset=utf-8", buildOpml(db.sources));
  }

  async function handleRefresh(req, res) {
    const body = await readJsonBody(req).catch(() => ({}));
    const db = store.loadSources();
    const force = body?.force === true;
    let targets;
    if (body?.id) {
      const one = db.sources.find((s) => s.id === body.id);
      if (!one) { writeJson(res, 404, { error: "订阅源不存在" }); return; }
      targets = [one];
    } else {
      targets = db.sources.filter((s) => s.enabled !== false);
    }
    if (targets.length === 0) {
      writeJson(res, 200, { ok: true, results: [], items: [], message: "没有启用的订阅源" });
      return;
    }
    const results = [];
    for (const source of targets) {
      results.push(await refreshOne(store, source, { force }));
    }
    await store.saveSources();
    await store.saveItems();
    const items = store.normalizeItems();
    writeJson(res, 200, {
      ok: results.every((r) => r.ok || r.skipped),
      results,
      added: results.reduce((sum, r) => sum + (r.added || 0), 0),
      total: items.items.length,
      unread: items.items.filter((it) => !it.read).length,
    });
  }

  async function handleItems(req, res) {
    const url = new URL(req.url ?? "", "http://x");
    const filter = url.searchParams.get("filter") || "all";
    const sourceId = url.searchParams.get("sourceId") || "";
    const category = url.searchParams.get("category") || "";
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const limit = clampInt(url.searchParams.get("limit"), 1, 500, 100);
    const offset = clampInt(url.searchParams.get("offset"), 0, 100000, 0);

    const db = store.normalizeItems();
    let list = db.items;
    if (filter === "unread") list = list.filter((it) => !it.read);
    else if (filter === "starred") list = list.filter((it) => it.starred);
    if (sourceId) list = list.filter((it) => it.sourceId === sourceId || (Array.isArray(it.sourceIds) && it.sourceIds.includes(sourceId)));
    if (category) list = list.filter((it) => normalizeCategory(it.category) === category);
    if (q) {
      list = list.filter((it) =>
        String(it.title || "").toLowerCase().includes(q) ||
        String(it.summary || "").toLowerCase().includes(q) ||
        String(it.sourceName || "").toLowerCase().includes(q)
      );
    }
    writeJson(res, 200, {
      items: list.slice(offset, offset + limit),
      total: list.length,
      matched: list.length,
      offset,
      limit,
      stats: {
        all: db.items.length,
        unread: db.items.filter((it) => !it.read).length,
        starred: db.items.filter((it) => it.starred).length,
      },
      updatedAt: db.updatedAt,
    });
  }

  async function handleItemsUpdate(req, res) {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
    const patch = body?.patch && typeof body.patch === "object" ? body.patch : {};
    if (ids.length === 0) { writeJson(res, 400, { error: "缺少 ids" }); return; }
    if (patch.read === undefined && patch.starred === undefined) {
      writeJson(res, 400, { error: "patch 里至少要有 read 或 starred" });
      return;
    }
    const db = store.loadItems();
    const wanted = new Set(ids);
    let updated = 0;
    for (const it of db.items) {
      if (!wanted.has(it.id)) continue;
      if (typeof patch.read === "boolean") it.read = patch.read;
      if (typeof patch.starred === "boolean") it.starred = patch.starred;
      updated++;
    }
    if (updated > 0) await store.saveItems();
    writeJson(res, 200, { ok: true, updated });
  }

  async function handleDigests(_req, res) {
    const index = store.loadDigestIndex();
    writeJson(res, 200, { items: index.items.slice(0, 100) });
  }

  async function handleDigestGet(req, res) {
    const url = new URL(req.url ?? "", "http://x");
    const id = url.searchParams.get("id") || "";
    if (!/^d_[A-Za-z0-9]+$/.test(id)) { writeJson(res, 400, { error: "简报 id 不合法" }); return; }
    const file = join(store.digestDir, id + ".json");
    if (!existsSync(file)) { writeJson(res, 404, { error: "简报不存在" }); return; }
    try {
      const raw = await readFile(file, "utf8");
      writeJson(res, 200, JSON.parse(raw));
    } catch (e) {
      writeJson(res, 500, { error: "简报读取失败", detail: e.message });
    }
  }

  async function handleDigestCreate(req, res) {
    const body = await readJsonBody(req);
    const scope = body?.scope === "selected" ? "selected" : "unread";

    const db = store.normalizeItems();
    let pool;
    if (scope === "selected") {
      const wanted = new Set((Array.isArray(body?.ids) ? body.ids : []).map(String));
      pool = db.items.filter((it) => wanted.has(it.id));
      if (pool.length === 0) { writeJson(res, 400, { error: "没有选中任何资讯" }); return; }
    } else {
      pool = db.items.filter((it) => !it.read);
      if (pool.length === 0) pool = db.items.slice(0, DIGEST_MAX_ITEMS);
      if (pool.length === 0) { writeJson(res, 400, { error: "条目库是空的,先刷新订阅源" }); return; }
    }
    pool = pool.slice(0, DIGEST_MAX_ITEMS);

    const llm = await resolveLlm();
    if (!llm.ok) { writeJson(res, 400, { error: llm.error || "AI 未配置" }); return; }

    const { system, user } = buildDigestPrompt(pool, String(body?.note || "").slice(0, 300));
    let call;
    try {
      call = await callChat(llm, [
        { role: "system", content: system },
        { role: "user", content: user },
      ], { timeoutMs: 180000, maxTokens: 8000 });
    } catch (e) {
      writeJson(res, 502, { error: e.message });
      return;
    }

    let parsed;
    let parseNote = "";
    try {
      parsed = extractJsonObject(call.text);
    } catch (e) {
      // 模型没按 JSON 输出:尽量把能认出来的字段留下,原文单独存,界面仍可读
      parseNote = "模型输出不是完整 JSON(" + (e?.message || "parse error") + "),已按原文保留";
      const titleMatch = /"title"\s*:\s*"([^"\\]{1,120})"/.exec(call.text);
      const briefMatch = /"brief"\s*:\s*"([\s\S]{1,1500}?)"\s*[,}]/.exec(call.text);
      parsed = {
        title: titleMatch ? titleMatch[1] : "资讯简报",
        brief: briefMatch ? briefMatch[1].replace(/\\n/g, "\n") : String(call.text).slice(0, 1200),
        topics: [],
        items: [],
      };
    }
    const normalized = normalizeDigest(parsed, pool);
    const createdAt = nowIso();
    const digest = {
      id: "d_" + Date.now().toString(36) + sha1(createdAt).slice(0, 4),
      createdAt,
      scope,
      note: String(body?.note || ""),
      title: normalized.title,
      brief: normalized.brief,
      topics: normalized.topics,
      items: normalized.items,
      priorities: normalized.priorities,
      model: { provider: llm.provider, model: llm.model },
      usage: call.usage,
      itemCount: pool.length,
      jsonOk: normalized.items.some((it) => it.oneLine !== ""),
      parseNote,
      rawText: parseNote === "" ? "" : String(call.text).slice(0, 20000),
    };

    await mkdir(store.digestDir, { recursive: true });
    await atomicWrite(join(store.digestDir, digest.id + ".json"), JSON.stringify(digest, null, 2));
    await atomicWrite(join(store.digestDir, digest.id + ".md"), digestToMarkdown(digest));

    const index = store.loadDigestIndex();
    index.items.unshift({
      id: digest.id,
      createdAt,
      title: digest.title,
      scope,
      itemCount: digest.itemCount,
      topicCount: digest.topics.length,
      provider: llm.provider,
      model: llm.model,
      preview: String(digest.brief || "").slice(0, 120),
    });
    index.items = index.items.slice(0, 200);
    await store.saveDigestIndex(index);

    // 默认把这批"未读"标记为已读(可关)
    if (body?.markRead !== false) {
      const wanted = new Set(pool.map((it) => it.id));
      const raw = store.loadItems();
      let changed = 0;
      for (const it of raw.items) {
        if (wanted.has(it.id) && !it.read) { it.read = true; changed++; }
      }
      if (changed > 0) await store.saveItems();
      digest.markedRead = changed;
    }

    writeJson(res, 200, digest);
  }

  async function handleSettings(req, res) {
    const body = await readJsonBody(req);
    const db = store.loadSources();
    const minutes = clampInt(body?.autoRefreshMinutes, 0, 24 * 60, db.settings.autoRefreshMinutes || 0);
    db.settings.autoRefreshMinutes = minutes;
    await store.saveSources();
    if (typeof onSettingsChanged === "function") onSettingsChanged(minutes);
    writeJson(res, 200, { ok: true, settings: db.settings });
  }

  async function handleAiConfig(_req, res) {
    const llm = await resolveLlm();
    writeJson(res, 200, llm.ok
      ? {
          configured: true,
          provider: llm.provider,
          providerLabel: llm.providerLabel,
          model: llm.model,
          models: llm.models,
          baseURL: llm.baseURL,
          apiKeyEnv: llm.apiKeyEnv,
          source: llm.source,
        }
      : { configured: false, error: llm.error });
  }

  return {
    [ROUTES.health]: handleHealth,
    [ROUTES.sources]: handleSources,
    [ROUTES.sourcesUpsert]: handleSourcesUpsert,
    [ROUTES.sourcesDelete]: handleSourcesDelete,
    [ROUTES.opmlImport]: handleOpmlImport,
    [ROUTES.opmlExport]: handleOpmlExport,
    [ROUTES.refresh]: handleRefresh,
    [ROUTES.items]: handleItems,
    [ROUTES.itemsUpdate]: handleItemsUpdate,
    [ROUTES.digest]: handleDigestCreate,
    [ROUTES.digestGet]: handleDigestGet,
    [ROUTES.digests]: handleDigests,
    [ROUTES.settings]: handleSettings,
    [ROUTES.aiConfig]: handleAiConfig,
  };
}

/* ============================================================
 * 路由注册
 * ============================================================ */

function makeRoutes(store, hooks) {
  const handlers = makeHandlers(store, hooks);
  const wrap = (handler) => async function (req, res) {
    if (!isLoopbackRequest(req)) {
      writeJson(res, 403, { error: "forbidden: 仅允许本机回环访问" });
      return;
    }
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "OPTIONS") {
      writeJson(res, 405, { error: "method not allowed: " + req.method });
      return;
    }
    if (req.method === "OPTIONS") { writeJson(res, 204, {}); return; }
    try {
      await handler(req, res);
    } catch (e) {
      writeJson(res, 500, { error: "内部错误", detail: e?.message || String(e) });
    }
  };

  return Object.entries(handlers).map(([path, handler]) => ({ kind: "exact", path, handler: wrap(handler) }));
}

/* ============================================================
 * 定时刷新(可选;0 = 关闭)
 * ============================================================ */

function startAutoRefresh(store, minutes, onError) {
  const ms = Math.max(0, Number(minutes) || 0) * 60 * 1000;
  if (ms <= 0) return () => {};
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const db = store.loadSources();
      for (const source of db.sources) {
        if (stopped) return;
        if (source.enabled === false) continue;
        await refreshOne(store, source, { force: false });
      }
      await store.saveSources();
      await store.saveItems();
    } catch (e) {
      if (typeof onError === "function") onError(e);
    } finally {
      if (!stopped) timer = setTimeout(tick, ms);
      if (timer && timer.unref) timer.unref();
    }
  };

  timer = setTimeout(tick, ms);
  if (timer && timer.unref) timer.unref();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/* ============================================================
 * 单实例守卫 + 插件入口
 * ============================================================ */

const MOUNTED = Symbol.for("dsh-news.mounted");
function mountedSet() {
  if (!globalThis[MOUNTED]) globalThis[MOUNTED] = new Set();
  return globalThis[MOUNTED];
}

/**
 * 把启动期异常落到文件,便于排查「entry failed 但日志只有一行 failed」。
 *
 * DSH 的 web boot 只报 entry 状态(failed),不打印底层堆栈,所以这里自己留痕。
 *
 * @param {any} err 捕获到的异常
 */
function reportBootError(err) {
  const text = [
    "# dsh-news 启动期异常",
    "time: " + new Date().toISOString(),
    "message: " + String((err && err.message) || err),
    "",
    "stack:",
    String((err && err.stack) || "(无 stack)"),
  ].join("\n");
  const candidates = [
    "/tmp/dsh-news-boot-error.log",
    join(dataRootSafe(), "boot-error.log"),
  ];
  for (const file of candidates) {
    try {
      writeFileSync(file, text, "utf8");
      return file;
    } catch { /* 换下一个 */ }
  }
  return "";
}

/** 取一个「什么都不做也不会抛」的数据根,供异常上报用。 */
function dataRootSafe() {
  try {
    return dataRoot();
  } catch {
    return "/tmp";
  }
}

export function apply(ctx, config) {
  // ---- 启动埋点 ----
  // DSH 只回报 entry 状态(loading/failed),不给堆栈。所以插件自己留痕:
  // 看到 "enter" 说明 apply 被调用了;看到 "exit" 说明正常返回。
  // 只有 enter 没有 exit → 卡在 applyInner 内部。
  // 两个都没有 → apply 根本没被调用,问题在 entry 装配层,不在插件代码。
  const line = new Date().toISOString() + " ";
  const trace = (mark, extra) => {
    const text = line + mark + (extra ? " " + extra : "") + "\n";
    // 逐个候选路径尝试,任一成功即可
    for (const file of bootTracePaths()) {
      try { appendFileSync(file, text, "utf8"); return; } catch { /* 换下一个 */ }
    }
  };
  trace("enter");

  try {
    applyInner(ctx, config);
    trace("exit");
  } catch (err) {
    trace("throw", String((err && err.message) || err));
    const where = reportBootError(err);
    try { ctx?.logger?.error?.("[dsh-news] apply failed: " + ((err && err.stack) || err)); } catch { /* ignore */ }
    try { console.error("[dsh-news] apply failed, 详情见 " + where, err); } catch { /* ignore */ }
    // 不重新抛出:让 entry 进入 active,避免整个 web boot 失败。
    // 路由缺失时前端会报「服务未就绪」,比 boot 崩溃更好定位。
  }
}

/**
 * 启动埋点的候选落盘位置,依次尝试直到成功。
 *
 * DSH 只回报 entry 状态(loading/failed),不给插件堆栈,所以排查期间由插件自己留痕。
 * 工作区放第一位便于读取,其余为兜底。正式发布前会移除。
 */
function bootTracePaths() {
  const home = process.env.HOME || "";
  const list = [];
  if (process.env.DSH_NEWS_TRACE) list.push(process.env.DSH_NEWS_TRACE);
  list.push(join(home, "CodeBuddy", "个人成长", "news-boot-trace.log"));
  list.push(join(home, "Library", "Logs", "DeepSeek Harness", "dsh-news-boot-trace.log"));
  list.push("/tmp/dsh-news-boot-trace.log");
  return list;
}

function applyInner(ctx, config) {
  if (config?.enabled === false) return;
  const mounted = mountedSet();
  const root = dataRoot(config);
  if (mounted.has(root)) return;
  mounted.add(root);
  ctx?.effect?.(() => () => { mounted.delete(root); });

  const store = createStore(root);
  let stopAutoRefresh = () => {};
  const hooks = {
    onSettingsChanged(minutes) {
      stopAutoRefresh();
      stopAutoRefresh = startAutoRefresh(store, minutes, (e) => ctx?.logger?.warn?.("[dsh-news] auto refresh failed:", e));
    },
  };

  const routes = makeRoutes(store, hooks);

  /**
   * 注册全部路由。
   *
   * webServer 实例直接从 ctx 上取(可能来自 ctx.get,也可能来自 ctx.webServer),
   * 不假设它挂在某个「子上下文」上。
   */
  const registerRoutes = () => {
    const webServer = hasWebServer(ctx) || ctx?.webServer;
    if (!webServer || typeof webServer.register !== "function") {
      ctx?.logger?.warn?.("[dsh-news] 拿不到 webServer 实例,路由未注册");
      return;
    }
    const doRegister = () => {
      const disposers = [];
      for (const route of routes) {
        try {
          disposers.push(webServer.register(route));
        } catch (e) {
          ctx?.logger?.warn?.("[dsh-news] route register failed: " + route.path + " — " + (e?.message || e));
        }
      }
      ctx?.logger?.info?.(
        "[dsh-news] " + disposers.length + " routes registered under /api/news/* (dataRoot=" + root + ")"
      );
      // 首次挂载时按落盘的设置恢复定时刷新
      try {
        const db = store.loadSources();
        if (db.settings.autoRefreshMinutes > 0) hooks.onSettingsChanged(db.settings.autoRefreshMinutes);
      } catch { /* 忽略:数据目录还没建 */ }
      return () => {
        stopAutoRefresh();
        for (const dispose of disposers) {
          try { dispose?.(); } catch { /* ignore */ }
        }
      };
    };
    // 有 effect 就挂到生命周期上;没有(测试桩)就直接执行
    if (typeof ctx?.effect === "function") ctx.effect(doRegister, "dsh-news: routes");
    else doRegister();
  };

  // 取 webServer 的方式必须「不阻塞 entry 激活」。
  //
  // 踩过的两个坑:
  //   1) 顶层 `export const inject = ["webServer"]` → fiber 一直 PENDING,报
  //      `1 entry did not activate ...: loading`。
  //   2) `ctx.inject(["webServer"], cb)` 会在当前 context 下再建一个子 fiber,
  //      父 entry 的激活状态会被它牵连,同样报 loading。
  // 所以改成和 dsh-taskboard 取 slots 一样的做法:`ctx.get()` 直接读服务,
  // 读不到就短轮询。全程不声明依赖,entry 立刻 active。
  const hasWebServer = (c) => {
    try {
      const ws = typeof c?.get === "function" ? c.get("webServer") : c?.webServer;
      return ws && typeof ws.register === "function" ? ws : undefined;
    } catch {
      return undefined;
    }
  };

  const startWhenReady = () => {
    // 现成可用的就直接注册
    if (hasWebServer(ctx)) {
      registerRoutes();
      return;
    }
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (hasWebServer(ctx)) {
        clearInterval(timer);
        try {
          registerRoutes();
        } catch (e) {
          ctx?.logger?.warn?.("[dsh-news] route registration failed: " + (e?.message || e));
        }
        return;
      }
      if (tries >= 50) {
        clearInterval(timer);
        ctx?.logger?.warn?.("[dsh-news] webServer 服务在 10 秒内未就绪,资讯接口未注册");
        reportBootError(new Error("webServer 服务未就绪,50 次轮询后放弃"));
      }
    }, 200);
    // 让 timer 不阻止进程退出
    if (timer && typeof timer.unref === "function") timer.unref();
    if (typeof ctx?.effect === "function") ctx.effect(() => () => clearInterval(timer), "dsh-news: webServer wait");
    else disposers.push(() => clearInterval(timer));
  };

  startWhenReady();
}

// 便于测试与复用:解析/校验层单独导出
export { ROUTES, parseFeed, parseOpml, buildOpml, parseLlmConfigText, assertPublicTarget, createStore, resolveLlm, callChat, buildDigestPrompt, normalizeDigest, extractJsonObject };
