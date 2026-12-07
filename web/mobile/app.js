/**
 * Companion 手机端
 *
 * 和桌面版是同一个后端（3082）、同一个 companion.db，只是换了套按手指排的界面：
 * 底部四个 tab、列表整屏、聊天页滑入、输入区贴在安全区上。
 *
 * 几个刻意和桌面不同的地方：
 * - 不做三栏联动，窄屏放不下；点会话就是整页推入
 * - 不做贴纸/引用的右键菜单，改成气泡下方的常驻小按钮
 * - 语音只播不录：手机浏览器在 http 内网地址下拿不到麦克风（要 HTTPS），
 *   与其做一个点了没反应的按钮，不如把「让她说一句」留给朗读
 */
'use strict';

// ==================== 基础 ====================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

let toastTimer = null;
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function showBanner(msg) {
  const el = $('#banner');
  el.textContent = msg;
  el.hidden = false;
}

let tokenBlocked = false;
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 401) {
    tokenBlocked = true;
    showBanner('访问码失效了：回电脑上打开 启动手机版.cmd，用窗口里那条链接重新进一次。');
    throw new Error('需要访问码');
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(data?.error || `请求失败 ${res.status}`);
  return data;
}

const state = {
  chars: [],
  current: null,
  messages: [],
  settings: {},
  features: {},
  speech: {},
  me: { name: '我' },
  tab: 'chats',
  chatOpen: false,
  sending: false,
  pulseId: 0,
  pulseReady: false,
  pulseTimer: null,
  stickers: null,
  moments: [],
  pulseMomentAt: 0,
  pulseCommentId: 0,
  unreadTotal: 0,
};

// ==================== 格式化 ====================

const pad = (n) => String(n).padStart(2, '0');

function clockOf(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function listTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return clockOf(ts);
  const yest = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yest.toDateString()) return '昨天';
  if (now - d < 6 * 86400000) return `星期${'日一二三四五六'[d.getDay()]}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function dayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clockOf(ts);
  const yest = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yest.toDateString()) return `昨天 ${clockOf(ts)}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${clockOf(ts)}`;
}

function agoText(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600000)} 小时前`;
  return listTime(ts);
}

// ==================== 头像 ====================

function pickFg(bg) {
  const hex = String(bg || '#e9ebef').replace('#', '');
  const n = parseInt(hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex, 16);
  if (!Number.isFinite(n)) return '#3a4250';
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#3a4250' : '#ffffff';
}

function avatarHtml(ch, cls = '') {
  const color = ch?.color || '#e9ebef';
  const style = `background-color:${esc(color)};color:${pickFg(color)};`;
  if (ch?.avatarType === 'emoji' && ch.avatarValue) {
    return `<div class="avatar emoji ${cls}" style="${style}">${esc(ch.avatarValue)}</div>`;
  }
  if (ch?.avatarType && ch.avatarType !== 'auto' && ch.avatarValue) {
    return `<div class="avatar ${cls}" style="${style}background-image:url('${esc(ch.avatarValue)}')"></div>`;
  }
  return `<div class="avatar ${cls}" style="${style}">${esc(ch?.initial || [...(ch?.name || '?')][0] || '?')}</div>`;
}

// ==================== 启动 ====================

async function boot() {
  applyBubbleStyle();
  try {
    await refreshState();
  } catch (e) {
    $('#chatList').innerHTML = `<div class="empty"><b>连不上</b>${esc(e.message)}</div>`;
    return;
  }
  renderChats();
  renderContacts();
  renderMe();
  switchTab(state.tab, { silent: true });
  startPulse();

  // 直接带 #chat=xxx 进来（刷新、从通知点回来）
  const m = /^#chat=(.+)$/.exec(location.hash);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (state.chars.some((c) => c.id === id)) await openChat(id, { fromHash: true });
  }
  const view = new URLSearchParams(location.search).get('tab');
  if (view) switchTab(view);

  registerWorker();
  maybeAskBattery();
}

/** 首次装完提一次电池白名单：不加白的话息屏十来分钟系统就把定时器掐了，她不会主动说话 */
async function maybeAskBattery() {
  if (!window.CompanionNative) return;
  if (localStorage.getItem('batteryAsked') === '1') return;
  const st = await window.CompanionNative.batteryStatus();
  if (!st || st.ignoring) return;
  localStorage.setItem('batteryAsked', '1');
  setTimeout(() => {
    toast('点「我 → 电池白名单」加白，锁屏也能收到她消息', 6000);
  }, 4000);
}

async function refreshState() {
  const s = await api('/api/state');
  state.chars = s.characters || [];
  state.settings = s.settings || {};
  state.features = s.features || {};
  state.speech = s.speech || {};
  state.me = s.me || state.me;
  state.unreadTotal = state.chars.reduce((n, c) => n + (c.unread || 0), 0);
  if (state.current) state.current = state.chars.find((c) => c.id === state.current.id) || state.current;
  applyBubbleStyle(); // 气泡样式存在设置里，拿到之后才能套上去
}

function startPulse() {
  if (state.pulseTimer) clearInterval(state.pulseTimer);
  state.pulseTimer = setInterval(() => void pulse(), 4000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void pulse();
  });
}

/** 增量轮询：她主动说话、动态更新、评论回复都靠它推上来 */
async function pulse() {
  // App 里有常驻服务撑着，切到后台也继续轮询 —— 不然锁屏时她说什么都收不到通知。
  // 浏览器里还是按老规矩：页面不可见就停，省流量省电。
  const native = !!window.CompanionNative;
  if (tokenBlocked || state.sending) return;
  if (document.hidden && !native) return;
  try {
    const r = await api(`/api/pulse?since=${state.pulseId}`);
    if (!state.pulseReady) {
      state.pulseId = r.maxMessageId;
      state.pulseReady = true;
      return;
    }
    if (r.newMessages?.length) {
      const before = state.pulseId;
      state.pulseId = r.maxMessageId;
      const incoming = r.newMessages.filter((m) => m.role === 'assistant' && m.id > before);
      if (incoming.length) {
        await refreshState();
        renderChats();
        if (state.chatOpen && state.current && incoming.some((m) => m.characterId === state.current.id)) {
          await reloadMessages();
          if (!document.hidden) void api(`/api/characters/${state.current.id}/read`, { method: 'POST' }).catch(() => {});
        }
        for (const m of incoming.filter((x) => x.proactive)) {
          if (!state.chatOpen) toast(`${m.characterName || '她'}：${(m.content || '').slice(0, 30)}`);
        }
        // 屏幕关着 / 应用在后台时走系统通知，不然她说话了用户也不知道
        if (document.hidden && native) {
          for (const m of incoming) {
            void window.CompanionNative.notify(m.characterName || '她', (m.content || '[语音]').slice(0, 80));
          }
        }
      }
    } else if (r.maxMessageId < state.pulseId) {
      state.pulseId = r.maxMessageId; // 清过记录，游标回退
    }
    if (state.tab === 'space' && r.latestMomentAt && r.latestMomentAt !== state.pulseMomentAt) {
      state.pulseMomentAt = r.latestMomentAt;
      void loadMoments();
    }
    if (r.maxCommentId && r.maxCommentId !== state.pulseCommentId && state.tab === 'space') {
      state.pulseCommentId = r.maxCommentId;
      void loadMoments();
    }
  } catch {
    /* 下一轮再说 */
  }
}

// ==================== tab ====================

const TITLES = { chats: '消息', contacts: '联系人', space: '空间', me: '我' };

function switchTab(tab, opts = {}) {
  if (!TITLES[tab]) tab = 'chats';
  state.tab = tab;
  $$('.page').forEach((p) => (p.hidden = p.dataset.page !== tab));
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#topTitle').textContent = TITLES[tab];
  $('#btnTopAction').hidden = tab === 'me';
  if (tab === 'space') void loadMoments();
  if (tab === 'me') renderMe();
  if (!opts.silent) window.scrollTo(0, 0);
}

// ==================== 会话列表 ====================

/** 好友列表底部那行「添加人设」：新增入口放在列表里，比只藏在右上角 + 好找 */
function addPersonaRow() {
  return `<div class="list-foot" data-addpersona>
      <span class="list-foot-plus">＋</span>
      <span>添加人设</span>
      <span class="list-foot-hint">AI 也能代笔</span>
    </div>`;
}

function renderChats() {
  const box = $('#chatList');
  const q = ($('#searchInput').value || '').trim().toLowerCase();
  let items = [...state.chars];
  items.sort((a, b) => {
    if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
    return (b.lastMessageAt || b.createdAt || 0) - (a.lastMessageAt || a.createdAt || 0);
  });
  if (q) items = items.filter((c) => `${c.name}${c.signature || ''}`.toLowerCase().includes(q));

  $('#tabDotChats').hidden = state.unreadTotal <= 0;

  const foot = addPersonaRow();

  if (!items.length) {
    box.innerHTML =
      (state.chars.length
        ? '<div class="empty">没有匹配的好友</div>'
        : '<div class="empty"><b>还没有好友</b>点下面的「＋ 添加人设」自己写一个，或从人设库挑现成的</div>') + foot;
    return;
  }

  box.innerHTML =
    items
      .map((c) => {
      const preview = (c.lastMessage || c.signature || '还没聊过').replace(/\s+/g, ' ');
      return `<div class="item${c.pinned ? ' pinned' : ''}" data-chat="${esc(c.id)}">
        ${avatarHtml(c)}
        <div class="item-main">
          <div class="item-top">
            <div class="item-name">${esc(c.name)}</div>
            <div class="item-time">${esc(listTime(c.lastMessageAt))}</div>
          </div>
          <div class="item-bottom">
            <div class="item-preview">${esc(preview)}</div>
            ${c.unread ? `<div class="badge">${c.unread > 99 ? '99+' : c.unread}</div>` : ''}
          </div>
        </div>
      </div>`;
    })
      .join('') + foot;
}

