/**
 * Companion 后端
 *
 * 独立进程、独立端口（默认 3082）、独立数据库（data/companion.db）。
 * 只借用 QQ 侧的模型配置（只读）和用户画像（只读）。
 *
 * 为什么用 SSE 而不是 WebSocket：
 * 单向流式就够用，fetch + ReadableStream 在前端更省事，
 * 也不用管 upgrade 握手和断线重连的状态机。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { loadConfig, resolveApiKey, PROJECT_ROOT } from '../config/loader.js';
import { initLogger, errorDetails } from '../core/logger.js';
import { ProviderManager } from '../llm/manager.js';
import { CompanionStore, COMPANION_DB_PATH, type Character, type Moment } from './store.js';
import { QqBridge, type QqPersonaBrief } from './bridge.js';
import { ChatEngine, type ChatDeps } from './chat.js';
import { generatePersona, type PersonaDraft } from './personaGen.js';
import { savePersonaToLibrary, draftToSystemPrompt } from './personaLib.js';
import { makeAvatar, defaultColorFor, initialOf, AVATAR_DIR } from './avatar.js';
import { SpeechService, audioType } from '../llm/speech.js';
import { PersonaSchema } from '../core/types.js';
import {
  loadCompanionTts, synthesizeCloud, synthesizeLocal, probeCloudTts,
  probeLocalVoices, ttsRouteFor,
  loadSpeechTranslate, prepareSpeechText,
  type CompanionTtsConfig, type LocalVoiceProbe, type TtsRoute,
} from './tts.js';
import { CompanionScheduler, PROACTIVE_LEVELS } from './scheduler.js';
import { composeMoment, type MomentDeps } from './moments.js';
import { CompanionExtras } from './extras.js';
import {
  loadCompanionModels, normalizeModelConfig, saveCompanionModels, applyModelOverrides,
  MODEL_CONFIG_PATH, MODEL_ROLES, ROLE_LABELS, ROLE_HINTS,
} from './modelConfig.js';
import { buildUsageReport, buildHealth } from './usage.js';
import { maybeSummarize, type CompressDeps } from './compressor.js';
import { stickerViews, loadStickers, findSticker } from './stickers.js';
import { emotionColor } from './emotion.js';

const WEB_DIR = path.join(PROJECT_ROOT, 'web', 'companion');
const MOBILE_DIR = path.join(PROJECT_ROOT, 'web', 'mobile');
const UPLOAD_DIR = path.join(PROJECT_ROOT, 'runtime', 'companion', 'uploads');
const PORT = Number(process.env.COMPANION_PORT ?? 3082);
const HOST = process.env.COMPANION_HOST ?? '127.0.0.1';
/**
 * 跑在手机 App 的 Worker 里：没有端口、没有静态目录（页面本身就是原生 assets），
 * 由 src/app/worker.ts 直接调 app.fetch。这里把监听和文件路由关掉即可，
 * 业务逻辑一行不用改。
 */
const EMBEDDED = process.env.COMPANION_EMBEDDED === '1';

// 手机端要连过来，后端就得监听 0.0.0.0；一旦不是只听本机，就必须带访问码，
// 否则同一个 Wi-Fi 下谁都能翻聊天记录。本机访问永远免验，桌面端不受影响。
const LAN_MODE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const TOKEN_PATH = path.join(PROJECT_ROOT, 'runtime', 'companion', 'mobile-token.txt');

function loadMobileToken(): string {
  if (!LAN_MODE) return '';
  if (process.env.COMPANION_TOKEN) return process.env.COMPANION_TOKEN;
  try {
    const t = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (t.length >= 6) return t;
  } catch {
    /* 第一次跑，下面生成 */
  }
  const t = crypto.randomBytes(4).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, t, 'utf8');
  return t;
}

const MOBILE_TOKEN = loadMobileToken();

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

// ==================== 启动装配 ====================

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (e) {
  console.error('读取 QQagent 配置失败，Companion 无法确定用哪个模型：', (e as Error).message);
  process.exit(1);
}

const log = initLogger({
  level: process.env.COMPANION_LOG_LEVEL ?? 'info',
  pretty: true,
  logDir: path.join(PROJECT_ROOT, 'logs', 'companion'),
});

const store = new CompanionStore();
const bridge = new QqBridge();
const extras = new CompanionExtras(store.db);

/**
 * 模型配置：把 config/companion-models.json 的覆盖叠到 QQ 的 llm 配置副本上。
 * 只改副本，QQ 的 app.yaml / providers.yaml 一个字都不动；面板保存时重建
 * ProviderManager 与调度器，聊天链路立刻切到新模型。
 */
let effectiveLlm = applyModelOverrides(config.app.llm, loadCompanionModels());
let pm = new ProviderManager(config.providers, log, 32768, effectiveLlm);
// 用量单独记在 companion.db 的 llm_calls 里，和 QQ 的 brain.db 互不影响
pm.attachUsageStore(store.db);

/** 默认「我是谁」：取 QQ 侧的管理员号，省得再填一次 */
const defaultQqId = String(config.app.trigger?.admins?.[0] ?? '');

function setting(key: string, fallback = ''): string {
  return store.getSetting(key, fallback) || fallback;
}

function myQqId(): number {
  const raw = setting('myQqId', defaultQqId);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function myName(): string {
  const explicit = setting('myName');
  if (explicit) return explicit;
  const profile = bridge.getProfile(myQqId());
  return profile.nickname || '你';
}

function avatarApi() {
  const provider = setting('avatarProvider');
  const model = setting('avatarModel');
  if (!provider || !model) return undefined;
  const p = pm.getProvider(provider);
  if (!p) return undefined;
  return { baseURL: p.baseURL, apiKey: resolveApiKey(p), model, headers: p.headers };
}

function chatDeps(): ChatDeps {
  return {
    pm,
    store,
    extras,
    bridge,
    log,
    llmCfg: effectiveLlm,
    fallback: effectiveLlm.fallback,
    myQqId: myQqId(),
    myName: myName(),
  };
}

const engine = { current: new ChatEngine(chatDeps()) };
function refreshEngine(): void {
  engine.current = new ChatEngine(chatDeps());
}

let speech = new SpeechService(config.app, pm, log);

/**
 * Companion 的朗读按角色分两条链路，都不经过 QQ 的 3910 本地语音代理：
 *   有云端复刻音色 → 硅基流动 CosyVoice；
 *   只有本机克隆音色 → 直连 VoiceStudio :3900。
 * 只读 QQ 侧现成的供应商 Key / 音色映射 / VoiceStudio 地址，不改动 QQ 任何状态。
 */
const ttsCloud: CompanionTtsConfig = loadCompanionTts(config.providers);
/** 朗读前的翻译（照 voice-boost.mjs 的 toTargetLanguage）：聊天中文，朗读按配置走日语 */
const ttsTranslate = loadSpeechTranslate(config.providers);

const momentDeps: MomentDeps = {
  store,
  pm,
  bridge,
  log,
  fallback: effectiveLlm.fallback,
  myQqId: () => myQqId(),
};

let scheduler = new CompanionScheduler({
  ...momentDeps,
  engine: () => engine.current,
  myName: () => myName(),
  setting: (k, f) => setting(k, f),
  setSetting: (k, v) => store.setSetting(k, v),
});

/**
 * 模型面板保存后热切换。
 * ProviderManager / SpeechService 都把 llmCfg 或 pm 存成引用，必须重建；
 * 调度器构造时展开过 momentDeps，也重建一份并接回原来的运行状态。
 * 全程只动 Companion 自己的对象，QQ 进程与配置文件完全不受影响。
 */
function rebuildModels(): void {
  effectiveLlm = applyModelOverrides(config.app.llm, loadCompanionModels());
  pm = new ProviderManager(config.providers, log, 32768, effectiveLlm);
  pm.attachUsageStore(store.db);
  speech = new SpeechService(config.app, pm, log);
  momentDeps.pm = pm;
  momentDeps.fallback = effectiveLlm.fallback;
  const wasRunning = scheduler.status().running;
  scheduler.stop();
  scheduler = new CompanionScheduler({
    ...momentDeps,
    engine: () => engine.current,
    myName: () => myName(),
    setting: (k, f) => setting(k, f),
    setSetting: (k, v) => store.setSetting(k, v),
  });
  if (wasRunning) scheduler.start();
  refreshEngine();
}

/** 角色当前情绪，给会话列表 / 聊天气泡上的小标记用 */
function emotionBrief(characterId: string) {
  const st = extras.getEmotionState(characterId);
  if (!st) return null;
  return {
    label: st.label,
    intensity: st.intensity,
    valence: st.valence,
    arousal: st.arousal,
    dominance: st.dominance,
    samples: st.samples,
    updatedAt: st.updatedAt,
    color: emotionColor(st.label),
  };
}

// ==================== 语音能力探活 ====================

interface Capability {
  configured: boolean;
  /** true=本地服务连得上，false=本地服务没起，null=远程供应商（不做探活） */
  reachable: boolean | null;
  reason: string;
  endpoint: string;
}
interface SpeechProbe {
  tts: Capability;
  asr: Capability;
  vision: Capability;
  checkedAt: number;
}

const PROBE_TTL = 30_000;
let probeCache: { at: number; value: SpeechProbe } | null = null;

function isLocalHost(host: string): boolean {
  return /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1)$/i.test(host);
}

