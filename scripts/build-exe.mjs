/**
 * 打成免安装的 exe 目录（不依赖 electron-builder，不需要联网拉 NSIS）。
 *
 * 产出：release/Companion/Companion.exe
 *   ├─ Companion.exe            复制自 electron.exe，改图标 + 版本信息
 *   └─ resources/app/           代码（只读）：dist 编译产物 + web + config + 种子库
 *
 * 为什么不用 asar：后端是 Electron 自带 node 起的**独立进程**，没有 asar 补丁，
 * 读不了 asar 里的文件。所以干脆不打 asar，让它读真实目录。
 *
 * 用户数据不在这里，在 %APPDATA%/Companion（由壳在首次启动时释放）。
 *
 * 默认带**本机配置**：providers.local.yaml（含 API Key）、语音后端配置、以及
 * make-seed --full 导出的整库（角色 + 聊天记录）。自己做来用，打开即本机状态。
 * 要发给别人：node scripts/make-seed.mjs && node scripts/build-exe.mjs --clean
 *
 * 用法：npm run build && node scripts/build-exe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve('.');
const NAME = 'Companion';
const OUT = path.join(ROOT, 'release', NAME);
const APP = path.join(OUT, 'resources', 'app');
const EDIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
/** 脱敏包：不带 local 覆盖（没有 API Key），业务配置也不带 */
const CLEAN = process.argv.includes('--clean');

const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

function copyDir(from, to, skip) {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(to, { recursive: true });
  let n = 0;
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name);
    if (skip && skip(s, e)) continue;
    const d = path.join(to, e.name);
    if (e.isDirectory()) n += copyDir(s, d, skip);
    else {
      fs.copyFileSync(s, d);
      n++;
    }
  }
  return n;
}

/** 生产依赖的物理路径（含扁平化后的传递依赖、sharp 的平台二进制） */
function prodPackages() {
  let out = '';
  try {
    out = execSync('npm ls --omit=dev --parseable --all', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    out = e.stdout || '';
  }
  const nm = path.join(ROOT, 'node_modules');
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((p) => p && p !== nm && p.startsWith(nm + path.sep));
}

// ---------- 0. 前置检查 ----------
if (!fs.existsSync(EDIST)) {
  console.error('找不到 electron，先执行 npm i -D electron');
  process.exit(1);
}
const ENTRY = path.join(ROOT, 'dist', 'src', 'companion', 'server.js');
if (!fs.existsSync(ENTRY)) {
  console.error('找不到 dist/src/companion/server.js，先执行 npm run build');
  process.exit(1);
}
if (!fs.existsSync(path.join(ROOT, 'seed', 'companion.db'))) {
  console.error('找不到 seed/companion.db，先执行 node scripts/make-seed.mjs');
  process.exit(1);
}

// ---------- 1. 清空 ----------
// 不用 rm -rf：几千个文件的递归删除会被安全策略拦，而且万一删到一半失败，
// 目录就半残。改名成 .old-<时间戳> 立刻完成，新目录重新建，旧目录留着可回滚
// （确认新版没问题后手动删掉 release\Companion.old-* 就行）。
if (fs.existsSync(OUT)) {
  const old = path.join(ROOT, 'release', `${NAME}.old-${Date.now()}`);
  // 某些环境（沙箱 / 杀毒）不让 node 直接 rename 目录，退回系统 mv/move
  try {
    fs.renameSync(OUT, old);
  } catch {
    if (process.platform === 'win32') execFileSync('cmd', ['/c', 'move', OUT, old], { stdio: 'pipe' });
    else execFileSync('mv', [OUT, old], { stdio: 'pipe' });
  }
  console.log(`旧目录改名：${old}`);
  const olds = fs
    .readdirSync(path.join(ROOT, 'release'))
    .filter((n) => n.startsWith(`${NAME}.old-`))
    .sort();
  if (olds.length > 2) console.log(`  注意：release 下有 ${olds.length} 个旧目录，可以手动清一下`);
}
fs.mkdirSync(OUT, { recursive: true });

// ---------- 2. Electron 运行时 ----------
console.log('复制 Electron 运行时…');
copyDir(EDIST, OUT, (_s, e) => e.isDirectory() && e.name === 'locales');
// 只留中英文语言包
const locales = path.join(EDIST, 'locales');
if (fs.existsSync(locales)) {
  fs.mkdirSync(path.join(OUT, 'locales'), { recursive: true });
  for (const f of ['zh-CN.pak', 'en-US.pak']) {
    const src = path.join(locales, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, 'locales', f));
  }
}
// 官方模板壳，留着会和我们的 app 打架
rm(path.join(OUT, 'resources', 'default_app.asar'));

