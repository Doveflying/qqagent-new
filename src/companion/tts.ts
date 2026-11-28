/**
 * Companion 的朗读：按角色选后端，云端 / 本地 VoiceStudio 都直连，不经过 QQ 的 :3910 代理。
 *
 * QQ 侧那条链路是给 QQ 语音条用的：
 *   llm.roles.tts = voicestudio/omnivoice
 *     → 127.0.0.1:3910 语音代理（scripts/voice-boost.mjs，负责翻译 + 响度归一）
 *     → 127.0.0.1:3900 本地 VoiceStudio；本地没起才回落硅基流动 CosyVoice
 *
 * Companion 不需要 3910 那一层（翻译自己做、浏览器直接播 WAV），但可以用它的两端：
 *   - 有云端复刻音色的角色 → 硅基流动 CosyVoice（providers.local.yaml 里 Key 已配好）
 *   - 只有本机克隆音色的角色 → 直接 POST :3900/v1/audio/speech，用克隆音色 id
 *
 * 路由判据是 voice-proxy.json：cloud.voices 把人设 YAML 的 voice.voice（本地音色 id）
 * 映射到云端复刻音色；local.preferVoices 里的角色反过来「本机优先」，VoiceStudio 没起
 * 才回落到同一个音色的云端复刻。cloud.voices 可以存多条，每个角色一条，互不串音。
 * 这样新增克隆角色不用改代码，也不用碰 QQ 的任何配置。
 *
 * 只读 QQ 侧配置；不写、不占用 3910、不改 llm.roles.tts，QQ 完全不受影响。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { PROJECT_ROOT, resolveApiKey, normalizeBaseUrl } from '../config/loader.js';

type Provider = Parameters<typeof resolveApiKey>[0];

export interface CompanionTtsConfig {
  enabled: boolean;
  reason: string;
  providerKey: string;
  /** 完整的 /audio/speech 端点 */
  endpoint: string;
  host: string;
  apiKey: string;
  model: string;
  /** 云端默认复刻音色 */
  defaultVoice: string;
  /** 本地 VoiceStudio 音色 id → 云端复刻音色 */
  voiceMap: Record<string, string>;
  /** persona id → 本地 VoiceStudio 音色 id */
  personaVoices: Record<string, string>;
  /** 人设没写 voice 时用的本地音色 id */
  fallbackLocalVoice: string;
  /** 本地 VoiceStudio 直连参数（不经过 :3910 代理） */
  localBase: string;
  localModel: string;
  localLanguage: string;
  /** 优先用本机克隆音色的角色（音色 id 或 persona id）；VoiceStudio 离线才回落云端复刻 */
  preferLocalVoices: string[];
}

