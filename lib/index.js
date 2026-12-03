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
 *   /api/news/article        — GET  ?id=&force= 抓取原文正文并抽取成块(本地缓存,应用内阅读)
 *   /api/news/digest         — POST {ids?|scope, note?} 生成一次 AI 统一消费结果
 *   /api/news/digest-get     — GET  ?id= 回看单个简报
 *   /api/news/digests        — GET  简报历史索引
 *   /api/news/settings       — POST {autoRefreshMinutes} 定时刷新开关
 *   /api/news/ai-config      — GET  AI 侧实际使用的 provider/model(不含密钥)
 *
 * 安全:所有路由仅允许回环访问;订阅源抓取做 SSRF 防护(私网/回环/链路本地
 * 目标一律拒绝,含重定向的逐跳校验);报错给可读中文提示,不泄露密钥。
 */

import { readFile, writeFile, readdir, stat, mkdir, rename, unlink } from "node:fs/promises";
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
const VERSION = "0.3.6";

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
  article: "/api/news/article",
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

/** 取域名(去掉 www.),仅用于展示兜底。 */
function hostOfUrl(raw) {
  try { return new URL(String(raw)).hostname.replace(/^www\./i, ""); } catch { return ""; }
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

/** 常见命名实体(新闻页里 hellip / mdash / ldquo 很常见,漏了就是可见的乱码)。 */
const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", bull: "•", middot: "·", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", deg: "°", times: "×", divide: "÷",
  euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶",
  plusmn: "±", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
  micro: "µ", emsp: " ", ensp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "",
};

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,10});/g, (match, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
    });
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
const FETCH_ACCEPT_HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5";
const MAX_FEED_BYTES = 3 * 1024 * 1024;

async function fetchTextGuarded(urlStr, {
  timeoutMs = 12000,
  maxRedirects = 4,
  maxBytes = MAX_FEED_BYTES,
  accept = FETCH_ACCEPT,
  decodeHtml = false,
} = {}) {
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
        headers: { "user-agent": FETCH_UA, accept, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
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
    if (buf.length > maxBytes) throw new Error("内容过大(>" + Math.round(maxBytes / 1024) + "KB)");
    const contentType = resp.headers.get("content-type") || "";
    return {
      text: decodeHtml ? decodeHtmlBuffer(buf, contentType) : buf.toString("utf8"),
      contentType,
      finalUrl: target.toString(),
      bytes: buf.length,
    };
  }
  throw new Error("重定向次数过多(>" + maxRedirects + ")");
}

/* ============================================================
 * 正文抽取:把原文 HTML 变成可安全渲染的块数组(纯 JS,无三方依赖)
 *
 * 输出是结构化 blocks(标题/段落/列表/引用/代码/图片),前端只按类型
 * 渲染 React 元素,**不注入任何 HTML**,所以不需要额外的 sanitize 兜底。
 * ============================================================ */

const ARTICLE_CACHE_VERSION = 4;
const ARTICLE_MAX_BYTES = 5 * 1024 * 1024;
const ARTICLE_MAX_BLOCKS = 500;
const ARTICLE_MAX_TEXT = 60000;
const ARTICLE_MAX_IMAGES = 16;

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
/** 会被当成"段落"来打分的块级标签。 */
const PARA_TAGS = new Set(["p", "pre", "blockquote", "h2", "h3", "h4", "figcaption", "td"]);
/** 界面套话:短行命中就直接丢。 */
const UI_NOISE_RE = /^(登录|注册|登录\/注册|首页|消息|我的|更多|展开|收起|打开APP|下载APP|下载客户端|收藏|点赞|评论|分享|举报|返回顶部|上一篇|下一篇|相关阅读|热门推荐|扫码关注|关注我们|广告)$/u;

/**
 * 噪声容器:class/id 命中这些语义的整棵子树,在给正文打分之前就剪掉。
 * 导航 / 页头页脚 / 侧栏 / 评论区 / 推荐位 / 广告 / 面包屑 / 登录框 / 二维码…
 */
const NOISE_HINT_RE = /(?:^|[\s_-])(?:nav|navbar|navigation|menu|footer|header|sidebar|aside|comment|comments|share|social|related|recommend|recommendation|hot|rank|ranking|ad|ads|advert|advertisement|advertising|banner|promo|promotion|sponsor|breadcrumb|pagination|pager|subscribe|subscription|login|signin|signup|qrcode|qr-code|download|toolbar|widget|popup|modal|newsletter|copyright|disclaimer|statement|tags?)(?:$|[\s_-])|相关阅读|相关推荐|相关文章|推荐阅读|广告|评论|导航|热门|排行榜|猜你喜欢|免责声明|版权声明/i;

/** 正文里命中就"到此为止"的段落:后面全是推荐位 / 评论区 / 版权声明。 */
const STOP_BLOCK_RE = /^(?:相关阅读|相关文章|相关推荐|相关快讯|相关新闻|推荐阅读|延伸阅读|热门推荐|热门文章|热门内容|更多精彩|猜你喜欢|你可能还喜欢|你可能错过|往期回顾|近期动态|最新动态|社区动态|编辑推荐|每日精选|更多推荐|阅读下一篇|阅读上一篇|下一篇|全部评论|评论区|发表评论|网友评论|免责声明|版权声明|以上内容|>\s*(?:下载|关注|打开|扫码|订阅))/u;

/** 纯界面词:整行就是这个才算噪声,避免误伤正文里出现这些词。 */
const UI_WORD_RE = /^(?:登录|注册|首页|下载|打开|安装|广告|推广|赞助|分享|分享到|分享至|收藏|点赞|评论|举报|返回|返回目录|返回顶部|上一篇|下一篇|阅读全文|查看全文|点击查看|点击前往|前往讨论|加入讨论|放大|缩小|全文复制|复制全文|打印|字号|扫码关注|扫码|关注我们|加入我们|关于我们|联系我们|隐私政策|用户协议|服务条款|网站地图|RSS|English|登录\/注册)(?:\s*[\d+]+)?$/u;
/** 元信息行:来源 / 责任编辑 / 作者 / 时间 这类,整行都很短时才丢。 */
const META_LINE_RE = /^(?:责任编辑|责编|校对|编辑|来源|原标题|作者|记者|编导|摄像|剪辑|制片|主播|配音|出品|制作|发布时间|更新时间|发布于|发表于|阅读|浏览|字数|本文转自|本文来自)[:：\s\d]/u;
/** 小标题里只要出现这些词,后面就是推荐位/动态/评论区(标题可能带站点前缀)。 */
const HEADING_STOP_RE = /(?:相关阅读|相关文章|相关推荐|推荐阅读|延伸阅读|热门推荐|热门文章|猜你喜欢|你可能错过|你可能还喜欢|近期动态|最新动态|社区动态|编辑推荐|每日精选|更多推荐|相关快讯|评论区)/u;
/** 带"前往购买/下载看看"这类行动号召的短行,基本是推广位。 */
const CTA_RE = /(?:前往购买|前往查看|前往了解|立刻前往|立即购买|点击购买|点击前往|下载看看|去下载|立即体验|点击下载|扫码购买|前往官网)\s*$/u;
/** 一整行只由工具栏按钮词拼成(「返回目录 放大 缩小」)。 */
const UI_ONLY_RE = /^(?:(?:返回|返回目录|返回顶部|放大|缩小|全文复制|复制全文|打印|字号|上一篇|下一篇|分享|分享到|收藏|点赞|评论|举报|纠错|下载|打开APP)\s*)+$/u;
/** 【纠错】【责任编辑:xxx】这类方括号界面行。 */
const BRACKET_UI_RE = /^[【\[（(]\s*(?:纠错|举报|广告|编辑|责任编辑|来源|分享|收藏|返回|上一篇|下一篇)\s*[】\]）)]?/u;