function renderContacts() {
  const box = $('#contactList');
  const q = ($('#searchContact').value || '').trim().toLowerCase();
  let items = [...state.chars].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  if (q) items = items.filter((c) => `${c.name}${c.signature || ''}`.toLowerCase().includes(q));
  if (!items.length) {
    box.innerHTML = '<div class="empty">没有匹配的联系人</div>' + addPersonaRow();
    return;
  }
  box.innerHTML =
    `<div class="group-label">全部好友 · ${items.length}</div>` +
    items
      .map(
        (c) => `<div class="item" data-profile="${esc(c.id)}">
          ${avatarHtml(c)}
          <div class="item-main">
            <div class="item-top"><div class="item-name">${esc(c.name)}</div></div>
            <div class="item-bottom"><div class="item-preview">${esc(c.signature || c.identity || '还没有签名')}</div></div>
          </div>
        </div>`,
      )
      .join('') +
    addPersonaRow();
}

// ==================== 聊天页 ====================

async function openChat(id, opts = {}) {
  const ch = state.chars.find((c) => c.id === id);
  if (!ch) return;
  state.current = ch;
  state.chatOpen = true;
  $('#chatPage').classList.add('open');
  $('#chatPage').setAttribute('aria-hidden', 'false');
  hidePanels();
  renderChatHeader();

  if (!opts.fromHash) history.pushState({ chat: id }, '', `#chat=${encodeURIComponent(id)}`);

  $('#msgs').innerHTML = '<div class="empty">正在加载…</div>';
  await reloadMessages();
  scrollBottom(true);

  if (ch.unread) {
    await api(`/api/characters/${id}/read`, { method: 'POST' }).catch(() => {});
    ch.unread = 0;
    state.unreadTotal = state.chars.reduce((n, c) => n + (c.unread || 0), 0);
    renderChats();
  }
}

function closeChat() {
  state.chatOpen = false;
  $('#chatPage').classList.remove('open');
  $('#chatPage').setAttribute('aria-hidden', 'true');
  hidePanels();
  stopAudio();
  state.messages = [];
  if (history.state?.chat) history.back();
}

window.addEventListener('popstate', () => {
  if (state.chatOpen) {
    state.chatOpen = false;
    $('#chatPage').classList.remove('open');
    $('#chatPage').setAttribute('aria-hidden', 'true');
    hidePanels();
    stopAudio();
    state.messages = [];
  }
});

async function reloadMessages() {
  if (!state.current) return;
  state.messages = await api(`/api/characters/${state.current.id}/messages`);
  renderMessages();
}

function renderChatHeader() {
  const c = state.current;
  if (!c) return;
  $('#chatName').textContent = c.name;
  const e = c.emotion;
  const sub = (c.signature || c.identity || '在线').replace(/\s+/g, ' ');
  const short = sub.length > 20 ? `${sub.slice(0, 20)}…` : sub;
  if (e && state.features.emotion !== false) {
    $('#chatSub').innerHTML = `<span class="emotion-chip" id="emotionChip"><i style="background:${esc(
      e.color || '#8c96a3',
    )}"></i>${esc(e.label)}</span>`;
    $('#emotionChip').onclick = () => void showEmotion();
  } else {
    $('#chatSub').textContent = short;
  }
}

async function showEmotion() {
  if (!state.current) return;
  try {
    const r = await api(`/api/emotion/${state.current.id}`);
    const st = r.state || r;
    const rows = (r.history || [])
      .slice(-8)
      .reverse()
      .map((h) => `${esc(h.label)} · ${new Date(h.at || h.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`)
      .join('<br>');
    openSheet(
      `<div class="sheet-head"><span>她现在的心情</span><button data-close>关闭</button></div>
       <div class="profile-field"><b>${esc(st.label || '平静')}</b>强度 ${Number(st.intensity ?? 0).toFixed(2)} ·
       愉悦 ${Number(st.valence ?? 0).toFixed(2)} · 唤醒 ${Number(st.arousal ?? 0).toFixed(2)} · 主导 ${Number(st.dominance ?? 0).toFixed(2)}</div>
       ${rows ? `<div class="profile-field"><b>最近</b>${rows}</div>` : ''}`,
    );
  } catch (e) {
    toast(e.message);
  }
}

function messagesHtml() {
  const c = state.current;
  let html = '';
  let lastTs = 0;
  for (const m of state.messages) {
    if (!lastTs || m.createdAt - lastTs > 5 * 60_000) {
      html += `<div class="day-sep">${esc(dayLabel(m.createdAt))}</div>`;
    }
    lastTs = m.createdAt;
    html += messageHtml(m, c);
  }
  return html;
}

// ==================== 后端资源 blob 化 ====================
/**
 * 头像（background-image）、消息图片（img src）指向 /uploads/ 或 /runtime/。
 * 和语音是同一个坑：这些请求由 WebView 自己发出，绕过 window.fetch 的劫持，
 * 在 App 里打到 Capacitor 的静态服务上 → 404 → 头像空白、图片裂开。
 *
 * 统一 fetch 成 blob 再换上去。Blob URL 按路径缓存，同一张只取一次。
 * 用 MutationObserver 自动处理：界面每次重画都会产生新的 img，不用到处埋调用。
 */
const assetBlobUrls = new Map();
const BACKEND_ASSET = /^\/(uploads|runtime)\//;

async function backendBlob(path) {
  const url = path.startsWith('/') ? path : `/${path}`;
  if (assetBlobUrls.has(url)) return assetBlobUrls.get(url);
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size) return null;
    const b = URL.createObjectURL(blob);
    assetBlobUrls.set(url, b);
    return b;
  } catch {
    return null;
  }
}

async function hydrateAssets() {
  const pathOf = (raw) => {
    try {
      const u = new URL(raw, location.href);
      // 只处理本站资源；外链头像（http://别的域名/uploads/...）不能往本地后端拉
      return u.origin === location.origin ? u.pathname : '';
    } catch {
      return '';
    }
  };
  const jobs = [];
  for (const el of $$('img[src]')) {
    const p = pathOf(el.getAttribute('src') || '');
    if (!BACKEND_ASSET.test(p)) continue; // 已经是 blob: 或 www 里的静态图，跳过
    jobs.push(backendBlob(p).then((b) => b && (el.src = b)));
  }
  for (const el of $$('[style*="background-image"]')) {
    const m = (el.style.backgroundImage || '').match(/url\(["']?([^"')]+)["']?\)/);
    if (!m) continue;
    const p = pathOf(m[1]);
    if (!BACKEND_ASSET.test(p)) continue;
    jobs.push(backendBlob(p).then((b) => b && (el.style.backgroundImage = `url('${b}')`)));
  }
  if (jobs.length) await Promise.allSettled(jobs);
}

let assetHydrateTimer = 0;
const startAssetHydration = () => {
  new MutationObserver(() => {
    clearTimeout(assetHydrateTimer);
    assetHydrateTimer = setTimeout(() => void hydrateAssets(), 80);
  }).observe(document.body, { childList: true, subtree: true });
  void hydrateAssets();
};
if (document.body) startAssetHydration();
else document.addEventListener('DOMContentLoaded', startAssetHydration);

function renderMessages() {
  const box = $('#msgs');
  box.innerHTML = messagesHtml();
  wireMessages();
}

function messageHtml(m, ch) {
  const me = m.role === 'user';
  const imgs = m.images && m.images.length ? m.images : m.imagePath ? [m.imagePath] : [];
  const sticker = m.stickerFile
    ? `<div class="bubble sticker-bubble"><img src="/stickers/${encodeURIComponent(m.stickerFile)}" alt="" /></div>`
    : '';
  // 语音条：宽度跟着时长走（QQ 也这样），时长写右侧
  const sec = Math.max(1, Math.round(m.audioSeconds || 1));
  const voiceW = Math.min(206, 78 + sec * 6);
  const voice = m.audioPath
    ? `<div class="bubble voice-bubble" data-voice="${esc(m.audioPath)}" data-voice-mid="${m.id}" style="min-width:${voiceW}px">
         <svg viewBox="0 0 24 24" fill="currentColor" style="width:15px;height:15px;vertical-align:-3px"><path d="M8 5.5v13l11-6.5z"/></svg>
         <span style="margin-left:7px">${sec}"</span>
       </div>`
    : '';
  const imgHtml = imgs.length
    ? `<div class="bubble has-img"><div class="msg-imgs">${imgs
        .map((p) => `<img class="msg-img" src="${esc(p)}" alt="" loading="lazy" />`)
        .join('')}</div>${m.imageDesc ? `<div class="img-desc">${esc(m.imageDesc)}</div>` : ''}</div>`
    : '';
  // 她的语音默认只给一条语音，文字收起来（QQ 也是点了才给看）；自己发的保留转写，方便确认识别对不对
  const hasTranscript = Boolean(voice && m.content && !m.stickerFile);
  const text = hasTranscript
    ? `<div class="bubble transcript"${me ? '' : ` hidden data-trtext="${m.id}"`}>${esc(m.content)}</div>`
    : !sticker && !voice && m.content
      ? `<div class="bubble">${esc(m.content)}</div>`
      : '';
  const trBtn =
    hasTranscript && !me
      ? `<button class="link-mini" data-transcript="${m.id}">转文字</button>`
      : '';

  const canSpeak = ch?.tts ? ch.tts.ready : state.speech.tts;
  const speak =
    !me && !m.stickerFile && !m.audioPath && m.content && m.id > 0
      ? `<button class="speak-btn${canSpeak ? '' : ' off'}" data-speak="${m.id}" title="${esc(
          canSpeak ? '用她的声音读出来，并留在这一条上' : ch?.tts?.reason || '朗读暂不可用',
        )}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M16 9.5a4 4 0 0 1 0 5"/></svg>朗读
        </button>`
      : '';
  const tag = m.proactive ? '<div class="bubble-meta proactive-tag">她主动找你的</div>' : '';
  const quote = m.quoteText ? `<div class="bubble-meta">引用：${esc(m.quoteText)}</div>` : '';

  return `<div class="row${me ? ' me' : ''}" data-mid="${m.id}">
    ${me ? '' : avatarHtml(ch)}
    <div class="bubble-wrap">${quote}${imgHtml}${sticker}${voice}${text}${trBtn}${speak}${tag}</div>
  </div>`;
}

