/**
 * 点歌本：把「用户说这首歌叫什么」和实际音频绑在一起。
 *
 * 两个必须的设计：
 *   1. **音频要复制到自己目录**。NapCat 给的临时路径会被定期清理，
 *      只记路径过两天就是死链，点歌直接失败。
 *   2. **名字要规范化后单独存一列**。用户可能写「《雨爱》」「雨爱 司凤版」，
 *      展示用原文，匹配用去掉书名号/空格/大小写之后的形态。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface SongRecord {
  id: number;
  scope: string;
  /** 规范化名字（匹配用） */
  name: string;
  /** 用户原本的写法（展示用） */
  display: string;
  /** 相对 songsDir 的文件名 */
  file: string;
  ext: string;
  bytes: number;
  usedCount: number;
  lastUsed: number | null;
}

export interface SongHit {
  song: SongRecord;
  /** true = 名字完全一致，可以直接唱；false = 只是像，得先确认 */
  exact: boolean;
}

/**
 * 名字规范化。
 *
 * 去掉书名号、引号、空白，统一小写 —— 这些差异用户根本不会在意，
 * 但会让「唱《雨爱》」和「唱雨爱」匹配不上。
 */
export function normalizeSongName(raw: string): string {
  return raw
    .replace(/[《》〈〉「」『』【】\[\]"'“”‘’]/g, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

/** 名字里常见的无意义后缀，比较时去掉 */
function looseName(name: string): string {
  return normalizeSongName(name).replace(/(这首歌|那首歌|歌|版)$/g, '');
}

export class SongStore {
  constructor(
    private readonly db: DatabaseSync,
    /** 音频存放目录 */
    readonly dir: string,
  ) {
    fs.mkdirSync(dir, { recursive: true });
  }

  /** 存一首。同名会覆盖（用户改口时以最新为准） */
  save(scope: string, display: string, audio: Buffer, ext: string): SongRecord {
    const name = normalizeSongName(display);
    if (!name) throw new Error('歌名不能是空的');
    if (audio.length === 0) throw new Error('音频是空的');

    const safeExt = (ext || 'mp3').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
    // 内容寻址：同一首歌反复记不会堆一堆副本
    const hash = createHash('sha256').update(audio).digest('hex').slice(0, 16);
    const file = `${hash}.${safeExt}`;
    const full = path.join(this.dir, file);
    if (!fs.existsSync(full)) fs.writeFileSync(full, audio);

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO songs (scope,name,display,file,ext,bytes,created_at,used_count)
         VALUES (?,?,?,?,?,?,?,0)
         ON CONFLICT(scope,name) DO UPDATE SET
           display=excluded.display, file=excluded.file, ext=excluded.ext,
           bytes=excluded.bytes, created_at=excluded.created_at`,
      )
      .run(scope, name, display.trim(), file, safeExt, audio.length, now);

    const row = this.db
      .prepare('SELECT * FROM songs WHERE scope=? AND name=?')
      .get(scope, name) as Record<string, unknown> | undefined;
    if (!row) throw new Error('保存后查不到，可能是并发覆盖');
    return toRecord(row);
  }

  /**
   * 找歌。先精确，再模糊。
   *
   * 模糊只做「互相包含」这一种 —— 用户说「唱雨爱」而库里是「雨爱司凤版」，
   * 这时候不能自作主张替他选，必须回一句确认。
   */
  find(scope: string, query: string): SongHit | null {
    const q = normalizeSongName(query);
    if (!q) return null;

    const exact = this.db
      .prepare('SELECT * FROM songs WHERE scope=? AND name=?')
      .get(scope, q) as Record<string, unknown> | undefined;
    if (exact) return { song: toRecord(exact), exact: true };

    // 去掉「版」「歌」这类后缀再比一次，仍然算精确
    const lq = looseName(q);
    if (lq && lq !== q) {
      const rows = this.db.prepare('SELECT * FROM songs WHERE scope=?').all(scope) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const rec = toRecord(row);
        if (looseName(rec.name) === lq) return { song: rec, exact: true };
      }
    }

    // 模糊：包含关系。命中多条就取名字最接近（长度差最小）的那个
    const rows = this.db.prepare('SELECT * FROM songs WHERE scope=?').all(scope) as Array<Record<string, unknown>>;
    let best: { song: SongRecord; score: number } | null = null;
    for (const row of rows) {
      const rec = toRecord(row);
      const n = rec.name;
      const contains = n.includes(q) || q.includes(n) || (lq && (looseName(n).includes(lq) || lq.includes(looseName(n))));
      if (!contains) continue;
      const score = Math.abs(n.length - q.length);
      if (!best || score < best.score) best = { song: rec, score };
    }
    return best ? { song: best.song, exact: false } : null;
  }

  /** 按 id 取（确认「是这首吗」之后回来拿记录用） */
  byId(scope: string, id: number): SongRecord | null {
    const row = this.db
      .prepare('SELECT * FROM songs WHERE id=? AND scope=?')
      .get(id, scope) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : null;
  }

  list(scope: string, limit = 30): SongRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM songs WHERE scope=? ORDER BY COALESCE(last_used, created_at) DESC LIMIT ?')
      .all(scope, limit) as Array<Record<string, unknown>>;
    return rows.map(toRecord);
  }

  remove(scope: string, query: string): SongRecord | null {
    const hit = this.find(scope, query);
    if (!hit) return null;
    this.db.prepare('DELETE FROM songs WHERE id=?').run(hit.song.id);
    // 文件可能是别的记录共用的（内容寻址），确认没人用了才删
    const still = this.db.prepare('SELECT 1 FROM songs WHERE file=? LIMIT 1').get(hit.song.file);
    if (!still) fs.rm(path.join(this.dir, hit.song.file), { force: true }, () => {});
    return hit.song;
  }

  touch(id: number): void {
    this.db.prepare('UPDATE songs SET used_count=used_count+1, last_used=? WHERE id=?').run(Date.now(), id);
  }

  /** 绝对路径；文件被别人删了就返回 null */
  pathOf(song: SongRecord): string | null {
    const full = path.join(this.dir, song.file);
    return fs.existsSync(full) ? full : null;
  }
}

function toRecord(row: Record<string, unknown>): SongRecord {
  return {
    id: Number(row['id']),
    scope: String(row['scope']),
    name: String(row['name']),
    display: String(row['display']),
    file: String(row['file']),
    ext: String(row['ext']),
    bytes: Number(row['bytes'] ?? 0),
    usedCount: Number(row['used_count'] ?? 0),
    lastUsed: row['last_used'] == null ? null : Number(row['last_used']),
  };
}
