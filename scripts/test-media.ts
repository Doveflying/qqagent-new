import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectImages, sniffMime } from '../src/llm/vision.js';
import { readSource } from '../src/llm/media.js';
const png = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#ff0000' } }).png().toBuffer();
test('真实格式、哈希和缩放元数据', async () => {
  const got = await collectImages([{ type: 'image', data: { file: `base64://${png.toString('base64')}` } }], { maxDimension: 8 });
  assert.equal(got.errors.length, 0); assert.equal(got.images[0]?.width, 8); assert.equal(got.images[0]?.height, 4); assert.equal(got.images[0]?.hash?.length, 64);
  assert.equal(sniffMime(Buffer.from('hello')), '');
});
test('伪图片、过大 base64、尺寸炸弹拒绝', async () => {
  for (const opts of [{}, { maxBytes: 2 }, { maxPixels: 2 }]) {
    const file = opts.maxBytes || opts.maxPixels ? png : Buffer.from('<html>oops</html>');
    assert.equal((await collectImages([{ type: 'image', data: { file: `base64://${file.toString('base64')}` } }], opts)).images.length, 0);
  }
});
test('下载过程中超过上限停止读取', async () => {
  const original = globalThis.fetch; let cancelled = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array(100)); ctrl.enqueue(new Uint8Array(100)); }, cancel() { cancelled++; } }));
  try { const got = await collectImages([{ type: 'image', data: { url: 'https://synthetic.test/large' } }], { maxBytes: 150 }); assert.equal(got.images.length, 0); assert.ok(cancelled > 0); }
  finally { globalThis.fetch = original; }
});
test('URL 失效 get_image 回退，缓存复用', async () => {
  const original = globalThis.fetch; let recoveries = 0;
  globalThis.fetch = async () => new Response('', { status: 404 });
  try {
    const opts = { getImage: async () => { recoveries++; return { file: `base64://${png.toString('base64')}` }; } };
    const segs = [{ type: 'image', data: { file: 'qq-identifier', url: 'https://synthetic.test/expired' } }];
    assert.equal((await collectImages(segs, opts)).images.length, 1); assert.equal((await collectImages(segs, opts)).images.length, 1); assert.equal(recoveries, 1);
  } finally { globalThis.fetch = original; }
});
test('本地读取限定真实允许目录', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-media-')); const file = path.join(dir, 'a.png'); await fs.writeFile(file, png);
  try {
    const segs = [{ type: 'image', data: { file } }]; assert.equal((await collectImages(segs)).images.length, 0);
    assert.equal((await collectImages(segs, { allowedDirs: [dir] })).images.length, 1);
  } finally { await fs.unlink(file); await fs.rmdir(dir); }
});

// ---------- 线上真实踩到的坑：CDN 直链整批 400，本地回退又被白名单挡住 ----------
//
// 2026-10-29 起，收到的图片段长这样：file 是裸文件名、url 是带失效 rkey 的
// gchat.qpic.cn 直链（实测 HTTP 400）。get_image 能给出真实的本地路径，
// 但那些文件在 "Tencent Files/<QQ号>/nt_qq/nt_data" 下，而 media.allowedDirs
// 当时只有 runtime/media 和 config/stickers —— 于是四个来源全挂，一张都看不了。
//
// 关键点：media.allowedDirs 和 speech.allowedDirs 是两份配置，
// 配了语音不代表图片能读。

test('白名单外的本地图片，报错要带出具体路径', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-media-'));
  const file = path.join(dir, 'blocked.png');
  await fs.writeFile(file, png);
  try {
    // 注意：这个具体路径只进日志，不进给用户看的 errors ——
    // 用户侧仍然只看到「无法获取图片」，不泄露本机路径。
    await assert.rejects(
      () => readSource(file, { allowedDirs: [path.join(dir, 'elsewhere')] }),
      (e: Error) => {
        assert.match(e.message, /不在允许的媒体目录/);
        assert.ok(e.message.includes('blocked.png'), `报错要能看出被拦的是哪个文件，实际：${e.message}`);
        return true;
      },
    );
  } finally { await fs.unlink(file); await fs.rmdir(dir); }
});

test('直链 400 时靠 get_image 给的本地路径救回来（裸文件名不当路径解析）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-media-'));
  const real = path.join(dir, 'nt_data.png');
  await fs.writeFile(real, png);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 400 });
  try {
    const asked: string[] = [];
    const got = await collectImages(
      [{ type: 'image', data: { file: '25A6202E76F5297A54F16C73BDE3C911.jpg', url: 'https://gchat.qpic.cn/download?appid=1406&rkey=expired' } }],
      { allowedDirs: [dir], getImage: async (f) => { asked.push(f); return { file: real }; } },
    );
    assert.equal(got.images.length, 1, `直链坏了也必须能回退到本地，实际错误：${got.errors.join(' / ')}`);
    assert.deepEqual(asked, ['25A6202E76F5297A54F16C73BDE3C911.jpg'], 'get_image 要拿到原始的 file 标识');
  } finally {
    globalThis.fetch = original;
    await fs.unlink(real); await fs.rmdir(dir);
  }
});
