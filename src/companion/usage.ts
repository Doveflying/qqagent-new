/**
 * 用量 / 成本 / 健康中心 —— 照 src/server/usage-report.ts 与 health.ts
 *
 * 数据源是 companion.db 的 llm_calls（ProviderManager.attachUsageStore 自动落），
 * 和 QQ 的 brain.db 完全分开。单价与预算放 config/companion-usage.json，
 * 不读 QQ 的 config/usage.json，改这边不会动到 3081 面板。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PROJECT_ROOT } from '../config/loader.js';

const USAGE_PATH = path.join(PROJECT_ROOT, 'config', 'companion-usage.json');

interface Pricing { input: number; output: number }

interface UsageConfig {
  currency: string;
  unit: number;
  pricing: Record<string, Pricing>;
  budget: { daily: number; monthly: number; alertRatio: number };
  note?: string;
}

const DEFAULT_CONFIG: UsageConfig = {
  currency: 'CNY',
  unit: 1_000_000,
  pricing: { '*': { input: 2, output: 8 } },
  budget: { daily: 2, monthly: 30, alertRatio: 0.8 },
};

export function loadUsageConfig(): UsageConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8')) as Partial<UsageConfig>;
    return {
      currency: raw.currency ?? DEFAULT_CONFIG.currency,
      unit: Number(raw.unit) || DEFAULT_CONFIG.unit,
      pricing: raw.pricing && Object.keys(raw.pricing).length ? raw.pricing : DEFAULT_CONFIG.pricing,
      budget: { ...DEFAULT_CONFIG.budget, ...(raw.budget ?? {}) },
      note: raw.note,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function priceFor(cfg: UsageConfig, provider: string, model: string): Pricing {
  return cfg.pricing[`${provider}/${model}`] ?? cfg.pricing[model] ?? cfg.pricing['*'] ?? { input: 0, output: 0 };
}

function costOf(cfg: UsageConfig, provider: string, model: string, input: number, output: number): number {
  const p = priceFor(cfg, provider, model);
  return (input * p.input + output * p.output) / cfg.unit;
}

export const PURPOSE_LABELS: Record<string, string> = {
  'companion-chat': '聊天', 'companion-proactive': '主动消息', 'companion-emotion': '情绪识别',
  'companion-facts': '记忆抽取', 'companion-summary': '对话摘要', 'companion-vision': '图片理解',
  'companion-moment': '空间动态', 'companion-comment': '评论回复', 'companion-persona': '人设生成',
  asr: '语音识别', tts: '语音合成', chat: '对话', vision: '视觉', summary: '摘要', facts: '事实抽取',
};

export interface Bucket { calls: number; promptTokens: number; completionTokens: number; cost: number }

export interface UsageReport {
  generatedAt: number;
  currency: string;
  today: Bucket;
  month: Bucket;
  total: Bucket & { since: number };
  budget: {
    daily: number; monthly: number; alertRatio: number;
    todayCost: number; monthCost: number;
    todayRatio: number; monthRatio: number;
    level: 'ok' | 'warn' | 'over' | 'unset';
  };
  spike: boolean;
  failures24h: number;
  byModel: Array<{ provider: string; model: string } & Bucket>;
  byPurpose: Array<{ purpose: string; label: string } & Bucket>;
  days: Array<{ date: string } & Bucket>;
  pricing: Record<string, Pricing>;
}

type Row = Record<string, unknown>;

function readCalls(db: DatabaseSync, since: number): Row[] {
  try {
    return db.prepare('SELECT * FROM llm_calls WHERE created_at>=?').all(since) as unknown as Row[];
  } catch {
    // attachUsageStore 还没建表（比如刚装好一次都没调用过模型）
    return [];
  }
}

const emptyBucket = (): Bucket => ({ calls: 0, promptTokens: 0, completionTokens: 0, cost: 0 });

function addCall(b: Bucket, r: Row, cfg: UsageConfig): void {
  const provider = String(r['provider'] ?? '');
  const model = String(r['model'] ?? '');
  const input = Number(r['prompt_tokens'] ?? 0);
  const output = Number(r['completion_tokens'] ?? 0);
  b.calls++;
  b.promptTokens += input;
  b.completionTokens += output;
  b.cost += costOf(cfg, provider, model, input, output);
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const r2 = (n: number) => Math.round(n * 10000) / 10000;

export function buildUsageReport(db: DatabaseSync, now = Date.now()): UsageReport {
  const cfg = loadUsageConfig();
  const d = new Date(now);
  const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const startMonth = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const weekAgo = startToday - 6 * 86400000;
  const days14 = startToday - 13 * 86400000;
  const day24 = now - 86400000;
  const rows = readCalls(db, Math.min(days14, startMonth, day24));

  const today = emptyBucket();
  const month = emptyBucket();
  const total = { ...emptyBucket(), since: rows.length ? Math.min(...rows.map((r) => Number(r['created_at'] ?? now))) : now };
  const modelMap = new Map<string, Bucket & { provider: string; model: string }>();
  const purposeMap = new Map<string, Bucket & { purpose: string }>();
  const dayMap = new Map<string, Bucket>();
  let failures24h = 0;

  for (let i = 0; i < 14; i++) dayMap.set(dayKey(startToday - i * 86400000), emptyBucket());

  for (const r of rows) {
    const at = Number(r['created_at'] ?? 0);
    const provider = String(r['provider'] ?? '');
    const model = String(r['model'] ?? '');
    const purpose = String(r['purpose'] ?? 'chat');
    const input = Number(r['prompt_tokens'] ?? 0);
    const output = Number(r['completion_tokens'] ?? 0);
    const cost = costOf(cfg, provider, model, input, output);

    addCall(total, r, cfg);
    if (at >= startToday) addCall(today, r, cfg);
    if (at >= startMonth) addCall(month, r, cfg);
    if (at >= day24 && Number(r['success'] ?? 1) === 0) failures24h++;

    if (at >= weekAgo) {
      const mk = `${provider}/${model}`;
      if (!modelMap.has(mk)) modelMap.set(mk, { provider, model, ...emptyBucket() });
      const mb = modelMap.get(mk)!;
      mb.calls++; mb.promptTokens += input; mb.completionTokens += output; mb.cost += cost;

      if (!purposeMap.has(purpose)) purposeMap.set(purpose, { purpose, ...emptyBucket() });
      const pb = purposeMap.get(purpose)!;
      pb.calls++; pb.promptTokens += input; pb.completionTokens += output; pb.cost += cost;
    }
    if (at >= days14) {
      const k = dayKey(at);
      if (!dayMap.has(k)) dayMap.set(k, emptyBucket());
      const dbk = dayMap.get(k)!;
      dbk.calls++; dbk.promptTokens += input; dbk.completionTokens += output; dbk.cost += cost;
    }
  }

  const daily = Number(cfg.budget.daily) || 0;
  const monthly = Number(cfg.budget.monthly) || 0;
  const todayRatio = daily > 0 ? today.cost / daily : 0;
  const monthRatio = monthly > 0 ? month.cost / monthly : 0;
  const alert = cfg.budget.alertRatio || 0.8;
  let level: UsageReport['budget']['level'] = 'unset';
  if (daily > 0 || monthly > 0) {
    level = 'ok';
    if (todayRatio >= 1 || monthRatio >= 1) level = 'over';
    else if (todayRatio >= alert || monthRatio >= alert) level = 'warn';
  }

  const prior7 = [...dayMap.entries()]
    .filter(([k]) => k < dayKey(startToday))
    .slice(-7)
    .reduce((s, [, b]) => s + b.calls, 0) / 7;
  const spike = prior7 > 0 && today.calls >= prior7 * 2.5;

  return {
    generatedAt: now,
    currency: cfg.currency,
    today: { ...today, cost: r2(today.cost) },
    month: { ...month, cost: r2(month.cost) },
    total: { ...total, cost: r2(total.cost) },
    budget: {
      daily, monthly, alertRatio: alert,
      todayCost: r2(today.cost), monthCost: r2(month.cost),
      todayRatio: r2(todayRatio), monthRatio: r2(monthRatio), level,
    },
    spike,
    failures24h,
    byModel: [...modelMap.values()]
      .map((b) => ({ ...b, cost: r2(b.cost) }))
      .sort((a, b) => b.calls - a.calls),
    byPurpose: [...purposeMap.values()]
      .map((b) => ({ ...b, label: PURPOSE_LABELS[b.purpose] ?? b.purpose, cost: r2(b.cost) }))
      .sort((a, b) => b.calls - a.calls),
    days: [...dayMap.entries()]
      .map(([date, b]) => ({ date, ...b, cost: r2(b.cost) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    pricing: cfg.pricing,
  };
}

// ==================== 健康中心 ====================

export interface HealthCheck {
  key: string;
  label: string;
  weight: number;
  /** 0..100 */
  score: number;
  detail: string;
}