function wireMessages() {
  $$('.speak-btn', $('#msgs')).forEach((b) => {
    b.onclick = () => void speak(Number(b.dataset.speak), b);
  });
  $$('[data-voice]', $('#msgs')).forEach((b) => {
    b.onclick = () => playVoice(b.dataset.voice, b);
  });
  $$('[data-transcript]', $('#msgs')).forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.transcript;
      const box = $(`[data-trtext="${id}"]`);
      if (!box) return;
      box.hidden = !box.hidden;
      b.textContent = box.hidden ? '转文字' : '收起文字';
    };
  });
}

function scrollBottom(instant) {
  const box = $('#msgs');
  box.scrollTo({ top: box.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
}

// ==================== 发送 ====================

async function send({ text = '', images = [], stickerFile = '', audioPath = '', audioSeconds = 0 } = {}) {
  const ch = state.current;
  if (!ch || state.sending) return;
  const body = text.trim();
  if (!body && !images.length && !stickerFile && !audioPath) return;

  state.sending = true;
  const input = $('#input');
  if (!stickerFile && !images.length && !audioPath) {
    input.value = '';
    autoGrow();
  }

  // 先本地占位，观感上不要等
  const local = {
    id: 0,
    role: 'user',
    content: body,
    images,
    imagePath: images[0] || '',
    stickerFile,
    createdAt: Date.now(),
    audioPath,
    audioSeconds,
    proactive: false,
  };
  const box = $('#msgs');
  if ($('.empty', box)) box.innerHTML = ''; // 只清掉「还没有聊过」占位，不能把已经渲染的消息一起洗掉
  state.messages.push(local);
  box.insertAdjacentHTML('beforeend', messageHtml(local, ch));
  wireMessages();
  scrollBottom();
  const typing = document.createElement('div');
  typing.className = 'row';
  typing.innerHTML = `<div class="bubble typing"><i></i><i></i><i></i></div>`;
  box.appendChild(typing);
  scrollBottom();

  let acc = '';
  let streamNode = null;
  try {
    const res = await fetch(`/api/characters/${ch.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: body,
        imagePath: images[0] || '',
        imagePaths: images.slice(1),
        stickerFile,
        audioPath,
        audioSeconds,
      }),
    });
    if (!res.ok || !res.body) {
      const raw = await res.text();
      let msg = raw;
      try {
        msg = JSON.parse(raw).error || raw;
      } catch {
        /* 原样显示 */
      }
      throw new Error(msg || '发送失败');
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 2);
        if (!chunk.startsWith('data:')) continue;
        let msg;
        try {
          msg = JSON.parse(chunk.slice(5).trim());
        } catch {
          continue;
        }
        if (msg.type === 'delta') {
          if (!streamNode) {
            typing.remove();
            streamNode = document.createElement('div');
            streamNode.className = 'row';
            streamNode.innerHTML = `<div class="bubble-wrap"><div class="bubble" id="streamBubble"></div></div>`;
            box.appendChild(streamNode);
          }
          acc += msg.text;
          const b = $('#streamBubble');
          if (b) b.textContent = acc;
          scrollBottom();
        } else if (msg.type === 'error') {
          throw new Error(msg.message);
        } else if (msg.type === 'done') {
          streamNode?.remove();
          await reloadMessages();
          scrollBottom();
          void autoVoiceLatest();
        }
      }
    }
  } catch (e) {
    typing.remove();
    streamNode?.remove();
    box.insertAdjacentHTML(
      'beforeend',
      `<div class="row"><div class="bubble-wrap"><div class="bubble error">${esc(e.message)}</div></div></div>`,
    );
    scrollBottom();
  } finally {
    state.sending = false;
    await refreshState().catch(() => {});
    renderChats();
    renderChatHeader();
  }
}

function autoGrow() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, 108)}px`;
}

// ==================== 图片 ====================

function compress(file, maxSide = 1280, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('这张图读不出来'));
    };
    img.src = url;
  });
}

async function sendImages(files) {
  const list = [...files].slice(0, 3);
  if (!list.length) return;
  toast('正在处理图片…', 1200);
  const paths = [];
  for (const f of list) {
    try {
      const dataUrl = await compress(f);
      const r = await api('/api/upload', { method: 'POST', body: JSON.stringify({ data: dataUrl, mime: 'image/jpeg' }) });
      paths.push(r.path);
    } catch (e) {
      toast(e.message);
    }
  }
  if (paths.length) await send({ images: paths });
}

// ==================== 贴纸 ====================

async function openStickerPanel() {
  const panel = $('#panelSticker');
  if (!$('#panelSticker').hidden) {
    hidePanels();
    return;
  }
  hidePanels();
  panel.hidden = false;
  if (!state.stickers) {
    panel.innerHTML = '<div class="empty" style="grid-column:1/-1">加载中…</div>';
    try {
      const r = await api('/api/stickers');
      state.stickers = r.views || [];
    } catch (e) {
      panel.innerHTML = '';
      toast(e.message);
      return;
    }
  }
  panel.innerHTML = state.stickers
    .map(
      (s) =>
        `<button data-sticker="${esc(s.file)}" title="${esc(s.desc || s.name)}"><img src="${esc(s.url)}" alt="" loading="lazy" /></button>`,
    )
    .join('');
  $$('[data-sticker]', panel).forEach((b) => {
    b.onclick = () => {
      hidePanels();
      void send({ stickerFile: b.dataset.sticker });
    };
  });
}

function hidePanels() {
  $('#panelSticker').hidden = true;
  $('#panelPlus').hidden = true;
}

// ==================== 朗读 / 语音 ====================

let currentAudio = null;
let currentBtn = null;

function stopAudio() {
  if (currentAudio) {
    currentAudio.pause();
    currentAudio = null;
  }
  if (currentBtn) {
    currentBtn.classList.remove('playing');
    currentBtn = null;
  }
}

/** 重画单条消息，不动滚动位置（整屏重画会把正在看的位置顶掉） */
function rerenderMessage(m, ch) {
  const row = $(`.row[data-mid="${m.id}"]`);
  if (!row) return null;
  const tmp = document.createElement('div');
  tmp.innerHTML = messageHtml(m, ch).trim();
  const next = tmp.firstElementChild;
  if (!next) return null;
  row.replaceWith(next);
  wireMessages();
  return next;
}

/**
 * 朗读 → 语音条。
 *
 * 以前点一次合成一次，换个页面回来又得重跑；现在第一次合成后把音频存下来、
 * 路径写回这条消息，之后点开就是同一条语音（QQ 的语音消息本来就是消息的一部分）。
 */
async function speak(messageId, btn) {
  const ch = state.current;
  if (!ch) return;
  const m = state.messages.find((x) => x.id === messageId);
  if (!m) return;

  // 已经有语音了：直接放，不再合成
  if (m.audioPath) {
    const node = $(`.voice-bubble[data-voice-mid="${messageId}"]`);
    if (node) playVoice(m.audioPath, node);
    return;
  }
  if (currentBtn === btn && currentAudio) {
    stopAudio();
    return;
  }
  stopAudio();
  const canSpeak = ch.tts ? ch.tts.ready : state.speech.tts;
  if (!canSpeak) return toast(ch.tts?.reason || '朗读暂不可用');

  const oldHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('playing');
  btn.textContent = '合成中…';
  try {
    const r = await api(`/api/messages/${messageId}/voice`, { method: 'POST' });
    m.audioPath = r.path;
    m.audioSeconds = r.seconds;
    rerenderMessage(m, ch);
    const node = $(`.voice-bubble[data-voice-mid="${messageId}"]`);
    if (node) playVoice(r.path, node);
    if (!r.cached) toast('语音留在这条上了，之后点开就能重听', 2400);
  } catch (e) {
    btn.disabled = false;
    btn.classList.remove('playing');
    btn.innerHTML = oldHtml;
    toast(`没能合成：${e.message}`, 3200);
  }
}

/**
 * 她刚说完的话，按设置自动变成语音条。
 *
 * 只有「全部」这一档才自动做；默认是手动 —— 点某条下面的「朗读」才合成，
 * 没必要每句都跑一次 TTS（慢、也费钱）。
 * 只处理「刚刚产生的这一条」，历史里没语音的老消息不去补，否则一进聊天就排着队合成。
 */
async function autoVoiceLatest() {
  const ch = state.current;
  if (!ch || !state.chatOpen) return;
  if ((state.settings?.voiceAuto || 'off') !== 'all') return;
  const canSpeak = ch.tts ? ch.tts.ready : state.speech.tts;
  if (!canSpeak) return;

  const m = [...state.messages].reverse().find((x) => x.role === 'assistant' && x.id > 0);
  if (!m || m.audioPath || m.stickerFile || !m.content.trim()) return;
  if (Date.now() - m.createdAt > 120_000) return;

  try {
    const r = await api(`/api/messages/${m.id}/voice`, { method: 'POST' });
    // 合成期间可能又发了新消息、切了会话，得确认还是同一条
    if (!state.chatOpen || state.current?.id !== ch.id) return;
    const cur = state.messages.find((x) => x.id === m.id);
    if (!cur || cur.audioPath) return;
    cur.audioPath = r.path;
    cur.audioSeconds = r.seconds;
    rerenderMessage(cur, ch);
  } catch {
    /* 合成不出来就保持文字，不打扰 */
  }
}

/** 语音文件的 blob 地址缓存：同一条语音第二次点不再走一遍 fetch */
const voiceBlobUrls = new Map();

async function playVoice(path, node) {
  // 同一条再点一下 = 暂停 / 继续，和 QQ 一致
  if (currentBtn === node && currentAudio) {
    if (currentAudio.paused) void currentAudio.play().catch(() => {});
    else currentAudio.pause();
    return;
  }
  const url = path.startsWith('/') ? path : `/${path}`;
  stopAudio();
  currentBtn = node;
  node.classList.add('playing');

  try {
    // 必须走 fetch，不能用 new Audio('/voice/x.wav')。
    // <audio src> 是 WebView 自己发的请求，绕过了 window.fetch 的劫持，
    // 在 App 里会打到 Capacitor 的静态服务上 —— 那个目录里没有语音文件，直接 404，
    // 表现就是「点了没声音」。fetch 才会被桥接到内存里的后端。
    let blobUrl = voiceBlobUrls.get(url);
    if (!blobUrl) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`取语音失败（${res.status}）`);
      const blob = await res.blob();
      if (!blob.size) throw new Error('语音是空的');
      blobUrl = URL.createObjectURL(blob);
      voiceBlobUrls.set(url, blobUrl);
    }
    const audio = new Audio(blobUrl);
    currentAudio = audio;
    audio.onended = () => {
      node.classList.remove('playing');
      if (currentBtn === node) currentBtn = null;
    };
    audio.onerror = () => {
      node.classList.remove('playing');
      if (currentBtn === node) currentBtn = null;
      toast('这条语音放不出来');
    };
    await audio.play();
  } catch (e) {
    node.classList.remove('playing');
    if (currentBtn === node) currentBtn = null;
    toast(`放不出来：${e.message}`, 3000);
  }
}

