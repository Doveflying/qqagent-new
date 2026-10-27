/**
 * 出站音频的小工具：算时长、转 mp3。
 *
 * 为什么需要：QQ 的语音消息（record 段）有隐含时长限制，几分钟的歌声
 * 转成 silk 之后基本发不出去。超过一定长度的结果只能走「文件」发送，
 * 而 wav 太大（137 秒就有 12 MB），所以还得压成 mp3。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * 读 wav 的时长（秒）。
 *
 * 只认标准 RIFF/WAVE，逐块扫描找 fmt 和 data —— 不能假设 fmt 就在 12 偏移，
 * 有的编码器会先塞 LIST/INFO 块。解析失败返回 0，由调用方按「不知道」处理。
 */
export function wavDurationSec(buf: Buffer): number {
  if (buf.length < 44) return 0;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;

  let byteRate = 0;
  let dataSize = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && body + 12 <= buf.length) {
      byteRate = buf.readUInt32LE(body + 8);
    } else if (id === 'data') {
      // 流式写出的 wav 会把 data 长度写成 0xFFFFFFFF，这时按实际剩余字节算
      dataSize = size === 0xffffffff || body + size > buf.length ? buf.length - body : size;
      break;
    }
    off = body + size + (size % 2); // 块按 2 字节对齐
  }
  if (!byteRate || !dataSize) return 0;
  return dataSize / byteRate;
}

/** ffmpeg 是否可用（只探一次，结果缓存） */
let ffmpegOk: boolean | null = null;

async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegOk !== null) return ffmpegOk;
  ffmpegOk = await new Promise<boolean>((resolve) => {
    const child = spawn('ffmpeg', ['-version'], { windowsHide: true });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 5000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
  return ffmpegOk;
}

/**
 * wav → mp3。失败返回 null，调用方退回发 wav 文件。
 *
 * 用 128kbps 单声道：歌声在这个码率下听不出损失，137 秒约 2.2 MB，
 * QQ 传起来没压力。
 */
export async function wavToMp3(wav: Buffer, bitrate = '128k'): Promise<Buffer | null> {
  if (!(await hasFfmpeg())) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qqagent-mp3-'));
  const src = path.join(dir, 'in.wav');
  const dst = path.join(dir, 'out.mp3');
  try {
    await fs.writeFile(src, wav);
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-codec:a', 'libmp3lame', '-b:a', bitrate, '-ac', '1', dst],
        { windowsHide: true },
      );
      let err = '';
      const timer = setTimeout(() => { child.kill(); resolve(false); }, 120_000);
      child.stderr?.on('data', (b: Buffer) => { err = (err + b.toString('utf8')).slice(-600); });
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return resolve(false);
        resolve(true);
      });
    });
    if (!ok) return null;
    return await fs.readFile(dst);
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