function readJson(file: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

function readYaml(file: string): Record<string, any> {
  try {
    return (parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, any>) ?? {};
  } catch {
    return {};
  }
}

/**
 * 从 QQ 侧现成的配置里拼出云端 TTS 参数。
 * speech-backend.json / voice-proxy.json 都是 QQ 在用的，这里只读。
 */
export function loadCompanionTts(
  providers: Record<string, Provider>,
  root: string = PROJECT_ROOT,
): CompanionTtsConfig {
  const cfgDir = path.join(root, 'config');
  const backend = readJson(path.join(cfgDir, 'speech-backend.json'));
  const proxy = readJson(path.join(cfgDir, 'voice-proxy.json'));

  const cloud = backend.cloud ?? {};
  const proxyCloud = proxy.cloud ?? {};
  const providerKey = String(cloud.provider || proxyCloud.providerKey || 'siliconflow');
  const model = String(cloud.model || proxyCloud.model || 'FunAudioLLM/CosyVoice2-0.5B');
  const defaultVoice = String(cloud.voice || proxyCloud.voice || '');
  const fallbackLocalVoice = String(backend.local?.voice || '');
  // 本地 VoiceStudio 直连（不经过 3910 代理），参数从 QQ 侧现成配置里读
  const localBase = String(proxy.local?.baseURL || 'http://127.0.0.1:3900').replace(/\/+$/, '');
  const localModel = String(backend.local?.model || 'omnivoice');
  const localLanguage = String(proxy.local?.language || '');
  // 本机克隆音色优先；数组里可以写本地音色 id，也可以写 persona id
  const rawPrefer = proxy.local?.preferVoices;
  const preferLocalVoices: string[] = Array.isArray(rawPrefer)
    ? rawPrefer.filter((v: unknown): v is string => typeof v === 'string' && Boolean(v))
    : [];

  // 本地音色 id → 云端复刻音色。voice-proxy.json 的 cloud.voices 是两个角色各一条。
  const voiceMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(proxyCloud.voices ?? {})) {
    if (typeof v === 'string' && v) voiceMap[k] = v;
  }
  // speech-backend 的本地音色没写进映射时，至少让它能用默认云端音色
  if (fallbackLocalVoice && !voiceMap[fallbackLocalVoice] && defaultVoice) {
    voiceMap[fallbackLocalVoice] = defaultVoice;
  }

  // persona id → 本地音色 id（人设 YAML 的 voice.voice）
  const personaVoices: Record<string, string> = {};
  const personaDir = path.join(cfgDir, 'personas');
  try {
    for (const f of fs.readdirSync(personaDir)) {
      if (!f.endsWith('.yaml') && !f.endsWith('.yml')) continue;
      const doc = readYaml(path.join(personaDir, f));
      const v = String(doc?.voice?.voice ?? '').trim();
      if (v) personaVoices[path.basename(f).replace(/\.ya?ml$/, '')] = v;
    }
  } catch {
    /* 人设库不存在就不做角色音色区分 */
  }

  const p = providers[providerKey];
  const base = p ? normalizeBaseUrl(String(p.baseURL ?? '')) : '';
  const apiKey = p ? resolveApiKey(p) : '';

  const empty = (reason: string): CompanionTtsConfig => ({
    enabled: false, reason, providerKey, endpoint: '', host: '', apiKey: '',
    model, defaultVoice, voiceMap, personaVoices, fallbackLocalVoice,
    localBase, localModel, localLanguage, preferLocalVoices,
  });
  if (!p) return empty(`供应商 ${providerKey} 不存在`);
  if (!p.enabled) return empty(`供应商 ${providerKey} 已禁用`);
  if (!base) return empty(`供应商 ${providerKey} 没有 baseURL`);
  if (!apiKey) return empty(`供应商 ${providerKey} 没有 API Key`);
  if (!defaultVoice) return empty('没有配置云端音色（speech-backend.json 的 cloud.voice）');

  // baseURL 可能是 https://api.siliconflow.cn/v1，也可能是完整端点
  const endpoint = /\/audio\/speech$/i.test(base) ? base : `${base.replace(/\/+$/, '')}/audio/speech`;
  let host = '';
  try { host = new URL(endpoint).host; } catch { /* ignore */ }

  return {
    enabled: true,
    reason: '',
    providerKey,
    endpoint,
    host,
    apiKey,
    model,
    defaultVoice,
    voiceMap,
    personaVoices,
    fallbackLocalVoice,
    localBase,
    localModel,
    localLanguage,
    preferLocalVoices,
  };
}

/** 角色该用哪个云端音色：人设 id → 本地音色 → 云端复刻音色 */
export function cloudVoiceFor(cfg: CompanionTtsConfig, sourcePersonaId: string, characterId = ''): string {
  const localVoice =
    cfg.personaVoices[sourcePersonaId] ||
    cfg.personaVoices[characterId] ||
    cfg.fallbackLocalVoice;
  return cfg.voiceMap[localVoice] || cfg.defaultVoice;
}

// ==================== 按角色路由：云端复刻 / 本机克隆 ====================

export interface LocalVoice {
  id: string;
  name: string;
  type: string;
}
export interface LocalVoiceProbe {
  reachable: boolean;
  reason: string;
  voices: LocalVoice[];
  checkedAt: number;
}

/**
 * 探本地 VoiceStudio。只 GET 音色列表，不发合成请求 ——
 * 首次合成会触发 CUDA 冷启动（实测 27 秒），拿来做探活会把 /api/state 拖死。
 * 另外 VoiceStudio 对未知音色 id 会静默回落默认声音并返回 200，
 * 所以必须真的核对音色列表里有没有这个 id，光看端口通不通不够。
 */
