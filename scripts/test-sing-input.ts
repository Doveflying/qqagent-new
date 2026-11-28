/**
 * /sing 的音源识别
 *
 * 重点守住一件事：用户以「文件」形式发来的 mp3 也要能当歌声来源，
 * 不能只认 QQ 语音（record 段）。很多人手里的歌就是本地 mp3。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandHandler, pickAudioSource } from '../src/pipeline/commands.js';
import { convertTimeoutMs } from '../src/llm/singing.js';
import { parseSingMode } from '../src/pipeline/sing-mode.js';
import { wavDurationSec } from '../src/llm/audio-out.js';
import { segmentsToText } from '../src/onebot/normalize.js';
import { makeFixture } from './helpers/chat-fixture.js';

/** 包一层 SingingResult，测试里只关心 audio 和配乐去向 */
function sung(
  audio: Buffer,
  keptBacking = false,
  splitNote: 'ok' | 'dry' | 'failed' | 'unavailable' = keptBacking ? 'ok' : 'dry',
): { audio: Buffer; keptBacking: boolean; backingRatio: number; splitNote: 'ok' | 'dry' | 'failed' | 'unavailable' } {
  return { audio, keptBacking, backingRatio: keptBacking ? 2.3 : 0, splitNote };
}

/** 造一段指定秒数的 16bit 单声道 wav（静音），用来喂时长判断 */function makeWav(seconds: number, sr = 44100): Buffer {
  const dataSize = Math.round(seconds * sr) * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

test('pickAudioSource：语音优先，音频文件次之，非音频文件不认', () => {
  assert.equal(pickAudioSource(undefined), null);
  assert.equal(pickAudioSource([]), null);
  assert.equal(pickAudioSource([{ type: 'text', data: { text: '/sing' } }]), null);

  const rec = pickAudioSource([{ type: 'record', data: { file: 'a.silk' } }]);
  assert.equal(rec?.kind, 'record');
  assert.equal((rec as { file: string }).file, 'a.silk');

  const mp3 = pickAudioSource([
    { type: 'file', data: { file: 'song.mp3', name: 'song.mp3', file_id: 'f1', url: 'https://example.test/a.mp3' } },
  ]);
  assert.equal(mp3?.kind, 'file');
  assert.equal((mp3 as { fileId: string }).fileId, 'f1');
  assert.equal((mp3 as { name: string }).name, 'song.mp3');

  // 大小写不敏感，常见无损/有损格式都要认
  for (const name of ['A.FLAC', 'b.M4A', 'c.wav', 'd.ogg', 'e.aac']) {
    assert.equal(pickAudioSource([{ type: 'file', data: { name } }])?.kind, 'file', `${name} 应被识别为音频`);
  }

  // 非音频文件不能当音源（否则会把 pdf/zip 喂进推理）
  assert.equal(pickAudioSource([{ type: 'file', data: { name: 'report.pdf' } }]), null);
  assert.equal(pickAudioSource([{ type: 'file', data: { name: 'archive.zip' } }]), null);

  // 语音和文件同时存在时，语音优先（QQ 录的更贴近"唱一段"的场景）
  const both = pickAudioSource([
    { type: 'file', data: { name: 'song.mp3' } },
    { type: 'record', data: { file: 'a.silk' } },
  ]);
  assert.equal(both?.kind, 'record');
});

test('/sing 能引用一条 mp3 文件消息开唱，且按 mp3 而不是 wav 处理', async () => {
  const f = makeFixture({ name: 'sing-file', expectedProvider: 'default' }, 'private:1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-sing-input-'));
  const mp3 = path.join(dir, 'song.mp3');
  const payload = Buffer.from('ID3fake-mp3-bytes-for-test');
  fs.writeFileSync(mp3, payload);
  f.cfg.speech.allowedDirs = [dir];
  f.cfg.trigger.commandPermissions.sing = 'all';
  try {
    // 用户先发一条 mp3 文件消息
    const quoted = f.store.addMessage({
      scope: 'private:1',
      userId: 1,
      role: 'user',
      content: '[文件]',
      messageId: 555001,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'song.mp3', file_id: 'fid-1' } }]),
    });
    assert.ok(quoted > 0, '文件消息应入库（否则引用时查不到原始段）');

    let captured: { source?: Buffer; ext?: string; semitones?: number } = {};
    const singing = {
      status: () => ({ ok: true }),
      referenceFor: () => 'voices/test-ref.wav',
      convert: async (req: { source: Buffer; ext?: string; semitones?: number }) => {
        captured = req;
        return sung(Buffer.from('RIFF-fake-wav'));
      },
    };
    // getFile 故意返回空对象：真实环境里很多实现不支持，应能靠段里的本地路径兜住
    const api = { getFile: async () => ({}), getRecord: async () => ({}) };
    const handler = new CommandHandler(
      f.cfg,
      f.store,
      (f.pipeline as unknown as { personas: never }).personas,
      (f.pipeline as unknown as { log: never }).log,
      undefined,
      singing as never,
    );

    const res = await handler.tryHandle('/sing', {
      scope: 'private:1',
      scopeType: 'private',
      userId: 1,
      senderName: 'test',
      isAdmin: false,
      canUseCommands: true,
      canSwitchPersona: false,
      msg: { segments: [{ type: 'reply', data: { id: 555001 } }] },
      api,
    } as never);

    assert.equal(res.handled, true);
    assert.ok(captured.source, `应调用转换，实际回复：${res.reply}`);
    assert.equal(captured.ext, 'mp3', '扩展名应按原文件走，不能硬写成 wav');
    assert.deepEqual(captured.source, payload, '取到的字节应与原文件一致');
    assert.equal((res as { audio?: { format: string } }).audio?.format, 'wav');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('/sing 引用的文件不是音频时给出说明，不去调推理', async () => {
  const f = makeFixture({ name: 'sing-pdf', expectedProvider: 'default' }, 'private:1');
  f.cfg.trigger.commandPermissions.sing = 'all';
  try {
    f.store.addMessage({
      scope: 'private:1',
      userId: 1,
      role: 'user',
      content: '[文件]',
      messageId: 555002,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: 'report.pdf', name: 'report.pdf' } }]),
    });
    let called = false;
    const singing = {
      status: () => ({ ok: true }),
      referenceFor: () => 'voices/test-ref.wav',
      convert: async () => { called = true; return sung(Buffer.alloc(0)); },
    };
    const handler = new CommandHandler(
      f.cfg, f.store,
      (f.pipeline as unknown as { personas: never }).personas,
      (f.pipeline as unknown as { log: never }).log,
      undefined, singing as never,
    );
    const res = await handler.tryHandle('/sing', {
      scope: 'private:1', scopeType: 'private', userId: 1, senderName: 'test',
      isAdmin: false, canUseCommands: true, canSwitchPersona: false,
      msg: { segments: [{ type: 'reply', data: { id: 555002 } }] },
      api: { getFile: async () => ({}), getRecord: async () => ({}) },
    } as never);
    assert.equal(res.handled, true);
    assert.equal(called, false, '非音频文件不该进入推理');
    assert.match(String(res.reply), /mp3|音频|点歌/);
  } finally {
    f.store.close();
  }
});