/** 只测 TCP 能不能连上：本地语音代理没起时，发一次真实请求要等十几秒才报错 */
function probeTcp(baseURL: string, timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(baseURL);
    } catch {
      resolve(false);
      return;
    }
    const host = u.hostname === '0.0.0.0' ? '127.0.0.1' : u.hostname;
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * TTS 和 ASR/Vision 不是一回事：
 *   ASR / Vision 直接看 llm.roles 配的供应商（ASR 是硅基流动 SenseVoice，远程）。
 *   TTS 的 llm.roles.tts 指向 QQ 的 3910 本地语音代理，Companion 不走那条 ——
 *   按角色走「云端复刻音色 / 本机 VoiceStudio 克隆音色」，翻译自己做。
 * 所以 TTS 单独判：云端真发一次极短文本，本机则核对音色列表，都不是配置级假阳性。
 */
const TTS_PROBE_TTL = 5 * 60_000;
let ttsProbeCache: { at: number; value: Capability } | null = null;

async function ttsCapability(force = false): Promise<Capability> {
  if (!force && ttsProbeCache && Date.now() - ttsProbeCache.at < TTS_PROBE_TTL) return ttsProbeCache.value;
  if (!ttsCloud.enabled) {
    return { configured: false, reachable: false, reason: ttsCloud.reason, endpoint: '' };
  }
  const result = await probeCloudTts(ttsCloud);
  const value: Capability = {
    configured: true,
    reachable: result.ok,
    reason: result.ok
      ? `硅基流动 ${ttsCloud.model} 云端直连 · 实测合成成功（${result.reason}）`
      : `云端 TTS 实测失败：${result.reason}`,
    endpoint: ttsCloud.host,
  };
  ttsProbeCache = { at: Date.now(), value };
  return value;
}

/** ASR / Vision：本地服务做 TCP 探活，远程供应商如实标注"已配置（未探活）" */
async function capability(kind: 'asr' | 'vision'): Promise<Capability> {
  const role = pm.resolveRole(kind);
  const speechCfg = (config.app.speech ?? {}) as Record<string, { enabled?: boolean } | undefined>;
  const enabled = kind === 'vision' ? true : Boolean(speechCfg[kind]?.enabled);
  const configured = Boolean(enabled && role.provider && (kind === 'vision' || role.model));
  if (!configured) {
    return {
      configured: false,
      reachable: false,
      reason: !role.provider || !role.model
        ? `没有配置 ${kind.toUpperCase()} 供应商 / 模型`
        : `${kind.toUpperCase()} 在配置里是关闭的`,
      endpoint: '',
    };
  }
  const p = pm.getProvider(role.provider!);
  let u: URL;
  try {
    u = new URL(p?.baseURL ?? '');
  } catch {
    return { configured: true, reachable: false, reason: '供应商地址不是合法 URL', endpoint: '' };
  }
  if (!isLocalHost(u.hostname)) {
    return { configured: true, reachable: null, reason: '远程供应商，未做本地探活', endpoint: u.host };
  }
  const ok = await probeTcp(u.toString());
  return {
    configured: true,
    reachable: ok,
    reason: ok ? '本地服务可达' : `本地服务 ${u.host} 连不上（语音代理没启动？）`,
    endpoint: u.host,
  };
}

async function speechProbe(force = false): Promise<SpeechProbe> {
  if (!force && probeCache && Date.now() - probeCache.at < PROBE_TTL) return probeCache.value;
  const [tts, asr, vision] = await Promise.all([
    ttsCapability(force), capability('asr'), capability('vision'),
  ]);
  const value: SpeechProbe = { tts, asr, vision, checkedAt: Date.now() };
  probeCache = { at: Date.now(), value };
  return value;
}

/** 前端拿到的布尔值：配置齐了、且本地服务确实连得上（远程的算可用） */
function capReady(c: Capability): boolean {
  return c.configured && c.reachable !== false;
}

/** 本地 VoiceStudio 音色列表探活：只 GET 列表，缓存 30 秒，不拖慢 /api/state */
const LOCAL_VOICE_TTL = 30_000;
let localVoiceCache: { at: number; value: LocalVoiceProbe } | null = null;

async function localVoices(force = false): Promise<LocalVoiceProbe> {
  if (!force && localVoiceCache && Date.now() - localVoiceCache.at < LOCAL_VOICE_TTL) {
    return localVoiceCache.value;
  }
  const value = await probeLocalVoices(ttsCloud);
  localVoiceCache = { at: Date.now(), value };
  return value;
}

function ttsRoute(c: Character, cloudReady: boolean, lp: LocalVoiceProbe): TtsRoute {
  return ttsRouteFor(ttsCloud, c.sourcePersonaId, c.id, cloudReady, lp);
}

// ==================== 工具 ====================

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

function fileResponse(p: string): Response {
  try {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return new Response('Not Found', { status: 404 });
    const buf = fs.readFileSync(p);
    return new Response(buf, {
      headers: { 'Content-Type': MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' },
    });
  } catch {
    return new Response('Not Found', { status: 404 });
  }
}

/** 把角色转成前端要的形状（去掉内部字段，补上首字与配色） */
function forClient(c: Character) {
  return {
    ...c,
    initial: initialOf(c.name),
    color: c.avatarColor || defaultColorFor(c.name),
    // 资料卡要展示"她记得多少、聊过多少"，省得再发一次请求
    memoryCount: store.countMemories(c.id),
    messageCount: store.countMessages(c.id),
  };
}

/**
 * 判据不是字数：大肥鱼 811 字但只有 4 组示例，说明是通用写法。
 * 下过功夫的人设会反复调示例对话（志绪理、有咲都是 12 组）。
 * 前端「添加全部精品」和后端批量添加必须用同一个判据，否则按钮说精品、实际把模板也塞进来。
 */
function isTemplatePersona(p: QqPersonaBrief): boolean {
  return p.examples.length < 8 && p.systemPrompt.length < 1500;
}

/**
 * 人设库里的角色 → Companion 角色。
 *
 * 人设库（config/personas/*.yaml）已经在 QQ 那边调过，systemPrompt 直接沿用，
 * 不再让模型重写一遍 —— 那只会把调好的语气洗掉。
 * 情绪调制表和示例对话也一起带过来：那才是"像不像"的关键。
 */
function characterFromPersona(p: QqPersonaBrief): Character {
  const desc = p.description.replace(/\s+/g, ' ').trim();
  return store.createCharacter({
    name: p.name,
    signature: desc.slice(0, 60),
    rawSystemPrompt: p.systemPrompt,
    temperature: p.temperature,
    examples: p.examples.slice(0, 8),
    avatarType: p.emoji ? 'emoji' : 'auto',
    avatarValue: p.emoji,
    avatarColor: defaultColorFor(p.name),
    sourcePersonaId: p.id,
    emotionModulation: p.emotionModulation,
    maxTokens: p.maxTokens || 0,
    shareQqMemory: true,
  });
}

// ==================== 路由 ====================

const app = new Hono();

app.onError((err, c) => {
  log.error({ ...errorDetails(err), path: c.req.path }, 'companion 请求失败');
  return c.json({ error: (err as Error).message }, 500);
});

// ---------- 局域网访问码 ----------

/** @hono/node-server 把原始 req/res 挂在 c.env 上，用它拿真实来源地址（Host 头可以伪造） */
function remoteAddress(c: { env?: unknown }): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? '';
}

