/**
 * QQ 侧只读桥接
 *
 * 单向：App 能读 QQ 的用户画像与人格，QQ 永远不知道 App 存在。
 *
 * 安全边界由 SQLite 保证 —— 连接以 readOnly 打开，任何写入都会被
 * 数据库直接拒绝，而不是靠这里"记得不要写"。本文件里也只出现 SELECT。
 *
 * WAL 模式下的只读连接读的是已提交快照，不会阻塞 QQ 进程的写入；
 * 如果 QQ 没在跑、库被删、表结构变了，全部降级为"拿不到画像"，
 * 上层照常聊天 —— 这是刻意的软依赖设计。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import YAML from 'yaml';
import { PROJECT_ROOT } from '../config/loader.js';

export const BRAIN_DB_PATH = path.join(PROJECT_ROOT, 'data', 'brain.db');

export interface QqFact {
  content: string;
  factType: string;
  keywords: string;
  confidence: number;
  shareable: boolean;
}

export interface QqProfile {
  available: boolean;
  reason: string;
  qqId: number | null;
  nickname: string;
  notes: string;
  messageCount: number;
  facts: QqFact[];
  readAt: number;
}

export interface QqPersonaBrief {
  id: string;
  name: string;
  description: string;
  emoji: string;
  /** 最终可用的设定原文：YAML 有 systemPrompt 就用它，否则由 structured 拼出来 */
  systemPrompt: string;
  temperature: number;
  examples: Array<{ user: string; assistant: string }>;
  /** 按情绪调语气的映射，shiori / arisa 这类深度人设才有 */
  emotionModulation: Record<string, string>;
  /** 结构化设定原文，便于排查"为什么她不像" */
  structured: {
    identity: string;
    speakingStyle: string;
    interactionStyle: string;
    answerPrinciples: string;
    emotionalStyle: string;
  };
  maxTokens: number;
}

/**
 * 有些人格没有 systemPrompt，而是把设定拆成 structured 五段。
 * 这种人设通常更细（志绪理的 identity 有 1700 字），必须原样拼进来，
 * 不能当成空人格 —— 之前就是这么把两个最用心的角色读成白纸的。
 */
function composeStructured(name: string, s: QqPersonaBrief['structured']): string {
  const parts: string[] = [];
  if (s.identity) parts.push(`【你是谁】\n${s.identity}`);
  if (s.speakingStyle) parts.push(`【怎么说话】\n${s.speakingStyle}`);
  if (s.interactionStyle) parts.push(`【怎么和对方相处】\n${s.interactionStyle}`);
  if (s.answerPrinciples) parts.push(`【回答原则】\n${s.answerPrinciples}`);
  if (s.emotionalStyle) parts.push(`【情绪怎么表达】\n${s.emotionalStyle}`);
  return parts.length ? `你叫「${name}」。\n\n${parts.join('\n\n')}` : '';
}

const EMPTY: QqProfile = {
  available: false,
  reason: '未读取',
  qqId: null,
  nickname: '',
  notes: '',
  messageCount: 0,
  facts: [],
  readAt: 0,
};

/** 短连接 + 30 秒缓存：既保证读到 QQ 刚提交的新事实，又不会每次聊天都开库 */
const CACHE_TTL = 30_000;

export class QqBridge {
  private cache = new Map<number, { at: number; profile: QqProfile }>();

  /** 数据库是否可读（不抛错，只用于界面提示） */
  health(): { ok: boolean; path: string; reason: string } {
    if (!fs.existsSync(BRAIN_DB_PATH)) {
      return { ok: false, path: BRAIN_DB_PATH, reason: '还没有 brain.db，说明 QQ 机器人没跑过' };
    }
    try {
      const db = new DatabaseSync(BRAIN_DB_PATH, { readOnly: true });
      try {
        db.prepare('SELECT 1 FROM memory_facts LIMIT 1').get();
        return { ok: true, path: BRAIN_DB_PATH, reason: '' };
      } finally {
        db.close();
      }
    } catch (e) {
      return { ok: false, path: BRAIN_DB_PATH, reason: (e as Error).message };
    }
  }

  /**
   * 读取某个 QQ 号的画像。
   * 任何异常都返回 available:false，调用方不需要 try/catch。
   */
  getProfile(qqId: number | null, opts?: { force?: boolean; limit?: number }): QqProfile {
    if (!qqId) return { ...EMPTY, reason: '还没设置「我是谁」的 QQ 号' };
    const cached = this.cache.get(qqId);
    if (!opts?.force && cached && Date.now() - cached.at < CACHE_TTL) return cached.profile;

    const profile = this.readProfile(qqId, opts?.limit ?? 60);
    this.cache.set(qqId, { at: Date.now(), profile });
    return profile;
  }

