/**
 * P1/P2 新增数据表，独立于 store.ts 的老 SCHEMA。
 *
 * 为什么单独放：老 store.ts 已经九百多行，把摘要 / 情绪 / 贴纸的表与方法塞进去，
 * 会让「原有能力」和「这轮新加的」混在一起不好回溯。这里持同一个 DatabaseSync，
 * 建表时用 IF NOT EXISTS，删角色时按 character_id 一起清干净。
 * QQ 的 brain.db 依旧只读，这里全部落在 companion.db。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { EmotionScore, EmotionState } from './emotion.js';

const SCHEMA_EXTRAS = `
CREATE TABLE IF NOT EXISTS summaries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  level        INTEGER NOT NULL DEFAULT 1,
  content      TEXT NOT NULL,
  msg_from_id  INTEGER NOT NULL DEFAULT 0,
  msg_to_id    INTEGER NOT NULL DEFAULT 0,
  msg_count    INTEGER NOT NULL DEFAULT 0,
  tokens       INTEGER NOT NULL DEFAULT 0,
  covered      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_summary_char ON summaries(character_id, covered, level DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS emotion_state (
  character_id TEXT PRIMARY KEY,
  label        TEXT NOT NULL DEFAULT '平静',
  valence      REAL NOT NULL DEFAULT 0,
  arousal      REAL NOT NULL DEFAULT 0,
  dominance    REAL NOT NULL DEFAULT 0,
  intensity    REAL NOT NULL DEFAULT 0,
  confidence   REAL NOT NULL DEFAULT 0,
  samples      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS emotion_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  label        TEXT NOT NULL,
  valence      REAL NOT NULL DEFAULT 0,
  arousal      REAL NOT NULL DEFAULT 0,
  dominance    REAL NOT NULL DEFAULT 0,
  intensity    REAL NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_emohist_char ON emotion_history(character_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sticker_usage (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  file         TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sticker_char ON sticker_usage(character_id, created_at DESC);
`;

export interface Summary {
  id: number;
  characterId: string;
  level: number;
  content: string;
  msgFromId: number;
  msgToId: number;
  msgCount: number;
  tokens: number;
  covered: boolean;
  createdAt: number;
}

export interface EmotionPoint extends EmotionScore {
  id: number;
  characterId: string;
  createdAt: number;
}

type Row = Record<string, unknown>;

export class CompanionExtras {
  constructor(readonly db: DatabaseSync) {
    this.db.exec(SCHEMA_EXTRAS);
  }

  // ==================== 长对话摘要 ====================

  addSummary(input: {
    characterId: string; level?: number; content: string;
    msgFromId?: number; msgToId?: number; msgCount?: number; tokens?: number;
  }): Summary {
    const at = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO summaries (character_id,level,content,msg_from_id,msg_to_id,msg_count,tokens,covered,created_at)
         VALUES (?,?,?,?,?,?,?,0,?)`,
      )
      .run(
        input.characterId, input.level ?? 1, input.content,
        input.msgFromId ?? 0, input.msgToId ?? 0, input.msgCount ?? 0, input.tokens ?? 0, at,
      );
    return {
      id: Number(info.lastInsertRowid),
      characterId: input.characterId,
      level: input.level ?? 1,
      content: input.content,
      msgFromId: input.msgFromId ?? 0,
      msgToId: input.msgToId ?? 0,
      msgCount: input.msgCount ?? 0,
      tokens: input.tokens ?? 0,
      covered: false,
      createdAt: at,
    };
  }

  /** 参与 prompt 的摘要：优先高层级（合并过的），同级取最新，被覆盖的不算 */
  activeSummaries(characterId: string, limit = 3): Summary[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM summaries WHERE character_id=? AND covered=0 ORDER BY level DESC, created_at DESC, id DESC LIMIT ?',
      )
      .all(characterId, limit) as unknown as Row[];
    return rows.map(summaryFromRow);
  }

  listSummaries(characterId: string, limit = 30): Summary[] {
    const rows = this.db
      .prepare('SELECT * FROM summaries WHERE character_id=? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(characterId, limit) as unknown as Row[];
    return rows.map(summaryFromRow);
  }

  countActiveLevel(characterId: string, level: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM summaries WHERE character_id=? AND covered=0 AND level=?')
      .get(characterId, level) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  oldestOfLevel(characterId: string, level: number, limit: number): Summary[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM summaries WHERE character_id=? AND covered=0 AND level=? ORDER BY created_at ASC, id ASC LIMIT ?',
      )
      .all(characterId, level, limit) as unknown as Row[];
    return rows.map(summaryFromRow);
  }

  coverSummaries(ids: number[]): void {
    if (!ids.length) return;
    const stmt = this.db.prepare('UPDATE summaries SET covered=1 WHERE id=?');
    for (const id of ids) stmt.run(id);
  }

  /** 把一批消息标成「已进摘要」，压缩游标靠它推进 */
  markSummarized(characterId: string, uptoId: number): number {
    const info = this.db
      .prepare('UPDATE messages SET summarized=1 WHERE character_id=? AND summarized=0 AND id<=?')
      .run(characterId, uptoId);
    return Number(info.changes);
  }

  deleteSummary(id: number): void {
    this.db.prepare('DELETE FROM summaries WHERE id=?').run(id);
  }

  clearSummaries(characterId: string): void {
    this.db.prepare('DELETE FROM summaries WHERE character_id=?').run(characterId);
    this.db.prepare('UPDATE messages SET summarized=0 WHERE character_id=?').run(characterId);
    this.setCursor(characterId, 'summaryMsgId', 0);
    this.setCursor(characterId, 'summaryLevel1Count', 0);
  }

  getCursor(characterId: string, key: string): number {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(`${key}:${characterId}`) as unknown as
      | { value: string }
      | undefined;
    return Number(row?.value ?? 0) || 0;
  }

  setCursor(characterId: string, key: string, value: number): void {
    this.db
      .prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(`${key}:${characterId}`, String(value));
  }

  // ==================== 情绪状态与曲线 ====================

  getEmotionState(characterId: string): EmotionState | null {
    const r = this.db.prepare('SELECT * FROM emotion_state WHERE character_id=?').get(characterId) as unknown as
      | Row
      | undefined;
    if (!r) return null;
    return {
      label: String(r['label'] ?? '平静'),
      valence: Number(r['valence'] ?? 0),
      arousal: Number(r['arousal'] ?? 0),
      dominance: Number(r['dominance'] ?? 0),
      intensity: Number(r['intensity'] ?? 0),
      confidence: Number(r['confidence'] ?? 0),
      samples: Number(r['samples'] ?? 0),
      updatedAt: Number(r['updated_at'] ?? 0),
    };
  }

  /** 一次写入状态 + 曲线，事务里做，避免只落一半 */
  saveEmotionState(characterId: string, score: EmotionScore): EmotionState {
    const at = Date.now();
    const prev = this.getEmotionState(characterId);
    const samples = (prev?.samples ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO emotion_state
           (character_id,label,valence,arousal,dominance,intensity,confidence,samples,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(character_id) DO UPDATE SET
           label=excluded.label, valence=excluded.valence, arousal=excluded.arousal,
           dominance=excluded.dominance, intensity=excluded.intensity,
           confidence=excluded.confidence, samples=excluded.samples, updated_at=excluded.updated_at`,
      )
      .run(
        characterId, score.label, score.valence, score.arousal, score.dominance,
        score.intensity, score.confidence, samples, at,
      );
    this.db
      .prepare(
        `INSERT INTO emotion_history (character_id,label,valence,arousal,dominance,intensity,created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(characterId, score.label, score.valence, score.arousal, score.dominance, score.intensity, at);
    return { ...score, samples, updatedAt: at };
  }

  emotionHistory(characterId: string, limit = 40): EmotionPoint[] {
    const rows = this.db
      .prepare('SELECT * FROM emotion_history WHERE character_id=? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(characterId, limit) as unknown as Row[];
    return rows
      .map((r) => ({
        id: Number(r['id']),
        characterId: String(r['character_id'] ?? ''),
        label: String(r['label'] ?? '平静'),
        valence: Number(r['valence'] ?? 0),
        arousal: Number(r['arousal'] ?? 0),
        dominance: Number(r['dominance'] ?? 0),
        intensity: Number(r['intensity'] ?? 0),
        confidence: 1,
        createdAt: Number(r['created_at'] ?? 0),
      }))
      .reverse();
  }

  clearEmotion(characterId: string): void {
    this.db.prepare('DELETE FROM emotion_state WHERE character_id=?').run(characterId);
    this.db.prepare('DELETE FROM emotion_history WHERE character_id=?').run(characterId);
  }

  // ==================== 贴纸使用记录 ====================

  noteSticker(characterId: string, file: string): void {
    this.db
      .prepare('INSERT INTO sticker_usage (character_id,file,created_at) VALUES (?,?,?)')
      .run(characterId, file, Date.now());
  }

  lastStickerAt(characterId: string): number {
    const row = this.db
      .prepare('SELECT MAX(created_at) AS t FROM sticker_usage WHERE character_id=?')
      .get(characterId) as unknown as { t: number | null } | undefined;
    return row?.t ?? 0;
  }

  recentStickerFiles(characterId: string, limit = 3): string[] {
    const rows = this.db
      .prepare('SELECT file FROM sticker_usage WHERE character_id=? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(characterId, limit) as unknown as Array<{ file: string }>;
    return rows.map((r) => r.file);
  }

  countStickers(characterId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM sticker_usage WHERE character_id=?')
      .get(characterId) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  purgeCharacter(characterId: string): void {
    for (const table of ['summaries', 'emotion_state', 'emotion_history', 'sticker_usage']) {
      this.db.prepare(`DELETE FROM ${table} WHERE character_id=?`).run(characterId);
    }
    for (const key of ['summaryMsgId', 'summaryLevel1Count', 'summaryLevel2Count']) {
      this.db.prepare('DELETE FROM settings WHERE key=?').run(`${key}:${characterId}`);
    }
  }
}

function summaryFromRow(r: Row): Summary {
  return {
    id: Number(r['id']),
    characterId: String(r['character_id'] ?? ''),
    level: Number(r['level'] ?? 1),
    content: String(r['content'] ?? ''),
    msgFromId: Number(r['msg_from_id'] ?? 0),
    msgToId: Number(r['msg_to_id'] ?? 0),
    msgCount: Number(r['msg_count'] ?? 0),
    tokens: Number(r['tokens'] ?? 0),
    covered: Number(r['covered'] ?? 0) === 1,
    createdAt: Number(r['created_at'] ?? 0),
  };
}
