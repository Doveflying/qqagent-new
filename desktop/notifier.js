/**
 * 桌面通知的判定与轮询
 *
 * 抽出来单独放，有两个原因：
 * 1. main.js 里 require('electron') 一进来就是进程级的，逻辑埋在里头没法单测；
 * 2. 「什么时候该弹、弹谁的、弹几条」是纯判断，跟 Electron 没关系，
 *    依赖从外面注入（pulse / notify / 窗口是否在最前面），脚本里用假的就能跑。
 */

/** 预览文案：贴纸、语音、图片都不该把文件路径甩到通知里 */
function previewOf(m) {
  if (!m) return '[新消息]';
  if (m.stickerFile) return '[贴纸]';
  if (m.audioPath) return '[语音]';
  if ((m.images || []).length) return '[图片]';
  const text = String(m.content || m.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return '[新消息]';
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/**
 * 决定这一批增量里要不要弹、弹什么。
 * 不弹的情况：通知关了 / 窗口正开着且在最前面（界面上已经冒出来了）/ 全是自己发的。
 */
function pickNotification(messages, opts) {
  const { enabled = true, visible = false, focused = false } = opts || {};
  if (!enabled) return null;
  if (visible && focused) return null;

  const fresh = (messages || []).filter((m) => m && m.role === 'assistant');
  if (!fresh.length) return null;

  const last = fresh[fresh.length - 1];
  // 同一个人连发（真人也会这样），合并成一条，别刷屏
  const same = fresh.filter((m) => m.characterId === last.characterId);
  const body = same.length > 1 ? `${previewOf(last)}（还有 ${same.length - 1} 条）` : previewOf(last);
  return {
    characterId: last.characterId,
    title: last.characterName || 'Companion',
    body,
    count: same.length,
  };
}

/**
 * 轮询 /api/pulse，把新消息交给 onNotify。
 * since=0 的第一次只对齐游标：开机不该把历史消息全弹一遍。
 */
function createNotifier(deps) {
  const {
    pulse, // (since) => Promise<{maxMessageId, unreadTotal, newMessages} | null>
    readSetting = async () => true, // () => Promise<boolean>
    notify, // ({title, body, characterId}) => void
    isWindowFocused = () => false,
    isWindowVisible = () => false,
    onUnread = () => {},
    intervalMs = 8000,
    settingEveryMs = 60000,
  } = deps;

  let lastMessageId = 0;
  let enabled = true;
  let timer = null;
  let settingTimer = null;

  async function tick() {
    const p = await pulse(lastMessageId);
    if (!p) return null;
    const maxId = Number(p.maxMessageId || 0);
    if (maxId > lastMessageId) lastMessageId = maxId;
    onUnread(Number(p.unreadTotal || 0));

    const picked = pickNotification(p.newMessages, {
      enabled,
      visible: isWindowVisible(),
      focused: isWindowFocused(),
    });
    if (picked) notify(picked);
    return picked;
  }

  async function start() {
    const p = await pulse(0);
    if (p) lastMessageId = Number(p.maxMessageId || 0);
    enabled = (await readSetting()) !== false;
    timer = setInterval(() => void tick(), intervalMs);
    // 设置页改完不用重启应用：一分钟内生效
    settingTimer = setInterval(async () => {
      enabled = (await readSetting()) !== false;
    }, settingEveryMs);
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (settingTimer) clearInterval(settingTimer);
    timer = null;
    settingTimer = null;
  }

  return {
    start,
    stop,
    tick,
    get cursor() {
      return lastMessageId;
    },
    get enabled() {
      return enabled;
    },
    setEnabled(v) {
      enabled = !!v;
    },
  };
}

module.exports = { previewOf, pickNotification, createNotifier };
