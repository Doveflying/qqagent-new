/**
 * Companion 桌面壳
 *
 * 只做四件事：起后端、开窗口、驻留托盘、退出时收干净。
 * 后端是独立子进程（tsx 直接跑 TS），所以壳崩了不会带走数据，
 * 反过来后端重启也不用关窗口重开。
 *
 * 如果 3082 上已经有一个能响应的后端（比如你手动开过），就直接复用，不重复启动。
 */
const { app, BrowserWindow, Tray, Menu, shell, dialog, nativeImage, session, Notification } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

/**
 * 打包后是 GUI 子系统，console.log 不会出现在任何地方。
 * 启动异常（配置读不到、后端起不来、渲染失败）只写这个文件，排查全靠它。
 * 位置：%TEMP%\companion-boot.log
 */
const BOOT_LOG = path.join(os.tmpdir(), 'companion-boot.log');
function boot(msg) {
  try {
    fs.appendFileSync(BOOT_LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* 磁盘满了也不能因为写日志崩掉 */
  }
}
boot('boot start');
process.on('uncaughtException', (e) => boot(`UNCAUGHT ${e && e.stack ? e.stack : e}`));
process.on('unhandledRejection', (e) => boot(`UNHANDLED ${e && e.stack ? e.stack : e}`));

/**
 * 两个根，别混：
 *   RES  = 只读资源（dist / web 模板 / config 模板 / 图标）。打包后在 resources/app，
 *          开发时就是项目根。装在 Program Files 下时这里不可写。
 *   ROOT = 可写数据（data / runtime / logs / 用户改过的 config）。打包后是
 *          %APPDATA%/Companion，开发时等于 RES，老流程一行不变。
 *
 * 后端拿 QQ_AGENT_ROOT 定位这些路径（config/loader.ts 早就支持这个环境变量）。
 */
const PACKAGED = app.isPackaged;
const RES = PACKAGED ? path.join(process.resourcesPath, 'app') : path.join(__dirname, '..');
const ROOT = PACKAGED ? app.getPath('userData') : RES;
boot(`packaged=${PACKAGED} RES=${RES} ROOT=${ROOT} ver=${app.getVersion()} cwd=${process.cwd()}`);
const HOST = '127.0.0.1';
const PORT = Number(process.env.COMPANION_PORT || 3082);
const URL = `http://${HOST}:${PORT}/`;
const ICON = path.join(RES, 'qqagent-icon.ico');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

/**
 * 本机版包里带着「填好 Key 的 providers.local.yaml」。
 * 已有配置里某个供应商的 apiKey 是空的，就用包里的补上；已有 Key 一律不动。
 * 这样从旧版升级上来、或者设置页只填过一家，也不会出现「明明打包带了 Key 却提示没有」。
 */
function mergeProviderKeys(dst, src) {
  try {
    const yaml = require('yaml');
    const d = yaml.parse(fs.readFileSync(dst, 'utf8')) ?? {};
    const s = yaml.parse(fs.readFileSync(src, 'utf8')) ?? {};
    const dp = (d.providers ??= {});
    let changed = 0;
    for (const [key, v] of Object.entries(s.providers ?? {})) {
      const cur = (dp[key] ??= {});
      const curKey = String(cur.apiKey ?? '').trim();
      const srcKey = String(v.apiKey ?? '').trim();
      if (!curKey && srcKey) {
        cur.apiKey = srcKey;
        changed++;
      }
      if (!cur.baseURL && v.baseURL) cur.baseURL = v.baseURL;
      if (!cur.displayName && v.displayName) cur.displayName = v.displayName;
      if (!cur.protocol && v.protocol) cur.protocol = v.protocol;
    }
    if (changed) {
      fs.writeFileSync(dst, yaml.stringify(d), 'utf8');
      boot(`providers.local.yaml 补了 ${changed} 个 Key`);
    }
  } catch (e) {
    boot(`mergeProviderKeys FAILED ${e && e.message}`);
  }
}

/**
 * 首次运行（或换了版本）把只读资源释放到用户目录。
 *
 * web 整份覆盖：前端改了要生效，它没有用户数据。
 * config 只补缺：用户可能改过模型和设置，覆盖等于把人家的配置清了。
 * 种子库只在没有时放：以后升级不能把聊天记录冲掉。
 */
function syncUserFiles() {
  const stampFile = path.join(ROOT, '.build-version');
  let prev = '';
  try {
    prev = fs.readFileSync(stampFile, 'utf8').trim();
  } catch {
    /* 第一次运行 */
  }
  const cur = app.getVersion();

  if (prev !== cur) {
    const webSrc = path.join(RES, 'web');
    if (fs.existsSync(webSrc)) {
      fs.rmSync(path.join(ROOT, 'web'), { recursive: true, force: true });
      copyDir(webSrc, path.join(ROOT, 'web'));
    }
  }

  const cfgSrc = path.join(RES, 'config');
  const cfgDst = path.join(ROOT, 'config');
  fs.mkdirSync(cfgDst, { recursive: true });
  // 全部只补缺不覆盖：这些文件里可能有你填的 Key、改过的模型、语音后端地址
  const CONFIG_FILES = [
    'app.yaml',
    'providers.yaml',
    'providers.local.yaml',
    'companion-models.json',
    'roleplay.json',
    'speech-backend.json',
    'voice-proxy.json',
  ];
  for (const f of CONFIG_FILES) {
    const s = path.join(cfgSrc, f);
    const d = path.join(cfgDst, f);
    if (fs.existsSync(s) && !fs.existsSync(d)) fs.copyFileSync(s, d);
  }
  // 本机版包里的 Key 补进已有配置（只补空）
  const localSrc = path.join(cfgSrc, 'providers.local.yaml');
  const localDst = path.join(cfgDst, 'providers.local.yaml');
  if (fs.existsSync(localSrc) && fs.existsSync(localDst)) mergeProviderKeys(localDst, localSrc);
  for (const dir of ['personas', 'stickers']) {
    const s = path.join(cfgSrc, dir);
    const d = path.join(cfgDst, dir);
    if (fs.existsSync(s) && !fs.existsSync(d)) copyDir(s, d);
  }

  // --reset-data：把旧库（含 -wal / -shm）改名备份，再放新种子。
  // 三个文件必须一起移走：只换 .db 而留着旧的 -wal，打开就是 "database disk image is malformed"。
  const db = path.join(ROOT, 'data', 'companion.db');
  const RESET = process.argv.includes('--reset-data') || app.commandLine.hasSwitch('reset-data');
  if (RESET) {
    const ts = Date.now();
    for (const suffix of ['', '-wal', '-shm']) {
      const f = db + suffix;
      if (!fs.existsSync(f)) continue;
      try {
        fs.renameSync(f, `${f}.bak-${ts}`);
      } catch (e) {
        boot(`reset-data FAILED ${f} ${e && e.message}`);
      }
    }
    boot(`reset-data: 旧库已备份（*.bak-${ts}）`);
    // 配置也一并恢复成包里的本机版（Key、语音后端），否则重置了库还是没法朗读
    for (const f of ['providers.local.yaml', 'speech-backend.json', 'voice-proxy.json']) {
      const s = path.join(cfgSrc, f);
      if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgDst, f));
    }
  }

  // 种子库只在没有时放：升级不能把聊天记录冲掉
  if (!fs.existsSync(db)) {
    const seed = path.join(RES, 'seed', 'companion.db');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    if (fs.existsSync(seed)) fs.copyFileSync(seed, db);
  }

  fs.mkdirSync(path.join(ROOT, 'runtime', 'companion'), { recursive: true });
  fs.writeFileSync(stampFile, cur);
}