const NEED_TOKEN_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>需要访问码</title>
<style>html,body{height:100%;margin:0;font:15px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
background:#f4f5f7;color:#1a1c1f;display:flex;align-items:center;justify-content:center}
.box{width:min(86vw,360px);background:#fff;border-radius:14px;padding:22px 20px 18px;box-shadow:0 6px 24px rgba(0,0,0,.06)}
h1{font-size:17px;margin:0 0 6px}p{color:#5c6370;font-size:13px;line-height:1.6;margin:0 0 14px}
input{width:100%;box-sizing:border-box;height:42px;border:1px solid #e6e8eb;border-radius:10px;padding:0 12px;font-size:16px}
button{width:100%;height:42px;margin-top:10px;border:none;border-radius:10px;background:#12b7f5;color:#fff;font-size:15px}
</style></head><body><form class="box" method="get" action="/m/">
<h1>Companion</h1><p>手机端要用访问码进门。码在电脑上的 <code>启动手机版.cmd</code> 窗口里，或者
<code>runtime/companion/mobile-token.txt</code>。</p>
<input name="t" inputmode="latin" autocomplete="off" placeholder="访问码" autofocus />
<button>进入</button></form></body></html>`;

const isLocalAddress = (addr: string) => addr === '127.0.0.1' || addr === '::1' || addr.endsWith('127.0.0.1');

function readCookie(header: string | undefined, name: string): string {
  return (
    (header ?? '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? ''
  );
}

app.use('*', async (c, next) => {
  if (!MOBILE_TOKEN) return next();
  if (isLocalAddress(remoteAddress(c))) return next(); // 电脑上访问不用码

  const url = new URL(c.req.url);
  // 图标、manifest、sw 不涉及数据，放行：浏览器会在「带码跳转」的那一次请求里就并发拉它们，
  // 这时 cookie 还没种上，卡住会导致 PWA 装不成、图标缺失
  if (/^\/m\/(manifest\.webmanifest|(?:icon-[\w-]+|apple-touch-icon|favicon)\.png|sw\.js)$/.test(url.pathname)) return next();

  const given = url.searchParams.get('t') ?? '';
  const cookie = readCookie(c.req.header('cookie'), 'cmp');

  if (given && given === MOBILE_TOKEN) {
    const setCookie = `cmp=${MOBILE_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
    // 换成 cookie 之后把地址栏里的码去掉，免得收藏/分享时带出去
    if (url.pathname === '/m' || url.pathname.startsWith('/m/')) {
      const keep = [...url.searchParams.entries()].filter(([k]) => k !== 't');
      const loc = `/m/${keep.length ? `?${new URLSearchParams(keep)}` : ''}`;
      return new Response(null, { status: 302, headers: { Location: loc, 'Set-Cookie': setCookie } });
    }
    c.header('Set-Cookie', setCookie);
    return next();
  }

  if (cookie === MOBILE_TOKEN) return next();

  if (url.pathname.startsWith('/api/')) return c.json({ error: '需要访问码', code: 'NEED_TOKEN' }, 401);
  return c.html(NEED_TOKEN_HTML, 401);
});

app.get('/api/state', async (c) => {
  const qqId = myQqId();
  const profile = qqId ? bridge.getProfile(qqId) : null;
  const role = pm.resolveRole('chat');
  const probe = await speechProbe();
  const lp = await localVoices();
  const cloudReady = capReady(probe.tts);
  return c.json({
    // 每个角色带自己的朗读路由与当前情绪，前端按角色决定朗读按钮与氛围标记
    characters: store.listCharacters().map((ch) => ({
      ...forClient(ch),
      tts: ttsRoute(ch, cloudReady, lp),
      emotion: emotionBrief(ch.id),
    })),
    settings: { ...store.allSettings(), myQqId: String(qqId), myName: myName() },
    me: { qqId, name: myName() },
    qq: {
      health: bridge.health(),
      profile: profile
        ? {
            available: profile.available,
            reason: profile.reason,
            nickname: profile.nickname,
            facts: profile.facts.length,
            updatedAt: profile.readAt,
            sample: profile.facts.slice(0, 5).map((f) => f.content),
          }
        : null,
    },
    model: { provider: role.provider, model: role.model, ready: Boolean(role.provider) },
    // 云端 TTS 真发一次合成验证；本地 VoiceStudio 用音色列表验证，都不是配置级假阳性
    speech: {
      tts: cloudReady || lp.reachable,
      asr: capReady(probe.asr),
      vision: capReady(probe.vision),
    },
    speechDetail: probe,
    localVoices: {
      reachable: lp.reachable,
      reason: lp.reason,
      voiceCount: lp.voices.length,
      voices: lp.voices.filter((v) => !v.type.includes('alias')).map((v) => ({ id: v.id, name: v.name })),
    },
    proactive: {
      enabled: setting('proactiveEnabled', '1') === '1',
      level: setting('proactiveLevel', 'normal'),
      levels: Object.entries(PROACTIVE_LEVELS).map(([key, v]) => ({ key, ...v })),
    },
    avatarReady: Boolean(avatarApi()),
    providers: pm.listProviders().map((p) => ({ key: p.key, displayName: p.config.displayName || p.key, hasKey: p.hasKey })),
    features: {
      summary: setting('summaryEnabled', '1') === '1',
      emotion: setting('emotionEnabled', '1') === '1',
      sticker: setting('stickerEnabled', '1') === '1',
      visionDirect: setting('visionDirect', '0') === '1',
      stickerCount: loadStickers().length,
      modelPanel: true,
      usage: true,
    },
  });
});

/** 详细探活：设置页里显示"朗读到底走哪条链路、为什么可用/不可用" */
app.get('/api/speech/status', async (c) => {
  const force = c.req.query('force') === '1';
  const probe = await speechProbe(force);
  const lp = await localVoices(force);
  const cloudReady = capReady(probe.tts);
  return c.json({
    ...probe,
    ready: { tts: cloudReady || lp.reachable, asr: capReady(probe.asr), vision: capReady(probe.vision) },
    service: speech.status(),
    localVoices: {
      reachable: lp.reachable,
      reason: lp.reason,
      base: ttsCloud.localBase,
      voiceCount: lp.voices.length,
      voices: lp.voices.filter((v) => !v.type.includes('alias')).map((v) => ({ id: v.id, name: v.name, type: v.type })),
    },
    ttsBackend: {
      mode: '按角色路由：云端复刻音色走硅基流动，本机克隆音色直连 VoiceStudio；本机优先角色在 VoiceStudio 离线时回落自己的云端复刻（都不经过 :3910 代理）',
      provider: ttsCloud.providerKey,
      model: ttsCloud.model,
      endpoint: ttsCloud.host,
      voiceCount: Object.keys(ttsCloud.voiceMap).length,
      defaultVoice: ttsCloud.defaultVoice,
      localBase: ttsCloud.localBase,
      translate: {
        enabled: ttsTranslate.enabled,
        target: ttsTranslate.target,
        provider: ttsTranslate.providerKey,
        model: ttsTranslate.model,
        lang: setting('ttsLang', 'auto'),
      },
    },
    ttsRoutes: store.listCharacters().map((ch) => ({
      id: ch.id,
      name: ch.name,
      personaId: ch.sourcePersonaId,
      ...ttsRoute(ch, cloudReady, lp),
    })),
  });
});

app.get('/api/characters', (c) => c.json(store.listCharacters().map(forClient)));

/** 一句话生成人设草稿，不落库 */
app.post('/api/characters/generate', async (c) => {
  const body = await c.req.json<{ description?: string; name?: string }>().catch(() => ({}) as { description?: string; name?: string });
  const description = String(body.description ?? '').trim();
  if (!description) return c.json({ error: '先描述一下你想要的角色' }, 400);
  const draft = await generatePersona(pm, effectiveLlm.fallback, description, { name: body.name?.trim() || undefined });
  return c.json({
    draft,
    initial: initialOf(draft.name),
    color: defaultColorFor(draft.name),
    willUseAiAvatar: Boolean(avatarApi()),
  });
});

/**
 * 把生成/编辑好的人设写进人设库（config/personas），并直接加为好友。
 *
 * 写库是用户明确要的：这样在 App 里攒出来的角色，QQ 那边也能直接用。
 */
app.post('/api/personas/create', async (c) => {
  const draft = await c.req.json<PersonaDraft>().catch(() => null as PersonaDraft | null);
  if (!draft?.name?.trim()) return c.json({ error: '缺少角色名' }, 400);

  const normalized: PersonaDraft = {
    ...draft,
    name: draft.name.trim(),
    traits: Array.isArray(draft.traits) ? draft.traits.filter(Boolean) : [],
    examples: Array.isArray(draft.examples) ? draft.examples.filter((e) => e?.user && e?.assistant) : [],
    emoji: (draft.emoji || '🙂').slice(0, 8),
  };

  const { id, file } = savePersonaToLibrary(normalized);
  const prompt = draftToSystemPrompt(normalized);

  const created = store.createCharacter({
    name: normalized.name,
    signature: normalized.signature,
    rawSystemPrompt: prompt,
    temperature: normalized.temperature,
    examples: normalized.examples.slice(0, 4),
    avatarType: normalized.emoji ? 'emoji' : 'auto',
    avatarValue: normalized.emoji,
    avatarColor: defaultColorFor(normalized.name),
    sourcePersonaId: id,
    shareQqMemory: true,
    opening: normalized.opening,
  });

  if (created.opening.trim()) {
    store.addMessage(created.id, 'assistant', created.opening.trim());
    store.updateCharacter(created.id, { lastMessage: created.opening.trim(), lastMessageAt: Date.now() });
  }

  log.info({ character: created.id, persona: id, file }, '新人设已写入人设库');
  return c.json(forClient(store.getCharacter(created.id)!));
});

app.post('/api/characters', async (c) => {
  const body = await c.req.json<Partial<Character> & { name?: string; opening?: string }>();
  if (!body.name?.trim()) return c.json({ error: '名字不能为空' }, 400);
  const created = store.createCharacter({
    ...body,
    name: body.name.trim(),
    avatarColor: body.avatarColor || defaultColorFor(body.name.trim()),
  });
  // 她的第一句话直接落库，打开聊天就能看到，不用等模型
  if (created.opening.trim()) {
    store.addMessage(created.id, 'assistant', created.opening.trim());
    store.updateCharacter(created.id, { lastMessage: created.opening.trim(), lastMessageAt: Date.now() });
  }
  log.info({ id: created.id, name: created.name }, '新角色已创建');
  return c.json(forClient(store.getCharacter(created.id)!));
});

app.patch('/api/characters/:id', async (c) => {
  const id = c.req.param('id');
  const patch = await c.req.json<Partial<Character>>();
  delete (patch as Record<string, unknown>)['id'];
  const updated = store.updateCharacter(id, patch);
  if (!updated) return c.json({ error: '角色不存在' }, 404);
  return c.json(forClient(updated));
});

app.delete('/api/characters/:id', (c) => {
  const id = c.req.param('id');
  extras.purgeCharacter(id);
  store.deleteCharacter(id);
  return c.json({ ok: true });
});

app.post('/api/characters/:id/read', (c) => {
  store.markRead(c.req.param('id'));
  return c.json({ ok: true });
});

app.get('/api/characters/:id/messages', (c) => {
  const id = c.req.param('id');
  const limit = Number(c.req.query('limit') ?? 200);
  return c.json(store.listMessages(id, Number.isFinite(limit) ? limit : 200));
});

/** 生成 / 重新生成头像：AI 不行就首字，不让流程卡住 */
app.post('/api/characters/:id/avatar', async (c) => {
  const id = c.req.param('id');
  const ch = store.getCharacter(id);
  if (!ch) return c.json({ error: '角色不存在' }, 404);
  const body = await c.req.json<{ style?: string }>().catch(() => ({}) as { style?: string });
  const result = await makeAvatar(
    { id, name: ch.name, identity: ch.identity, traits: ch.traits, style: body.style },
    avatarApi(),
  );
  const updated = store.updateCharacter(id, {
    avatarType: result.type,
    avatarValue: result.value,
    avatarColor: result.color,
  });
  return c.json({ character: updated ? forClient(updated) : null, warning: result.warning ?? '' });
});

/**
 * 用角色的音色把一句话读出来。
 *
 * 按角色选后端（ttsRouteFor）：
 *   本机优先角色 + VoiceStudio 在线 → 直连 :3900 用克隆音色；
 *   本机优先角色 + VoiceStudio 离线 → 回落「它自己的」云端复刻音色；
 *   其它有云端复刻音色的角色 → 硅基流动 CosyVoice。
 * 都不经过 3910 代理，代理里的「中文→日语」翻译由 Companion 自己补上。
 * 云端合成失败、且 QQ 的 3910 代理恰好在跑时，才回落那条兜底链路；
 * 本地克隆合成失败不借用别人的声音，宁可明确报错。
 */
type SpeechRender = {
  buf: Buffer;
  mime: string;
  via: string;
  backend: string;
  voice: string;
  prepared: Awaited<ReturnType<typeof prepareSpeechText>>;
};

/**
 * TTS 返回的基本都是 WAV，从 RIFF 头里能算出准确秒数；
 * 别的格式没有解析器，按字数估（中文约每秒 4 字），只影响气泡上那个数字。
 */
function speechSeconds(buf: Buffer, text: string): number {
  if (buf.length > 44 && buf.subarray(0, 4).toString() === 'RIFF') {
    const byteRate = buf.readUInt32LE(28);
    let off = 12;
    while (off + 8 <= buf.length) {
      const id = buf.subarray(off, off + 4).toString();
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data' && byteRate > 0) {
        // 流式合成的 wav 经常把 data 大小写成 0xFFFFFF00 这种占位值，
        // 超出文件长度的就当「剩下全是音频」，否则算出来的秒数能到几万
        const bytes = Math.min(size, buf.length - off - 8);
        return Math.max(0.1, Math.round((bytes / byteRate) * 10) / 10);
      }
      if (size < 0 || off + 8 + size > buf.length) break;
      off += 8 + size + (size % 2);
    }
  }
  return Math.max(1, Math.round(text.length / 4));
}

/** 合成结果落盘：和录音共用 /voice/ 目录，前端拿到的就是一个能反复播的语音条 */
function saveVoiceFile(buf: Buffer): { path: string; file: string } {
  let ext = 'wav';
  try {
    ext = audioType(buf).ext;
  } catch {
    /* 认不出就按 wav 存，播放时再看头 */
  }
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { path: `/voice/${name}`, file: name };
}

/**
 * 真正的合成：按角色挑后端，失败就抛错，调用方决定是回 400 还是留着下一条。
 *
 * 按角色选后端（ttsRouteFor）：
 *   本机优先角色 + VoiceStudio 在线 → 直连 :3900 用克隆音色；
 *   本机优先角色 + VoiceStudio 离线 → 回落「它自己的」云端复刻音色；
 *   其它有云端复刻音色的角色 → 硅基流动 CosyVoice。
 * 都不经过 3910 代理，代理里的「中文→日语」翻译由 Companion 自己补上。
 * 云端合成失败、且 QQ 的 3910 代理恰好在跑时，才回落那条兜底链路；
 * 本地克隆合成失败不借用别人的声音，宁可明确报错。
 */
async function renderSpeech(ch: Character, rawText: string, lang: string): Promise<SpeechRender> {
  const text = rawText.trim().slice(0, 300);
  if (!text) throw new Error('没有可读的内容');

  const probe = await speechProbe();
  const lp = await localVoices();
  const route = ttsRoute(ch, capReady(probe.tts), lp);
  if (!route.ready) throw new Error(route.reason);

  const prepared = await prepareSpeechText(ttsTranslate, text, lang, 15_000);
  let finalPrepared = prepared;
  let buf: Buffer | null = null;
  let via = route.backend === 'local' ? 'local-voicestudio' : 'cloud';

  if (route.backend === 'local') {
    try {
      buf = await synthesizeLocal(ttsCloud, prepared.text, route.voice);
    } catch (e) {
      log.warn({ ...errorDetails(e), character: ch.name, voice: route.voice }, '本机克隆音色合成失败');
      throw new Error(`VoiceStudio 合成失败：${(e as Error).message}`);
    }
  } else {
    try {
      buf = await synthesizeCloud(ttsCloud, prepared.text, route.voice);
    } catch (cloudErr) {
      const localUp = await probeTcp('http://127.0.0.1:3910');
      if (!localUp) throw new Error(`云端 TTS 失败：${(cloudErr as Error).message}`);
      log.warn({ ...errorDetails(cloudErr) }, '云端 TTS 失败，尝试 3910 代理回落');
      try {
        const persona = PersonaSchema.parse({
          id: ch.id,
          name: ch.name,
          voice: { enabled: true, provider: 'voicestudio', model: 'omnivoice', voice: route.localVoice, speed: 1 },
        });
        // 代理自己会翻译，传原文避免翻两次
        buf = await speech.synthesize(text, persona);
        via = 'local-proxy';
        finalPrepared = { text, original: text, target: 'zh', translated: false, note: 'local-proxy' };
      } catch (proxyErr) {
        throw new Error(`云端与本地代理都失败了：${(cloudErr as Error).message}；${(proxyErr as Error).message}`);
      }
    }
  }

  if (!buf) throw new Error('语音合成失败');
  let mime = 'audio/wav';
  try {
    mime = audioType(buf).mime;
  } catch (e) {
    throw new Error(`合成的音频格式不认识：${(e as Error).message}`);
  }
  return { buf, mime, via, backend: route.backend, voice: route.voice, prepared: finalPrepared };
}

app.post('/api/characters/:id/tts', async (c) => {
  const ch = store.getCharacter(c.req.param('id'));
  if (!ch) return c.json({ error: '角色不存在' }, 404);
  const body = await c.req.json<{ text?: string; lang?: string }>().catch(() => ({}) as { text?: string; lang?: string });
  const text = String(body.text ?? '').trim();
  if (!text) return c.json({ error: '没有可读的内容' }, 400);
  const lang = String(body.lang || setting('ttsLang', 'auto'));

  try {
    const r = await renderSpeech(ch, text, lang);
    log.info(
      {
        character: ch.name, via: r.via, backend: r.backend, voice: r.voice,
        bytes: r.buf.length, lang: r.prepared.target,
        translated: r.prepared.translated, note: r.prepared.note,
      },
      '朗读合成成功',
    );
    return new Response(new Uint8Array(r.buf), {
      headers: {
        'Content-Type': r.mime,
        'Content-Length': String(r.buf.length),
        'X-Tts-Via': r.via,
        'X-Tts-Backend': r.backend,
        'X-Tts-Voice': r.voice,
        'X-Tts-Lang': r.prepared.target,
        'X-Tts-Translated': r.prepared.translated ? 'yes' : 'no',
        'X-Tts-Text': encodeURIComponent(r.prepared.text.slice(0, 200)),
        'Cache-Control': 'no-cache',
      },
    });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

/**
 * 把她的某条消息合成成语音条并**留住**。
 *
 * 以前「朗读」是点一次合成一次：换个消息、退出去再进来都得重跑 TTS，
 * 而且历史里永远只有文字。QQ 的做法是语音本身就是一条消息 ——
 * 这里也一样：合成一次落成文件，路径写进 messages.audio_path，
 * 之后点开是同一条语音，删消息才跟着没了。
 *
 * 已经合过就直接返回原来的文件（?force=1 才重合成）。
 */
app.post('/api/messages/:id/voice', async (c) => {
  const id = Number(c.req.param('id'));
  const msg = Number.isFinite(id) ? store.getMessage(id) : null;
  if (!msg) return c.json({ error: '消息不存在' }, 404);
  if (msg.role !== 'assistant') return c.json({ error: '只给她说的话配语音' }, 400);
  if (!msg.content.trim()) return c.json({ error: '这条没有文字可读' }, 400);

  const force = c.req.query('force') === '1';
  if (!force && msg.audioPath) {
    const abs = path.join(UPLOAD_DIR, path.basename(msg.audioPath));
    if (fs.existsSync(abs)) return c.json({ path: msg.audioPath, seconds: msg.audioSeconds, cached: true });
  }

  const ch = store.getCharacter(msg.characterId);
  if (!ch) return c.json({ error: '角色不存在' }, 404);

  try {
    const lang = setting('ttsLang', 'auto');
    const r = await renderSpeech(ch, msg.content, lang);
    const saved = saveVoiceFile(r.buf);
    const seconds = speechSeconds(r.buf, r.prepared.text || msg.content);
    store.setMessageAudio(id, saved.path, seconds);
    log.info(
      { character: ch.name, message: id, bytes: r.buf.length, seconds, via: r.via, backend: r.backend },
      '消息语音已留存',
    );
    return c.json({ path: saved.path, seconds, via: r.via, voice: r.voice, cached: false });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

/** 清空聊天记录（记忆保留，可单独清） */
app.post('/api/characters/:id/clear-messages', (c) => {
  store.clearMessages(c.req.param('id'));
  return c.json({ ok: true });
});

app.get('/api/characters/:id/memories', (c) => c.json(store.listMemories(c.req.param('id'), 200)));

app.post('/api/characters/:id/clear-memories', (c) => {
  store.clearMemories(c.req.param('id'));
  return c.json({ ok: true });
});

app.delete('/api/memories/:id', (c) => {
  store.deleteMemory(Number(c.req.param('id')));
  return c.json({ ok: true });
});

/** 调试用：把真正发出去的 system prompt 原文吐出来 */
app.get('/api/characters/:id/preview', (c) => {
  refreshEngine();
  return c.json({ prompt: engine.current.preview(c.req.param('id')) });
});

/** 图片上传：只收 base64，落盘后返回相对路径 */
app.post('/api/upload', async (c) => {
  const body = await c.req.json<{ data?: string; mime?: string }>().catch(() => ({}) as { data?: string; mime?: string });
  if (!body.data) return c.json({ error: '没有图片' }, 400);

  const mime = String(body.mime ?? 'image/jpeg');
  if (!/^image\//.test(mime)) return c.json({ error: '只支持图片' }, 400);
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg';
  const b64 = body.data.includes(',') ? body.data.split(',')[1]! : body.data;

  let buf: Buffer;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return c.json({ error: '图片数据坏了' }, 400);
  }
  if (!buf.length) return c.json({ error: '图片是空的' }, 400);
  if (buf.length > 8 * 1024 * 1024) return c.json({ error: '图片太大（上限 8MB）' }, 400);

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const abs = path.join(UPLOAD_DIR, name);
  fs.writeFileSync(abs, buf);
  return c.json({ path: `/uploads/${name}`, abs, mime });
});

app.get('/uploads/:file', (c) => fileResponse(path.join(UPLOAD_DIR, path.basename(c.req.param('file')))));

/**
 * 语音：录音上传 + ASR 转写。
 * 音频文件保留下来，消息里才有一条能点开播放的语音条；转写文字作为消息内容进对话。
 */
app.post('/api/speech/transcribe', async (c) => {
  const body = await c.req
    .json<{ data?: string; mime?: string; duration?: number }>()
    .catch(() => ({}) as { data?: string; mime?: string; duration?: number });
  if (!body.data) return c.json({ error: '没有录音数据' }, 400);
  const mime = String(body.mime ?? 'audio/webm');
  if (!/^audio\//.test(mime)) return c.json({ error: '只支持音频' }, 400);
  const b64 = body.data.includes(',') ? body.data.split(',')[1]! : body.data;

  let buf: Buffer;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return c.json({ error: '录音数据坏了' }, 400);
  }
  if (!buf.length) return c.json({ error: '录音是空的' }, 400);
  const maxBytes = Number((config.app.speech as unknown as { maxBytes?: number }).maxBytes ?? 10 * 1024 * 1024);
  if (buf.length > maxBytes) return c.json({ error: '录音太大' }, 400);

  // 用文件头认格式，不信前端传的 mime
  let ext = 'webm';
  try {
    ext = audioType(buf).ext;
  } catch {
    return c.json({ error: '浏览器录出来的格式不认识' }, 400);
  }

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  const audioPath = `/voice/${name}`;
  const duration = Math.max(0, Number(body.duration) || 0);

  const probe = await speechProbe();
  if (!capReady(probe.asr)) {
    return c.json({ path: audioPath, duration, text: '', error: probe.asr.reason || '语音识别当前不可用' });
  }
  try {
    const text = (await speech.transcribe(buf)).trim();
    return c.json({ path: audioPath, duration, text });
  } catch (e) {
    log.warn({ ...errorDetails(e) }, '语音转写失败');
    return c.json({ path: audioPath, duration, text: '', error: `转写失败：${(e as Error).message}` });
  }
});

/** 语音条播放：固定按 audio/* 返回，不跟壁纸的 .webm 视频 mime 撞车 */
app.get('/voice/:file', (c) => {
  const name = path.basename(c.req.param('file'));
  if (!name.startsWith('voice-')) return new Response('Not Found', { status: 404 });
  const p = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return new Response('Not Found', { status: 404 });
  const buf = fs.readFileSync(p);
  let mime = 'audio/webm';
  try {
    mime = audioType(buf).mime;
  } catch {
    /* 认不出就按 webm 给浏览器自己试 */
  }
  return new Response(new Uint8Array(buf), {
    headers: {
      'Content-Type': mime,
      'Content-Length': String(buf.length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    },
  });
});

/** 流式聊天（SSE） */
app.post('/api/characters/:id/chat', async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{
      text?: string; imagePath?: string; imagePaths?: string[]; audioPath?: string; audioSeconds?: number;
      stickerFile?: string; quote?: string;
    }>()
    .catch(() => ({}) as {
      text?: string; imagePath?: string; imagePaths?: string[]; audioPath?: string; audioSeconds?: number;
      stickerFile?: string; quote?: string;
    });
  const text = String(body.text ?? '').trim();
  const imagePath = String(body.imagePath ?? '').trim();
  const extraPaths = Array.isArray(body.imagePaths) ? body.imagePaths.map((p) => String(p).trim()) : [];
  const audioPath = String(body.audioPath ?? '').trim();
  const audioSeconds = Math.max(0, Number(body.audioSeconds) || 0);
  const stickerFile = String(body.stickerFile ?? '').trim();
  const quote = String(body.quote ?? '').trim().slice(0, 300);
  // 贴纸必须在库里，不接受任意文件名（防目录穿越）
  const sticker = stickerFile ? findSticker(path.basename(stickerFile)) : undefined;
  if (stickerFile && !sticker) return c.json({ error: '没有这张表情包' }, 400);
  if (!text && !imagePath && !extraPaths.length && !audioPath && !stickerFile) {
    return c.json({ error: '说点什么再发' }, 400);
  }
  if (!store.getCharacter(id)) return c.json({ error: '角色不存在' }, 404);

  // 语音条：只认自己落盘的 /voice/voice-*，避免被塞任意路径
  let audio: { path: string; seconds: number } | undefined;
  if (audioPath.startsWith('/voice/voice-')) {
    const abs = path.join(UPLOAD_DIR, path.basename(audioPath));
    if (fs.existsSync(abs)) audio = { path: audioPath, seconds: audioSeconds };
  }

  // 把前端传来的 /uploads/xxx 还原成磁盘路径 + mime（支持多图，最多 3 张）
  const allPaths = [imagePath, ...extraPaths].filter((p) => p.startsWith('/uploads/')).slice(0, 3);
  const images = allPaths.flatMap((p) => {
    const abs = path.join(UPLOAD_DIR, path.basename(p));
    if (!fs.existsSync(abs)) return [];
    const ext = path.extname(abs).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
    return [{ path: p, abs, mime }];
  });
  const image = images[0] ?? null;
  const extraImages = images.slice(1);

  refreshEngine();
  const current = engine.current;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          /* 前端断开后 enqueue 会抛，忽略即可 */
        }
      };
      try {
        const result = await current.reply(
          id,
          text,
          image,
          (delta) => send({ type: 'delta', text: delta }),
          audio,
          { images: extraImages, stickerFile, stickerDesc: sticker?.desc ?? '', quote },
        );
        send({ type: 'done', result });
      } catch (e) {
        log.warn({ ...errorDetails(e), character: id }, 'companion 生成失败');
        send({ type: 'error', message: (e as Error).message });
      } finally {
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
});

/** 人设库：config/personas/*.yaml，带"是否已添加"标记 */
app.get('/api/library', (c) => {
  const added = new Map(
    store
      .listCharacters()
      .filter((x) => x.sourcePersonaId)
      .map((x) => [x.sourcePersonaId, x]),
  );
  return c.json(
    // 设定越厚排越前：一眼能看出哪些是下了功夫的，哪些是通用模板
    bridge
      .listPersonas()
      .map((p) => {
        const ch = added.get(p.id);
        const needsSync = Boolean(ch && (ch.rawSystemPrompt || '').length < 50 && p.systemPrompt.length > 50);
        return {
          id: p.id,
          name: p.name,
          description: p.description,
          emoji: p.emoji,
          temperature: p.temperature,
          exampleCount: p.examples.length,
          setLength: p.systemPrompt.length,
          emotionCount: Object.keys(p.emotionModulation).length,
          /** 判据不是字数：大肥鱼 811 字但只有 4 组示例，说明是通用写法。
              下过功夫的人设会反复调示例对话（志绪理、有咲都是 12 组）。 */
          isTemplate: isTemplatePersona(p),
          initial: initialOf(p.name),
          color: defaultColorFor(p.name),
          addedCharacterId: ch?.id ?? '',
          needsSync,
        };
      })
      .sort((a, b) => b.setLength - a.setLength),
  );
});

/** 从人设库添加一个（已添加过就返回原来那个，不重复建） */
app.post('/api/library/add', async (c) => {
  const body = await c.req.json<{ personaId?: string }>().catch(() => ({}) as { personaId?: string });
  const p = bridge.listPersonas().find((x) => x.id === body.personaId);
  if (!p) return c.json({ error: '人设库里没有这个角色' }, 404);

  const exist = store.listCharacters().find((x) => x.sourcePersonaId === p.id);
  if (exist) return c.json(forClient(exist));

  const created = characterFromPersona(p);
  log.info({ id: created.id, persona: p.id }, '从人设库添加角色');
  return c.json(forClient(created));
});

/** 一次性把人设库里「认真调过」且还没加过的全加进来（模板不碰，避免污染列表） */
app.post('/api/library/add-all', (c) => {
  const have = new Set(store.listCharacters().map((x) => x.sourcePersonaId).filter(Boolean));
  const added: Character[] = [];
  for (const p of bridge.listPersonas()) {
    if (have.has(p.id) || isTemplatePersona(p)) continue;
    added.push(characterFromPersona(p));
  }
  log.info({ count: added.length }, '批量添加人设库精品角色');
  return c.json({ added: added.map(forClient), count: added.length });
});

/**
 * 用人设库最新内容刷新已添加的角色。
 *
 * 两件事都靠它：一是你在 Obsidian / YAML 里改了设定，App 这边能同步；
 * 二是修正早期只读了 systemPrompt、把 structured 型人格读成白纸的问题。
 */
app.post('/api/library/sync/:characterId', (c) => {
  const ch = store.getCharacter(c.req.param('characterId'));
  if (!ch) return c.json({ error: '角色不存在' }, 404);
  if (!ch.sourcePersonaId) return c.json({ error: '这个角色不是从人设库来的' }, 400);

  const p = bridge.listPersonas().find((x) => x.id === ch.sourcePersonaId);
  if (!p) return c.json({ error: '人设库里找不到它了' }, 404);
  if (!p.systemPrompt.trim()) return c.json({ error: '这个人设文件是空的' }, 400);

  const updated = store.updateCharacter(ch.id, {
    name: p.name,
    signature: p.description.replace(/\s+/g, ' ').trim().slice(0, 60),
    rawSystemPrompt: p.systemPrompt,
    temperature: p.temperature,
    examples: p.examples.slice(0, 8),
    emotionModulation: p.emotionModulation,
    maxTokens: p.maxTokens || 0,
    avatarType: p.emoji ? 'emoji' : ch.avatarType,
    avatarValue: p.emoji || ch.avatarValue,
  });
  log.info({ character: ch.id, persona: p.id }, '已从人设库同步');
  return c.json(updated ? forClient(updated) : null);
});

/** 兼容旧调用 */
app.get('/api/qq/personas', (c) => c.json(bridge.listPersonas().map((p) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  emoji: p.emoji,
  initial: initialOf(p.name),
  color: defaultColorFor(p.name),
  exampleCount: p.examples.length,
}))));

/** 兼容旧接口：等价于 /api/library/add */
app.post('/api/qq/import', async (c) => {
  const body = await c.req.json<{ personaId?: string }>().catch(() => ({}) as { personaId?: string });
  const persona = bridge.listPersonas().find((p) => p.id === body.personaId);
  if (!persona) return c.json({ error: '找不到这个角色' }, 404);
  const exist = store.listCharacters().find((x) => x.sourcePersonaId === persona.id);
  if (exist) return c.json(forClient(exist));
  const created = characterFromPersona(persona);
  log.info({ id: created.id, from: persona.id }, '从人设库导入角色');
  return c.json(forClient(created));
});

// ==================== 贴纸 ====================

app.get('/api/stickers', (c) => {
  const views = stickerViews();
  const tags = [...new Set(views.flatMap((v) => v.tags).filter((t) => /^[\u4e00-\u9fa5]{2,4}$/.test(t)))];
  return c.json({
    count: views.length,
    views,
    tags,
    auto: {
      enabled: setting('stickerAuto', '1') === '1',
      minIntensity: Number(setting('stickerMinIntensity', '0.55')) || 0.55,
      cooldownSec: Number(setting('stickerCooldownSec', '90')) || 90,
      probability: Number(setting('stickerProbability', '0.35')) || 0.35,
    },
  });
});

app.post('/api/stickers/reload', (c) => {
  loadStickers(true);
  return c.json({ ok: true, count: loadStickers().length });
});

/** 只发一张贴纸、不触发生成（想让她回话就走 /chat 带 stickerFile） */
app.post('/api/characters/:id/sticker', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{ file?: string }>().catch(() => ({}) as { file?: string });
  const entry = findSticker(path.basename(String(body.file ?? '')));
  if (!entry) return c.json({ error: '没有这张表情包' }, 400);
  if (!store.getCharacter(id)) return c.json({ error: '角色不存在' }, 404);
  const msg = store.addMessage(id, 'user', `[表情包：${entry.desc}]`, { stickerFile: entry.file });
  store.bumpPreview(id, '[表情包]', msg.createdAt, false);
  extras.noteSticker(id, entry.file);
  return c.json({ ok: true, message: msg });
});

// ==================== 情绪 ====================

app.get('/api/emotion/:characterId', (c) => {
  const id = c.req.param('characterId');
  const state = extras.getEmotionState(id);
  return c.json({
    state: state ? { ...state, color: emotionColor(state.label) } : null,
    history: extras.emotionHistory(id, 60),
  });
});

app.delete('/api/emotion/:characterId', (c) => {
  extras.clearEmotion(c.req.param('characterId'));
  return c.json({ ok: true });
});

// ==================== 长对话摘要 ====================

app.get('/api/summaries/:characterId', (c) => {
  const id = c.req.param('characterId');
  return c.json({
    summaries: extras.listSummaries(id, 40),
    activeIds: extras.activeSummaries(id, 3).map((s) => s.id),
  });
});

app.post('/api/characters/:id/summarize', async (c) => {
  const id = c.req.param('id');
  const ch = store.getCharacter(id);
  if (!ch) return c.json({ error: '角色不存在' }, 404);
  const deps: CompressDeps = { pm, store, extras, log, fallback: effectiveLlm.fallback };
  const r = await maybeSummarize(deps, id, ch.name, true);
  return c.json({ ok: r.triggered, ...r, summaries: extras.listSummaries(id, 10) });
});

app.delete('/api/summaries/:id', (c) => {
  extras.deleteSummary(Number(c.req.param('id')));
  return c.json({ ok: true });
});

app.post('/api/characters/:id/clear-summaries', (c) => {
  extras.clearSummaries(c.req.param('id'));
  return c.json({ ok: true });
});

// ==================== 用量 / 健康 ====================

app.get('/api/usage', (c) => c.json(buildUsageReport(store.db)));

app.get('/api/health', async (c) => {
  const probe = await speechProbe();
  const lp = await localVoices();
  const st = scheduler.status();
  let dbBytes = 0;
  try {
    dbBytes = fs.statSync(COMPANION_DB_PATH).size;
  } catch {
    /* 数据库还没落盘 */
  }
  const count = (sql: string): number => {
    try {
      const row = store.db.prepare(sql).get() as unknown as { n: number } | undefined;
      return row?.n ?? 0;
    } catch {
      return 0;
    }
  };
  return c.json(
    buildHealth(store.db, {
      chatReady: Boolean(pm.resolveRole('chat').provider),
      ttsReady: capReady(probe.tts) || lp.reachable,
      asrReady: capReady(probe.asr),
      visionReady: capReady(probe.vision),
      schedulerRunning: st.running,
      schedulerError: st.lastError || '',
      pendingReplies: st.pendingReplies ?? 0,
      dbBytes,
      memoryCount: count('SELECT COUNT(*) AS n FROM memories'),
      summaryCount: count('SELECT COUNT(*) AS n FROM summaries WHERE covered=0'),
    }),
  );
});

// ==================== 模型接入（P2） ====================

// ==================== 服务商密钥 ====================
/**
 * 独立版（exe / 以后手机 App）没有 QQ 面板可以填 Key，必须自带入口。
 * 只写本机的 config/providers.local.yaml，不动 app.yaml，也不上传任何地方。
 */
const LOCAL_PROVIDERS_PATH = path.join(PROJECT_ROOT, 'config', 'providers.local.yaml');

app.get('/api/providers', (c) =>
  c.json({
    items: Object.entries(config.providers).map(([key, p]) => ({
      key,
      displayName: p.displayName || key,
      baseURL: p.baseURL,
      hasKey: resolveApiKey(p).trim() !== '',
      models: (p.models ?? []).map((m) => m.id),
    })),
    path: LOCAL_PROVIDERS_PATH,
  }),
);

app.put('/api/providers', async (c) => {
  const body = await c.req
    .json<{ key?: string; baseURL?: string; apiKey?: string; displayName?: string }>()
    .catch(() => ({}) as { key?: string; baseURL?: string; apiKey?: string; displayName?: string });
  const key = String(body.key ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(key)) return c.json({ error: '供应商标识只能用字母、数字、- 和 _' }, 400);

  type LocalDoc = { providers?: Record<string, Record<string, unknown>> };
  let doc: LocalDoc = {};
  try {
    if (fs.existsSync(LOCAL_PROVIDERS_PATH)) {
      doc = (parseYaml(fs.readFileSync(LOCAL_PROVIDERS_PATH, 'utf8')) as LocalDoc) ?? {};
    }
  } catch {
    /* 文件坏了就重写一份，别因为这个把用户拦在门外 */
  }
  const providers = (doc.providers ??= {});
  const prev = providers[key] ?? {};
  const baseURL = String(body.baseURL ?? prev['baseURL'] ?? '').trim();
  if (!baseURL) return c.json({ error: 'baseURL 不能为空' }, 400);
  // 不传 apiKey 表示「不改」，这样只改地址时不会把已有 Key 清掉
  const apiKey = body.apiKey === undefined ? String(prev['apiKey'] ?? '') : String(body.apiKey).trim();

  providers[key] = {
    ...prev,
    // local 文件里可能没有 displayName，回落到内置模板里的名字（DeepSeek 而不是 deepseek）
    displayName: String(body.displayName ?? prev['displayName'] ?? config.providers[key]?.displayName ?? key),
    protocol: prev['protocol'] ?? 'openai',
    baseURL,
    apiKey,
    models: prev['models'] ?? [],
  };
  fs.mkdirSync(path.dirname(LOCAL_PROVIDERS_PATH), { recursive: true });
  fs.writeFileSync(LOCAL_PROVIDERS_PATH, stringifyYaml(doc), 'utf8');

  // 重新读配置、重建 ProviderManager：点完保存就该能聊，不该让人重启应用
  config = loadConfig();
  rebuildModels();
  if (scheduler.status().enabled && !scheduler.status().running) scheduler.start();
  return c.json({ ok: true, hasKey: apiKey !== '' });
});

app.get('/api/models', (c) => {
  const cfg = loadCompanionModels();
  const providers = pm.listProviders().map((p) => {
    const models = (p.config as unknown as { models?: Array<Record<string, unknown>> }).models ?? [];
    return {
      key: p.key,
      displayName: p.config.displayName || p.key,
      hasKey: p.hasKey,
      models: models
        .map((m) => ({
          id: String(m['id'] ?? m['name'] ?? ''),
          name: String(m['name'] ?? m['id'] ?? ''),
          supportsVision: Boolean(m['supportsVision']),
        }))
        .filter((m) => m.id),
    };
  });
  return c.json({
    config: cfg,
    path: MODEL_CONFIG_PATH,
    default: { provider: effectiveLlm.defaultProvider, model: effectiveLlm.defaultModel },
    currentChat: pm.resolveRole('chat'),
    providers,
    roles: MODEL_ROLES.map((r) => ({
      key: r,
      label: ROLE_LABELS[r],
      hint: ROLE_HINTS[r],
      current: pm.resolveRole(r),
    })),
    note: '空 = 跟随 QQ 的 config/app.yaml。这里只影响 Companion（3082），不会写回 QQ 的任何配置文件。',
  });
});

app.put('/api/models', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const cfg = normalizeModelConfig(body);
  saveCompanionModels(cfg);
  rebuildModels();
  return c.json({ ok: true, config: cfg, currentChat: pm.resolveRole('chat') });
});

app.post('/api/models/test', async (c) => {
  const body = await c.req
    .json<{ provider?: string; model?: string }>()
    .catch(() => ({}) as { provider?: string; model?: string });
  const chat = pm.resolveRole('chat');
  const provider = String(body.provider ?? '').trim() || chat.provider;
  const model = String(body.model ?? '').trim() || chat.model;
  if (!provider) return c.json({ ok: false, error: '还没有配置供应商' }, 400);
  const t0 = Date.now();
  try {
    const r = await pm.chat(
      [
        { role: 'system', content: '只回一个字：好' },
        { role: 'user', content: '测试' },
      ],
      provider,
      model,
      { purpose: 'companion-model-test', temperature: 0, maxTokens: 64, timeoutMs: 20000 },
      effectiveLlm.fallback,
    );
    return c.json({ ok: true, provider, model, latencyMs: Date.now() - t0, preview: r.content.trim().slice(0, 60) });
  } catch (e) {
    return c.json({ ok: false, provider, model, latencyMs: Date.now() - t0, error: (e as Error).message });
  }
});

app.get('/api/settings', (c) => c.json({ ...store.allSettings(), myQqId: String(myQqId()), myName: myName() }));

app.put('/api/settings', async (c) => {
  const body = await c.req.json<Record<string, string>>();
  for (const [k, v] of Object.entries(body)) {
    if (typeof v !== 'string') continue;
    store.setSetting(k, v);
  }
  if ('myQqId' in body) bridge.invalidate();
  refreshEngine();
  return c.json({ ok: true, settings: { ...store.allSettings(), myQqId: String(myQqId()), myName: myName() } });
});

/** 手动刷新 QQ 画像缓存 */
app.post('/api/qq/refresh', (c) => {
  bridge.invalidate(myQqId());
  const profile = bridge.getProfile(myQqId(), { force: true });
  refreshEngine();
  return c.json({ ok: true, available: profile.available, facts: profile.facts.length, reason: profile.reason });
});

// ==================== 主动消息 / 增量通知 ====================

/**
 * 前端每几秒拉一次：她有没有主动找你、动态有没有更新、评论回复回来没。
 * 用消息 id 做增量，比每次把整个 /api/state 拉一遍轻得多。
 */
app.get('/api/pulse', (c) => {
  const since = Number(c.req.query('since') ?? 0) || 0;
  const chars = store.listCharacters();
  const maxMessageId = store.maxMessageId();
  const newMessages =
    since > 0 && maxMessageId > since
      ? chars
          .flatMap((ch) => store.listMessagesSinceId(ch.id, since, 20).map((m) => ({ ...m, characterName: ch.name })))
          .sort((a, b) => a.id - b.id)
      : [];
  return c.json({
    maxMessageId,
    unreadTotal: chars.reduce((n, ch) => n + ch.unread, 0),
    newMessages,
    latestMomentAt: store.latestMomentAtAll(),
    maxCommentId: store.maxCommentId(),
    pendingReplies: store.countPendingCommentReplies(),
    now: Date.now(),
  });
});

app.get('/api/proactive/status', (c) => c.json(scheduler.status()));

/** 手动让她现在就说一句：跳过所有闸门，用来验证链路或单纯想被找一下 */
app.post('/api/proactive/trigger', async (c) => {
  const body = await c.req.json<{ characterId?: string }>().catch(() => ({}) as { characterId?: string });
  return c.json(await scheduler.triggerNow(body.characterId));
});

/** 手动跑一轮调度（补动态、处理评论回复、判主动消息），调试用 */
app.post('/api/proactive/tick', async (c) => {
  await scheduler.tick();
  return c.json(scheduler.status());
});

// ==================== 空间动态 ====================

/**
 * 动态由后台调度器定时补（见 scheduler.ts），不再靠前端打开页面时 ?auto=1 触发。
 * shouldGenerate 保留空值只是为了兼容旧前端调用。
 */
function momentView(m: Moment) {
  const ch = store.getCharacter(m.characterId);
  const me = myName();
  const comments = store.listComments(m.id).map((x) => {
    const isMe = x.author === 'me';
    return {
      ...x,
      isMe,
      authorName: isMe ? me : store.getCharacter(x.author)?.name ?? '',
      authorInitial: isMe ? [...me][0] ?? '我' : initialOf(store.getCharacter(x.author)?.name ?? '?'),
    };
  });
  return { ...m, character: ch ? forClient(ch) : null, comments, commentCount: comments.length };
}

app.get('/api/moments', (c) => {
  const list = store.listMoments(60).map(momentView);
  return c.json({ moments: list, shouldGenerate: '', pendingReplies: store.countPendingCommentReplies() });
});

app.post('/api/moments/generate', async (c) => {
  const body = await c.req.json<{ characterId?: string }>().catch(() => ({}) as { characterId?: string });
  if (!store.listCharacters().length) return c.json({ error: '还没有角色' }, 400);
  try {
    const m = await composeMoment(momentDeps, body.characterId);
    return c.json(momentView(m));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

app.post('/api/moments/:id/like', async (c) => {
  const body = await c.req.json<{ liked?: boolean }>().catch(() => ({}) as { liked?: boolean });
  store.likeMoment(Number(c.req.param('id')), Boolean(body.liked));
  return c.json({ ok: true });
});

app.delete('/api/moments/:id', (c) => {
  store.deleteMoment(Number(c.req.param('id')));
  return c.json({ ok: true });
});

/** 在动态下评论；她的回复落成待办，由后台调度器认领生成（请求断/进程退都不会丢） */
app.post('/api/moments/:id/comments', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json<{ content?: string }>().catch(() => ({}) as { content?: string });
  const content = String(body.content ?? '').trim();
  if (!content) return c.json({ error: '写点什么再发' }, 400);

  const moment = store.listMoments(200).find((m) => m.id === id);
  if (!moment) return c.json({ error: '这条动态没了' }, 404);

  const mine = store.addComment(id, 'me', content);
  store.addPendingCommentReply(id, mine.id, moment.characterId);
  // 立刻催一轮，正常几秒内就有回复；即使这次失败，待办还在，会重试
  void scheduler.processPendingCommentReplies().catch((e) => log.warn({ ...errorDetails(e) }, '评论回复调度失败'));

  return c.json({ ok: true, comment: mine, replyPending: true });
});

app.delete('/api/comments/:id', (c) => {
  store.deleteComment(Number(c.req.param('id')));
  return c.json({ ok: true });
});

// ==================== 壁纸（Wallpaper Engine） ====================

const WE_APP_ID = '431960';

/** 从常见位置 + Steam 的 libraryfolders.vdf 里找创意工坊目录 */
function workshopDirs(): string[] {
  const roots = new Set<string>();
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  roots.add(path.join(pf86, 'Steam'));
  roots.add(path.join(pf, 'Steam'));
  for (const d of ['C:', 'D:', 'E:', 'F:']) {
    roots.add(`${d}\\Steam`);
    roots.add(`${d}\\SteamLibrary`);
    roots.add(`${d}\\Games\\Steam`);
    roots.add(`${d}\\SteamLibrary2`);
  }

  const out = new Set<string>();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    out.add(path.join(root, 'steamapps', 'workshop', 'content', WE_APP_ID));
    const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');
    if (fs.existsSync(vdf)) {
      try {
        const txt = fs.readFileSync(vdf, 'utf8');
        for (const m of txt.matchAll(/"path"\s+"([^"]+)"/g)) {
          const p = m[1]!.replace(/\\\\/g, '\\');
          out.add(path.join(p, 'steamapps', 'workshop', 'content', WE_APP_ID));
        }
      } catch {
        /* vdf 读不了就跳过，不影响其它路径 */
      }
    }
  }
  return [...out].filter((d) => {
    try {
      return fs.existsSync(d) && fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
}

interface WallpaperItem {
  id: string;
  title: string;
  /** video = 可直接播放；其余（scene/web/application）需要壁纸引擎本体渲染，这里用不了 */
  type: string;
  playable: boolean;
  media: string;
  preview: string;
}

function scanWallpapers(): { dirs: string[]; items: WallpaperItem[] } {
  const dirs = workshopDirs();
  const items: WallpaperItem[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const sub = path.join(dir, name);
      try {
        if (!fs.statSync(sub).isDirectory()) continue;
      } catch {
        continue;
      }
      const proj = path.join(sub, 'project.json');
      if (!fs.existsSync(proj)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(proj, 'utf8')) as Record<string, unknown>;
        const type = String(j['type'] ?? '');
        const file = String(j['file'] ?? '');
        const mediaPath = file ? path.join(sub, file) : '';
        const media = mediaPath && fs.existsSync(mediaPath) ? mediaPath : '';
        const preview = ['preview.jpg', 'preview.gif', 'preview.png']
          .map((f) => path.join(sub, f))
          .find((f) => fs.existsSync(f)) ?? '';
        items.push({
          id: name,
          title: String(j['title'] ?? name),
          type,
          playable: type === 'video' && Boolean(media),
          media,
          preview,
        });
      } catch {
        /* 单个壁纸的 project.json 坏了，跳过 */
      }
    }
  }
  return { dirs, items };
}

app.get('/api/wallpaper/scan', (c) => {
  const { dirs, items } = scanWallpapers();
  return c.json({
    dirs,
    items: items
      .sort((a, b) => Number(b.playable) - Number(a.playable) || a.title.localeCompare(b.title))
      .slice(0, 200),
  });
});

const MEDIA_EXT = /\.(jpe?g|png|webp|gif|mp4|webm|mov)$/i;

function mediaPath(raw: string | undefined): string | null {
  if (!raw) return null;
  let p = raw;
  try {
    p = decodeURIComponent(raw);
  } catch {
    /* 已经是明文 */
  }
  if (!MEDIA_EXT.test(p)) return null;
  try {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
  } catch {
    return null;
  }
  return p;
}

/** 背景媒体：视频必须支持 Range，否则浏览器不给播 */
app.get('/api/wallpaper/media', (c) => {
  const p = mediaPath(c.req.query('path'));
  if (!p) return c.json({ error: '文件不存在或类型不支持' }, 404);

  const ext = path.extname(p).toLowerCase();
  const type = MIME[ext] ?? 'application/octet-stream';
  const size = fs.statSync(p).size;
  const range = c.req.header('range');

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = Number(m?.[1] || 0);
    const end = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!Number.isFinite(start) || start >= size) {
      return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    const stream = fs.createReadStream(p, { start, end });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      },
    });
  }

  return new Response(Readable.toWeb(fs.createReadStream(p)) as unknown as ReadableStream, {
    headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' },
  });
});