// ---------- 3. 应用代码 ----------
console.log('组装 resources/app…');
fs.mkdirSync(APP, { recursive: true });

// 主进程是 CommonJS（require），dist 是 ESM —— 所以这里**不能**写 type:module。
// dist 自己带了一份 package.json 声明 type:module，各管各的。
fs.writeFileSync(
  path.join(APP, 'package.json'),
  JSON.stringify(
    {
      name: 'companion',
      productName: 'Companion',
      version: pkg.version,
      description: pkg.description,
      main: 'desktop/main.js',
    },
    null,
    2,
  ),
);

copyDir(path.join(ROOT, 'desktop'), path.join(APP, 'desktop'));
// 源码映射不进包，省体积
copyDir(path.join(ROOT, 'dist'), path.join(APP, 'dist'), (s) => s.endsWith('.map'));
copyDir(path.join(ROOT, 'web'), path.join(APP, 'web'), (s) => s.endsWith('.map'));
copyDir(path.join(ROOT, 'seed'), path.join(APP, 'seed'));
if (fs.existsSync(path.join(ROOT, 'qqagent-icon.ico'))) {
  fs.copyFileSync(path.join(ROOT, 'qqagent-icon.ico'), path.join(APP, 'qqagent-icon.ico'));
}

// ---------- 4. 配置（本机版连 local 覆盖一起带；clean 版只留模板） ----------
const cfgSrc = path.join(ROOT, 'config');
const cfgDst = path.join(APP, 'config');
fs.mkdirSync(cfgDst, { recursive: true });

// 基础配置：模板 + 模型清单 + 角色扮演总开关
for (const f of ['app.yaml', 'providers.yaml', 'companion-models.json', 'roleplay.json']) {
  const s = path.join(cfgSrc, f);
  if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgDst, f));
}
// 本机覆盖与语音链路：providers.local.yaml 带 Key，speech-backend/voice-proxy 决定朗读怎么走。
// 注意不带 app.local.yaml —— 那是 QQ 侧的目录白名单，进 Companion 会把媒体白名单替换成一堆
// 不存在的 C:/napcat 路径，发图和表情反而读不到。
if (!CLEAN) {
  for (const f of ['providers.local.yaml', 'speech-backend.json', 'voice-proxy.json']) {
    const s = path.join(cfgSrc, f);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgDst, f));
  }
}
for (const d of ['personas', 'stickers']) copyDir(path.join(cfgSrc, d), path.join(cfgDst, d));

// 首次运行的供应商模板：地址预置好、Key 留空。
// 用户打开就能在「模型接入」里只填一个 Key，不用再碰 yaml。
// 注意别把项目里的 providers.yaml 直接带进去——它是空的 {}，
// 而 app.yaml 的 defaultProvider 指向 deepseek，启动校验会直接报错退出。
// 本机版有 providers.local.yaml 兜底，但模板仍然写一份，保证地址是官方地址。
fs.writeFileSync(
  path.join(cfgDst, 'providers.yaml'),
  `# 供应商模板：地址已填，apiKey 留空。
# 在应用里「设置 → 模型接入」填 Key 会写到 providers.local.yaml，本文件不用改。
providers:
  deepseek:
    displayName: DeepSeek
    protocol: openai
    baseURL: https://api.deepseek.com/v1
    apiKey: ""
    models:
      - id: deepseek-chat
      - id: deepseek-reasoner
  zhipu:
    displayName: 智谱
    protocol: openai
    baseURL: https://open.bigmodel.cn/api/paas/v4
    apiKey: ""
    models:
      - id: glm-4.5
      - id: glm-4-flash
  siliconflow:
    displayName: 硅基流动
    protocol: openai
    baseURL: https://api.siliconflow.cn/v1
    apiKey: ""
    models:
      - id: deepseek-ai/DeepSeek-V3
`,
);

