/**
 * 正文抽取的固定用例(离线,不依赖网络)。
 *
 * 每个用例都是一份"像真实站点那样夹带导航/推荐/广告"的 HTML,
 * 断言抽出来的块里只有正文,不混入界面噪声,也不会把正文整段吞掉。
 *
 * 用法: node test/extract-fixtures.mjs
 */

import { extractArticle, decodeHtmlBuffer } from "../lib/index.js";

const results = [];
function check(label, ok, detail) {
  results.push({ label, ok, detail });
  console.log("[" + (ok ? "PASS" : "FAIL") + "] " + label + (detail ? "  → " + detail : ""));
}

const texts = (blocks) => blocks.filter((b) => b.type !== "img").map((b) => b.text || "");
const allText = (blocks) => texts(blocks).join("\n");
const has = (blocks, needle) => allText(blocks).indexOf(needle) >= 0;

/* ---------- 1. 站点导航 + 正文 + 相关阅读 + 评论区 ---------- */
const pageNav = `<!doctype html><html><head><title>测试文章 - 某站</title>
<meta property="og:site_name" content="某站"></head><body>
<header class="site-header"><div class="logo">某站</div>
  <nav class="main-nav"><ul><li><a href="/">首页</a></li><li><a href="/tech">科技</a></li><li><a href="/finance">财经</a></li></ul></nav>
</header>
<div class="wrapper">
  <aside class="sidebar"><h3>热门排行</h3><ul><li><a href="/a">热文一</a></li><li><a href="/b">热文二</a></li></ul></aside>
  <article class="post-content">
    <h1>测试文章</h1>
    <div class="byline">作者：张三　2026-11-27</div>
    <p>这是正文第一段,讲清楚事情本身。</p>
    <p>这是正文第二段,补充一些细节和背景。</p>
    <h2>小标题</h2>
    <p>这是正文第三段,放在小标题下面。</p>
    <img src="/uploads/pic.jpg" alt="配图">
  </article>
  <div class="related-posts"><h3>相关阅读</h3><ul><li><a href="/x">另一篇文章</a></li></ul></div>
  <div id="comments"><h3>全部评论</h3><p>网友评论内容不该出现。</p></div>
</div>
<footer class="site-footer">版权所有 © 某站</footer>
</body></html>`;
{
  const out = extractArticle(pageNav, "https://example.com/post/1", { title: "" });
  check("导航/页脚/侧栏被剪掉", !has(out.blocks, "首页") && !has(out.blocks, "科技") && !has(out.blocks, "版权所有"),
    "blocks=" + out.blocks.length + " 文本=" + out.textLength);
  check("正文段落完整保留", has(out.blocks, "这是正文第一段") && has(out.blocks, "这是正文第三段"),
    "首段=" + (texts(out.blocks)[0] || "").slice(0, 30));
  check("相关阅读/评论区不进入正文", !has(out.blocks, "另一篇文章") && !has(out.blocks, "网友评论内容"),
    "stopped=" + out.stopped);
  check("广告/头像/二维码图片被过滤", out.blocks.filter((b) => b.type === "img").length === 1,
    "图片数=" + out.blocks.filter((b) => b.type === "img").length);
  check("标题去掉了站点后缀", out.title === "测试文章", "title=" + out.title);
}

/* ---------- 2. 正文前的工具栏 / 下一篇按钮(人民日报式) ---------- */
const pageToolbar = `<html><body><div class="article-box">
  <div class="art-btn"><a href="/dir">返回目录</a> <a href="#">放大</a> <a href="#">缩小</a>
    <a href="#">全文复制</a> <a class="preart" href="/next">下一篇</a></div>
  <div id="articleContent">
    <h1>牢固树立正确政绩观</h1>
    <p>基层是党的执政之基、力量之源,是一切工作的落脚点。</p>
    <p>各地各单位在学习研讨中深化认识、形成共识,谋划基层发展必须立足资源禀赋。</p>
    <p>第三段正文继续展开论述,内容足够长以保证被当成正文。</p>
  </div></div></body></html>`;
{
  const out = extractArticle(pageToolbar, "https://example.com/a", { title: "" });
  check("正文前的「下一篇」不会截断正文", has(out.blocks, "基层是党的执政之基") && has(out.blocks, "第三段正文继续展开"),
    "blocks=" + out.blocks.length + " stopped=" + out.stopped);
  check("工具栏按钮(放大/缩小/全文复制)不入正文",
    !has(out.blocks, "放大") && !has(out.blocks, "全文复制"),
    texts(out.blocks).slice(0, 2).join(" / "));
}