let win = null;
let tray = null;
let backend = null;
let quitting = false;

/** 探测后端是否已经就绪 */
async function isUp() {
  try {
    const ctrl = new AbortController();
    // 只探「进程活着没」：/api/state 首次会真发一次云端 TTS 探活，可能拖到几秒，
    // 用它判断启动会误判成没起来、甚至重复拉起后端。pulse 是纯查库，毫秒级。
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${URL}api/pulse?since=0`, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

function startBackend() {
  if (PACKAGED) {
    // 打包后没有 node_modules/.bin/tsx，也不能跑 .ts。
    // 用 Electron 自带的 node（ELECTRON_RUN_AS_NODE）跑 tsc 产物——同一个 node:sqlite，
    // 版本 24，和开发时一致，不需要额外装运行时。
    const entry = path.join(RES, 'dist', 'src', 'companion', 'server.js');
    backend = spawn(process.execPath, [entry], {
      cwd: ROOT,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        QQ_AGENT_ROOT: ROOT,
        COMPANION_PORT: String(PORT),
      },
      windowsHide: true,
    });
  } else {
    const tsx = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
    const cmd = fs.existsSync(tsx) ? tsx : 'npx';
    const args = fs.existsSync(tsx) ? [path.join('src', 'companion', 'server.ts')] : ['tsx', path.join('src', 'companion', 'server.ts')];

    backend = spawn(cmd, args, {
      cwd: ROOT,
      shell: process.platform === 'win32',
      env: { ...process.env, COMPANION_PORT: String(PORT) },
      windowsHide: true,
    });
  }

  const forward = (buf) => {
    const text = String(buf).trim();
    if (!text) return;
    // pino 的 JSON 行已经落盘到 logs/companion 了，boot 日志只留启动横幅和裸异常，
    // 否则没配 Key 时每 30 秒一轮 401，能把这个文件刷到几十兆
    if (PACKAGED && !text.startsWith('{')) boot(`[backend] ${text.slice(0, 800)}`);
    if (/error|失败|Error/i.test(text)) console.log('[backend]', text);
  };
  backend.stdout?.on('data', forward);
  backend.stderr?.on('data', forward);
  backend.on('error', (e) => boot(`backend spawn error: ${e && e.message}`));
  backend.on('exit', (code, signal) => {
    boot(`backend exit code=${code} signal=${signal}`);
    backend = null;
    if (!quitting && code !== 0) {
      dialog.showMessageBox({
        type: 'error',
        title: 'Companion',
        message: '后端进程退出了',
        detail: `退出码 ${code}。可以看 ${path.join(ROOT, 'logs', 'companion')} 下的日志，\n或者 ${BOOT_LOG}。`,
      });
    }
  });
}

async function ensureBackend(onProgress) {
  if (await isUp()) return true;
  startBackend();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isUp()) return true;
    onProgress?.(i);
  }
  return false;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 880,
    minHeight: 620,
    title: 'Companion',
    backgroundColor: '#f4f5f7',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });

  win.setMenuBarVisibility(false);
  win.loadURL(URL);

  // 外链一律走系统浏览器，别在应用里开新窗口
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: 'deny' };
  });

  // 关窗口只是收进托盘：她要能继续在后台跑，才谈得上主动找你
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (tray) tray.displayBalloon?.({ title: 'Companion', content: '还在后台跑着，点托盘图标回来' });
  });

  win.on('closed', () => {
    win = null;
  });
}

function createTray() {
  const icon = fs.existsSync(ICON) ? ICON : undefined;
  tray = new Tray(icon ? nativeImage.createFromPath(icon) : nativeImage.createEmpty());
  tray.setToolTip('Companion');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开', click: () => { win ? (win.show(), win.focus()) : createWindow(); } },
      { type: 'separator' },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
      },
      { label: '打开数据目录', click: () => shell.openPath(path.join(ROOT, 'data')) },
      { label: '查看日志', click: () => shell.openPath(path.join(ROOT, 'logs', 'companion')) },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } },
    ]),
  );
  tray.on('click', () => {
    if (!win) return createWindow();
    win.isVisible() ? win.hide() : (win.show(), win.focus());
  });
}

// ==================== 桌面通知 ====================
/**
 * 窗口收进托盘以后，只有壳知道她说了话。这里自己轮询 /api/pulse：
 * 增量比整份 state 轻得多，也不会触发云端探活。
 * 「弹不弹、弹什么」的判断在 notifier.js，那边能用假数据直接测。
 */
const { createNotifier } = require('./notifier');

// 通知这条链路不好现场看（要 Minimize 到托盘、等她主动说话），出问题时用
// COMPANION_NOTIFY_DEBUG=1 启壳，日志会打每次轮询和每次弹窗。
const NOTIFY_DEBUG = process.env.COMPANION_NOTIFY_DEBUG === '1';

let lastUnread = -1;
let notifier = null;

async function pulse(since) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${URL}api/pulse?since=${since}`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const data = await res.json();
    if (NOTIFY_DEBUG) {
      console.log(`[notify] pulse since=${since} max=${data.maxMessageId} new=${(data.newMessages || []).length} unread=${data.unreadTotal}`);
    }
    return data;
  } catch {
    return null;
  }
}

