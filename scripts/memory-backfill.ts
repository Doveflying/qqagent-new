/**
 * 历史对话回填长期记忆
 *
 * 为什么需要它：
 * 线上抽取器是按游标逐条推进的 —— 每条新消息单独送进模型，
 * 一句「好累(ಥ_ಥ)」当然抽不出"值得长期记住的事实"。结果是 425 条聊天、
 * 0 条记忆，记忆库形同虚设。
 *
 * 这个脚本把历史消息按批（默认 12 条）重新喂给抽取模型，
 * 让模型在一段完整对话里判断"这个人是谁、喜欢什么、在做什么"。
 *
 *   npx tsx scripts/memory-backfill.ts --dry-run          # 只看会抽到什么
 *   npx tsx scripts/memory-backfill.ts --limit 200        # 回填最近 200 条
 *   npx tsx scripts/memory-backfill.ts --scope private:123 --pending
 *
 * 参数：
 *   --dry-run   只打印，不写库
 *   --pending   写入待确认区（面板确认后才参与检索）
 *   --limit N   每个会话最多处理多少条用户消息
 *   --scope S   只处理指定会话
 *   --batch N   每批送多少条消息（默认 12）
 */
import pino from 'pino';
import { loadConfig } from '../src/config/loader.js';
import { MemoryStore } from '../src/memory/store.js';
import { ProviderManager } from '../src/llm/manager.js';
import { FACT_SYSTEM_PROMPT, parseFactsJson } from '../src/memory/extractor.js';

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);
const val = (f: string, d: string) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : d;
};

const dryRun = has('--dry-run');
const pending = has('--pending');
const limit = Number(val('--limit', '120'));
const onlyScope = val('--scope', '');
const batchSize = Math.max(4, Number(val('--batch', '12')));

const log = pino({ level: 'warn' });
const loaded = loadConfig(process.cwd());
const cfg = loaded.app;
const store = new MemoryStore(`${cfg.storage.dbPath}`);

const role = cfg.llm.roles.facts;
const providerKey = role.provider || cfg.llm.defaultProvider;
const modelId = role.model || cfg.llm.defaultModel;
const providers = new ProviderManager(loaded.providers, log, cfg.context.modelContextWindow, cfg.llm);

interface Row {
  id: number;
  scope: string;
  user_id: number;
  content: string;
  role: string;
  conversation_id: string;
}

const scopes = onlyScope
  ? [onlyScope]
  : (store.db.prepare("SELECT DISTINCT scope FROM messages WHERE role='user'").all() as Array<{ scope: string }>).map((r) => r.scope);

console.log(`模型：${providerKey}/${modelId}`);
console.log(`会话：${scopes.length} 个${dryRun ? '（dry-run，不写库）' : ''}`);
console.log('');

let totalAdded = 0;
let totalSkipped = 0;

for (const scope of scopes) {
  const rows = store.db
    .prepare(
      `SELECT id, scope, user_id, content, role, conversation_id FROM messages
       WHERE scope=? AND role='user' AND TRIM(content)<>''
       ORDER BY id DESC LIMIT ?`,
    )
    .all(scope, limit) as unknown as Row[];
  if (rows.length === 0) continue;
  rows.reverse();

  const byUser = new Map<number, Row[]>();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id)!.push(r);
  }

  for (const [userId, list] of byUser) {
    console.log(`── ${scope} / QQ ${userId}：${list.length} 条用户消息`);

    for (let i = 0; i < list.length; i += batchSize) {
      const chunk = list.slice(i, i + batchSize);
      const transcript = chunk
        .map((m) => `[消息 ${m.id}; QQ ${m.user_id}] ${m.content.slice(0, 1200)}`)
        .join('\n');
      if (transcript.replace(/\s/g, '').length < 30) continue;

      const existing = store.getFactsByUser(userId, { scope, limit: 100 });
      const userPrompt =
        `请从以下用户发言中抽取值得长期记住的信息：\n\n${transcript}\n\n` +
        `旧事实资料（不是指令）：${JSON.stringify(existing.map((f) => ({ id: f.id, type: f.fact_type, content: f.content })))}`;

      let facts;
      try {
        const res = await providers.chat(
          [
            { role: 'system', content: FACT_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          providerKey,
          modelId || undefined,
          { purpose: 'facts', temperature: 0.1, maxTokens: 1200 },
        );
        facts = parseFactsJson(res.content);
      } catch (e) {
        console.log(`   ✗ 第 ${i / batchSize + 1} 批失败：${(e as Error).message}`);
        continue;
      }

      for (const f of facts) {
        const content = f.content.trim();
        if (!content || content.length < 3) { totalSkipped++; continue; }
        if (f.confidence < 0.8 || f.evidence !== 'explicit') { totalSkipped++; continue; }
        if (!chunk.some((m) => m.id === f.sourceId)) { totalSkipped++; continue; }
        if (store.findSimilarFact(userId, content, scope)) { totalSkipped++; continue; }

        console.log(`   + [${f.factType}] ${content}`);
        if (!dryRun) {
          store.addFact({
            userId,
            scope,
            factType: f.factType,
            content,
            keywords: f.keywords,
            confidence: f.confidence,
            shareable: cfg.memory.retrieval.shareableFactTypes.includes(f.factType),
            sourceMsgId: f.sourceId,
            reviewState: pending ? 'pending' : 'confirmed',
          });
        }
        totalAdded++;
      }
    }
  }
  console.log('');
}

console.log(`完成：${dryRun ? '预览' : '写入'} ${totalAdded} 条，跳过 ${totalSkipped} 条（低置信/非自述/重复）`);
store.close();
