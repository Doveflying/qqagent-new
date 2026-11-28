/**
 * Worker 的运行时补丁，必须是第一个 import。
 *
 * ESM 按依赖声明顺序执行，sql.js（emscripten 产物）在模块顶层就会摸 process/Buffer，
 * 晚一步设置就是 "process is not defined"，整个 Worker 加载失败、页面永远停在"正在载入"。
 */
import { Buffer } from 'buffer';

const g = globalThis as any;

g.Buffer = Buffer;
g.process = {
  env: {
    NODE_ENV: 'production',
    QQ_AGENT_ROOT: '/app',
    COMPANION_EMBEDDED: '1',
    TZ: 'Asia/Shanghai',
  },
  platform: 'android',
  arch: 'arm64',
  cwd: () => '/app',
  nextTick: (fn: (...a: any[]) => void, ...args: any[]) => queueMicrotask(() => fn(...args)),
  stdout: {
    write: (s: any) => {
      try {
        const t = String(s).replace(/\n$/, '');
        if (t) console.log(t);
      } catch {
        /* noop */
      }
      return true;
    },
    isTTY: false,
  },
  stderr: {
    write: (s: any) => {
      try {
        const t = String(s).replace(/\n$/, '');
        if (t) console.warn(t);
      } catch {
        /* noop */
      }
      return true;
    },
    isTTY: false,
  },
  on: () => g.process,
  once: () => g.process,
  off: () => g.process,
  exit: () => {},
  versions: { node: '22.0.0' },
  memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0 }),
};

/**
 * Node 的 setTimeout 返回 Timeout 对象，业务里有 `this.timer.unref()`（调度器不想拖住进程）。
 * 浏览器返回的是数字，这里包一层：既能 unref，也能被 clearTimeout 正确清掉
 * （Symbol.toPrimitive 让没经过 clearTimeout 包装的地方也能拿到原始 id）。
 */
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);

function wrapTimer(id: any): any {
  const t: any = {
    id,
    unref: () => t,
    ref: () => t,
    hasRef: () => true,
    refresh: () => t,
    [Symbol.toPrimitive]: () => id,
  };
  return t;
}

const unwrap = (t: any): any => (t && typeof t === 'object' && 'id' in t ? t.id : t);

(globalThis as any).setTimeout = (fn: any, ms?: number, ...args: any[]) => wrapTimer(nativeSetTimeout(fn, ms, ...args));
(globalThis as any).setInterval = (fn: any, ms?: number, ...args: any[]) => wrapTimer(nativeSetInterval(fn, ms, ...args));
(globalThis as any).clearTimeout = (t: any) => nativeClearTimeout(unwrap(t));
(globalThis as any).clearInterval = (t: any) => nativeClearInterval(unwrap(t));

export {};
