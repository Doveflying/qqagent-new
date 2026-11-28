# Companion · 独立 AI 好友应用

仿 QQ 的桌面聊天应用。角色直接来自 `config/personas/` 人设库——那些已经在 QQ 那边调好语气的人格，加进来就能聊。

**和 QQ 机器人是两套东西**：独立进程、独立端口（3082）、独立数据库。唯一共享的是模型 Key（只读）和你积累的用户画像（只读）。

## 三个页面

| 页面 | 内容 |
|---|---|
| 消息 | 会话列表 + 聊天窗口，按最近消息排序，未读红点 |
| 联系人 | 全部好友的卡片（emoji 头像 + 签名），点一下看资料卡，再决定要不要聊 |
| 空间 | 她们发的说说，可以点赞、评论、删除；太久没更新后台会自动补一条 |

## 加角色有两条路

1. **从人设库挑**：`config/personas/` 里已经调好的角色，点一下加进列表。
2. **说一个角色让 AI 认**：输入「雷电将军」「《葬送的芙莉莲》的芙莉莲」，它会按原作设定还原身份、口癖、招牌台词，生成后**写进 `config/personas/`**，从此人设库里多一个角色，QQ 那边也能直接用。

第二条路会真的改动 `config/personas/` 目录，这是有意的：你在 App 里攒出来的角色，QQ 那边不该再用一遍。

**什么算「用心的」人设**：判据不是字数，是示例组数——模板只有 4 组，认真调过的会反复打磨 12 组。好友列表的「添加全部精品」和后端批量导入共用 `examples.length >= 8`，模板仍留在库里但不会混进列表。

写深度人设照 `shiori.yaml` / `arisa.yaml` / `adachi.yaml`：`structured` 五段（身份 / 怎么说话 / 怎么相处 / 回答原则 / 情绪表达）、12 组示例、5 档 `emotionModulation`、`proactiveTopics`、`pokeReplies`。`systemPrompt` 留空，由 Bridge 把五段原样拼起来，别让 AI 重写一遍——那会把调好的语气洗掉。

踩过的几个坑：
- 示例对话以前当真实 `user/assistant` 消息塞进上下文，模型会记成「你问过了」。现在改成 system 里的【语气样例】文本，和真实历史分开。
- 全局 prompt 别写「偶尔用个 `*笑*` 就够」，那等于放行舞台旁白，模型会冒出「（沉默了一阵）」。`cleanReply` 现在也会删掉整行括号旁白。
- 别替对方编状态（「你又睡不着？」），人设里要明令禁止。
- 音色按人设 `voice.voice` 走 `voice-proxy.json` 的 `cloud.voices` 映射（可存多条，一人一条）；没配云端复刻的走本机 VoiceStudio 克隆音色。别让几个人共用一个声音，也别让未知音色 id 静默回落默认声音。

---

## 启动

双击项目根目录的 **`start-companion.cmd`**。

命令行方式：

```powershell
npm run companion          # 只开后端，浏览器访问 http://127.0.0.1:3082
npm run companion:desktop  # 开桌面窗口
```

首次启动如果提示找不到 Electron 运行时，执行一次：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"; npm i -D electron
```

> 若终端里设过 `ELECTRON_RUN_AS_NODE=1`，Electron 会退化成纯 Node 而开不出窗口。启动脚本已自动清掉这个变量。

想在手机上看同一个她：双击 **`启动手机版.cmd`**，用窗口里打印的 `http://<局域网IP>:3082/m/?t=<码>` 打开。
手机端和桌面共用同一个后端与数据库，详见 [`companion-mobile.md`](companion-mobile.md)。

---

## 它是怎么和 QQ 共存的

| 方向 | 内容 | 方式 |
|---|---|---|
| QQ → App | 你的昵称、长期事实（19 条那批） | 以 `readOnly` 打开 `data/brain.db`，只 SELECT |
| QQ → App | 9 个人格（猫娘、学姐…） | 点「从人设库添加」，**复制**一份，`systemPrompt` 原样沿用 |
| App → QQ | 任何东西 | **没有**。写入会被数据库直接拒绝 |

