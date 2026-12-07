/**
 * Companion 数据层
 *
 * 与 QQ 的 data/brain.db 完全隔离：本文件只操作 data/companion.db。
 * QQ 那边的记忆通过 bridge.ts 以只读方式读取，绝不回写。
 *
 * 表设计取向：
 *  - characters 一个角色一行，人设字段刻意打平成列（面板可逐项编辑）
 *  - messages 只存 App 内的对话，不导入 QQ 原文
 *  - memories 只存 App 内新产生的事实，与 QQ 的 memory_facts 互不相干
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PROJECT_ROOT } from '../config/loader.js';
import { extractQueryTerms } from './text.js';

export const COMPANION_DB_PATH = path.join(PROJECT_ROOT, 'data', 'companion.db');

export interface Character {
  id: string;
  name: string;
  signature: string;
  age: string;
  identity: string;
  traits: string[];
  speakingStyle: string;
  background: string;
  /** 从 QQ 人格 YAML 导入时保留的原始 systemPrompt；非空时优先使用 */
  rawSystemPrompt: string;
  relation: string;
  /** 她怎么称呼你；空字符串表示跟随全局设置 */
  callMe: string;
  taboo: string;
  examples: Array<{ user: string; assistant: string }>;
  opening: string;
  temperature: number;
  /** auto = 首字色块；emoji = 人设库自带的表情；file = 本地生成图；url = 用户填的图片地址 */
  avatarType: 'auto' | 'emoji' | 'file' | 'url';
  avatarValue: string;
  avatarColor: string;
  /** 来自哪个人设库角色（用于去重与显示"已添加"） */
  sourcePersonaId: string;
  /** 按情绪调语气的映射（人设库 YAML 里的 emotionModulation） */
  emotionModulation: Record<string, string>;
  /** 人设指定的回复长度上限，0 表示用全局 */
  maxTokens: number;
  /** 是否读取 QQ 那边的用户画像（只读） */
  shareQqMemory: boolean;
  pinned: boolean;
  unread: number;
  lastMessage: string;
  lastMessageAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface Message {
  id: number;
  characterId: string;
  role: 'user' | 'assistant';
  content: string;
  emotion: string;
  tokens: number;
  createdAt: number;
  /** 用户发的图（本地相对路径），空表示纯文字 */
  imagePath: string;
  /** 视觉模型给出的图片描述，会随消息一起进对话 */
  imageDesc: string;
  /** 语音条：录音文件的相对路径，空表示纯文字 */
  audioPath: string;
  /** 语音时长（秒） */
  audioSeconds: number;
  /** 这条是不是她主动找你发的（不是回复你的消息） */
  proactive: boolean;
  /** 贴纸文件名（web/companion/stickers/ 下），空表示不是贴纸消息 */
  stickerFile: string;
  /** 本条消息带的全部图片路径（含 imagePath 那张），用于多图渲染 */
  images: string[];
  /** 对方引用了之前哪条消息（文本），空表示没有引用 */
  quoteText: string;
  /** 是否已被摘要覆盖：压缩时只处理未覆盖的消息 */
  summarized: boolean;
}

export interface MomentComment {
  id: number;
  momentId: number;
  /** 'me' 表示你，其它值是角色的 id */
  author: string;
  content: string;
  createdAt: number;
}

export interface Moment {
  id: number;
  characterId: string;
  content: string;
  liked: boolean;
  createdAt: number;
}

export interface Memory {  id: number;
  characterId: string;
  content: string;
  keywords: string;
  importance: number;
  createdAt: number;
  lastHitAt: number | null;
}

export interface ProactiveLogEntry {
  id: number;
  characterId: string;
  content: string;
  reason: string;
  createdAt: number;
}

