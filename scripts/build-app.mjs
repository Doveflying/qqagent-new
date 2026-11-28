/**
 * 构建手机 App 的 www 目录（Capacitor 的 webDir）。
 *
 *   node scripts/build-app.mjs
 *
 * 产出 app/www：
 *   index.html / app.js / style.css   复用 web/mobile 的那一套（手机界面）
 *   native-bridge.js                  劫持 fetch + 文件持久化（esbuild 打包，含 Capacitor 插件）
 *   app-worker.js                     后端整个打进 Worker（Hono + sql.js + 内存 fs）
 *   sql-wasm.wasm                     sql.js 的 wasm
 *   bootstrap.json                    首次启动要铺到 App 私有目录的 config + 种子库
 *   stickers/                         贴纸图片，直接由 WebView 加载
 */
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const ROOT = path.resolve('.');
const WWW = path.join(ROOT, 'app', 'www');
const SHIM = (name) => path.join(ROOT, 'src', 'app', 'shims', name);

const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

// ---------- 0. 前置 ----------
if (!fs.existsSync(path.join(ROOT, 'seed', 'companion.db'))) {
  console.error('找不到 seed/companion.db，先跑 node scripts/make-seed.mjs --full');
  process.exit(1);
}

rm(WWW);
fs.mkdirSync(WWW, { recursive: true });

// ---------- 1. 打包 Worker 里的后端 ----------
console.log('打包后端 Worker…');
const alias = {
  'node:fs': SHIM('fs.ts'),
  'node:fs/promises': SHIM('fs-promises.ts'),
  'node:path': SHIM('path.ts'),
  'node:crypto': SHIM('crypto.ts'),
  'node:os': SHIM('os.ts'),
  'node:sqlite': SHIM('sqlite.ts'),
  'node:stream': SHIM('stream.ts'),
  'node:module': SHIM('module.ts'),
  'node:url': SHIM('url.ts'),
  'node:net': SHIM('net.ts'),
  'node:timers/promises': SHIM('timers-promises.ts'),
  pino: SHIM('pino.ts'),
  '@hono/node-server': SHIM('node-server.ts'),
  sharp: SHIM('sharp.ts'),
};

await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'app', 'backend.ts')],
  outfile: path.join(WWW, 'backend.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome100'],
  alias,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
  legalComments: 'none',
});

// ---------- 2. 打包外壳桥 ----------
console.log('打包外壳桥…');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'app', 'bridge.ts')],
  outfile: path.join(WWW, 'native-bridge.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome100'],
  logLevel: 'warning',
  legalComments: 'none',
});

// ---------- 3. 前端页面 ----------
console.log('复制手机端页面…');
const MOBILE = path.join(ROOT, 'web', 'mobile');
for (const name of fs.readdirSync(MOBILE)) {
  if (name === 'sw.js') continue; // App 里不需要 service worker
  fs.cpSync(path.join(MOBILE, name), path.join(WWW, name), { recursive: true });
}

// 注入桥脚本（必须早于 app.js）
const indexPath = path.join(WWW, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
const stamp = Date.now().toString(36);
html = html.replace(
  '<script src="app.js"></script>',
  `<script src="native-bridge.js?v=${stamp}"></script>\n<script src="app.js?v=${stamp}"></script>`,
);
fs.writeFileSync(indexPath, html);

// ---------- 4. 贴纸与 wasm ----------
const stickerSrc = path.join(ROOT, 'web', 'companion', 'stickers');
if (fs.existsSync(stickerSrc)) {
  fs.cpSync(stickerSrc, path.join(WWW, 'stickers'), { recursive: true });
}
// sql.js 用 <script> 全局加载，不进 bundle（esbuild 打包后它在浏览器里初始化会挂住）。
// 必须用 browser 版：node 版里 require('fs') 在 WebView 里直接报 require is not defined。
for (const f of ['sql-wasm-browser.js', 'sql-wasm-browser.wasm']) {
  fs.copyFileSync(path.join(ROOT, 'node_modules', 'sql.js', 'dist', f), path.join(WWW, f));
}

// ---------- 5. 首次启动要铺的文件 ----------
console.log('生成 bootstrap.json…');
const cfg = path.join(ROOT, 'config');
const wanted = [
  'app.yaml',
  'providers.yaml',
  'providers.local.yaml',
  'companion-models.json',
  'speech-backend.json',
  'voice-proxy.json',
  'roleplay.json',
  'stickers/manifest.json',
];
const boot = [];
const push = (absPath, appPath) => {
  if (!fs.existsSync(absPath)) return;
  boot.push({ path: appPath, b64: fs.readFileSync(absPath).toString('base64') });
};
for (const f of wanted) push(path.join(cfg, f), `/app/config/${f}`);

const personasDir = path.join(cfg, 'personas');
if (fs.existsSync(personasDir)) {
  for (const name of fs.readdirSync(personasDir)) {
    if (name.endsWith('.yaml') || name.endsWith('.yml')) push(path.join(personasDir, name), `/app/config/personas/${name}`);
  }
}
push(path.join(ROOT, 'seed', 'companion.db'), '/app/data/companion.db');

// 贴纸：后端用 fs.existsSync 过滤清单里的条目，虚拟文件系统里没有就一条都不给。
// 图片本身走 www/stickers 静态目录，这里放进去只是让清单校验能过。
const stickerSrcDir = path.join(ROOT, 'web', 'companion', 'stickers');
if (fs.existsSync(stickerSrcDir)) {
  for (const name of fs.readdirSync(stickerSrcDir)) {
    const p = path.join(stickerSrcDir, name);
    if (!fs.statSync(p).isFile()) continue;
    push(p, `/app/web/companion/stickers/${name}`);
  }
}

fs.writeFileSync(path.join(WWW, 'bootstrap.json'), JSON.stringify(boot));
const totalMB = (fs.statSync(path.join(WWW, 'bootstrap.json')).size / 1024 / 1024).toFixed(1);
console.log(`  ${boot.length} 个文件，${totalMB} MB`);

// ---------- 6. 图标（Capacitor 的启动图标另外放 android res） ----------
for (const icon of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'favicon.png']) {
  const s = path.join(MOBILE, icon);
  if (fs.existsSync(s)) fs.copyFileSync(s, path.join(WWW, icon));
}

const size = (p) => {
  let n = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const full = path.join(p, e.name);
    n += e.isDirectory() ? size(full) : fs.statSync(full).size;
  }
  return n;
};
console.log(`\n完成：${WWW}`);
console.log(`体积：${(size(WWW) / 1024 / 1024).toFixed(1)} MB`);
