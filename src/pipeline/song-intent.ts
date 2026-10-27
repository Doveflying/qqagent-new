/**
 * 从自然语言里认出「给这首歌起名」和「点歌」两种意图。
 *
 * 难点不是识别，是**不误伤正常聊天**：
 *   「你唱歌真好听」「这首叫什么来着」「唱得我鸡皮疙瘩起来了」
 * 都不能被当成点歌。所以这里的原则是宁可不认，也不乱认 ——
 * 点歌的候选词最终还要拿去和点歌本比对，对不上就交回给模型正常回复。
 */

/** 名字里不该出现的疑问/感叹成分 */
const QUESTION_WORDS = /[?？]|什么|啥|哪个|哪首|吗|么样|怎么样|来着/;

/** 太长的肯定不是歌名 */
const MAX_NAME_LEN = 30;

/**
 * 看着像「这首歌是周杰伦的」这种，其实是在说歌手/原唱，不是在起名。
 *
 * 这类误判的代价不只是记错一首歌 —— 一旦接管，模型就不回话了，
 * 用户会以为她没听懂。所以宁可放过，也不能认错。
 */
const NOT_A_NAME = /(的|了)$|歌手|原唱|翻唱|的歌|唱的|好听|难听/;

function clean(raw: string): string {
  return raw
    .replace(/[《》〈〉「」『』【】"'“”‘’]/g, '')
    .replace(/^[，,、。\s]+|[，,、。\s!！~～]+$/g, '')
    .replace(/(吧|啊|呀|哦|喔|哈|呢|嘛)+$/g, '')
    .trim();
}

/**
 * 「这首叫雨爱司凤版」→ "雨爱司凤版"
 *
 * 只在明确的起名句式上返回，其它一律 null。
 */
export function detectSongNaming(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 80) return null;
  // 疑问句不是在起名
  if (QUESTION_WORDS.test(t)) return null;

  const patterns: RegExp[] = [
    // 这首叫X / 这首歌叫X / 这个叫X / 这首歌的名字是X
    /^(?:这首|这个|这歌|这首歌|那首|那个|它)(?:歌)?(?:的)?(?:名字)?(?:叫做|叫|是)\s*(.+)$/,
    // 记住这首叫X / 记一下这首歌叫X
    /^(?:记住|记一下|记下|帮我记)[，,]?\s*(?:这首|这个|这歌|这首歌)(?:歌)?(?:叫|是|叫做)\s*(.+)$/,
    // 名字叫X / 歌名是X
    /^(?:名字|歌名)(?:叫做|叫|是)\s*(.+)$/,
  ];

  for (const re of patterns) {
    const m = t.match(re);
    if (!m) continue;
    const name = clean(m[1] ?? '');
    if (!name || name.length > MAX_NAME_LEN) return null;
    if (QUESTION_WORDS.test(name)) return null;
    if (NOT_A_NAME.test(name)) return null;
    return name;
  }
  return null;
}

/**
 * 「唱雨爱司凤版」→ "雨爱司凤版"
 *
 * 返回的只是**候选**，调用方必须拿它去点歌本里查 ——
 * 查不到就当没这回事，交回给模型正常回复。
 */
export function detectSongRequest(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 60) return null;
  if (QUESTION_WORDS.test(t)) return null;

  const patterns: RegExp[] = [
    /^(?:给我|帮我|再)?唱(?:一首|一个|个|一下|一遍|首)?\s*(.+)$/,
    /^来(?:一首|一个|个|一下)\s*(.+)$/,
    /^(?:我想听|想听)(?:你)?唱\s*(.+)$/,
  ];

  for (const re of patterns) {
    const m = t.match(re);
    if (!m) continue;
    const name = clean(m[1] ?? '');
    if (!name || name.length > MAX_NAME_LEN) continue;
    // 「唱得很好听」「唱得不错」是评价不是点歌
    if (/^[得的]/.test(name)) continue;
    if (/^(完|了|起来|上去|下去|出来|给我听)/.test(name)) continue;
    if (QUESTION_WORDS.test(name)) continue;
    return name;
  }
  return null;
}

/** 确认词。必须很短，避免把一句正常的话当成"是" */
export function isAffirmative(text: string): boolean {
  const t = text.trim().replace(/[。，,！!~～\s]/g, '');
  if (!t || t.length > 6) return false;
  return /^(对|是|是的|对啊|对的|嗯|嗯嗯|恩|好|好的|好啊|可以|行|没问题|没错|唱|唱吧|要|来吧|就它|就是它)+$/.test(t);
}

/** 否定词 */
export function isNegative(text: string): boolean {
  const t = text.trim().replace(/[。，,！!~～\s]/g, '');
  if (!t || t.length > 8) return false;
  return /^(不|不是|不对|不要|不用|别|算了|换一个|换一首|不是这个)/.test(t);
}
