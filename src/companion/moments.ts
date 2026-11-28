/**
 * 空间动态的生成逻辑，后端 API 和后台调度器共用。
 *
 * 之前这段代码只长在 /api/moments/generate 里，前端靠 ?auto=1 触发。
 * 挪出来是为了让定时任务也能调同一套逻辑，不产生两份会走偏的文案。
 */
import type { ProviderManager } from '../llm/manager.js';
import type { AppConfig } from '../core/types.js';
import type { Logger } from '../core/logger.js';
import type { CompanionStore, Moment } from './store.js';
import type { QqBridge } from './bridge.js';
import { humanNow } from './chat.js';
import { generateMoment } from './personaGen.js';

export interface MomentDeps {
  store: CompanionStore;
  pm: ProviderManager;
  bridge: QqBridge;
  log: Logger;
  fallback: AppConfig['llm']['fallback'];
  myQqId: () => number;
}

/** 挑一个该发动态的角色：不指定就选最久没发过的那位 */
export function pickMomentCharacter(store: CompanionStore, characterId?: string) {
  const chars = store.listCharacters();
  if (!chars.length) return null;
  if (characterId) return chars.find((x) => x.id === characterId) ?? null;
  return chars.map((ch) => ({ ch, at: store.latestMomentAt(ch.id) })).sort((a, b) => a.at - b.at)[0]!.ch;
}

export async function composeMoment(deps: MomentDeps, characterId?: string): Promise<Moment> {
  const target = pickMomentCharacter(deps.store, characterId);
  if (!target) throw new Error('还没有角色');

  const profile = target.shareQqMemory ? deps.bridge.getProfile(deps.myQqId()) : null;
  const recent = deps.store
    .listMessages(target.id, 6)
    .map((m) => `${m.role === 'user' ? '对方' : target.name}：${m.content}`)
    .join('\n');
  const now = humanNow();

  const text = await generateMoment(deps.pm, deps.fallback, {
    name: target.name,
    rawSystemPrompt: target.rawSystemPrompt,
    speakingStyle: target.speakingStyle,
    traits: target.traits,
    facts: (profile?.facts ?? []).map((f) => f.content.replace(/用户/g, '对方')),
    recentChat: recent,
    period: now.period,
    clock: now.clock,
  });

  const m = deps.store.addMoment(target.id, text);
  deps.log.info({ character: target.name, id: m.id, source: characterId ? 'manual' : 'auto' }, '生成了新动态');
  return m;
}