角色来源是人设库，不是模型现编。人设库里的 `systemPrompt` 是在 QQ 上调教过的，直接沿用才能保住语气；让模型"照着重写一遍"只会把细节洗掉。只有走「说一个角色」那条路才会调模型，生成结果的 systemPrompt 也是拼成人话写进 YAML，QQ 那边读到同样能用。

软依赖设计：QQ 没开机、`brain.db` 被删、表结构变了，App 只是"少了一部分背景知识"，功能一个不少。

- 关闭窗口 = 收进托盘，后端和后台调度器继续跑（她才能主动找你）
- 托盘右键：开机自启、打开数据目录、查看日志、退出

---

## 数据在哪

| 路径 | 内容 |
|---|---|
| `data/companion.db` | 角色、消息、记忆、设置（独立，删了等于重置 App） |
| `runtime/companion/avatars/` | AI 生成的头像 |
| `logs/companion/` | 运行日志 |

模型配置仍读 `config/providers.yaml` + `providers.local.yaml`，**不会写回**。

---

## 用起来要注意的几件事

**加角色就是挑人**
左侧「从人设库添加」列出 `config/personas/` 里全部角色，点一个就加进好友列表，已加过的会标「已添加」。一次想全要就点「全部添加」。加进来的角色不会重复创建——同一个 `personaId` 只对应一个好友。

**她的回复会拆成多条气泡**
模型被要求用换行分段，前端按行拆成多条，配合流式输出，看起来像真人连发。如果她开始写小作文，多半是 `speakingStyle` 写松了。

**记忆是自动攒的**
每 6 条消息抽一次关于你的事实，存进 `companion.db`。右键 →「她的记忆」可以看、可以单条删。清空聊天不会清记忆，这是分开的两个动作。

**「查看此刻的设定」是最有用的排查工具**
她不记得你说过的事时，先看这个：里面是每轮真正发出去的 system prompt。缺什么一目了然。

**头像三级降级**
手填图片地址 → AI 画（需在设置里配图像模型）→ 首字色块。任何一步失败都退回首字，不会卡住创建流程。

---

## 空间动态

她们会按人设发说说，内容会参考当前时段、最近和你聊过的事、以及 QQ 那边积累的关于你的印象。所以同一条动态里可能突然出现「11月12日」这种只有你们知道的细节。

- 最新一条超过 5 小时，后台调度器会挑最久没发的那位自动写一条（不用打开空间页）
- 右上角 `+` 可以手动催一条
- 点赞、删除都在卡片底部；点名字进她的聊天
- 设置里可以关掉「自动补动态」

生成用的 `maxTokens` 是 260，给少了会出现「夜里九点，风」这种半句就断的情况。

## 聊天背景

设置 → 聊天背景，可以接 **Wallpaper Engine**：

1. 点「扫描壁纸引擎」，会从常见 Steam 路径和 `libraryfolders.vdf` 里找出创意工坊目录（`431960`）
2. 列出所有壁纸，视频类可以直接当动态背景；灰掉的场景/网页类需要壁纸引擎本体渲染，这里放不了
3. 也可以直接粘一个本地图片/视频路径

视频走 Range 请求分段传输，不然浏览器不给播。壁纸上会盖一层 78% 的白纱，保证文字和气泡还能看清；关闭壁纸这层就没有。

## 图片、语音条、评论

**发图片**：输入框左边的图片按钮，选图后会压到 1280 长边再传（原图几 MB，模型也用不上）。她用视觉模型认图，再把描述当文字读——所以主聊天模型不支持视觉也没关系。

**发语音**：输入框左边的麦克风按钮，点一下开始录，再点一下结束并发送。录音走 `/api/speech/transcribe` 落盘 + ASR 转写，消息里是一条能点开播放的语音条，下面挂一行转写文字。转写失败也照发语音条（只是没有文字），不会把消息吞掉。语音文件在 `runtime/companion/uploads/voice-*`，由 `/voice/:file` 按 `audio/*` 返回，和壁纸的 `.webm` 视频 mime 不冲突。Electron 壳只对本地页面放行 `media` 权限。

