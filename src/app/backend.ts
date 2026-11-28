/**
 * App 内的后端入口（跑在 WebView 主线程，不是 Worker）。
 *
 * 为什么不在 Worker 里跑：sql.js 的 emscripten 初始化在 Worker 环境下会无声挂起，
 * 换 asm 版、内嵌 wasm 版、手动喂 wasmBinary 都试过，卡在 initSqlJs 不返回。
 * 主线程里用官方脚本加载方式（<script> 全局 initSqlJs）是稳的，代价是同步查询会占主线程，
 * 但单用户聊天这点量完全够，换来的是整条链路少一层 postMessage，流式响应直接可用。
 *
 * 打包成 IIFE，不 export（iife 不支持 export），通过 globalThis.__COMPANION_BOOT__ 暴露给桥。
 */
import './polyfills.js';
import { hydrate, setPersist } from './shims/fs.js';
import { setSqlJs } from './shims/sqlite.js';

const DIRS = [
  '/app',
  '/app/config',
  '/app/config/personas',
  '/app/config/stickers',
  '/app/data',
  '/app/runtime',
  '/app/runtime/companion',
  '/app/runtime/companion/avatars',
  '/app/logs',
  '/app/logs/companion',
  '/tmp',
];

let app: any = null;

async function boot(
  files: Array<{ path: string; b64: string }>,
  persist: (p: string, data: Uint8Array | null) => void,
): Promise<{ ok: true; files: number }> {
  setPersist(persist);
  const count = hydrate(files, DIRS);

  const initSqlJs = (globalThis as any).initSqlJs;
  if (!initSqlJs) throw new Error('sql.js 没加载（sql-wasm.js 未就绪）');

  const resp = await fetch('sql-wasm-browser.wasm');
  if (!resp.ok) throw new Error(`wasm 读取失败 HTTP ${resp.status}`);
  const wasmBinary = await resp.arrayBuffer();

  const SQL = await initSqlJs({ wasmBinary });
  setSqlJs(SQL);

  // 动态 import：server.ts 顶层就会读 config、开库、起调度器，
  // 必须等文件系统和 sql.js 都就绪之后再执行
  const mod: any = await import('../companion/server.js');
  app = mod.app;
  if (!app) throw new Error('后端没有导出 app');
  return { ok: true, files: count };
}

(globalThis as any).__COMPANION_BOOT__ = boot;
(globalThis as any).__COMPANION_APP__ = () => app;
