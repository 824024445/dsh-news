/**
 * 简报渲染的「真实 jsx-runtime」冒烟。
 *
 * 浏览器冒烟台用的是自制 jsx shim,容忍 `jsx(Component)` 不传 props;
 * 但 React 官方 runtime 会去读 config.key,config 为 undefined 时直接抛
 * `Cannot read properties of undefined (reading 'key')`,表现就是整页白屏。
 * 这里用真的 react/jsx-runtime 构造一遍 DigestView 的元素树,拦住这类问题。
 *
 * 用法:node test/digest-runtime.mjs [digest.json]
 * React 从本机 DSH 安装目录解析,找不到就退化为 require("react")。
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const DSH_REACT = "/Users/wangduo13/.npm-global/lib/node_modules/@deepseek-ai/dsh/package.json";
let req;
try {
  req = createRequire(DSH_REACT);
  req.resolve("react");
} catch {
  req = createRequire(join(process.cwd(), "package.json"));
}
const React = req("react");
const jsxRuntime = req("react/jsx-runtime");

let captured = null;
globalThis.window = { __ModuleLoader__: { load(mod) { captured = mod; } } };
await import(pathToFileURL(join(process.cwd(), "lib", "client.js")).href + "?t=" + Date.now());

const factory = captured && captured.factory;
if (!factory) {
  console.error("[FAIL] client.js 没有注册模块");
  process.exit(1);
}
const exported = factory((name) => {
  if (name === "react") return React;
  if (name === "react/jsx-runtime") return jsxRuntime;
  if (name === "react-dom/client") return { createRoot() { return { render() {} }; } };
  throw new Error("unknown module " + name);
});
const DigestView = exported.__test && exported.__test.DigestView;
if (!DigestView) {
  console.error("[FAIL] 没有导出 __test.DigestView");
  process.exit(1);
}

const file = process.argv[2] || join(process.env.HOME || "", "CodeBuddy", "个人成长", "news", "digests", "index.json");
let digest;
if (file.endsWith("index.json")) {
  const index = JSON.parse(readFileSync(file, "utf8"));
  const first = (index.items || [])[0];
  const base = join(file, "..");
  digest = JSON.parse(readFileSync(join(base, first.id + ".json"), "utf8"));
} else {
  digest = JSON.parse(readFileSync(file, "utf8"));
}

let nodes = 0;
try {
  const tree = DigestView({ digest, onOpenItem() {} });
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    nodes++;
    const kids = node.props && node.props.children;
    if (Array.isArray(kids)) kids.forEach(walk);
    else walk(kids);
  };
  walk(tree);
} catch (e) {
  console.error("[FAIL] DigestView 构造失败:", e.message);
  console.error(e.stack.split("\n").slice(0, 8).join("\n"));
  process.exit(1);
}

if (nodes < 10) {
  console.error("[FAIL] 元素树太小,nodes=" + nodes);
  process.exit(1);
}
console.log("[PASS] DigestView 用真实 jsx-runtime 构造成功 · nodes=" + nodes + " · items=" + (digest.items || []).length);