/** 「首页 > 时政 > 正文」这种面包屑。 */
const BREADCRUMB_RE = /^[^。！？]{0,40}?(?:\s*[>»›｜|]\s*[^。！？]{1,24}){2,}\s*$/u;
const PUNCT_ONLY_RE = /^[\s\d.,:;!?\-—–_~·…、。，：；！？（）()【】\[\]"'“”‘’]+$/u;
const DATELINE_RE = /^(?:\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}日?(?:\s*\d{1,2}:\d{2})?(?:\s*(?:分享|分享至|评论|收藏|阅读|浏览|来源))?|\d+\s*(?:秒|分钟|小时|天|周|月|年)前)$/u;
const AD_IMAGE_RE = /(?:^|[/_.-])(?:ad|ads|advert|advertisement|advertising|banner|promo|promotion|sponsor|tuiguang)(?:[/_.-]|$)/i;

const NOISE_TAGS = [
  "script", "style", "noscript", "iframe", "object", "embed", "svg", "canvas",
  "template", "head", "form", "nav", "footer", "aside", "menu", "dialog", "button", "select", "textarea",
];

/** 按响应头 / meta charset 解码 HTML(中文站点常见 gbk,不能一律当 utf-8)。 */
function decodeHtmlBuffer(buf, contentType) {
  let charset = "";
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(String(contentType || ""));
  if (fromHeader) charset = fromHeader[1].toLowerCase();
  if (!charset) {
    const head = buf.subarray(0, 4096).toString("latin1");
    const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head) ||
      /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w-]+)/i.exec(head);
    if (fromMeta) charset = fromMeta[1].toLowerCase();
  }
  if (!charset) charset = "utf-8";
  const alias = { "gb2312": "gbk", "gb_2312": "gbk", "utf8": "utf-8", "x-gbk": "gbk", "x-gb2312": "gbk" };
  const label = alias[charset] || charset;
  try { return new TextDecoder(label).decode(buf); } catch { /* 未知编码,退 utf-8 */ }
  try { return new TextDecoder("utf-8").decode(buf); } catch { return buf.toString("utf8"); }
}

