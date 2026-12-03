# @wangduo829/dsh-news · 资讯模块

DSH(DeepSeek Harness)插件:RSS/Atom 订阅 + 增量抓取 + **应用内正文阅读** +
AI「统一消费」(一次调用产出今日简报 / 主题归类 / 逐条一句话要点 / 去重与重要性排序)。

点一条资讯,正文直接显示在右侧阅读栏(宿主半抓原文并抽取成结构块),不再跳转原网页;
只有显式点「↗ 原文」才会打开新标签页。数据默认保留 **7 天**,收藏与 AI 消费过的条目豁免。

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
├── items.json            # 条目库(≤3000 条,7 天 TTL;收藏/AI 消费豁免)
├── articles/             # 正文缓存(<itemId>.json,条目被清理时同步删除)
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
3. 源行悬停出现四个小按钮:编辑(改名称/分类/启停)、启用/停用、仅刷新该源、删除。
   改分类会把该源已入库的资讯一起换到新分类。点左侧分类 chip 时,**订阅源列表也会
   跟着只显示该分类下的源**(标题里的数量同步变化),再点一次或点「全部」恢复。
4. 中栏按「全部/未读/标星」筛,支持分类 chip、搜索框、多选、全选。
5. **点任意一条 → 右栏「阅读」页签显示正文**(应用内阅读,不跳走):
   标题 / 来源 / 时间 / 作者 + 结构化正文(段落、小标题、列表、引用、代码、图片),
   右上角有「☆ 收藏」「✓ 已读」「↻ 重新抓取」「↗ 原文」。
   抓不到正文时退回订阅摘要并给出提示,不会自动打开原网页。
6. 右栏「AI 简报」页签:今日简报、主题归类、逐条要点(★ 重要性),
   下方「历史简报」可点开任意一期回看。
   **简报里的重要信息都能跳回原文**:正文里的 `[编号]` 引用、每条要点、每个主题里
   的条目,点一下就在右栏「阅读」页签打开该条正文;要点行右侧的「↗ 原文」
   直接在新标签页打开原网页(主题框默认收起,点开看这一组的所有条目)。
   从简报点进阅读后,阅读栏左上角有「← 返回简报」,不用去找顶部页签。
7. 「🤖 生成简报」= 全部未读一次性消费;勾选若干条后按钮变「🤖 消费选中」,
   只消费选中的。生成后自动切到「AI 简报」页签。
8. 生成简报默认把被消费的条目标为已读(`markRead:false` 可不标),并打上
   `aiAt` 标记 → 这些条目永久保留。
9. **每日自动简报**:「AI 简报」页签顶部选一个时间(如 08:30),每天到点自动
   生成一期(未读为空则跳过,失败 30 分钟后重试);清空即关闭。
10. **自动更新**:顶栏右侧下拉可选「不自动更新 / 每 6 小时 / 每 12 小时 / 每天」。
   选「每天」后每 24 小时自动抓一轮(并发 4);App 关机或休眠错过了时间,
   下次启动后 10 秒内会补跑一次。悬停下拉框可看上次更新和下次预计时间。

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
| GET | `/api/news/article` | ?id=&force= 抓原文并抽取正文块(本地缓存) |
| POST | `/api/news/digest` | AI 统一消费(scope=unread\|selected) |
| GET | `/api/news/digest-get` | 按 id 回看一期简报 |
| GET | `/api/news/digests` | 简报历史索引 |
| POST | `/api/news/settings` | 自动刷新间隔(分钟,0=关闭;1440=每天),落盘并立即生效 |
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

**阅读。** `/api/news/article` 只接受本库里的条目 id(不做任意 URL 代理),抓取复用
订阅源的 SSRF 逐跳校验;HTML 先按响应头/meta charset 解码(gbk 站点不会被当 utf-8),
再用「段落分 + 链接密度 + 语义类名」挑正文容器(并向下收敛到更具体的子容器),
最后转成结构化块返回给前端按类型渲染 —— **前端不注入任何 HTML**,所以无需额外 sanitize。

**正文清洗(这部分决定阅读体验)。** 选容器之前先按 class/id/标签剪掉噪声子树:
导航、页头页脚、侧栏、评论区、推荐位、广告位、面包屑、登录框;剪完如果只剩不到
整页 40% 的文字(畸形 HTML 里未闭合标签会圈进正文),自动放弃剪枝重选,宁可差一点
也不能整篇吞掉。块级再过滤一遍:面包屑、`来源/责任编辑/作者/发布于` 这类元信息行、
`放大/缩小/全文复制` 工具栏行、`前往购买/下载看看` 推广行、二维码/头像/单像素图、
HTML 实体(`&hellip;` 之类)、以及被推荐位重复贴的段落(近似去重)。遇到
「相关阅读 / 推荐 / 近期动态 / 评论区 / 版权声明」小标题就截断,不再往下抓;
但正文还没攒到东西时遇到「下一篇」这类导航按钮不会截断(它常排在正文前面)。
脚本渲染 / 反爬页抽不到正文时,退回订阅摘要并标 `extractNote`,不假装成功。
正文缓存到 `news/articles/<itemId>.json`,二次打开命中缓存;「↻」可强制重抓(缓存版本升级也会自动失效)。

