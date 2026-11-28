/**
 * 头像：三级降级
 *   1. 用户自己填（上传 / 图片地址）—— 前端处理，这里只做兜底
 *   2. 调图像模型生成
 *   3. 首字 + 固定配色（永不失败）
 *
 * 图像接口走 OpenAI 兼容的 /images/generations，
 * 硅基流动、智谱（cogview）都支持；不同家返回结构略有差异，都兼容。
 * 生成的图会下载到本地，避免第三方临时 URL 过期后头像变空白。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PROJECT_ROOT } from '../config/loader.js';

export const AVATAR_DIR = path.join(PROJECT_ROOT, 'runtime', 'companion', 'avatars');

/** 首字色板：浅底 + 深字，保证在白底列表里也清楚 */
const PALETTE = [
  { bg: '#DCE7F8', fg: '#1F3F6E' },
  { bg: '#E6DEF5', fg: '#3B2A63' },
  { bg: '#D9EFE6', fg: '#17453A' },
  { bg: '#FBE3DC', fg: '#6A2A17' },
  { bg: '#F8E5EC', fg: '#6B2338' },
  { bg: '#F7EBCF', fg: '#5C3F0B' },
  { bg: '#E2EEE0', fg: '#2C4425' },
  { bg: '#E0E9EE', fg: '#26414F' },
];

export function pickColor(seed: string): { bg: string; fg: string } {
  const h = createHash('sha1').update(seed || 'x').digest();
  return PALETTE[h[0]! % PALETTE.length]!;
}

/** 取用于显示的首字：中文取第一字，英文取首字母大写 */
export function initialOf(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return '?';
  const first = [...trimmed][0]!;
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export interface AvatarResult {
  /** auto = 前端画首字色块；file = 本地图片路径 */
  type: 'auto' | 'file';
  value: string;
  color: string;
  warning?: string;
}

interface ImageCallOptions {
  baseURL: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  size?: string;
  timeoutMs?: number;
}

/** 把模型返回的 url / b64 落成本地文件 */
async function persist(data: { url?: string; b64?: string }, id: string): Promise<string | undefined> {
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const file = path.join(AVATAR_DIR, `${id}.png`);
  try {
    if (data.b64) {
      fs.writeFileSync(file, Buffer.from(data.b64, 'base64'));
      return `/avatars/${id}.png`;
    }
    if (data.url) {
      if (data.url.startsWith('data:')) {
        const b64 = data.url.split(',')[1] ?? '';
        if (!b64) return undefined;
        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
        return `/avatars/${id}.png`;
      }
      const res = await fetch(data.url);
      if (!res.ok) return undefined;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 512) return undefined;
      fs.writeFileSync(file, buf);
      return `/avatars/${id}.png`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 调一次图像接口，成功返回可持久化的 url/b64 */
export async function generateImage(opts: ImageCallOptions, prompt: string): Promise<{ url?: string; b64?: string } | null> {
  const base = opts.baseURL.replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 90_000);
  try {
    const res = await fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}`, ...(opts.headers ?? {}) },
      body: JSON.stringify({
        model: opts.model,
        prompt,
        n: 1,
        size: opts.size ?? '1024x1024',
        // 有的家认 response_format，有的忽略，无害
        response_format: 'url',
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;

    // 硅基流动 / OpenAI: { images:[{url}] } 或 { data:[{url|b64_json}] }
    const images = (json['images'] ?? json['data']) as Array<Record<string, unknown>> | undefined;
    const first = images?.[0];
    if (!first) return null;
    const url = typeof first['url'] === 'string' ? first['url'] : undefined;
    const b64 = typeof first['b64_json'] === 'string' ? first['b64_json'] : undefined;
    if (url || b64) return { url, b64 };
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 给角色铺一个稳定的默认色（即使后来换成图片，列表里也有一致的主题色） */
export function defaultColorFor(name: string): string {
  return pickColor(name).bg;
}

/** 生成头像并落盘；任何一步失败都退回首字色块 */
export async function makeAvatar(
  params: { id: string; name: string; identity: string; traits: string[]; style?: string },
  api?: ImageCallOptions,
): Promise<AvatarResult> {
  const color = defaultColorFor(params.name);
  if (!api) return { type: 'auto', value: '', color };

  const prompt = [
    '肖像特写，正方形构图，正面略侧，视线看向镜头。',
    `角色：${params.name}，${params.identity || '年轻人'}。`,
    params.traits.length ? `气质关键词：${params.traits.join('、')}。` : '',
    params.style ? `画风：${params.style}。` : '画风：干净细腻的半写实插画，柔和自然光，浅色背景。',
    '画面只画一个人，不出现文字、水印、边框。',
  ]
    .filter(Boolean)
    .join('');

  const r = await generateImage(api, prompt);
  if (!r) return { type: 'auto', value: '', color, warning: '图像模型没有返回可用结果，已用首字头像' };
  const saved = await persist(r, params.id);
  if (!saved) return { type: 'auto', value: '', color, warning: '头像下载失败，已用首字头像' };
  return { type: 'file', value: saved, color };
}