export interface HealthInput {
  chatReady: boolean;
  ttsReady: boolean;
  asrReady: boolean;
  visionReady: boolean;
  schedulerRunning: boolean;
  schedulerError: string;
  pendingReplies: number;
  dbBytes: number;
  memoryCount: number;
  summaryCount: number;
}

export interface HealthSnapshot {
  generatedAt: number;
  score: number;
  level: 'good' | 'fair' | 'poor';
  checks: HealthCheck[];
  summary: string;
}

export function buildHealth(db: DatabaseSync, input: HealthInput, now = Date.now()): HealthSnapshot {
  const calls = readCalls(db, now - 86400000);
  const ok = calls.filter((r) => Number(r['success'] ?? 1) === 1).length;
  const rate = calls.length ? ok / calls.length : 1;
  const checks: HealthCheck[] = [
    {
      key: 'llm', label: '模型调用', weight: 30,
      score: Math.round((input.chatReady ? 60 : 0) + rate * 40),
      detail: `24h 内 ${calls.length} 次调用，成功 ${ok} 次${input.chatReady ? '' : ' · 主对话模型未配置'}`,
    },
    {
      key: 'speech', label: '语音能力', weight: 15,
      score: Math.round(((input.ttsReady ? 1 : 0) + (input.asrReady ? 1 : 0)) / 2 * 100),
      detail: `朗读 ${input.ttsReady ? '可用' : '不可用'} · 转写 ${input.asrReady ? '可用' : '不可用'}`,
    },
    {
      key: 'vision', label: '图片理解', weight: 10,
      score: input.visionReady ? 100 : 40,
      detail: input.visionReady ? '视觉模型已配置' : '未配置视觉模型，发图会当作没发',
    },
    {
      key: 'tasks', label: '后台调度', weight: 15,
      score: !input.schedulerRunning ? 20 : input.schedulerError ? 55 : input.pendingReplies > 6 ? 70 : 100,
      detail: !input.schedulerRunning ? '调度器未运行' : input.schedulerError ? `上轮出错：${input.schedulerError.slice(0, 60)}` : `待办 ${input.pendingReplies} 条`,
    },
    {
      key: 'storage', label: '数据存储', weight: 15,
      score: input.dbBytes > 500 * 1024 * 1024 ? 60 : 100,
      detail: `companion.db ${(input.dbBytes / 1024 / 1024).toFixed(1)} MB`,
    },
    {
      key: 'memory', label: '记忆与摘要', weight: 15,
      score: input.memoryCount + input.summaryCount > 0 ? 100 : 60,
      detail: `长期记忆 ${input.memoryCount} 条 · 对话摘要 ${input.summaryCount} 条`,
    },
  ];
  const score = Math.round(checks.reduce((s, c) => s + c.score * c.weight, 0) / checks.reduce((s, c) => s + c.weight, 0));
  const level = score >= 85 ? 'good' : score >= 65 ? 'fair' : 'poor';
  return {
    generatedAt: now,
    score,
    level,
    checks,
    summary: level === 'good' ? '一切正常' : level === 'fair' ? '部分能力待补齐' : '有关键能力不可用',
  };
}
