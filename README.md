# @wangduo829/dsh-news · 资讯模块

DSH(DeepSeek Harness)插件:RSS/Atom 订阅 + 增量抓取 + AI「统一消费」(一次调用产出
今日简报 / 主题归类 / 逐条一句话要点 / 去重与重要性排序)。

纯 JS/ESM,**无构建步骤**;骨架、目录结构与代码风格严格沿用同工作区的
`.dsh-plugins/dsh-content`(cordis 插件 + `dsh.bundle.patch` + `webServer` 同源路由)。

---

## 目录结构

```
.dsh-plugins/dsh-news/
├── package.json          # exports . / ./client,dsh.bundle.patch,dsh.client
├── cordis.patch.yml      # 插件层:往 profile 里插一个 id: ui-news
├── lib/
│   ├── index.js          # 宿主半:webServer 路由 + 抓取 + 解析 + 存储 + AI 调用
│   └── client.js         # 浏览器半:侧边栏入口 + 主页面(React,无 JSX 编译)
├── test/
│   └── host-harness.mjs  # 宿主半黑盒测试(真实 http + 真实 RSS + 真实模型)
└── README.md
```

运行时数据(首次抓取后自动创建,**在工作区内、可纳入版本管理也可忽略**):

```
<workspace>/news/
├── sources.json          # 订阅源配置
├── items.json            # 条目库(≤3000 条,120 天 TTL)
└── digests/
    ├── index.json        # 简报历史索引
    ├── <id>.json         # 简报结构化数据(用于 UI 回看)
    └── <id>.md           # 简报 markdown 存档(便于直接阅读/引用)
```

数据根优先级:`DSH_NEWS_ROOT` 环境变量 > 插件 config `dataRoot` > `<workspace>/news`。

---

## 安装与启用

插件需要通过 profile 的依赖 + `dsh.profile.bundles` 层进入启动栈:

```bash
# 装进某个 profile(桌面端是 desktop,CLI web 是 web)
dsh plugin --profile <profile> add link:~/CodeBuddy/个人成长/.dsh-plugins/dsh-news
```

`dsh plugin add` 会调用 profile 内的 pnpm 装上这个 link 依赖,并把
`@wangduo829/dsh-news` 追加进 `dsh.profile.bundles`(因为它声明了 `dsh.bundle.patch`)。
之后:

- **宿主半**(`lib/index.js`)在进程启动时由 cordis 加载 → 注册 `/api/news/*` 路由;
- **浏览器半**(`lib/client.js`)由 `dsh-client-modules` 以
  `/plugins/@wangduo829/dsh-news/client.js` 形式下发给前端并执行。

### 改动如何生效

| 改动位置 | 生效方式 |
| --- | --- |
| `lib/index.js`(宿主半) | **重启 DSH 进程**(路由是启动时注册的) |
| `lib/client.js`(浏览器半) | 若开着 `dsh-client-hmr`,前端会热替换并重载插件包;否则**刷新页面**(Cmd+R) |
| `package.json` / `cordis.patch.yml` | 重启 DSH 进程(启动栈是启动时组合的) |

浏览器半在 `apply` 里先尝试官方插槽(`sidebar.panellist` + `main`),拿不到时退化为
DOM 注入(自绘侧边栏行 + 覆盖层),两条路径互斥,老壳子也能用。

---

## 使用

1. 侧边栏点「资讯」打开页面。
2. 左下「+ 源」填 RSS/Atom 地址(如 `https://sspai.com/feed`),保存后自动抓一次。
   也可「导入」OPML(Feedly / Inoreader 导出的都能直接进),「导出」拿回 OPML。
3. 源行悬停出现三个小按钮:启用/停用、仅刷新该源、删除。
4. 中栏按「全部/未读/标星」筛,支持分类 chip、搜索框、多选、全选。
5. 「🤖 生成简报」= 全部未读一次性消费;勾选若干条后按钮变「🤖 消费选中」,
   只消费选中的。右侧面板显示今日简报、主题归类、逐条要点(★ 重要性),
   下方「历史简报」可点开任意一期回看。
6. 生成简报默认把被消费的条目标为已读(`markRead:false` 可不标)。

---

