/**
 * 内存文件系统（浏览器 / Worker 里替代 node:fs）
 *
 * 为什么是内存：后端几百处 `fs.*Sync`，改成异步要动几千行。这里把整个应用目录
 * （config + data + runtime，几 MB）在启动时读进内存，同步 API 全部照旧；
 * 每次写盘通过 persist 回调推给主线程，由 Capacitor Filesystem 落到 App 私有目录。
 *
 * 不是通用 fs：只覆盖本项目用到的那部分（见文件末尾的默认导出）。
 * 目录用 Set 维护，文件用 Map<string, Uint8Array>，路径一律 posix 风格。
 */
import { Buffer } from 'buffer';

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>(['/']);
const mtimes = new Map<string, number>();
const openFds = new Map<number, string>();
let fdSeq = 16;

/** 写盘回调：data 为 null 表示删除 */
let persist: ((p: string, data: Uint8Array | null) => void) | null = null;

export function setPersist(fn: (p: string, data: Uint8Array | null) => void): void {
  persist = fn;
}

export function normPath(p: string): string {
  let s = String(p ?? '').replace(/\\/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (!s.startsWith('/')) s = `/${s}`;
  return s;
}

const parentOf = (p: string): string => {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
};

const ensureParents = (p: string): void => {
  let d = parentOf(p);
  while (d !== '/') {
    if (dirs.has(d)) break;
    dirs.add(d);
    d = parentOf(d);
  }
};

const enoent = (p: string, sys = 'open'): NodeJS.ErrnoException => {
  const e = new Error(`ENOENT: no such file or directory, ${sys} '${p}'`) as NodeJS.ErrnoException;
  e.code = 'ENOENT';
  return e;
};

/** 启动时把主线程读到的文件灌进来 */
export function hydrate(list: Array<{ path: string; b64: string }>, dirList: string[] = []): number {
  for (const d of dirList) {
    const key = normPath(d);
    dirs.add(key);
    ensureParents(key);
  }
  for (const f of list) {
    const key = normPath(f.path);
    files.set(key, new Uint8Array(Buffer.from(f.b64, 'base64')));
    mtimes.set(key, Date.now());
    ensureParents(key);
  }
  return files.size;
}

export function listFiles(): string[] {
  return [...files.keys()];
}

function toBytes(data: string | Uint8Array | ArrayBuffer, encoding = 'utf8'): Uint8Array {
  if (typeof data === 'string') return new Uint8Array(Buffer.from(data, encoding as BufferEncoding));
  if (data instanceof Uint8Array) return new Uint8Array(data);
  return new Uint8Array(data);
}

function markDirty(p: string, data: Uint8Array | null): void {
  if (!persist) return;
  try {
    persist(p, data);
  } catch {
    /* 落盘失败不能把业务写崩 */
  }
}

// ==================== 读写 ====================

export function readFileSync(p: string | number, opts?: any): any {
  if (typeof p === 'number') {
    const path = openFds.get(p);
    if (!path) throw enoent(String(p), 'read');
    return readFileSync(path, opts);
  }
  const key = normPath(p);
  const buf = files.get(key);
  if (!buf) throw enoent(p);
  const enc = typeof opts === 'string' ? opts : opts?.encoding;
  if (enc) return Buffer.from(buf).toString(enc as BufferEncoding);
  return Buffer.from(buf);
}

export function writeFileSync(p: string | number, data: string | Uint8Array | ArrayBuffer, opts?: any): void {
  if (typeof p === 'number') {
    const path = openFds.get(p);
    if (!path) throw enoent(String(p), 'write');
    writeFileSync(path, data, opts);
    return;
  }
  const key = normPath(p);
  const enc = typeof opts === 'string' ? opts : opts?.encoding ?? 'utf8';
  const bytes = toBytes(data, enc);
  files.set(key, bytes);
  mtimes.set(key, Date.now());
  ensureParents(key);
  markDirty(key, bytes);
}

export function appendFileSync(p: string | number, data: string | Uint8Array, opts?: any): void {
  if (typeof p === 'number') {
    const path = openFds.get(p);
    if (!path) throw enoent(String(p), 'append');
    appendFileSync(path, data, opts);
    return;
  }
  const key = normPath(p);
  const enc = typeof opts === 'string' ? opts : opts?.encoding ?? 'utf8';
  const add = toBytes(data, enc);
  const prev = files.get(key);
  // 日志会一直追加，App 里不需要几十 MB 的日志文件，超过 512KB 直接截断
  if (prev && prev.length > 512 * 1024) {
    files.set(key, add);
    markDirty(key, add);
    return;
  }
  const next = new Uint8Array((prev?.length ?? 0) + add.length);
  if (prev) next.set(prev, 0);
  next.set(add, prev?.length ?? 0);
  files.set(key, next);
  mtimes.set(key, Date.now());
  ensureParents(key);
  markDirty(key, next);
}

export function existsSync(p: string): boolean {
  const key = normPath(p);
  return files.has(key) || dirs.has(key);
}

export function mkdirSync(p: string, opts?: { recursive?: boolean }): void {
  const key = normPath(p);
  if (dirs.has(key)) {
    if (!opts?.recursive) {
      const e = new Error(`EEXIST: file already exists, mkdir '${p}'`) as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
    return;
  }
  if (opts?.recursive) ensureParents(key);
  dirs.add(key);
}

export function readdirSync(p: string, opts?: { withFileTypes?: boolean }): any[] {
  const key = normPath(p);
  if (!dirs.has(key)) throw enoent(p, 'scandir');
  const prefix = key === '/' ? '/' : `${key}/`;
  const names = new Set<string>();
  for (const f of files.keys()) {
    if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) names.add(f.slice(prefix.length));
  }
  for (const d of dirs) {
    if (d !== key && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) names.add(d.slice(prefix.length));
  }
  const out = [...names];
  if (!opts?.withFileTypes) return out;
  return out.map((name) => ({
    name,
    isFile: () => files.has(prefix + name),
    isDirectory: () => dirs.has(prefix + name),
    isSymbolicLink: () => false,
  }));
}

export function statSync(p: string, opts?: { throwIfNoEntry?: boolean }): any {
  const key = normPath(p);
  if (files.has(key)) {
    const size = files.get(key)!.length;
    return {
      size,
      mtimeMs: mtimes.get(key) ?? 0,
      ctimeMs: mtimes.get(key) ?? 0,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      mode: 0o644,
    };
  }
  if (dirs.has(key)) {
    return { size: 0, mtimeMs: 0, ctimeMs: 0, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, mode: 0o755 };
  }
  if (opts?.throwIfNoEntry === false) return undefined;
  throw enoent(p, 'stat');
}

export function rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void {
  const key = normPath(p);
  const hadFile = files.delete(key);
  if (hadFile) {
    mtimes.delete(key);
    markDirty(key, null);
  }
  const children = [...files.keys()].filter((f) => f.startsWith(`${key}/`));
  const childDirs = [...dirs].filter((d) => d === key || d.startsWith(`${key}/`));
  if (children.length || childDirs.length > 0) {
    for (const f of children) {
      files.delete(f);
      mtimes.delete(f);
      markDirty(f, null);
    }
    for (const d of childDirs) dirs.delete(d);
    return;
  }
  if (!hadFile && !opts?.force) throw enoent(p, 'unlink');
}

export function unlinkSync(p: string): void {
  rmSync(p, { force: false });
}

export function renameSync(from: string, to: string): void {
  const a = normPath(from);
  const b = normPath(to);
  const buf = files.get(a);
  if (buf) {
    files.delete(a);
    mtimes.delete(a);
    files.set(b, buf);
    mtimes.set(b, Date.now());
    ensureParents(b);
    markDirty(a, null);
    markDirty(b, buf);
    return;
  }
  if (dirs.has(a)) {
    const prefix = `${a}/`;
    for (const f of [...files.keys()]) {
      if (!f.startsWith(prefix)) continue;
      const next = b + f.slice(a.length);
      const data = files.get(f)!;
      files.delete(f);
      files.set(next, data);
      mtimes.set(next, Date.now());
      markDirty(f, null);
      markDirty(next, data);
    }
    for (const d of [...dirs]) {
      if (d === a || d.startsWith(prefix)) {
        dirs.delete(d);
        dirs.add(b + d.slice(a.length));
      }
    }
    return;
  }
  throw enoent(from, 'rename');
}

export function copyFileSync(from: string, to: string): void {
  const a = normPath(from);
  const b = normPath(to);
  const buf = files.get(a);
  if (!buf) throw enoent(from, 'copyfile');
  const copy = new Uint8Array(buf);
  files.set(b, copy);
  mtimes.set(b, Date.now());
  ensureParents(b);
  markDirty(b, copy);
}

export function realpathSync(p: string): string {
  const key = normPath(p);
  if (!files.has(key) && !dirs.has(key)) throw enoent(p, 'realpath');
  return key;
}

export function openSync(p: string, _flags?: string, _mode?: number): number {
  const fd = fdSeq++;
  openFds.set(fd, normPath(p));
  return fd;
}

export function fsyncSync(_fd: number): void {
  /* 内存里写入即生效 */
}

export function closeSync(fd: number): void {
  openFds.delete(fd);
}

export function createReadStream(p: string, opts?: { start?: number; end?: number }): any {
  const buf = files.get(normPath(p));
  if (!buf) throw enoent(p);
  const start = opts?.start ?? 0;
  const end = opts?.end ?? buf.length - 1;
  return { __bytes: buf.slice(start, end + 1) };
}

/** media.ts 用它做目录白名单校验；内存里只要目录存在就算真实路径 */
export function realpath(p: string): Promise<string> {
  return Promise.resolve(realpathSync(p));
}

export function readFile(p: string, opts?: any): Promise<any> {
  return Promise.resolve(readFileSync(p, opts));
}

export function writeFile(p: string, data: any, opts?: any): Promise<void> {
  return Promise.resolve(writeFileSync(p, data, opts));
}

export function appendFile(p: string, data: any, opts?: any): Promise<void> {
  return Promise.resolve(appendFileSync(p, data, opts));
}

export function rm(p: string, opts?: any): Promise<void> {
  return Promise.resolve(rmSync(p, opts));
}

export function unlink(p: string): Promise<void> {
  return Promise.resolve(unlinkSync(p));
}

export function stat(p: string, opts?: any): Promise<any> {
  return Promise.resolve(statSync(p, opts));
}

export function readdir(p: string, opts?: any): Promise<any[]> {
  return Promise.resolve(readdirSync(p, opts));
}

export function mkdir(p: string, opts?: any): Promise<void> {
  return Promise.resolve(mkdirSync(p, opts));
}

export function mkdtemp(prefix: string): Promise<string> {
  const p = `${normPath(prefix)}-${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(p, { recursive: true });
  return Promise.resolve(p);
}

export const promises = { readFile, writeFile, appendFile, rm, unlink, stat, readdir, mkdir, mkdtemp, realpath, copyFile: copyFileSync };

const api = {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  rmSync,
  unlinkSync,
  renameSync,
  copyFileSync,
  realpathSync,
  openSync,
  fsyncSync,
  closeSync,
  createReadStream,
  readFile,
  writeFile,
  appendFile,
  rm,
  unlink,
  stat,
  readdir,
  mkdir,
  mkdtemp,
  realpath,
  promises,
  constants: { F_OK: 0, R_OK: 4, W_OK: 2 },
};

export default api;