**每日简报。** `sources.settings.digestAutoTime`(HH:MM)控制每天定点生成,`lastDigestAt`
记录今天是否已生成。调度器每 10 分钟检查一次,错过时间(关机/休眠)在下次启动后补跑;
手动生成与定时生成共用 `createDigest`。设置接口按"部分更新"处理:只改简报时间不会
影响自动更新配置。

**简报可跳原文。** prompt 要求模型在 `brief` 和 `topics.summary` 的每个具体事实后标
`[编号]`(编号即输入条目序号);前端把这些编号渲染成可点的小标签,对不上条目的保持
纯文本(老简报没有编号也照常显示)。逐条要点和主题条目用条目自己的 `link` 跳转:
点文字进右栏阅读器(宿主半现抓正文),「↗ 原文」开新标签页。`.md` 存档同步把 `[编号]`
写成 Markdown 链接,离线读存档也能点回原文。条目已过 7 天被清理时,前端用简报里
存下的 `title/link/sourceName` 兜一个最小条目,正文仍按 id 现抓。

**自动更新。** 设置落盘在 `sources.json` 的 `settings.autoRefreshMinutes`(0 = 关闭),
`sources.settings.lastRefreshAt` 记录上次成功抓取时间。调度器不"睡满整个间隔再抓",
而是每 10 分钟检查一次是否到期(`lastRefreshAt + 间隔`),这样关机/休眠错过的时间
在下次启动后能补上;抓取走 `refreshMany`(并发 4),80+ 个源不再串行几分钟。

**保留策略(7 天)。** 条目按发布时间计算 7 天有效期(无发布时间按入库时间)。
两类豁免:**收藏(starred)** 与 **AI 已消费(`aiAt`)** —— 后者是为历史简报兜底,
否则简报引用过的条目会被清掉。启动时会把历史简报里出现过的条目补上 `aiAt`
(老数据升级不会误删),并清掉已失效条目的正文缓存。入库时也会跳过已超出保留期的
feed 条目,避免每次刷新都"新增"一批马上又被裁掉的老文章。

**存储。** 纯 JSON 文件,写入走 `.tmp-<pid>` + `rename` 原子替换;条目上限 3000、
保留 7 天(收藏 / AI 消费豁免);简报双写 `.json`(给 UI)+ `.md`(给人读);
正文缓存在 `news/articles/`,随条目清理一并删除。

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
DSH_NEWS_TEST_PORT=18879 node test/host-harness.mjs --tmp        # 宿主半:真实 RSS + 真实模型
node test/reader-harness.mjs                                    # 阅读器 / 7 天保留 / 缓存
node test/ui-harness.mjs                                        # 浏览器半真实渲染(点开看右栏)
```

- `host-harness`:`--tmp` 用临时数据根,`--no-ai` 跳过模型调用,`--keep` 保留临时目录。
  **29 项断言**:15 条路由、真实源抓取与去重、退避、批量已读标星、OPML 往返、
  AI 简报结构与排序、AI 消费标记 `aiAt`、重启后数据仍在、路径穿越被拒等。
- `reader-harness`:**16 项断言**。种入「新 / 8 天前 / 30 天前收藏 / 30 天前 AI 消费 /
  无发布时间 / 历史简报引用」六类条目,验证 7 天修剪与豁免、`aiAt` 回填、
  真实原文抓取与抽块、缓存命中、`force` 重抓、非法 id 与不存在条目。
- `extract-fixtures`:**15 项断言**,离线固定用例:导航/页脚/侧栏/相关阅读/评论区不入正文、
  正文前的「下一篇」不截断、短快讯末尾的推荐卡片被截断、未闭合 header 不吞正文、
  重复段落只留一份、实体还原、GBK 按声明解码。
- `ui-harness`:起一个同源页面,把真实 `lib/client.js` 用 React 18 渲染出来,
  点条目能在右栏看到正文 —— 用来验证浏览器半的交互而不依赖完整外壳。

真实页面抽检(34 个源)用临时脚本跑过:导航/广告块从 27 个降到 ~0(剩余命中都是
CDN 路径里含 `ad` 字样的误报),正文块数没有下降(人民日报 30、美团 143、掘金 387)。