export interface PendingCommentReply {
  id: number;
  momentId: number;
  commentId: number;
  characterId: string;
  state: string;
  attempts: number;
  error: string;
  createdAt: number;
  updatedAt: number;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS characters (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  signature       TEXT NOT NULL DEFAULT '',
  age             TEXT NOT NULL DEFAULT '',
  identity        TEXT NOT NULL DEFAULT '',
  traits          TEXT NOT NULL DEFAULT '[]',
  speaking_style  TEXT NOT NULL DEFAULT '',
  background      TEXT NOT NULL DEFAULT '',
  raw_system_prompt TEXT NOT NULL DEFAULT '',
  relation        TEXT NOT NULL DEFAULT '',
  call_me         TEXT NOT NULL DEFAULT '',
  taboo           TEXT NOT NULL DEFAULT '',
  examples        TEXT NOT NULL DEFAULT '[]',
  opening         TEXT NOT NULL DEFAULT '',
  temperature     REAL NOT NULL DEFAULT 0.8,
  avatar_type     TEXT NOT NULL DEFAULT 'auto',
  avatar_value    TEXT NOT NULL DEFAULT '',
  avatar_color    TEXT NOT NULL DEFAULT '',
  source_persona_id TEXT NOT NULL DEFAULT '',
  emotion_modulation TEXT NOT NULL DEFAULT '{}',
  max_tokens      INTEGER NOT NULL DEFAULT 0,
  share_qq_memory INTEGER NOT NULL DEFAULT 1,
  pinned          INTEGER NOT NULL DEFAULT 0,
  unread          INTEGER NOT NULL DEFAULT 0,
  last_message    TEXT NOT NULL DEFAULT '',
  last_message_at INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_char_recent ON characters(pinned DESC, last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  role         TEXT NOT NULL,
  content      TEXT NOT NULL,
  emotion      TEXT NOT NULL DEFAULT '',
  tokens       INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  image_path   TEXT NOT NULL DEFAULT '',
  image_desc   TEXT NOT NULL DEFAULT '',
  audio_path   TEXT NOT NULL DEFAULT '',
  audio_seconds REAL NOT NULL DEFAULT 0,
  proactive    INTEGER NOT NULL DEFAULT 0,
  sticker_file TEXT NOT NULL DEFAULT '',
  images_json  TEXT NOT NULL DEFAULT '[]',
  quote_text   TEXT NOT NULL DEFAULT '',
  summarized   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_msg_char_time ON messages(character_id, created_at DESC);

/** 主动消息日志：既是"她找过你几次"的记录，也是调度器防重复发的依据 */
CREATE TABLE IF NOT EXISTS proactive_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  content      TEXT NOT NULL DEFAULT '',
  reason       TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proactive_char ON proactive_log(character_id, created_at DESC);

/**
 * 动态评论回复任务。
 * 原来是在 HTTP 请求里 void 一个异步生成 —— 请求一断、进程一退，回复就永远丢了。
 * 改成落库的待办，由后台调度器认领执行，失败还能重试。
 */
CREATE TABLE IF NOT EXISTS pending_comment_replies (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  moment_id    INTEGER NOT NULL,
  comment_id   INTEGER NOT NULL,
  character_id TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'pending',
  attempts     INTEGER NOT NULL DEFAULT 0,
  error        TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_reply_state ON pending_comment_replies(state, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  content      TEXT NOT NULL,
  keywords     TEXT NOT NULL DEFAULT '',
  importance   REAL NOT NULL DEFAULT 0.6,
  created_at   INTEGER NOT NULL,
  last_hit_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mem_char ON memories(character_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS moment_comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  moment_id  INTEGER NOT NULL,
  author     TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_moment ON moment_comments(moment_id, created_at);

CREATE TABLE IF NOT EXISTS moments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  content      TEXT NOT NULL,
  liked        INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moment_time ON moments(created_at DESC);
`;

interface CharRow {
  id: string;
  name: string;
  signature: string;
  age: string;
  identity: string;
  traits: string;
  speaking_style: string;
  background: string;
  raw_system_prompt: string;
  relation: string;
  call_me: string;
  taboo: string;
  examples: string;
  opening: string;
  temperature: number;
  avatar_type: string;
  avatar_value: string;
  avatar_color: string;
  source_persona_id: string;
  emotion_modulation: string;
  max_tokens: number;
  share_qq_memory: number;
  pinned: number;
  unread: number;
  last_message: string;
  last_message_at: number;
  created_at: number;
  updated_at: number;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToCharacter(row: CharRow): Character {
  return {
    id: row.id,
    name: row.name,
    signature: row.signature,
    age: row.age,
    identity: row.identity,
    traits: parseJson<string[]>(row.traits, []),
    speakingStyle: row.speaking_style,
    background: row.background,
    rawSystemPrompt: row.raw_system_prompt ?? '',
    relation: row.relation,
    callMe: row.call_me,
    taboo: row.taboo,
    examples: parseJson<Array<{ user: string; assistant: string }>>(row.examples, []),
    opening: row.opening,
    temperature: row.temperature,
    avatarType: (row.avatar_type as Character['avatarType']) || 'auto',
    avatarValue: row.avatar_value,
    avatarColor: row.avatar_color,
    sourcePersonaId: row.source_persona_id ?? '',
    emotionModulation: parseJson<Record<string, string>>(row.emotion_modulation, {}),
    maxTokens: row.max_tokens ?? 0,
    shareQqMemory: row.share_qq_memory === 1,
    pinned: row.pinned === 1,
    unread: row.unread,
    lastMessage: row.last_message,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 消息行 → Message。新旧列都做空值兜底，老库补列前读出来的 undefined 不会漏到前端 */
function rowToMessage(r: Record<string, unknown>): Message {
  const imagePath = String(r['image_path'] ?? '');
  let images: string[] = [];
  try {
    const parsed = JSON.parse(String(r['images_json'] ?? '[]'));
    if (Array.isArray(parsed)) images = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* 坏数据就当没有多图 */
  }
  if (!images.length && imagePath) images = [imagePath];
  return {
    id: Number(r['id']),
    characterId: String(r['character_id'] ?? ''),
    role: String(r['role']) === 'assistant' ? 'assistant' : 'user',
    content: String(r['content'] ?? ''),
    emotion: String(r['emotion'] ?? ''),
    tokens: Number(r['tokens'] ?? 0),
    createdAt: Number(r['created_at'] ?? 0),
    imagePath,
    imageDesc: String(r['image_desc'] ?? ''),
    audioPath: String(r['audio_path'] ?? ''),
    audioSeconds: Number(r['audio_seconds'] ?? 0),
    proactive: Number(r['proactive'] ?? 0) === 1,
    stickerFile: String(r['sticker_file'] ?? ''),
    images,
    quoteText: String(r['quote_text'] ?? ''),
    summarized: Number(r['summarized'] ?? 0) === 1,
  };
}

export class CompanionStore {
  readonly db: DatabaseSync;

  constructor(dbPath = COMPANION_DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段 */
  private migrate(): void {
    const cols = this.db.prepare('PRAGMA table_info(characters)').all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'source_persona_id')) {
      this.db.exec("ALTER TABLE characters ADD COLUMN source_persona_id TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some((c) => c.name === 'emotion_modulation')) {
      this.db.exec("ALTER TABLE characters ADD COLUMN emotion_modulation TEXT NOT NULL DEFAULT '{}'");
    }
    if (!cols.some((c) => c.name === 'max_tokens')) {
      this.db.exec("ALTER TABLE characters ADD COLUMN max_tokens INTEGER NOT NULL DEFAULT 0");
    }
    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all() as unknown as Array<{ name: string }>;
    if (!msgCols.some((c) => c.name === 'image_path')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN image_path TEXT NOT NULL DEFAULT ''");
    }
    if (!msgCols.some((c) => c.name === 'image_desc')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN image_desc TEXT NOT NULL DEFAULT ''");
    }
    for (const [col, ddl] of [
      ['audio_path', "ALTER TABLE messages ADD COLUMN audio_path TEXT NOT NULL DEFAULT ''"],
      ['audio_seconds', 'ALTER TABLE messages ADD COLUMN audio_seconds REAL NOT NULL DEFAULT 0'],
      ['proactive', 'ALTER TABLE messages ADD COLUMN proactive INTEGER NOT NULL DEFAULT 0'],
      ['sticker_file', "ALTER TABLE messages ADD COLUMN sticker_file TEXT NOT NULL DEFAULT ''"],
      ['images_json', "ALTER TABLE messages ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'"],
      ['quote_text', "ALTER TABLE messages ADD COLUMN quote_text TEXT NOT NULL DEFAULT ''"],
      ['summarized', 'ALTER TABLE messages ADD COLUMN summarized INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (!msgCols.some((c) => c.name === col)) this.db.exec(ddl);
    }
    // 老库是先建表、后补列的，引用新列的索引必须等 migrate 完才能建
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_msg_unsummarized ON messages(character_id, summarized, id)');
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 关闭失败不影响退出 */
    }
  }

  // ==================== 角色 ====================

  listCharacters(): Character[] {
    const rows = this.db
      .prepare('SELECT * FROM characters ORDER BY pinned DESC, last_message_at DESC, created_at DESC')
      .all() as unknown as CharRow[];
    return rows.map(rowToCharacter);
  }

  getCharacter(id: string): Character | undefined {
    const row = this.db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as unknown as CharRow | undefined;
    return row ? rowToCharacter(row) : undefined;
  }

  createCharacter(input: Partial<Character> & { name: string }): Character {
    const now = Date.now();
    const id = input.id || randomUUID();
    const c: Character = {
      id,
      name: input.name,
      signature: input.signature ?? '',
      age: input.age ?? '',
      identity: input.identity ?? '',
      traits: input.traits ?? [],
      speakingStyle: input.speakingStyle ?? '',
      background: input.background ?? '',
      rawSystemPrompt: input.rawSystemPrompt ?? '',
      relation: input.relation ?? '',
      callMe: input.callMe ?? '',
      taboo: input.taboo ?? '',
      examples: input.examples ?? [],
      opening: input.opening ?? '',
      temperature: typeof input.temperature === 'number' ? input.temperature : 0.8,
      avatarType: input.avatarType ?? 'auto',
      avatarValue: input.avatarValue ?? '',
      avatarColor: input.avatarColor ?? '',
      sourcePersonaId: input.sourcePersonaId ?? '',
      emotionModulation: input.emotionModulation ?? {},
      maxTokens: input.maxTokens ?? 0,
      shareQqMemory: input.shareQqMemory ?? true,
      pinned: input.pinned ?? false,
      unread: 0,
      lastMessage: input.opening ?? '',
      lastMessageAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO characters (
          id,name,signature,age,identity,traits,speaking_style,background,raw_system_prompt,relation,call_me,taboo,
          examples,opening,temperature,avatar_type,avatar_value,avatar_color,source_persona_id,
          emotion_modulation,max_tokens,share_qq_memory,
          pinned,unread,last_message,last_message_at,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        c.id, c.name, c.signature, c.age, c.identity, JSON.stringify(c.traits), c.speakingStyle,
        c.background, c.rawSystemPrompt, c.relation, c.callMe, c.taboo, JSON.stringify(c.examples), c.opening,
        c.temperature, c.avatarType, c.avatarValue, c.avatarColor, c.sourcePersonaId,
        JSON.stringify(c.emotionModulation), c.maxTokens, c.shareQqMemory ? 1 : 0,
        c.pinned ? 1 : 0, 0, c.lastMessage, c.lastMessageAt, c.createdAt, c.updatedAt,
      );
    return c;
  }

  updateCharacter(id: string, patch: Partial<Character>): Character | undefined {
    const cur = this.getCharacter(id);
    if (!cur) return undefined;
    const next: Character = { ...cur, ...patch, id, updatedAt: Date.now() };
    this.db
      .prepare(
        `UPDATE characters SET
          name=?,signature=?,age=?,identity=?,traits=?,speaking_style=?,background=?,raw_system_prompt=?,relation=?,
          call_me=?,taboo=?,examples=?,opening=?,temperature=?,avatar_type=?,avatar_value=?,
          avatar_color=?,emotion_modulation=?,max_tokens=?,share_qq_memory=?,pinned=?,unread=?,last_message=?,
          last_message_at=?,updated_at=?
        WHERE id=?`,
      )
      .run(
        next.name, next.signature, next.age, next.identity, JSON.stringify(next.traits),
        next.speakingStyle, next.background, next.rawSystemPrompt, next.relation, next.callMe, next.taboo,
        JSON.stringify(next.examples), next.opening, next.temperature, next.avatarType,
        next.avatarValue, next.avatarColor, JSON.stringify(next.emotionModulation ?? {}), next.maxTokens ?? 0,
        next.shareQqMemory ? 1 : 0, next.pinned ? 1 : 0,
        next.unread, next.lastMessage, next.lastMessageAt, next.updatedAt, id,
      );
    return next;
  }

  deleteCharacter(id: string): void {
    // 动态评论按 moment_id 关联、author 存角色 id，删角色时两处都要收干净，
    // 否则动态没了评论还留在库里，momentView 里会显示成空名字的孤儿。
    this.db
      .prepare('DELETE FROM moment_comments WHERE moment_id IN (SELECT id FROM moments WHERE character_id = ?) OR author = ?')
      .run(id, id);
    this.db.prepare('DELETE FROM characters WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM messages WHERE character_id = ?').run(id);
    this.db.prepare('DELETE FROM memories WHERE character_id = ?').run(id);
    this.db.prepare('DELETE FROM moments WHERE character_id = ?').run(id);
    this.db.prepare('DELETE FROM proactive_log WHERE character_id = ?').run(id);
    this.db.prepare('DELETE FROM pending_comment_replies WHERE character_id = ?').run(id);
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(`extractMsgId:${id}`);
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(`proactiveState:${id}`);
    // 旧版残留的按时间抽取游标，之前一直没清
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(`extractAt:${id}`);
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(`summaryMsgId:${id}`);
    // 新功能的表由 CompanionExtras 建；单独用 store 时可能还不存在，逐条容错
    for (const sql of [
      'DELETE FROM summaries WHERE character_id = ?',
      'DELETE FROM emotion_state WHERE character_id = ?',
      'DELETE FROM emotion_history WHERE character_id = ?',
      'DELETE FROM sticker_usage WHERE character_id = ?',
    ]) {
      try {
        this.db.prepare(sql).run(id);
      } catch {
        /* 表还没创建，没有数据可删 */
      }
    }
  }

  /** 写入消息时同步更新会话列表上的预览与未读数 */
  bumpPreview(id: string, text: string, at: number, incUnread: boolean): void {
    // 列表只显示第一句：她常连发几条，全拼起来又长又乱
    const first = text.split('\n').map((s) => s.trim()).find(Boolean) ?? text;
    const preview = first.replace(/\s+/g, ' ').slice(0, 60);
    this.db
      .prepare(
        `UPDATE characters SET last_message=?, last_message_at=?, unread=unread+?, updated_at=? WHERE id=?`,
      )
      .run(preview, at, incUnread ? 1 : 0, Date.now(), id);
  }

  markRead(id: string): void {
    this.db.prepare('UPDATE characters SET unread=0 WHERE id=?').run(id);
  }

  // ==================== 消息 ====================

  addMessage(
    characterId: string,
    role: 'user' | 'assistant',
    content: string,
    opts?: {
      emotion?: string; tokens?: number; createdAt?: number; imagePath?: string; imageDesc?: string;
      audioPath?: string; audioSeconds?: number; proactive?: boolean;
      stickerFile?: string; images?: string[]; quoteText?: string;
    },
  ): Message {
    const at = opts?.createdAt ?? Date.now();
    const imagePath = opts?.imagePath ?? '';
    const imageDesc = opts?.imageDesc ?? '';
    const audioPath = opts?.audioPath ?? '';
    const audioSeconds = opts?.audioSeconds ?? 0;
    const proactive = Boolean(opts?.proactive);
    const stickerFile = opts?.stickerFile ?? '';
    const images = opts?.images?.length ? opts.images : imagePath ? [imagePath] : [];
    const quoteText = opts?.quoteText ?? '';
    const info = this.db
      .prepare(
        `INSERT INTO messages
          (character_id,role,content,emotion,tokens,created_at,image_path,image_desc,audio_path,audio_seconds,
           proactive,sticker_file,images_json,quote_text,summarized)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
      )
      .run(
        characterId, role, content, opts?.emotion ?? '', opts?.tokens ?? 0, at,
        imagePath, imageDesc, audioPath, audioSeconds, proactive ? 1 : 0,
        stickerFile, JSON.stringify(images), quoteText,
      );
    return {
      id: Number(info.lastInsertRowid),
      characterId,
      role,
      content,
      emotion: opts?.emotion ?? '',
      tokens: opts?.tokens ?? 0,
      createdAt: at,
      imagePath,
      imageDesc,
      audioPath,
      audioSeconds,
      proactive,
      stickerFile,
      images,
      quoteText,
      summarized: false,
    };
  }

  listMessages(characterId: string, limit = 200): Message[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE character_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(characterId, limit) as unknown as Array<{
      id: number; character_id: string; role: string; content: string; emotion: string;
      tokens: number; created_at: number; image_path: string; image_desc: string;
      audio_path: string; audio_seconds: number; proactive: number;
      sticker_file: string; images_json: string; quote_text: string; summarized: number;
    }>;
    return rows.map(rowToMessage).reverse();
  }

  /** 全库最大消息 id：前端拿它做增量轮询，比每次拉全量列表省得多 */
  maxMessageId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM messages').get() as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** 某角色最近一条消息（用来判断"最后一句是不是她自己主动发的"） */
  lastMessage(characterId: string): Message | null {
    const rows = this.listMessages(characterId, 1);
    return rows[0] ?? null;
  }

  /** 最近一条「用户本人」消息时间：主动消息判据里排除机器人自己说的 */
  lastUserMessageAt(characterId: string): number {
    const row = this.db
      .prepare("SELECT MAX(created_at) AS t FROM messages WHERE character_id=? AND role='user'")
      .get(characterId) as unknown as { t: number | null } | undefined;
    return row?.t ?? 0;
  }

  listMessagesSinceId(characterId: string, afterId: number, limit = 50): Message[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE character_id=? AND id>? ORDER BY id ASC LIMIT ?')
      .all(characterId, afterId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowToMessage);
  }

  clearMessages(characterId: string): void {
    this.db.prepare('DELETE FROM messages WHERE character_id = ?').run(characterId);
    this.db
      .prepare("UPDATE characters SET last_message='', last_message_at=0, unread=0 WHERE id=?")
      .run(characterId);
  }

  countMessages(characterId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE character_id = ?')
      .get(characterId) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  countMemories(characterId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM memories WHERE character_id = ?')
      .get(characterId) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  setMessageEmotion(id: number, emotion: string): void {
    this.db.prepare('UPDATE messages SET emotion=? WHERE id=?').run(emotion, id);
  }

  getMessage(id: number): Message | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id) as unknown as
      | Record<string, unknown>
      | undefined;
    return r ? rowToMessage(r) : null;
  }

  /** 给她的一条消息补上语音：合成一次存成文件，之后点开就是这条语音，不再重新合成 */
  setMessageAudio(id: number, audioPath: string, audioSeconds: number): void {
    this.db
      .prepare('UPDATE messages SET audio_path=?, audio_seconds=? WHERE id=?')
      .run(audioPath, Math.max(0, audioSeconds), id);
  }

  setMessageImageDesc(id: number, desc: string): void {
    this.db.prepare('UPDATE messages SET image_desc=? WHERE id=?').run(desc, id);
  }

  /** 主动消息在生成期间被用户打断时撤销：删消息、删日志、回退列表预览与未读 */
  deleteMessage(id: number): void {
    const row = this.db
      .prepare('SELECT character_id FROM messages WHERE id=?')
      .get(id) as unknown as { character_id: string } | undefined;
    if (!row) return;
    this.db.prepare('DELETE FROM messages WHERE id=?').run(id);
    this.db
      .prepare('DELETE FROM proactive_log WHERE id=(SELECT MAX(id) FROM proactive_log WHERE character_id=?)')
      .run(row.character_id);
    this.db.prepare('UPDATE characters SET unread=MAX(0,unread-1) WHERE id=?').run(row.character_id);
    const last = this.listMessages(row.character_id, 1)[0];
    this.db
      .prepare('UPDATE characters SET last_message=?, last_message_at=? WHERE id=?')
      .run(last ? (last.content.split('\n').find((s) => s.trim()) ?? '').trim().slice(0, 60) : '', last?.createdAt ?? 0, row.character_id);
  }

  /** 最近一条用户消息的情绪，用于下一轮语气调整 */
  lastUserEmotion(characterId: string): string {
    const row = this.db
      .prepare("SELECT emotion FROM messages WHERE character_id=? AND role='user' AND emotion<>'' ORDER BY id DESC LIMIT 1")
      .get(characterId) as unknown as { emotion: string } | undefined;
    return row?.emotion ?? '';
  }

  // ==================== 记忆 ====================

  addMemory(characterId: string, content: string, keywords = '', importance = 0.6): void {
    const dup = this.db
      .prepare('SELECT id FROM memories WHERE character_id=? AND content=?')
      .get(characterId, content) as unknown as { id: number } | undefined;
    if (dup) {
      this.db.prepare('UPDATE memories SET importance=MAX(importance,?) WHERE id=?').run(importance, dup.id);
      return;
    }
    this.db
      .prepare('INSERT INTO memories (character_id,content,keywords,importance,created_at) VALUES (?,?,?,?,?)')
      .run(characterId, content, keywords, importance, Date.now());
  }

  listMemories(characterId: string, limit = 50): Memory[] {
    const rows = this.db
      .prepare('SELECT * FROM memories WHERE character_id=? ORDER BY importance DESC, created_at DESC LIMIT ?')
      .all(characterId, limit) as unknown as Array<{
      id: number; character_id: string; content: string; keywords: string; importance: number;
      created_at: number; last_hit_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      characterId: r.character_id,
      content: r.content,
      keywords: r.keywords,
      importance: r.importance,
      createdAt: r.created_at,
      lastHitAt: r.last_hit_at,
    }));
  }

  /**
   * 记忆召回：照 memory/retriever.ts 的思路 —— 先提检索词，再按命中比例打分，
   * 叠上重要度和时间衰减。没有向量模型也能用。
   */
  searchMemories(characterId: string, text: string, limit = 8): Memory[] {
    const terms = extractQueryTerms(text).split(' ').filter(Boolean);
    if (!terms.length) return [];

    const all = this.listMemories(characterId, 200);
    const scored = all.map((m) => {
      const hay = `${m.content} ${m.keywords}`.toLowerCase();
      let hit = 0;
      for (const t of terms) if (hay.includes(t.toLowerCase())) hit++;
      const ratio = hit / terms.length;
      const days = (Date.now() - m.createdAt) / 86400000;
      // 时间衰减：两个月左右减半，避免老事一直压着新事
      const decay = Math.exp(-days / 60);
      const score = (m.importance * 0.6 + ratio * 1.4) * decay;
      return { m, score, ratio };
    });

    const picked = scored
      .filter((s) => s.ratio > 0 && s.score > 0.25)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (picked.length) {
      const stmt = this.db.prepare('UPDATE memories SET last_hit_at=? WHERE id=?');
      for (const p of picked) stmt.run(Date.now(), p.m.id);
    }
    return picked.map((p) => p.m);
  }

  deleteMemory(id: number): void {
    this.db.prepare('DELETE FROM memories WHERE id=?').run(id);
  }

  clearMemories(characterId: string): void {
    this.db.prepare('DELETE FROM memories WHERE character_id=?').run(characterId);
  }

  // ==================== 空间动态 ====================

  addMoment(characterId: string, content: string, createdAt = Date.now()): Moment {
    const info = this.db
      .prepare('INSERT INTO moments (character_id,content,liked,created_at) VALUES (?,?,0,?)')
      .run(characterId, content, createdAt);
    return { id: Number(info.lastInsertRowid), characterId, content, liked: false, createdAt };
  }

  listMoments(limit = 50): Moment[] {
    const rows = this.db
      .prepare('SELECT * FROM moments ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(limit) as unknown as Array<{
      id: number; character_id: string; content: string; liked: number; created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      characterId: r.character_id,
      content: r.content,
      liked: r.liked === 1,
      createdAt: r.created_at,
    }));
  }

  likeMoment(id: number, liked: boolean): void {
    this.db.prepare('UPDATE moments SET liked=? WHERE id=?').run(liked ? 1 : 0, id);
  }

  deleteMoment(id: number): void {
    this.db.prepare('DELETE FROM moments WHERE id=?').run(id);
    this.db.prepare('DELETE FROM moment_comments WHERE moment_id=?').run(id);
  }

  /** 某个角色最近一条动态的时间，用于判断"该让她发点新东西了" */
  latestMomentAt(characterId: string): number {
    const row = this.db
      .prepare('SELECT MAX(created_at) AS at FROM moments WHERE character_id=?')
      .get(characterId) as unknown as { at: number | null } | undefined;
    return row?.at ?? 0;
  }

  latestMomentAtAll(): number {
    const row = this.db.prepare('SELECT MAX(created_at) AS at FROM moments').get() as unknown as
      | { at: number | null }
      | undefined;
    return row?.at ?? 0;
  }

  // ==================== 动态评论 ====================

  addComment(momentId: number, author: string, content: string): MomentComment {
    const at = Date.now();
    const info = this.db
      .prepare('INSERT INTO moment_comments (moment_id,author,content,created_at) VALUES (?,?,?,?)')
      .run(momentId, author, content, at);
    return { id: Number(info.lastInsertRowid), momentId, author, content, createdAt: at };
  }

  listComments(momentId: number): MomentComment[] {
    const rows = this.db
      .prepare('SELECT * FROM moment_comments WHERE moment_id=? ORDER BY created_at ASC LIMIT 100')
      .all(momentId) as unknown as Array<{
      id: number; moment_id: number; author: string; content: string; created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      momentId: r.moment_id,
      author: r.author,
      content: r.content,
      createdAt: r.created_at,
    }));
  }

  countComments(momentId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM moment_comments WHERE moment_id=?')
      .get(momentId) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** 全库最大评论 id：评论回复是后台异步落的，前端靠它判断有没有新回复 */
  maxCommentId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM moment_comments').get() as unknown as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  deleteComment(id: number): void {
    this.db.prepare('DELETE FROM moment_comments WHERE id=?').run(id);
  }

  // ==================== 主动消息日志 ====================

  addProactiveLog(characterId: string, content: string, reason: string): void {
    this.db
      .prepare('INSERT INTO proactive_log (character_id,content,reason,created_at) VALUES (?,?,?,?)')
      .run(characterId, content, reason, Date.now());
  }

  countProactiveSince(characterId: string, since: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM proactive_log WHERE character_id=? AND created_at>=?')
      .get(characterId, since) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  listProactiveRecent(limit = 20): ProactiveLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM proactive_log ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(limit) as unknown as Array<{
      id: number; character_id: string; content: string; reason: string; created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      characterId: r.character_id,
      content: r.content,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  // ==================== 动态评论回复待办 ====================

  addPendingCommentReply(momentId: number, commentId: number, characterId: string): number {
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO pending_comment_replies (moment_id,comment_id,character_id,state,attempts,error,created_at,updated_at)
         VALUES (?,?,?,'pending',0,'',?,?)`,
      )
      .run(momentId, commentId, characterId, now, now);
    return Number(info.lastInsertRowid);
  }

  /** 进程重启时把卡在 running 的待办放回队列（超过 2 分钟算卡死） */
  resetStalePendingReplies(before: number): number {
    const info = this.db
      .prepare("UPDATE pending_comment_replies SET state='pending', updated_at=? WHERE state='running' AND updated_at<?")
      .run(Date.now(), before);
    return Number(info.changes);
  }

  /** 带条件抢占，防止两个 tick 叠着执行同一条 */
  claimPendingCommentReplies(limit = 4): PendingCommentReply[] {
    const rows = this.db
      .prepare("SELECT * FROM pending_comment_replies WHERE state='pending' ORDER BY created_at ASC LIMIT ?")
      .all(limit) as unknown as Array<Record<string, unknown>>;
    const out: PendingCommentReply[] = [];
    for (const r of rows) {
      const claimed = this.db
        .prepare("UPDATE pending_comment_replies SET state='running', updated_at=? WHERE id=? AND state='pending'")
        .run(Date.now(), Number(r['id']));
      if (!Number(claimed.changes)) continue;
      out.push({
        id: Number(r['id']),
        momentId: Number(r['moment_id']),
        commentId: Number(r['comment_id']),
        characterId: String(r['character_id']),
        state: 'running',
        attempts: Number(r['attempts']),
        error: String(r['error'] ?? ''),
        createdAt: Number(r['created_at']),
        updatedAt: Date.now(),
      });
    }
    return out;
  }

  finishPendingCommentReply(id: number): void {
    this.db.prepare("UPDATE pending_comment_replies SET state='done', error='', updated_at=? WHERE id=?").run(Date.now(), id);
  }

  /** 失败不直接丢：attempts 没到上限就退回 pending，下一轮再试 */
  failPendingCommentReply(id: number, error: string, maxAttempts = 3): void {
    const row = this.db
      .prepare('SELECT attempts FROM pending_comment_replies WHERE id=?')
      .get(id) as unknown as { attempts: number } | undefined;
    const attempts = (row?.attempts ?? 0) + 1;
    const state = attempts >= maxAttempts ? 'failed' : 'pending';
    this.db
      .prepare('UPDATE pending_comment_replies SET state=?, attempts=?, error=?, updated_at=? WHERE id=?')
      .run(state, attempts, error.slice(0, 300), Date.now(), id);
  }

  countPendingCommentReplies(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM pending_comment_replies WHERE state IN ('pending','running')")
      .get() as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  // ==================== 设置 ====================

  getSetting(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as unknown as { value: string } | undefined;
    return row?.value ?? fallback;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }

  allSettings(): Record<string, string> {
    const rows = this.db.prepare('SELECT key,value FROM settings').all() as unknown as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}