// ==================== 资料卡 ====================

function openProfile(id) {
  const ch = state.chars.find((c) => c.id === id);
  if (!ch) return;
  const mem = ch.memoryCount ? ` · 记得 ${ch.memoryCount} 件事` : '';
  openSheet(
    `<div class="sheet-head"><span>资料</span><button data-close>关闭</button></div>
     <div class="profile-top">
       ${avatarHtml(ch)}
       <div>
         <div class="profile-name">${esc(ch.name)}</div>
         <div class="profile-sig">${esc(ch.signature || ch.identity || '还没有签名')}</div>
       </div>
     </div>
     <div class="cell-group" style="margin:0 0 6px">
       <div class="cell" data-act="edit"><span class="cell-label">编辑人设</span><span class="cell-arrow">›</span></div>
       <div class="cell" data-act="avatar"><span class="cell-label">换头像</span><span class="cell-arrow">›</span></div>
     </div>
     ${ch.identity ? `<div class="profile-field"><b>身份</b>${esc(ch.identity)}</div>` : ''}
     ${ch.relation ? `<div class="profile-field"><b>关系</b>${esc(ch.relation)}</div>` : ''}
     ${ch.callMe ? `<div class="profile-field"><b>称呼你</b>${esc(ch.callMe)}</div>` : ''}
     <div class="profile-field"><b>记录</b>聊过 ${ch.messageCount || 0} 条${mem}</div>
     <div class="sheet-actions">
       <button class="primary" data-act="chat">发消息</button>
       <button data-act="close">关闭</button>
     </div>`,
  );
  $('[data-act="chat"]').onclick = () => {
    closeSheet();
    void openChat(ch.id);
  };
  $('[data-act="close"]').onclick = () => closeSheet();
  const avatarRow = $('[data-act="avatar"]');
  if (avatarRow) avatarRow.onclick = () => void changeAvatar(ch.id);
  $('[data-act="edit"]').onclick = () => openEditPersona(ch.id);
}

// ==================== 编辑人设 ====================

// 设定全文的原稿备份。只存在这台手机上，不进后端，也不参与任何同步；
// 换角色 id 就是不同的 key，删好友时一起清掉。
const RAW_STASH_PREFIX = 'companion.rawStash.';

function readRawStash(id) {
  try {
    return localStorage.getItem(RAW_STASH_PREFIX + id) || '';
  } catch {
    return '';
  }
}

function writeRawStash(id, text) {
  try {
    if (text && text.trim()) localStorage.setItem(RAW_STASH_PREFIX + id, text);
    else localStorage.removeItem(RAW_STASH_PREFIX + id);
  } catch {
    /* 存储满了或者被禁用，就当没有备份，不影响主流程 */
  }
}

/**
 * 字段按「影响像不像」排：怎么说话 > 性格 > 身份/年龄 > 关系/称呼 > 签名/第一句。
 * 有 rawSystemPrompt 的角色（人设库来的）在 prompt.ts 里会整段顶替结构化字段，
 * 所以这里把它折叠起来放最后，并且说清楚两边的优先级 —— 不说明白，用户改半天没效果。
 */
