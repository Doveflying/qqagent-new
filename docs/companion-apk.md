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

## 签名与覆盖安装

手机能不能「点一下直接更新、不卸载」，只取决于三件事，缺一条系统就会丢一句「应用未安装」：

| 条件 | 本应用 |
|---|---|
| 包名一致 | `app.companion.chat` |
| versionCode 不小于已装的 | 每次构建保证递增，见下 |
| 签名证书一致 | SHA-256 `53286b6c…`，基线记在 `android/signing-baseline.json` |

- 密钥库：`android/companion-release.jks`，口令在 `android/local-signing.properties`，两者都进 `.gitignore`，别外发。
- **备份在 `~/.companion-keys/`**（项目和仓库之外）。这个 jks 丢了就永远没法再给已安装的手机更新，只能让所有人卸载重装 —— 它比代码值钱。
- 证书：`CN=Companion`，RSA 2048，有效期 10000 天。
- 签名方案只用 v2 + v3：`minSdk` 是 24，目标设备（Android 7.0 起）全部支持 v2；v1 只对 Android 6 及以下有意义，build-tools 36 的 apksigner 也已经不再产出 v1（实测显式开 `--v1-signing-enabled true` 也没用）。
- 校验：`apksigner verify -v --print-certs release/Companion-2.3.1.apk`

`npm run build:apk` 在打包前后会自动做四件事，任一不满足直接失败，不会让你把一个「装不上去」的包发到手机：

1. `versionCode` 若不大于 `release/` 里已有的包，自动提升（防止手误写成降级）；
2. 核对包名；
3. 核对签名指纹与 `signing-baseline.json`；
4. 核对 `versionName` 与 `package.json` 一致。

## 装新版本（不用卸载）

1. 把新 APK 传到手机（微信文件传输、数据线、网盘都行）；
2. 点开安装，系统显示的是「更新」而不是「安装」；
3. 聊天记录、人设、设置、已合成的语音都在。

只有三种情况真的需要先卸载：

- 换了密钥库（签名变了）；
- 改了 `applicationId`（变成另一个应用）；
- 手机上装的还是最早那个 **debug 包**（debug 签名和 release 不同）—— 这一次卸掉之后，以后就都能覆盖了。

`bootstrap.json` 只在**首次启动**铺一次，覆盖安装不会刷新配置。想强制刷一遍：清除应用数据再打开。

## 已知限制

- **通知点开只是打开应用**，不会直接跳进那个会话（要做深链得加 intent extra + 前端 `#chat=` 解析）
- 没有自动更新：新版本要自己把 APK 传到手机点安装（能覆盖，不用卸载）
- 数据库是**整库读写**（sql.js 没有增量落盘），消息上万条以后每次保存会慢一点；
  真到那一天换 `@capacitor-community/sqlite` 原生插件即可，`sqlite.ts` 那层接口是照着它的签名写的
- 应用图标是自签的，部分 ROM 会提示「未知来源」，装之前要允许
