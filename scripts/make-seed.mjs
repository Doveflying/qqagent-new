/**
 * 生成打包用的种子库。
 *
 * 两种模式：
 *   node scripts/make-seed.mjs           脱敏版：只留角色人设，聊天记录、QQ 号、壁纸全清。
 *                                        给别人用的包走这个。
 *   node scripts/make-seed.mjs --full    本机版：整库照搬（角色 + 聊天记录 + 设置）。
 *                                        自己用的 exe 走这个，打开就和本机一模一样。
 *
 * 输出统一是 seed/companion.db，壳在 userData/data 没有库时才复制过去。
 */
import { DatabaseSync, backup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const FULL = process.argv.includes('--full');
const SRC = path.resolve('data/companion.db');
const OUT_DIR = path.resolve('seed');
const OUT = path.join(OUT_DIR, 'companion.db');

if (!fs.existsSync(SRC)) {
  console.error(`找不到 ${SRC}`);
  process.exit(1);
}
fs.mkdirSync(OUT_DIR, { recursive: true });
for (const f of [OUT, `${OUT}-wal`, `${OUT}-shm`]) fs.rmSync(f, { force: true });

// backup 会把 WAL 一起合进副本，不会丢最后几条消息
const src = new DatabaseSync(SRC, { readOnly: true });
await backup(src, OUT);
src.close();

if (FULL) {
  // 本机版：什么都不清。只把 WAL 收干净，免得 exe 里跟一个空 wal 文件较劲。
  const db = new DatabaseSync(OUT);
  db.exec('pragma wal_checkpoint(TRUNCATE)');
  db.close();
  console.log(`seed（本机全量）${OUT}`);
} else {
  const db = new DatabaseSync(OUT);
  // 会随聊天产生的表，一律清空
  const WIPE = [
    'messages',
    'moments',
    'moment_comments',
    'pending_comment_replies',
    'memories',
    'summaries',
    'emotion_history',
    'emotion_state',
    'proactive_log',
    'llm_calls',
    'sticker_usage',
  ];
  const tables = new Set(db.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
  for (const t of WIPE) {
    if (tables.has(t)) db.exec(`delete from ${t}`);
  }

  // 私人字段：QQ 号、壁纸路径、记忆提取游标、主动消息状态机
  db.exec(`delete from settings where
    key in ('myQqId','wallpaperPath','autoMomentLastAt')
    or key like 'extractAt:%'
    or key like 'extractMsgId:%'
    or key like 'proactiveState:%'`);

  // 角色保留，但把上一个会话的预览和未读清掉
  db.exec(`update characters set
    unread = 0,
    last_message = '',
    last_message_at = 0`);

  db.exec('vacuum');
  db.close();
  console.log(`seed（脱敏）${OUT}`);
}

const d = new DatabaseSync(OUT, { readOnly: true });
const roles = d.prepare('select name from characters').all().map((x) => x.name);
const msgs = d.prepare('select count(*) n from messages').get().n;
d.close();

console.log(`角色 ${roles.length}：${roles.join('、')}`);
console.log(`消息 ${msgs} 条`);
console.log(`大小 ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`);
