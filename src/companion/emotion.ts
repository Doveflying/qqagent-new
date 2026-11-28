/**
 * Companion 情绪系统
 *
 * 照 src/emotion/analyzer.ts 的 hybrid 思路，缩成桌面版：中文词典规则 + 可选 LLM 精修，
 * 四维（效价 / 唤醒 / 支配 / 强度）+ EMA 平滑 + 状态与曲线落库。
 *
 * 一个刻意的设计：规则分析零延迟，**本轮 prompt 立刻能用**；LLM 精修异步跑，
 * 只把更准的四维值写进状态与曲线，不拖慢首字。旧版把 LLM 结果只写进"上一条用户消息"，
 * 导致情绪永远滞后一轮才生效；这里修掉了，而且没增加回复延迟。
 */
import type { AppConfig } from '../core/types.js';
import type { ProviderManager } from '../llm/manager.js';

export const EMOTION_LABELS = ['开心', '难过', '生气', '焦虑', '疲惫', '惊喜', '平静'] as const;

export interface EmotionScore {
  label: string;
  /** 效价 -1..1：负面 → 正面 */
  valence: number;
  /** 唤醒 0..1：平静 → 激动 */
  arousal: number;
  /** 支配 0..1：被动 → 掌控 */
  dominance: number;
  /** 强度 0..1 */
  intensity: number;
  confidence: number;
}

export interface EmotionState extends EmotionScore {
  samples: number;
  updatedAt: number;
}

/** 中文标签 → 人设 YAML emotionModulation 的 key */
export const EMOTION_KEYS: Record<string, string> = {
  开心: 'joy', 高兴: 'joy', joy: 'joy',
  惊喜: 'surprise', surprise: 'surprise',
  难过: 'sadness', 伤心: 'sadness', sadness: 'sadness', 疲惫: 'sadness', tired: 'sadness',
  生气: 'anger', 愤怒: 'anger', anger: 'anger',
  焦虑: 'anxiety', anxiety: 'anxiety',
  平静: 'neutral', neutral: 'neutral', 'calm-happy': 'joy',
};

export function emotionKey(label: string): string {
  return EMOTION_KEYS[label] ?? label;
}

/** 情绪 → 展示色，前端画曲线 / 状态徽标用 */
export const EMOTION_COLORS: Record<string, string> = {
  开心: '#f5a623', 惊喜: '#e879b9', 难过: '#5b8ff9', 生气: '#e5484d',
  焦虑: '#9b6ef3', 疲惫: '#8c96a3', 平静: '#52b788',
};

export function emotionColor(label: string): string {
  return EMOTION_COLORS[label] ?? '#8c96a3';
}

type LexEntry = [word: string, valence: number, arousal: number, dominance: number, intensity: number];

/** [词, 效价, 唤醒, 支配, 强度]，照 analyzer.ts 的 LEXICON 收成常用口语 */
const LEXICON: LexEntry[] = [
  ['开心', 0.8, 0.6, 0.6, 0.8], ['高兴', 0.8, 0.6, 0.6, 0.8],
  ['哈哈', 0.7, 0.7, 0.6, 0.8], ['笑死', 0.8, 0.75, 0.6, 0.85],
  ['喜欢', 0.65, 0.4, 0.6, 0.7], ['太好了', 0.85, 0.7, 0.6, 0.85],
  ['谢谢', 0.45, 0.3, 0.55, 0.55], ['想你', 0.6, 0.4, 0.4, 0.7],
  ['厉害', 0.6, 0.55, 0.6, 0.7], ['可爱', 0.6, 0.45, 0.55, 0.65],
  ['难过', -0.75, 0.3, 0.25, 0.8], ['伤心', -0.8, 0.35, 0.25, 0.85],
  ['哭', -0.7, 0.45, 0.25, 0.8], ['失落', -0.6, 0.25, 0.3, 0.7],
  ['孤独', -0.6, 0.25, 0.3, 0.7], ['舍不得', -0.5, 0.35, 0.3, 0.65],
  ['生气', -0.75, 0.8, 0.7, 0.9], ['愤怒', -0.85, 0.9, 0.75, 0.95],
  ['烦', -0.55, 0.65, 0.55, 0.75], ['讨厌', -0.65, 0.6, 0.6, 0.75],
  ['气死', -0.8, 0.9, 0.7, 0.9], ['滚', -0.7, 0.85, 0.75, 0.85],
  ['焦虑', -0.5, 0.8, 0.25, 0.85], ['紧张', -0.35, 0.75, 0.3, 0.75],
  ['担心', -0.4, 0.65, 0.3, 0.7], ['害怕', -0.55, 0.7, 0.2, 0.8],
  ['怎么办', -0.3, 0.7, 0.25, 0.7], ['来不及', -0.35, 0.7, 0.3, 0.7],
  ['惊喜', 0.75, 0.85, 0.6, 0.85], ['居然', 0.3, 0.6, 0.5, 0.6],
  ['哇', 0.55, 0.7, 0.55, 0.7], ['真的吗', 0.35, 0.6, 0.5, 0.6],
  ['无语', -0.35, 0.35, 0.4, 0.65], ['离谱', -0.25, 0.55, 0.45, 0.7],
  ['累', -0.35, 0.2, 0.3, 0.65], ['困', -0.3, 0.15, 0.3, 0.6],
  ['疲惫', -0.45, 0.2, 0.25, 0.7], ['睡不着', -0.4, 0.35, 0.25, 0.7],
  ['算了', -0.3, 0.2, 0.3, 0.55], ['没劲', -0.4, 0.2, 0.3, 0.6],
];

