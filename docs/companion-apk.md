# Android App（Companion 手机端）

    npm run build:apk          # 签名包 → release/Companion-<版本>.apk
    npm run build:apk:debug    # 调试包，不用签名，装起来快

## 它和「手机网页版」不是一回事

|  | 手机网页版（`/m`） | 这个 APK |
|---|---|---|
| 后端在哪 | 电脑上跑着，手机只是窗口 | **跑在手机里**（WebView 主线程） |
| 数据在哪 | 电脑的 `data/companion.db` | 手机的 App 私有目录 |
| 没电脑能用吗 | 不能 | 能，只要手机联网调模型 |
| 和电脑版数据 | 同一份 | **各用各的，互不影响** |

电脑版、手机 App 是两套独立的实例，角色人设一样（都从同一份 `config/personas` 打包），聊天记录各记各的。

## 它是怎么跑起来的

Electron 版可以拿 `process.execPath` 起一个真 Node 进程；Android 上没有 Node，所以整套后端被编译进
WebView 里跑：

```
index.html
  ├─ native-bridge.js     劫持 window.fetch，/api 和 /runtime 交给内存里的 Hono
  ├─ sql-wasm-browser.js  SQLite 编译成 WebAssembly
  └─ backend.js           Hono + 业务代码（esbuild 打包，node:fs / node:sqlite 全换成垫片）
```

`src/app/shims/` 里那些 `fs.ts` / `sqlite.ts` / `path.ts` 就是把 Node 的 API 垫在浏览器上：

- `node:fs` → 内存文件树 + `@capacitor/filesystem` 落盘（250ms 防抖批量写）
- `node:sqlite` → `sql.js`（WASM），每个事务后把整库写回文件
- `node:crypto` → `js-sha1` / `js-sha256` + WebCrypto
- `sharp` → 空实现（换头像时用 URL 直传，不本地压缩）

业务代码一行没改 —— `src/companion/*` 还是原来那套。

## 数据放在哪

App 私有目录 `/data/data/app.companion.chat/files/`（不需要存储权限，卸载即清）：

```
files/
├─ config/            首次启动从 assets 里的 bootstrap.json 铺出来
│  ├─ app.yaml
│  ├─ providers.local.yaml   服务商 + Key（已随包带上）
│  ├─ speech-backend.json    朗读走哪个模型
│  └─ voice-proxy.json       三个角色各自的复刻音色
├─ data/companion.db  SQLite（整库一个文件，含角色、聊天、记忆、动态）
└─ runtime/           头像、上传的图、语音条
```

想从电脑导一份记录过去：把 `%APPDATA%\Companion\data\companion.db` 推到上面那个路径（先杀进程），
再打开 App。

## 保活是怎么做的

QQ 那种「杀不掉」靠的是厂商白名单 + 常驻前台服务 + 推送通道。这里能照搬的部分都做了：

1. **前台服务** `KeepAliveService`：类型 `specialUse`，通知优先级 LOW、不响不震，通知栏一行「在陪着你」。
   它不干活，作用只是把进程钉在 `oom_adj` 的可见区间，WebView 里的定时器才不会被回收。
2. **电池白名单**：`我 → 电池白名单` 拉起系统对话框，加白后 Doze 不会把 15 分钟的定时器掐掉。
   首次启动会提示一次（只提示一次，记在 localStorage）。
3. **开机自启** `BootReceiver`：收到 `BOOT_COMPLETED` / 应用被覆盖安装后，直接把服务拉起来。
4. **后台继续轮询**：网页版在 `document.hidden` 时停 `pulse()`，App 里因为进程有服务撑着，
   继续每 4 秒轮询一次；发现新消息且屏幕关着，就走 `CompanionNative.notify()` 发系统通知。

没有做的：厂商推送（小米/华为/OPPO 的通道要各自申请，个人应用拿不到）、WorkManager
（15 分钟最短间隔，对「她主动找你」太慢，且拉不起被冻结的 WebView）。真机如果还是被杀，
设置里把「电池 → 无限制」也打开。

## 语音

- **朗读**：点气泡下面的「朗读」→ `POST /api/characters/:id/tts` → 拿回 WAV blob → `new Audio(url)`。
  用的是随包的 `speech-backend.json`（云端 CosyVoice2），三个角色各走各的复刻音色。
- **语音条**：输入框右边的麦克风。点一下开始录，再点一下结束 —— 录完直接 `POST /api/speech/transcribe`，
  转成文字发给角色，音频留在消息里可以点开听。
  首次启动会要 `RECORD_AUDIO`；Capacitor 的 `BridgeWebChromeClient` 负责把网页的
  `getUserMedia` 请求接到系统权限上，所以 `https://localhost` 里能拿到麦克风
  （手机网页版走 `http://192.168.x.x` 拿不到，这是浏览器的硬限制）。

## 签名

- 密钥库：`android/companion-release.jks`，口令在 `android/local-signing.properties`
  （两个都进了 `.gitignore`，别外发。换了密钥就没法覆盖安装，只能先卸载）
- 证书：`CN=Companion`，RSA 2048，有效期 10000 天
- 校验：`apksigner verify --print-certs release/Companion-2.3.0.apk`

只在自家机器上装，不需要 Play 上架，所以没做 AAB、也没接 Play App Signing。

## 换 Key / 换角色之后怎么更新

1. 改项目根目录的 `config/providers.local.yaml`（或 `config/personas/*.yaml`）
2. `npm run build:apk`
3. 覆盖安装（`adb install -r` 或直接点 APK）

`bootstrap.json` 只在**首次启动**铺一次，所以已经装过的手机不会被覆盖配置 —— 想强制刷一遍：
卸载重装，或在应用信息里「清除数据」。

## 已知限制

- **通知点开只是打开应用**，不会直接跳进那个会话（要做深链得加 intent extra + 前端 `#chat=` 解析）
- 没有自动更新，新版本要手动装
- 数据库是**整库读写**（sql.js 没有增量落盘），消息上万条以后每次保存会慢一点；
  真到那一天换 `@capacitor-community/sqlite` 原生插件即可，`sqlite.ts` 那层接口是照着它的签名写的
- 应用图标是自签的，部分 ROM 会提示「未知来源」，装之前要允许