function openEditPersona(id) {
  const ch = state.chars.find((c) => c.id === id);
  if (!ch) return;
  const raw = (ch.rawSystemPrompt || '').trim();
  const traits = (ch.traits || []).join('，');
  // 清空是不可逆的（保存后原稿就没了），所以在本地留一份备份：
  // 清空、或者整段换掉时存进 localStorage，重新进这个页面还能拿回来。
  const stash = readRawStash(ch.id);
  const hasRawBlock = !!raw || !!stash;

  openSheet(
    `     <div class="sheet-head">
       <button data-back>‹ 资料</button>
       <span style="flex:1;text-align:center">编辑人设</span>
       <button data-act="save">保存</button>
     </div>

     <div class="profile-top" style="padding:10px 4px 6px;align-items:center">
       <div class="avatar-wrap" data-act="epAvatar" role="button" aria-label="换头像">
         ${avatarHtml(ch)}
         <span class="avatar-edit">换</span>
       </div>
       <div style="flex:1;min-width:0">
         <input id="epName" class="edit-name" maxlength="20" value="${esc(ch.name)}" placeholder="她的名字" autocomplete="off" />
         <div class="field-hint" style="padding:5px 0 0">点头像换一张</div>
       </div>
     </div>

     <div class="field-block">
       <label>怎么说话（最影响像不像）</label>
       <textarea id="epStyle" rows="4" placeholder="写具体的：句子长短、口头禅、怎么称呼你、用不用颜文字、会不会岔开话题…">${esc(ch.speakingStyle)}</textarea>
     </div>

     <div class="field-row"><label>性格</label><input id="epTraits" value="${esc(traits)}" placeholder="逗号分隔，如 温柔，爱开玩笑" autocomplete="off" /></div>
     <div class="field-row"><label>身份</label><input id="epIdentity" value="${esc(ch.identity)}" placeholder="如 隔壁班的学姐" autocomplete="off" /></div>
     <div class="field-row"><label>年龄</label><input id="epAge" value="${esc(ch.age)}" placeholder="如 19" inputmode="numeric" autocomplete="off" /></div>
     <div class="field-row"><label>关系</label><input id="epRelation" value="${esc(ch.relation)}" placeholder="如 同一个社团的学姐" autocomplete="off" /></div>
     <div class="field-row"><label>称呼你</label><input id="epCallMe" value="${esc(ch.callMe)}" placeholder="如 学弟" autocomplete="off" /></div>
     <div class="field-row"><label>签名</label><input id="epSignature" value="${esc(ch.signature)}" placeholder="会话列表里那行小字" autocomplete="off" /></div>
     <div class="field-block">
       <label>她的第一句话</label>
       <textarea id="epOpening" rows="2" placeholder="加上好友后她先说这句，留空就等你开口">${esc(ch.opening)}</textarea>
     </div>

     <div class="field-block">
       <label>经历</label>
       <textarea id="epBackground" rows="4" placeholder="她的来路、习惯、小秘密。prompt 里这段会作为「经历」交给她">${esc(ch.background)}</textarea>
     </div>

     <details class="edit-details" id="epAi">
       <summary>✨ 让 AI 重写这份人设卡</summary>
       <div class="field-hint" style="padding:2px 0 6px">说一句你想要的样子，她把上面几格重写一遍。名字和头像不动，改完点保存才生效。${
         hasRawBlock ? '她眼下按下面的「设定全文」说话，AI 改的字段要等设定全文清空后才起作用。' : ''
       }</div>
       <div class="field-block" style="padding-left:0;padding-right:0">
         <textarea id="epAsk" rows="2" placeholder="比如 更冷淡一点，句子短，嘴上不饶人但会记住我说过的话"></textarea>
       </div>
       <div class="gen-row" style="padding:8px 0 0">
         <button class="avatar-pick" data-act="regen">✨ 重写</button>
         <span class="field-hint" id="epGenHint" style="padding:0">不满意就再写一次</span>
       </div>
     </details>

     ${
       hasRawBlock
         ? `<details class="edit-details"${raw ? '' : ' open'}>
              <summary>${
                raw
                  ? `设定全文 · ${raw.length} 字（她按这段说话）`
                  : '设定全文 · 已清空（她现在按上面的字段说话）'
              }</summary>
              <div class="field-hint" style="padding:2px 0 8px">${
                raw
                  ? '这个角色带完整设定，她每轮只读下面这段，上面的结构化字段不参与。想改成按上面那几格说话，先点「清空」。清掉的原稿会存在手机上，随时能恢复。'
                  : '原稿存在这台手机上，点「恢复原稿」能拿回来；改完记得点保存。'
              }</div>
              <textarea id="epRaw" rows="10" placeholder="一段完整的设定文字，也可以只写几句">${esc(raw)}</textarea>
              <div class="edit-raw-tools">
                <button class="avatar-pick" data-act="clearRaw">清空这段，改用上面的字段</button>
                <button class="avatar-pick" data-act="restoreRaw" hidden>恢复原稿</button>
              </div>
            </details>`
         : ''
     }

     <div class="sheet-actions">
       <button class="danger" data-act="del">删除好友</button>
       <button class="primary" data-act="save">保存</button>
     </div>`,
  );

  $('[data-back]').onclick = () => openProfile(ch.id);
  const saveBtns = $$('[data-act="save"]');
  const paintSaving = (on) =>
    saveBtns.forEach((b) => {
      b.disabled = on;
      b.textContent = on ? '保存中…' : '保存';
    });

  // 头像直接点：换完还停在这一页，别把人一竿子支回资料卡
  $('[data-act="epAvatar"]').onclick = () => void changeAvatar(ch.id, { from: 'edit' });

  // 让 AI 重写整份人设卡：只覆盖「内容」类字段，名字、年龄、头像这些是她的身份，不跟着变
  const regenBtn = $('[data-act="regen"]');
  const regenHint = $('#epGenHint');
  regenBtn.onclick = async () => {
    const description = $('#epAsk').value.trim();
    if (!description) {
      toast('先写一句你想要的样子');
      $('#epAsk').focus();
      return;
    }
    regenBtn.disabled = true;
    regenBtn.textContent = '重写中…';
    regenHint.textContent = '正在重写她的说话方式和经历，大概几秒';
    try {
      const r = await api('/api/characters/generate', {
        method: 'POST',
        body: JSON.stringify({ description, name: $('#epName').value.trim() || ch.name }),
      });
      const d = r?.draft || {};
      if (d.identity) $('#epIdentity').value = d.identity;
      if (d.speakingStyle) $('#epStyle').value = d.speakingStyle;
      if (Array.isArray(d.traits) && d.traits.length) $('#epTraits').value = d.traits.join('，');
      if (d.relation) $('#epRelation').value = d.relation;
      if (d.callMe) $('#epCallMe').value = d.callMe;
      if (d.signature) $('#epSignature').value = d.signature;
      if (d.opening) $('#epOpening').value = d.opening;
      if (d.background) $('#epBackground').value = d.background;
      regenHint.textContent = '写好了，看一眼再保存';
      toast('人设卡重写好了，记得点保存', 3200);
    } catch (e) {
      regenHint.textContent = '没写成，再试一次';
      toast(e.message, 3600);
    } finally {
      regenBtn.disabled = false;
      regenBtn.textContent = '✨ 重写';
    }
  };

  if (hasRawBlock) {
    const rawEl = $('#epRaw');
    const clearBtn = $('[data-act="clearRaw"]');
    const restoreBtn = $('[data-act="restoreRaw"]');
    let backup = stash; // 内存里的这一份，用来同步按钮文案

    const syncRawTools = () => {
      const text = rawEl.value;
      const hasText = text.trim().length > 0;
      clearBtn.disabled = !hasText;
      // 框里的内容已经和原稿一样了就别再提示「恢复」
      const needRestore = backup.trim().length > 0 && text.trim() !== backup.trim();
      restoreBtn.hidden = !needRestore;
      if (needRestore) restoreBtn.textContent = `恢复原稿 · ${backup.trim().length} 字`;
    };

    clearBtn.onclick = () => {
      const cur = rawEl.value;
      if (!cur.trim()) return;
      backup = cur;
      writeRawStash(ch.id, cur);
      rawEl.value = '';
      syncRawTools();
      toast('保存后她就按上面的字段说话，想反悔点「恢复原稿」', 3000);
    };

    restoreBtn.onclick = () => {
      if (!backup.trim()) return;
      rawEl.value = backup;
      syncRawTools();
      toast('原稿放回去了，记得点保存');
    };

    rawEl.oninput = syncRawTools;
    syncRawTools();
  }

  saveBtns.forEach((b) => (b.onclick = async () => {
    const name = $('#epName').value.trim();
    if (!name) {
      toast('名字不能空');
      $('#epName').focus();
      return;
    }
    const payload = {
      name,
      speakingStyle: $('#epStyle').value.trim(),
      traits: $('#epTraits')
        .value.split(/[,，、]/)
        .map((s) => s.trim())
        .filter(Boolean),
      identity: $('#epIdentity').value.trim(),
      age: $('#epAge').value.trim(),
      relation: $('#epRelation').value.trim(),
      callMe: $('#epCallMe').value.trim(),
      signature: $('#epSignature').value.trim(),
      opening: $('#epOpening').value.trim(),
      background: $('#epBackground').value.trim(),
    };
    // 有这段就一起交（可能被清空）；如果原本没有、也没有备份，就别塞空串去覆盖别处来的内容
    const nextRaw = hasRawBlock ? $('#epRaw').value.trim() : null;
    if (hasRawBlock) payload.rawSystemPrompt = nextRaw;

    paintSaving(true);
    try {
      await api(`/api/characters/${ch.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      // 原稿的去留：没动过就删掉备份；被清空或整段换掉就留一份，下次进来还能捡回来
      if (hasRawBlock) {
        if (nextRaw && nextRaw === raw) writeRawStash(ch.id, '');
        else if (raw) writeRawStash(ch.id, raw);
      }
      await refreshState();
      renderChats();
      renderContacts();
      if (state.chatOpen && state.current?.id === ch.id) renderChatHeader();
      openProfile(ch.id);
      toast('改好了');
    } catch (e) {
      toast(e.message);
      paintSaving(false);
    }
  }));

  $('[data-act="del"]').onclick = () => {
    openSheet(`<div class="sheet-head"><span>删除好友</span><button data-close>取消</button></div>
      <div class="profile-field" style="border-top:none">删掉「${esc(ch.name)}」之后，和她的聊天记录、记忆、动态都会一起没掉，恢复不了。</div>
      <div class="sheet-actions">
        <button data-act="back">再想想</button>
        <button class="danger" data-act="confirmDel">删除</button>
      </div>`);
    $('[data-act="back"]').onclick = () => openEditPersona(ch.id);
    $('[data-act="confirmDel"]').onclick = async () => {
      try {
        await api(`/api/characters/${ch.id}`, { method: 'DELETE' });
        writeRawStash(ch.id, ''); // 人都删了，别把她的设定留在手机上
        const wasOpen = state.chatOpen && state.current?.id === ch.id;
        closeSheet();
        await refreshState();
        renderChats();
        renderContacts();
        if (wasOpen) closeChat();
        switchTab('chats');
        toast(`已删除 ${ch.name}`);
      } catch (e) {
        toast(e.message);
      }
    };
  };
}

// ==================== 底部弹层 ====================

function openSheet(html) {
  $('#sheet').innerHTML = html;
  $('#sheetMask').hidden = false;
  $$('[data-close]', $('#sheet')).forEach((b) => (b.onclick = closeSheet));
}

function closeSheet() {
  $('#sheetMask').hidden = true;
  $('#sheet').innerHTML = '';
}

$('#sheetMask').addEventListener('click', (e) => {
  if (e.target.id === 'sheetMask') closeSheet();
});

// ==================== 头像 ====================

/** 让用户选一张图，居中裁成正方形、缩到 512，返回 dataURL */
function pickSquareImage(max = 512) {
  return new Promise((resolve, reject) => {
    const input = $('#avatarInput');
    input.value = '';
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (!file) return reject(new Error('没有选图片'));
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const size = Math.min(max, side);
        const cv = document.createElement('canvas');
        cv.width = cv.height = size;
        cv.getContext('2d').drawImage(
          img,
          (img.naturalWidth - side) / 2,
          (img.naturalHeight - side) / 2,
          side,
          side,
          0,
          0,
          size,
          size,
        );
        URL.revokeObjectURL(url);
        resolve(cv.toDataURL('image/jpeg', 0.9));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('这张图读不出来'));
      };
      img.src = url;
    };
    input.click();
  });
}

/** dataURL → /uploads/xxx.jpg，返回可以直接当头像地址用的路径 */
async function uploadAvatarData(dataUrl) {
  const r = await api('/api/upload', { method: 'POST', body: JSON.stringify({ data: dataUrl, mime: 'image/jpeg' }) });
  return r.path;
}

/** 给已经存在的角色换头像：相册选图 → 上传 → 写回角色。from='edit' 时换完留在编辑页 */
async function changeAvatar(id, opts = {}) {
  let dataUrl;
  try {
    dataUrl = await pickSquareImage();
  } catch (e) {
    if (e?.message !== '没有选图片') toast(e.message);
    return;
  }
  toast('正在换头像…', 1500);
  try {
    const path = await uploadAvatarData(dataUrl);
    await api(`/api/characters/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ avatarType: 'url', avatarValue: path }),
    });
    await refreshState();
    renderChats();
    renderContacts();
    if (state.chatOpen && state.current?.id === id) renderChatHeader();
    if (opts.from === 'edit') openEditPersona(id);
    else openProfile(id);
    toast('头像换了');
  } catch (e) {
    toast(e.message);
  }
}

// ==================== 人设 ====================

/** 人设列表：已经加进来的角色，底部两个入口 —— 自己写一个、或从人设库挑现成的 */
function openPersonaHome() {
  const list = state.chars;
  const rows = list
    .map(
      (c) => `<div class="item" data-pchar="${esc(c.id)}">
        ${avatarHtml(c)}
        <div class="item-main">
          <div class="item-top"><div class="item-name">${esc(c.name)}</div>
          <div class="item-time">${c.messageCount || 0} 条</div></div>
          <div class="item-bottom"><div class="item-preview">${esc(c.identity || c.signature || '还没有设定')}</div></div>
        </div>
        <i class="cell-arrow">›</i>
      </div>`,
    )
    .join('');
  openSheet(
    `<div class="sheet-head"><span>人设 · ${list.length}</span><button data-close>关闭</button></div>
     <div style="margin:0 -12px">${
       rows || '<div class="empty"><b>还没有人设</b>下面「新人设」自己写一个，或从人设库挑现成的</div>'
     }</div>
     <div class="sheet-actions">
       <button class="primary" data-act="new">＋ 新人设</button>
       <button data-act="lib">从人设库添加</button>
     </div>
     <div class="field-hint">人设就是她的名字、身份、跟你的关系、说话方式。点一个人可以看她的资料。</div>`,
  );
  $$('[data-pchar]', $('#sheet')).forEach((row) => {
    row.onclick = () => openProfile(row.dataset.pchar);
  });
  $('[data-act="new"]').onclick = () => openNewPersona();
  $('[data-act="lib"]').onclick = () => void openLibrary();
}

/**
 * 新人设：两种入口并存 —— 一句话让 AI 写整份人设，或者自己一格一格填。
 * AI 写的每一项都落进可编辑的输入框里，改完才保存，不是拿到一份不能动的卡片。
 */
