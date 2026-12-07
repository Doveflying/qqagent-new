# 本仓库相对上游的改动

本仓库是 [shuang-ying/QQagent](https://github.com/shuang-ying/QQagent) v2.2.0 的二次开发副本。
上游未附 LICENSE，因此本仓库仅作个人使用与学习记录，不构成对上游代码的再授权。

## 一、源码修复

### `src/config/writer.ts` — YAML 标量写入的类型歧义

`formatValue()` 会把形如 `[A-Za-z0-9_./@+-]+` 的值裸写进 YAML，只排除了
`true/false/null/yes/no/on/off/~`，**没有排除数字形态**。于是这类字符串写入后再读回
会被 YAML 解析成数字：

| 写入的值 | 读回结果 |
|---|---|
| `398e3278` | `3.98e3278` → `Infinity` |
| `123` / `1e5` / `.5` / `+7` | 数字 |

后果：`speech.tts.voice` 这类字符串字段收到数字后会触发 zod 校验失败，
表现为 `POST /api/settings` 返回 400 `expected string, received Infinity`。

修复：数字形态与保留字一律加引号。

### 单实例保护

两个 Agent 同时运行会争抢同一条 OneBot 连接并写同一个 `brain.db`，表现为
"日志正常、没有报错、进程静默消失"。启动器层的端口检查挡不住 5 秒内连续两次
双击（第一次还没绑定端口），因此在两个层面各加一道：

1. `start-all.cmd` / `start-silent.cmd`：`runtime/agent.lock` 目录锁，
   `mkdir` 原子性保证只有一个赢家；存活 2 分钟内的锁视为有效，更早的视为崩溃残留
2. `src/index.ts`：启动时写 `runtime/agent.pid`，发现同名 PID 仍存活就打印提示并
   以退出码 1 终止，覆盖任务计划、手动 `npm start` 等其它入口

### 识图：CDN 直链一失效就全盘瞎，因为没有可用的本地回退

现象是「突然不能识图了」：2026-10-29 起收到的图片一张都读不出来，日志里
`所有图片来源读取失败`，四个来源全挂。

图片有两个来源，`loadMedia` 会依次试：

1. 段里的 `url` —— QQ 的 CDN 直链
2. 段里的 `file` —— 本地路径
3. `get_image` 回退 —— 让 OneBot 把这条图片解析成真实路径

问题出在 2 和 3 都被目录白名单挡住了，而白名单从来没配过图片：

- `media.allowedDirs` 默认只有 `runtime/media`、`config/stickers`
- 真实文件在 `Tencent Files/<QQ号>/nt_qq/nt_data/Pic/...`、`.../Emoji/...` 下面
- 而 `app.yaml` 里那句注释写的是「OneBot 取回来的音频/**图片**是本地路径，必须在这里
  才能被读取」，指向的却是 `speech.allowedDirs` —— **两份配置，互不影响**。
  照着注释配了语音，图片依然读不到。

所以只要 CDN 直链能下，一切正常；直链一坏（10-29 那批 `gchat.qpic.cn` 的 rkey
是同一个值，实测 HTTP 400），就只剩一个永远被拒的本地路径，于是彻底看不了图。

修了三处：

- `config/app.yaml` 新增 `media:` 块（公开默认值 + 说明），把「图片白名单和语音白名单
  是两份」写清楚；本机路径照旧进 `config/app.local.yaml`（已 gitignore）
- `app.local.yaml` 放开 `Tencent Files/<QQ号>/nt_qq/nt_data`。**只放开 nt_data**
  （QQ 自己的图片/表情/视频缓存），不放开整个 `Tencent Files` —— 那里面有聊天数据库
- `src/llm/media.ts`：
  - 白名单拦截的报错从 `图片路径不在允许的媒体目录` 改成带上具体路径。
    原来这句话看不出是哪个文件、该配哪个目录，是这次查了半小时的直接原因
  - `file` 是裸文件名（`25A6...jpg`）时不再当路径解析 —— 那会 `path.resolve` 到
    进程工作目录，必然 ENOENT，日志里留一串吓人的假报错
  - 全部来源失败时把 `file` / `url` / `allowedDirs` 一起打进日志

用户侧仍然只看到「无法获取图片」，具体路径只进日志，不泄露本机路径。

实测：用 10-29 那条真实消息（裸文件名 + 已失效的 400 直链）重放，回退到本地后
读出 922×2048 的图；表情包两个账号目录（`personal_emoji` / `emoji-recv`）也都能读。
`scripts/test-media.ts` 7 项通过（新增 2 项）。

## 二、新增功能

### 空间动态：评论别人和回复评论解耦

- **回复用详情接口取评论**：`msglist_v6` 每帖只回传最近约 5 条评论，她回得多了别人的评论就
  被挤出视野（实测一帖 msglist 给 5 条、`msgdetail_v6` 给 16 条）。现在逐帖调详情接口，
  覆盖到之前看不见的评论。
- **一轮最多 1 条**：`minGapMinutes` 原本只在开跑前检查，一轮里可连发（实测 23:22:58 与
  23:23:02 两条只隔 4 秒）。改成按轮限流，实际间隔由 cron 的 10 分钟保证。
- **发送后回读校验**：`code:0` 不等于评论落地；发送后到详情接口里找自己那条，找不到就不记
  已回复、下一轮重试（避免"日志说已回复、空间里其实没有"，进而永久漏回）。
- **她自己的评论永远跳过**（第一道过滤），不会自问自答。
- 新增只读诊断：`--probe`（每帖可见评论数）、`--explain`（逐条说明会回/跳过原因）。
- `watch`（评论别人的说说）留空时不再 `fail`，而是**跳过这一段、继续做评论回复**
  （以前 watch 为空会直接退出，"只回复评论"根本跑不起来）。
- `replyComments.watch` 留空 = **谁都回**：任何人评论她的说说都会得到一句回复，不再要求白名单。
- 面板同步：评论名单留空=关闭评论别人；回复名单留空=不限制；两者都关时保存会提示。
- `scripts/check-panel-save.mjs` 增加"留空也能保存"的用例，并会在测试后还原原配置。

### 空间动态：更拟人（日常 / 反重复 / 表情 / 配图）
- 新增 `config/qzone-life.json`：`life`（日常状态池）、`emoticons`（表情开关+概率+候选）、
  `images`（自发说说配图开关+目录+概率）。面板「空间动态 → 她的日常」可编辑
  （`GET/POST /api/qzone/life`）。
- `qzone-reply.mjs`：每次生成注入「此刻的日常 + 当前时段 + 最近 8 条说过的话（禁止同样的
  句式和开头）+ 随机写法指令」，温度 0.9~1.1 随机；成功后把文本记进 `state.recentTexts`。
  实测同一批动态的评论从固定句变成「……我这儿只有关东煮」「包还没放下呢」这种带生活痕迹的话。
- `self-post.mjs`：同样接入 life/表情；新增 `images` 支持，按概率给说说配一张图
  （NapCat `send_qzone_msg` 的 `images` 参数，`file://` 自动上传）。

### 空间动态：面板可配「给谁回、回什么」

- 新增面板页 **「空间动态」**：总开关、人格/模型、评论对象名单（QQ + 备注，可增删）、
  两套独立配额（评论/回复各自的每日上限、间隔、时间窗、扫描条数）、字数区间。
- 新增接口：`GET /api/qzone`（配置 + 运行状态）、`POST /api/qzone`（校验后原子写
  `config/qzone-reply.json`，保留未知字段）、`POST /api/qzone/run`（内部起
  `node scripts/qzone-reply.mjs --dry|--force` 并把输出回显到页面）。
- 修：Windows 的 `scripts/model-schedule-loop.cmd` 之前**没有**调用 `qzone-reply.mjs`
  （只有云端 `deploy/cron.sh` 有），所以本机动态回复从未被自动调度过 —— 已补上该行。

### 主动发言：活跃度预设 + 群白名单

- 面板「概览 → 主动发言」顶部新增 **安静 / 标准 / 活跃 / 话痨** 四档预设，一键写入
  `everyNMessages / probability / relevanceProbability / maxPerHourPerScope /
  minIntervalMs / minGapAfterBotMs / quietHours`；接口 `POST /api/proactive/preset`。
- 新增 `proactive.targets`（会话白名单）：非空时只在这些群主动插话，留空 = 所有群；
  被 @ 时不受影响。这是「对谁主动」的总闸门。
- 本机脚本 `deploy/_local-preset.mjs active` 可脱离面板改档位。

### 视频理解（抽帧）

- 新增 `src/llm/video.ts`：消息段取视频 → `ffmpeg` 按 6%/32%/60%/88% 抽 4 帧 → 当成图片
  进入现有视觉链路（复用图片预算、OCR、历史窗口）。每轮最多 1 个视频、下载上限 40 MB。
- 宿主机没有 `ffmpeg` 时自动借 NapCat 容器里的：`docker cp` 送进去、`docker exec` 抽帧、
  JPEG 从 stdout 取回。可强制 `QQ_AGENT_FFMPEG_MODE=local|docker`，容器名用
  `QQ_AGENT_NAPCAT_CONTAINER`（默认 `napcat`）。两边都没有则退化成文字说明，不抛错。
- 云端实测：3 秒测试视频抽出 4 帧 JPEG、耗时 1.4 秒（走容器 ffmpeg）。

### 网页扫码登录（不用守在那台电脑前）

上游的登录流程是：NapCat 把二维码写到 `cache/qrcode.png`，`repair-login.cmd` 等它出现后
`Start-Process` 在本机桌面弹个图片窗口 —— 人必须坐在宿主机前才能扫。现在二维码直接进管理面板：

| 位置 | 作用 |
|---|---|
| 面板「扫码登录」页 | 未登录时每 2.5s 自动刷新二维码；显示连接状态、账号、OneBot 就绪度、修复日志 |
| `GET /api/login/status` | 二维码新鲜度（`QR_FRESH_MS=120s`）、修复流程状态、面板可达地址 |
| `GET /api/login/qr` | 直接吐 PNG，`Cache-Control: no-store`；带 `?token=` 白名单（和 `/api/stickers/file` 同款） |
| `POST /api/login/relogin` | 拉起 `repair-login.ps1 -NoOpen` 重建会话；`{killQQ:true}` 先结束 QQ |
| `POST /api/login/open-lan` | 把 `server.host` 改成 `0.0.0.0` 并生成 `authToken`（重启生效），用于手机访问 |

配套改动：

- `scripts/repair-login.ps1` 新增 `-NoOpen`：只生成二维码、不弹本机窗口；输出经
  `runtime/login-repair.log` 回显到面板。
- NapCat 目录定位：`QQ_AGENT_NAPCAT_DIR` 环境变量 → `speech.allowedDirs`（如 `C:/napcat/cache`）
  反推 → 常见安装路径；二维码取 `cache/qrcode*.png` 中最新的一张。
- 自检：`npm run check:login`（构建后用 node 跑，不起端口、不触发重登、不改真实配置）。

> 踩过的坑：`repair-login.ps1` 是 **UTF-8 带 BOM** 的文件。缺了 BOM 时 PowerShell 5.1 会按 ANSI
> 解码，中文注释乱码后连 `param()` 块都解析不了（报 `Missing expression after ','`）。
> 无 BOM 导致行尾变成 LF 并不是根因 —— 补回 BOM 即可，行尾 LF 本身没问题。

### 健康中心：面板首页可解释的健康评分

概览页原来只有「连上没连上」和几个计数，出问题时得翻日志。现在顶部是一张健康中心卡片，
把状态拆成 6 项加权检查，每项给出得分依据和处置建议，总分 = Σ(权重 × 得分)。

| 检查项 | 权重 | 依据 |
|---|---|---|
| OneBot 连接 | 25 | 连接 / 账号就绪 / API 就绪，区分「已连接但账号未就绪」与「账号就绪但 API 未就绪」 |
| 模型调用 | 25 | 近 24h 成功率：≥98% 满分，≥90% 打折，<70% 判异常 |
| 回复投递 | 15 | `reply_deliveries` 的成功 / 部分 / 失败 / 未知占比 |
| 定时任务 | 15 | 待执行、逾期（2 分钟宽限）、失败、结果未知 |
| 数据库 | 10 | brain.db + WAL 体积分档 |
| 记忆索引 | 10 | 有向量的事实占比；还没有事实时不扣分 |

配套：

- 新增 `src/server/health.ts`（纯函数 `buildHealthSnapshot`，只读；缺表缺列退化为 unknown
  而不是抛错）与 `GET /api/health/center`。
- `llm_calls` 补 `error` 列和 `created_at` 索引（幂等迁移）。失败原因以前只进日志，现在面板能
  直接显示「HTTP 402 余额不足」这类原文；老库靠 `PRAGMA table_info` 判断后 `ALTER TABLE` 补列。
- 最近失败对模型 / 任务 / 投递**各取最新 4 条**再按时间排序 —— 模型失败一次会刷十几条，
  直接混排会把偶发的任务、投递失败挤出视野，而那两类才最需要人处理。
- 调用趋势是 24 个小时桶：柱高按调用量，颜色按失败占比（绿 / 黄 / 红），悬停看具体条数。
- 自检：`npm run test:health-center`。6 个用例覆盖全绿、掉线+模型全失败+任务逾期、空库、
  缺表老库、窗口外数据、以及接口层（含 `error` 列迁移）。已并入 `test:optimizations-final`。

### 调用诊断：失败原因分类与降级链路

健康中心回答「现在好不好」，这一块回答「为什么不好、当时切没切备用模型」。

- `llm_calls` 新增 `error_kind`（错误分类）与 `chain_id`（一次逻辑调用的所有尝试共用一个 id），
  都是幂等迁移；`chain_id` 建了索引。老库缺列时诊断接口按变体 SQL 退让，不会整段变空。
- 新增 `src/llm/errors.ts`：`classifyLlmError()` 把异常归到
  鉴权 / 额度 / 限流 / 超时 / 网络 / 模型不存在 / 请求被拒 / 上下文超限 / 能力不支持 / 上游故障 / 主动取消 / 未分类。
  **优先看 HTTP 状态码**（401/402/404/429/5xx…），拿不到状态码才退回匹配文本。
- `ProviderManager.invoke()` 每次调用生成 `chainId`，重试与回退都记在同一条链上，
  于是能还原「主模型 429 → 重试 429 → 切 zhipu 成功」这种过程。
- 新增 `GET /api/llm/diagnostics`（近 24 小时）：失败原因分布（含占比）、最近降级链路
  （从哪个模型切到哪个、原因、切换前失败几次、总耗时、逐步过程）、调用/失败/降级计数。
- 面板「模型接入」页底部新增 **调用诊断** 卡片，左右两栏：失败原因分布（条形）+ 最近降级（列表）。
- **主动取消不再算失败**：用户打断时底层会报「请求超时」，以前会记成一次失败并拉低成功率。
  现在 `cancelled` 单独计数，健康中心的成功率分母里也把它摘掉了。

> 判定「降级」的口径：同一条 `chain_id` 里，先失败、后成功，且 **provider 或 model 变了**。
> 同模型重试后成功不算降级（那是重试），全失败的链路也不算（没有「降级到哪」）。

自检：`npm run test:llm-diagnostics`（6 个用例：分类规则、降级还原、占比与取消排除、
空库/缺列、时间窗、接口层）。已并入 `test:optimizations-final`。

### 记忆：召回解释 + 待确认机制

**召回解释**（回答「她为什么突然提起这件事」）

- 新增 `memory_recalls` 表与 `MemoryStore.logRecall()/listRecalls()`：每次回复记一条
  `{ items, summaries, stats }`，`items` 里每条记忆带 `source`（keyword / semantic / both / fallback）、
  `score`、`scope`、`factType`、`confidence`。
- `RetrievalResult` 新增 `items`，且 `facts` 直接由 `items` 派生——**面板看到的「用了哪些记忆」就是真正塞进
  prompt 的那些**，不是另算一份。语义合并（RRF）时按两路命中情况标 `both`。
- 写入包在 try/catch 里：召回记录是诊断功能，写失败不能影响回复。
- 表只保留最近 7 天（每 50 次写入清一次旧数据），避免诊断表无限增长。
- 新增 `GET /api/memory/recalls?scope=&limit=`；面板「记忆 → 召回记录」按会话筛选、点行展开明细。

**待确认机制**（回答「这条记忆该不该留」）

- `memory_facts` 新增 `review_state`（`confirmed` / `pending` / `rejected`），老库迁移默认 `confirmed`，
  **升级后行为不变**。
- 检索三处（`searchFacts` / `getFactsByUser` / `searchFactsByVector`）都加了
  `review_state = 'confirmed'`，待确认和已驳回的事实不会进 prompt，也不会进用户档案。
- 新增配置 `memory.factReview`（默认 `false`）。打开后 `extractAndStore()` 以 `pending` 落库；
  面板「概览 → 功能开关 → 记忆 → 新记忆需要确认」可热切换。
- 新增 `GET /api/memory/pending`、`POST /api/memory/facts/:id/review`（`{state:'confirmed'|'rejected'}`）；
  驳回不删记录（留痕，避免同一条被反复抽出来），只置状态并清掉向量。
- 面板「记忆 → 待确认记忆」列出待确认事实，可逐条确认/驳回。

> 数据库版本 5 → 6。升级后首次启动会自动 `VACUUM INTO` 一份 `brain.db.pre-v6.*.bak` 再迁移。

自检：`npm run test:memory-review`（6 个用例：待确认不进检索、驳回留痕、默认行为不变、
召回记录还原、items 与 facts 同源、接口层）。已并入 `test:optimizations-final`。

### 记忆：抽取带上前文 + 语义检索真正生效

**1. 抽取器改成「带重叠的滑动窗口」**

`fact_cursors` 记到哪就只喂哪之后的消息，而线上每次回复只新增一条 ——
模型永远只看到孤零零的一句话，日志里 `parsed:0 msgs:1` 就是这么来的。

现在游标仍然决定「哪些算新」，但每次额外带 6 条**已经抽过**的发言做语境，
标注「只用来理解语境，绝对不要从中抽取」，新发言单独成段，
事实来源校验仍然只认新消息的 id（引用前文 id 的事实会被 `badSource` 拒掉）。

一句「好累啊」单独看抽不出东西，配上「今天开会到八点」才成立。

顺带修掉一个真实缺陷：前文最初直接读数据库 `content`，把卡片/网页正文也带了进来，
等于把「文章作者喜欢苹果」当成本人语境。现在前文和新消息走同一套归一化（`messageText()`）。

自检：`npm run test:fact-lifecycle` 新增 2 个用例（前文出现且不越界、引用前文来源被拒）。

**2. 语义检索配上了向量模型**

`memory.retrieval.semantic` 一直是 `true`，但 `llm.roles.embedding` 是空的，
`SemanticIndex.isConfigured()` 恒为 false，检索每次都静默退回关键词，`semanticMinScore` 从没被用过。

- `config/app.yaml`：`embedding` → `siliconflow` + `BAAI/bge-m3`（1024 维，一次查询约 15 token / 400 ms）
- `semanticMinScore` 0.35 → **0.5**：0.35 会把 0.41 分的无关事实放进来（问「吃什么」命中「建筑学」）
- `SemanticIndex.search()` 加短路：库里一条向量都没有时直接返回，不再白付 400 ms 算 query 向量

实测（关键词 → 语义）：`我在哪个城市上学` 0 条 → 命中「杭州读大三」（0.60）；
`什么样的天气我会开心` 0 条 → 命中「喜欢下雨天」（0.70）。

### 空间动态：漏回、请求量与风控退避

三处都是「看起来在跑、其实在悄悄变差」的问题：

**1. 回了后一条评论，前一条就永远不回**

旧判据是「她在这条评论之后发过言就算回过」。可她回了 B 之后，时间上更早的 A 也满足
「之后发过言」，于是 A 被记成已回、再也不会被回复。

新判据加了上界：她在这条评论之后、**下一条别人的评论之前**发过言，才算回了这条。
纯函数 `alreadyAnswered()`，`npm run test:qzone-logic` 覆盖了 6 种时间线
（含「她回的是后一条」这个原 bug 场景）。

**2. 每帖都调一次详情接口**

原来一轮 = 1 次 `msglist` + 每帖 1 次 `msgdetail`（5 帖就是 6 次请求，每小时 36 次）。

现在只有「msglist 里一条别人的评论都没有、且服务端说总数更多」时才怀疑是被她的回复挤掉了、
才去拉详情。大多数轮次只有 1 次请求。代价是极少数被挤出视野的评论会晚一轮才看到，
下一轮滑动窗口会补上。

**3. 被风控时越撞越死**

`state.failCount` 记了但从来没人用。现在连续失败 3 次自动暂停 6 小时（`state.pausedUntil`），
`--force` 可强制跑一次；成功一次就清零。

**4. 上面那个「上界」还不够：一拨人同时评论，只有一个人收到回复**

线上真实数据（2026-10-27）：

```
一刹那 10:48:33  在什么地方，我去偶遇一下
一刹那 10:48:44  咕咕嘎嘎          ← 11 秒后
她自己 20:14:09  楼下便利店后巷…    ← 9.4 小时后才回，回的是第一条
```

判「咕咕嘎嘎」时：她在这条之后发过言 ✓，中间没有别人的评论（`nextOtherAt = null`）✓
→ 判成**已回过**，还写进了 `replySeen`，永久静音。

根因是纯时间戳推断本身不严密 —— 评论列表是平的，她的回复只是排在后面的一条。
她的回复只要晚于某条评论、且中间没有别人插话，那条就会被误判成「她回的是我」。
**一轮只回一条**（`PER_RUN_MAX = 1`）+ 10 分钟一轮，让这个误判几乎必然发生：
一拨人评论时她只回最早那条，而她的回复落在最后，把中间所有人都标成已回。

两处改动：

- `alreadyAnswered()` 加时间上界 `ANSWER_WINDOW_MS = 20 分钟`：她的回复必须在评论之后
  20 分钟内才算回它。真实的回评节奏是 8~10 分钟，隔几小时的回复显然回的不是后来那条
- **推断出的「已回过」不再写入 `replySeen`**。推断可能错，一旦落盘就是永久跳过；
  每轮按同样规则重推一遍，错了下一轮还能自己纠正。`replySeen` 只记录**真的发出并被回读确认**
  的回复，以及「超出时间窗」「和她刚说的一样」这类确定性事实
- `--explain` 把「已回过·有记录」和「已回过·推断」分开打印，并带上 uin ——
  之前两种混在一起，这个 bug 才一直查不出来

代价：状态文件丢失时，可能对同一条评论重复回一次（20 分钟窗口外的不再被推断挡住）。
**宁可偶尔重复一次，也不要把人永久静音** —— 重复看得见、能纠正，静音没人知道。

自检：`npm run test:qzone-logic`（10 项，新增 4 项含上述真实时间线）。

另外，`replyComments.scanPosts: 5` 意味着只扫最近 5 条说说；一条说说掉出这个窗口后，
它下面还没回的评论就再也看不到了。`watch` 留空则完全不评论别人的说说。
这两条是配置行为，不是 bug。

**配置收紧**：`replyComments.perDay` 8 → 3、`minGapMinutes` 2 → 10。
面板「空间动态」的提示也从「≤10 条/天、间隔 ≥2 分钟」改成「≤3 条/天、间隔 ≥10 分钟」。

### 群级行为配置（触发 / 主动发言 / 免打扰）

全局配置只能表达「默认怎么表现」，但不同群的需求本来就不一样：摸鱼群可以不 @ 就接话，
工作群连主动发言都该关掉。新增 `config/groups.json`，按群号覆盖：

- `trigger.requireAt` / `keywords` / `prefixes`
- `proactive.enabled` / `everyNMessages` / `maxPerHourPerScope` / `minIntervalMs`
- `quietHours`（显式 `[]` = 这个群不设免打扰）

**合并语义是「字段出现才覆盖」**，不是整块替换：只写 `requireAt: false`，关键词、冷却、并发
全部照旧继承全局。实现见 `src/config/groups.ts` 的 `mergedGroupTrigger()` / `mergedProactive()`。

落地位置：

- `TriggerPolicy.decideGroup()` 按 `msg.groupId` 取覆盖后再判触发
- `ProactiveSpeaker.decide()` 用 `proactiveForScope(scope, ...)`，`everyNMessages` / 每小时上限 /
  免打扰全部走覆盖后的值
- `reply.ts` 的**执行前复核**也用覆盖后的配置——否则面板刚关掉的群，排队中的主动任务还会插一句
- 新增 `GET/POST/DELETE /api/groups`；面板新增「群策略」页：全局默认一目了然，
  每个群一张卡，未填的字段用 placeholder 显示继承值

**读写策略不对称**，故意的：

- 读：宽松。单条配置写坏了只丢那一条，不让整个文件失效
- 写：严格。时段格式、数值范围、数组长度任一不合法就整体拒绝，不会写出半个坏配置
- 读取按 mtime + size 缓存，面板保存后下一轮判定即生效，不需要重启

自检：`npm run test:group-config`（6 个用例：校验、读写往返与坏数据容错、合并语义、
按会话取配置、触发规则覆盖、主动发言覆盖）。已并入 `test:optimizations-final`。

### 测试修复：三个一直跑不过的用例

跑 `test:optimizations-final` 时暴露出来的，都不是功能坏了，是测试本身过时或依赖环境：

- **`test-command-permissions`**：指令数硬编码 13，实际 15（`/voice`、`/lang` 加了但没同步断言）。
  改成 `COMMAND_DEFINITIONS.length`。另外两处 `\n}` 正则改成 `\r?\n}`——Windows 检出是 CRLF，
  原正则永远匹配不到，报的是 `Cannot read properties of null`。
- **`test-persona-context`**：断言 `schema_version === '5'`，这次 schema 升到 6 就挂了。
  更麻烦的是断言失败时 store 没关，`finally` 里的 `rmSync` 抛 EBUSY 把真实错误盖住，
  看起来像「文件被占用」。改成读 `SCHEMA_VERSION` 常量。
- **`test-launchers`**：`tar` 解析到 Git Bash 自带的 GNU tar，把 `D:\...` 当成「主机:路径」，
  报 `Cannot connect to D:`。改成优先用 `%SystemRoot%\System32\tar.exe`（bsdtar）。

### 用量与成本预算

概览页的「Token 用量」升级成「用量与预算」：今日/本月花费与预算进度、钱花在哪个模型、
钱花在哪个环节（对话 / 事实抽取 / 情绪 / 语音…）、近 14 天趋势。

- 新增 `src/server/usage-report.ts` + `GET /api/usage`；单价与预算在 `config/usage.json`
- 单价查找顺序 `provider/model` → `model` → `*`（兜底）。命中兜底的模型标「估」，
  避免把估算值当成真实账单
- 预算分 `ok / warn / over / unset` 四档；`budget` 为 0 表示不限
- **突增检测**：今日花费 ≥ 近 7 天日均 2.5 倍时报警。只看「超预算」会漏掉「预算给得很宽、
  但今天突然烧了 10 倍」这种情况
- 报警每天只写一条 warn（写 `meta` 去重），因为面板每 15 秒轮询，不去重会把日志刷爆
- 配置读坏了退回内置默认值——成本统计不该因为一个手滑的 JSON 就整块消失
- 面板这块独立于 `/api/overview` 加载：概览接口出错时用量照样显示

> 口径说明：这是**估算**，不是账单。中转站加价、缓存命中、阶梯价都算不出来。

自检：`npm run test:usage-report`（8 个用例：单价查找、计价、今日/本月分离、预算四档、
突增、未定价、坏配置、接口层）。

### 对话链路回放回归

`test-agent-replay` 覆盖的是「回不回、发给谁」；新加的 `test-prompt-replay` 覆盖的是
**真正送进模型的那串消息**——后者才是改 prompt / 检索 / 压缩时最容易悄悄退化的地方。

- `scripts/helpers/chat-fixture.ts` 增加 `realRetriever` / `facts` / `history` / `personaPrompt`，
  可以预置长期事实和历史消息，用真实 `MemoryRetriever` 跑完整管线
- 5 个用例：人格与记忆注入（且不重复）、关键词优先于兜底、历史窗口截断、群聊身份、黄金快照
- 黄金快照 `scripts/fixtures/prompt-golden.json`：一次完整调用的消息序列，改 prompt 后 diff 一目了然；
  时间戳先归一化成占位符，不会因为日期变化而误报
- 确认改动是有意的之后，`UPDATE_GOLDEN=1 npm run test:prompt-replay` 重新生成

### 自发说说：时间可配 + 更像活人

**时间终于能设了**（面板「空间动态 → 自发说说」）

![自发说说](docs/self-post-schedule.png)

- `limits.times`：直接写钟点，如 `["20:30"]` 或 `["09:00","21:00"]`。
  留空则退回旧行为，在 `activeFrom~activeTo` 里随机挑
- `limits.jitterMinutes`（默认 20）：每个钟点前后随机浮动，**避免每天同一分同一秒发出去**——
  机械感是「像人」最大的破绽
- 多条时间点按先后排序后取前 `perDay` 个，行为可预期（`perDay=1` 一定取最早那个）
- 状态文件从单个 `targetAt` 改成 `targets[]`，`perDay > 1` 现在真的会发多条
- 面板可改完立刻「按新时间重排今天」，不用等到明天

**内容更像个活人**

- 提示词里加了具体时空：`10月24日 周六`、`秋天的晚上`、当前在干嘛
- 每次随机抽一条**写法指令**（只写半句 / 抱怨一句 / 写个味道或温度 / 短到六七个字…）
- 明确禁掉模板开头（今天也是、记录一下、最近、突然想到…）和书面词（仿佛、似乎、不禁、或许…）
- **禁止重复自己**：最近 6 条发过的内容进提示词，要求别用同样的句式和开头
- 后处理清掉模型爱加的首尾引号、多余空行、堆叠的省略号

自检：`npm run test:self-post`（9 个用例：指定钟点、浮动范围、多时间点排序、
循环补位、窗口随机、坏时间点过滤、提示词要素、emoji 开关、文本清洗）。

### 提醒：到点用她自己的话说，私聊还能配语音

原来是 `⏰ 提醒：交作业`，一眼就是机器人。现在到点会走一次模型，按人格重写：

```
「交作业」      → 作业该交了。……已经过了一个小时。
「喝水」        → 到点了，喝水。……
「给妈妈打电话」 → 到点了，去给妈妈打个电话吧。
「十点半吃药」   → 到点了，该吃药了。别拖。
```

- `tasks.reminderStyle`（默认开）：关掉就发原始文本，一次模型调用都不产生
- `tasks.reminderVoice`（默认开）：**私聊**提醒顺便发一条语音；群聊不配，避免刷屏
- 提示词里明确「必须让人一眼看出要做什么」——否则她会顺着人设缩成「药。」这种片段
- 消耗计入 `purpose: reminder`，用量面板能单独看到这条支线花多少

**失败一律回退原文**，这是和聊天最大的区别：聊天可以沉默，提醒不能。
模型超时、报错、返回空内容，都会发 `⏰ 提醒：<原文>`，不会因为模型抽风把提醒弄丢。

语音是附加效果：文字先发并拿到回执，语音失败只记一条 warn，不影响任务状态。

自检：`npm run test:scheduled`（36 个用例，新增 4 个：人格注入、模型失败回退、
关闭开关不调模型、空内容回退）。

### 管理面板：重做信息架构与视觉

面板原来 12 个平级入口、一列卡片往下堆，设置项和概览混在一起，日志是一坨 `<pre>`，
连接状态只有概览页才知道。改的是**表现层**，业务逻辑和元素 id 一个没动，
`panel.html` 里所有 `load*` / `save*` 函数原样可用，改了刷新浏览器就生效。

- **侧栏分组**：运行 / 对话 / 接入 / 自动化 / 系统，共 13 页；顶栏常驻 OneBot 状态、
  今日花费、主题切换和面包屑——在日志页也能一眼看到「她还在不在」
- **深浅双主题**：设计令牌 + `[data-theme="light"]` 覆盖，选择存 `localStorage`，
  并在 `<head>` 里先应用一次，避免浅色用户看到一帧深色
- **概览重排**：4 个 KPI（连接 / 账号 / 运行时长 / 默认模型）→ 健康中心（环 + 6 项检查
  + 模型可用性 + 趋势）→ 用量与预算 → 底部 6 个数据库计数一行排开
- **全部设置独立成页**：顶部按组生成索引 chips（对话 3 / 语音 35 …），点一下跳到对应分组，
  长列表不用再从头滚
- **运行日志**：时间 / 级别 / 内容三列；`[!]` 与 `OFFLINE`/`ERROR` 染色，缩进两格以上的
  续行并入上一条（筛选时跟着上一条走，不会单独冒出来）；支持级别筛选 + 关键词搜索，
  行数从 100 到 1000 可选
- **提醒与日报**：新增「提醒怎么说」卡片，把 `tasks.reminderStyle` / `tasks.reminderVoice`
  直接放在这里，配了「关掉时 / 开着时」的对照示例，当前生效的一侧高亮
- **版本落后要说清**：页面按文件现读，`SETTING_DEFS` 却是启动时固化的。后端没重启时这两个
  开关不在 `/api/settings` 返回里，于是置灰并写明「重启 Agent 后开关才可点」，而不是让人
  点了才收到一句 `不允许修改的配置项`
- **移动端**：≤900px 侧栏变抽屉，≤560px KPI 两列、隐藏顶栏 pill，390px 无横向溢出

自检：13 个页面在 1440 / 390 两档、深浅两套主题下均无 JS 报错、无横向溢出；
日志筛选（全部 / 警告以上 / 只看错误）与搜索、主题切换、设置分组跳转均实测通过。

## 三、新增指令
### `/voice`（别名 `/音色`）— 切换语音音色

列出本地语音服务的可用音色并标记当前值；支持按名字或序号切换，写入
`speech.tts.voice` 后热生效。

### `/lang`（别名 `/语言`）— 切换朗读语言

写入 `config/voice-proxy.json` 的 `translate` 段，代理每 5 秒轮询该文件，
改完自动热加载。支持 `ja / zh / en / ko / fr / de / es / ru / pt / it`，
`zh` 或 `off` 表示关闭转换（用中文朗读）。

两条指令都接入原有指令权限体系，默认继承管理员。

### `/sing`（别名 `/唱歌`、`/唱`）— 用当前人格音色唱歌

引用一条有人声的音频后发送，机器人用 Seed-VC 的 44kHz f0 条件模型把这段重唱一遍。
音高走源音频（不跑调），音色换成当前人格的参考音色。`/sing +3` 可移调三度。

**音源不限于 QQ 语音**：语音消息（`record` 段）和以「文件」形式发来的音频
（mp3 / wav / flac / m4a / aac / ogg / opus / amr / wma / aiff）都认。
手边只有一首本地 mp3 的情况更常见，不该逼着人先转成语音。

源音频按优先级取：

1. 本条消息自带的音频
2. 被引用消息的音频（先发歌、再引用它发 `/sing`）
3. **会话里最近 6 小时内你发过的音频**（放宽到 30 条消息）
4. 管理员给的本地路径

第 3 条是为线上真实用法补的：用户先发文件，聊了几句才想起点歌，直接发一句 `/sing`
不带引用。没有这条就只能回一句"请引用"，实测用户连发四次 `/sing` 都没唱成。
时间窗必须有——隔夜再翻出昨天的歌重唱，比找不到更让人意外。

- 语音走 OneBot `get_record` 转 wav（QQ 语音是 silk/amr，librosa 读不了）
- 文件依次试：段里的 `url` → 段里的本地路径 → `get_file` 返回的 base64 / url / 路径。
  各家 OneBot 实现对「文件」支持差异很大，不假设某个字段一定有
- **`get_file` 给的是 NapCat 自己的 temp 目录，通常不在 `speech.allowedDirs` 里**。
  这条路径来自 OneBot 而非用户输入，直接读是安全的（仍限普通文件、限 48 MB），
  所以走 `readLocalAudio()` 绕开目录白名单；白名单照旧管用户给的路径
- 临时文件被 NapCat 清掉时给明确提示（"重新发一遍再 /sing"），不说"取不到音频"
- mp3/flac/m4a 直接交给 librosa（libsndfile 1.2 起原生支持 mp3），**不做转码**，
  所以输入格式不会影响音质
- 上限 48 MB（一首 5 分钟 320kbps 的 mp3 约 12 MB）

**保留伴奏（默认开启）**：Seed-VC 是「换音色」模型，它把输入当成一个人的嗓音重新合成，
鼓、贝斯、和弦都不在重建目标里 —— 直接转整首歌，**配乐会全部消失**。
所以带伴奏的输入走三段式：

1. `svc_split.py` 用 demucs（htdemucs）分出 `vocals.wav` / `instrumental.wav`
2. 只把 `vocals.wav` 交给 Seed-VC 换音色
3. `svc_mix.py` 把转换后的人声混回伴奏

混音不是简单相加：**转换后的人声先按原人声轨的 RMS 对齐**（再压到峰值 0.95 以内），
否则 Seed-VC 输出的电平通常顶到满刻度，直接相加会把人声顶得比原来响、把配乐盖住。

分离后会算「伴奏/人声响度比」`instRatio`：

| instRatio | 处理 |
|---|---|
| ≥ 0.3 | 判定为带伴奏，走混音（实测整曲 2.33） |
| < 0.3 | 判定为干声，直接转换原音频，**不混** —— 免得白引入分离伪影 |

分离失败（没装 demucs、权重缺失、OOM）只记一条 warn，退回直接转换，不会让 `/sing` 整个失败。

实测（137 秒整曲）：分离 67 秒 + 转换 233 秒 + 混音，人声轨 RMS 0.086、伴奏轨 0.201。

**两种输出：纯人声 / 带配乐**

```
/sing 纯人声            只要人声，去掉配乐
/sing 带配乐            保留伴奏（默认，不写就是它）
/sing +3 纯人声         移调和输出方式可以一起给
唱雨爱司凤版 纯人声      私聊点歌同样认
```

关键词放在哪都行（`纯人声唱雨爱`、`唱《雨爱》带配乐`），`parseSingMode()` 负责认出并摘掉，
剩下的文本才交给歌名匹配 —— 否则「唱雨爱 纯人声」会拿整串去查点歌本，永远匹配不上。
`不要伴奏` 里含 `要伴奏`，所以纯人声的词表必须排在前面先匹配。

**纯人声也照样分离**，这点容易想反：直接拿整轨去转换，输出会带着被 Seed-VC 揉糊的乐器残留，
既不是纯人声也不是原伴奏，是最难听的中间态。所以流程不变（分离 → 转人声），只是**不混回去**。

`SingingResult` 多了 `splitNote`：`ok` / `dry` / `failed` / `unavailable`。
因为同一个 `keptBacking=false` 在两种请求下含义完全相反 —— 一个是我们主动去掉的，
一个是没保住。混成一句"唱完了"，用户根本判断不了出了什么事。回复会分开说：

| 请求 | 实际情况 | 回复 |
|---|---|---|
| 纯人声 | 分离成功 | 配乐已去掉，纯人声 |
| 纯人声 | 输入本来就没配乐 | 本来就是干声，没有配乐可去 |
| 纯人声 | 分离失败/没装 demucs | 伴奏没能分离掉，可能还带着原来的配乐 |
| 带配乐 | 分离成功 | 伴奏保留了 |
| 带配乐 | 输入本来就没配乐 | 本来就是干声，没有配乐可以加 |
| 带配乐 | 分离失败 | 伴奏没保住（分离失败），只剩人声 |

点歌本走确认流程时，`pendingConfirm` 会记住用户当时要的输出方式 ——
说「唱雨爱 纯人声」、她回问「你是说《雨爱司凤版》吗」、你说「对」，
唱的仍然是纯人声，不会退回默认。

实测（12 秒带伴奏片段，`keepBacking: false`，`splitNote: ok`、`backingRatio 2.74`）：
低频能量占比是判断"配乐还在不在"的可靠指标，因为人声基频在 200Hz 以上占主导。

| 音频 | <150Hz | <200Hz | <300Hz |
|---|---|---|---|
| 输入（带伴奏） | 31.6% | 40.2% | 52.9% |
| **纯人声输出** | **13.6%** | **20.8%** | **34.1%** |
| 干声参考 `voices/shiori-ref.wav` | 13.5% | 20.8% | 34.5% |

纯人声输出和纯干声参考几乎一模一样，比输入低了近 20 个百分点 —— 配乐确实被分走了，
不是"听起来像没了"。耗时 132 秒（12 秒音频，含分离）。

**长音频仍发语音**：一开始误以为 QQ 语音段有 60 秒上限、超过就得发文件，
实测 137 秒的 mp3 当 `record` 段发送**完全正常**（`message_id` 正常返回）。
所以超过 60 秒只是压成 mp3 省带宽（12 MB → 2.7 MB），发送方式仍是语音：
落临时文件后用 `file:///` 走 `record` 段，失败才退回 `upload_*_file` 发文件。

**输出峰值保护**：vocoder 输出不做归一化，峰值常顶到 1.0 以上，写 16bit PCM 时超出部分
被硬切（实测有些片段 1.25% 的样本贴在满刻度上，听感是爆音）。`inference.py` 落盘前
只做「超过才压」：峰值 > 0.99 时乘 `0.97/peak`，不抬安静的输出（免得连底噪一起放大）。

转换串行执行（8 GB 显存扛不住并发），同一时刻只允许一首在唱。

**超时按音频长度动态给，不能写死**：原来默认 8 分钟，一首 154 秒的歌跑到
**7 分 59 秒**被 SIGKILL，产出为空，用户白等 8 分钟只收到"唱歌超时"。
现在 `convertTimeoutMs(sec) = max(15 分钟, 时长 × 6)`，分离 15 分钟、混音 5 分钟各自独立。
154 秒的歌给到 15.4 分钟。同样的歌 GPU 空闲时 286 秒就完，被别的任务抢占时要 8 分钟以上 ——
写死的阈值一定会踩到。

**先应答再干活**：`/sing` 会立刻回一句「收到，开始唱了」再开始转换。
整首歌要好几分钟且中间没有任何输出，不先应一声，用户分不清是在跑还是根本没收到
（实测就有人等到 8 分钟来问"有在做吗"）。这句提示发失败不能挡住转换，
所以 `ctx.api?.sendToScope?.()` 外面套了 try/catch。

自检：`npm run test:sing-input`（20 个用例：段类型识别、引用 mp3 走通且按 mp3 处理、
非音频文件不进推理、裸 `/sing` 回退到最近音频、超出时间窗不回溯、wav 时长解析、
长音频压 mp3 但仍走语音、超时随时长放宽、文件段转文本带文件名，
点歌本的起名/直接点/确认/否定/不误伤/缺音频，
以及纯人声与带配乐的关键词解析、keepBacking 透传、移调并存、确认后保持模式、分离失败如实说明）。

权重用 `node scripts/svc-fetch-models.mjs` 补齐，`--check` 只体检不下载。

实测（RTX 5060 Laptop，30 步扩散）：

| 输入 | 时长 | 耗时 | 音高相关 | 备注 |
|---|---|---|---|---|
| 干声 wav | 6.0s | 47s | **0.993** | 44.1kHz，中位 415→413Hz |
| 手机录音 mp3 | 8.4s | 39~76s | **0.992** | 峰值 0.989，无削波 |
| 带伴奏整曲（不分离） | 137s | 233s | **0.890** | RTF 1.7；**配乐全丢** |
| 带伴奏整曲（分离+混回） | 137s | 287s | **0.906** | 伴奏比 2.33；低频 0.2%→9.0%（源 8.6%） |

「带伴奏整曲（分离+混回）」那一行的 0.906 是拿**分离出的人声轨自己的音高**当基准量的。
如果拿整轨的音高当基准只有 0.61 —— 因为混音里同时有乐器，RMVPE 提的是混合音高，
不是人声。**基准选错就会误判成"转换变差了"。**

**量音高一定要用模型自己的 RMVPE**（`modules.rmvpe`，16 kHz 输入），不要用 librosa 的
pyin 去量带伴奏的整曲：pyin 会锁到贝斯线上（实测中位 96 Hz、大量帧卡在 fmin），
拿这个当基准算出来的相关系数是 0.02，纯属尺子错了。换 RMVPE 后同一份结果立刻变成 0.890。
另外两段音频采样率不同（48k vs 44.1k）时，不能按同样的 `hop_length` 直接按帧号对齐，
8 秒就能漂 0.7 秒 —— 必须先统一重采样再比。

**别算「最优移调后的相关」**：Pearson 相关对整体加减常数不变，
`corrcoef(a, b - shift)` 恒等于 `corrcoef(a, b)`，算出来只会误导。
要防八度误判，看「中位音高比是不是接近 2 的整数次幂」。
（这个坑我踩过：一段时间的报告里「直接相关」和「最优移调相关」永远相等，就是因为它本来恒等。）

权重查找走 `tools/seed-vc-main/svc_local.py`：把 `openai/whisper-small`、
`nvidia/bigvgan_v2_44khz_128band_512x` 这类 repo id 映射到 `checkpoints/_dl/`
下的本地副本，离线也能跑。语音转换（`inference_v2.py`）共用同一套映射。

### 点歌本 — 说「这首叫 X」，以后说「唱 X」

每次点歌都要重新找那条音频太麻烦。所以给每首歌起个名字存下来：

```
用户：<发一首 mp3>
用户：这首叫雨爱司凤版
她：  记住了：《雨爱司凤版》。以后说「唱雨爱司凤版」我直接唱……
用户：唱雨爱司凤版
她：  <直接开唱>
```

**名字完全一致就直接唱，不问。** 用户已经说准了，再回一句"是这首吗"纯属废话。
只有名字只是「像」的时候才确认一次 —— 比如他说「唱雨爱」而库里是「雨爱司凤版」，
这时候替他选是错的，唱错了比不唱更烦：

```
用户：唱雨爱
她：  你是说《雨爱司凤版》吗？是的话我就唱。
用户：对
她：  <开唱>
```

确认状态放内存 Map（按 scope 存），3 分钟过期，且**一次性消费** ——
问过就清掉，否则用户聊十句之后来一句"对"，会被理解成要唱歌。

两个实现上的必须：

- **音频要复制到自己目录**（`data/songs/`），不能只记路径。NapCat 给的临时路径
  会被定期清理，只记路径过两天就是死链。文件名用内容 sha256 前 16 位做内容寻址，
  同一首歌反复起名不会堆副本
- **名字要规范化后单独存一列**：展示用原文（`display`），匹配用去掉书名号/引号/
  空格/大小写之后的形态（`name`）。否则「唱《雨爱》」和「唱雨爱」匹配不上。
  再退一步去掉「版」「这首歌」这类后缀比一次，仍算精确

匹配顺序：精确 → 去后缀精确 → 包含关系（多条命中取名字长度最接近的，算"像"）。

**只在私聊里做自然语言起名/点歌。** 群里人多口杂，"唱X"太容易被误触发。
而且识别是保守的：`detectSongNaming` / `detectSongRequest` 宁可不认也不乱认，
候选名字还要拿去点歌本比对，**对不上就当没这回事交回模型** ——
否则「你唱歌真好听」「唱得我鸡皮疙瘩起来了」「唱青花瓷」（库里没有）都会被吞掉。

对应文件：`src/memory/songs.ts`（`SongStore`）、`src/pipeline/song-intent.ts`（NLU）、
`src/memory/schema.ts` 的 `songs` 表、`src/pipeline/commands.ts` 的
`nameSong` / `requestSong` / `singSong` / `songList`。

`/sing 列表` 可以看点歌本里都有什么。

## 四、新增脚本

| 文件 | 作用 |
|---|---|
| `scripts/voice-boost.mjs` | 语音代理（127.0.0.1:3910）：目标语言翻译 → 本地合成 / 云端回落 → 前瞻限幅拉响度 |
| `scripts/speech-backend.ps1` | 探测本地语音服务，运行时切换 TTS 角色与音色 |
| `scripts/model-schedule.ps1` | 按时间表切换模型（支持只切主对话） |
| `scripts/model-schedule-loop.cmd` | 每 10 分钟执行上面两个检测 |
| `scripts/run-model-schedule.cmd` | 手动跑一次模型切换 |
| `start-all.cmd` | 一键启动：语音代理 + 调度循环 + Agent，带单实例端口守卫；启动前检查 dist 是否比 src 旧 |
| `scripts/needs-build.mjs` | 比较 `src/**/*.ts` 与 `dist/src/index.js` 的时间戳，决定要不要重新构建 |
| `scripts/ensure-build.cmd` | 被 `start-all.cmd` 调用：需要时执行 `npm run build`；构建失败只告警，仍用旧 dist 启动 |
| `scripts/svc-fetch-models.mjs` | 补齐唱歌权重：`--check` 只体检，否则下缺的（44k 主模型 + rmvpe + whisper-small + bigvgan，约 2.4 GB）。精确到文件，跳过 whisper 的 bin/msgpack/h5 重复格式和 bigvgan 的两个 1.4 GB 判别器 |
| `scripts/curl-split-dl.sh` | curl 并发分片下载：hf-mirror 的 Xet 大文件用 SDK 下会尾部残缺，分片 + 逐片校验才稳。分片先写 `.tmp` 再改名（否则中断会毁掉已下好的分片）；按重定向目标判断能否分片（`/api/resolve-cache/` 不认 Range，只能整体下载） |
| `scripts/svc-quality.py` | 歌声转换质量评估：用模型自己的 RMVPE（16 kHz）提音高，比直接相关、中位音高比、能量包络相关。**评估音高一律用它，别用 librosa pyin** |
| `scripts/verify-brain.ts` | 记忆库 / 人设库端到端体检（临时库副本 + 真实模型，不碰 `data/brain.db`） |
| `tools/seed-vc-main/svc_split.py` | demucs htdemucs 分离人声/伴奏，输出 `vocals.wav` + `instrumental.wav`，并把 `instRatio`（伴奏/人声响度比）用 JSON 打给 Node |
| `tools/seed-vc-main/svc_mix.py` | 把换声后的人声混回伴奏。**先按原人声轨的 RMS 对齐响度**再相加，否则人声会盖住配乐 |
| `scripts/memory-backfill.ts` | 历史对话批量回填长期事实（默认 12 条一批，支持 `--dry-run` / `--pending`） |

## 五、新增配置

| 文件 | 作用 |
|---|---|
| `config/voice-proxy.json` | 翻译开关与目标语言、本地/云端语音上游 |
| `config/speech-backend.json` | 本地优先、云端回落的音色与供应商 |
| `config/model-schedule.json` | 分时段模型时间表 |
| `config/personas/shiori.yaml` | 人格「宫城志绪理」示例 |

## 六、需要自行配置的部分

以下文件含个人数据，**未包含在本仓库中**：

- `config/app.yaml`：管理员 QQ、群白名单、默认模型等运行时设置
- `config/providers.local.yaml`：供应商 API Key
- `config/model-schedule.state.json`：调度器运行时状态

克隆后请按 `README.md` 的「快速开始」自行完成模型与权限配置。

## 七、独立 AI 好友应用（Companion）

`start-companion.cmd` 启动的 Electron 应用，端口 3082，与 QQ 主程序完全隔离：独立 `data/companion.db`、独立进程，`brain.db` 与 `config/personas/` 只读，App 的任何写入都不会回到 QQ。

| 文件 | 作用 |
|---|---|
| `src/companion/` | 后端：store / bridge / chat / prompt / tts / moments / scheduler / server；P1/P2 新增 extras / emotion / compressor / stickers / usage / modelConfig |
| `web/companion/` | 前端五页：消息 / 联系人 / 空间 / 用量与健康 / 模型接入 |
| `web/companion/stickers/` | 独立贴纸库：13 张素材 + `manifest.json`（标签 / 描述 / 适用场景 / 情绪） |
| `desktop/main.js` | Electron 壳：托盘、开机自启、本地 media 权限、桌面通知 |
| `desktop/notifier.js` | 通知判定与轮询：什么时候该弹、弹谁的、连发怎么合并（不依赖 Electron，可单测） || `web/mobile/` | 手机端页面：`index.html` / `style.css` / `app.js` / `manifest.webmanifest` / `sw.js` / 图标 |
| `启动手机版.cmd` | 以局域网模式启动后端（`COMPANION_HOST=0.0.0.0`），窗口里打印手机地址 |
| `scripts/companion-mobile.ts` | `npm run companion:mobile` 的跨平台入口 |
| `config/personas/adachi.yaml` | 深度人设「安达樱」（12 组示例、5 档情绪调制、5 个主动话题） |
| `config/companion-models.json` | 六用途模型覆盖（chat / vision / emotion / facts / summary / asr），空串跟随 QQ 的 `app.yaml`，不写回 QQ |
| `config/companion-usage.json` | 用量单价与预算，只影响 Companion 的用量 / 健康页 |

P1 / P2 一轮补齐，做法照原项目对应模块对齐，不另起炉灶：

- **长对话分层摘要**：`compressor.ts` 照 `src/context/compressor.ts`，L1 满 8 条合并升 L2、最多 3 层，`summaries` 表 + 后台 `maybeSummarize()`；摘要进 system prompt 的「更早之前聊过的」并明确不是刚发生的事。
- **完整情绪系统**：`emotion.ts` 照 `src/emotion/analyzer.ts`，规则词典 + 可选 LLM 精修 + EMA 平滑，7 标签 / 四维 `valence·arousal·dominance·intensity`；`emotion_state` / `emotion_history` 落库，影响 prompt 语气与自动补贴纸，不改主动消息闸门。
- **贴纸**：`stickers.ts` 照 `src/persona/stickers.ts` 缩成 Companion 自持库；贴纸面板、只贴图 / 贴图并生成回复、模型 `[表情包:标签]` 标记摘除、按情绪自动补图；`sticker_usage` 去重最近使用。
- **用量与健康**：`usage.ts` 照 `src/server/usage-report.ts` / `health.ts`，读 `llm_calls` 出今日 / 本月 / 累计 / 近 14 天 / 按模型 / 按环节 / 预算等级 / 健康评分。
- **多模态深度**：多图最多 3 张、结构化 JSON 看图描述、引用消息；`visionDirect` 时 `ContentPart[]` 原图直送主对话模型。
- **模型接入面板**：`modelConfig.ts` + `/api/models`，六用途可查看当前值、手填覆盖、保存热切换（`rebuildModels()` 重建 `ProviderManager` / `SpeechService` / 后台调度器）、真发请求测试。

朗读按角色混合路由：云端复刻音色走硅基流动，本机克隆音色直连 VoiceStudio `:3900`，都不经过 QQ 的 `3910` 代理；`config/voice-proxy.json` 的 `cloud.voices` 可存多条复刻音色，`local.preferVoices` 声明「本机优先、离线回落自己的云端备份」。完整说明见 [`docs/companion.md`](docs/companion.md)。

窗口收进托盘以后由壳自己轮询 `/api/pulse`（8 秒增量）弹系统通知：只在看不见的时候弹（前台不打扰）、同一个人连发合并成一条、贴纸 / 语音 / 图片只给占位不泄露路径、点通知直接进对应会话、托盘提示显示未读数；开工第一次只对齐游标，不把历史消息全弹一遍。开关在设置的「桌面通知」，判定逻辑 `desktop/notifier.js` 有 14 条单测（`npm run test:desktop-notify`）。

### 手机端

后端加一层 `/m`，指向 `web/mobile/`，和桌面版共用同一个进程、同一个库：手机聊的，电脑上打开就接着看。界面按手机重排（底部四 tab、聊天整页滑入、安全区、深色模式跟随系统），能力覆盖消息 / 联系人 / 空间 / 我：流式聊天、贴纸面板、相册与拍照（压到 1280px，最多 3 张）、按角色朗读、语音条播放、动态点赞与评论、人设库加好友、气泡与朗读语言设置。

- **访问码**：`COMPANION_HOST` 不是 `127.0.0.1` 时自动生成 8 位码（`runtime/companion/mobile-token.txt`），除本机外页面与接口都要过码；`?t=` 验过后种 `cmp` cookie 并 302 去掉地址栏里的码；未过码的接口返回 `401 {"code":"NEED_TOKEN"}`，页面给一个输入框。图标 / manifest / sw 不设门，否则带码跳转那一次会因 cookie 还没种上而 404。
- **启动**：`启动手机版.cmd` 或 `npm run companion:mobile`；窗口打印 `http://<局域网IP>:3082/m/?t=<码>`。桌面版和手机版共用一个 3082，先起手机版再开桌面版（壳会复用已有后端）。
- **PWA**：manifest + 192/512 图标 + 只缓存外壳的 service worker；`display: standalone`、竖屏。局域网 http 下浏览器不给注册 SW（要 https / localhost），此时是快捷方式而不是完整 PWA，文档里写清了。
- **刻意没做**：录音（http 内网拿不到麦克风，需 HTTPS）、引用 / 转发 / 多选 / 撤回、手机降级版的用量与模型面板。

实测：390×844 视口无头 Chrome 逐页跑通——列表、聊天（真实发一条并收到流式回复）、贴纸面板、更多面板、联系人、资料卡、空间（含评论）、我、访问码门禁页；全部零 JS 报错。带 `?t=` 进 `/m/` 会 302 到 `/m/` 且拿到 cookie，无码访问 `/m/` 得 401、无 cookie 调接口得 `NEED_TOKEN`。临时角色「蓝色大肥鱼」测完已删除，回到三个真实角色。

实测：`/api/state` 三角色且 `features` 全开（贴纸 13 张）、`/api/usage` / `/api/health` / `/api/models` 正常；临时角色跑通引用、情绪曲线、SSE 流式 + 自动贴纸、只贴图、分层摘要、模型保存 / 恢复 / 测试；无头 Chrome 五页零 JS 报错；`npm run typecheck` 与 JS / JSON 校验通过。

### 免安装 exe

`npm run build:exe` → `release/Companion/Companion.exe`（353 MB，整个目录拷走即可）。**不打 asar**：后端是 Electron 自带 node 起的独立进程，没有 asar 补丁，读不了包内文件。

- **两个根**：代码从 `resources/app` 读（只读），数据写 `%APPDATA%\Companion`。壳通过 `QQ_AGENT_ROOT` 把数据根交给后端，`src/config/loader.ts` 本来就支持这个变量，**业务代码没有为此改一行**。
- **不装 Node**：壳用 `ELECTRON_RUN_AS_NODE=1` + `process.execPath` 跑 `dist/src/companion/server.js`（Node 24，`node:sqlite` 内置）。
- **首次释放**：`syncUserFiles()` 把 `web/` 整份覆盖（前端改了要生效）、`config/` 只补缺（用户改过的模型和设置不能被冲掉）、`seed/companion.db` 只在没有时放（升级不能把聊天记录覆盖）。
- **种子库**：`scripts/make-seed.mjs` 从开发库导出，只留三个角色的人设，清空消息 / 动态 / 记忆 / 调用日志，剔除 `myQqId`、`wallpaperPath`、`extractAt:*`、`proactiveState:*`。**打包不带 `data/` 和 `providers.local.yaml`**（构建脚本复制完配置会再删一遍 `.local.yaml`）。
- **自填 Key**：`GET/PUT /api/providers`，写 `config/providers.local.yaml` 后 `loadConfig()` + `rebuildModels()` 热生效，不用重启；模型接入页顶部新增「服务商密钥」卡片，选供应商自动带出 baseURL，保存即测连通。
- **三个打包必踩的坑**：① `providers.yaml` 是空的 `{}` 而 `app.yaml` 的 `defaultProvider: deepseek`，启动校验直接退出——打包脚本写入预置模板（地址有、Key 空）；② `pino-pretty` 是 devDependency，`pretty: true` 会让后端在第一条日志就崩——`logger.ts` 改为探测不到就退回 JSON；③ 终端里残留 `ELECTRON_RUN_AS_NODE=1` 时 exe 会退化成纯 Node、进程活着但没有窗口，`start-companion.cmd` 早就清过这个变量。
- **没 Key 不空转**：调度器启动前检查 provider 是否真有 Key，没有就不启（否则每 30 秒一轮 401 刷满日志）；填完 Key 保存时会按设置里的开关把它拉起来。

实测：全新 `--user-data-dir` 启动 → 释放 web/config/seed → 3082 起来、三角色在、横幅显示「模型 Key：未配置 / 后台调度：待配置」；填入真实 Key 后 `/api/models/test` 返回 `deepseek-chat · 641ms`；发「在吗，今天有点累」收到 SSE 逐字流式回复「在。……那就别说了，坐着就行。」，`done` 带 `messageId` / token 统计 / 情绪 `疲惫`。`npm run test:offline` 全绿。

### 2.3.0：换图标、打包带本机数据、语音打通

**图标**：`npm run icons`（`scripts/make-icons.py`）从 `refs/companion-icon-src.jpg` 一次生成全套——根目录多尺寸 `qqagent-icon.ico`（16/24/32/48/64/128/256）、`web/mobile` 的 192/512/1024、maskable、apple-touch-icon、favicon，`web/companion` 的 favicon 与 apple-touch-icon。源图四角是纯白，脚本从四角 flood fill 抠透明再套圆角蒙版，缩到 32px 也不挂白毛刺；maskable / apple-touch-icon 另外铺一层取样的天空色（`#edb698`），因为这两个场景不接受透明。exe 的文件图标用 `rcedit` 写进 PE 资源（同一次还写了 ProductName / FileVersion / FileDescription），光换窗口图标资源管理器里还是 Electron 的默认图。

**打包默认带本机数据**：`npm run build:exe` 改成 `make-seed --full` + 带 `providers.local.yaml` / `speech-backend.json` / `voice-proxy.json`——角色、聊天记录、记忆、各家 Key、云端复刻音色映射全在包里，打开即是本机状态。要发给别人用 `npm run build:exe:clean`：只带人设，Key 留空，模型名换回官方 `deepseek-chat`。`app.local.yaml` 两种模式都不带（QQ 侧的目录白名单，进 Companion 会把媒体白名单替换成一堆不存在的 `C:/napcat` 路径）。

**Key 补缺而不是覆盖**：壳启动时若 `%APPDATA%\Companion\config\providers.local.yaml` 已存在但某家 `apiKey` 是空的，就从包里的同文件补上（`mergeProviderKeys()`，只补空、不覆盖已有）。否则从 2.2.0 升上来会看到「明明包里带了 Key，界面还说没配置」。

**`--reset-data`**：把旧库连同 `-wal` / `-shm` 一起改名备份（`*.bak-<时间戳>`），再把包里的库和 Key 释放回来。第一版只改了 `.db` 没动 `-wal`，新库配上旧 WAL 直接 `database disk image is malformed`——三个文件必须同进同退。

**语音实测**（真 Key，exe 内）：`/api/speech/status` 云端 CosyVoice2 直连探活通过；三个角色各自的复刻音色（arisa / shiori24 / adachi）`POST /api/characters/:id/tts` 分别返回 132–245 KB WAV、2–3.5 秒内合成完成；本机 VoiceStudio `:3900` 没启动时按设计回落云端，不影响朗读。手机端朗读按钮走同一个接口，链路一致；录音仍未做——局域网 http 下浏览器拿不到麦克风，要等 apk 壳里用原生录音。

### 2.3.0：安卓 App（后端跑在手机里）

**为什么不是壳套网页**：手机网页版所有请求都回电脑上的 3082，出了同一个 Wi-Fi 就是个空壳。要让手机单独能用，
后端必须搬进手机。Android 上没有 Node 进程可用（nodejs-mobile 停更在 Node 18，没有 `node:sqlite`），
所以改成**把后端编译进 WebView 主线程**：esbuild 打包 Hono + 全部业务代码，`node:fs` / `node:sqlite` /
`node:crypto` / `sharp` 通过 `alias` 换成 `src/app/shims/` 里的浏览器垫片，`src/companion/*` 一行没动。

**垫片**：`fs` 是内存文件树 + `@capacitor/filesystem` 落盘（250ms 防抖、批量写、`visibilitychange` 时立即 flush）；
`sqlite` 用 `sql.js`（WASM），每个事务后把整库 `export()` 写回文件；`crypto` 用 `js-sha1`/`js-sha256` + WebCrypto；
`sharp` 返回直通（手机上换头像走 URL 直传，不本地压缩）；`@hono/node-server` 直接导出 `app`，不要 listen。

**踩了四个坑**：① sql.js 在 Worker 里初始化会无声挂住（emscripten 的 `locateFile` 算出的路径在 worker 里是错的），
挪到主线程并把 wasm 字节手动 `fetch` 后传给 `initSqlJs({wasmBinary})`；② `sql-wasm.js` 是 Node 版，
里面 `require('fs')` 在 WebView 直接炸，必须用 `sql-wasm-browser.js`；③ esbuild 打包 sql.js 后同样挂住，
所以它用 `<script>` 全局加载、不进 bundle；④ 前端 `new Worker()` 省掉后桥要劫持 `window.fetch` 才能让
几百个 `fetch('/api/...')` 原样工作，SSE 流式也照旧。

**保活**（照 QQ 的四条里能做的）：`KeepAliveService` 用 `specialUse` 前台服务常驻（通知 LOW、不响不震）；
`我 → 电池白名单` 拉起 `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`；`BootReceiver` 开机/覆盖安装后自动拉起；
App 里 `pulse()` 不再因 `document.hidden` 停摆，发现新消息且屏幕关着就走 `CompanionNative.notify()`。

**语音**：朗读是同一条 `/api/characters/:id/tts`，WAV blob 交给 `new Audio()`；**这次把语音条做出来了**——
输入框右边加麦克风，`MediaRecorder`（webm/opus）→ `POST /api/speech/transcribe` → 转写文字当消息内容，
音频留成可点的语音条。Capacitor 的 `BridgeWebChromeClient` 会把 `getUserMedia` 接到系统权限，
`https://localhost` 是安全上下文，所以手机网页版拿不到麦克风的问题在 App 里没有。

**打包**：`npm run build:apk` → `release/Companion-2.3.0.apk`（8.7 MB，已签名）。
密钥库 `android/companion-release.jks` + `android/local-signing.properties`（都在 `.gitignore`）。
还得用 JDK 21（AGP 8.14 拒绝本机的 JDK 25），脚本里写死了 `C:/Android/jdk21/jdk-21.0.2`，可用 `COMPANION_JDK` 覆盖。
Gradle 发行包走本地 `file:///C:/Android/gradle-8.14.3-all.zip`，`distributionUrl` 已改。

**实测**（Android 14 x86_64 模拟器，真 Key）：
- 首启释放 36 个文件（配置 + 含 3 角色的整库），`/data/data/app.companion.chat/files/data/companion.db`「SQLite format 3」
- `/api/state` 三角色、`speech` 全绿；发「在吗，今天有点累」流式回「哈？累了还在这发消息。……行了，别硬撑着，去躺一会儿」1.24s
- TTS 返回 324 KB WAV（6.76s），`audio.play()` 成功
- 录音 2.5s → 15.5 KB webm/opus → 上传落到 `/voice/voice-*.webm` → ASR 调用链路通（模拟器麦克风无声，转写为空）
- `dumpsys activity services` 显示 `isForeground=true foregroundId=4101`；通知栏两条（消息 + 「在陪着你」）
- `force-stop` 后再启动，安达樱的 3 条消息还在（整库落盘有效）
- 空间页可见「8 分钟前」的新动态 —— 调度器在 App 内跑起来了

### 2.3.1：她的语音会留在消息上，不再是「点一次合成一次」

**问题**：以前「朗读」只是把文字临时合成成音频播一遍——`/api/characters/:id/tts` 返回 blob、
`new Audio()` 放完就丢，`audioCache` 只在内存里。退出再进来又要重跑一次 TTS，
历史里永远只剩文字；而**她自己**说的话压根没有语音，只有用户录的那条才有。

**现在的做法**（QQ 的语音消息本来就是消息的一部分）：

- 新接口 `POST /api/messages/:id/voice`：把这条消息的文字合成一次，**落盘**到
  `runtime/companion/uploads/voice-*.wav`，路径与秒数写回 `messages.audio_path` / `audio_seconds`。
  再调一次直接返回原文件（`cached:true`），`?force=1` 才重合成。
- 点「朗读」→ 合成 → 这条消息**就地换成语音条**并开始播放；之后点开就是同一条语音，不重新合成。
- 设置里新增「她的回复发语音」，只有两种：**点「朗读」才生成（默认）** / **每条回复都自动生成**。
  默认手动是有意的——没必要每句都跑一次 TTS，慢也费钱；自动档只处理刚产生的那一条，
  历史里没语音的老消息不会排队补合成。
- 不管哪一档，合成过的语音都只做一次：留在那条消息上，点开重听，退出再进来还在。
- 语音条按 QQ 的样子做：宽度随时长变（78 + 6×秒，上限 206px）、显示秒数、
  播放时气泡变色 + 喇叭呼吸动画、再点一下暂停/继续；文字默认收起，下面一行「转文字」。
- 自己发的语音仍保留转写文字（方便确认 ASR 认对没有）。
- 秒数从 WAV 头里算：`fmt` 的 byteRate + `data` 长度。**坑**：流式合成的 WAV 会把
  `data` 大小写成 `0xFFFFFF00` 这种占位值，不夹到文件长度就会算出八万多秒。

改到的文件：`src/companion/store.ts`（`getMessage` / `setMessageAudio`）、
`src/companion/server.ts`（`renderSpeech` 抽出复用、`/api/messages/:id/voice`、`speechSeconds`）、
`web/mobile/app.js` `style.css`、`web/companion/app.js`（电脑端朗读同样改成留档）。

实测：真 TTS 合成「在的，怎么啦？」3.1s → `voice-*.wav` 107 KB / 2.5s → 消息记录里 `audioPath` 写回 →
再调一次 `cached:true` 不重跑 → `GET /voice/<file>` 返回 `audio/wav` 200 且带 `Accept-Ranges`。

### 打包：新版本直接覆盖安装，不用卸载

手机上「点安装」变成「必须先卸载」，只有三种原因：包名变了、签名变了、versionCode 比已装的小。
以前这三条全靠人盯，现在 `scripts/build-apk.mjs` 在打包前后逐条核对，任一条不对就直接失败退出：

- **版本号只认 `package.json`**：gradle 的 `versionName` / `versionCode` 由脚本同步过去；
  `versionCode` 若不大于 `release/` 里已有的包，自动提升（防手误写成降级）。
- **签名基线**：新增 `android/signing-baseline.json`（只含证书 SHA-256，不是密钥），
  每次构建核对；万一哪天密钥库换了，会在构建时当场报错，而不是等手机上装不上才发现。
- **包名校对**：`app.companion.chat`。
- **签名方案**：v2 + v3。`minSdk` 是 24，Android 7.0 起全部认 v2；v1 只对 Android 6 及以下有意义，
  而 build-tools 36 的 apksigner 已经不再产出 v1（实测显式 `--v1-signing-enabled true`
  配 `--min-sdk-version 21` 也无效），所以不折腾。
- **密钥库备份到 `~/.companion-keys/`**（项目和仓库之外）。这个 jks 丢了，就再也无法给
  已安装的手机更新，只能让所有人卸载重装 —— 文档里写清楚了。

实测：`Companion-2.3.0.apk`（230）与 `Companion-2.3.1.apk`（231）包名相同、
证书 SHA-256 同为 `53286b6c…`、zip 对齐正常 —— 系统会把 2.3.1 识别成 2.3.0 的更新。

### 2.3.2：App 里语音、头像、图片都不再是空白

同一个根因：`<audio src>`、`<img src>`、`background-image:url()` 都是 **WebView 自己发的请求**，
而桥接层只劫持了 `window.fetch`。这些请求打到 Capacitor 的静态服务上，而 `/voice`、`/uploads`、
`/runtime` 的文件都在内存后端里，静态目录没有 —— 一律 404。表现就是「点了没声音」、
头像空白、图片裂开。

- **语音**：`playVoice()` 改成先 `fetch()` 取字节 → `URL.createObjectURL` → `Audio`。
  同一条的 blob 地址按路径缓存，第二次点不再请求；暂停/继续行为不变。
- **头像与图片**：新增 `hydrateAssets()`，用 MutationObserver 在每次重画后把本站的
  `/uploads/`、`/runtime/` 资源换成 blob URL。只认同源，外链头像不碰。
- 两处缓存都按完整路径存，同一张图/同一条语音只取一次。

通用结论：凡是绕过 `fetch` 的资源引用（audio/img/background-image/font），在 App 里都要自己转一转。

### 2.3.3：加人设、换头像、AI 写人设卡，都在明面上

**问题**：功能其实早就有，但都藏在「右上角 ＋ → 人设列表 → ＋新人设」这条折线里。
好友列表是空的，也是一个「点右上角 +」的提示，人却更习惯在列表底部找「加好友」。
于是反馈变成了「为什么没有添加人设的功能」。

- **好友列表 / 联系人列表底部**各加一行「＋ 添加人设 · AI 也能代笔」，点一下直接进新人设表单。
  空列表时的提示也从「点右上角」改成指这行。
- **新人设表单改成先填后生成**：名字、身份、怎么说话、称呼、第一句在最上面，
  「✨ 懒得一格一格填？让她替你把剩下的写好」收进折叠里。以前一句话描述占了半个屏幕，
  看上去像只能让 AI 写。AI 写的结果照样落进输入框，能改。
- **表单顶部加了「保存」**：手机上表单比一屏长，底部那颗保存键会被屏幕下沿切掉一半，
  主操作不该要人先滚一下才找得到。底部那颗保留。
- **编辑人设页的头像可以点了**：右下角一个蓝色小「换」，点了就是相册选图 → 裁方 → 上传 → 写回，
  换完留在编辑页继续改，不再把人一竿子支回资料卡。
- **编辑人设页新增「✨ 让 AI 重写这份人设卡」**：写一句「更冷淡一点，句子短」，她把上面几格重写一遍；
  **名字、年龄、头像不动**，改完还得点保存才落库。角色带「设定全文」时提示一句：
  AI 改的字段要等设定全文清空才生效。

改到的文件：`web/mobile/app.js`、`web/mobile/style.css`；后端没动。
验收：390 宽逐个截图核对（列表底部行、人设列表、新人设、编辑页头像角标、AI 重写展开态），
`node --check` 通过，三个面板无运行时异常。
