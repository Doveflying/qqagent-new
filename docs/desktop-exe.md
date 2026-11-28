# 打包成 exe（免安装）

    npm run build:exe            # 本机版：带你的 Key、角色和聊天记录
    npm run build:exe:clean      # 脱敏版：只带角色人设，给别人用

产出 `release/Companion/Companion.exe`，整个目录拷走就能用，不需要装 Node，也不需要 `node_modules`。

## 目录结构

```
release/Companion/
├─ Companion.exe             electron.exe 改名 + 换图标 + 写版本信息（rcedit）
├─ locales/                  只留 zh-CN / en-US
└─ resources/app/            代码，启动后只读
   ├─ desktop/               主进程（main.js / notifier.js）
   ├─ dist/                  tsc 编译产物（ESM）
   ├─ web/                   companion + mobile 两套前端
   ├─ config/                app.yaml / providers.yaml / personas / stickers
   │                         ＋本机版还会带 providers.local.yaml、speech-backend.json、voice-proxy.json
   ├─ seed/companion.db      本机版是整库（角色+聊天），脱敏版只有人设
   ├─ node_modules/          生产依赖（27 个，含 sharp 的平台二进制）
   └─ qqagent-icon.ico
```

## 数据放在哪

`%APPDATA%\Companion\`

```
├─ data/companion.db         聊天记录、动态、记忆
├─ config/                   首次启动从 resources 释放；用户改过的不会被覆盖
│  ├─ app.yaml
│  ├─ providers.yaml         预置了 3 个服务商的地址，apiKey 为空
│  ├─ providers.local.yaml   Key（本机版打包时就带着；之后在应用里改也写这里）
│  ├─ speech-backend.json    云端朗读用的模型和默认音色
│  └─ voice-proxy.json       音色映射、本地 VoiceStudio 地址、翻译开关
├─ runtime/                  头像、上传的图、语音
├─ logs/companion/           按天滚动的日志
└─ .build-version            换了版本就重新释放 web
```

想彻底重来：关掉托盘里的应用，删掉 `%APPDATA%\Companion`，再打开。

只想把库换成本次打包的种子（旧库自动改名备份，不删）：

    "release\Companion\Companion.exe" --reset-data

备份文件名是 `data\companion.db.bak-<时间戳>`。

## 为什么要拆成两个根

Electron 打包后 `resources/app` 在安装目录里，装到 `Program Files` 下就不可写。而后端要写 sqlite、头像、日志。所以：

- 代码从 `resources/app` 读（`COMPANION_ROOT` 之外的相对路径）
- 数据写到 `app.getPath('userData')`

后端通过 `QQ_AGENT_ROOT` 环境变量拿到数据根，`src/config/loader.ts` 本来就支持这个变量，所以业务代码一行没改。

## 后端怎么跑起来

没有 `node_modules/.bin/tsx`，也不能跑 `.ts`。壳用 **Electron 自带的 Node**（`ELECTRON_RUN_AS_NODE=1`，版本 24）直接跑 `dist/src/companion/server.js`。

好处是客户端不用另外装 Node，`node:sqlite` 版本和开发时一致（都是 Node 24 内置的那套）。

## 首次运行的配置

`providers.yaml` 预置了 DeepSeek / 智谱 / 硅基流动三个服务商，**地址已填、Key 为空**。

打开应用 → 左下角齿轮 → **模型接入** → 顶部「服务商密钥」→ 选服务商、填 Key → 「保存并测试」。保存后立即生效，不用重启。Key 只写进本机的 `config/providers.local.yaml`。

默认模型是 `deepseek-chat`（官方名）。用中转站的话，把模型名改成你自己的（`deepseek-flash` 这类名字官方不认）。

没填 Key 时后端不会启动主动消息调度——否则每 30 秒一次 401，日志会刷满。

## 打包时带什么、不带什么

默认（本机版）**带**：

- `config/providers.local.yaml`：你所有服务商的 Key，打开就能聊
- `config/speech-backend.json` + `voice-proxy.json`：朗读直接走你配好的云端复刻音色，三个角色各自的音色映射也在里面
- `seed/companion.db`：整库——角色、聊天记录、记忆、设置

默认**不带**：

- `config/app.local.yaml`（QQ 侧的目录白名单，进 Companion 会把媒体白名单替换成一堆不存在的 `C:/napcat` 路径）
- `data/brain.db`、`logs/`、`runtime/uploads/`
- `.map` 源码映射
- devDependencies（`pino-pretty` 因此不在包里，`logger.ts` 会探测不到就退回 JSON 输出）

`build:exe:clean`（脱敏版）额外去掉 `providers.local.yaml`、语音配置和聊天记录，Key 留空，模型名换成官方 `deepseek-chat`。要发给别人一定用这个，否则你的 Key 会跟着包一起走。

## 图标

`npm run icons` 会用 `refs/companion-icon-src.jpg` 生成全套：

- 根目录 `qqagent-icon.ico`（16–256 多尺寸）/ `qqagent-icon.png` → 窗口、托盘、exe
- `web/companion/favicon.png`、`apple-touch-icon.png`
- `web/mobile/icon-192/512/1024.png`、`icon-maskable-512.png`、`apple-touch-icon.png`、`favicon.png`

exe 的文件图标由 rcedit 写进 PE 资源；改图标时要先退干净 Companion，不然 exe 被占用会写失败（脚本会提示）。

## 已知限制

- **没有代码签名**。第一次运行 Windows 会弹 SmartScreen「已保护你的电脑」，点「更多信息 → 仍要运行」。要消掉得买证书。
- **体积 353 MB**，主要是 Electron 运行时。换成 Tauri 能压到 10 MB 以内，但后端是 Node，迁过去等于重写。
- **不自动更新**。换版本要重新拷整个目录，`%APPDATA%` 下的数据不动。
- 托盘常驻，关窗口不退出；要退干净点托盘右键 → 退出。

## 出问题看哪

1. `%TEMP%\companion-boot.log` —— 壳的启动步骤、后端启动横幅、裸异常。pino 的 JSON 行不往这里写（那些在 `logs/companion/`）。
2. `%APPDATA%\Companion\logs\companion\agent-<日期>.log`
3. 端口被占：壳会先探 3082，有现成的就复用；想强制自己起一个，设 `COMPANION_PORT` 换个端口。