test('裸 /sing（不引用）会用最近一条音频，且能读 NapCat 临时目录里的文件', async () => {
  // 复刻线上真实情况：文件段里没有 url、file 只是裸文件名，只有 file_id；
  // get_file 返回 NapCat 自己的 temp 目录（不在 speech.allowedDirs 里）。
  const f = makeFixture({ name: 'sing-bare', expectedProvider: 'default' }, 'private:1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-napcat-'));
  const mp3 = path.join(dir, '47e8636c83e65a9697052be9142ec391.mp3');
  const payload = Buffer.from('ID3-real-shape-mp3');
  fs.writeFileSync(mp3, payload);
  f.cfg.speech.allowedDirs = []; // 故意留空：证明不靠 allowedDirs 也能读
  f.cfg.trigger.commandPermissions.sing = 'all';
  try {
    f.store.addMessage({
      scope: 'private:1',
      userId: 1,
      role: 'user',
      content: '[文件:47e8636c83e65a9697052be9142ec391.mp3]',
      messageId: 900001,
      rawSegments: JSON.stringify([
        {
          type: 'file',
          data: {
            file: '47e8636c83e65a9697052be9142ec391.mp3',
            file_id: '7a54d3a2f95b09df4de35ea1c783c368_3b01cd86-d12d-11f1-ae09-a9acbe9f0514',
            file_size: '78371',
          },
        },
      ]),
    });

    let captured: { source?: Buffer; ext?: string } = {};
    const singing = {
      status: () => ({ ok: true }),
      referenceFor: () => 'voices/test-ref.wav',
      convert: async (req: { source: Buffer; ext?: string }) => { captured = req; return sung(Buffer.from('RIFF')); },
    };
    const api = {
      getFile: async () => ({ file: mp3, url: mp3, file_size: '78371' }),
      getRecord: async () => ({}),
    };
    const handler = new CommandHandler(
      f.cfg, f.store,
      (f.pipeline as unknown as { personas: never }).personas,
      (f.pipeline as unknown as { log: never }).log,
      undefined, singing as never,
    );

    // 关键：不带 reply 段
    const res = await handler.tryHandle('/sing', {
      scope: 'private:1', scopeType: 'private', userId: 1, senderName: 'test',
      isAdmin: false, canUseCommands: true, canSwitchPersona: false,
      msg: { segments: [{ type: 'text', data: { text: '/sing' } }] },
      api,
    } as never);

    assert.equal(res.handled, true);
    assert.ok(captured.source, `应回退到最近一条音频，实际回复：${res.reply}`);
    assert.equal(captured.ext, 'mp3');
    assert.deepEqual(captured.source, payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('裸 /sing 不会翻出很久以前发过的音频', async () => {
  // 用户昨天发过一首歌，今天随口一句 /sing —— 应该提示怎么点歌，
  // 而不是把昨天的歌翻出来重唱一遍（那会让人一头雾水）。
  const f = makeFixture({ name: 'sing-stale', expectedProvider: 'default' }, 'private:1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-stale-'));
  const mp3 = path.join(dir, 'old.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-old'));
  f.cfg.trigger.commandPermissions.sing = 'all';
  try {
    const id = f.store.addMessage({
      scope: 'private:1',
      userId: 1,
      role: 'user',
      content: '[文件:old.mp3]',
      messageId: 900002,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: 'old.mp3', name: 'old.mp3', file_id: 'fid-old' } }]),
    });
    // 往前拨 8 小时，超出 6 小时窗口
    f.store.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(Date.now() - 8 * 3600_000, id);

    let called = false;
    const singing = {
      status: () => ({ ok: true }),
      referenceFor: () => 'voices/test-ref.wav',
      convert: async () => { called = true; return sung(Buffer.alloc(0)); },
    };
    const handler = new CommandHandler(
      f.cfg, f.store,
      (f.pipeline as unknown as { personas: never }).personas,
      (f.pipeline as unknown as { log: never }).log,
      undefined, singing as never,
    );
    const res = await handler.tryHandle('/sing', {
      scope: 'private:1', scopeType: 'private', userId: 1, senderName: 'test',
      isAdmin: false, canUseCommands: true, canSwitchPersona: false,
      msg: { segments: [{ type: 'text', data: { text: '/sing' } }] },
      api: { getFile: async () => ({ file: mp3 }), getRecord: async () => ({}) },
    } as never);

    assert.equal(res.handled, true);
    assert.equal(called, false, '超出时间窗的旧音频不该被采用');
    assert.match(String(res.reply), /点歌|发给我/, '应给出点歌说明');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('wavDurationSec 能算时长，且容忍 fmt 前有别的块', () => {
  // 标准 44 字节头
  assert.ok(Math.abs(wavDurationSec(makeWav(2.5)) - 2.5) < 0.01);

  // 前面塞一个 LIST 块（有些编码器会写 INFO 标签），偏移全变，不能假设 fmt 在 12
  const base = makeWav(1.5);
  const list = Buffer.alloc(8 + 10);
  list.write('LIST', 0, 'ascii');
  list.writeUInt32LE(10, 4);
  list.write('INFOhello!', 8, 'ascii');
  const withList = Buffer.concat([base.subarray(0, 12), list, base.subarray(12)]);
  withList.writeUInt32LE(withList.length - 8, 4); // 修正 RIFF 长度
  assert.ok(Math.abs(wavDurationSec(withList) - 1.5) < 0.01, '应跳过 LIST 找到 data');

  // 不是 wav 就返回 0，别抛异常
  assert.equal(wavDurationSec(Buffer.from('ID3not-a-wav')), 0);
  assert.equal(wavDurationSec(Buffer.alloc(10)), 0);
});