function escapeRegExp(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 去掉脚本/样式/导航等噪声节点(成对标签迭代移除,清掉主要嵌套)。 */
function removeNoiseHtml(html) {
  let out = String(html || "").replace(/<!--[\s\S]*?-->/g, " ");
  for (const tag of NOISE_TAGS) {
    const paired = new RegExp("<" + tag + "\\b[^>]*>[\\s\\S]*?<\\/" + tag + "\\s*>", "gi");
    for (let i = 0; i < 4; i++) {
      const next = out.replace(paired, " ");
      if (next === out) break;
      out = next;
    }
    out = out.replace(new RegExp("<" + tag + "\\b[^>]*\\/?>", "gi"), " ");
  }
  return out;
}

/** HTML 片段 → 纯文本(用于打分/兜底)。 */
function htmlToText(fragment) {
  const text = String(fragment || "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeXmlEntities(text).replace(/\s+/g, " ").trim();
}

/**
 * 极简 HTML → 树。
 *
 * 只关心标签、class/id 和文本,保留每个节点的 start/end 字符偏移,
 * 选出正文容器后直接按偏移切字符串,不用再序列化回 HTML。
 * 不完整的实现(不处理 CDATA/注释外的怪写法)对新闻页足够。
 */
function parseHtmlTree(html) {
  const source = String(html || "");
  const root = { tag: "#root", attrs: "", children: [], start: 0, end: source.length, depth: 0 };
  const stack = [root];
  const re = /<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    if (m[5] !== undefined) {
      if (m[5].trim() !== "") {
        stack[stack.length - 1].children.push({ tag: "#text", text: m[5], start: m.index, end: re.lastIndex, depth: stack.length });
      }
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          for (let j = i; j < stack.length; j++) stack[j].end = re.lastIndex;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const node = { tag, attrs: m[3] || "", children: [], start: m.index, end: re.lastIndex, depth: stack.length };
    stack[stack.length - 1].children.push(node);
    if (!VOID_TAGS.has(tag) && m[4] !== "/") stack.push(node);
  }
  return root;
}

const BLOCK_CHILD_TAGS = new Set(["p", "div", "section", "article", "ul", "ol", "table", "pre", "blockquote", "figure"]);

/** 递归统计每棵子树的文本量 / 链接文本量 / 段落分,结果挂在 node.__m 上。 */
function measureNode(node, inLink) {
  if (node.tag === "#text") {
    const len = String(node.text || "").replace(/\s+/g, "").length;
    const m = { textLen: len, linkLen: inLink ? len : 0, pScore: 0, hasBlockChild: false };
    node.__m = m;
    return m;
  }
  if (node.noise) {
    const blank = { textLen: 0, linkLen: 0, pScore: 0, hasBlockChild: false };
    node.__m = blank;
    return blank;
  }
  const isLink = node.tag === "a";
  let textLen = 0;
  let linkLen = 0;
  let pScore = 0;
  let hasBlockChild = false;
  for (const child of node.children) {
    const m = measureNode(child, inLink || isLink);
    textLen += m.textLen;
    linkLen += m.linkLen;
    pScore += m.pScore;
    if (BLOCK_CHILD_TAGS.has(child.tag)) hasBlockChild = true;
  }
  if (PARA_TAGS.has(node.tag)) {
    pScore += Math.min(textLen, 1500);
  } else if ((node.tag === "div" || node.tag === "section") && !hasBlockChild && textLen >= 60) {
    // 有些中文站点用 div 充当段落
    pScore += Math.min(textLen, 900);
  }
  const m = { textLen, linkLen, pScore, hasBlockChild };
  node.__m = m;
  return m;
}

function classHintOf(node) {
  return ((attrValue(node.attrs, "class") || "") + " " + (attrValue(node.attrs, "id") || "")).toLowerCase();
}

/** 该节点是不是界面噪声容器(导航/页脚/侧栏/推荐位…)。 */
function looksLikeNoise(node) {
  if (node.tag === "nav" || node.tag === "footer" || node.tag === "aside" || node.tag === "menu" || node.tag === "header") return true;
  const hint = classHintOf(node);
  if (hint === "") return false;
  return NOISE_HINT_RE.test(hint);
}

/** 子树里是否装着真正的正文标记(article);装着的就不整棵剪掉,避免误伤。 */
function containsArticle(node) {
  if (node.tag === "article") return true;
  if (!node.children) return false;
  for (const child of node.children) {
    if (containsArticle(child)) return true;
  }
  return false;
}

/** 标记噪声子树(命中即整棵标记,不再下探)。 */
const NOISE_ELIGIBLE_TAGS = new Set(["div", "section", "aside", "header", "footer", "nav", "form", "ul", "ol", "dl", "table", "tbody", "tr", "td", "th", "figure"]);

function markNoise(root) {
  const walk = (node) => {
    if (!node.children || node.tag === "#text") return;
    const eligible = NOISE_ELIGIBLE_TAGS.has(node.tag);
    if (eligible && looksLikeNoise(node) && !containsArticle(node)) {
      node.noise = true;
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(root);
}

function clearNoise(root) {
  const walk = (node) => {
    if (!node.children || node.tag === "#text") return;
    if (node.noise) delete node.noise;
    for (const child of node.children) walk(child);
  };
  walk(root);
}

function collectNoiseRanges(root) {
  const ranges = [];
  const walk = (node) => {
    if (!node.children || node.tag === "#text") return;
    if (node.noise) { ranges.push([node.start, node.end]); return; }
    for (const child of node.children) walk(child);
  };
  walk(root);
  return ranges;
}

/** 按绝对偏移从片段里挖掉噪声区间(从后往前切,偏移不失效)。 */
function stripRanges(html, start, end, ranges) {
  let out = html.slice(start, end);
  const inside = ranges
    .filter(([s, e]) => s >= start && e <= end)
    .sort((a, b) => b[0] - a[0]);
  for (const [s, e] of inside) {
    out = out.slice(0, s - start) + out.slice(e - start);
  }
  return out;
}

/** 容器打分:段落分先行,链接密度惩罚,语义提示加权,深一点的容器更具体。 */
function containerScore(node) {
  if (node.noise) return -1;
  const m = node.__m || { textLen: 0, linkLen: 0, pScore: 0 };
  if (m.textLen < 120) return -1;
  const density = Math.min(1, m.linkLen / Math.max(1, m.textLen));
  let score = m.pScore * (1 - density * 0.9);
  const hint = classHintOf(node);
  if (node.tag === "article") score += 120;
  if (node.tag === "main") score += 80;
  if (/(article|content|post|entry|detail|story|read|正文)/.test(hint)) score += 60;
  if (/(comment|share|related|recommend|sidebar|footer|header|nav|menu|login|toolbar|advert|banner|promo|widget)/.test(hint)) score -= 260;
  score += Math.min(30, (node.depth || 0) * 3);
  return score;
}

function collectContainers(root) {
  const out = [];
  const walk = (node) => {
    if (node.noise) return;
    if (node.tag !== "#text" && node.__m) {
      if (["article", "main", "div", "section", "td", "body"].includes(node.tag)) out.push(node);
      for (const child of node.children) walk(child);
    }
  };
  walk(root);
  return out;
}

/**
 * 从得分最高的容器继续向下找"更具体的正文"。
 *
 * 外层 wrapper 往往因为包含正文+导航而总分更高,但真正好读的是里面
 * 那个只装正文的子容器。判据:子容器保留了父级 ≥75% 的段落分,
 * 且链接密度没有变差。
 */
function descendToBody(node) {
  let current = node;
  for (let i = 0; i < 10; i++) {
    const parentM = current.__m;
    let next = null;
    let nextScore = -1;
    for (const child of current.children) {
      if (child.tag === "#text" || !child.__m) continue;
      if (!["div", "section", "article", "main", "td"].includes(child.tag)) continue;
      const m = child.__m;
      if (m.textLen < 150 || m.pScore < parentM.pScore * 0.75) continue;
      const childDensity = m.linkLen / Math.max(1, m.textLen);
      const parentDensity = parentM.linkLen / Math.max(1, parentM.textLen);
      if (childDensity > parentDensity + 0.12) continue;
      if (m.pScore > nextScore) { next = child; nextScore = m.pScore; }
    }
    if (!next) break;
    current = next;
  }
  return current;
}

/** 选出正文容器;没有明显强于整页的候选时退回整页。 */
function pickMainHtml(rawHtml) {
  const clean = removeNoiseHtml(rawHtml);
  const root = parseHtmlTree(clean);
  markNoise(root);
  measureNode(root, false);
  // 安全网:畸形 HTML 里未闭合的 header/nav 可能把正文一起圈进噪声区间。
  // 一旦剪完只剩很少文字,就放弃剪枝按原样选(宁可差一点,不能整篇吞掉)。
  const rawTextLen = htmlToText(clean).length;
  const bodyProbe = (function find(node) {
    if (!node || !node.children) return null;
    if (node.tag === "body") return node;
    for (const child of node.children) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  })(root);
  if (bodyProbe && rawTextLen > 200 && (bodyProbe.__m || {}).textLen < rawTextLen * 0.4) {
    clearNoise(root);
    measureNode(root, false);
  }
  const bodyNode = (function find(node) {
    if (!node || !node.children) return null;
    if (node.tag === "body") return node;
    for (const child of node.children) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  })(root);
  const bodyScore = bodyNode ? containerScore(bodyNode) : -1;
  let best = null;
  let bestScore = -1;
  for (const node of collectContainers(root)) {
    // body 是"兜底",不参与择优:它必然包含正文,分只会因为导航/推荐更高
    if (node.tag === "body") continue;
    const score = containerScore(node);
    if (score <= 0) continue;
    if (score > bestScore) { best = node; bestScore = score; }
  }
  const ranges = collectNoiseRanges(root);
  const enough = Boolean(best) && bestScore >= 150;
  if (!enough) {
    return { html: stripRanges(clean, 0, clean.length, ranges), source: "body", score: Math.max(0, bodyScore) };
  }
  const picked = descendToBody(best);
  return { html: stripRanges(clean, picked.start, picked.end, ranges), source: "container", score: bestScore };
}

function extractMetaContent(html, key) {
  const re = new RegExp("<meta[^>]+(?:name|property|itemprop)\\s*=\\s*[\"']" + escapeRegExp(key) + "[\"'][^>]*>", "i");
  const tag = re.exec(String(html || ""));
  if (!tag) return "";
  return decodeXmlEntities(attrValue(tag[0], "content") || "").trim();
}

function absoluteUrl(raw, base) {
  const text = String(raw || "").trim();
  if (text === "" || /^data:/i.test(text) || /^javascript:/i.test(text)) return "";
  try {
    return base ? new URL(text, base).toString() : new URL(text).toString();
  } catch {
    return "";
  }
}

function cleanArticleTitle(raw, siteName) {
  let title = String(raw || "").replace(/\s+/g, " ").trim();
  title = title.replace(/^【?(?:原创|转载|独家)】?\s*/u, "");
  if (siteName && title.endsWith(siteName)) {
    title = title.slice(0, -siteName.length).replace(/[\s\-_|–—·]+$/u, "").trim();
  }
  if (title === "") return "";
  // 「标题 - 站点名」/「标题_站点名」这类后缀,只在尾段很短时才砍,避免误伤带破折号的标题
  const parts = title.split(/\s+[-_|–—]\s+/);
  if (parts.length >= 2) {
    const tail = parts[parts.length - 1];
    if (tail.length > 0 && tail.length <= 24 && title.length - tail.length >= 8) {
      title = parts.slice(0, -1).join(" - ").trim();
    }
  }
  // 中文站点常见「标题|站点名」(无空格),尾段很短才砍
  const pipeParts = title.split(/\s*[|｜]\s*/);
  if (pipeParts.length >= 2) {
    const tail = pipeParts[pipeParts.length - 1];
    if (tail.length > 0 && tail.length <= 24 && title.length - tail.length >= 10) {
      title = pipeParts.slice(0, -1).join("|").trim();
    }
  }
  return title.slice(0, 300);
}

function normalizeKey(text) {
  return String(text || "").toLowerCase()
    .replace(/[\s\u3000]/g, "")
    .replace(/[.,;:!?'"“”‘’()（）\[\]【】<>《》|｜·•\-—_/、。，：；！？]/g, "");
}

/** 一段文字是不是"根本不是正文"(面包屑/界面词/元信息/标题重复)。 */
function isJunkParagraph(text, titleKey) {
  const value = String(text || "").trim();
  if (value === "") return true;
  if (PUNCT_ONLY_RE.test(value)) return true;
  if (DATELINE_RE.test(value)) return true;
  if (UI_WORD_RE.test(value)) return true;
  if (value.length <= 40 && UI_ONLY_RE.test(value)) return true;
  if (value.length <= 80 && CTA_RE.test(value)) return true;
  if (value.length <= 24 && BRACKET_UI_RE.test(value)) return true;
  if (value.length <= 30 && /(?:制作|出品|摄制|录制|剪辑|配音)$/u.test(value) && !/[。！？]/u.test(value)) return true;
  if (value.length <= 60 && BREADCRUMB_RE.test(value)) return true;
  if (value.length <= 40 && META_LINE_RE.test(value)) return true;
  // 开头的来源署名:「本文来自微信公众号：xxx,作者:xxx」
  if (value.length <= 60 && /^(?:本文来自|本文转自|本文系|文章来源|内容来源|题图来自)/u.test(value)) return true;
  return false;
}

/** 主体 HTML → 结构化块。 */
function blocksFromHtml(fragment, baseUrl, options = {}) {
  const titleKeys = new Set([normalizeKey(options.title), normalizeKey(options.siteName || "")].filter(Boolean));
  const siteKey = normalizeKey(options.siteName);
  const codes = [];
  const images = [];
  let html = String(fragment || "");

  html = html.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const code = decodeXmlEntities(String(inner).replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
    codes.push(code.slice(0, 4000));
    return "\n\u0001C" + (codes.length - 1) + "\u0001\n";
  });
  html = html.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    return "\n\u0001H" + (Number(level) <= 2 ? 2 : 3) + "\u0001" + inner + "\n";
  });
  html = html.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    return "\n\u0001Q\u0001" + String(inner).replace(/<[^>]+>/g, " ") + "\n";
  });
  html = html.replace(/<li\b[^>]*>/gi, "\n\u0001L\u0001");
  html = html.replace(/<img\b([^>]*)>/gi, (_m, attrs) => {
    const rawSrc = attrValue(attrs, "src") || attrValue(attrs, "data-src") ||
      attrValue(attrs, "data-original") || attrValue(attrs, "data-actualsrc");
    const url = absoluteUrl(rawSrc, baseUrl);
    if (url === "") return " ";
    if (/\b(?:1x1|spacer|pixel|blank|transparent|loading|placeholder)[.-]/i.test(url)) return " ";
    if (/\.svg(?:[?#]|$)/i.test(url)) return " ";
    // 头像 / 二维码 / 图标 / 分享条 / 广告位图
    if (/\/(?:avatars?|qrcodes?|qr-code|logos?|icons?|sprites?|emoji|badges?|share|ads?|advert\w*|banners?|promos?|sponsors?)\//i.test(url)) return " ";
    // 二维码 / App 推广图(常见文件名:ewm.png、zxcode_xxx、pc_xhqm.png、erweima)
    if (/(?:^|[/_.-])(?:ewm|erweima|qrcode|qr-code|qr_?code|zxcode|xhqm|appcode)(?:[/_.-]|$)/i.test(url)) return " ";
    // 单字母占位图(t.png / s.gif)、分隔线、加载图
    if (/(?:^|\/)[a-z]\.(?:png|gif|jpe?g|webp)(?:[?#]|$)/i.test(url)) return " ";
    if (/\.(?:gif)(?:[?#]|$)/i.test(url)) return " ";
    if (AD_IMAGE_RE.test(url)) return " ";
    const width = Number(attrValue(attrs, "width") || 0);
    const height = Number(attrValue(attrs, "height") || 0);
    if ((width > 0 && width < 80) || (height > 0 && height < 80)) return " ";
    const alt = decodeXmlEntities(attrValue(attrs, "alt") || "").slice(0, 120);
    if (/二维码|扫码|头像|logo|广告|推广|下载\s*APP/i.test(alt)) return " ";
    images.push(url);
    return "\n\u0001I\u0001" + url + "\u0001" + alt + "\n";
  });
  html = html.replace(/<\/?(?:p|div|section|article|table|thead|tbody|tfoot|tr|ul|ol|dl|dt|dd|figure|figcaption|hr|br|td|th|h[1-6])\b[^>]*>/gi, "\n");
  html = html.replace(/<[^>]*>/g, " ");
  const text = decodeXmlEntities(html);

  const blocks = [];
  const seenKeys = new Set();
  const longKeys = [];
  let total = 0;
  let truncated = false;
  let stopped = false;

  for (const rawLine of text.split(/\n+/)) {
    const line = rawLine
      .replace(/\u00a0|\u3000/g, " ")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/[ \t]+/g, " ")
      .trim();
    if (line === "") continue;
    let block = null;
    if (line.startsWith("\u0001")) {
      const end = line.indexOf("\u0001", 1);
      if (end < 0) continue;
      const kind = line.slice(1, end);
      const rest = line.slice(end + 1);
      if (kind === "H2" || kind === "H3") {
        const content = rest.replace(/\s+/g, " ").trim();
        if (content !== "") block = { type: kind === "H2" ? "h2" : "h3", text: content.slice(0, 200) };
      } else if (kind === "Q") {
        const content = rest.replace(/\s+/g, " ").trim();
        if (content.length > 1) block = { type: "quote", text: content.slice(0, 2000) };
      } else if (kind === "L") {
        const content = rest.replace(/\s+/g, " ").trim();
        if (content !== "") block = { type: "li", text: content.slice(0, 1000) };
      } else if (kind === "I") {
        const sep = rest.indexOf("\u0001");
        const url = (sep >= 0 ? rest.slice(0, sep) : rest).trim();
        const alt = sep >= 0 ? rest.slice(sep + 1).trim() : "";
        if (url !== "") block = { type: "img", src: url, alt: alt.slice(0, 120) };
      } else if (kind.startsWith("C")) {
        const code = codes[Number(kind.slice(1))];
        if (typeof code === "string" && code.trim() !== "") {
          block = code.trim().indexOf("\n") < 0 && code.trim().length > 60
            ? { type: "p", text: code.trim() }
            : { type: "pre", text: code };
        }
      }
    } else if (line.length >= 2) {
      block = { type: "p", text: line.slice(0, 4000) };
    }
    if (!block) continue;

    // 标题/小标题命中"相关阅读/评论区"就停:后面整段都不是正文
    // 停止标记通常出现在正文之后。正文还没攒到东西时遇到「下一篇」这类
    // 导航按钮,说明它排在正文之前(页头工具栏),不能就此截断。
    const hasRealContent = total >= 120 || blocks.some((b) => String(b.text || "").length >= 20);
    if (hasRealContent && (block.type === "p" || block.type === "h2" || block.type === "h3") && STOP_BLOCK_RE.test(block.text || "")) {
      stopped = true;
      break;
    }
    if (hasRealContent && (block.type === "h2" || block.type === "h3") &&
      String(block.text || "").length <= 24 && HEADING_STOP_RE.test(block.text || "")) {
      stopped = true;
      break;
    }
    // 页面里重复出现的标题(顶栏 h1、文末再贴一次标题)不算正文
    const blockKeyOfTitle = normalizeKey(block.text || "");
    if (blockKeyOfTitle !== "") {
      if (titleKeys.has(blockKeyOfTitle)) continue;
      const isTitleish = block.type === "h2" || block.type === "h3" || (block.type === "p" && blockKeyOfTitle.length <= 80);
      if (isTitleish && blockKeyOfTitle.length >= 8) {
        let dup = false;
        for (const tk of titleKeys) {
          if (tk.length >= 8 && (tk.startsWith(blockKeyOfTitle) || blockKeyOfTitle.startsWith(tk))) { dup = true; break; }
        }
        if (dup) continue;
      }
    }
    if (block.type === "li") {
      // 列表项里的推广尾巴(「…现货上架少数派。 前往购买」)
      if (block.text.length <= 160 && CTA_RE.test(block.text)) continue;
      if (UI_ONLY_RE.test(block.text)) continue;
    }
    if (block.type === "p") {
      if (isJunkParagraph(block.text, "")) continue;
      if (siteKey && block.text.length <= 30 && normalizeKey(block.text) === siteKey) continue;
      if (/^https?:\/\/\S+$/i.test(block.text)) continue;
      if (/^[a-z]{2}(?:-[a-z]{2})?$/i.test(block.text)) continue;
    }
    const bodyKey = normalizeKey(block.text || "");
    const key = bodyKey || (block.type + "|" + normalizeKey(block.src || ""));
    if (seenKeys.has(key)) continue;
    // 推荐位常把正文再贴一遍:长段落做包含式去重
    if (bodyKey.length >= 24) {
      let dup = false;
      for (const prev of longKeys) {
        if (prev === bodyKey) { dup = true; break; }
        if (prev.length >= 24 && bodyKey.length >= 24 &&
          (prev.indexOf(bodyKey) >= 0 || bodyKey.indexOf(prev) >= 0)) { dup = true; break; }
      }
      if (dup) continue;
      longKeys.push(bodyKey);
    }
    seenKeys.add(key);
    total += (block.text || "").length;
    if (blocks.length >= ARTICLE_MAX_BLOCKS || total > ARTICLE_MAX_TEXT) { truncated = true; break; }
    blocks.push(block);
  }

  // 文末常见的"推广/导购"列表:连续 li 且带行动号召,整段裁掉
  while (blocks.length > 0) {
    const last = blocks[blocks.length - 1];
    if (last.type !== "li" || String(last.text || "").length > 160 || !CTA_RE.test(last.text || "")) break;
    blocks.pop();
  }

  const uniqueImages = [];
  for (const src of images) if (!uniqueImages.includes(src)) uniqueImages.push(src);

  return { blocks, textLength: total, truncated, stopped, images: uniqueImages.slice(0, ARTICLE_MAX_IMAGES) };
}

/**
 * 抽取一篇文章。
 *
 * @param {string} rawHtml 原始页面 HTML
 * @param {string} baseUrl  用于补全相对链接的地址
 * @param {{title?:string, siteName?:string}} fallback 兜底元信息
 */
function extractArticle(rawHtml, baseUrl, fallback = {}) {
  const raw = String(rawHtml || "");
  const metaTitle = extractMetaContent(raw, "og:title") || extractMetaContent(raw, "twitter:title");
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const docTitle = titleTag ? decodeXmlEntities(titleTag[1]).replace(/\s+/g, " ").trim() : "";
  const siteName = extractMetaContent(raw, "og:site_name") || extractMetaContent(raw, "application-name") || "";
  const author = extractMetaContent(raw, "author") || extractMetaContent(raw, "article:author") || "";
  const publishedAt = extractMetaContent(raw, "article:published_time") || extractMetaContent(raw, "pubdate") || "";
  const picked = pickMainHtml(raw);
  const title = cleanArticleTitle(metaTitle || docTitle || fallback.title || "", siteName || fallback.siteName || "");
  const parsed = blocksFromHtml(picked.html, baseUrl, {
    title: title || fallback.title || "",
    siteName: siteName || fallback.siteName || "",
  });
  return {
    title: title || fallback.title || "",
    siteName: siteName || fallback.siteName || "",
    author,
    publishedAt,
    blocks: parsed.blocks,
    images: parsed.images,
    textLength: parsed.textLength,
    truncated: parsed.truncated,
    stopped: parsed.stopped,
    extractor: picked.source,
    score: picked.score,
  };
}

/* ============================================================
 * 存储层:news/sources.json + news/items.json + news/digests/
 * ============================================================ */

const MAX_ITEMS = 3000;
/**
 * 条目保留期(天):默认 7 天。
 *
 * 豁免(见 normalizeItems):
 *   - 已收藏(starred)       —— 用户显式要留
 *   - AI 已消费(aiAt 有值)  —— 简报引用过,删了会让历史简报指向空条目
 * 其余条目按发布时间(无发布时间则按入库时间)到期淘汰。
 */
const ITEM_TTL_DAYS = 7;
/** 正文缓存的磁盘保留上限(天);条目被清理时缓存随之删除。 */
const ARTICLE_CACHE_DAYS = 90;

function createStore(root) {
  const sourcesFile = join(root, "sources.json");
  const itemsFile = join(root, "items.json");
  const digestDir = join(root, "digests");
  const digestIndexFile = join(digestDir, "index.json");
  const articleDir = join(root, "articles");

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
        lastRefreshAt: typeof raw?.settings?.lastRefreshAt === "string" ? raw.settings.lastRefreshAt : "",
        digestAutoTime: typeof raw?.settings?.digestAutoTime === "string" ? raw.settings.digestAutoTime : "",
        lastDigestAt: typeof raw?.settings?.lastDigestAt === "string" ? raw.settings.lastDigestAt : "",
        lastDigestAttemptAt: typeof raw?.settings?.lastDigestAttemptAt === "string" ? raw.settings.lastDigestAttemptAt : "",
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
      // 标星 / AI 已消费:永久保留
      if (it.starred === true) return true;
      if (typeof it.aiAt === "string" && it.aiAt !== "") return true;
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

  /**
   * 清理正文缓存:条目已不在库里的一律删;还在的超过缓存上限也删。
   * @param {Iterable<string>} keepIds 仍需要缓存的条目 id
   * @returns {Promise<number>} 删除数量
   */
  async function pruneArticles(keepIds) {
    let names;
    try { names = await readdir(articleDir); } catch { return 0; }
    const keep = keepIds instanceof Set ? keepIds : new Set(keepIds || []);
    const cutoff = Date.now() - ARTICLE_CACHE_DAYS * 86400000;
    let removed = 0;
    for (const file of names) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -5);
      const full = join(articleDir, file);
      let drop = !keep.has(id);
      if (!drop) {
        const cached = readJsonSafe(full, null);
        const at = Date.parse(cached?.fetchedAt || "") || 0;
        if (at !== 0 && at < cutoff) drop = true;
      }
      if (drop) {
        try { await unlink(full); removed += 1; } catch { /* 已被别的进程删掉,忽略 */ }
      }
    }
    return removed;
  }

  return {
    root,
    sourcesFile,
    itemsFile,
    digestDir,
    digestIndexFile,
    articleDir,
    loadSources,
    loadItems,
    saveSources,
    saveItems,
    loadDigestIndex,
    saveDigestIndex,
    normalizeItems,
    pruneArticles,
  };
}

/* ============================================================
 * 保留策略:过期清理 + 历史简报回填
 * ============================================================ */

/** 条目为什么被保留:starred(收藏) / ai(AI 消费过) / ttl(按 7 天到期)。 */
function retentionModeOf(item) {
  if (!item) return "ttl";
  if (item.starred === true) return "starred";
  if (typeof item.aiAt === "string" && item.aiAt !== "") return "ai";
  return "ttl";
}

/** 只对 ttl 条目有意义:按发布时间 + 7 天算出过期时刻。 */
function retentionExpiresAt(item) {
  if (!item || retentionModeOf(item) !== "ttl") return "";
  const base = Date.parse(item.publishedAt || item.fetchedAt || "") || 0;
  if (base === 0) return "";
  return new Date(base + ITEM_TTL_DAYS * 86400000).toISOString();
}

/**
 * 历史简报里出现过的条目补 aiAt 标记。
 *
 * 升级到 7 天保留后,老数据如果没有这层回填,上次生成简报用过的条目
 * 会因为"发布超过 7 天"被清掉,历史简报就指向不存在的条目了。
 *
 * @returns {Promise<number>} 新标记的条目数
 */
async function backfillDigestMarks(store) {
  const index = store.loadDigestIndex();
  if (!Array.isArray(index.items) || index.items.length === 0) return 0;
  const marks = new Map();
  for (const row of index.items.slice(0, 200)) {
    if (!row || !/^d_[A-Za-z0-9]+$/.test(String(row.id || ""))) continue;
    const digest = readJsonSafe(join(store.digestDir, row.id + ".json"), null);
    if (!digest) continue;
    const at = String(digest.createdAt || row.createdAt || "");
    for (const entry of (Array.isArray(digest.items) ? digest.items : [])) {
      const id = String(entry?.id || "");
      if (id !== "" && !marks.has(id)) marks.set(id, { at, digestId: row.id });
    }
  }
  if (marks.size === 0) return 0;
  const db = store.loadItems();
  let marked = 0;
  for (const item of db.items) {
    const mark = marks.get(item.id);
    if (!mark) continue;
    if (typeof item.aiAt === "string" && item.aiAt !== "") continue;
    item.aiAt = mark.at || nowIso();
    item.aiDigestId = mark.digestId;
    marked += 1;
  }
  if (marked > 0) await store.saveItems();
  return marked;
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

/**
 * 批量刷新(并发 4)。串行抓 80+ 个源要好几分钟,定时更新会一直占着网络;
 * 并发抓取只影响网络 I/O,source 对象在同一份内存里按索引写回,不会互相覆盖。
 */
async function refreshMany(store, sources, { force = false, concurrency = 4 } = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const results = new Array(list.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= list.length) return;
      results[index] = await refreshOne(store, list[index], { force });
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(Math.max(1, concurrency), list.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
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
  const cutoff = Date.now() - ITEM_TTL_DAYS * 86400000;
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
    // 已超出保留期的条目不入库:否则每次刷新都会"新增"一批马上又被裁掉的
    // (feed 里长期挂着老文章,会变成每次刷新都 added>0 的假象)
    const publishedMs = Date.parse(raw.publishedAt || "") || 0;
    if (!existing && publishedMs !== 0 && publishedMs < cutoff) continue;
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
    "4. 中文输出,克制、具体,不要写「本文介绍了」这类空话;",
    "5. brief 与 topics.summary 里每个具体事实后面紧跟 [编号] 标出来源条目(编号就是输入里的序号),方便读者点回原文。",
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
    "约束:topics 3-6 个;items 必须覆盖全部 " + items.length + " 条;priorities 与 items 的编号一致只是排序不同;brief 与 topics.summary 中的具体事实要用 [编号] 标来源,编号必须来自上面的条目编号。",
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

/**
 * 把简报文本里的 [编号] 引用换成带链接的 Markdown,存档点开就能回原文。
 * 编号对不上条目时保留原文。
 */
function refsToMarkdownLinks(text, digest) {
  const byRef = new Map();
  for (const it of digest.items || []) {
    if (it && it.ref) byRef.set(Number(it.ref), it);
  }
  return String(text || "").replace(/[\[【［]\s*(\d{1,3}(?:\s*(?:,|，|、|-|–)\s*\d{1,3})*)\s*[\]】］]/g, (whole, inner) => {
    const parts = String(inner).split(/\s*(?:,|，|、)\s*/);
    const labels = [];
    for (const part of parts) {
      const range = /^(\d{1,3})\s*[-–]\s*(\d{1,3})$/.exec(part);
      const refs = [];
      if (range) {
        const from = Number(range[1]);
        const to = Number(range[2]);
        for (let n = from; n <= to && n - from < 20; n++) refs.push(n);
      } else if (/^\d{1,3}$/.test(part)) {
        refs.push(Number(part));
      }
      for (const ref of refs) {
        const row = byRef.get(ref);
        labels.push(row && row.link ? "[" + ref + "](" + row.link + ")" : "[" + ref + "]");
      }
    }
    return labels.length > 0 ? labels.join("") : whole;
  });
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
  lines.push(digest.brief ? refsToMarkdownLinks(digest.brief, digest) : "(模型未给出简报正文)");
  lines.push("");
  if (digest.topics.length > 0) {
    lines.push("## 主题归类");
    lines.push("");
    for (const topic of digest.topics) {
      lines.push("### " + topic.name);
      lines.push("");
      if (topic.summary) lines.push(refsToMarkdownLinks(topic.summary, digest));
      lines.push("");
      const rows = digest.items.filter((it) => topic.itemIds.includes(it.id));
      for (const row of rows) {
        lines.push("- " + (row.oneLine || row.title) + (row.duplicateOf ? "(重复)" : ""));
        if (row.link) lines.push("  <" + row.link + ">");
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

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * 生成一份 AI 统一消费简报(HTTP 手点与每日定时共用)。
 * 失败时抛出带 status 的 Error,由调用方决定怎么报。
 */
async function createDigest(store, { scope = "unread", ids = [], note = "", markRead = true } = {}) {

    const db = store.normalizeItems();
    let pool;
    if (scope === "selected") {
      const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
      pool = db.items.filter((it) => wanted.has(it.id));
      if (pool.length === 0) { throw httpError(400, "没有选中任何资讯"); }
    } else {
      pool = db.items.filter((it) => !it.read);
      if (pool.length === 0) pool = db.items.slice(0, DIGEST_MAX_ITEMS);
      if (pool.length === 0) { throw httpError(400, "条目库是空的,先刷新订阅源"); }
    }
    pool = pool.slice(0, DIGEST_MAX_ITEMS);

    const llm = await resolveLlm();
    if (!llm.ok) { throw httpError(400, llm.error || "AI 未配置"); }

    const { system, user } = buildDigestPrompt(pool, String(note || "").slice(0, 300));
    let call;
    try {
      call = await callChat(llm, [
        { role: "system", content: system },
        { role: "user", content: user },
      ], { timeoutMs: 180000, maxTokens: 8000 });
    } catch (e) {
      throw httpError(502, e.message);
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
      note: String(note || ""),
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

    // 默认把这批"未读"标记为已读(可关);同时打上 AI 消费标记,永久保留
    {
      const wanted = new Set(pool.map((it) => it.id));
      const raw = store.loadItems();
      let changed = 0;
      let consumed = 0;
      let markedRead = 0;
      for (const it of raw.items) {
        if (!wanted.has(it.id)) continue;
        if (typeof it.aiAt !== "string" || it.aiAt === "") {
          it.aiAt = createdAt;
          it.aiDigestId = digest.id;
          consumed += 1;
          changed += 1;
        }
        if (markRead !== false && !it.read) { it.read = true; markedRead += 1; changed += 1; }
      }
      if (changed > 0) await store.saveItems();
      digest.aiConsumed = consumed;
      digest.markedRead = markedRead;
    }

    return digest;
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
      aiConsumed: items.items.filter((it) => typeof it.aiAt === "string" && it.aiAt !== "").length,
      digests: store.loadDigestIndex().items.length,
      autoRefreshMinutes: sources.settings.autoRefreshMinutes || 0,
      lastRefreshAt: sources.settings.lastRefreshAt || "",
      digestAutoTime: sources.settings.digestAutoTime || "",
      lastDigestAt: sources.settings.lastDigestAt || "",
      nextDigestAt: nextDigestAtOf(sources.settings),
      nextRefreshAt: (sources.settings.autoRefreshMinutes || 0) > 0 && sources.settings.lastRefreshAt
        ? new Date(Date.parse(sources.settings.lastRefreshAt) + (sources.settings.autoRefreshMinutes * 60000)).toISOString()
        : "",
      retention: {
        itemTtlDays: ITEM_TTL_DAYS,
        keepStarred: true,
        keepAiConsumed: true,
        maxItems: MAX_ITEMS,
        articleCacheDays: ARTICLE_CACHE_DAYS,
      },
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
      const prevCategory = normalizeCategory(existing.category);
      const nextCategory = normalizeCategory(input.category);
      existing.name = normalizeSourceName(input.name, normalized);
      existing.category = nextCategory;
      if (typeof input.enabled === "boolean") existing.enabled = input.enabled;
      existing.url = normalized;
      existing.updatedAt = nowIso();
      // 分类改了之后,已经入库的条目也要跟着走,否则按分类筛不到老条目
      if (prevCategory !== nextCategory) {
        const itemsDb = store.loadItems();
        let changed = 0;
        for (const it of itemsDb.items) {
          if (it.sourceId === existing.id) { it.category = nextCategory; changed += 1; }
        }
        if (changed > 0) await store.saveItems();
      }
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
    const results = await refreshMany(store, targets, { force });
    db.settings.lastRefreshAt = nowIso();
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
      items: list.slice(offset, offset + limit).map((it) => Object.assign({}, it, {
        retention: retentionModeOf(it),
        expiresAt: retentionExpiresAt(it),
      })),
      total: list.length,
      matched: list.length,
      offset,
      limit,
      stats: {
        all: db.items.length,
        unread: db.items.filter((it) => !it.read).length,
        starred: db.items.filter((it) => it.starred).length,
        aiConsumed: db.items.filter((it) => typeof it.aiAt === "string" && it.aiAt !== "").length,
      },
      retention: {
        itemTtlDays: ITEM_TTL_DAYS,
        keepStarred: true,
        keepAiConsumed: true,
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

  /**
   * 原文正文:抓原文 → 抽取成结构化 blocks → 本地缓存。
   *
   * 只接受本库里的条目 id(不开放任意 URL 代理),抓取复用订阅源的
   * SSRF 逐跳校验;前端只渲染返回的块,不注入 HTML。
   */
  async function handleArticle(req, res) {
    const url = new URL(req.url ?? "", "http://x");
    const id = String(url.searchParams.get("id") || "").trim();
    if (!/^i_[A-Za-z0-9]+$/.test(id)) { writeJson(res, 400, { error: "条目 id 不合法" }); return; }
    const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";

    const db = store.normalizeItems();
    const item = db.items.find((it) => it.id === id);
    if (!item) { writeJson(res, 404, { error: "条目不存在(可能已过 " + ITEM_TTL_DAYS + " 天保留期被清理)" }); return; }
    if (!item.link) { writeJson(res, 400, { error: "该条目没有原文链接" }); return; }

    const cacheFile = join(store.articleDir, id + ".json");
    if (!force) {
      const cached = readJsonSafe(cacheFile, null);
      const fresh = Boolean(cached) &&
        cached.version === ARTICLE_CACHE_VERSION &&
        cached.url === item.link &&
        Date.now() - (Date.parse(cached.fetchedAt || "") || 0) < ARTICLE_CACHE_DAYS * 86400000;
      if (fresh) {
        writeJson(res, 200, Object.assign({}, cached, { cached: true }));
        return;
      }
    }

    let page;
    try {
      page = await fetchTextGuarded(item.link, {
        timeoutMs: 15000,
        maxBytes: ARTICLE_MAX_BYTES,
        accept: FETCH_ACCEPT_HTML,
        decodeHtml: true,
      });
    } catch (e) {
      writeJson(res, 502, {
        error: "原文抓取失败:" + (e?.message || String(e)),
        itemId: id,
        link: item.link,
        title: item.title,
        summary: item.summary,
      });
      return;
    }

    if (/^(image\/|audio\/|video\/|application\/pdf)/i.test(page.contentType)) {
      writeJson(res, 415, {
        error: "该链接不是网页正文(" + page.contentType.split(";")[0] + ")",
        itemId: id,
        link: item.link,
        title: item.title,
        summary: item.summary,
      });
      return;
    }

    const extracted = extractArticle(page.text, page.finalUrl || item.link, {
      title: item.title,
      siteName: item.sourceName || hostOfUrl(item.link),
    });

    // 脚本渲染 / 反爬页往往只能抽到几个字:退到订阅里带的摘要,别让阅读区空着
    let blocks = Array.isArray(extracted.blocks) ? extracted.blocks : [];
    let extractNote = "";
    if (extracted.textLength < 50) {
      const summary = String(item.summary || "").trim();
      const summaryBlocks = summary === ""
        ? []
        : summary.split(/\n+/).map((line) => line.trim()).filter(Boolean).slice(0, 20)
          .map((line) => ({ type: "p", text: line.slice(0, 2000) }));
      if (summaryBlocks.length > 0) {
        extractNote = "正文几乎没抓到(可能是脚本渲染、视频页或被站点拦截),以下是订阅里带的摘要;完整内容请点「原文」。";
        blocks = summaryBlocks;
      } else if (blocks.length === 0) {
        extractNote = "这个页面没有抽到正文,请点「原文」查看。";
      }
    }

    const payload = {
      version: ARTICLE_CACHE_VERSION,
      articleId: id,
      itemId: id,
      url: item.link,
      finalUrl: page.finalUrl || item.link,
      title: String(extracted.title || item.title || "").slice(0, 300),
      siteName: String(extracted.siteName || item.sourceName || hostOfUrl(item.link)).slice(0, 120),
      author: String(extracted.author || item.author || "").slice(0, 120),
      publishedAt: extracted.publishedAt || item.publishedAt || "",
      fetchedAt: nowIso(),
      blocks,
      images: extracted.images,
      textLength: extracted.textLength,
      truncated: extracted.truncated,
      extractor: extracted.extractor,
      extractNote,
    };
    try {
      await mkdir(store.articleDir, { recursive: true });
      await atomicWrite(cacheFile, JSON.stringify(payload));
    } catch { /* 缓存失败不影响这次阅读 */ }
    writeJson(res, 200, Object.assign({}, payload, { cached: false }));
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
    try {
      const digest = await createDigest(store, {
        scope: body?.scope === "selected" ? "selected" : "unread",
        ids: Array.isArray(body?.ids) ? body.ids : [],
        note: String(body?.note || "").slice(0, 300),
        markRead: body?.markRead !== false,
      });
      writeJson(res, 200, digest);
    } catch (e) {
      writeJson(res, e?.status || 500, { error: e?.message || String(e) });
    }
  }

  async function handleSettings(req, res) {
    const body = await readJsonBody(req);
    const db = store.loadSources();
    // 只更新请求里真的带了的字段:否则「只改简报时间」会把自动更新顺手清零
    if (body?.autoRefreshMinutes !== undefined) {
      const minutes = clampInt(body.autoRefreshMinutes, 0, 24 * 60, db.settings.autoRefreshMinutes || 0);
      db.settings.autoRefreshMinutes = minutes;
      if (minutes > 0 && !db.settings.lastRefreshAt) db.settings.lastRefreshAt = nowIso();
    }

    if (body?.digestAutoTime !== undefined) {
      const rawTime = String(body.digestAutoTime || "").trim();
      if (rawTime === "") {
        db.settings.digestAutoTime = "";
      } else if (parseClock(rawTime)) {
        db.settings.digestAutoTime = rawTime;
        // 第一次开启时把"上次生成"记成现在,避免保存后立刻补跑一次
        if (!db.settings.lastDigestAt) db.settings.lastDigestAt = nowIso();
      } else {
        writeJson(res, 400, { error: "时间格式应为 HH:MM(24 小时制)" });
        return;
      }
    }

    await store.saveSources();
    if (typeof onSettingsChanged === "function" && body?.autoRefreshMinutes !== undefined) {
      onSettingsChanged(db.settings.autoRefreshMinutes || 0);
    }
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
    [ROUTES.article]: handleArticle,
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

/** 解析 "HH:MM" 成本地时间点;格式不对返回 null。 */
function parseClock(timeStr) {
  const text = String(timeStr || "").trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) return null;
  const [hh, mm] = text.split(":").map(Number);
  return { hh, mm };
}

/** 今天这个时间点(本地时区)。 */
function todayAt(clock, now = Date.now()) {
  const base = new Date(now);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), clock.hh, clock.mm, 0, 0).getTime();
}

/**
 * 每日简报是否到期:今天的时间点已过、今天还没生成、且距上次尝试超过 30 分钟。
 * 纯函数,便于单独测试。
 */
function isDigestDue(settings, now = Date.now()) {
  const clock = parseClock(settings?.digestAutoTime);
  if (!clock) return false;
  const due = todayAt(clock, now);
  if (due > now) return false;
  const last = Date.parse(settings?.lastDigestAt || "") || 0;
  if (last >= due) return false;
  const attempt = Date.parse(settings?.lastDigestAttemptAt || "") || 0;
  if (attempt && now - attempt < 30 * 60 * 1000) return false;
  return true;
}

/** 下一次自动生成时间(给 UI 展示);没配置返回空串。 */
function nextDigestAtOf(settings, now = Date.now()) {
  const clock = parseClock(settings?.digestAutoTime);
  if (!clock) return "";
  let next = todayAt(clock, now);
  if (next <= now) next += 24 * 3600 * 1000;
  return new Date(next).toISOString();
}

/**
 * 每日定点自动生成 AI 简报。
 *
 * 每 10 分钟检查一次配置的本地时间点;App 关着错过时间的话,下次启动后
 * 只要今天还没生成就会补上一次。没有未读条目时直接记为"已完成",不调模型。
 */
function startDigestScheduler(store, { onDone, onError } = {}) {
  let stopped = false;
  let timer = null;
  const CHECK_MS = 10 * 60 * 1000;

  const tick = async () => {
    if (stopped) return;
    try {
      const db = store.loadSources();
      if (isDigestDue(db.settings, Date.now())) {
        db.settings.lastDigestAttemptAt = nowIso();
        await store.saveSources();
        const unread = store.normalizeItems().items.filter((it) => !it.read).length;
        if (unread === 0) {
          db.settings.lastDigestAt = nowIso();
          await store.saveSources();
        } else {
          const digest = await createDigest(store, { scope: "unread", markRead: true, note: "每日自动生成" });
          const fresh = store.loadSources();
          fresh.settings.lastDigestAt = nowIso();
          await store.saveSources();
          if (typeof onDone === "function") onDone(digest);
        }
      }
    } catch (e) {
      if (typeof onError === "function") onError(e);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, CHECK_MS);
        if (timer && timer.unref) timer.unref();
      }
    }
  };

  timer = setTimeout(tick, 20 * 1000);
  if (timer && timer.unref) timer.unref();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/**
 * 自动更新(按固定间隔,0 = 关闭)。
 *
 * 不是"睡满整个间隔再抓",而是每 10 分钟检查一次是否到期:
 *   - 到期判断看 settings.lastRefreshAt,所以 App 关机/休眠错过了时间,
 *     重新打开后 10 秒内会补跑一次;
 *   - 只抓启用的源,并发 4,失败照旧按指数退避,不会卡住其它源。
 *
 * @param {ReturnType<createStore>} store 数据层
 * @param {number} minutes 间隔(分钟)
 * @param {(err:Error)=>void} onError 异常回调
 */
function startAutoRefresh(store, minutes, onError) {
  const intervalMs = Math.max(0, Number(minutes) || 0) * 60 * 1000;
  if (intervalMs <= 0) return () => {};
  const checkMs = Math.min(10 * 60 * 1000, intervalMs);
  let stopped = false;
  let timer = null;

  const isDue = () => {
    const db = store.loadSources();
    // 从没刷新过 → 立刻补
    const last = Date.parse(db.settings.lastRefreshAt || "") || 0;
    if (last === 0) return true;
    // 留 10% 余量,避免"差几秒"导致整轮跳过
    return Date.now() - last >= intervalMs * 0.9;
  };

  const tick = async () => {
    if (stopped) return;
    try {
      if (isDue()) {
        const db = store.loadSources();
        const targets = db.sources.filter((s) => s.enabled !== false);
        await refreshMany(store, targets, { force: false });
        db.settings.lastRefreshAt = nowIso();
        await store.saveSources();
        await store.saveItems();
      }
    } catch (e) {
      if (typeof onError === "function") onError(e);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, checkMs);
        if (timer && timer.unref) timer.unref();
      }
    }
  };

  // 启动后 10 秒先检查一次(给 webServer / 数据加载留点时间)
  timer = setTimeout(tick, 10 * 1000);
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

  // 每日定点自动生成 AI 简报(是否到期由 settings.digestAutoTime 决定)
  const stopDigestScheduler = startDigestScheduler(store, {
    onDone: (digest) => ctx?.logger?.info?.("[dsh-news] 每日简报已生成:" + (digest && digest.id)),
    onError: (e) => ctx?.logger?.warn?.("[dsh-news] 每日简报生成失败:" + ((e && e.message) || e)),
  });
  try {
    if (typeof ctx?.effect === "function") ctx.effect(() => () => { try { stopDigestScheduler(); } catch { /* ignore */ } });
  } catch { /* 测试桩可能没有 effect */ }

  /**
   * 启动维护(不阻塞 entry 激活):
   *   1) 历史简报里出现过的条目补 aiAt —— 老数据升级后不被 7 天规则误删
   *   2) 按 7 天保留策略裁剪(收藏 / AI 消费豁免)
   *   3) 清理已失效条目的正文缓存
   */
  void (async () => {
    try {
      const before = store.loadItems().items.length;
      const backfilled = await backfillDigestMarks(store);
      const db = store.normalizeItems();
      if (db.items.length !== before || backfilled > 0) await store.saveItems();
      const removed = await store.pruneArticles(db.items.map((it) => it.id));
      ctx?.logger?.info?.(
        "[dsh-news] 保留策略(" + ITEM_TTL_DAYS + " 天):条目 " + before + " → " + db.items.length +
        ",回填 AI 标记 " + backfilled + " 条,清理正文缓存 " + removed + " 个"
      );
    } catch (e) {
      ctx?.logger?.warn?.("[dsh-news] 启动维护失败:" + ((e && e.message) || e));
    }
  })();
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
export { ROUTES, isDigestDue, nextDigestAtOf, parseClock, createDigest, parseFeed, parseOpml, buildOpml, parseLlmConfigText, assertPublicTarget, createStore, resolveLlm, callChat, buildDigestPrompt, normalizeDigest, extractJsonObject, extractArticle, blocksFromHtml, pickMainHtml, decodeHtmlBuffer, retentionModeOf, retentionExpiresAt, backfillDigestMarks, parseHtmlTree, measureNode, containerScore, collectContainers, descendToBody };