  private readProfile(qqId: number, limit: number): QqProfile {
    if (!fs.existsSync(BRAIN_DB_PATH)) {
      return { ...EMPTY, qqId, reason: 'brain.db 不存在' };
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(BRAIN_DB_PATH, { readOnly: true });

      const user = db
        .prepare('SELECT nickname, notes, message_count FROM users WHERE user_id = ?')
        .get(qqId) as unknown as { nickname?: string; notes?: string; message_count?: number } | undefined;

      // 事实按「置信度高 + 身份类优先 + 最近更新」排序。
      // shareable=1 是 QQ 侧标记的"可跨会话共享"，本来就是给别的场景用的，
      // 这里多给一点权重，但不过滤 —— 画像越全，角色越像认识你。
      const rows = db
        .prepare(
          `SELECT content, fact_type, keywords, confidence, shareable
           FROM memory_facts
           WHERE user_id = ?
           ORDER BY shareable DESC, confidence DESC, updated_at DESC
           LIMIT ?`,
        )
        .all(qqId, limit) as unknown as Array<{
        content: string;
        fact_type: string;
        keywords: string;
        confidence: number;
        shareable: number;
      }>;

      const facts: QqFact[] = rows.map((r) => ({
        content: r.content,
        factType: r.fact_type,
        keywords: r.keywords ?? '',
        confidence: r.confidence,
        shareable: r.shareable === 1,
      }));

      return {
        available: true,
        reason: '',
        qqId,
        nickname: user?.nickname ?? '',
        notes: user?.notes ?? '',
        messageCount: user?.message_count ?? 0,
        facts,
        readAt: Date.now(),
      };
    } catch (e) {
      return { ...EMPTY, qqId, reason: `读取失败：${(e as Error).message}` };
    } finally {
      try {
        db?.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
  }

  /** QQ 那边的 config/personas/*.yaml，用于一键导入成好友 */
  listPersonas(): QqPersonaBrief[] {
    const dir = path.join(PROJECT_ROOT, 'config', 'personas');
    if (!fs.existsSync(dir)) return [];
    const out: QqPersonaBrief[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.yaml') && !name.endsWith('.yml')) continue;
      try {
        const raw = YAML.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown> | null;
        if (!raw || typeof raw !== 'object') continue;

        const examples = Array.isArray(raw['examples'])
          ? (raw['examples'] as Array<Record<string, unknown>>)
              .filter((e) => typeof e['user'] === 'string' && typeof e['assistant'] === 'string')
              .map((e) => ({ user: String(e['user']), assistant: String(e['assistant']) }))
          : [];

        const st = (raw['structured'] ?? {}) as Record<string, unknown>;
        const structured = {
          identity: String(st['identity'] ?? ''),
          speakingStyle: String(st['speakingStyle'] ?? ''),
          interactionStyle: String(st['interactionStyle'] ?? ''),
          answerPrinciples: String(st['answerPrinciples'] ?? ''),
          emotionalStyle: String(st['emotionalStyle'] ?? ''),
        };

        const personaName = String(raw['name'] ?? raw['id'] ?? name);
        const explicit = String(raw['systemPrompt'] ?? '').trim();
        // 有 systemPrompt 就用；没有就从 structured 拼。两者都空才是真的空人格
        const systemPrompt = explicit || composeStructured(personaName, structured);

        const emo = (raw['emotionModulation'] ?? {}) as Record<string, unknown>;
        const emotionModulation: Record<string, string> = {};
        for (const [k, v] of Object.entries(emo)) {
          if (typeof v === 'string' && v.trim()) emotionModulation[k] = v.trim();
        }

        out.push({
          id: String(raw['id'] ?? name.replace(/\.ya?ml$/, '')),
          name: personaName,
          description: String(raw['description'] ?? ''),
          emoji: String(raw['emoji'] ?? ''),
          systemPrompt,
          temperature: typeof raw['temperature'] === 'number' ? raw['temperature'] : 0.8,
          examples,
          emotionModulation,
          structured,
          maxTokens: typeof raw['maxTokens'] === 'number' ? raw['maxTokens'] : 0,
        });
      } catch {
        // 单个 YAML 坏了不该影响其它人格
      }
    }
    return out;
  }

  invalidate(qqId?: number): void {
    if (qqId) this.cache.delete(qqId);
    else this.cache.clear();
  }
}