## 接口(全部同源、仅回环)

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/news/health` | 状态、数据根、AI 是否就绪 |
| GET | `/api/news/sources` | 源列表 + 分类聚合 + 未读数 |
| POST | `/api/news/sources-upsert` | 新增/修改源(name/url/category/enabled) |
| POST | `/api/news/sources-delete` | 删除源(可选连条目一起删) |
| POST | `/api/news/opml-import` | 导入 OPML |
| GET | `/api/news/opml-export` | 导出 OPML |
| POST | `/api/news/refresh` | 抓取(全部/单源,可 force 忽略退避) |
| GET | `/api/news/items` | 条目流(filter/sourceId/category/q/limit) |
| POST | `/api/news/items-update` | 批量已读/标星 |
| POST | `/api/news/digest` | AI 统一消费(scope=unread\|selected) |
| GET | `/api/news/digest-get` | 按 id 回看一期简报 |
| GET | `/api/news/digests` | 简报历史索引 |
| POST | `/api/news/settings` | 自动刷新间隔(分钟,0=关闭) |
| GET | `/api/news/ai-config` | 当前解析到的模型配置(不含密钥) |

---

## 设计要点与取舍

**AI 复用 DSH 已配置的模型,不引入任何硬编码密钥。** 启动后从
`~/.dsh/settings.yaml` 与 `~/.dsh/profiles/*/cordis.patch.yml` 里读
`llm-pi-ai.providers` + `agent-default-model`,按文件 mtime 取最新的一份;
密钥先查 `process.env[apiKeyEnv]`,再查 `~/.dsh/.credentials.yaml` 的 `refs:` 段。
两处都**只读**。解析器同时支持 `KEY:` 顶层映射与 `- id: KEY` 补丁列表两种写法
(dsh-content 只支持前者,在这台机器上会读不到 provider)。

**采集。** RSS 2.0 / RSS 1.0(RDF)/ Atom 统一解析;guid 优先、其次 normalize 后的
link 做去重键;抓取失败按指数退避(记录 `retryAt`)并把错误挂在源上,UI 用红点 +
悬停提示显示,不静默失败。单次解析最多取 60 条,响应体上限 3MB。

**存储。** 纯 JSON 文件,写入走 `.tmp-<pid>` + `rename` 原子替换;条目上限 3000、
保留 120 天;简报双写 `.json`(给 UI)+ `.md`(给人读)。

**安全。** 路由与 DSH 其他路由一样只挂回环(`ctx.webServer`),另外:
协议白名单、拒绝带凭据的 URL、SSRF 目标校验(localhost / *.local / *.internal /
IPv4 私有·回环·链路本地·CGNAT·组播 / IPv6 `::1`·`fe80::/10`·`fc00::/7`·`::ffff:` 映射),
DNS 全量解析后逐 IP 校验,重定向手动跟(≤4 跳)且**逐跳重新校验**;
简报 id 只接受 `d_[a-z0-9]+`,挡住路径穿越。内网源调试可用
`DSH_NEWS_ALLOW_PRIVATE_HOSTS=1` 放开(默认关闭)。

**为什么数据放 `news/` 而不是 `content/`。** dsh-content 会扫描工作区里的 `.md`
作为素材,把简报 md 放进 `content/` 会被它误收录。

**已明确的取舍(按最简可用方案):**
- 同一条资讯被多个源收录时,按内容去重后只留一行,来源合并到 `sourceIds`(而不是显示多行)。
- 简报一次最多送 40 条给模型(超出取最新 40),避免长上下文被截断;
  模型偶发输出被截断时用括号补齐 + 正则兜底,并把 `parseNote` 显示在 UI 上,不假装成功。
- 自动刷新默认关闭(0),需要时 `POST /api/news/settings {"autoRefreshMinutes":30}`。
- SSRF 校验只作用于订阅源抓取;访问内部 LLM 网关(`baseURL`)不走该校验。

## 测试

```bash
cd .dsh-plugins/dsh-news
DSH_NEWS_TEST_PORT=18879 node test/host-harness.mjs --tmp   # 隔离数据根、跑真实网络与真实模型
```

`--tmp` 用临时数据根(不污染工作区),`--no-ai` 跳过模型调用,`--keep` 保留临时目录。
当前 **28 项断言全绿**:14 条路由注册、真实源抓取与去重、退避与错误状态、批量已读标星、
OPML 往返、AI 简报结构与去重排序、重启后数据仍在、路径穿越被拒等。