**朗读**：她每条回复下面有「朗读」。Companion **按角色分两条链路**，都不经过 QQ 的 `3910` 语音代理：

| 角色 | 声音从哪来 | 需要什么 |
|---|---|---|
| 志绪理 / 有咲 | 硅基流动 `FunAudioLLM/CosyVoice2-0.5B` + 各自的云端复刻音色 | 云端 Key（`providers.local.yaml` 已配） |
| 安达樱 | 本机 VoiceStudio `:3900` 的克隆音色 `e880fd1b` | VoiceStudio 开着；没开就回落到她自己的云端复刻音色 |

QQ 侧 `llm.roles.tts` 指向 `voicestudio/omnivoice` → `127.0.0.1:3910` 语音代理（`voice-boost.mjs`：中文→日语翻译、WAV 响度归一、本地挂了回落云端）→ `127.0.0.1:3900` 本地 VoiceStudio。这套是给 QQ 语音条用的，Companion 不占 `3910`：响度归一用不上，但**翻译不能丢**——「聊天文字保持中文、朗读用日语」是原项目刻意配的（`voice-proxy.json` 的 `translate.target: ja`），日系角色念中文很违和。所以 `prepareSpeechText()` 照 `voice-boost.mjs` 的 `toTargetLanguage()` 在 Companion 侧自己翻（默认 `deepseek/deepseek-flash`，失败一律回退原文、不阻断朗读）。设置 →「朗读语言」可切 跟随 QQ 配置 / 日语 / 中文 / 英语 / 韩语（存 `settings.ttsLang`），接口也支持 `lang` 参数；实际朗读文本通过 `X-Tts-Text` 响应头（URL 编码）带回。

`src/companion/tts.ts` 的路由只看 `config/voice-proxy.json` 和人设 YAML 的 `voice.voice`：

- `cloud.voices` 是「本地音色 id → 云端复刻音色」的映射，**可以存多条，一人一条**（现在是志绪理 / 有咲 / 安达三条），不会几个人共用一个声音。
- `local.preferVoices` 里的角色（现为 `e880fd1b` 安达）**本机优先**：VoiceStudio 可达且音色列表里确实有这个 id，就直连 `:3900` 用克隆音色；没开或音色没了，才回落到 `cloud.voices` 里**同一个音色**的云端复刻。没有云端备份就明确置灰，绝不借用别人的声音。
- 其余有 `cloud.voices` 映射的角色走硅基流动云端；人设没写 `voice.voice` 的用 `speech-backend.json` 的默认值。云端实测 0.3~1.8 秒返回 WAV，本地首次合成会触发 CUDA 冷启动（约 27 秒，超时给到 60 秒）。

VoiceStudio 对未知音色 id 会**静默回落默认声音并返回 200**，所以本地链路必须 GET `/v1/audio/voices` 核对 id 存在，光看端口通不通会「听起来像别人」。云端可用性则是真发一次极短合成验证（缓存 5 分钟），不是只看配置齐不齐。设置 →「语音服务状态」能看到每个角色当前走哪条、为什么可用/不可用。只有云端合成失败、且 QQ 的 `3910` 代理恰好在跑时，才最后兜底走代理（回落时传原文，让代理自己翻，避免翻两次）。全程只读 QQ 配置，不改 `llm.roles.tts`、不占 `3910`，QQ 完全不受影响。

**给新克隆的角色也配一份云端音色**：先用 VoiceStudio 的克隆音色合成一段 ≤30 秒参考音频（安达那份就是这么来的，`refs/adachi-ref.wav`，18 秒），再跑 `node scripts/sf-clone-voice.mjs --ref refs/xxx.wav --name xxx --text "参考音频里说的原话"`。**不要加 `--write`** —— 它会把返回的 uri 写进 `config/speech-backend.json` 的 `cloud.voice`，那是 QQ 侧的默认音色。把拿到的 `speech:xxx:...` 手工填进 `voice-proxy.json` 的 `cloud.voices.<本地音色id>`；要「本机优先、离线才用云端」再把 id 加进 `local.preferVoices`。