// 脱敏包才需要把模型名换成官方叫法（deepseek-flash 是某些中转站的叫法）。
// 本机版保持本机 app.yaml 原样，否则等于替你改了正在用的模型。
if (CLEAN) {
  const appYamlPath = path.join(cfgDst, 'app.yaml');
  if (fs.existsSync(appYamlPath)) {
    const y = fs.readFileSync(appYamlPath, 'utf8').replace('defaultModel: deepseek-flash', 'defaultModel: deepseek-chat');
    fs.writeFileSync(appYamlPath, y);
  }
}

// 兜底：脱敏包里绝不能有 local 覆盖文件（里面有 API Key），本机版则必须留着
for (const f of fs.readdirSync(cfgDst)) {
  if (CLEAN && f.endsWith('.local.yaml')) rm(path.join(cfgDst, f));
}

// ---------- 5. 生产依赖 ----------
console.log('复制生产依赖…');
const nmRoot = path.join(ROOT, 'node_modules');
const list = prodPackages();
for (const abs of list) {
  const rel = path.relative(nmRoot, abs);
  copyDir(abs, path.join(APP, 'node_modules', rel));
}
console.log(`  依赖 ${list.length} 个`);

// ---------- 6. 收尾 ----------
rm(path.join(OUT, 'resources', 'app', 'node_modules', '.package-lock.json'));

const exe = path.join(OUT, 'electron.exe');
const exeFile = path.join(OUT, `${NAME}.exe`);
if (fs.existsSync(exe)) fs.renameSync(exe, exeFile);

// ---------- 7. exe 的图标和属性 ----------
// 光换窗口图标不够：资源管理器/任务栏/发送到桌面看到的都是 PE 资源里的图标。
// rcedit 直接改 exe 资源，不需要 electron-builder 那套。
const ico = path.join(APP, 'qqagent-icon.ico');
const rcedit = path.join(ROOT, 'node_modules', 'rcedit', 'bin', process.arch === 'arm64' ? 'rcedit-arm64.exe' : 'rcedit-x64.exe');
if (fs.existsSync(ico) && fs.existsSync(rcedit) && fs.existsSync(exeFile)) {
  try {
    execFileSync(
      rcedit,
      [
        exeFile,
        '--set-icon', ico,
        '--set-file-version', pkg.version,
        '--set-product-version', pkg.version,
        '--set-version-string', 'ProductName', 'Companion',
        '--set-version-string', 'FileDescription', 'Companion · 独立 AI 好友',
        '--set-version-string', 'OriginalFilename', `${NAME}.exe`,
      ],
      { stdio: 'pipe' },
    );
    console.log('已写入 exe 图标与版本信息');
  } catch (e) {
    console.warn(`改 exe 图标失败（关掉正在运行的 Companion 再试）：${String(e.message).split('\n')[0]}`);
  }
} else if (!fs.existsSync(rcedit)) {
  console.warn('没装 rcedit，跳过 exe 图标（npm i -D rcedit）');
}

const sizeOf = (p) => {
  let total = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const s = path.join(p, e.name);
    total += e.isDirectory() ? sizeOf(s) : fs.statSync(s).size;
  }
  return total;
};
console.log(`\n完成：${exeFile}`);
console.log(`体积：${(sizeOf(OUT) / 1024 / 1024).toFixed(0)} MB`);
console.log(`模式：${CLEAN ? '脱敏（无 Key、无聊天记录）' : '本机全量（含 API Key 和聊天记录）'}`);