/* ---------- 3. 短快讯 + 下一篇卡片(36氪式) ---------- */
const pageFlash = `<html><body><div class="kr-layout">
  <div class="kr-newsflash-detail">
    <h2>凌激与欧委会举行会谈</h2>
    <div class="newsflash-content"><p>36氪获悉,据商务部消息,双方就中欧贸易投资磋商机制的重启进行了交流。</p></div>
    <div class="next-card"><h3>下一篇</h3>
      <div class="section-title"><a href="/n2">普京:俄需更新人工智能国家战略</a></div>
      <p class="section-brief">俄罗斯总统普京表示,俄需更新相关国家战略。</p>
    </div>
  </div></div></body></html>`;
{
  const out = extractArticle(pageFlash, "https://example.com/f", { title: "" });
  check("短快讯保留自身正文", has(out.blocks, "36氪获悉"), "blocks=" + out.blocks.length + " 文本=" + out.textLength);
  check("「下一篇」卡片内容被截断", !has(out.blocks, "普京") && !has(out.blocks, "section-brief"),
    "stopped=" + out.stopped);
}

/* ---------- 4. 畸形 HTML:未闭合的 header 不能吞掉正文 ---------- */
const pageBroken = `<html><body>
  <header class="site-header"><div class="brand">站点
  <main><article><h1>畸形页面里的文章</h1>
    <p>这段正文必须被保留下来,不能被未闭合的 header 吞掉。</p>
    <p>第二段正文同样要保留,长度足够。</p>
  </article></main>
  <div class="footer">页脚</div>
</body></html>`;
{
  const out = extractArticle(pageBroken, "https://example.com/b", { title: "" });
  check("未闭合 header 不会吞掉正文", has(out.blocks, "这段正文必须被保留下来"),
    "blocks=" + out.blocks.length + " 文本=" + out.textLength);
}

/* ---------- 5. 重复内容 / 实体 / 面包屑 ---------- */
const pageDup = `<html><body><article>
  <div class="breadcrumb">首页 &gt; 科技 &gt; 正文</div>
  <h1>重复内容测试</h1>
  <p>同一段正文在页面里出现了两次,只应该保留一份。</p>
  <p>同一段正文在页面里出现了两次,只应该保留一份。</p>
  <p>这里含有实体 &amp; 符号和&nbsp;不换行空格。</p>
  <p>以下为推荐位重复贴的内容片段,长度超过四十个字符以便命中近似去重逻辑。</p>
  <p>以下为推荐位重复贴的内容片段,长度超过四十个字符以便命中近似去重逻辑,后面还多了一些字。</p>
</article></body></html>`;
{
  const out = extractArticle(pageDup, "https://example.com/d", { title: "" });
  const dupCount = texts(out.blocks).filter((t) => t.indexOf("同一段正文在页面里出现了两次") >= 0).length;
  check("重复段落只保留一份", dupCount === 1, "重复数=" + dupCount);
  check("HTML 实体被还原", has(out.blocks, "这里含有实体 & 符号和 不换行空格"), texts(out.blocks).slice(-2).join(" | "));
  check("面包屑不入正文", !has(out.blocks, "首页 > 科技"), texts(out.blocks)[0] || "");
}

/* ---------- 6. 编码:GBK 声明 + GBK 字节 ---------- */
{
  // “中文测试” 的 GBK 字节
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
  const decoded = decodeHtmlBuffer(gbkBytes, "text/html; charset=gb2312");
  check("GBK 页面按声明解码", decoded === "中文测试", JSON.stringify(decoded));
  const utf8 = Buffer.from("<p>中文测试</p>", "utf8");
  check("UTF-8 页面不受影响", decodeHtmlBuffer(utf8, "text/html; charset=utf-8").indexOf("中文测试") >= 0);
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + "=".repeat(58));
console.log("总计 " + results.length + " 项," + (results.length - failed.length) + " 通过," + failed.length + " 失败");
for (const f of failed) console.log("  FAILED: " + f.label + " → " + f.detail);
console.log("=".repeat(58));
process.exit(failed.length === 0 ? 0 : 1);