**动态评论**：每条说说下面可以评论，她会回一条。回复落成 `pending_comment_replies` 待办，由后台调度器认领生成、失败最多重试 3 次；请求断开或进程重启都不会丢，重启时卡在 `running` 的待办会重新入队。前端靠 `/api/pulse` 的 `maxCommentId` 增量发现新回复，不再靠「4.5 秒后拉一次」碰运气。用 `?expand=1` 可以直接展开所有评论区。

**气泡样式**：设置里四选一——经典（圆角带小尾巴）、圆润、方正、描边。存在 `settings.bubbleStyle`，只加 body class，不改 DOM。

## 主动消息

她会自己找你说话，不是只有你问她才答。后台调度器（`src/companion/scheduler.ts`）每 30 秒判一轮，判据照原项目 `scripts/proactive-dm.mjs` 抄：

- 每天在活跃时段里**随机挑一个时刻**，不是整点闹钟
- 每日上限 / 两条最小间隔 / 失败退避 30 分钟 / 当天失败 3 次熔断
- 你 45 分钟内还在说话，就把今天的目标时刻顺延，不插嘴
- 不在活跃时段（正常档 10:30–23:00）不发，避免深夜打扰
- 补了两条原项目没有的：**太久没聊才找你**；**上一条主动消息你还没回就不连发**
- 生成完再做一次二次复核，期间你发了消息就整条撤销（消息、日志、预览、未读一起回退），不留下「她自己接自己」

内容生成照原项目的短 prompt：1–2 句、禁「在吗 / 在干嘛 / 忙吗」这类寒暄套话、temperature 0.95、给足 1200 token 预算（推理模型给小了正文会是空的）。带记忆、最近聊天、时间、空闲时长，实测能自然接上之前聊过的细节。

设置 →「让她主动找你」：开关、四档活跃度（安静 / 正常 / 活跃 / 话多，对应原项目 `PROACTIVE_PRESETS`）、「现在让她说一句」手动触发，还能关掉自动补动态。状态落在 `settings.proactiveState:<角色id>`，`proactive_log` 记日志，重启不会重复发。

前端每 4 秒拉一次 `/api/pulse`，发现她主动发的消息就刷新列表、冒未读红点、弹一条提示。聊天里这条会标「她主动找你的」。常用调试接口：`GET /api/proactive/status`、`POST /api/proactive/trigger`、`POST /api/proactive/tick`。

## 桌面通知

窗口收进托盘以后，网页里那套提示就没人看得见了，所以由壳（`desktop/main.js` + `desktop/notifier.js`）自己轮询 `/api/pulse`（8 秒一次，`since` 增量，不触发云端探活），有新消息就弹系统通知：

- **只在你看不见的时候弹**：窗口关着、或者开着但被别的程序盖住。正盯着她那个会话时不弹，界面上已经冒出来了。
- **点通知直接进她那个会话**（`?chat=<id>`），同时把窗口调出来。
- 同一人连发合并成一条，正文后面标「还有 N 条」，不刷屏。
- 贴纸 / 语音 / 图片只显示 `[贴纸]` `[语音]` `[图片]`，不会把本地文件路径甩到系统通知里。
- 托盘提示变成「Companion · N 条未读」；从托盘点回来时，正开着的那个会话立刻算已读。
- 开关在设置 →「让她主动找你」里的**桌面通知**（`settings.notifyEnabled`，默认开）。改完一分钟内生效，不用重启。

开机第一次轮询只对齐游标，历史消息不会一股脑全弹一遍。排查问题用 `COMPANION_NOTIFY_DEBUG=1` 启壳，控制台会打每次轮询和每次弹窗。

判定逻辑抽在 `desktop/notifier.js`，不依赖 Electron，`npm run test:desktop-notify` 能直接跑（窗口在前台不弹、关了通知不弹、自己发的不弹、连发合并、预览占位、游标只对齐一次，这些都钉住了）。

---

## 常见问题

**她开口就是三段落小作文**
`speakingStyle` 太抽象，或者用了推理型模型（思维链吃掉了预算）。换个模型或把风格写具体。