/** 本地文件预览（预览图也走这个口，避免暴露目录结构） */
app.get('/api/wallpaper/preview', (c) => {
  const p = mediaPath(c.req.query('path'));
  if (!p) return c.json({ error: '没有预览图' }, 404);
  return fileResponse(p);
});

// ==================== 静态资源 ====================

app.get('/avatars/:file', (c) => {
  const name = path.basename(c.req.param('file'));
  return fileResponse(path.join(AVATAR_DIR, name));
});

// ---------- 手机端 ----------
// App 里页面是原生 assets，不需要后端再发一遍静态文件
if (!EMBEDDED) {
  // /m 一律跳到 /m/：这样页面里的相对路径、manifest 的 scope、service worker 的作用域都落在 /m/ 下
  app.get('/m', (c) => c.redirect('/m/', 302));

  app.get('/m/*', (c) => {
    const rel = decodeURIComponent(new URL(c.req.url).pathname.slice('/m/'.length)) || 'index.html';
    const target = path.join(MOBILE_DIR, path.normalize(rel));
    if (!target.startsWith(MOBILE_DIR)) return new Response('Forbidden', { status: 403 });
    return fileResponse(target);
  });

  app.get('*', (c) => {
    const url = new URL(c.req.url);
    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const target = path.join(WEB_DIR, path.normalize(rel));
    if (!target.startsWith(WEB_DIR)) return new Response('Forbidden', { status: 403 });
    return fileResponse(target);
  });
}

