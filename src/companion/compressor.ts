/**
 * 长对话摘要压缩 —— 照 src/context/compressor.ts 的 ContextBuilder
 *
 * 老版 fitHistory 只按 8000 token 硬截断，更早的消息直接丢掉，聊久了她就"忘了"前面说过什么。
 * 这里补上原项目的分层摘要：攒够条数（或 token 压力）就把老消息压成一段要点落库，
 * 下一轮以「更早之前聊过的」进 system prompt；L1 满 8 条再合并成 L2，最多 3 层。
 *
 * 触发放在回复收尾的后台异步里（照 reply.ts 的 postProcess 队列），不增加本轮首字延迟。
 */
import type { AppConfig } from '../core/types.js';
import type { Logger } from '../core/logger.js';
import type { ProviderManager } from '../llm/manager.js';
import type { CompanionStore } from './store.js';
import type { CompanionExtras } from './extras.js';
import { estimateTokens } from './text.js';

export interface CompressDeps {
  pm: ProviderManager;
  store: CompanionStore;
  extras: CompanionExtras;
  log: Logger;
  fallback: AppConfig['llm']['fallback'];
}

export interface CompressResult {
  triggered: boolean;
  level?: number;
  msgCount?: number;
  merged?: boolean;
  reason?: string;
}

const SUMMARY_SYSTEM_PROMPT = `你是一个对话记录整理员。把下面一段聊天记录压缩成"之后还能接得上话"的要点。

要求：
1. 用第三人称写：谁说了什么、做了什么决定、提到了哪些人和事、当时气氛如何。
2. 保留具体名词、时间、地点、约定、偏好；不要写成"聊了一些事情"这种空话。
3. 不要评价、不要建议、不要编造没发生过的内容，不要写"用户""助手"这种标签。
4. 只输出要点正文，可以分条，但不要加标题、前言、总结句、代码块。
5. 控制在一百五十到三百字。`;

function buildSummaryUserPrompt(rows: Array<{ role: string; content: string }>, characterName: string): string {
  const lines = rows
    .filter((r) => r.content.trim())
    .map((r) => `${r.role === 'user' ? '对方' : characterName}：${r.content.trim().slice(0, 300)}`)
    .join('\n');
  return `以下是需要整理的聊天记录：\n\n${lines.slice(0, 6000)}`;
}

async function generate(
  deps: CompressDeps,
  system: string,
  user: string,
): Promise<string> {
  const role = deps.pm.resolveRole('summary');
  if (!role.provider) return '';
  try {
    const r = await deps.pm.chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      role.provider,
      role.model,
      { purpose: 'companion-summary', temperature: 0.2, maxTokens: 600, timeoutMs: 40000 },
      deps.fallback,
    );
    const text = r.content.trim().replace(/^```[a-zA-Z]*\s*|\s*```$/g, '').trim();
    if (!text) return '';
    return text.slice(0, 1200);
  } catch (e) {
    deps.log.warn({ err: (e as Error).message }, 'companion 摘要生成失败（不影响聊天）');
    return '';
  }
}

/** L1 满 8 条合并成 L2，L2 满 8 条合并成 L3，照 mergeSummaries() 的递归 */
async function mergeLevel(deps: CompressDeps, characterId: string, characterName: string, level: number): Promise<boolean> {
  if (level >= 3) return false;
  const items = deps.extras.oldestOfLevel(characterId, level, 8);
  if (items.length < 8) return false;
  const body = items.map((s, i) => `${i + 1}. ${s.content}`).join('\n');
  const merged = await generate(
    deps,
    `把下面 ${items.length} 段更早之前的对话要点合并成一段连贯的摘要。保留具体的人、事、时间、约定与关系变化，去掉重复，不要编造，不要写标题，控制在三百字内。`,
    `角色：${characterName}\n\n${body.slice(0, 6000)}`,
  );
  if (!merged) return false;
  deps.extras.addSummary({
    characterId,
    level: level + 1,
    content: merged,
    msgCount: items.reduce((s, x) => s + x.msgCount, 0),
    tokens: items.reduce((s, x) => s + x.tokens, 0),
  });
  deps.extras.coverSummaries(items.map((x) => x.id));
  await mergeLevel(deps, characterId, characterName, level + 1);
  return true;
}

/** 在回复收尾后台调用；force 供「立即整理」按钮手动触发 */
export async function maybeSummarize(
  deps: CompressDeps,
  characterId: string,
  characterName: string,
  force = false,
): Promise<CompressResult> {
  const { store, extras } = deps;
  if (!force && store.getSetting('summaryEnabled', '1') !== '1') {
    return { triggered: false, reason: '摘要已关闭' };
  }
  const trigger = Math.max(8, Number(store.getSetting('summaryTriggerMessages', '24')) || 24);
  const keepRecent = Math.max(4, Number(store.getSetting('summaryKeepRecent', '8')) || 8);
  const cursor = extras.getCursor(characterId, 'summaryMsgId');
  const fresh = store.listMessagesSinceId(characterId, cursor, 400).filter((m) => !m.summarized);
  if (fresh.length < 4) return { triggered: false, reason: '还没有可整理的消息' };

  const tokens = fresh.reduce((s, m) => s + estimateTokens(m.content) + 8, 0);
  if (!force && fresh.length < trigger && tokens < 6000) {
    return { triggered: false, reason: `未达阈值（${fresh.length}/${trigger} 条，约 ${tokens} tokens）` };
  }

  // 最近 keepRecent 条留在上下文里，不压；只有更早的进摘要
  const compressible = fresh.slice(0, Math.max(0, fresh.length - keepRecent));
  if (compressible.length < 4) {
    return { triggered: false, reason: '新消息还不够多，再聊几句' };
  }

  const rows = compressible.map((m) => ({ role: m.role, content: m.content }));
  const summary = await generate(deps, SUMMARY_SYSTEM_PROMPT, buildSummaryUserPrompt(rows, characterName));
  if (!summary) return { triggered: false, reason: '模型没返回摘要' };

  const last = compressible[compressible.length - 1]!;
  const used = compressible.reduce((s, m) => s + estimateTokens(m.content) + 8, 0);
  extras.addSummary({
    characterId,
    level: 1,
    content: summary,
    msgFromId: compressible[0]!.id,
    msgToId: last.id,
    msgCount: compressible.length,
    tokens: used,
  });
  extras.markSummarized(characterId, last.id);
  extras.setCursor(characterId, 'summaryMsgId', last.id);
  const merged = await mergeLevel(deps, characterId, characterName, 1);
  deps.log.info({ characterId, msgCount: compressible.length, tokens: used, merged }, 'companion 生成对话摘要');
  return { triggered: true, level: 1, msgCount: compressible.length, merged };
}

/** 给 prompt 的摘要文本；没有就返回空数组 */
export function summaryTexts(extras: CompanionExtras, characterId: string): string[] {
  return extras.activeSummaries(characterId, 3).map((s) => s.content);
}