test('/sing 长音频压成 mp3 但仍走语音，短音频发 wav', async () => {
  for (const [secs, expectLong] of [[3, false], [75, true]] as Array<[number, boolean]>) {
    const f = makeFixture({ name: `sing-len-${secs}`, expectedProvider: 'default' }, 'private:1');
    f.cfg.trigger.commandPermissions.sing = 'all';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-len-'));
    const src = path.join(dir, 'in.wav');
    fs.writeFileSync(src, makeWav(2));
    try {
      f.store.addMessage({
        scope: 'private:1', userId: 1, role: 'user', content: '[文件:in.wav]',
        messageId: 910000 + secs,
        rawSegments: JSON.stringify([{ type: 'file', data: { file: src, name: 'in.wav', file_id: 'fx' } }]),
      });
      const singing = {
        status: () => ({ ok: true }),
        referenceFor: () => 'voices/test-ref.wav',
        // 返回一段指定长度的静音 wav
        convert: async () => sung(makeWav(secs)),
      };
      const handler = new CommandHandler(
        f.cfg, f.store,
        (f.pipeline as unknown as { personas: never }).personas,
        (f.pipeline as unknown as { log: never }).log,
        undefined, singing as never,
      );
      const res = await handler.tryHandle('/sing', {
        scope: 'private:1', scopeType: 'private', userId: 1, senderName: 'test',
        isAdmin: false, canUseCommands: true, canSwitchPersona: false,
        msg: { segments: [{ type: 'reply', data: { id: 910000 + secs } }] },
        api: { getFile: async () => ({}), getRecord: async () => ({}) },
      } as never);

      const audio = (res as { audio?: { longForm?: boolean; format: string; name?: string } }).audio;
      assert.ok(audio, `应产出音频（${secs}s）`);
      assert.equal(Boolean(audio.longForm), expectLong, `${secs}s 的 longForm 应为 ${expectLong}`);
      if (expectLong) {
        // 有 ffmpeg 就压成 mp3（省带宽），没有就还是 wav —— 两种都仍然是语音
        assert.ok(['mp3', 'wav'].includes(audio.format), `长音频格式应为 mp3 或 wav，实际 ${audio.format}`);
        assert.match(String(audio.name), /\.(mp3|wav)$/, '长音频要有文件名，发送时要落临时文件');
        // 关键：不能跟用户说"改发文件"，实测 QQ 收得下 137 秒语音
        assert.doesNotMatch(String(res.reply), /文件/, '不应说改发文件');
        assert.match(String(res.reply), /75/, '应告知时长');
      } else {
        assert.equal(audio.format, 'wav');
        assert.equal(audio.longForm, undefined);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      f.store.close();
    }
  }
});

test('转换超时按音频长度动态放宽，长歌不会被 8 分钟砍掉', () => {
  // 实测：154 秒的歌跑了 7 分 59 秒被 8 分钟超时强杀，产出为空。
  // 新规则是 max(15 分钟, 时长 × 6)，154 秒 → 至少 15.4 分钟。
  const t154 = convertTimeoutMs(154);
  assert.ok(t154 >= 15 * 60_000, `154 秒的歌至少要给 15 分钟，实际 ${t154 / 60000} 分钟`);
  assert.ok(t154 > 8 * 60_000, '必须显著超过旧的 8 分钟');

  // 短音频走最小保底，不会因为算出来太小而被砍
  assert.equal(convertTimeoutMs(3), 15 * 60_000);
  assert.equal(convertTimeoutMs(0), 15 * 60_000);
  assert.equal(convertTimeoutMs(NaN), 15 * 60_000);

  // 十分钟以上的歌继续线性放宽
  assert.ok(convertTimeoutMs(600) >= 60 * 60_000 - 1, '10 分钟的歌应给到 1 小时量级');
});

test('文件段转成文本时带上文件名', () => {
  const text = segmentsToText([{ type: 'file', data: { file: 'song.mp3', file_name: 'song.mp3' } }]);
  assert.match(text, /song\.mp3/);
  // 没有名字时保持原样
  assert.equal(segmentsToText([{ type: 'file', data: {} }]), '[文件]');
});

// ==================== 点歌本 ====================
//
// 用户的用法：发一首歌 → 说「这首叫雨爱司凤版」→ 以后说「唱雨爱司凤版」。
// 两条硬要求：① 名字完全一致就直接唱，不能再问一遍；② 只有"像"的时候才确认。

function ctxOf(segments: Array<{ type: string; data: Record<string, unknown> }>, api: unknown) {
  return {
    scope: 'private:1', scopeType: 'private', userId: 1, senderName: 'test',
    isAdmin: false, canUseCommands: true, canSwitchPersona: false,
    msg: { segments }, api,
  } as never;
}

/** 建一个带点歌本的 handler，并返回捕获到的转换入参 */
function songSetup(mp3: string, reply: { keptBacking?: boolean; splitNote?: 'ok' | 'dry' | 'failed' | 'unavailable' } = {}) {
  const f = makeFixture({ name: 'song-book', expectedProvider: 'default' }, 'private:1');
  const songsDir = path.join(path.dirname(mp3), 'songs');
  f.cfg.trigger.commandPermissions.sing = 'all';
  const captured: { source?: Buffer; ext?: string; keepBacking?: boolean; semitones?: number } = {};
  const singing = {
    status: () => ({ ok: true }),
    referenceFor: () => 'voices/test-ref.wav',
    convert: async (req: { source: Buffer; ext?: string; keepBacking?: boolean; semitones?: number }) => {
      captured.source = req.source;
      captured.ext = req.ext;
      captured.keepBacking = req.keepBacking;
      captured.semitones = req.semitones;
      return sung(makeWav(2), reply.keptBacking ?? false, reply.splitNote);
    },
  };
  const handler = new CommandHandler(
    f.cfg, f.store,
    (f.pipeline as unknown as { personas: never }).personas,
    (f.pipeline as unknown as { log: never }).log,
    undefined, singing as never, songsDir,
  );
  const api = { getFile: async () => ({ file: mp3 }), getRecord: async () => ({}) };
  return { f, handler, api, songsDir, captured };
}

test('说「这首叫X」把最近那条音频存进点歌本，文件落盘而不是记临时路径', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-songbook-'));
  const mp3 = path.join(dir, '8d2f.mp3');
  const payload = Buffer.from('ID3-yuai-sifeng-version');
  fs.writeFileSync(mp3, payload);
  const { f, handler, api, songsDir } = songSetup(mp3);
  try {
    // 用户先发歌（文件消息入库，最近音频兜底靠它）
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:8d2f.mp3]',
      messageId: 920001,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: '8d2f.mp3', file_id: 'fid-s' } }]),
    });

    const res = await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));
    assert.equal(res.handled, true);
    assert.match(String(res.reply), /记住了/, `应确认已记住，实际：${res.reply}`);

    const row = f.store.db.prepare('SELECT * FROM songs WHERE scope=?').get('private:1') as Record<string, unknown>;
    assert.equal(row['display'], '雨爱司凤版');
    assert.equal(row['name'], '雨爱司凤版');
    assert.equal(row['ext'], 'mp3');

    // 关键：音频复制到了自己目录。NapCat 的临时目录会被清理，只记路径过两天就是死链。
    const files = fs.readdirSync(songsDir).filter((n) => n.endsWith('.mp3'));
    assert.equal(files.length, 1, `点歌本里应有一份音频副本，实际 ${files.join(',')}`);
    assert.deepEqual(fs.readFileSync(path.join(songsDir, files[0]!)), payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('名字完全对得上时「唱X」直接开唱，不再问「你是说这首吗」', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-songbook-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  const payload = Buffer.from('ID3-yuai');
  fs.writeFileSync(mp3, payload);
  const { f, handler, api, captured } = songSetup(mp3);
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 920002,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-y' } }]),
    });
    await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));

    // 用户原话：说唱雨爱司凤版就直接发这个歌
    const res = await handler.tryHandle('唱雨爱司凤版', ctxOf([{ type: 'text', data: { text: '唱雨爱司凤版' } }], api));
    assert.equal(res.handled, true);
    assert.doesNotMatch(String(res.reply), /你是说/, '名字说准了就不该再确认');
    assert.ok((res as { audio?: unknown }).audio, `应直接产出音频，实际回复：${res.reply}`);
    assert.deepEqual(captured.source, payload, '唱的就该是记下来的那条音频');

    // 书名号、多打空格都不该影响匹配（规范化后再比）
    const res2 = await handler.tryHandle('唱《雨爱司凤版》', ctxOf([{ type: 'text', data: { text: '唱《雨爱司凤版》' } }], api));
    assert.ok((res2 as { audio?: unknown }).audio, `带书名号也应直接唱，实际回复：${res2.reply}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('名字只是「像」时先确认一次，说「对」才唱、说「不是」就不唱', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-songbook-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-yuai'));
  const { f, handler, api } = songSetup(mp3);
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 920003,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-y2' } }]),
    });
    await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));

    // 只说了「雨爱」，库里的叫「雨爱司凤版」—— 这时候替他选是错的
    const ask = await handler.tryHandle('唱雨爱', ctxOf([{ type: 'text', data: { text: '唱雨爱' } }], api));
    assert.equal(ask.handled, true);
    assert.match(String(ask.reply), /你是说《雨爱司凤版》/, `应回问确认，实际：${ask.reply}`);
    assert.equal((ask as { audio?: unknown }).audio, undefined, '没确认之前不能直接发音频');

    const yes = await handler.tryHandle('对', ctxOf([{ type: 'text', data: { text: '对' } }], api));
    assert.equal(yes.handled, true);
    assert.ok((yes as { audio?: unknown }).audio, `确认后应开唱，实际回复：${yes.reply}`);

    // 再来一次，这次否掉
    await handler.tryHandle('唱雨爱', ctxOf([{ type: 'text', data: { text: '唱雨爱' } }], api));
    const no = await handler.tryHandle('不是', ctxOf([{ type: 'text', data: { text: '不是' } }], api));
    assert.equal(no.handled, false, '否定之后应把话交回模型，不能硬唱');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('不是点歌的话不能被吞掉：评价、疑问、没收录的歌都交回模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-songbook-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-yuai'));
  const { f, handler, api } = songSetup(mp3);
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 920004,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-y3' } }]),
    });
    await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));

    const notSongs = [
      '你唱歌真好听',            // 评价
      '唱得我鸡皮疙瘩起来了',      // 还是评价
      '这首叫什么来着',          // 疑问，不是起名
      '唱青花瓷',               // 点歌本里没有
      '今天好累啊',              // 完全无关
      '这首歌是周杰伦的',         // 在说歌手，不是在起名
      '这个是原唱吧',            // 同上
    ];
    for (const text of notSongs) {
      const res = await handler.tryHandle(text, ctxOf([{ type: 'text', data: { text } }], api));
      assert.equal(res.handled, false, `「${text}」不该被命令层接管`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('起名时找不到音频就明说，不会静默存个空壳', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-songbook-'));
  const mp3 = path.join(dir, 'none.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3'));
  const { f, handler, api } = songSetup(mp3);
  try {
    // 库里一条音频消息都没有
    const res = await handler.tryHandle('这首叫晴天', ctxOf([{ type: 'text', data: { text: '这首叫晴天' } }], api));
    assert.equal(res.handled, true);
    assert.match(String(res.reply), /没找到|先把/, `应说明缺音频，实际：${res.reply}`);
    const n = f.store.db.prepare('SELECT COUNT(*) AS c FROM songs').get() as { c: number };
    assert.equal(Number(n.c), 0, '没音频就不该写进点歌本');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

// ==================== 纯人声 / 带配乐 ====================

test('parseSingMode：认出输出方式，并把关键词从文本里摘干净', () => {
  const cases: Array<[string, 'vocal' | 'backing' | null, string]> = [
    ['纯人声', 'vocal', ''],
    ['带配乐', 'backing', ''],
    ['唱雨爱 纯人声', 'vocal', '唱雨爱'],
    ['纯人声唱雨爱', 'vocal', '唱雨爱'],
    ['唱《雨爱》带配乐', 'backing', '唱《雨爱》'],
    // 「不要伴奏」里含「要伴奏」，必须先认前者
    ['+3 不要伴奏', 'vocal', '+3'],
    ['唱雨爱', null, '唱雨爱'],
    ['', null, ''],
  ];
  for (const [input, mode, rest] of cases) {
    const got = parseSingMode(input);
    assert.equal(got.mode, mode, `「${input}」的 mode 应为 ${mode}`);
    assert.equal(got.rest, rest, `「${input}」摘掉关键词后应是「${rest}」`);
  }
});

test('/sing 纯人声 传 keepBacking=false；不写就默认保留伴奏', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-mode-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-yuai'));
  const { f, handler, api, captured } = songSetup(mp3, { splitNote: 'ok' });
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 930001,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-m' } }]),
    });

    const vocal = await handler.tryHandle('/sing 纯人声', ctxOf([{ type: 'text', data: { text: '/sing 纯人声' } }], api));
    assert.equal(vocal.handled, true);
    assert.equal(captured.keepBacking, false, '纯人声要显式关掉伴奏');
    assert.ok((vocal as { audio?: unknown }).audio);
    assert.match(String(vocal.reply), /配乐已去掉|纯人声/, `应说明配乐已去掉，实际：${vocal.reply}`);

    // 不写关键词 = 老行为，保留伴奏
    const dflt = await handler.tryHandle('/sing', ctxOf([{ type: 'text', data: { text: '/sing' } }], api));
    assert.equal(captured.keepBacking, true, '不指定时默认保留伴奏');

    // 显式要配乐也一样
    const backing = await handler.tryHandle('/sing 带配乐', ctxOf([{ type: 'text', data: { text: '/sing 带配乐' } }], api));
    assert.equal(captured.keepBacking, true);
    assert.ok((backing as { audio?: unknown }).audio);
    assert.ok((dflt as { audio?: unknown }).audio);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('移调和输出方式可以同时给：/sing +3 纯人声', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-mode-'));
  const mp3 = path.join(dir, 'a.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-a'));
  const { f, handler, api, captured } = songSetup(mp3, { splitNote: 'ok' });
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:a.mp3]',
      messageId: 930002,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'a.mp3', file_id: 'fid-m2' } }]),
    });
    const res = await handler.tryHandle('/sing +3 纯人声', ctxOf([{ type: 'text', data: { text: '/sing +3 纯人声' } }], api));
    assert.equal(captured.semitones, 3, '移调不该被输出方式挤掉');
    assert.equal(captured.keepBacking, false);
    assert.match(String(res.reply), /\+3/, '回复里要提到移调');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('点歌本路径也认输出方式，且歌名不会被关键词污染', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-mode-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-yuai'));
  const { f, handler, api, captured } = songSetup(mp3, { splitNote: 'ok' });
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 930003,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-m3' } }]),
    });
    await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));

    // 名字后面跟了「纯人声」，不能被当成歌名的一部分去查
    const res = await handler.tryHandle('唱雨爱司凤版 纯人声', ctxOf([{ type: 'text', data: { text: '唱雨爱司凤版 纯人声' } }], api));
    assert.equal(res.handled, true);
    assert.ok((res as { audio?: unknown }).audio, `应直接开唱，实际：${res.reply}`);
    assert.equal(captured.keepBacking, false, '说了纯人声就要按纯人声唱');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('模糊确认之后仍然按用户要的输出方式唱', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-mode-'));
  const mp3 = path.join(dir, 'yuai.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-yuai'));
  const { f, handler, api, captured } = songSetup(mp3, { splitNote: 'ok' });
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:yuai.mp3]',
      messageId: 930004,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'yuai.mp3', file_id: 'fid-m4' } }]),
    });
    await handler.tryHandle('这首叫雨爱司凤版', ctxOf([{ type: 'text', data: { text: '这首叫雨爱司凤版' } }], api));

    const ask = await handler.tryHandle('唱雨爱 纯人声', ctxOf([{ type: 'text', data: { text: '唱雨爱 纯人声' } }], api));
    assert.match(String(ask.reply), /你是说《雨爱司凤版》/, `应先确认，实际：${ask.reply}`);

    const yes = await handler.tryHandle('对', ctxOf([{ type: 'text', data: { text: '对' } }], api));
    assert.ok((yes as { audio?: unknown }).audio, '确认后应开唱');
    assert.equal(captured.keepBacking, false, '确认之后不能把「纯人声」丢掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});

test('分离失败时如实说明，不假装伴奏已经去掉', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-mode-'));
  const mp3 = path.join(dir, 'a.mp3');
  fs.writeFileSync(mp3, Buffer.from('ID3-a'));
  const { f, handler, api } = songSetup(mp3, { splitNote: 'failed' });
  try {
    f.store.addMessage({
      scope: 'private:1', userId: 1, role: 'user', content: '[文件:a.mp3]',
      messageId: 930005,
      rawSegments: JSON.stringify([{ type: 'file', data: { file: mp3, name: 'a.mp3', file_id: 'fid-m5' } }]),
    });
    const res = await handler.tryHandle('/sing 纯人声', ctxOf([{ type: 'text', data: { text: '/sing 纯人声' } }], api));
    assert.match(String(res.reply), /没能分离|还带着/, `应说明伴奏没去掉，实际：${res.reply}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.store.close();
  }
});