// ==================== 启动 ====================

function startUp(port: number): void {
  const role = pm.resolveRole('chat');
  const qq = bridge.health();
  console.log('');
  console.log(`  Companion · 独立 AI 好友应用${EMBEDDED ? '（App 内嵌）' : ''}`);
  if (!EMBEDDED) console.log(`  → http://${HOST}:${port}`);
  if (LAN_MODE && !EMBEDDED) {
    const ips = lanAddresses();
    if (ips.length) {
      for (const ip of ips) console.log(`  手机：http://${ip}:${port}/m/?t=${MOBILE_TOKEN}`);
      console.log('  （手机和电脑连同一个 Wi-Fi，用浏览器打开上面那条；只需带一次码，之后自动记住）');
    } else {
      console.log('  手机：没找到局域网 IP，确认电脑连上 Wi-Fi 了');
    }
  }
  // 没有 Key 就別让调度器空转：它每 30 秒会真的发一次请求，
  // 401 一直刷日志、白烧请求，用户第一次打开 exe 看到的就是满屏报错。
  const roleProvider = role.provider ? config.providers[role.provider] : undefined;
  const hasLlmKey = !!roleProvider && resolveApiKey(roleProvider).trim() !== '';

  console.log(`  模型：${role.provider ? `${role.provider}/${role.model}` : '未配置'}`);
  console.log(`  模型 Key：${hasLlmKey ? '已配置' : '未配置（在应用 设置 → 模型接入 里填，填完点保存即生效）'}`);
  console.log(`  QQ 画像：${qq.ok ? '可读（只读连接）' : `不可用 - ${qq.reason}`}`);
  console.log(`  数据：${path.join(PROJECT_ROOT, 'data', 'companion.db')}`);
  console.log(`  后台调度：${!hasLlmKey ? '待配置' : scheduler.status().enabled ? `已开（${scheduler.status().levelInfo.label}档，每 30 秒一轮）` : '已关'}`);
  console.log('');
  if (hasLlmKey) scheduler.start();
  else console.log('  （没有模型 Key，自动补动态和主动消息先不启动，不影响你主动找她聊天）');
}

if (EMBEDDED) {
  // Worker 里没有端口，横幅照打，真机调试时能看启动记录
  startUp(0);
} else {
  serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => startUp(info.port));
}

export { app };

function shutdown(): void {
  scheduler.stop();
  store.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
