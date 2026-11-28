/**
 * sharp 的 App 版。
 *
 * 后端只在 llm/media.ts 用了三招：metadata() 看尺寸和格式、rotate()、
 * resize()+png()+toBuffer() 把图压到 2048 以内。这些 OffscreenCanvas 都能做，
 * 所以不引原生库，直接在 Worker 里画。
 *
 * 只实现用到的那条链，别当通用 sharp 用。
 */
type ResizeOpts = { width?: number; height?: number; fit?: string; withoutEnlargement?: boolean };

function sniffFormat(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return 'webp';
  return 'unknown';
}

const MIME: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

class SharpImage {
  private resizeOpts: ResizeOpts | null = null;
  private outFormat: 'png' | 'jpeg' | 'webp' = 'png';

  constructor(
    private buf: Uint8Array,
    private opts: Record<string, unknown> = {},
  ) {}

  async metadata(): Promise<any> {
    const format = sniffFormat(this.buf);
    let width = 0;
    let height = 0;
    try {
      const bmp = await createImageBitmap(new Blob([this.buf as unknown as BlobPart], { type: MIME[format] ?? 'application/octet-stream' }));
      width = bmp.width;
      height = bmp.height;
      bmp.close?.();
    } catch {
      /* 解不出来就让调用方按未知处理 */
    }
    return { width, height, format, size: this.buf.length, space: 'srgb', channels: 4, pages: 1 };
  }

  /** EXIF 方向：浏览器 createImageBitmap 默认已按 orientation 解码（imageOrientation: from-image） */
  rotate(): this {
    return this;
  }

  resize(opts: ResizeOpts): this {
    this.resizeOpts = opts;
    return this;
  }

  png(): this {
    this.outFormat = 'png';
    return this;
  }

  jpeg(): this {
    this.outFormat = 'jpeg';
    return this;
  }

  webp(): this {
    this.outFormat = 'webp';
    return this;
  }

  grayscale(): this {
    return this;
  }

  async toBuffer(arg?: { resolveWithObject?: boolean }): Promise<any> {
    const format = sniffFormat(this.buf);
    const bmp = await createImageBitmap(new Blob([this.buf as unknown as BlobPart], { type: MIME[format] ?? 'application/octet-stream' }), {
      imageOrientation: 'from-image',
    } as any);

    let w = bmp.width;
    let h = bmp.height;
    const max = this.opts?.maxPixels as number | undefined;
    if (max && w * h > max) {
      const scale = Math.sqrt(max / (w * h));
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }

    const r = this.resizeOpts;
    if (r?.width || r?.height) {
      const tw = r.width ?? w;
      const th = r.height ?? h;
      const scale = Math.min(tw / w, th / h);
      if (!(r.withoutEnlargement !== false && scale > 1)) {
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
      }
    }

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('离屏画布不可用');
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const blob = await canvas.convertToBlob({ type: MIME[this.outFormat] ?? 'image/png', quality: 0.9 });
    const data = new Uint8Array(await blob.arrayBuffer());
    if (arg?.resolveWithObject) return { data, info: { width: w, height: h, format: this.outFormat, size: data.length } };
    return data;
  }

  async toFile(p: string): Promise<{ width: number; height: number; size: number }> {
    const { data, info } = await this.toBuffer({ resolveWithObject: true });
    const fs = (await import('./fs.js')).default;
    fs.writeFileSync(p, data);
    return info;
  }
}

function sharp(buf: Uint8Array | ArrayBuffer, opts: Record<string, unknown> = {}): SharpImage {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return new SharpImage(bytes, opts);
}

sharp.cache = () => {};
sharp.concurrency = () => {};
sharp.format = {};

export default sharp;