const NEGATIONS = ['不', '没', '别', '无', '非', '并不', '不太', '一点都不'];
const INTENSIFIERS: Record<string, number> = {
  很: 1.25, 超: 1.45, 太: 1.4, 好: 1.15, 特别: 1.5, 巨: 1.45, 最: 1.4,
  有点: 0.7, 稍微: 0.6, 略: 0.65, 一点: 0.7, 不太: 0.55,
};
const FATIGUE_WORDS = ['累', '困', '疲', '熬夜', '睡不着', '没睡'];

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round = (n: number) => Math.round(n * 100) / 100;

function classify(v: number, a: number, fatigue: boolean, src: string): string {
  if (fatigue && v < 0.1 && a < 0.55) return '疲惫';
  if (v >= 0.35 && a >= 0.6) return '惊喜';
  if (v >= 0.25) return '开心';
  if (v <= -0.35 && a >= 0.55) return '生气';
  if (v <= -0.25) return '难过';
  if (a >= 0.6 && v < 0.15) return '焦虑';
  if (src.includes('无语') || src.includes('离谱')) return '疲惫';
  return '平静';
}

/** 纯规则，同步、零成本；即使 LLM 没配也能有完整情绪 */
export function analyzeByRule(text: string): EmotionScore {
  const src = String(text ?? '').slice(0, 600);
  if (!src.trim()) {
    return { label: '平静', valence: 0, arousal: 0.15, dominance: 0.5, intensity: 0.15, confidence: 0.25 };
  }

  let v = 0;
  let a = 0;
  let d = 0;
  let w = 0;
  let n = 0;
  for (const [word, wv, wa, wd, wi] of LEXICON) {
    if (!src.includes(word)) continue;
    let mul = 1;
    for (const [k, m] of Object.entries(INTENSIFIERS)) {
      if (src.includes(k + word) || src.includes(word + k)) mul = m;
    }
    let sign = 1;
    for (const neg of NEGATIONS) {
      if (src.includes(neg + word)) {
        sign = -0.8;
        break;
      }
    }
    v += wv * mul * sign * wi;
    a += wa * wi;
    d += wd * wi;
    w += wi;
    n++;
  }

  const bangs = (src.match(/[!！]/g) ?? []).length;
  const questions = (src.match(/[?？]/g) ?? []).length;
  const ellipsis = (src.match(/[…]{1,}|\.{2,}/g) ?? []).length;
  if (bangs) { a += Math.min(0.3, bangs * 0.08); w += 0.1; }
  if (questions) a += Math.min(0.2, questions * 0.05);
  if (ellipsis) { v -= 0.1; a -= 0.05; }
  if (/(.)\1{3,}/.test(src)) { w += 0.15; a += 0.1; }

  const norm = Math.max(1, n);
  const valence = clamp(v / norm, -1, 1);
  const arousal = clamp(0.2 + a / norm, 0, 1);
  const dominance = clamp(0.5 + (d / norm - 0.5) * 0.6, 0, 1);
  const intensity = clamp(n ? w / norm : 0.25, 0.1, 1);
  const fatigue = FATIGUE_WORDS.some((x) => src.includes(x));
  const vv = fatigue && valence > -0.2 ? Math.min(valence, -0.2) : valence;
  const aa = fatigue ? Math.min(arousal, 0.4) : arousal;

  return {
    label: classify(vv, aa, fatigue, src),
    valence: round(vv),
    arousal: round(aa),
    dominance: round(dominance),
    intensity: round(intensity),
    confidence: round(n ? clamp(0.45 + n * 0.12, 0.3, 0.9) : 0.3),
  };
}