export async function probeLocalVoices(cfg: CompanionTtsConfig, timeoutMs = 3000): Promise<LocalVoiceProbe> {
  const at = Date.now();
  try {
    const res = await fetch(`${cfg.localBase}/v1/audio/voices`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = (await res.json()) as { voices?: Array<{ voice_id?: string; name?: string; type?: string }> };
    const voices = (doc.voices ?? []).map((v) => ({
      id: String(v.voice_id ?? ''),
      name: String(v.name ?? ''),
      type: String(v.type ?? ''),
    }));
    return { reachable: true, reason: `VoiceStudio ${cfg.localBase} 可达 · ${voices.length} 个音色`, voices, checkedAt: at };
  } catch (e) {
    return { reachable: false, reason: `本地 VoiceStudio（${cfg.localBase}）连不上：${(e as Error).message}`, voices: [], checkedAt: at };
  }
}

export interface TtsRoute {
  backend: 'cloud' | 'local';
  /** 真正送给 TTS 的 voice 参数 */
  voice: string;
  /** 人设 YAML 里写的本地音色 id */
  localVoice: string;
  label: string;
  ready: boolean;
  reason: string;
}

/** 构造「直连本机 VoiceStudio」的路由；顺便核对音色 id 真的存在 */
function localRoute(localVoice: string, lp: LocalVoiceProbe, suffix = ''): TtsRoute {
  const found = lp.voices.find((v) => v.id === localVoice);
  const ready = lp.reachable && Boolean(found);
  let reason: string;
  if (!lp.reachable) reason = lp.reason;
  else if (!found) reason = `VoiceStudio 里没有音色 ${localVoice}（可能还没克隆，或音色 id 变了）`;
  else reason = `本机克隆音色「${found.name}」· 直连 VoiceStudio${suffix}`;
  return {
    backend: 'local',
    voice: localVoice,
    localVoice,
    label: found ? `VoiceStudio 克隆音色「${found.name}」${suffix}` : 'VoiceStudio 本机克隆音色',
    ready,
    reason,
  };
}

function cloudRoute(
  cfg: CompanionTtsConfig,
  cloudVoice: string,
  localVoice: string,
  cloudReady: boolean,
  suffix = '',
): TtsRoute {
  const ready = cloudReady && cfg.enabled;
  return {
    backend: 'cloud',
    voice: cloudVoice,
    localVoice,
    label: `云端复刻音色 · ${cfg.model}${suffix}`,
    ready,
    reason: ready
      ? `硅基流动云端 AI TTS 可用${suffix}`
      : (cfg.reason || '云端 TTS 实测不可用'),
  };
}

/**
 * 按角色选朗读后端：
 *   1) local.preferVoices 里的角色 → 本机克隆音色优先；VoiceStudio 没起才回落到「它自己的」云端复刻音色
 *   2) 有云端复刻音色映射 → 硅基流动
 *   3) 只有本机克隆音色 → 直连 :3900
 *
 * 回落只认同一音色的云端复刻，绝不借用别人的声音；没有备份就明确置灰。
 * cloudReady 是云端实测探活结果，localProbe 是本地音色列表探活结果。
 */
export function ttsRouteFor(
  cfg: CompanionTtsConfig,
  sourcePersonaId: string,
  characterId: string,
  cloudReady: boolean,
  localProbe: LocalVoiceProbe,
): TtsRoute {
  const localVoice =
    cfg.personaVoices[sourcePersonaId] ||
    cfg.personaVoices[characterId] ||
    cfg.fallbackLocalVoice;
  const cloudVoice = cfg.voiceMap[localVoice];
  const preferLocal =
    cfg.preferLocalVoices.includes(localVoice) ||
    cfg.preferLocalVoices.includes(sourcePersonaId) ||
    cfg.preferLocalVoices.includes(characterId);

  if (preferLocal) {
    const local = localRoute(localVoice, localProbe);
    if (local.ready) return local;
    if (cloudVoice) {
      // 回落时仍用这个角色的复刻音色，声音不会变成别人
      return cloudRoute(cfg, cloudVoice, localVoice, cloudReady, '（VoiceStudio 离线回落）');
    }
    return {
      ...local,
      ready: false,
      reason: `${local.reason}；也没有这个音色的云端复刻备份，不借用别人的声音`,
    };
  }

  if (cloudVoice) return cloudRoute(cfg, cloudVoice, localVoice, cloudReady);
  return localRoute(localVoice, localProbe);
}

function isAudio(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  const head = buf.subarray(0, 12);
  return (
    head.subarray(0, 4).toString() === 'RIFF' ||
    head.subarray(0, 3).toString() === 'ID3' ||
    (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) ||
    head.subarray(0, 4).toString() === 'OggS' ||
    head.subarray(0, 4).toString() === 'fLaC' ||
    head.subarray(4, 8).toString() === 'ftyp' ||
    head.subarray(0, 4).toString('hex') === '1a45dfa3'
  );
}

/** OpenAI 兼容的 /audio/speech；硅基流动直接返回 WAV 二进制 */
export async function synthesizeCloud(
  cfg: CompanionTtsConfig,
  text: string,
  voice: string,
  timeoutMs = 30_000,
): Promise<Buffer> {
  const res = await fetch(cfg.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      input: text,
      voice,
      response_format: 'wav',
      speed: 1,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 220);
    throw new Error(`云端 TTS HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (isAudio(buf)) return buf;

  // 少数兼容端点会返回 JSON：base64 音频或音频 URL
  try {
    const doc = JSON.parse(buf.toString('utf8'));
    const raw = doc?.audio ?? doc?.data?.audio ?? doc?.url ?? doc?.data?.url;
    if (typeof raw === 'string' && raw) {
      if (/^https?:\/\//.test(raw)) {
        const r = await fetch(raw, { signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) throw new Error(`音频下载 HTTP ${r.status}`);
        const audio = Buffer.from(await r.arrayBuffer());
        if (isAudio(audio)) return audio;
      } else {
        const audio = Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
        if (isAudio(audio)) return audio;
      }
    }
    const err = doc?.error ?? doc?.message;
    if (err) throw new Error(String(err).slice(0, 220));
  } catch (e) {
    if ((e as Error).message.startsWith('云端 TTS') || (e as Error).message.startsWith('音频下载')) throw e;
  }
  throw new Error('云端 TTS 返回的不是音频');
}

/**
 * 直连本地 VoiceStudio（:3900），用克隆音色合成。
 * 不经过 3910 代理，所以翻译由 Companion 自己先做好（prepareSpeechText）。
 * 首次请求会触发 CUDA 冷启动，实测约 27 秒，超时给足 60 秒。
 */
export async function synthesizeLocal(
  cfg: CompanionTtsConfig,
  text: string,
  voice: string,
  timeoutMs = 60_000,
): Promise<Buffer> {
  const body: Record<string, unknown> = {
    model: cfg.localModel,
    input: text,
    voice,
    response_format: 'wav',
    speed: 1,
  };
  if (cfg.localLanguage) body.language = cfg.localLanguage;
  const res = await fetch(`${cfg.localBase}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 220);
    throw new Error(`VoiceStudio HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (isAudio(buf)) return buf;
  throw new Error('VoiceStudio 返回的不是音频');
}

/** 真发一次极短文本，确认 Key、模型和音色都可用（不只是"配置齐了"） */
export async function probeCloudTts(
  cfg: CompanionTtsConfig,
  timeoutMs = 12_000,
): Promise<{ ok: boolean; reason: string }> {
  if (!cfg.enabled) return { ok: false, reason: cfg.reason };
  const started = Date.now();
  try {
    const buf = await synthesizeCloud(cfg, '嗯', cfg.defaultVoice, timeoutMs);
    return { ok: true, reason: `${buf.length} 字节 WAV / ${Date.now() - started}ms` };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

// ==================== 朗读前的翻译 ====================

/**
 * 这一层是从 scripts/voice-boost.mjs 的 toTargetLanguage() 搬过来的。
 *
 * 原项目里中文回复在 3910 代理里被翻成日语口语，再交给 TTS 合成；
 * 聊天里的文字仍是中文。Companion 直连云端绕开了代理，翻译不能一起丢，
 * 否则朗读就变回中文了（日系角色用复刻音色念中文很违和）。
 * 这里自己用聊天模型翻一次，不需要本地 VoiceStudio，也不影响 QQ。
 */
export interface SpeechTranslateConfig {
  enabled: boolean;
  target: string;
  providerKey: string;
  model: string;
  endpoint: string;
  apiKey: string;
}

const LANG_NAMES: Record<string, string> = {
  ja: '日语', en: '英语', ko: '韩语', zh: '中文', fr: '法语', de: '德语',
  es: '西班牙语', ru: '俄语', pt: '葡萄牙语', it: '意大利语',
};
const KANA = /[\u3040-\u30ff]/;
const CJK = /[\u4e00-\u9fff]/;

export function loadSpeechTranslate(
  providers: Record<string, Provider>,
  root: string = PROJECT_ROOT,
): SpeechTranslateConfig {
  const proxy = readJson(path.join(root, 'config', 'voice-proxy.json'));
  const enabled = Boolean(proxy.translate?.enabled);
  const target = String(proxy.translate?.target ?? 'ja').toLowerCase();
  const providerKey = String(proxy.translator?.providerKey ?? 'deepseek');
  const model = String(proxy.translator?.model ?? 'deepseek-flash');
  const p = providers[providerKey];
  const base = p ? normalizeBaseUrl(String(p.baseURL ?? '')) : '';
  const endpoint = base ? `${base.replace(/\/+$/, '')}/chat/completions` : '';
  return { enabled, target, providerKey, model, endpoint, apiKey: p ? resolveApiKey(p) : '' };
}

export interface PreparedSpeech {
  /** 真正送给 TTS 的文本 */
  text: string;
  original: string;
  target: string;
  translated: boolean;
  note: string;
}

/**
 * 把中文回复翻成朗读用的目标语言。
 * lang: '' / 'auto' = 跟随 voice-proxy.json；'zh' = 不翻；其它语言码 = 指定语言。
 * 翻译失败一律回退原文，绝不阻断语音（和代理的行为一致）。
 */
export async function prepareSpeechText(
  cfg: SpeechTranslateConfig,
  text: string,
  lang = '',
  timeoutMs = 20_000,
): Promise<PreparedSpeech> {
  const override = String(lang || 'auto').toLowerCase();
  const target = override === 'auto' ? (cfg.enabled ? cfg.target : 'zh') : override;
  const base: PreparedSpeech = { text, original: text, target, translated: false, note: '' };

  if (target === 'zh') return { ...base, note: '朗读保持中文' };
  if (!CJK.test(text)) return { ...base, note: 'no-cjk' };
  // 已经是目标语言就别再翻（只对能识别的情况做：日语用假名判断）
  if (target === 'ja' && KANA.test(text) && !/[的了是在我你他这那么吗呢吧]/.test(text)) {
    return { ...base, note: 'already-ja' };
  }
  if (!cfg.endpoint || !cfg.apiKey) return { ...base, note: 'no-key' };

  const label = LANG_NAMES[target] ?? `语言代码为 ${target} 的语言`;
  const prompt =
    `你是同声传译。把用户给的中文聊天回复翻译成${label}，要求自然、口语化，` +
    '保留原有的语气、停顿和情绪。只输出译文本身，不要解释、不要引号、不要加原文。' +
    `如果原文已经是${label}，原样返回。`;

  try {
    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: text },
        ],
        temperature: 0.3,
        max_tokens: 1200,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ...base, note: `http-${res.status}` };
    const doc = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const out = String(doc?.choices?.[0]?.message?.content ?? '').trim();
    if (!out) return { ...base, note: 'empty' };
    return { text: out, original: text, target, translated: true, note: 'ok' };
  } catch (e) {
    return { ...base, note: `error:${(e as Error).message.slice(0, 80)}` };
  }
}
