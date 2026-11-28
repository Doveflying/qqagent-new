/**
 * Companion 贴纸库
 *
 * 照 src/persona/stickers.ts 的四层结构缩成一份：manifest → 候选挑选 → 标记摘除 → 自动补图。
 * 素材和清单都放在 web/companion/stickers/ 下，由 Companion 自己持有 —— 不读 QQ 的
 * config/stickers/，也不会往那边写。静态路由 GET * 会直接把图片吐给浏览器。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config/loader.js';
import { emotionKey, type EmotionScore } from './emotion.js';

export const STICKER_DIR = path.join(PROJECT_ROOT, 'web', 'companion', 'stickers');
const MANIFEST = path.join(STICKER_DIR, 'manifest.json');

export interface StickerEntry {
  file: string;
  tags: string[];
  desc: string;
  useWhen: string;
  emotions: string[];
}

export interface StickerView extends StickerEntry {
  url: string;
  name: string;
}

interface Manifest {
  version?: number;
  note?: string;
  entries: StickerEntry[];
}

let cache: { at: number; entries: StickerEntry[] } | null = null;
const CACHE_TTL = 30_000;

/** 读 manifest，只保留文件真实存在的条目；改了清单最多 30 秒后自动生效 */
export function loadStickers(force = false): StickerEntry[] {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL) return cache.entries;
  let entries: StickerEntry[] = [];
  try {
    const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as Manifest;
    if (Array.isArray(m.entries)) {
      entries = m.entries
        .filter((e) => e && typeof e.file === 'string' && !e.file.includes('..') && !path.isAbsolute(e.file))
        .filter((e) => fs.existsSync(path.join(STICKER_DIR, e.file)))
        .map((e) => ({
          file: e.file,
          tags: Array.isArray(e.tags) ? e.tags.map(String) : [],
          desc: String(e.desc ?? ''),
          useWhen: String(e.useWhen ?? ''),
          emotions: Array.isArray(e.emotions) ? e.emotions.map(String) : [],
        }));
    }
  } catch {
    entries = [];
  }
  cache = { at: Date.now(), entries };
  return entries;
}

export function stickerViews(): StickerView[] {
  return loadStickers().map((e) => ({
    ...e,
    url: `/stickers/${encodeURIComponent(e.file)}`,
    name: e.desc || e.file,
  }));
}

export function findSticker(file: string): StickerEntry | undefined {
  return loadStickers().find((e) => e.file === file);
}

/**
 * 按情绪 / 标签挑一张。三级回退照 pickByLabel()：
 * 情绪精确命中 → 标签或描述模糊命中 → 全库随便一张。
 * 排除最近发过的几张，免得连着甩同一张图。
 */
export function pickSticker(label: string, hintTags: string[] = [], recent: string[] = []): StickerEntry | null {
  const all = loadStickers();
  if (!all.length) return null;
  const key = emotionKey(label);
  const pool = all.filter((e) => !recent.includes(e.file));
  const candidates = pool.length ? pool : all;

  const scored = candidates.map((e) => {
    let score = 0;
    if (e.emotions.includes(key)) score += 3;
    if (e.emotions.includes(label)) score += 3;
    for (const t of hintTags) {
      const q = t.trim().toLowerCase();
      if (!q) continue;
      if (e.tags.some((x) => x.toLowerCase().includes(q) || q.includes(x.toLowerCase()))) score += 2;
      if (e.desc.toLowerCase().includes(q)) score += 1;
    }
    return { e, score };
  });
  const best = Math.max(...scored.map((s) => s.score));
  const top = best > 0 ? scored.filter((s) => s.score === best) : scored;
  return top[Math.floor(Math.random() * top.length)]!.e;
}

const STICKER_MARKER = /\[\s*表情包\s*[:：]\s*([^\]\n]{1,30})\s*\]|【\s*表情\s*[:：]\s*([^】\n]{1,30})\s*】/g;

/** 模型输出的贴纸标记一律从正文摘掉，不能让用户看到 [表情包:xxx] 这种内部语法 */
export function extractStickerMarkers(text: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const cleaned = String(text ?? '').replace(STICKER_MARKER, (_m, a?: string, b?: string) => {
    const t = String(a ?? b ?? '').trim();
    if (t) tags.push(t);
    return '';
  });
  return { text: cleaned.replace(/\n{3,}/g, '\n\n').trim(), tags };
}

/** 给 system prompt 的候选说明：只给标签与场景，不给全部文件名 */
export function describeCandidatesForPrompt(limit = 10): string {
  const all = loadStickers();
  if (!all.length) return '';
  const tags = [...new Set(all.flatMap((e) => e.tags).filter((t) => /^[\u4e00-\u9fa5]{2,4}$/.test(t)))].slice(0, limit);
  return [
    '【表情包】',
    `- 想发贴图时，在回复最后另起一行写 [表情包:标签]，例如 [表情包:${tags[0] || '无语'}]。它会单独变成一张图片发出去，不占用正文。`,
    `- 可用标签：${tags.join(' / ') || '无语 / 开心 / 生气 / 害怕'}。`,
    '- 只在确实想用图回应时才写，一句话能说清楚就别加；正文里不要出现方括号说明。',
  ].join('\n');
}

export interface AutoStickerConfig {
  enabled: boolean;
  minIntensity: number;
  cooldownSec: number;
  probability: number;
  lastAt: number;
  /** 只在这些情绪下补图；空数组表示不限制 */
  emotions: string[];
}

/** 照 shouldAutoSendSticker()：强度闸门 + 冷却 + 概率，别每条都甩图 */
export function shouldAutoSticker(score: EmotionScore | null, cfg: AutoStickerConfig): boolean {
  if (!cfg.enabled || !score) return false;
  if (score.intensity < cfg.minIntensity) return false;
  if (cfg.emotions.length && !cfg.emotions.includes(emotionKey(score.label)) && !cfg.emotions.includes(score.label)) return false;
  if (Date.now() - cfg.lastAt < cfg.cooldownSec * 1000) return false;
  return Math.random() < cfg.probability;
}
