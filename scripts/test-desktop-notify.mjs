// 桌面通知的判定逻辑：「这条该不该弹成系统通知」。
//
// 弹错比不弹更烦人——窗口就在最前面还弹、自己发的话也弹、开机把历史全弹一遍。
// 这里把这几种情况都钉住。不碰 Electron，用假的 pulse 跑。
//
//   node scripts/test-desktop-notify.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { previewOf, pickNotification, createNotifier } = require('../desktop/notifier.js');

const msg = (over = {}) => ({
  id: 1,
  characterId: 'c1',
  characterName: '安达樱',
  role: 'assistant',
  content: '水放一会儿就凉了。',
  stickerFile: '',
  audioPath: '',
  images: [],
  ...over,
});

test('窗口正开着且在最前面时不弹：界面上已经冒出来了', () => {
  const got = pickNotification([msg()], { enabled: true, visible: true, focused: true });
  assert.equal(got, null);
});

test('窗口在托盘里（不可见）时弹', () => {
  const got = pickNotification([msg()], { enabled: true, visible: false, focused: false });
  assert.equal(got.title, '安达樱');
  assert.equal(got.body, '水放一会儿就凉了。');
  assert.equal(got.characterId, 'c1');
});

test('窗口可见但被别的程序盖住时也弹', () => {
  const got = pickNotification([msg()], { enabled: true, visible: true, focused: false });
  assert.ok(got, '没焦点就该提醒');
});

test('设置里关掉通知就彻底不弹', () => {
  assert.equal(pickNotification([msg()], { enabled: false, visible: false, focused: false }), null);
});

test('只有自己发的消息，不弹', () => {
  assert.equal(pickNotification([msg({ role: 'user' })], { enabled: true }), null);
});

test('同一人连发合并成一条，带上还有几条', () => {
  const got = pickNotification([msg({ id: 1 }), msg({ id: 2 }), msg({ id: 3, content: '窗边的光也走了。' })], {
    enabled: true,
    visible: false,
    focused: false,
  });
  assert.equal(got.body, '窗边的光也走了。（还有 2 条）');
  assert.equal(got.count, 3);
});

test('两个人同时说话时，弹最后一条、不混别人的条数', () => {
  const got = pickNotification(
    [msg({ id: 1, characterId: 'c1' }), msg({ id: 2, characterId: 'c2', characterName: '市谷有咲', content: '练琴呢' })],
    { enabled: true, visible: false, focused: false },
  );
  assert.equal(got.title, '市谷有咲');
  assert.equal(got.count, 1);
});

test('贴纸 / 语音 / 图片只给占位，不把文件路径甩进通知', () => {
  assert.equal(previewOf(msg({ stickerFile: 'a.gif', content: '[表情包:开心]' })), '[贴纸]');
  assert.equal(previewOf(msg({ audioPath: 'runtime/companion/voice/x.wav' })), '[语音]');
  assert.equal(previewOf(msg({ images: ['/uploads/x.jpg'] })), '[图片]');
});

test('长消息截断到 120 字，换行压成空格', () => {
  const long = '啊'.repeat(200);
  const out = previewOf(msg({ content: `第一行\n${long}` }));
  assert.ok(out.endsWith('…'));
  assert.equal(out.length, 121);
  assert.ok(!out.includes('\n'));
});

test('空内容不显示空通知', () => {
  assert.equal(previewOf(msg({ content: '   ' })), '[新消息]');
});

test('start 只对齐游标：开机不把历史消息全弹一遍', async () => {
  const sent = [];
  const n = createNotifier({
    pulse: async () => ({ maxMessageId: 42, unreadTotal: 3, newMessages: [] }),
    notify: (x) => sent.push(x),
    intervalMs: 100000,
  });
  await n.start();
  n.stop();
  assert.equal(n.cursor, 42);
  assert.equal(sent.length, 0);
});

test('游标前进后新来一条就弹一次，同一条不会弹第二次', async () => {
  const sent = [];
  let call = 0;
  const frames = [
    { maxMessageId: 10, unreadTotal: 0, newMessages: [] }, // start 对齐
    { maxMessageId: 11, unreadTotal: 1, newMessages: [msg({ id: 11 })] }, // 新的
    { maxMessageId: 11, unreadTotal: 1, newMessages: [] }, // 没有新的
  ];
  const n = createNotifier({
    pulse: async () => frames[Math.min(call++, frames.length - 1)],
    notify: (x) => sent.push(x),
    intervalMs: 100000,
  });
  await n.start();
  await n.tick();
  await n.tick();
  n.stop();
  assert.equal(sent.length, 1);
  assert.equal(n.cursor, 11);
});

test('后端连不上时安静地跳过，不要把轮询打断', async () => {
  const n = createNotifier({ pulse: async () => null, notify: () => assert.fail('不该弹'), intervalMs: 100000 });
  await n.start();
  assert.equal(await n.tick(), null);
  n.stop();
});

test('关掉通知后不再弹，但未读数照样上报（托盘角标要用）', async () => {
  const seen = [];
  const n = createNotifier({
    pulse: async () => ({ maxMessageId: 20, unreadTotal: 2, newMessages: [msg({ id: 20 })] }),
    notify: () => assert.fail('关掉了还弹'),
    onUnread: (v) => seen.push(v),
    intervalMs: 100000,
  });
  n.setEnabled(false);
  await n.tick();
  n.stop();
  assert.deepEqual(seen, [2]);
});