**朗读是灰的 / 录音按钮变淡**
设置 →「语音服务状态」按角色列出当前链路。走云端复刻音色的角色标「不可用」，一般是 Key 失效、模型下线或 `cloud.voices` 里的复刻音色 id 过期；走本机克隆音色的角色标「不可用」，多半是**本地 VoiceStudio 没开**（开了就用克隆音色；没开但配了云端备份会自动回落），或音色列表里找不到人设写的 `voice.voice`。录音按钮变淡表示 ASR 转写不可用，但语音条仍然能发（只是没有转写文字）。

**读不到 QQ 的记忆**
设置里看「QQ 记忆同步状态」。常见原因是 `brain.db` 还没被 QQ 机器人创建过，或者 QQ 号填错了。

**她不主动找我**
先看设置里开关和档位是不是「安静」。默认正常档还要满足「距上次聊天 ≥ 3 小时」「不在 23:00–10:30」「你 45 分钟内没说话」「上一条主动消息已被回过」。想立刻验证链路就点「现在让她说一句」，或调成「话多」档。

**收在托盘里她说话了，我一点都不知道**
设置 →「让她主动找你」→ 勾上**桌面通知**。没勾的话只有托盘提示里的未读数会变，不会弹窗。Windows 上如果连系统通知都不出现，先看是不是被系统的「专注助手 / 勿扰」拦了；应用本身只需要 `app.setAppUserModelId`，不用装到开始菜单。

**端口被占用**
`COMPANION_PORT=3083 npm run companion`。

**想彻底重置**
关掉应用，删 `data/companion.db`，重开。

---

## 跟 QQagent 原项目对齐的部分

Companion 一开始是自己写的一套简化实现，后来照着 `src/pipeline/reply.ts`、`src/persona/manager.ts`、`src/memory/retriever.ts`、`src/memory/extractor.ts` 重做了几处：

| 能力 | 原项目做法 | Companion |
|---|---|---|
| Prompt 结构 | 人设 → 历史隔离 → 自我认知 → 安全规则 → 记忆 → 此刻 | 照搬（见 `src/companion/prompt.ts`） |
| 输出清理 | `cleanReply()` 去引号/前缀/markdown | 照抄到 `text.ts` |
| 检索分词 | `extractQueryTerms()` 中文 2 字切分 + 停用词 | 照抄，召回按命中比例 + 时间衰减 |
| 历史预算 | 按 token 预算从新到旧装，不是固定条数 | `fitHistory()`，预算 8000 token |
| 记忆抽取 | `FACT_SYSTEM_PROMPT`：第三人称、evidence、只收 explicit | 照搬核心约束 + 游标式增量抽取 |
| 主动消息判据 | `scripts/proactive-dm.mjs`：dayKey 重置、随机时刻、每日上限、失败退避 | `scheduler.ts` 照搬，另加空闲判据、不连发、二次复核 |
| 定时任务形态 | `ScheduledTasks.start()`：`setInterval` + `unref` + `running` 重入锁 + DB 状态机 | 30 秒 tick、重入锁、状态落 `settings` / `proactive_log` |
| 主动消息文案 | `generateMessage()`：短 prompt、反寒暄套话、temperature 0.95 | `ChatEngine.proactive()` 同款约束，另接记忆与空闲时长 |

`text.ts` 里的三个函数是从原项目复制的，不是 import —— 直接引入会把 OneBot 客户端和会话调度器一起拉进来。逻辑一致，改的时候两边要一起改。

### 为什么抽取要改成游标式

原来按「攒够 6 条抽一次」，用户聊三五句根本看不到记忆，会以为她记不住。现在是每轮对话结束后只处理上次之后的新消息，一轮就能沉淀。

---

## P1 / P2 补齐的能力

这一轮把原来只留在清单上的项目全做完了，做法依旧是照原项目的模块拆，不另起炉灶。左侧导航从三页变成五页：消息 / 联系人 / 空间 / **用量与健康** / **模型接入**。