/** 通知开关跟应用设置走（设置页「桌面通知」），关掉就彻底不打扰 */
async function readNotifySetting() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(`${URL}api/settings`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return true;
    const s = await res.json();
    return (s.notifyEnabled ?? '1') === '1';
  } catch {
    return true; // 后端重启中，先按「开」处理
  }
}

function showWindow() {
  if (!win) createWindow();
  else {
    win.show();
    win.focus();
    win.flashFrame(false);
  }
  if (tray) tray.setToolTip('Companion');
}

function updateTrayUnread(total) {
  if (total === lastUnread) return;
  lastUnread = total;
  if (tray) tray.setToolTip(total > 0 ? `Companion · ${total} 条未读` : 'Companion');
}

function showMessageNotification({ title, body, characterId }) {
  if (NOTIFY_DEBUG) console.log(`[notify] 弹出 ${title}：${body}`);

  // 系统不支持 toast 时退回托盘气泡（老系统 / 精简版 Windows 会走到这里）
  if (!Notification.isSupported()) {
    if (tray) tray.displayBalloon({ title, content: body });
    return;
  }

  const n = new Notification({
    title,
    body,
    icon: fs.existsSync(ICON) ? ICON : undefined,
  });
  n.on('click', () => {
    showWindow();
    // 点通知直接落到她那个会话
    if (win && characterId) win.loadURL(`${URL}?chat=${encodeURIComponent(characterId)}`);
  });
  n.show();
  // 窗口开着但被别的程序盖住时，任务栏闪一下（Windows 上比通知更容易被注意到）
  if (win && win.isVisible() && !win.isFocused()) win.flashFrame(true);
}

