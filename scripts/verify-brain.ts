/**
 * 记忆库 / 人设库 端到端体检
 *
 * 与 scripts/test-*.ts 的单元测试不同，这里跑的是「真实配置 + 真实数据库副本 + 真实模型」，
 * 用来回答一个问题：这套东西现在到底能不能用。
 *
 * 数据库一律在临时副本上操作，不碰 data/brain.db。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { loadConfig } from '../src/config/loader.js';
import { MemoryStore } from '../src/memory/store.js';
import { PersonaManager } from '../src/persona/manager.js';
import { personaDefinition } from '../src/persona/definition.js';
import { ProviderManager } from '../src/llm/manager.js';
import { FactExtractor } from '../src/memory/extractor.js';
import { MemoryRetriever } from '../src/memory/retriever.js';

const root = process.cwd();
const out: string[] = [];
const say = (s = '') => { out.push(s); console.log(s); };
const ok = (s: string) => say(`  ✅ ${s}`);
const bad = (s: string) => say(`  ❌ ${s}`);
const warn = (s: string) => say(`  ⚠️  ${s}`);

const log = pino({ level: 'silent' });

// ─────────────────────────────────────────────── 载入配置
say('══════════════════════════════════════════');
say(' QQ Agent 体检报告');
say('══════════════════════════════════════════');
const t0 = Date.now();
let loaded;
try {
  loaded = loadConfig(root);
  ok(`配置加载成功（${Date.now() - t0}ms）`);
} catch (e) {
  bad(`配置加载失败：${(e as Error).message}`);
  process.exit(1);
}
const cfg = loaded.app;
say(`     默认人格 = ${cfg.persona.default} / 默认模型 = ${cfg.llm.defaultProvider}/${cfg.llm.defaultModel}`);
say(`     记忆：事实抽取=${cfg.memory.factExtraction} 语义检索=${cfg.memory.retrieval.semantic} 事实复核=${cfg.memory.factReview}`);

// ─────────────────────────────────────────────── 一、人设库
say('');
say('── 一、人设库 ─────────────────────────────');
const personaDir = path.join(root, 'config', 'personas');
const yamlFiles = fs.readdirSync(personaDir).filter((f) => /\.ya?ml$/.test(f));
say(`     目录 ${yamlFiles.length} 个 YAML，载入 ${loaded.personas.length} 个人格`);

const STRUCT_FIELDS = ['identity', 'speakingStyle', 'interactionStyle', 'answerPrinciples', 'background', 'preferences', 'boundaries', 'examples'];
let personaFail = 0;
for (const p of loaded.personas) {
  const st = (p.structured ?? {}) as Record<string, unknown>;
  const filled = STRUCT_FIELDS.filter((k) => typeof st[k] === 'string' && (st[k] as string).trim());
  const def = personaDefinition(p);
  const voice = p.voice?.enabled ? `${p.voice.provider}/${p.voice.model}/${p.voice.voice}` : '未启用';
  const mark = def.trim().length > 40 ? '✅' : '❌';
  if (mark === '❌') personaFail++;
  say(`  ${mark} ${p.id.padEnd(11)} ${String(p.name).padEnd(10)} 结构化字段 ${String(filled.length).padStart(2)}/${STRUCT_FIELDS.length}  定义 ${String(def.length).padStart(5)} 字  语音 ${voice}`);
  if (p.id === cfg.persona.default) say(`        ↑ 当前默认人格`);
}
if (!loaded.personas.some((p) => p.id === cfg.persona.default)) bad(`默认人格 ${cfg.persona.default} 不在载入列表中`);
else ok(`默认人格 ${cfg.persona.default} 存在`);

// 渲染真实 system prompt
const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-check-'));
const srcDb = path.join(root, cfg.storage.dbPath);
const dbCopy = path.join(tmpDbDir, 'brain.db');
fs.copyFileSync(srcDb, dbCopy);
for (const ext of ['-wal', '-shm']) if (fs.existsSync(srcDb + ext)) fs.copyFileSync(srcDb + ext, dbCopy + ext);
const store = new MemoryStore(dbCopy);
const pm = new PersonaManager(loaded.personas, cfg, store, log);

say('');
say('     渲染 system prompt（真实调用 PersonaManager.buildSystemPrompt）：');
for (const id of [cfg.persona.default, ...loaded.personas.map((p) => p.id).filter((x) => x !== cfg.persona.default).slice(0, 2)]) {
  const persona = pm.get(id);
  if (!persona) { bad(`${id} 取不到`); continue; }
  const prompt = pm.buildSystemPrompt({
    persona,
    context: { scopeType: 'private', senderName: '测试用户', senderId: 10001 },
    emotion: { label: '平静', intensity: 0.4, valence: 0.5, arousal: 0.3 },
    facts: ['用户是建筑系大三学生', '用户讨厌香菜'],
    summaries: ['前几天聊过期末作业。'],
    selfInfo: { model: cfg.llm.defaultModel, provider: cfg.llm.defaultProvider },
  });
  const hasDef = prompt.includes(personaDefinition(persona).slice(0, 20));
  const hasFacts = prompt.includes('讨厌香菜');
  const hasEmotion = /情绪|心情/.test(prompt);
  say(`       ${id.padEnd(11)} prompt ${String(prompt.length).padStart(5)} 字  人格定义=${hasDef ? '✅' : '❌'} 记忆注入=${hasFacts ? '✅' : '❌'} 情绪调制=${hasEmotion ? '✅' : '❌'}`);
}

// 人格切换
const scope = 'private:10001';
store.touchSession(scope, 'private', 10001, cfg.persona.default);
const target = loaded.personas.find((p) => p.id !== cfg.persona.default);
if (target) {
  const before = pm.resolve(scope, 10001).persona.id;
  const conv = pm.switchForSession(scope, target.id, 'keep');
  const after = pm.resolve(scope, 10001).persona.id;
  if (after === target.id) ok(`人格切换可用：${before} → ${after}（会话 ${conv}）`);
  else bad(`人格切换失败：期望 ${target.id}，实际 ${after}`);
}

// ─────────────────────────────────────────────── 二、记忆库
say('');
say('── 二、记忆库 ─────────────────────────────');
const counts = store.stats();
const q = (sql: string) => store.db.prepare(sql).get() as Record<string, number>;
say(`     真实数据：消息 ${q('SELECT COUNT(*) n FROM messages').n} 条 / 摘要 ${q('SELECT COUNT(*) n FROM summaries').n} 条 / 长期事实 ${q('SELECT COUNT(*) n FROM memory_facts').n} 条 / 用户 ${q('SELECT COUNT(*) n FROM users').n} 个`);
say(`     事实游标：${q('SELECT COUNT(*) n FROM fact_cursors').n} 条 / 情绪记录 ${q('SELECT COUNT(*) n FROM emotion_history').n} 条 / 向量 ${q('SELECT COUNT(*) n FROM fact_embeddings').n} 条`);
if (counts) say(`     store.stats() = ${JSON.stringify(counts)}`);

// 读写闭环
const uid = 10001;
const sid = 'private:10001';
let pass = 0, total = 0;
const check = (name: string, fn: () => boolean) => { total++; try { if (fn()) { pass++; ok(name); } else bad(name); } catch (e) { bad(`${name} —— ${(e as Error).message}`); } };

check('写入事实', () => store.addFact({ userId: uid, scope: sid, factType: 'identity', content: '用户是建筑系大三学生', keywords: '建筑 大三 学生', confidence: 0.95, shareable: true }) > 0);
check('写入第二条事实', () => store.addFact({ userId: uid, scope: sid, factType: 'preference', content: '用户讨厌香菜', keywords: '讨厌 香菜', confidence: 0.9 }) > 0);
check('关键词检索命中', () => store.searchFacts(uid, '香菜', { scope: sid, limit: 5 }).some((f) => f.content.includes('香菜')));
check('按用户列举', () => store.getFactsByUser(uid, { scope: sid, limit: 50 }).length >= 2);
check('相似事实去重', () => !!store.findSimilarFact(uid, '用户是建筑系大三学生', sid));
check('跨用户隔离', () => store.searchFacts(99999, '香菜', { scope: sid, limit: 5 }).length === 0);

const pending = store.addFact({ userId: uid, scope: sid, factType: 'other', content: '待确认事实：用户下周要交图', keywords: '交图 下周', confidence: 0.9, reviewState: 'pending' });
check('待确认事实不进入检索', () => !store.searchFacts(uid, '交图', { scope: sid, limit: 5 }).some((f) => f.id === pending));
check('确认后进入检索', () => { store.setFactReviewState(pending, 'confirmed'); return store.searchFacts(uid, '交图', { scope: sid, limit: 5 }).some((f) => f.id === pending); });
check('遗忘（软删）生效', () => { store.deleteFact(pending); return !store.getFactsByUser(uid, { scope: sid, limit: 50 }).some((f) => f.id === pending); });

// 检索器（FTS + 语义合并）
const retriever = new MemoryRetriever(store, cfg.memory, log, undefined);
const hit = await retriever.retrieveMerged(sid, uid, '我讨厌吃什么来着').catch((e: Error) => { bad(`检索器异常：${e.message}`); return null; });
if (hit) ok(`检索器召回 ${hit.facts.length} 条事实（查询「我讨厌吃什么来着」）：${hit.facts.join(' / ')}`);

// 摘要读取
const sumRow = store.db.prepare('SELECT * FROM summaries ORDER BY id DESC LIMIT 1').get() as Record<string, unknown> | undefined;
if (sumRow) ok(`摘要可读：${Object.keys(sumRow).join(',')} / 内容 ${String(sumRow['text'] ?? sumRow['content'] ?? sumRow['summary_text'] ?? '').slice(0, 40)}…`);
else warn('没有摘要数据');

// ─────────────────────────────────────────────── 三、真实模型抽取
say('');
say('── 三、真实模型事实抽取（会消耗少量 token）──');
const providers = new ProviderManager(loaded.providers, log, cfg.context.modelContextWindow ?? 32768, cfg.llm);
const factsRole = cfg.llm.roles.facts;
const fProvider = factsRole.provider || cfg.llm.defaultProvider;
const fModel = factsRole.model || cfg.llm.defaultModel;
say(`     抽取用途模型 = ${fProvider}/${fModel}`);
const extractor = new FactExtractor(providers, fProvider, fModel, store, log, cfg.memory.retrieval.shareableFactTypes);
const samples = [
  '我叫韩凌云，在杭州读大三，学的是建筑学。',
  '我特别讨厌香菜，闻到就想吐；不过我挺喜欢下雨天的。',
  '下周三是我的图交稿日，这几天得熬夜赶。',
];
const ids: number[] = [];
for (const content of samples) ids.push(store.addMessage({ scope: sid, userId: uid, role: 'user', content }));
const msgs = store.db.prepare(`SELECT * FROM messages WHERE id IN (${ids.join(',')}) ORDER BY id`).all() as never[];
const t1 = Date.now();
let added = 0;
try {
  added = await extractor.extractAndStore(msgs, sid, uid, undefined, 'confirmed');
  ok(`抽取完成：新增 ${added} 条（${Date.now() - t1}ms）`);
} catch (e) {
  bad(`抽取失败：${(e as Error).message}`);
}
const learned = store.getFactsByUser(uid, { scope: sid, limit: 50 }).filter((f) => !f.content.includes('建筑系大三学生') && !f.content.includes('讨厌香菜') && !f.content.includes('交图'));
for (const f of learned) say(`       · [${f.fact_type}] ${f.content}  (conf ${f.confidence})`);
if (learned.length === 0) warn('真实模型没有抽出新事实 —— 记忆链路本身通，但抽取判定偏保守');

say('');
say('── 四、汇总 ───────────────────────────────');
say(`     记忆读写闭环：${pass}/${total} 项通过`);
say(`     人格库：${loaded.personas.length} 个可用，${personaFail} 个定义异常`);
say(`     临时库：${dbCopy}`);

store.close();
fs.rmSync(tmpDbDir, { recursive: true, force: true });
