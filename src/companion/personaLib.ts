/**
 * 人设库写入
 *
 * 生成的人设落到 config/personas/*.yaml，和 QQ 那边共用同一个库。
 * 这一点是刻意的：你在 App 里加的角色，QQ 那边也能用上，不用再配一遍。
 * 反过来，QQ 那边改了这个 YAML，App 里"重新导入"也能拿到新版。
 *
 * 写入前会做 id 去重（同名角色不会互相覆盖），id 已在生成阶段限制为
 * 小写字母、数字和连字符，避免出现奇怪的文件名。
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { PROJECT_ROOT } from '../config/loader.js';
import type { PersonaDraft } from './personaGen.js';

export const PERSONA_DIR = path.join(PROJECT_ROOT, 'config', 'personas');

/**
 * 结构化字段拼成一段 systemPrompt。
 * 必须拼成人话原文（而不是 JSON），因为 QQ 那边读的是同一份 YAML。
 */
export function draftToSystemPrompt(d: PersonaDraft): string {
  const head = [d.age, d.identity].filter(Boolean).join('，');
  const lines: string[] = [`你叫「${d.name}」${head ? `，${head}` : ''}。`, ''];

  if (d.traits.length) {
    lines.push('【性格】', d.traits.join('、'), '');
  }
  if (d.speakingStyle) {
    lines.push('【说话方式】', d.speakingStyle, '');
  }
  if (d.background) {
    lines.push('【经历】', d.background, '');
  }
  if (d.relation || d.callMe) {
    lines.push('【与对方的关系】');
    if (d.relation) lines.push(d.relation);
    if (d.callMe) lines.push(`你称呼对方为「${d.callMe}」。`);
    lines.push('');
  }
  if (d.taboo) {
    lines.push('【你不会做的】', d.taboo, '');
  }
  return lines.join('\n').trim();
}

export interface SavedPersona {
  id: string;
  file: string;
}

/** 写入 config/personas/<id>.yaml，id 冲突时自动加后缀 */
export function savePersonaToLibrary(draft: PersonaDraft): SavedPersona {
  fs.mkdirSync(PERSONA_DIR, { recursive: true });

  const base = draft.id || `char-${Math.random().toString(36).slice(2, 8)}`;
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(PERSONA_DIR, `${id}.yaml`))) {
    id = `${base}-${n++}`;
  }

  const description =
    draft.signature ||
    [draft.identity, draft.traits.slice(0, 3).join('、')].filter(Boolean).join('，') ||
    draft.name;

  const doc = {
    id,
    name: draft.name,
    emoji: draft.emoji || '🙂',
    description,
    temperature: draft.temperature,
    systemPrompt: draftToSystemPrompt(draft),
    examples: (draft.examples || []).slice(0, 4),
    pokeReplies: [],
    errorMessage: '',
  };

  const file = path.join(PERSONA_DIR, `${id}.yaml`);
  fs.writeFileSync(file, YAML.stringify(doc), 'utf8');
  return { id, file };
}