function openNewPersona() {
  openSheet(
    `     <div class="sheet-head">
       <button data-back>‹ 人设</button>
       <span style="flex:1;text-align:center">新人设</span>
       <button data-act="save">保存</button>
     </div>

     <div class="profile-top" style="padding:10px 4px 6px">
       <div class="avatar" id="npAvatar" style="width:58px;height:58px;border-radius:15px;font-size:23px;background-color:var(--bg-hover);color:var(--text-3)">?</div>
       <div>
         <button class="avatar-pick" data-act="pick">从相册选一张</button>
         <div class="field-hint" style="padding:5px 0 0">不选就用她名字的首字</div>
       </div>
     </div>
     <div class="field-row"><label>名字</label><input id="npName" maxlength="20" placeholder="非填不可" autocomplete="off" /></div>
     <div class="field-row"><label>身份</label><input id="npIdentity" maxlength="40" placeholder="比如 隔壁班的学姐 / 咖啡店老板" autocomplete="off" /></div>
     <div class="field-block">
       <label>怎么说话</label>
       <textarea id="npStyle" rows="3" placeholder="句子长短、口头禅、怎么称呼你、用不用颜文字"></textarea>
     </div>
     <div class="field-row"><label>称呼你</label><input id="npCallMe" maxlength="12" placeholder="比如 你名字 / 哥哥" autocomplete="off" /></div>
     <div class="field-row"><label>第一句</label><input id="npOpening" maxlength="80" placeholder="她开口说的第一句话，可留空" autocomplete="off" /></div>

     <details class="edit-details" id="npMore">
       <summary>更多设定 · 性格 / 关系 / 签名 / 经历</summary>
       <div class="field-row"><label>性格</label><input id="npTraits" placeholder="逗号分隔，如 温柔，爱开玩笑" autocomplete="off" /></div>
       <div class="field-row"><label>关系</label><input id="npRelation" maxlength="40" placeholder="比如 同一个社团的学姐" autocomplete="off" /></div>
       <div class="field-row"><label>签名</label><input id="npSignature" maxlength="40" placeholder="会话列表里那行小字" autocomplete="off" /></div>
       <div class="field-block">
         <label>经历</label>
         <textarea id="npBackground" rows="3" placeholder="她的来路、习惯、小秘密——写得越具体，越像真的"></textarea>
       </div>
     </details>

     <details class="edit-details" id="npAi">
       <summary>✨ 懒得一格一格填？让她替你把剩下的写好</summary>
       <div class="field-block">
         <label>一句话描述你想要的角色</label>
         <textarea id="npAsk" rows="2" placeholder="一个总在深夜写歌的贝斯手，说话很冲但会照顾人"></textarea>
       </div>
       <div class="gen-row">
         <button class="avatar-pick" data-act="gen">✨ 让 AI 写人设</button>
         <span class="field-hint" id="npGenHint" style="padding:0">会写完名字、身份、说话方式、经历和第一句</span>
       </div>
       <div class="field-hint">写完落在上面那些格子里，能接着改；已经填过的不动。</div>
     </details>

     <div class="field-hint">只有名字必填，其余都可以空着。上面每一格都能改，AI 写的也一样；改完点保存才会落库。</div>
     <div class="sheet-actions">
       <button class="primary" data-act="save">保存</button>
       <button data-close>取消</button>
     </div>`,
  );
  const nameEl = $('#npName');
  const saveBtns = $$('[data-act="save"]');
  const avatarEl = $('#npAvatar');
  const genBtn = $('[data-act="gen"]');
  const genHint = $('#npGenHint');
  const moreEl = $('#npMore');
  let pickedAvatar = '';
  let pickedEmoji = '';
  let genDraft = null;

  const paintAvatar = () => {
    if (pickedAvatar) {
      avatarEl.style.backgroundImage = `url('${pickedAvatar}')`;
      avatarEl.textContent = '';
    } else if (pickedEmoji) {
      avatarEl.style.backgroundImage = '';
      avatarEl.textContent = pickedEmoji;
    } else {
      avatarEl.style.backgroundImage = '';
      avatarEl.textContent = [...(nameEl.value.trim() || '?')][0] || '?';
    }
  };

  $('[data-back]').onclick = () => openPersonaHome();
  nameEl.addEventListener('input', paintAvatar);
  $('[data-act="pick"]').onclick = async () => {
    try {
      pickedAvatar = await pickSquareImage();
      paintAvatar();
    } catch (e) {
      if (e?.message !== '没有选图片') toast(e.message);
    }
  };

  // 一句话 → 整份人设。名字里已经填了东西的话，把它当提示传过去，别让 AI 另起一个名字。
  genBtn.onclick = async () => {
    const description = $('#npAsk').value.trim();
    if (!description) {
      toast('先写一句你想要的角色');
      $('#npAsk').focus();
      return;
    }
    genBtn.disabled = true;
    genBtn.textContent = '写人设中…';
    genHint.textContent = '正在写她的说话方式和经历，大概几秒';
    try {
      const r = await api('/api/characters/generate', {
        method: 'POST',
        body: JSON.stringify({ description, name: nameEl.value.trim() || undefined }),
      });
      const d = r?.draft || {};
      genDraft = d;
      nameEl.value = d.name || nameEl.value;
      $('#npIdentity').value = d.identity || '';
      $('#npCallMe').value = d.callMe || '';
      $('#npOpening').value = d.opening || '';
      $('#npStyle').value = d.speakingStyle || '';
      $('#npTraits').value = (d.traits || []).join('，');
      $('#npRelation').value = d.relation || '';
      $('#npSignature').value = d.signature || '';
      $('#npBackground').value = d.background || '';
      pickedEmoji = d.emoji || '';
      paintAvatar();
      moreEl.open = true; // 生成的经历/性格藏在折叠里，敞开给她看
      genHint.textContent = d.name ? `写好了：${d.name}。不满意就改，或者再写一次` : '写好了，看看有没有要改的';
      moreEl.scrollIntoView({ block: 'nearest' });
    } catch (e) {
      genHint.textContent = '';
      toast(e.message, 3600);
    } finally {
      genBtn.disabled = false;
      genBtn.textContent = '✨ 让 AI 写人设';
    }
  };

  const paintSaving = (on) => {
    saveBtns.forEach((b) => {
      b.disabled = on;
      b.textContent = on ? '保存中…' : '保存';
    });
  };

  saveBtns.forEach((b) => (b.onclick = async () => {
    const name = nameEl.value.trim();
    if (!name) {
      toast('先给她起个名字');
      nameEl.focus();
      return;
    }
    paintSaving(true);
    const traits = $('#npTraits')
      .value.split(/[,，、]/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const ch = await api('/api/characters', {
        method: 'POST',
        body: JSON.stringify({
          name,
          identity: $('#npIdentity').value.trim(),
          callMe: $('#npCallMe').value.trim(),
          opening: $('#npOpening').value.trim(),
          speakingStyle: $('#npStyle').value.trim(),
          traits,
          relation: $('#npRelation').value.trim(),
          signature: $('#npSignature').value.trim(),
          background: $('#npBackground').value.trim(),
          // AI 顺手给的语气强度、禁忌和示例对话，界面上没位置展示，但直接决定她像不像
          ...(genDraft
            ? {
                ...(typeof genDraft.temperature === 'number' ? { temperature: genDraft.temperature } : {}),
                ...(genDraft.taboo ? { taboo: genDraft.taboo } : {}),
                ...(Array.isArray(genDraft.examples) && genDraft.examples.length
                  ? { examples: genDraft.examples.slice(0, 4) }
                  : {}),
              }
            : {}),
          ...(pickedEmoji && !pickedAvatar ? { avatarType: 'emoji', avatarValue: pickedEmoji } : {}),
        }),
      });
      // 头像单独走上传：先有 id，再补这一张
      if (pickedAvatar) {
        try {
          const path = await uploadAvatarData(pickedAvatar);
          await api(`/api/characters/${ch.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ avatarType: 'url', avatarValue: path }),
          });
        } catch (e) {
          toast(`头像没设上：${e.message}`, 3000);
        }
      }
      await refreshState();
      renderChats();
      renderContacts();
      closeSheet();
      switchTab('chats');
      toast(`已添加 ${ch.name} · 资料里能继续补设定`, 2600);
    } catch (e) {
      toast(e.message);
      paintSaving(false);
    }
  }));
}

// ==================== 人设库 ====================

async function openLibrary() {
  openSheet('<div class="sheet-head"><span>人设库</span><button data-close>关闭</button></div><div class="empty">读取中…</div>');
  try {
    const list = await api('/api/library');
    const rows = list
      .map(
        (p) => `<div class="item" data-add="${esc(p.id)}" data-added="${p.addedCharacterId ? '1' : ''}">
          <div class="avatar" style="background-color:${esc(p.color)};color:${p.addedCharacterId ? '#8c96a3' : pickFg(p.color)}">${esc(p.initial)}</div>
          <div class="item-main">
            <div class="item-top"><div class="item-name">${esc(p.name)}</div>
            <div class="item-time">${p.isTemplate ? '模板' : `${p.exampleCount} 组示例`}</div></div>
            <div class="item-bottom"><div class="item-preview">${esc(p.description || '')}</div></div>
          </div>
          <div class="cell-value">${p.addedCharacterId ? '已添加' : '添加'}</div>
        </div>`,
      )
      .join('');
    openSheet(`<div class="sheet-head">
        <button data-back>‹ 人设</button>
        <span style="flex:1;text-align:center">人设库 · ${list.length}</span>
        <button data-close>关闭</button>
      </div>
      <div style="margin:0 -12px">${rows || '<div class="empty">人设库是空的</div>'}</div>`);
    $('[data-back]').onclick = () => openPersonaHome();
    $$('[data-add]', $('#sheet')).forEach((row) => {
      row.onclick = async () => {
        if (row.dataset.added) {
          const ch = state.chars.find((c) => c.sourcePersonaId === row.dataset.add);
          closeSheet();
          if (ch) void openChat(ch.id);
          return;
        }
        try {
          const ch = await api('/api/library/add', { method: 'POST', body: JSON.stringify({ personaId: row.dataset.add }) });
          closeSheet();
          await refreshState();
          renderChats();
          renderContacts();
          toast(`已添加 ${ch.name}`);
          switchTab('chats');
        } catch (e) {
          toast(e.message);
        }
      };
    });
  } catch (e) {
    openSheet(`<div class="sheet-head"><span>人设库</span><button data-close>关闭</button></div><div class="empty">${esc(e.message)}</div>`);
  }
}

// ==================== 空间 ====================

async function loadMoments() {
  const box = $('#momentList');
  if (!state.moments.length) box.innerHTML = '<div class="empty">正在加载…</div>';
  try {
    const r = await api('/api/moments');
    state.moments = r.moments || [];
    state.pulseMomentAt = r.latestMomentAt || state.pulseMomentAt;
    renderMoments();
  } catch (e) {
    box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

function renderMoments() {
  const box = $('#momentList');
  if (!state.moments.length) {
    box.innerHTML = '<div class="empty"><b>还没有动态</b>点右上角 + 让她发一条</div>';
    return;
  }
  box.innerHTML = state.moments
    .map((m) => {
      const ch = m.character || state.chars.find((c) => c.id === m.characterId) || { name: '她' };
      const comments = (m.comments || [])
        .map((c) => `<div class="comment"><b>${esc(c.authorName || '我')}</b>：${esc(c.content)}</div>`)
        .join('');
      return `<div class="moment" data-mid="${m.id}">
        <div class="moment-head">
          ${avatarHtml(ch)}
          <div>
            <div class="moment-name">${esc(ch.name)}</div>
            <div class="moment-time">${esc(agoText(m.createdAt))}</div>
          </div>
        </div>
        <div class="moment-text">${esc(m.content)}</div>
        ${comments ? `<div class="comments">${comments}</div>` : ''}
        <div class="moment-foot">
          <button data-like="${m.id}" class="${m.liked ? 'on' : ''}">
            <svg viewBox="0 0 24 24" fill="${m.liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.7"><path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 4.6-7 9-7 9z"/></svg>
            ${m.liked ? '已赞' : '赞'}
          </button>
          <button data-comment="${m.id}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 6h16v9H10l-4 3.5V15H4z"/></svg>
            评论
          </button>
          <span class="spacer"></span>
        </div>
      </div>`;
    })
    .join('');

  $$('[data-like]', box).forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.like);
      const m = state.moments.find((x) => x.id === id);
      if (!m) return;
      m.liked = !m.liked;
      renderMoments();
      await api(`/api/moments/${id}/like`, { method: 'POST', body: JSON.stringify({ liked: m.liked }) }).catch(() => {});
    };
  });
  $$('[data-comment]', box).forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      askComment(Number(b.dataset.comment));
    };
  });
}

function askComment(id) {
  openSheet(`<div class="sheet-head"><span>评论</span><button data-close>关闭</button></div>
    <div class="field-row"><input id="commentInput" type="text" placeholder="说点什么…" autofocus /></div>
    <div class="sheet-actions"><button class="primary" id="btnCommentSend">发送</button></div>`);
  const ci = $('#commentInput');
  if (ci) setTimeout(() => ci.focus(), 120);
  $('#btnCommentSend').onclick = async () => {
    const text = $('#commentInput').value.trim();
    if (!text) return;
    try {
      await api(`/api/moments/${id}/comments`, { method: 'POST', body: JSON.stringify({ content: text }) });
      closeSheet();
      toast('发出去了，她可能会回');
      await loadMoments();
      // 评论回复是异步生成的，等几秒再看一眼
      setTimeout(() => void loadMoments(), 5000);
    } catch (e) {
      toast(e.message);
    }
  };
}

async function postMoment() {
  const ch = state.chars[0];
  toast('让她写一条…', 1500);
  try {
    await api('/api/moments/generate', { method: 'POST', body: JSON.stringify({ characterId: ch?.id }) });
    await loadMoments();
  } catch (e) {
    toast(e.message);
  }
}

// ==================== 我 ====================

async function renderMe() {
  const box = $('#meList');
  const s = state.settings;
  const name = state.me?.name || '我';
  let usage = null;
  try {
    usage = await api('/api/usage');
  } catch {
    /* 没登录/没数据就算了 */
  }
  box.innerHTML = `
    <div class="me-card">
      <div class="avatar" style="background-color:#e8f7fe;color:#0b93c9">${esc([...(name || '我')][0])}</div>
      <div>
        <div class="me-name">${esc(name)}</div>
        <div class="me-sub">${state.chars.length} 位好友 · ${
          window.CompanionNative ? '聊天记录只在这台手机上' : '她说的话只在这台设备和电脑上'
        }</div>
      </div>
    </div>

    <div class="cell-group">
      <div class="cell" data-cell="name"><span class="cell-label">我的名字</span><span class="cell-value">${esc(name)}</span><span class="cell-arrow">›</span></div>
      <div class="cell" data-cell="bubble"><span class="cell-label">聊天气泡</span><span class="cell-value">${esc(bubbleLabel(s.bubbleStyle))}</span><span class="cell-arrow">›</span></div>
      <div class="cell" data-cell="tts"><span class="cell-label">朗读语言</span><span class="cell-value">${esc(
        { auto: '跟随电脑', ja: '日语', zh: '中文', en: '英语', ko: '韩语' }[s.ttsLang || 'auto'] || s.ttsLang,
      )}</span><span class="cell-arrow">›</span></div>
      <div class="cell" data-cell="voiceAuto"><span class="cell-label">她的回复发语音</span><span class="cell-value">${esc(
        voiceAutoLabel(s.voiceAuto),
      )}</span><span class="cell-arrow">›</span></div>
    </div>

    <div class="cell-group">
      <div class="cell" data-cell="proactive"><span class="cell-label">让她主动找我</span><div class="switch ${(s.proactiveEnabled ?? '1') === '1' ? 'on' : ''}" id="swProactive"></div></div>
      <div class="cell" data-cell="level"><span class="cell-label">活跃度</span><span class="cell-value">${esc(levelLabel(s.proactiveLevel))}</span><span class="cell-arrow">›</span></div>
    </div>

    <div class="cell-group">
      <div class="cell" data-cell="usage"><span class="cell-label">用量与花费</span><span class="cell-value">${
        usage ? `今日 ${usage.today.calls} 次 · ${usage.currency} ${Number(usage.today.cost).toFixed(4)}` : '读不到'
      }</span></div>
      <div class="cell" data-cell="about"><span class="cell-label">关于</span><span class="cell-value">${
        window.CompanionNative ? '数据只在这台手机' : '和电脑同一个后端'
      }</span><span class="cell-arrow">›</span></div>
    </div>

    ${
      window.CompanionNative
        ? `<div class="cell-group">
      <div class="cell" data-cell="battery"><span class="cell-label">电池白名单</span><span class="cell-value" id="battVal">检查中…</span><span class="cell-arrow">›</span></div>
      <div class="cell" data-cell="keepalive"><span class="cell-label">后台常驻</span><span class="cell-value" id="keepVal">已开启</span></div>
    </div>`
        : ''
    }
  `;
  wireMe();
  void fillNativeCells();
}

/** 电池白名单状态：没加白的话息屏后系统会把定时器掐断，她就再也不主动说话了 */
async function fillNativeCells() {
  const el = $('#battVal');
  if (!el || !window.CompanionNative) return;
  const st = await window.CompanionNative.batteryStatus();
  if (!st) {
    el.textContent = '读不到';
    return;
  }
  el.textContent = st.ignoring ? '已加入' : '未加入，点我';
  el.style.color = st.ignoring ? '' : '#c9803a';
}

function bubbleLabel(v) {
  return { '': '经典', round: '圆润', sharp: '方正', outline: '描边' }[v || ''] || '经典';
}
function levelLabel(v) {
  return { quiet: '安静', normal: '正常', active: '活跃', chatty: '话多' }[v || 'normal'] || '正常';
}
function voiceAutoLabel(v) {
  return { off: '点朗读才生成', all: '每条都自动生成' }[v || 'off'] || '点朗读才生成';
}

function wireMe() {
  $$('[data-cell]').forEach((cell) => {
    cell.onclick = () => onMeCell(cell.dataset.cell);
  });
}

function onMeCell(key) {
  const s = state.settings;
  if (key === 'battery') {
    void (async () => {
      await window.CompanionNative.requestIgnoreBattery();
      toast('在系统设置里选「允许」就好', 3200);
      setTimeout(() => void fillNativeCells(), 3000);
    })();
    return;
  }
  if (key === 'keepalive') {
    void (async () => {
      await window.CompanionNative.keepAlive(true);
      toast('常驻通知已刷新，通知栏那一行就是她还在');
    })();
    return;
  }
  if (key === 'name') {
    openSheet(`<div class="sheet-head"><span>我的名字</span><button data-close>关闭</button></div>
      <div class="field-row"><input id="myNameInput" type="text" value="${esc(state.me?.name || '')}" placeholder="她怎么称呼你" /></div>
      <div class="field-hint">角色自己设了称呼就以角色为准。</div>
      <div class="sheet-actions"><button class="primary" id="btnNameSave">保存</button></div>`);
    $('#btnNameSave').onclick = async () => {
      const v = $('#myNameInput').value.trim();
      if (!v) return;
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ myName: v }) });
      await refreshState();
      closeSheet();
      renderMe();
      toast('记住了');
    };
    return;
  }
  if (key === 'bubble') {
    openSheet(`<div class="sheet-head"><span>聊天气泡</span><button data-close>关闭</button></div>
      ${['', 'round', 'sharp', 'outline']
        .map(
          (v) =>
            `<div class="cell" data-pick="${v}"><span class="cell-label">${bubbleLabel(v)}</span><span class="cell-value">${
              (s.bubbleStyle || '') === v ? '当前' : ''
            }</span></div>`,
        )
        .join('')}`);
    $$('[data-pick]').forEach((row) => {
      row.onclick = async () => {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ bubbleStyle: row.dataset.pick }) });
        state.settings.bubbleStyle = row.dataset.pick;
        applyBubbleStyle();
        closeSheet();
        renderMe();
      };
    });
    return;
  }
  if (key === 'tts') {
    openSheet(`<div class="sheet-head"><span>朗读语言</span><button data-close>关闭</button></div>
      ${[
        ['auto', '跟随电脑（voice-proxy.json）'],
        ['ja', '日语'],
        ['zh', '中文（不翻译）'],
        ['en', '英语'],
        ['ko', '韩语'],
      ]
        .map(
          ([v, label]) =>
            `<div class="cell" data-pick="${v}"><span class="cell-label">${label}</span><span class="cell-value">${
              (s.ttsLang || 'auto') === v ? '当前' : ''
            }</span></div>`,
        )
        .join('')}
      <div class="field-hint">聊天文字始终是中文，只有朗读时会先翻成目标语言再合成。</div>`);
    $$('[data-pick]').forEach((row) => {
      row.onclick = async () => {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ ttsLang: row.dataset.pick }) });
        state.settings.ttsLang = row.dataset.pick;
        closeSheet();
        renderMe();
      };
    });
    return;
  }
  if (key === 'voiceAuto') {
    openSheet(`<div class="sheet-head"><span>她的回复发语音</span><button data-close>关闭</button></div>
      <div style="margin:0 -12px">
      ${[
        ['off', '点「朗读」才生成（推荐）'],
        ['all', '每条回复都自动生成'],
      ]
        .map(
          ([v, label]) =>
            `<div class="cell" data-pick="${v}"><span class="cell-label">${label}</span><span class="cell-value">${
              (s.voiceAuto || 'off') === v ? '当前' : ''
            }</span></div>`,
        )
        .join('')}
      </div>
      <div class="field-hint">不管哪种，语音都只合成一次：它会留在那条消息上，点开就能重听，退出再进来也还在。想看她说了什么，点语音条下面的「转文字」。语音不会自己响，点一下才播。</div>`);
    $$('[data-pick]').forEach((row) => {
      row.onclick = async () => {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ voiceAuto: row.dataset.pick }) });
        state.settings.voiceAuto = row.dataset.pick;
        closeSheet();
        renderMe();
      };
    });
    return;
  }
  if (key === 'proactive') {
    const next = (state.settings.proactiveEnabled ?? '1') === '1' ? '0' : '1';
    state.settings.proactiveEnabled = next;
    const sw = $('#swProactive');
    if (sw) sw.classList.toggle('on', next === '1');
    void api('/api/settings', { method: 'PUT', body: JSON.stringify({ proactiveEnabled: next }) }).catch((e) => toast(e.message));
    return;
  }
  if (key === 'level') {
    openSheet(`<div class="sheet-head"><span>活跃度</span><button data-close>关闭</button></div>
      ${['quiet', 'normal', 'active', 'chatty']
        .map(
          (v) =>
            `<div class="cell" data-pick="${v}"><span class="cell-label">${levelLabel(v)}</span><span class="cell-value">${
              (s.proactiveLevel || 'normal') === v ? '当前' : ''
            }</span></div>`,
        )
        .join('')}
      <div class="field-hint">档位越高，她一天里能主动开口的次数越多。</div>`);
    $$('[data-pick]').forEach((row) => {
      row.onclick = async () => {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ proactiveLevel: row.dataset.pick }) });
        state.settings.proactiveLevel = row.dataset.pick;
        closeSheet();
        renderMe();
      };
    });
    return;
  }
  if (key === 'usage') {
    toast('详细的用量和健康在电脑上看，这里只报今天的数');
    return;
  }
  if (key === 'about') {
    openSheet(`<div class="sheet-head"><span>关于</span><button data-close>关闭</button></div>
      ${
        window.CompanionNative
          ? `<div class="profile-field"><b>Companion 手机端</b>后端就跑在这台手机里，聊天记录、记忆、情绪全存在本机私有目录，
      不联网也能翻旧消息。和电脑版**各用各的**：两边数据互不影响。</div>
      <div class="profile-field"><b>她为什么能主动找我</b>常驻服务撑着进程，锁屏也在算。想让系统少杀它，
      去「电池白名单」加白；Android 13 以上还要允许通知，不然消息来了不会弹。</div>
      <div class="profile-field"><b>模型</b>用的是打包进去的 Key，想换就在电脑上改 providers.local.yaml 重新打包，
      或者在桌面版里把 Key 换成本机的。</div>`
          : `<div class="profile-field"><b>Companion 手机端</b>和电脑上的桌面版共用同一个后端和同一个数据库：手机上聊的，电脑上打开就能接着看。
      她说话、记忆、情绪都在电脑上算，手机只是个窗口。</div>
      <div class="profile-field"><b>连不上怎么办</b>确认手机和电脑在同一个 Wi-Fi，电脑上的「启动手机版.cmd」窗口没关，
      再用那条带 t= 的链接进。</div>`
      }`);
    return;
  }
}

function applyBubbleStyle() {
  const v = state.settings?.bubbleStyle || '';
  document.body.dataset.bubble = v;
}

// ==================== 事件绑定 ====================

$('#searchInput').addEventListener('input', renderChats);
$('#searchContact').addEventListener('input', renderContacts);

$$('.tab').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));

$('#chatList').addEventListener('click', (e) => {
  if (e.target.closest('[data-addpersona]')) return void openNewPersona();
  const item = e.target.closest('[data-chat]');
  if (item) void openChat(item.dataset.chat);
});
$('#contactList').addEventListener('click', (e) => {
  if (e.target.closest('[data-addpersona]')) return void openNewPersona();
  const item = e.target.closest('[data-profile]');
  if (item) openProfile(item.dataset.profile);
});

$('#btnBack').onclick = () => closeChat();
$('#btnTopAction').onclick = () => {
  if (state.tab === 'space') void postMoment();
  else void openPersonaHome();
};

$('#btnChatMore').onclick = () => {
  const ch = state.current;
  if (!ch) return;
  openSheet(`<div class="sheet-head"><span>${esc(ch.name)}</span><button data-close>关闭</button></div>
    <div class="cell" data-more="profile"><span class="cell-label">看资料</span></div>
    <div class="cell" data-more="speak"><span class="cell-label">让她主动说一句</span></div>
    <div class="cell" data-more="emotion"><span class="cell-label">她现在的心情</span></div>`);
  $$('[data-more]').forEach((row) => {
    row.onclick = async () => {
      const act = row.dataset.more;
      closeSheet();
      if (act === 'profile') openProfile(ch.id);
      if (act === 'emotion') await showEmotion();
      if (act === 'speak') {
        toast('正在让她开口…', 2000);
        try {
          await api('/api/proactive/trigger', { method: 'POST', body: JSON.stringify({ characterId: ch.id }) });
          setTimeout(async () => {
            await refreshState();
            if (state.chatOpen) await reloadMessages();
            renderChats();
            scrollBottom();
          }, 1500);
        } catch (e) {
          toast(e.message);
        }
      }
    };
  });
};

$('#input').addEventListener('input', autoGrow);
$('#input').addEventListener('focus', () => {
  hidePanels();
  setTimeout(() => scrollBottom(true), 300);
});
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send({ text: $('#input').value });
  }
});

$('#btnSend').onclick = () => void send({ text: $('#input').value });

// ==================== 语音条 ====================
// 点一下开始录，再点一下结束：结束就上传、转写、直接当消息发出去。
// 长按那种（微信式）在网页里抬手事件容易和滚动打架，手机上也容易误触。
let rec = null;

function recSupported() {
  return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}

async function startRecord() {
  if (!recSupported()) return toast('这台设备不支持录音');
  const ch = state.current;
  if (!ch || state.sending) return;
  hidePanels();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    return toast('拿不到麦克风：' + (e.message || e.name));
  }
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
  let mr;
  try {
    mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    return toast('录音启动失败：' + e.message);
  }

  const chunks = [];
  mr.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };

  const startedAt = Date.now();
  const bar = $('#recBar');
  const timeEl = $('#recTime');
  bar.hidden = false;
  $('#btnVoice').classList.add('recording');
  const tick = setInterval(() => {
    timeEl.textContent = ((Date.now() - startedAt) / 1000).toFixed(1) + '"';
  }, 100);

  rec = { mr, stream, chunks, startedAt, tick, mimeType: mr.mimeType || mimeType || 'audio/webm' };
  mr.start();
  // 一次最长 60 秒，别让一条语音把上下文撑爆
  rec.limit = setTimeout(() => {
    toast('到 60 秒了，先发这条');
    void stopRecord();
  }, 60000);
}

async function stopRecord() {
  if (!rec) return;
  const cur = rec;
  rec = null;
  clearInterval(cur.tick);
  clearTimeout(cur.limit);
  $('#recBar').hidden = true;
  $('#btnVoice').classList.remove('recording');

  const seconds = Math.max(0, (Date.now() - cur.startedAt) / 1000);
  await new Promise((resolve) => {
    cur.mr.onstop = resolve;
    try {
      cur.mr.stop();
    } catch {
      resolve();
    }
  });
  cur.stream.getTracks().forEach((t) => t.stop());

  if (seconds < 0.6 || !cur.chunks.length) return toast('太短了');

  const blob = new Blob(cur.chunks, { type: cur.mimeType.split(';')[0] });
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('读取录音失败'));
    fr.readAsDataURL(blob);
  });

  toast('正在识别…', 4000);
  let r;
  try {
    r = await api('/api/speech/transcribe', {
      method: 'POST',
      body: JSON.stringify({ data: dataUrl, mime: blob.type, duration: Math.round(seconds) }),
    });
  } catch (e) {
    return toast('发送失败：' + e.message);
  }
  if (!r.text) toast(r.error || '没听清，先发语音条');
  await send({ text: r.text || '', audioPath: r.path, audioSeconds: Math.round(seconds) });
}

$('#btnVoice').onclick = () => {
  if (rec) void stopRecord();
  else void startRecord();
};

$('#btnSticker').onclick = () => void openStickerPanel();
$('#btnPlus').onclick = () => {
  const panel = $('#panelPlus');
  const open = panel.hidden;
  hidePanels();
  panel.hidden = !open;
  if (open) {
    $('#panelSticker').hidden = true;
    $('#input').blur();
  }
};

$('#btnAlbum').onclick = () => {
  hidePanels();
  $('#fileInput').click();
};
$('#btnCamera').onclick = () => {
  hidePanels();
  $('#cameraInput').click();
};
$('#btnSpeakNow').onclick = async () => {
  hidePanels();
  const ch = state.current;
  if (!ch) return;
  toast('正在让她开口…', 2000);
  try {
    await api('/api/proactive/trigger', { method: 'POST', body: JSON.stringify({ characterId: ch.id }) });
    setTimeout(async () => {
      await refreshState();
      await reloadMessages();
      renderChats();
      scrollBottom();
    }, 1500);
  } catch (e) {
    toast(e.message);
  }
};

$('#fileInput').addEventListener('change', (e) => {
  if (e.target.files?.length) void sendImages(e.target.files);
  e.target.value = '';
});
$('#cameraInput').addEventListener('change', (e) => {
  if (e.target.files?.length) void sendImages(e.target.files);
  e.target.value = '';
});

// 键盘弹出时把最后一条顶上来
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    if (state.chatOpen) scrollBottom(true);
  });
}

// ==================== Service Worker ====================

function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(location.hostname)) return;
  navigator.serviceWorker.register('sw.js').catch(() => {
    /* 装不上就算了，不影响使用 */
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (state.chatOpen) void reloadMessages().then(() => scrollBottom(true));
  void refreshState().then(() => {
    renderChats();
    renderChatHeader();
  });
});

window.addEventListener('resize', () => {
  if (state.chatOpen) scrollBottom(true);
});

void boot();
