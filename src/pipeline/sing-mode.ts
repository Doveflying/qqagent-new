/**
 * 「纯人声」还是「带配乐」。
 *
 * 用户可能把这两个词放在任何位置：`/sing 纯人声`、`唱雨爱 纯人声`、
 * `纯人声唱雨爱`、`唱《雨爱》带配乐`。所以这里只做「认出并摘掉」，
 * 剩下的部分原样交回给参数解析 —— 不在这一层做任何顺序假设。
 */

export type SingMode = 'vocal' | 'backing' | null;

/**
 * 纯人声的说法。
 *
 * 必须排在带配乐之前：`不要伴奏` 里含有 `要伴奏`，先认前者才不会认反。
 */
const VOCAL = /(纯人声|只唱人声|只要人声|光人声|干声|清唱|无伴奏|不要伴奏|不带伴奏|去掉伴奏|去掉音乐|人声就行)/;

/** 带配乐的说法 */
const BACKING = /(带伴奏|带配乐|加伴奏|要伴奏|要配乐|保留伴奏|原曲|带音乐|配乐也要)/;

/** 把命中的词摘掉，顺手清掉留下的多余标点和空格 */
function strip(text: string, word: string): string {
  return text
    .replace(word, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[，,、。\s]+|[，,、。\s]+$/g, '')
    .trim();
}

/**
 * 认出输出方式，并返回摘掉关键词之后的剩余文本。
 *
 * `mode` 为 null 表示用户没说 —— 调用方自己决定默认值（默认是带配乐）。
 */
export function parseSingMode(text: string): { mode: SingMode; rest: string } {
  const t = String(text ?? '');
  const v = t.match(VOCAL);
  if (v) return { mode: 'vocal', rest: strip(t, v[0]) };
  const b = t.match(BACKING);
  if (b) return { mode: 'backing', rest: strip(t, b[0]) };
  return { mode: null, rest: t.trim() };
}
