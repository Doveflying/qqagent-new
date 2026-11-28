/**
 * node:crypto 的浏览器实现。
 *
 * 项目里只用到三样：createHash('sha1'|'sha256')、randomUUID、randomBytes。
 * WebCrypto 的 digest 是异步的，而这些调用点都在同步路径上（头像配色、缓存键），
 * 所以用纯 JS 实现顶上。
 */
import { Buffer } from 'buffer';
import sha1 from 'js-sha1';
import { sha256 } from 'js-sha256';

type Hasher = { update(data: any): void; digest(): number[]; hex(): string };

class Hash {
  private impl: Hasher;
  constructor(alg: string) {
    if (alg === 'sha1') this.impl = (sha1 as any).create();
    else if (alg === 'sha256') this.impl = (sha256 as any).create();
    else if (alg === 'md5') throw new Error('md5 在 App 里没实现');
    else throw new Error(`不支持的哈希算法：${alg}`);
  }

  update(data: string | Uint8Array, encoding?: string): this {
    if (typeof data === 'string') this.impl.update(encoding === 'hex' ? Buffer.from(data, 'hex') : data);
    else this.impl.update(new Uint8Array(data));
    return this;
  }

  digest(encoding?: string): any {
    const bytes = Buffer.from(this.impl.digest());
    return encoding ? bytes.toString(encoding as BufferEncoding) : bytes;
  }

  digestHex(): string {
    return this.impl.hex();
  }
}

export function createHash(alg: string): Hash {
  return new Hash(alg);
}

export function randomBytes(n: number): Buffer {
  const out = new Uint8Array(n);
  const c = (globalThis as any).crypto;
  if (c?.getRandomValues) c.getRandomValues(out);
  else for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return Buffer.from(out);
}

export function randomUUID(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export default { createHash, randomBytes, randomUUID, timingSafeEqual };
