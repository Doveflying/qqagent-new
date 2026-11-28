/**
 * App 外壳桥（跑在页面主线程）
 *
 *   1. 首次启动把 assets 里的 bootstrap（config + 种子库）写进 App 私有目录
 *   2. 用 <script> 加载 sql.js 和后端 bundle（后端在主线程跑，见 backend.ts 的说明）
 *   3. 劫持 window.fetch，把 /api 和 /runtime 直接交给内存里的 Hono
 *
 * 为什么劫持 fetch 而不是改前端：前端有几百处 fetch('/api/...')，还有 SSE 流式解析，
 * 保持原样最省事，页面代码一行都不用动。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

/** 原生侧那几个方法（常驻 / 通知 / 电池白名单），见 CompanionNativePlugin.java */
const Native = registerPlugin<any>('CompanionNative');

const native = Capacitor.isNativePlatform();
const DIR = Directory.Data;
const ROOT = '/app';

type BootFile = { path: string; b64: string };

const memStore = new Map<string, string>(); // 浏览器调试时用，刷新即清空

const b64Of = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
};

const rel = (abs: string): string => abs.replace(/^\/app\/?/, '');

async function exists(p: string): Promise<boolean> {
  if (!native) return memStore.has(p);
  try {
    await Filesystem.stat({ path: rel(p), directory: DIR });
    return true;
  } catch {
    return false;
  }
}

async function write(p: string, b64: string): Promise<void> {
  if (!native) {
    memStore.set(p, b64);
    return;
  }
  await Filesystem.writeFile({ path: rel(p), data: b64, directory: DIR, recursive: true });
}

async function remove(p: string): Promise<void> {
  if (!native) {
    memStore.delete(p);
    return;
  }
  try {
    await Filesystem.deleteFile({ path: rel(p), directory: DIR });
  } catch {
    /* 本来就没有 */
  }
}

async function walk(dir: string, out: BootFile[]): Promise<void> {
  if (!native) return;
  const res = await Filesystem.readdir({ path: rel(dir), directory: DIR });
  for (const entry of res.files) {
    const full = `${dir}/${entry.name}`;
    if (entry.type === 'directory') {
      await walk(full, out);
      continue;
    }
    try {
      const r = await Filesystem.readFile({ path: rel(full), directory: DIR });
      out.push({ path: full, b64: String(r.data) });
    } catch {
      /* 单个文件坏了别拖垮启动 */
    }
  }
}

async function readAll(): Promise<BootFile[]> {
  if (!native) return [...memStore.entries()].map(([path, b64]) => ({ path, b64 }));
  const out: BootFile[] = [];
  await walk(ROOT, out);
  return out;
}

const writeQueue = new Map<string, string | null>();
let flushTimer: number | null = null;

function persist(path: string, data: Uint8Array | null): void {
  writeQueue.set(path, data ? b64Of(data.buffer as ArrayBuffer) : null);
  if (flushTimer !== null) return;
  flushTimer = window.setTimeout(async () => {
    flushTimer = null;
    const items = [...writeQueue.entries()];
    writeQueue.clear();
    for (const [p, b64] of items) {
      try {
        if (b64 === null) await remove(p);
        else await write(p, b64);
      } catch (e) {
        console.warn('[bridge] 写文件失败', p, e);
      }
    }
  }, 250);
}

function loadScript(src: string, asModule = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    if (asModule) s.type = 'module';
    s.src = src;
    s.async = false;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`加载失败：${src}`));
    document.head.appendChild(s);
  });
}

function showLoading(text: string): void {
  let el = document.getElementById('bridgeLoading');
  if (!el) {
    el = document.createElement('div');
    el.id = 'bridgeLoading';
    el.style.cssText =
      'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;' +
      'background:#f2f3f5;color:#888;font:14px/1.6 system-ui,-apple-system,sans-serif;white-space:pre-wrap;padding:24px;';
    (document.body || document.documentElement).appendChild(el);
  }
  el.textContent = text;
}

function hideLoading(): void {
  document.getElementById('bridgeLoading')?.remove();
}

function reportFatal(e: any): void {
  hideLoading();
  const el = document.createElement('div');
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;padding:20px;background:#fff;color:#333;font:12px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow:auto';
  el.textContent = `启动失败：\n\n${e?.stack || e?.message || e}`;
  document.body.appendChild(el);
}

let backendApp: any = null;

const ready = (async () => {
  showLoading('正在准备数据…');

  const hasConfig = native ? await exists(`${ROOT}/config/app.yaml`) : false;
  if (!hasConfig) {
    showLoading('首次启动，正在初始化…');
    const res = await fetch('bootstrap.json');
    const files = (await res.json()) as BootFile[];
    for (const f of files) {
      if (native) await write(f.path, f.b64);
      else memStore.set(f.path, f.b64);
    }
  }

  showLoading('正在载入…');
  const files = await readAll();

  await loadScript('sql-wasm-browser.js');
  await loadScript('backend.js', true);
  const boot = (globalThis as any).__COMPANION_BOOT__;
  if (typeof boot !== 'function') throw new Error('后端 bundle 没有注册 boot');
  const info = await boot(files, persist);
  backendApp = (globalThis as any).__COMPANION_APP__?.() ?? null;

  hideLoading();
  console.log('[bridge] 后端就绪，文件', info?.files ?? files.length);

  // 把原生能力挂到 window 上，前端用之前判断一下有没有（浏览器里调试时没有）
  if (native) {
    (window as any).CompanionNative = {
      notify: (title: string, body: string) => Native.notifyMessage({ title, body }).catch(() => {}),
      keepAlive: (enabled = true) => Native.keepAlive({ enabled }).catch(() => {}),
      batteryStatus: () => Native.batteryStatus().catch(() => null),
      requestIgnoreBattery: () => Native.requestIgnoreBattery().catch(() => {}),
    };
    void Native.keepAlive({ enabled: true }).catch(() => {});
  }

  // 切后台前把待写文件立刻落盘
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    const entries = [...writeQueue.entries()];
    writeQueue.clear();
    for (const [p, b64] of entries) void (b64 === null ? remove(p) : write(p, b64));
  });
})();

const realFetch = window.fetch.bind(window);
// 这几条前缀都由后端出：/api 接口、/runtime 头像壁纸、/voice 语音条、/uploads 上传图、/sticker 贴纸。
// 贴纸走 www 里的静态目录，所以不列进来。
const NEED_BACKEND = (p: string): boolean =>
  p.startsWith('/api/') || p.startsWith('/runtime/') || p.startsWith('/voice/') || p.startsWith('/uploads/');

window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const abs = new URL(raw, location.href);
  if (abs.origin !== location.origin || !NEED_BACKEND(abs.pathname)) return realFetch(input as any, init);
  await ready;
  return backendApp.fetch(new Request(abs.href, init as any));
};

void ready.catch(reportFatal);
