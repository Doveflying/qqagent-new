/** 最小 node:stream：够 logger 的 Writable 和静态文件的 Readable.toWeb 用。 */

export class Writable {
  private onWrite?: (chunk: any, enc: any, done: () => void) => void;

  constructor(opts: { write?: (chunk: any, enc: any, done: () => void) => void } = {}) {
    this.onWrite = opts.write;
  }

  write(chunk: any, enc?: any, cb?: () => void): boolean {
    this.onWrite?.(chunk, enc, typeof cb === 'function' ? cb : () => {});
    return true;
  }

  end(): void {}

  on(): this {
    return this;
  }

  once(): this {
    return this;
  }
}

export class Readable {
  bytes?: Uint8Array;

  constructor(bytes?: Uint8Array) {
    this.bytes = bytes;
  }

  static from(input: any): Readable {
    if (input instanceof Uint8Array) return new Readable(input);
    if (typeof input === 'string') return new Readable(new TextEncoder().encode(input));
    if (Array.isArray(input)) {
      const total = input.reduce((n: number, x: any) => n + (x?.length ?? 0), 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const x of input) {
        out.set(x, off);
        off += x.length;
      }
      return new Readable(out);
    }
    return new Readable();
  }

  /** 静态文件路由在 App 里不注册，这里只保证 import 不炸 */
  static toWeb(stream: any): ReadableStream {
    if (stream instanceof ReadableStream) return stream;
    const bytes: Uint8Array | undefined = stream?.__bytes ?? stream?.bytes;
    return new ReadableStream({
      start(controller) {
        if (bytes) controller.enqueue(bytes);
        controller.close();
      },
    });
  }
}

export default { Writable, Readable };
