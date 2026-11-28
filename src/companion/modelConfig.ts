/**
 * Companion 自己的模型接入配置（P2）
 *
 * 只写 config/companion-models.json —— 绝不改 QQ 的 app.yaml / providers.yaml /
 * providers.local.yaml。加载时把这份覆盖叠到 QQ 的 llm 配置副本上，
 * 新建一个 ProviderManager，QQ 的 3081 进程和配置文件完全不受影响。
 *
 * 空字符串 = 跟随 QQ 配置。因为 resolveRole 的规则是「model 空且 provider 是默认
 * provider 时继承 defaultModel」，留空反而能正确回到 QQ 的默认模型。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../core/types.js';
import { PROJECT_ROOT } from '../config/loader.js';

export const MODEL_CONFIG_PATH = path.join(PROJECT_ROOT, 'config', 'companion-models.json');

export const MODEL_ROLES = ['chat', 'vision', 'emotion', 'facts', 'summary', 'asr'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const ROLE_LABELS: Record<ModelRole, string> = {
  chat: '主对话', vision: '图片理解', emotion: '情绪识别',
  facts: '记忆抽取', summary: '对话摘要', asr: '语音转写',
};

export const ROLE_HINTS: Record<ModelRole, string> = {
  chat: '聊天的语气与质量主要由它决定，建议用支持流式的模型',
  vision: '发图片时用它看图；留空会退回主对话模型',
  emotion: '情绪 LLM 精修用；规则模式或 confidence 高时不会调用',
  facts: '从聊天里抽长期记忆，用小模型就够',
  summary: '长对话压缩成要点，用便宜的模型即可',
  asr: '语音条转文字。朗读 TTS 按角色走 voice-proxy.json，不在这里配',
};

export interface RoleBinding { provider: string; model: string }

export interface CompanionModelConfig {
  roles: Partial<Record<ModelRole, RoleBinding>>;
  defaultProvider: string;
  defaultModel: string;
  note?: string;
}

export function emptyModelConfig(): CompanionModelConfig {
  return {
    roles: Object.fromEntries(MODEL_ROLES.map((r) => [r, { provider: '', model: '' }])) as CompanionModelConfig['roles'],
    defaultProvider: '',
    defaultModel: '',
  };
}

function cleanStr(v: unknown): string {
  return String(v ?? '').trim().slice(0, 160);
}

export function loadCompanionModels(): CompanionModelConfig {
  const base = emptyModelConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(MODEL_CONFIG_PATH, 'utf8')) as Partial<CompanionModelConfig>;
    if (raw.roles && typeof raw.roles === 'object') {
      for (const role of MODEL_ROLES) {
        const b = raw.roles[role];
        if (b && typeof b === 'object') {
          base.roles[role] = { provider: cleanStr(b.provider), model: cleanStr(b.model) };
        }
      }
    }
    base.defaultProvider = cleanStr(raw.defaultProvider);
    base.defaultModel = cleanStr(raw.defaultModel);
    base.note = cleanStr(raw.note);
  } catch {
    /* 文件不存在或格式坏了：按「全部跟随 QQ」处理，不影响启动 */
  }
  return base;
}

export function normalizeModelConfig(input: unknown): CompanionModelConfig {
  const src = (input ?? {}) as Partial<CompanionModelConfig>;
  const out = emptyModelConfig();
  if (src.roles && typeof src.roles === 'object') {
    for (const role of MODEL_ROLES) {
      const b = src.roles[role];
      if (b && typeof b === 'object') {
        out.roles[role] = { provider: cleanStr(b.provider), model: cleanStr(b.model) };
      }
    }
  }
  out.defaultProvider = cleanStr(src.defaultProvider);
  out.defaultModel = cleanStr(src.defaultModel);
  out.note = cleanStr(src.note);
  return out;
}

/** 同目录临时文件 + rename，写一半崩了也不会留下半个 JSON */
export function saveCompanionModels(cfg: CompanionModelConfig): void {
  fs.mkdirSync(path.dirname(MODEL_CONFIG_PATH), { recursive: true });
  const tmp = `${MODEL_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, MODEL_CONFIG_PATH);
}

/** 把覆盖叠到 QQ 的 llm 配置副本上，返回新的配置对象（不改原对象） */
export function applyModelOverrides(base: AppConfig['llm'], cfg: CompanionModelConfig): AppConfig['llm'] {
  const out = JSON.parse(JSON.stringify(base)) as AppConfig['llm'] & {
    roles: Record<string, RoleBinding>;
    defaultProvider: string;
    defaultModel: string;
  };
  for (const role of MODEL_ROLES) {
    const b = cfg.roles[role];
    if (!b) continue;
    const cur = out.roles[role] ?? { provider: '', model: '' };
    out.roles[role] = {
      provider: b.provider || cur.provider || '',
      model: b.model || cur.model || '',
    };
  }
  if (cfg.defaultProvider) out.defaultProvider = cfg.defaultProvider;
  if (cfg.defaultModel) out.defaultModel = cfg.defaultModel;
  return out;
}