const NEGATIVE_LABELS = ['难过', '生气', '焦虑', '疲惫'];
const POSITIVE_LABELS = ['开心', '惊喜'];

/** 照 auxiliary.ts 的 modulatedEmotion：数值做 EMA，标签取最新一次 */
export function smoothScore(prev: EmotionState | null, cur: EmotionScore, alpha = 0.3): EmotionScore {
  if (!prev) return cur;
  const mix = (o: number, n: number) => o * (1 - alpha) + n * alpha;
  // 标签取最新、数值做 EMA 会出现「上一轮很开心 + 这一轮很疲惫 = 效价仍是正数
  // 但标签写着疲惫」的矛盾，prompt 会照效价去「别扫兴」，正好说反。
  // 所以效价要跟最新标签站在同一边，只在同一侧继续做平滑。
  let valence = mix(prev.valence, cur.valence);
  if (NEGATIVE_LABELS.includes(cur.label)) valence = Math.min(valence, 0.1);
  else if (POSITIVE_LABELS.includes(cur.label)) valence = Math.max(valence, 0.1);
  return {
    label: cur.label,
    valence: round(valence),
    arousal: round(mix(prev.arousal, cur.arousal)),
    dominance: round(mix(prev.dominance, cur.dominance)),
    intensity: round(mix(prev.intensity, cur.intensity)),
    confidence: cur.confidence,
  };
}

const EMOTION_PROMPT = `你是一个情绪标注器。判断这句话说话人此刻的情绪，只输出一个 JSON 对象，不要解释、不要代码块。

字段：
- label：只能从 开心 / 难过 / 生气 / 焦虑 / 疲惫 / 惊喜 / 平静 里选一个
- valence：-1 到 1，负面到正面
- arousal：0 到 1，平静到激动
- dominance：0 到 1，被动到掌控
- intensity：0 到 1，情绪有多强

示例：{"label":"开心","valence":0.7,"arousal":0.6,"dominance":0.6,"intensity":0.8}`;

export type EmotionMode = 'rule' | 'hybrid' | 'llm';

/** LLM 精修。rule 模式直接跳过；hybrid 只在规则没把握时调用；失败返回 null 由调用方保留规则结果 */
export async function refineEmotion(
  pm: ProviderManager,
  fallback: AppConfig['llm']['fallback'],
  text: string,
  rule: EmotionScore,
  mode: EmotionMode,
): Promise<EmotionScore | null> {
  if (mode === 'rule') return null;
  if (mode === 'hybrid' && rule.confidence >= 0.65) return null;
  try {
    const role = pm.resolveRole('emotion');
    if (!role.provider) return null;
    const r = await pm.chat(
      [
        { role: 'system', content: EMOTION_PROMPT },
        { role: 'user', content: String(text ?? '').slice(0, 500) },
      ],
      role.provider,
      role.model,
      { purpose: 'companion-emotion', temperature: 0, maxTokens: 120, timeoutMs: 12000 },
      fallback,
    );
    const raw = r.content.trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s < 0 || e <= s) return null;
    const j = JSON.parse(raw.slice(s, e + 1)) as Record<string, unknown>;
    const rawLabel = String(j['label'] ?? '');
    const label = (EMOTION_LABELS as readonly string[]).includes(rawLabel) ? rawLabel : rule.label;
    const num = (k: string, def: number, lo: number, hi: number) => {
      const x = Number(j[k]);
      return Number.isFinite(x) ? clamp(x, lo, hi) : def;
    };
    return {
      label,
      valence: round(num('valence', rule.valence, -1, 1)),
      arousal: round(num('arousal', rule.arousal, 0, 1)),
      dominance: round(num('dominance', rule.dominance, 0, 1)),
      intensity: round(num('intensity', rule.intensity, 0, 1)),
      confidence: 0.85,
    };
  } catch {
    return null;
  }
}
