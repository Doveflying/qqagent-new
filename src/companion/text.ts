/**
 * 文本工具
 *
 * 这三个函数照抄自原项目（src/pipeline/reply.ts、src/memory/retriever.ts、
 * src/memory/store.ts）。没有直接 import，是因为那些模块会把 OneBot 客户端、
 * 会话调度器一起拉进来 —— Companion 不需要它们，复制一份更干净。
 * 逻辑保持一致，改的时候两边要一起改。
 */

/** 清理模型输出：去引号包裹、角色前缀、markdown 标记 */
export function cleanReply(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('「') && s.endsWith('」'))) {
    if (s.length > 2 && !s.slice(1, -1).includes(s[0]!)) s = s.slice(1, -1);
  }
  s = s.replace(/^(assistant|AI|机器人|回答|回复)\s*[:：]\s*/i, '');
  s = s.replace(/^```[\w]*\s*/i, '').replace(/```\s*$/, '');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/\*\*(.+?)\*\*/g, '$1');
  s = s.replace(/^[-*]\s+/gm, '· ');
  // 整行的括号旁白（舞台提示）不是聊天内容，删掉；顺手压掉多余空行
  s = s.replace(/^[ \t]*[（(][^）)\n]{0,40}[）)][ \t]*$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 从消息里提检索词：中文按 2 字切、去停用词，英文整词 */
export function extractQueryTerms(text: string): string {
  const stop = new Set([
    '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '与', '就',
    '不', '也', '都', '很', '会', '要', '把', '被', '让', '给', '吗', '呢', '吧', '啊', '呀', '哦',
    '嗯', '什么', '怎么', '为什么', '哪个', '可以', '一个', '一下', '现在', '今天', '昨天', '明天',
  ]);

  const words: string[] = [];
  const cjkRe = /[\u4e00-\u9fff]{2,}/g;
  let m: RegExpExecArray | null;
  while ((m = cjkRe.exec(text)) !== null) {
    const w = m[0];
    if (w.length <= 3) {
      if (!stop.has(w)) words.push(w);
    } else {
      for (let i = 0; i < w.length - 1; i++) {
        const gram = w.slice(i, i + 2);
        if (!stop.has(gram)) words.push(gram);
      }
    }
  }
  const latinRe = /[A-Za-z][A-Za-z0-9_.+-]{1,}/g;
  while ((m = latinRe.exec(text)) !== null) words.push(m[0]);

  return [...new Set(words)].slice(0, 15).join(' ');
}

/** 粗估 token：中文按 1.6 字一个，其余按 3.5 字符一个 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.6 + other / 3.5);
}