function startNotifier() {
  notifier = createNotifier({
    pulse,
    readSetting: readNotifySetting,
    notify: showMessageNotification,
    isWindowFocused: () => !!(win && win.isFocused()),
    isWindowVisible: () => !!(win && win.isVisible()),
    onUnread: updateTrayUnread,
  });
  void notifier.start();
}

function stopNotifier() {
  if (notifier) notifier.stop();
  notifier = null;
}

// 单实例：第二次点图标就唤起已有窗口，不要开两个后端抢同一个库
if (!app.requestSingleInstanceLock()) {
  boot('single instance lock DENIED, quit');
  app.quit();
} else {
  boot('lock ok');
  app.on('second-instance', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });

  // Windows 上不设 AppUserModelID，系统通知会被吞掉（只在操作中心留个空格子）
  if (process.platform === 'win32') app.setAppUserModelId('com.qqagent.companion');

  app.whenReady().then(async () => {
    boot('app ready');
    // 打包版：先把 web / config / 种子库释放到用户目录，再起后端
    if (PACKAGED) {
      try {
        syncUserFiles();
        boot('user files released');
      } catch (e) {
        boot(`syncUserFiles FAILED ${e && e.stack ? e.stack : e}`);
      }
    }

    // 语音条要麦克风。Electron 默认会把 getUserMedia 拦下来，这里只对本地页面放行 media，
    // 通知是新加的（她主动找你时壳要弹系统通知），其余权限（定位、剪贴板…）一律不批。
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media' || permission === 'notifications');
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'notifications');

    createWindow();
    boot('window created');

    // 首次加载时后端可能还没起来，先给一个占位，就绪后刷新
    win.webContents.once('did-finish-load', async () => {
      if (await isUp()) return;
      boot('backend not up, starting');
      win.webContents.executeJavaScript(
        `document.body.innerHTML='<div style="font:14px system-ui;color:#5c6370;display:flex;height:100vh;align-items:center;justify-content:center">正在启动…</div>'`,
      );
      const ok = await ensureBackend();
      boot(`ensureBackend=${ok}`);
      if (ok) win.loadURL(URL);
      else win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<div style="font:14px system-ui;padding:40px">后端没有起来，日志在 %TEMP%\\companion-boot.log</div>')}`);
    });

    createTray();
    void startNotifier();

    // 回到窗口就把闪烁和托盘提示清掉，顺手对一次游标（免得回来后又补弹刚才那条）
    win.on('focus', () => {
      win.flashFrame(false);
      lastUnread = -1;
      void notifier?.tick();
    });

    app.on('activate', () => {
      if (!win) createWindow();
      else win.show();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    stopNotifier();
  });

  app.on('window-all-closed', () => {
    // 托盘常驻，不退出
  });

  app.on('quit', () => {
    if (backend) {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(backend.pid), '/f', '/t']);
        else backend.kill('SIGTERM');
      } catch {
        /* 已经没了就算了 */
      }
    }
  });
}
