/**
 * node:sqlite 的 sql.js 适配层。
 *
 * 项目里的用法很窄：`new DatabaseSync(path)`、`db.exec(sql)`、
 * `db.prepare(sql).run(...args)/get(...args)/all(...args)`、`db.close()`。
 * 位置参数 `?`，没有命名参数、没有 iterate、没有自定义函数，所以适配器很小。
 *
 * 数据本身是内存里的 sql.js 数据库，写完之后 debounce 导出成字节写回文件系统，
 * 再由主线程落到 App 私有目录。导出是整库序列化，所以攒 400ms 再写。
 */
import fs from './fs.js';

let SQL: any = null;

export function setSqlJs(mod: any): void {
  SQL = mod;
}

type SaveTimer = ReturnType<typeof setTimeout> | null;
let saveTimer: SaveTimer = null;
const dirtyDbs = new Set<any>();

function scheduleSave(db: any): void {
  dirtyDbs.add(db);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const list = [...dirtyDbs];
    dirtyDbs.clear();
    for (const d of list) {
      try {
        d.__flush?.();
      } catch {
        /* 落盘失败不影响内存里的数据 */
      }
    }
  }, 400);
}

function toNative(v: any): any {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.getTime();
  return v;
}

class StatementSync {
  constructor(
    private db: any,
    private sql: string,
  ) {}

  all(...params: any[]): any[] {
    const stmt = this.db.__raw.prepare(this.sql);
    try {
      if (params.length) stmt.bind(params.map(toNative));
      const out: any[] = [];
      while (stmt.step()) out.push(stmt.getAsObject());
      return out;
    } finally {
      stmt.free();
    }
  }

  get(...params: any[]): any {
    return this.all(...params)[0];
  }

  run(...params: any[]): { changes: number; lastInsertRowid: number } {
    const stmt = this.db.__raw.prepare(this.sql);
    try {
      if (params.length) stmt.bind(params.map(toNative));
      stmt.step();
    } finally {
      stmt.free();
    }
    const changes = this.db.__raw.getRowsModified();
    let last = 0;
    try {
      const r = this.db.__raw.exec('SELECT last_insert_rowid() AS id');
      last = Number(r?.[0]?.values?.[0]?.[0] ?? 0);
    } catch {
      /* 某些语句没有 rowid */
    }
    this.db.__dirty();
    return { changes, lastInsertRowid: last };
  }
}

export class DatabaseSync {
  __raw: any;
  __path: string;
  __readOnly: boolean;

  constructor(p: string, opts?: { readOnly?: boolean }) {
    if (!SQL) throw new Error('sql.js 还没初始化');
    this.__path = p;
    this.__readOnly = Boolean(opts?.readOnly);
    const has = fs.existsSync(p);
    if (!has && this.__readOnly) {
      const e = new Error(`ENOENT: no such file or directory, open '${p}'`) as NodeJS.ErrnoException;
      e.code = 'ENOENT';
      throw e;
    }
    const bytes = has ? (fs.readFileSync(p) as Uint8Array) : null;
    this.__raw = bytes && bytes.length ? new SQL.Database(new Uint8Array(bytes)) : new SQL.Database();
    try {
      this.__raw.run('PRAGMA foreign_keys = ON');
    } catch {
      /* 旧库可能不认 */
    }
  }

  exec(sql: string): void {
    this.__raw.exec(sql);
    this.__dirty();
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(this, sql);
  }

  __dirty(): void {
    if (this.__readOnly) return;
    scheduleSave(this);
  }

  __flush(): void {
    if (this.__readOnly) return;
    const data: Uint8Array = this.__raw.export();
    fs.writeFileSync(this.__path, data);
  }

  close(): void {
    this.__flush();
    try {
      this.__raw.close();
    } catch {
      /* noop */
    }
  }
}

export default { DatabaseSync };

/** 应用退到后台时，把还没落盘的数据库立刻写掉 */
export function flushAll(): void {
  for (const db of dirtyDbs) {
    try {
      db.__flush();
    } catch {
      /* noop */
    }
  }
  dirtyDbs.clear();
}