### 长对话摘要压缩
照 `src/context/compressor.ts`：`src/companion/compressor.ts` 在每轮回复的后台收尾里判一次，攒够 `summaryTriggerMessages`（默认 24 条）或历史超 6000 token，就把 `keepRecent`（默认 8 条）之外的旧消息压成一段要点，落 `companion.db` 的 `summaries` 表；L1 满 8 条自动合并成 L2，最多 3 层。要点以「更早之前聊过的」进 system prompt，`fitHistory()` 的硬截断不再等于失忆。设置里可开关、改阈值、点「立即整理」；在「她记得关于你的事 → 对话摘要」里能看、能删、能全清。

### 完整情绪系统
照 `src/emotion/analyzer.ts`：`emotion.ts` 用中文词典做零延迟规则分析（效价 / 唤醒 / 支配 / 强度四维），**本轮 prompt 立刻生效**；`hybrid` 模式只在规则没把握时再让模型精修，异步写进 `emotion_state` 与 `emotion_history`（EMA 平滑，系数可配）。修掉了旧版「情绪永远滞后一轮」和「标签写着疲惫、效价还是正数」两处矛盾。语气调整按强度分档、再叠人设 YAML 的 `emotionModulation`；情绪也驱动自动补贴纸，但**不改主动发消息的闸门**（照原项目 `ProactiveSpeaker` 的设计）。聊天头部有情绪标记，点开看四维与强度曲线。

### 贴纸
`web/companion/stickers/` 自带 13 张素材与 `manifest.json`（从 QQ 侧复制了一份，之后两边互不影响）。composer 上的笑脸打开贴纸面板，可以「贴图并让她回话」或「只贴图」。模型也能主动发：prompt 末尾给了标签清单，输出 `[表情包:标签]` 会被 `extractStickerMarkers()` 从正文摘掉、单独落成一条图片消息；情绪强度到位时还会按 `shouldAutoSticker()` 的强度闸门 / 冷却 / 概率自动补一张。素材按 manifest 的 `file` 校验，防目录穿越。

### 用量与健康页
`llm_calls`（`ProviderManager.attachUsageStore` 自动落库）现在有了读取方：`usage.ts` 照 `src/server/usage-report.ts` 算今日 / 本月 / 近 7 天按模型与按环节、预算等级、调用突增，`buildHealth()` 照 `health.ts` 做六项加权检查。单价与预算放在独立的 `config/companion-usage.json`，不读 QQ 的 `config/usage.json`。

### 多模态深度
- **多图**：一次最多 3 张，前端可多选，消息存 `images_json`，气泡里并排显示。
- **结构化看图**：视觉模型输出 `{scene,text,meaning,uncertain}` JSON，图中文字显示在图片气泡下面；解析失败退回纯文本。
- **原图直送**：设置里打开且主对话模型声明 `supportsVision` 时，本轮 user 消息带 `ContentPart[]` 图片直接给主模型；否则自动退回「先描述再转文字」，不会硬塞导致报错。
- **引用消息**：气泡下「引用」挂一条预览，随下一条消息进 prompt 的独立段落。

### 模型接入面板（P2）
`config/companion-models.json` 存六个用途（chat / vision / emotion / facts / summary / asr）的供应商与模型，空 = 跟随 QQ 的 `app.yaml`。保存后用 `rebuildModels()` 重建 `ProviderManager`、`SpeechService` 与后台调度器，聊天立刻切到新模型；**只改 Companion 自己的配置副本，QQ 的 `app.yaml` / `providers.yaml` 一个字都不会动**。面板里能看当前值、手填模型名、点「测试主对话模型」真发一次请求。

### 新增配置与数据
| 路径 | 用途 |
|---|---|
| `config/companion-models.json` | Companion 专用模型覆盖（可改） |
| `config/companion-usage.json` | 单价与预算（可改） |
| `web/companion/stickers/` | 13 张素材 + manifest（可改） |
| `companion.db` 新增表 | `summaries` / `emotion_state` / `emotion_history` / `sticker_usage`（`extras.ts` 建） |
| `messages` 新增列 | `sticker_file` / `images_json` / `quote_text` / `summarized` |

所有新表都在 `companion.db`，删好友时会一起清掉；QQ 的 `brain.db` 仍然只读。
