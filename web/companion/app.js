/* Companion 前端 · 原生 ESM，无构建 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  chars: [],
  current: null,
  messages: [],
  settings: {},
  me: { qqId: 0, name: '你' },
  qq: null,
  model: null,
  avatarReady: false,
  speech: { tts: false, asr: false, vision: false },
  speechDetail: null,
  proactive: { enabled: true, level: 'normal', levels: [] },
  providers: [],
  view: 'chats',
  sending: false,
  wallCache: null,
  pendingImage: null,
  pendingImages: [],
  quote: null,
  features: {},
  stickers: [],
  usage: null,
  health: null,
  modelsData: null,
  lastId: localStorage.getItem('companion.lastId') || '',
  pulseId: 0,
  pulseMomentAt: 0,
  pulseCommentId: 0,
  pulseReady: false,
};

// ==================== 工具 ====================

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function pad(n) { return String(n).padStart(2, '0'); }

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
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  const diff = (now - d) / 86400000;
  if (diff < 7) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function gapTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clockOf(ts);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${clockOf(ts)}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${clockOf(ts)}`;
}

/** 说说用的相对时间，比绝对时间更有"刚发的"感觉 */
function relTime(ts) {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day === 1) return '昨天';
  if (day < 7) return `${day} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function toast(text) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = text;
  $('#toastRoot').appendChild(node);
  setTimeout(() => node.remove(), 2800);
}

function avatarHtml(ch, size = '') {
  // 注意用 background-color 而不是 background 简写：
  // 简写会把类里的 background-size/position 一起重置掉，图片就被拉伸了
  const style = `background-color:${esc(ch.color || '#e9ebef')};color:${esc(ch.fg || '#3a4250')};${size ? `width:${size}px;height:${size}px;` : ''}`;
  if (ch.avatarType === 'emoji' && ch.avatarValue) {
    return `<div class="avatar emoji" style="${style}">${esc(ch.avatarValue)}</div>`;
  }
  if (ch.avatarType && ch.avatarType !== 'auto' && ch.avatarValue) {
    return `<div class="avatar" style="${style}background-image:url('${esc(ch.avatarValue)}')"></div>`;
  }
  return `<div class="avatar" style="${style}">${esc(ch.initial || [...(ch.name || '?')][0] || '?')}</div>`;
}

/** 首字色块在浅底上用深字，图片则不需要 fg */
function withFg(ch) {
  return { ...ch, fg: pickFg(ch.color) };
}

function pickFg(bg) {
  const hex = (bg || '#e9ebef').replace('#', '');
  const n = parseInt(hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#3a4250' : '#ffffff';
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error || `请求失败 ${res.status}`);
  return data;
}

// ==================== 渲染：列表 ====================

function renderList() {
  const q = $('#search').value.trim().toLowerCase();
  const box = $('#list');

  let items = [...state.chars];
  if (state.view === 'contacts') {
    items.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }
  if (q) items = items.filter((c) => c.name.toLowerCase().includes(q) || (c.signature || '').toLowerCase().includes(q));

  if (!items.length) {
    box.innerHTML = state.chars.length
      ? `<div class="list-empty">没有匹配的好友</div>`
      : `<div class="list-empty">列表还是空的<br>点上面「从人设库添加」</div>`;
    return;
  }

  // 联系人页：大卡片 + 签名，点了看资料卡
  if (state.view === 'contacts') {
    box.innerHTML =
      `<div class="group-label">全部好友 · ${items.length}</div>` +
      items
        .map((raw) => {
          const c = withFg(raw);
          return `<div class="contact" data-id="${esc(c.id)}">
            ${avatarHtml(c)}
            <div class="contact-main">
              <div class="contact-name">${esc(c.name)}</div>
              <div class="contact-sig">${esc(c.signature || c.identity || '还没有签名')}</div>
            </div>
          </div>`;
        })
        .join('');
    return;
  }

  box.innerHTML = items
    .map((raw) => {
      const c = withFg(raw);
      const active = state.current?.id === c.id ? ' active' : '';
      const pinned = c.pinned ? ' pinned' : '';
      const preview = c.lastMessage || c.signature || '还没有聊过';
      return `<div class="item${active}${pinned}" data-id="${esc(c.id)}">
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
    .join('');
}

const EMO_COLORS = {
  开心: '#f5a623', 惊喜: '#e879b9', 难过: '#5b8ff9', 生气: '#e5484d',
  焦虑: '#9b6ef3', 疲惫: '#8c96a3', 平静: '#52b788',
};
const emoColor = (label) => EMO_COLORS[label] || '#8c96a3';

function renderHeader() {
  const c = state.current;
  if (!c) return;
  $('#chatName').textContent = c.name;
  const sub = (c.identity || c.relation || c.signature || '在线').replace(/用户/g, '对方');
  const short = sub.length > 26 ? `${sub.slice(0, 26)}…` : sub;
  const e = c.emotion;
  const box = $('#chatSub');
  if (e && state.features.emotion !== false) {
    box.innerHTML = `<span class="emotion-chip" id="emotionChip" title="查看情绪曲线"><i class="dot" style="background:${esc(e.color || emoColor(e.label))}"></i>${esc(e.label)} · ${Number(e.intensity || 0).toFixed(1)}</span> <span>${esc(short)}</span>`;
    const chip = $('#emotionChip');
    if (chip) chip.onclick = () => showEmotion(c);
  } else {
    box.textContent = sub.length > 30 ? `${sub.slice(0, 30)}…` : sub;
  }
}

// ==================== 渲染：消息 ====================

/** 一条消息按换行拆成多个气泡——真人发消息从来不是一大段 */
function bubblesOf(content) {
  const parts = String(content ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return '<div class="bubble"></div>';
  return parts.map((p) => `<div class="bubble">${esc(p)}</div>`).join('');
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 语音条：点一下播放，再点一下停；下面挂一行转写文字 */
function voiceBubbleHtml(m, me) {
  if (!m.audioPath) return '';
  return `<div class="bubble voice-bubble${me ? ' mine' : ''}" data-voice="${esc(m.audioPath)}" data-sec="${Number(m.audioSeconds) || 0}" title="点击播放">
    <span class="voice-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg></span>
    <span class="voice-bars"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
    <span class="voice-dur">${fmtDur(m.audioSeconds)}</span>
  </div>`;
}

function messageRow(m, ch, opts = {}) {
  const me = m.role === 'user';
  const c = withFg(ch);
  // 多图：images 是完整列表，老消息只有 imagePath 时自动补成一张
  const imgs = m.images && m.images.length ? m.images : m.imagePath ? [m.imagePath] : [];
  const img = imgs.length
    ? `<div class="bubble has-img"><div class="msg-imgs">${imgs
        .map((p) => `<img class="msg-img" src="${esc(p)}" alt="" />`)
        .join('')}</div>${m.imageDesc ? `<div class="img-desc">${esc(m.imageDesc)}</div>` : ''}</div>`
    : '';
  const sticker = m.stickerFile
    ? `<div class="bubble sticker-bubble"><img src="/stickers/${encodeURIComponent(m.stickerFile)}" alt="" /></div>`
    : '';
  const voice = voiceBubbleHtml(m, me);
  const quote = m.quoteText ? `<div class="quote-in-row">引用：${esc(m.quoteText)}</div>` : '';
  // 贴纸消息正文只是给模型看的说明，不再渲染成文字气泡；语音文字单独一个小气泡
  const text = sticker
    ? ''
    : voice
      ? m.content
        ? `<div class="bubble transcript">${esc(m.content)}</div>`
        : ''
      : bubblesOf(m.content);
  // 朗读按角色路由：有人走云端复刻音色，有人走本机 VoiceStudio 克隆音色
  const tts = ch && ch.tts;
  const canSpeak = tts ? tts.ready : state.speech.tts;
  const speakTitle = canSpeak
    ? `${tts?.label ? `${tts.label} · ` : ''}用她的声音读出来`
    : (tts?.reason || state.speechDetail?.tts?.reason || '语音朗读当前不可用');
  const speak =
    !me && !sticker && m.content && m.id > 0
      ? `<button class="speak-btn${canSpeak ? '' : ' off'}" data-speak="${m.id}" title="${esc(speakTitle)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M16 9.5a4 4 0 0 1 0 5"/></svg>
          朗读
        </button>`
      : '';
  const quoteBtn = m.id > 0 && (m.content || m.imageDesc)
    ? `<button class="quote-btn" data-quote="${m.id}" title="引用这条">引用</button>`
    : '';
  const proactiveTag = m.proactive ? '<div class="bubble-meta proactive-tag">她主动找你的</div>' : '';
  return `<div class="row${me ? ' me' : ''}" data-mid="${m.id}">
    ${me ? '' : avatarHtml(c)}
    <div class="bubble-wrap${opts.error ? ' error' : ''}">${quote}${img}${sticker}${voice}${text}${speak}${quoteBtn}${proactiveTag}</div>
  </div>`;
}

let voiceAudio = null;
let voiceNode = null;

function stopVoice() {
  if (voiceAudio) {
    voiceAudio.pause();
    voiceAudio.onended = null;
    voiceAudio = null;
  }
  if (voiceNode) {
    voiceNode.classList.remove('playing');
    voiceNode = null;
  }
}

function toggleVoice(node) {
  if (voiceNode === node && voiceAudio && !voiceAudio.paused) {
    stopVoice();
    return;
  }
  stopVoice();
  const a = new Audio(node.dataset.voice);
  voiceAudio = a;
  voiceNode = node;
  node.classList.add('playing');
  a.onended = stopVoice;
  a.onerror = () => {
    stopVoice();
    toast('这条语音播不了');
  };
  a.play().catch(() => {
    stopVoice();
    toast('这条语音播不了');
  });
}

/**
 * 消息少的时候让内容贴底显示。
 * 不用 flex + margin-top:auto —— 内容溢出时那个技巧会让滚动高度算错，
 * 最后一条会被裁掉半截。直接量出差值补 padding 更可靠。
 */
function alignMessages() {
  const box = $('#messages');
  if (!box) return;
  box.style.paddingTop = '12px';
  const slack = box.clientHeight - box.scrollHeight;
  if (slack > 0) box.style.paddingTop = `${12 + slack}px`;
}

function renderMessages() {
  const box = $('#messages');
  const ch = state.current;
  if (!ch) return;
  const out = [];
  let lastTs = 0;
  for (const m of state.messages) {
    if (m.createdAt - lastTs > 5 * 60 * 1000) {
      out.push(`<div class="timeline"><span>${esc(gapTime(m.createdAt))}</span></div>`);
    }
    lastTs = m.createdAt;
    out.push(messageRow(m, ch));
  }
  box.innerHTML = out.join('') || `<div class="timeline"><span>还没有消息，说点什么吧</span></div>`;
  alignMessages();
  scrollBottom(false);
}

function scrollBottom(smooth = true) {
  const box = $('#messages');
  const to = () => box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  to();
  // 首次渲染时 clientHeight 可能还没稳定，量到的 scrollHeight 偏小，
  // 下一帧再补一次才能真正贴底
  requestAnimationFrame(to);
  setTimeout(to, 60);
}

/** 流式中：按换行拆成多条气泡，像真人连发 */
function renderStream(acc) {
  const ch = withFg(state.current);
  const parts = acc.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return;
  const html = parts
    .map(
      (p) => `<div class="row">
        ${avatarHtml(ch)}
        <div class="bubble-wrap"><div class="bubble">${esc(p)}</div></div>
      </div>`,
    )
    .join('');
  let group = $('#streamGroup');
  if (!group) {
    group = document.createElement('div');
    group.id = 'streamGroup';
    $('#messages').appendChild(group);
  }
  group.innerHTML = html;
  scrollBottom(false);
}

function showTyping() {
  const ch = withFg(state.current);
  const node = document.createElement('div');
  node.className = 'row';
  node.id = 'typingRow';
  node.innerHTML = `${avatarHtml(ch)}<div class="bubble-wrap"><div class="typing"><i></i><i></i><i></i></div></div>`;
  $('#messages').appendChild(node);
  scrollBottom();
  return node;
}

// ==================== 会话操作 ====================

async function openCharacter(id, opts = {}) {
  const ch = state.chars.find((c) => c.id === id);
  if (!ch) return;
  state.current = ch;
  state.lastId = id;
  localStorage.setItem('companion.lastId', id);

  $('#emptyState').hidden = true;
  $('#chatBody').hidden = false;
  renderHeader();
  renderList();

  state.messages = await api(`/api/characters/${id}/messages`);
  renderMessages();

  if (ch.unread) {
    await api(`/api/characters/${id}/read`, { method: 'POST' });
    ch.unread = 0;
    renderList();
  }
  if (!opts.silent) $('#input').focus();
}

/** 五页切换：消息 / 联系人 / 空间 / 用量健康 / 模型接入 */
function setView(view) {
  state.view = view;
  $$('.rail-btn[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const isSpace = view === 'moments';
  const isDash = view === 'dashboard';
  const isModels = view === 'models';
  const full = isSpace || isDash || isModels;
  $('#app').classList.toggle('space-mode', full);
  $('#spacePane').hidden = !isSpace;
  $('#dashPane').hidden = !isDash;
  $('#modelsPane').hidden = !isModels;
  $('#sidebar').hidden = full;
  $('#chatPane').hidden = full;
  $('#search').placeholder = view === 'contacts' ? '搜索联系人' : '搜索好友';
  if (isSpace) void loadMoments(true);
  else if (isDash) void loadDashboard();
  else if (isModels) void loadModels();
  else renderList();
}

/** 资料卡：联系人页点一下看这个，比直接跳聊天更像 QQ */
function openProfile(ch) {
  const c = withFg(ch);
  const row = (k, v) => (v ? `<div class="profile-row"><div class="k">${k}</div><div class="v">${esc(v)}</div></div>` : '');
  // 从人设库来的角色，结构化字段是空的，设定都在 rawSystemPrompt 里。
  // 摘要去掉开头的"你叫「X」"和【小节】标签，读起来才像简介而不是配置文件
  const excerpt = (c.rawSystemPrompt || '')
    .replace(/^你叫「[^」]+」。?\s*/, '')
    .replace(/【[^】]{1,12}】/g, ' ')
    .replace(/在\s?QQ\s?上/g, '在用手机')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const hasStructured = c.identity || c.relation || c.traits.length;

  const m = openModal(`
    <div class="modal-head">
      <h3>资料卡</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      <div class="profile">
        ${avatarHtml(c)}
        <div class="profile-name">${esc(c.name)}</div>
        <div class="profile-sig">${esc(c.signature || '这个人什么都没写')}</div>
        <div class="profile-stat">聊过 ${c.messageCount ?? 0} 条 · 记得 ${c.memoryCount ?? 0} 件事</div>
        <div class="profile-fields">
          ${row('身份', c.identity)}
          ${row('年龄', c.age)}
          ${row('关系', c.relation)}
          ${row('叫你', c.callMe)}
          ${row('性格', c.traits.join('、'))}
          ${!hasStructured && excerpt ? row('设定', excerpt.length > 110 ? `${excerpt.slice(0, 110)}…` : excerpt) : ''}
          ${row('来自', c.sourcePersonaId ? `人设库 · ${c.sourcePersonaId}` : '手动创建')}
        </div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="ghost" data-close>关闭</button>
      <button class="ghost" id="btnProfileMem">记忆</button>
      <button class="ghost" id="btnProfileEdit">编辑人设</button>
      <button class="primary" id="btnGoChat">发消息</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  $('#btnProfileMem').onclick = () => {
    closeModal();
    showMemories(c);
  };
  $('#btnProfileEdit').onclick = () => {
    closeModal();
    openDraftEditor(c, {}, c);
  };
  $('#btnGoChat').onclick = async () => {
    closeModal();
    setView('chats');
    await openCharacter(c.id);
  };
}

// ==================== 空间动态 ====================

let momentsLoading = false;

/** 动态由后台调度器定时补，前端只管显示（_auto 参数留着兼容旧调用） */
async function loadMoments(_auto) {
  if (momentsLoading) return;
  momentsLoading = true;
  const feed = $('#spaceFeed');
  if (!feed.innerHTML.trim()) feed.innerHTML = '<div class="moment-skeleton"></div><div class="moment-skeleton"></div>';

  try {
    const r = await api('/api/moments');
    renderMoments(r.moments);
  } catch (e) {
    feed.innerHTML = `<div class="space-empty">加载失败：${esc(e.message)}</div>`;
  } finally {
    momentsLoading = false;
  }
}

function renderComment(cm) {
  return `<div class="comment"><span class="who">${esc(cm.authorName || '')}</span><span class="what">${esc(cm.content)}</span></div>`;
}

function commentsBlock(m) {
  return `<details class="moment-comments" data-cid="${m.id}">
    <summary>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" style="width:13px;height:13px"><path d="M4 5.5h16v10.5H10.5L6 19.5V16H4z"/></svg>
      <span class="c-count">${m.commentCount ? `${m.commentCount} 条评论` : '评论'}</span>
    </summary>
    <div class="comment-list">${(m.comments || []).map(renderComment).join('')}</div>
    <div class="comment-input">
      <input type="text" placeholder="说点什么…" data-cinput="${m.id}" />
      <button data-send="${m.id}">发送</button>
    </div>
  </details>`;
}

function renderMoments(list) {
  const feed = $('#spaceFeed');
  if (!list.length) {
    feed.innerHTML = '<div class="space-empty">还没有动态<br>点右上角的 + 让她发一条</div>';
    return;
  }
  feed.innerHTML = list
    .map((m) => {
      const c = m.character;
      if (!c) return '';
      const ch = withFg(c);
      return `<div class="moment" data-mid="${m.id}">
        <div class="moment-head" data-open="${esc(c.id)}" style="cursor:pointer">
          ${avatarHtml(ch)}
          <div><div class="moment-name">${esc(c.name)}</div><div class="moment-time">${esc(relTime(m.createdAt))}</div></div>
        </div>
        <div class="moment-text">${esc(m.content)}</div>
        <div class="moment-foot">
          <button class="like-btn${m.liked ? ' on' : ''}" data-like="${m.id}" data-liked="${m.liked ? 1 : 0}">
            <svg viewBox="0 0 24 24" fill="${m.liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8"><path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 4.6-7 9-7 9z"/></svg>
            <span>${m.liked ? '已赞' : '赞'}</span>
          </button>
          <div class="spacer"></div>
          <button class="del-btn" data-del="${m.id}">删除</button>
        </div>
        ${commentsBlock(m)}
      </div>`;
    })
    .join('');
  $('#spaceSub').textContent = `共 ${list.length} 条动态`;
}

/** 手动让她发一条（不指定就是最久没发的那位） */
async function refreshMomentComments(id) {
  try {
    const r = await api('/api/moments');
    const m = r.moments.find((x) => x.id === id);
    if (!m) return;
    const box = document.querySelector(`.moment-comments[data-cid="${id}"]`);
    if (!box) return;
    box.querySelector('.comment-list').innerHTML = (m.comments || []).map(renderComment).join('');
    const cnt = box.querySelector('.c-count');
    if (cnt) cnt.textContent = m.commentCount ? `${m.commentCount} 条评论` : '评论';
  } catch {
    /* 刷新失败无所谓，下次打开还在 */
  }
}

/** 用她的音色把这条读出来 */
async function speakMessage(btn) {
  const id = Number(btn.dataset.speak);
  const m = state.messages.find((x) => x.id === id);
  if (!m || !state.current) return;
  const tts = state.current.tts;
  const canSpeak = tts ? tts.ready : state.speech.tts;
  if (!canSpeak) {
    toast(tts?.reason || state.speechDetail?.tts?.reason || '语音朗读当前不可用');
    return;
  }
  btn.classList.add('on');
  try {
    const res = await fetch(`/api/characters/${state.current.id}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: m.content }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      throw new Error(j?.error || '合成失败');
    }
    const url = URL.createObjectURL(await res.blob());
    const audio = new Audio(url);
    audio.onended = () => {
      btn.classList.remove('on');
      URL.revokeObjectURL(url);
    };
    await audio.play();
  } catch (e) {
    btn.classList.remove('on');
    toast(e.message);
  }
}

async function postMoment(characterId) {
  $('#btnPostMoment').disabled = true;
  $('#spaceSub').textContent = '正在写…';
  try {
    await api('/api/moments/generate', { method: 'POST', body: JSON.stringify({ characterId }) });
    await loadMoments(false);
  } catch (e) {
    toast(e.message);
    $('#spaceSub').textContent = '写失败了，再试一次';
  } finally {
    $('#btnPostMoment').disabled = false;
  }
}

// ==================== 壁纸 ====================

/** 气泡样式：classic 圆角带尾巴 / round 大圆角 / sharp 方正 / outline 描边 */
function applyBubbleStyle() {
  const style = state.settings.bubbleStyle || '';
  document.body.classList.remove('bubble-round', 'bubble-sharp', 'bubble-outline');
  if (style === 'round' || style === 'sharp' || style === 'outline') {
    document.body.classList.add(`bubble-${style}`);
  }
}

function applyWallpaper() {
  const type = state.settings.wallpaperType || '';
  const p = state.settings.wallpaperPath || '';
  const el = $('#wallpaper');
  if (!el) return;

  el.innerHTML = '';
  el.style.backgroundImage = '';
  document.body.classList.toggle('wall-on', Boolean(type && p));
  if (!type || !p) return;

  const url = `/api/wallpaper/media?path=${encodeURIComponent(p)}`;
  if (type === 'video') {
    const v = document.createElement('video');
    v.src = url;
    v.autoplay = true;
    v.loop = true;
    v.muted = true;
    v.playsInline = true;
    el.appendChild(v);
  } else {
    el.style.backgroundImage = `url("${url}")`;
  }
}

/** 聊天区右上角的快速换背景：不用钻进设置 */
async function openWallpaperPicker() {
  const m = openModal(`
    <div class="modal-head">
      <h3>聊天背景</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body"><div id="wpBody"><div class="gen-loading">正在找壁纸引擎的壁纸…</div></div></div>
    <div class="modal-foot">
      <button class="ghost" id="wpRescan" style="margin-right:auto">重新扫描</button>
      <button class="ghost" data-close>关闭</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));

  async function draw(force) {
    const body = $('#wpBody');
    if (!body) return;
    if (!state.wallCache || force) {
      try {
        state.wallCache = await api('/api/wallpaper/scan');
      } catch (e) {
        body.innerHTML = `<div class="gen-loading">扫描失败：${esc(e.message)}</div>`;
        return;
      }
    }
    const cur = state.settings.wallpaperPath || '';
    const items = state.wallCache.items || [];
    body.innerHTML = `
      <div class="wall-grid">
        <div class="wall-item none-item${!cur ? ' on' : ''}" data-none="1"><div class="tag">无背景</div></div>
        ${items
          .map(
            (it) => `<div class="wall-item${it.playable ? '' : ' no'}${it.media === cur ? ' on' : ''}"
              data-media="${esc(it.media)}" data-type="${it.type === 'video' ? 'video' : 'image'}" title="${esc(it.title)}">
              ${it.preview ? `<img src="/api/wallpaper/preview?path=${encodeURIComponent(it.preview)}" alt="" />` : ''}
              <div class="tag">${esc(it.title)}</div>
            </div>`,
          )
          .join('')}
      </div>
      <div class="hint" style="margin-top:8px;font-size:11.5px;color:var(--text-3)">
        ${items.length ? `共 ${items.filter((i) => i.playable).length} 张可用，灰掉的是场景类（要壁纸引擎本体渲染）。` : '没找到壁纸引擎的壁纸，可以在设置里手动填路径。'}
      </div>`;

    body.querySelectorAll('.wall-item').forEach((n) => {
      if (n.classList.contains('no')) return;
      n.onclick = async () => {
        const type = n.dataset.none ? '' : n.dataset.type;
        const path = n.dataset.none ? '' : n.dataset.media;
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ wallpaperType: type, wallpaperPath: path }) });
        state.settings.wallpaperType = type;
        state.settings.wallpaperPath = path;
        applyWallpaper();
        await draw(false);
        toast(type ? '背景换好了' : '已恢复默认背景');
      };
    });
  }

  $('#wpRescan').onclick = () => draw(true);
  await draw(false);
}

async function refreshState() {
  const s = await api('/api/state');
  state.chars = s.characters;
  // 角色对象换了（带上新的 tts 路由），当前会话也要跟着换，别留着旧引用
  if (state.current) {
    state.current = state.chars.find((c) => c.id === state.current.id) || state.current;
  }
  state.settings = s.settings;
  state.me = s.me;
  state.qq = s.qq;
  state.model = s.model;
  state.avatarReady = s.avatarReady;
  state.speech = s.speech || { tts: false, asr: false, vision: false };
  state.speechDetail = s.speechDetail || null;
  state.proactive = s.proactive || { enabled: true, level: 'normal', levels: [] };
  state.providers = s.providers || [];
  state.features = s.features || {};
  $('#railAvatar').textContent = [...(s.me.name || '你')][0] || '你';
  const rb = $('#btnRecord');
  if (rb) {
    rb.classList.toggle('off', !state.speech.asr);
    rb.title = state.speech.asr
      ? '录音：点一下开始，再点一下发送'
      : `录音仍可发送语音条，但转写不可用：${state.speechDetail?.asr?.reason || '未配置 ASR'}`;
  }
  renderList();
}

/** 压到 1280 长边再传，原图动辄几 MB，模型也用不上那么大 */
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1280;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('这张图读不了'));
    };
    img.src = url;
  });
}

function renderImgPreview() {
  const box = $('#imgPreview');
  if (!box) return;
  const list = state.pendingImages;
  if (!list.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap">${list
    .map(
      (x, i) =>
        `<div class="img-preview"><img src="${esc(x.preview)}" alt="" /><div class="x" data-imgclear="${i}">×</div></div>`,
    )
    .join('')}</div>`;
  $$('[data-imgclear]', box).forEach((b) => {
    b.onclick = () => {
      state.pendingImages.splice(Number(b.dataset.imgclear), 1);
      state.pendingImage = state.pendingImages[0] || null;
      renderImgPreview();
    };
  });
}

/** 引用预览：点气泡下的「引用」后挂一条，随下一条消息一起发 */
function renderQuotePreview() {
  const box = $('#quotePreview');
  if (!box) return;
  if (!state.quote) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = `<div class="quote-preview"><span>引用：${esc(state.quote.text)}</span><span class="x" id="quoteClear">×</span></div>`;
  $('#quoteClear').onclick = () => {
    state.quote = null;
    renderQuotePreview();
  };
}

async function handlePickImage(file) {
  if (!file) return;
  if (state.pendingImages.length >= 3) {
    toast('一次最多发 3 张图');
    return;
  }
  try {
    const dataUrl = await compressImage(file);
    const r = await api('/api/upload', { method: 'POST', body: JSON.stringify({ data: dataUrl, mime: 'image/jpeg' }) });
    state.pendingImages.push({ path: r.path, preview: dataUrl });
    state.pendingImage = state.pendingImages[0];
    renderImgPreview();
  } catch (e) {
    toast(e.message);
  }
}

async function sendMessage(override = null) {
  const input = $('#input');
  const text = override ? String(override.text ?? '') : input.value.trim();
  const imgs = override ? [] : [...state.pendingImages];
  const img = imgs[0] || null;
  const audio = override?.audio || null;
  const sticker = override?.sticker || null;
  const quote = state.quote;
  if ((!text && !img && !audio && !sticker) || !state.current || state.sending) return;

  const ch = state.current;
  state.sending = true;
  $('#btnSend').disabled = true;
  input.value = '';
  input.style.height = '40px';

  // 先本地插入，界面立刻有反馈；服务端也会存一条同样的
  const now = Date.now();
  const box = $('#messages');
  const localMsg = {
    id: -1,
    characterId: ch.id,
    role: 'user',
    content: text,
    createdAt: now,
    emotion: '',
    tokens: 0,
    imagePath: img?.path || '',
    images: imgs.map((x) => x.path),
    audioPath: audio?.path || '',
    audioSeconds: audio?.seconds || 0,
    stickerFile: sticker?.file || '',
    quoteText: quote?.text || '',
  };
  state.messages.push(localMsg);
  box.insertAdjacentHTML('beforeend', messageRow(localMsg, ch));
  if (!override) {
    state.pendingImages = [];
    state.pendingImage = null;
    state.quote = null;
    renderImgPreview();
    renderQuotePreview();
  }
  alignMessages();
  scrollBottom();

  const typing = showTyping();
  let acc = '';
  let firstDelta = false;

  try {
    const res = await fetch(`/api/characters/${ch.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        imagePath: img?.path || '',
        imagePaths: imgs.slice(1).map((x) => x.path),
        audioPath: audio?.path || '',
        audioSeconds: audio?.seconds || 0,
        stickerFile: sticker?.file || '',
        quote: quote?.text || '',
      }),
    });
    if (!res.ok || !res.body) {
      const err = await res.text();
      throw new Error(err.slice(0, 200) || '请求失败');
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
          if (!firstDelta) {
            firstDelta = true;
            typing.remove();
          }
          acc += msg.text;
          renderStream(acc);
        } else if (msg.type === 'error') {
          throw new Error(msg.message);
        } else if (msg.type === 'done') {
          const r = msg.result;
          $('#streamGroup')?.remove();
          // 用库里真实数据重绘尾部，保证界面和数据库完全一致
          await reloadTail(ch.id);
          if (r?.recalled?.length) {
            const note = document.createElement('div');
            note.className = 'recall-note';
            note.textContent = `想起了：${r.recalled[0]}`;
            note.title = r.recalled.join('\n');
            $('#messages').appendChild(note);
            scrollBottom();
          }
        }
      }
    }
  } catch (e) {
    typing.remove();
    $('#streamGroup')?.remove();
    $('#messages').insertAdjacentHTML(
      'beforeend',
      `<div class="row"><div class="bubble-wrap"><div class="bubble error">${esc(e.message)}</div></div></div>`,
    );
  } finally {
    state.sending = false;
    $('#btnSend').disabled = false;
    scrollBottom();
    // 列表预览要更新
    const s = await api('/api/state');
    state.chars = s.characters;
    state.features = s.features || {};
    state.current = state.chars.find((c) => c.id === state.current?.id) || state.current;
    renderList();
    renderHeader();
    input.focus();
  }
}

async function reloadTail(id) {
  const all = await api(`/api/characters/${id}/messages`);
  state.messages = all;
  renderMessages();
}

// ==================== 录音 / 语音条 ====================

const rec = { active: false, recorder: null, chunks: [], startedAt: 0, timer: null, stream: null };

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('录音读不出来'));
    fr.readAsDataURL(blob);
  });
}

function setRecordingUI(on) {
  $('#btnRecord')?.classList.toggle('recording', on);
  $('#recHint').hidden = !on;
  $('#composerHint').hidden = on;
  if (rec.timer) {
    clearInterval(rec.timer);
    rec.timer = null;
  }
  if (on) {
    rec.timer = setInterval(() => {
      const el = $('#recTime');
      if (el) el.textContent = fmtDur((Date.now() - rec.startedAt) / 1000);
    }, 250);
  }
}

/** 点击式录音：点一下开始，再点一下结束并发送（比按住更好点，也不会误触） */
async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('当前环境不支持录音');
    return;
  }
  if (!state.current) {
    toast('先选一个好友');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast(`拿不到麦克风：${e.message}`);
    return;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const mime =
    candidates.find((m) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m)) || '';
  let recorder;
  try {
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    toast(`录音起不来：${e.message}`);
    return;
  }
  rec.recorder = recorder;
  rec.stream = stream;
  rec.chunks = [];
  rec.startedAt = Date.now();
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) rec.chunks.push(e.data);
  };
  recorder.onerror = () => {
    toast('录音出错了');
    rec.active = false;
    setRecordingUI(false);
  };
  recorder.onstop = () => void finishRecording();
  recorder.start();
  rec.active = true;
  setRecordingUI(true);
}

function stopRecording() {
  if (!rec.active || !rec.recorder) return;
  rec.active = false;
  setRecordingUI(false);
  try {
    rec.recorder.stop();
  } catch {
    /* 已经停了 */
  }
}

async function finishRecording() {
  const mime = rec.recorder?.mimeType || 'audio/webm';
  const blob = new Blob(rec.chunks, { type: mime });
  const duration = Math.max(1, Math.round((Date.now() - rec.startedAt) / 1000));
  rec.stream?.getTracks().forEach((t) => t.stop());
  rec.recorder = null;
  rec.stream = null;
  rec.chunks = [];
  if (!blob.size) {
    toast('没录到声音');
    return;
  }
  toast('正在转写…');
  let r;
  try {
    const data = await blobToDataUrl(blob);
    r = await api('/api/speech/transcribe', {
      method: 'POST',
      body: JSON.stringify({ data, mime: blob.type || mime, duration }),
    });
  } catch (e) {
    toast(e.message);
    return;
  }
  if (r.error) toast(`${r.error}（语音条照发）`);
  await sendMessage({ text: r.text || '', audio: { path: r.path, seconds: r.duration || duration } });
}

// ==================== 增量轮询：主动消息 / 动态 / 评论回复 ====================

/** 每 4 秒问一次后端有没有新东西；生成中不打断，服务没起就静默等下一轮 */
async function pulse() {
  if (state.sending) return;
  try {
    const r = await api(`/api/pulse?since=${state.pulseId}`);
    if (!state.pulseReady) {
      state.pulseId = r.maxMessageId;
      state.pulseMomentAt = r.latestMomentAt;
      state.pulseCommentId = r.maxCommentId;
      state.pulseReady = true;
      return;
    }
    if (r.newMessages?.length) {
      state.pulseId = r.maxMessageId;
      const incoming = r.newMessages.filter((m) => m.role === 'assistant');
      if (incoming.length) {
        await refreshState();
        const currentId = state.current?.id;
        if (currentId && incoming.some((m) => m.characterId === currentId)) {
          await reloadTail(currentId);
          // 窗口收在托盘里就别算已读，否则托盘上的未读数永远是 0
          if (!document.hidden) void api(`/api/characters/${currentId}/read`, { method: 'POST' }).catch(() => {});
          try {
            state.chars = (await api('/api/state')).characters;
            renderList();
          } catch {
            /* 下一轮再刷 */
          }
        }
        for (const m of incoming.filter((x) => x.proactive)) {
          if (m.characterId !== currentId || document.hidden) {
            toast(`${m.characterName || '她'}：${m.content}`);
          }
        }
      }
    } else if (r.maxMessageId < state.pulseId) {
      state.pulseId = r.maxMessageId; // 清过聊天记录，游标回退
    }
    if (r.latestMomentAt !== state.pulseMomentAt) {
      state.pulseMomentAt = r.latestMomentAt;
      if (state.view === 'moments') await loadMoments(false);
    }
    if (r.maxCommentId !== state.pulseCommentId) {
      state.pulseCommentId = r.maxCommentId;
      if (state.view === 'moments') {
        $$('.moment-comments[open]').forEach((d) => void refreshMomentComments(Number(d.dataset.cid)));
      }
    }
  } catch {
    /* 服务重启 / 断网：静默，下一轮再试 */
  }
}

// ==================== 弹层脚手架 ====================

function openModal(html) {
  $('#modal').innerHTML = html;
  $('#modalRoot').hidden = false;
  $('#modalMask').onclick = closeModal;
  return $('#modal');
}

function closeModal() {
  $('#modalRoot').hidden = true;
  $('#modal').innerHTML = '';
}

$$('.modal-root').forEach((n) => n.addEventListener('click', (e) => e.stopPropagation()));

// ==================== 创建角色 ====================

function openCreate() {
  const m = openModal(`
    <div class="modal-head">
      <h3>创建角色</h3>
      <button class="icon-btn" data-close>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
    <div class="modal-body">
      <div class="field">
        <label>想要谁</label>
        <textarea id="desc" rows="3" placeholder="说一个角色就行：雷电将军、《葬送的芙莉莲》的芙莉莲、或者「有点毒舌但心很软的医学生学姐」"></textarea>
        <div class="hint">提到作品里的角色会按原作设定还原她的身份和口癖；没说到的细节会自己补。生成后存进人设库，QQ 那边也能直接用。</div>
      </div>
      <div class="field">
        <label>名字（可留空）</label>
        <input id="name" type="text" placeholder="留空就用她自己的名字" />
      </div>
    </div>
    <div class="modal-foot">
      <button class="ghost" data-close>取消</button>
      <button class="primary" id="btnGen">生成人设</button>
    </div>
  `);

  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  $('#desc').focus();

  $('#btnGen').onclick = async () => {
    const description = $('#desc').value.trim();
    const name = $('#name').value.trim();
    if (!description) return toast('先描述一下你想要的角色');

    openModal(`
      <div class="modal-head"><h3>正在构思</h3></div>
      <div class="modal-body">
        <div class="gen-loading">
          <div class="dots"><i></i><i></i><i></i></div>
          正在写她的人设、说话方式和第一句话…
          <div class="hint" style="margin-top:10px;color:var(--text-3);font-size:11.5px">通常 5-15 秒</div>
        </div>
      </div>
    `);

    try {
      const r = await api('/api/characters/generate', { method: 'POST', body: JSON.stringify({ description, name }) });
      openDraftEditor(r.draft, r);
    } catch (e) {
      openCreate();
      toast(e.message);
    }
  };
}

/** 人设卡片：生成结果 / 编辑人设 共用 */
function openDraftEditor(draft, meta = {}, existing = null) {
  const c = existing || draft;
  const initial = [...(c.name || '?')][0] || '?';
  const color = c.avatarColor || draft.color || '#e9ebef';
  const fg = pickFg(color);

  const m = openModal(`
    <div class="modal-head">
      <h3>${existing ? '编辑人设' : '她就长这样'}</h3>
      <button class="icon-btn" data-close>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
    <div class="modal-body">
      <div class="draft-head">
        <div class="avatar" id="draftAvatar" style="background:${esc(color)};color:${esc(fg)}">${esc(existing?.initial || initial)}</div>
        <div class="meta">
          <div class="n">${esc(existing ? c.name : '不满意就改，改完才算数')}</div>
          <div class="s">名字和「怎么说话」这两项最影响像不像，其他可以后面再调。</div>
        </div>
      </div>

      <div class="field">
        <label>名字 · 头像</label>
        <div style="display:flex;gap:8px">
          <input id="f_name" type="text" value="${esc(c.name)}" style="flex:1" />
          <input id="f_emoji" type="text" value="${esc(existing ? (existing.avatarType === 'emoji' ? existing.avatarValue : '') : (draft.emoji || ''))}" maxlength="4" placeholder="🙂" style="width:64px;text-align:center;font-size:16px" />
        </div>
        <div class="hint">左边名字，右边一个 emoji 当头像。</div>
      </div>
      <div class="field"><label>签名</label><input id="f_signature" type="text" value="${esc(c.signature)}" /></div>

      <div class="field">
        <label>身份 · 年龄</label>
        <div style="display:flex;gap:8px">
          <input id="f_identity" type="text" value="${esc(c.identity)}" placeholder="如 医学生" style="flex:2" />
          <input id="f_age" type="text" value="${esc(c.age)}" placeholder="如 23" style="flex:1" />
        </div>
      </div>

      <div class="field">
        <label>性格关键词（逗号分隔）</label>
        <input id="f_traits" type="text" value="${esc((c.traits || []).join('，'))}" />
      </div>

      <div class="field">
        <label>怎么说话</label>
        <textarea id="f_style" rows="3">${esc(c.speakingStyle)}</textarea>
        <div class="hint">写具体的：句长、口头禅、怎么称呼你、用不用颜文字。</div>
      </div>

      <div class="field"><label>背景</label><textarea id="f_background" rows="2">${esc(c.background)}</textarea></div>

      <div class="field">
        <label>和你的关系 · 她怎么称呼你</label>
        <div style="display:flex;gap:8px">
          <input id="f_relation" type="text" value="${esc(c.relation)}" placeholder="如 同一个实验室的学姐" style="flex:2" />
          <input id="f_callMe" type="text" value="${esc(c.callMe)}" placeholder="如 学弟" style="flex:1" />
        </div>
      </div>

      <div class="field">
        <label>她的第一句话</label>
        <textarea id="f_opening" rows="2">${esc(c.opening)}</textarea>
        <div class="hint">加上好友后她会先说这句。留空就等你自己开口。</div>
      </div>

      ${existing?.rawSystemPrompt
        ? `<div class="field">
            <label>设定全文</label>
            <textarea id="f_raw" rows="9" style="font-size:12px;line-height:1.7">${esc(existing.rawSystemPrompt)}</textarea>
            <div class="hint">这是她每轮对话真正收到的设定。改这里只影响 App 内的她；想让 QQ 那边也变，得改 config/personas 里的 YAML。</div>
          </div>`
        : ''}

      <div class="field">
        <label>头像</label>
        <div style="display:flex;gap:8px;align-items:center">
          <select id="f_avatarType" style="flex:1">
            <option value="auto">自动生成首字头像</option>
            ${meta.willUseAiAvatar || state.avatarReady ? '<option value="ai">用 AI 画一张</option>' : ''}
            <option value="url">用图片地址</option>
          </select>
          <input id="f_avatarValue" type="text" placeholder="图片地址（选上一项才用）" style="flex:1.4" />
        </div>
      </div>

      <div class="field">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;color:var(--text)">
          <input type="checkbox" id="f_shareQQ" ${existing ? (existing.shareQqMemory ? 'checked' : '') : 'checked'} style="width:auto;margin:0" />
          <span>让她知道 QQ 那边的你</span>
        </label>
        <div class="hint">只读。关掉之后她对你一无所知，从零开始认识你。</div>
      </div>
    </div>
    <div class="modal-foot">
      ${existing ? '<button class="ghost danger" id="btnDelete" style="margin-right:auto">删除好友</button>' : ''}
      <button class="ghost" data-close>取消</button>
      <button class="primary" id="btnSave">${existing ? '保存' : '存进人设库'}</button>
    </div>
  `);

  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  if (existing) $('#btnDelete').onclick = () => confirmDelete(existing);

  $('#btnSave').onclick = async () => {
    const emoji = $('#f_emoji').value.trim();
    const payload = {
      id: existing ? existing.sourcePersonaId : (draft.id || ''),
      emoji,
      name: $('#f_name').value.trim(),
      signature: $('#f_signature').value.trim(),
      identity: $('#f_identity').value.trim(),
      age: $('#f_age').value.trim(),
      traits: $('#f_traits').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      speakingStyle: $('#f_style').value.trim(),
      background: $('#f_background').value.trim(),
      relation: $('#f_relation').value.trim(),
      callMe: $('#f_callMe').value.trim(),
      taboo: existing?.taboo ?? draft.taboo ?? '',
      opening: $('#f_opening').value.trim(),
      temperature: existing?.temperature ?? draft.temperature ?? 0.85,
      rawSystemPrompt: $('#f_raw') ? $('#f_raw').value : (existing?.rawSystemPrompt ?? ''),
      shareQqMemory: $('#f_shareQQ').checked,
      examples: existing?.examples ?? draft.examples ?? [],
    };
    if (!payload.name) return toast('名字不能空着');

    // 头像优先级：自己填的图片地址 > AI 画 > emoji > 首字
    const wantType = $('#f_avatarType').value;
    const wantUrl = $('#f_avatarValue').value.trim();
    if (wantType === 'url' && wantUrl) {
      payload.avatarType = 'url';
      payload.avatarValue = wantUrl;
    } else if (wantType === 'ai') {
      payload.avatarType = 'auto';
      payload.avatarValue = '';
    } else if (emoji) {
      payload.avatarType = 'emoji';
      payload.avatarValue = emoji;
    } else {
      payload.avatarType = 'auto';
      payload.avatarValue = '';
    }

    try {
      let saved;
      if (existing) {
        saved = await api(`/api/characters/${existing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } else {
        // 新建时同时写进 config/personas，QQ 那边也能用
        saved = await api('/api/personas/create', { method: 'POST', body: JSON.stringify(payload) });
      }
      closeModal();
      await refreshState();
      await openCharacter(saved.id);
      if (!existing) toast('已存进人设库，也加进好友了');

      if (wantType === 'ai') {
        toast('正在画头像，画好会自动换上');
        api(`/api/characters/${saved.id}/avatar`, { method: 'POST', body: JSON.stringify({}) })
          .then(async (r) => {
            if (r.warning) toast(r.warning);
            await refreshState();
            if (state.current?.id === saved.id) {
              state.current = state.chars.find((c) => c.id === saved.id);
              renderHeader();
              renderList();
            }
          })
          .catch(() => toast('头像没画成，先用首字顶着'));
      }
    } catch (e) {
      toast(e.message);
    }
  };
}

// ==================== 更多菜单 ====================

function openMenu(anchor, ch) {
  document.querySelector('.menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.innerHTML = `
    <button data-act="edit">编辑人设</button>
    <button data-act="prompt">查看此刻的设定</button>
    <button data-act="memories">她的记忆</button>
    <button data-act="pin">${ch.pinned ? '取消置顶' : '置顶会话'}</button>
    <hr />
    <button data-act="clear-chat" class="danger">清空聊天记录</button>
    <button data-act="delete" class="danger">删除好友</button>
  `;
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const top = Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 10);
  const left = Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 10);
  menu.style.top = `${Math.max(8, top)}px`;
  menu.style.left = `${Math.max(8, left)}px`;

  const close = () => menu.remove();
  setTimeout(() => document.addEventListener('click', close, { once: true }), 0);

  menu.onclick = async (e) => {
    const act = e.target.closest('button')?.dataset.act;
    if (!act) return;
    close();
    if (act === 'edit') openDraftEditor(ch, {}, ch);
    if (act === 'prompt') showPrompt(ch);
    if (act === 'memories') showMemories(ch);
    if (act === 'pin') {
      await api(`/api/characters/${ch.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: !ch.pinned }) });
      await refreshState();
    }
    if (act === 'clear-chat') {
      if (!confirm(`清空和「${ch.name}」的所有聊天记录？记忆不会删。`)) return;
      await api(`/api/characters/${ch.id}/clear-messages`, { method: 'POST' });
      state.messages = [];
      renderMessages();
      await refreshState();
      toast('聊天记录已清空');
    }
    if (act === 'delete') confirmDelete(ch);
  };
}

async function confirmDelete(ch) {
  if (!confirm(`删除「${ch.name}」？聊天记录和记忆都会一起删掉，不能恢复。`)) return;
  await api(`/api/characters/${ch.id}`, { method: 'DELETE' });
  closeModal();
  if (state.current?.id === ch.id) {
    state.current = null;
    state.messages = [];
    $('#chatBody').hidden = true;
    $('#emptyState').hidden = false;
  }
  await refreshState();
  toast('已删除');
}

async function showPrompt(ch) {
  const r = await api(`/api/characters/${ch.id}/preview`);
  const m = openModal(`
    <div class="modal-head">
      <h3>她此刻收到的设定</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body"><div class="gen-loading" style="padding:20px 0">读取中…</div></div>
  `);
  m.querySelector('[data-close]').onclick = closeModal;
  m.querySelector('.modal-body').innerHTML = `<pre class="prompt-box">${esc(r.prompt)}</pre>
    <div class="hint" style="font-size:11px;color:var(--text-3);margin:10px 0 16px;line-height:1.6">
      这是每轮对话真正发出去的 system prompt。她不记得你说过的事时，先看这里缺了什么。
    </div>`;
}

async function showMemories(ch) {
  const list = await api(`/api/characters/${ch.id}/memories`);
  const m = openModal(`
    <div class="modal-head">
      <h3>她记得关于你的事</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      ${list.length
        ? list.map((x) => `<div class="import-item" style="cursor:default"><div style="flex:1"><div class="t">${esc(x.content)}</div><div class="d">${esc(x.keywords || '')}</div></div><button class="ghost" data-del="${x.id}" style="height:28px;padding:0 10px">忘掉</button></div>`).join('')
        : '<div class="gen-loading">还没有攒下什么。多聊几次，她会自己记。</div>'}
    </div>
    <div class="modal-foot">
      <button class="ghost danger" id="clearMem" style="margin-right:auto">全部忘掉</button>
      <button class="ghost" id="btnOpenSum">对话摘要</button>
      <button class="primary" data-close>好</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    await api(`/api/memories/${b.dataset.del}`, { method: 'DELETE' });
    b.closest('.import-item').remove();
  }));
  $('#btnOpenSum').onclick = () => {
    closeModal();
    void showSummaries(ch);
  };
  $('#clearMem').onclick = async () => {
    if (!confirm('让她忘掉关于你的所有事？')) return;
    await api(`/api/characters/${ch.id}/clear-memories`, { method: 'POST' });
    closeModal();
    toast('她全忘了');
  };
}

// ==================== 贴纸 / 引用 / 情绪 / 摘要 / 看板 / 模型 ====================

function setQuote(mid, text) {
  state.quote = { id: mid, text: String(text || '').slice(0, 120) };
  renderQuotePreview();
  $('#input').focus();
}

async function openStickerPicker() {
  if (!state.current) {
    toast('先选一个好友');
    return;
  }
  let r;
  try {
    r = await api('/api/stickers');
  } catch (e) {
    toast(e.message);
    return;
  }
  state.stickers = r.views || [];
  if (!state.stickers.length) {
    toast('贴纸库是空的');
    return;
  }
  let selected = null;
  const m = openModal(`
    <div class="modal-head">
      <h3>表情包 · ${r.count} 张</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      <div class="sticker-grid">${state.stickers
        .map(
          (v) =>
            `<div class="sticker-item" data-file="${esc(v.file)}" title="${esc(v.useWhen || v.desc)}"><img src="${esc(v.url)}" alt="" /><div class="cap">${esc(v.desc)}</div></div>`,
        )
        .join('')}</div>
      <div class="hint" style="margin-top:12px">选一张再点下面的按钮。她也会按情绪自己补一张；素材与清单在 <code>web/companion/stickers/</code>，改 manifest 最多半分钟生效。</div>
    </div>
    <div class="modal-foot">
      <button class="ghost" id="stickerOnly">只贴图（不生成回复）</button>
      <button class="primary" id="stickerSend">贴图并说话</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  m.querySelectorAll('.sticker-item').forEach((el) => {
    el.onclick = () => {
      m.querySelectorAll('.sticker-item').forEach((x) => (x.style.borderColor = ''));
      el.style.borderColor = 'var(--blue)';
      selected = state.stickers.find((v) => v.file === el.dataset.file) || null;
    };
  });
  $('#stickerSend').onclick = () => {
    if (!selected) return toast('先选一张');
    closeModal();
    void sendMessage({ text: '', sticker: selected });
  };
  $('#stickerOnly').onclick = async () => {
    if (!selected) return toast('先选一张');
    const id = state.current.id;
    try {
      await api(`/api/characters/${id}/sticker`, { method: 'POST', body: JSON.stringify({ file: selected.file }) });
      closeModal();
      await reloadTail(id);
      toast('贴图已发送');
    } catch (e) {
      toast(e.message);
    }
  };
}

async function showEmotion(ch) {
  let r;
  try {
    r = await api(`/api/emotion/${ch.id}`);
  } catch (e) {
    toast(e.message);
    return;
  }
  const s = r.state;
  const m = openModal(`
    <div class="modal-head">
      <h3>对话氛围 · ${esc(ch.name)}</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      ${s
        ? `<div class="stat-grid">
            <div class="stat-card"><div class="k">当前情绪</div><div class="v" style="font-size:18px;color:${esc(s.color || '#333')}">${esc(s.label)}</div><div class="sub">强度 ${Number(s.intensity).toFixed(2)} · 采样 ${s.samples} 次</div></div>
            <div class="stat-card"><div class="k">效价</div><div class="v">${Number(s.valence).toFixed(2)}</div><div class="sub">负面 → 正面</div></div>
            <div class="stat-card"><div class="k">唤醒</div><div class="v">${Number(s.arousal).toFixed(2)}</div><div class="sub">平静 → 激动</div></div>
            <div class="stat-card"><div class="k">支配</div><div class="v">${Number(s.dominance).toFixed(2)}</div><div class="sub">被动 → 掌控</div></div>
          </div>`
        : '<div class="gen-loading">还没有情绪记录，聊两句就有了。</div>'}
      <div class="panel">
        <h4>最近 ${r.history.length} 次情绪强度</h4>
        ${r.history.length
          ? `<div class="emotion-chart">${r.history
              .slice(-36)
              .map(
                (p) =>
                  `<i style="height:${Math.max(6, Number(p.intensity) * 100)}%;background:${esc(emoColor(p.label))}" title="${esc(p.label)} · ${Number(p.intensity).toFixed(2)}"></i>`,
              )
              .join('')}</div>`
          : '<div class="hint">暂无数据</div>'}
        <div class="desc">规则分析零延迟、本轮就生效，模型精修异步写进曲线。情绪只调语气与配图，不改主动发消息的闸门（照原项目的设计）。</div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="ghost danger" id="clearEmoBtn" style="margin-right:auto">清空记录</button>
      <button class="primary" data-close>好</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  $('#clearEmoBtn').onclick = async () => {
    await api(`/api/emotion/${ch.id}`, { method: 'DELETE' });
    closeModal();
    toast('情绪记录已清空');
  };
}

async function showSummaries(ch) {
  let r;
  try {
    r = await api(`/api/summaries/${ch.id}`);
  } catch (e) {
    toast(e.message);
    return;
  }
  const m = openModal(`
    <div class="modal-head">
      <h3>更早之前聊过的 · ${esc(ch.name)}</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      <div class="hint" style="margin-bottom:12px">长对话会把旧消息压成要点，聊再久也不会突然忘掉前面说过什么。L2/L3 由多条 L1 合并而来；标注「生效中」的最多 3 条会进入每轮设定。</div>
      ${r.summaries.length
        ? r.summaries
            .map(
              (s) =>
                `<div class="summary-item">${esc(s.content)}<div class="meta">L${s.level} · ${s.msgCount} 条消息 · ${esc(new Date(s.createdAt).toLocaleString('zh-CN'))} ${r.activeIds.includes(s.id) ? '· 生效中' : ''}<button class="ghost" data-delsum="${s.id}" style="height:22px;padding:0 8px;margin-left:8px">删</button></div></div>`,
            )
            .join('')
        : '<div class="gen-loading">还没有摘要。聊久一点，或点「立即整理」。</div>'}
    </div>
    <div class="modal-foot">
      <button class="ghost danger" id="clearSumBtn" style="margin-right:auto">全部清除</button>
      <button class="ghost" id="sumNowBtn">立即整理</button>
      <button class="primary" data-close>好</button>
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  m.querySelectorAll('[data-delsum]').forEach((b) => {
    b.onclick = async () => {
      await api(`/api/summaries/${b.dataset.delsum}`, { method: 'DELETE' });
      b.closest('.summary-item')?.remove();
    };
  });
  $('#sumNowBtn').onclick = async () => {
    const btn = $('#sumNowBtn');
    btn.disabled = true;
    btn.textContent = '整理中…';
    try {
      const x = await api(`/api/characters/${ch.id}/summarize`, { method: 'POST' });
      toast(x.triggered ? `已整理 ${x.msgCount} 条消息` : `暂时不用整理：${x.reason || '新消息不够'}`);
      closeModal();
      showSummaries(ch);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
      btn.textContent = '立即整理';
    }
  };
  $('#clearSumBtn').onclick = async () => {
    if (!confirm('清掉这个角色的全部对话摘要？聊天记录本身不会删。')) return;
    await api(`/api/characters/${ch.id}/clear-summaries`, { method: 'POST' });
    closeModal();
    toast('摘要已清除');
  };
}

async function loadDashboard() {
  const box = $('#dashBody');
  if (!box) return;
  box.innerHTML = '<div class="gen-loading">读取中…</div>';
  try {
    const [u, h] = await Promise.all([api('/api/usage'), api('/api/health')]);
    state.usage = u;
    state.health = h;
    const money = (n) => `${u.currency} ${Number(n || 0).toFixed(4)}`;
    const pct = (n) => Math.max(2, Math.min(100, Number(n || 0) * 100));
    const lvlMap = { ok: '正常', warn: '接近预算', over: '超预算', unset: '未设预算' };
    const colorMap = { ok: '#52b788', warn: '#f5a623', over: '#e5484d', unset: '#8c96a3' };
    const lvl = lvlMap[u.budget.level] || '—';
    const lc = colorMap[u.budget.level] || '#8c96a3';
    const maxDay = Math.max(1, ...u.days.map((d) => d.calls));
    const bars = (rows, labelOf, valueOf, max) =>
      rows.length
        ? rows
            .slice(0, 8)
            .map(
              (x) =>
                `<div class="bar-row"><div class="lbl" title="${esc(labelOf(x))}">${esc(labelOf(x))}</div><div class="bar"><i style="width:${Math.max(3, (valueOf(x) / max) * 100)}%"></i></div><div class="n">${valueOf(x)}</div></div>`,
            )
            .join('')
        : '<div class="hint">还没有调用记录</div>';
    box.innerHTML = `
      <div class="stat-grid">
        <div class="stat-card"><div class="k">今日调用</div><div class="v">${u.today.calls}</div><div class="sub">${u.today.promptTokens + u.today.completionTokens} tokens${u.spike ? ' · 明显高于近期均值' : ''}</div></div>
        <div class="stat-card"><div class="k">今日估算花费</div><div class="v">${money(u.today.cost)}</div><div class="sub">本月 ${money(u.month.cost)}</div></div>
        <div class="stat-card"><div class="k">累计调用</div><div class="v">${u.total.calls}</div><div class="sub">${u.total.promptTokens + u.total.completionTokens} tokens</div></div>
        <div class="stat-card"><div class="k">健康评分</div><div class="v" style="color:${h.level === 'good' ? '#52b788' : h.level === 'fair' ? '#f5a623' : '#e5484d'}">${h.score}</div><div class="sub">${esc(h.summary)} · 24h 失败 ${u.failures24h} 次</div></div>
      </div>
      <div class="panel">
        <h4>预算</h4>
        <div class="desc">单价与预算来自 <code>config/companion-usage.json</code>，只统计这个应用，和 QQ 的账本互不相干。</div>
        <div class="bar-row"><div class="lbl">今日 / 每日 ${u.budget.daily}</div><div class="bar"><i style="width:${pct(u.budget.todayRatio)}%;background:${lc}"></i></div><div class="n">${money(u.budget.todayCost)}</div></div>
        <div class="bar-row"><div class="lbl">本月 / 每月 ${u.budget.monthly}</div><div class="bar"><i style="width:${pct(u.budget.monthRatio)}%;background:${lc}"></i></div><div class="n">${money(u.budget.monthCost)}</div></div>
        <div class="hint">状态：<b style="color:${lc}">${lvl}</b>${u.spike ? ' · 今日调用量是近 7 日均值的 2.5 倍以上' : ''}</div>
      </div>
      <div class="panel">
        <h4>近 14 天调用</h4>
        <div class="trend">${u.days.map((d) => `<div title="${esc(d.date)} · ${d.calls} 次"><i style="height:${Math.max(3, (d.calls / maxDay) * 100)}%"></i></div>`).join('')}</div>
        <div class="trend-labels">${u.days.map((d, i) => `<span>${i % 3 === 0 ? esc(d.date.slice(5)) : ''}</span>`).join('')}</div>
      </div>
      <div class="panel"><h4>按模型（近 7 天）</h4>${bars(u.byModel, (x) => `${x.provider}/${x.model}`, (x) => x.calls, Math.max(1, ...u.byModel.map((x) => x.calls)))}</div>
      <div class="panel"><h4>按环节（近 7 天）</h4>${bars(u.byPurpose, (x) => x.label, (x) => x.calls, Math.max(1, ...u.byPurpose.map((x) => x.calls)))}</div>
      <div class="panel">
        <h4>服务健康 · ${esc(h.summary)}</h4>
        ${h.checks
          .map(
            (ck) =>
              `<div class="health-check"><i class="dot" style="background:${ck.score >= 85 ? '#52b788' : ck.score >= 65 ? '#f5a623' : '#e5484d'}"></i><span class="lbl">${esc(ck.label)}</span><span class="detail" title="${esc(ck.detail)}">${esc(ck.detail)}</span><span class="score">${ck.score}</span></div>`,
          )
          .join('')}
      </div>`;
  } catch (e) {
    box.innerHTML = `<div class="gen-loading">读取失败：${esc(e.message)}</div>`;
  }
}

async function loadModels() {
  const box = $('#modelsBody');
  if (!box) return;
  box.innerHTML = '<div class="gen-loading">读取中…</div>';
  try {
    const [d, pv] = await Promise.all([api('/api/models'), api('/api/providers').catch(() => ({ items: [] }))]);
    state.modelsData = d;
    const allModels = [...new Set(d.providers.flatMap((p) => p.models.map((m) => m.id)))].filter(Boolean);
    const provOpts = (sel) =>
      ['<option value="">跟随默认</option>']
        .concat(
          d.providers.map(
            (p) => `<option value="${esc(p.key)}" ${sel === p.key ? 'selected' : ''}>${esc(p.displayName)}${p.hasKey ? '' : '（未配 Key）'}</option>`,
          ),
        )
        .join('');
    const cfgRole = (k) => d.config.roles?.[k] || { provider: '', model: '' };
    const dl = (id) => `<datalist id="${id}">${allModels.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>`;
    box.innerHTML = `
      <div class="panel">
        <h4>服务商密钥</h4>
        <div class="desc">独立版第一次用先在这里填。Key 只写进本机的 config/providers.local.yaml，不会上传，保存后立即生效、不用重启。已经有 Key 的供应商留空表示不修改。</div>
        <div class="row">
          <select id="pvSel" style="max-width:190px">
            ${pv.items.map((p) => `<option value="${esc(p.key)}" data-base="${esc(p.baseURL)}" ${p.hasKey ? 'data-has="1"' : ''}>${esc(p.displayName)}${p.hasKey ? '（已配 Key）' : '（未配 Key）'}</option>`).join('')}
          </select>
          <input id="pvBase" style="flex:1.5;min-width:0" placeholder="baseURL（选供应商自动带出）" />
          <input id="pvKey" style="flex:1;min-width:0" type="password" autocomplete="off" placeholder="API Key" />
          <button class="primary" id="btnSaveKey">保存并测试</button>
        </div>
        <div class="hint" id="pvHint" style="margin-top:6px"></div>
      </div>
      <div class="panel">
        <h4>当前主对话模型</h4>
        <div class="desc">${esc(d.currentChat.provider || '未配置')} / ${esc(d.currentChat.model || '跟随默认')}。这里的配置只作用于 Companion（3082），保存后聊天立即生效；QQ 的 app.yaml、providers.yaml 一个字都不会动。</div>
      </div>
      ${d.roles
        .map(
          (r) => `<div class="models-role" data-role="${esc(r.key)}">
        <div class="top">
          <div><div class="name">${esc(r.label)}</div><div class="hint">${esc(r.hint)}</div></div>
          <div class="cur">当前 ${esc(r.current.provider || '—')} / ${esc(r.current.model || '默认')}</div>
        </div>
        <div class="row">
          <select data-mp="${esc(r.key)}">${provOpts(cfgRole(r.key).provider)}</select>
          <input data-mm="${esc(r.key)}" list="dl-${esc(r.key)}" placeholder="模型名，留空跟随默认" value="${esc(cfgRole(r.key).model)}" />
          ${dl(`dl-${r.key}`)}
        </div>
      </div>`,
        )
        .join('')}
      <div class="panel">
        <h4>默认供应商 / 模型</h4>
        <div class="row">
          <select id="mdProv">${provOpts(d.config.defaultProvider)}</select>
          <input id="mdModel" list="dl-default" placeholder="默认模型，留空跟随默认" value="${esc(d.config.defaultModel)}" />
          ${dl('dl-default')}
        </div>
      </div>
      <div class="models-foot">
        <button class="primary" id="btnSaveModels">保存并应用</button>
        <button class="ghost" id="btnTestModel">测试主对话模型</button>
        <span class="path">配置：${esc(d.path)}</span>
      </div>
      <div id="modelTestResult" style="margin-top:10px"></div>`;

    $('#btnSaveModels').onclick = async () => {
      const roles = {};
      $$('.models-role').forEach((el) => {
        const k = el.dataset.role;
        roles[k] = { provider: $(`[data-mp="${k}"]`).value, model: $(`[data-mm="${k}"]`).value.trim() };
      });
      try {
        const r = await api('/api/models', {
          method: 'PUT',
          body: JSON.stringify({ roles, defaultProvider: $('#mdProv').value, defaultModel: $('#mdModel').value.trim() }),
        });
        toast(`已应用：${r.currentChat.provider}/${r.currentChat.model || '默认'}`);
        await refreshState();
        await loadModels();
      } catch (e) {
        toast(e.message);
      }
    };
    $('#btnTestModel').onclick = async () => {
      const out = $('#modelTestResult');
      out.innerHTML = '<div class="hint">测试中…</div>';
      try {
        const r = await api('/api/models/test', {
          method: 'POST',
          body: JSON.stringify({ provider: $('[data-mp="chat"]').value, model: $('[data-mm="chat"]').value.trim() }),
        });
        out.innerHTML = r.ok
          ? `<div class="hint" style="color:#2f8b5b">连通：${esc(r.model)} · ${r.latencyMs}ms · 回复「${esc(r.preview)}」</div>`
          : `<div class="hint" style="color:var(--danger)">失败：${esc(r.error || '未知错误')}</div>`;
      } catch (e) {
        out.innerHTML = `<div class="hint" style="color:var(--danger)">${esc(e.message)}</div>`;
      }
    };

    // 服务商密钥：选谁就把地址带出来，填 Key 保存后立刻测一次连通
    const pvSel = $('#pvSel');
    if (pvSel) {
      const pvSync = () => {
        const o = pvSel.selectedOptions[0];
        $('#pvBase').value = o?.dataset.base || '';
        $('#pvKey').value = '';
        $('#pvHint').textContent = o?.dataset.has ? '这个供应商已经有 Key，留空表示不改。' : '填完点右边保存，会顺手测一次连通。';
      };
      pvSel.onchange = pvSync;
      pvSync();
      $('#btnSaveKey').onclick = async () => {
        const key = pvSel.value;
        const baseURL = $('#pvBase').value.trim();
        const apiKey = $('#pvKey').value.trim();
        if (!apiKey && !pvSel.selectedOptions[0]?.dataset.has) {
          $('#pvHint').textContent = '先填 API Key。';
          return;
        }
        const btn = $('#btnSaveKey');
        btn.disabled = true;
        $('#pvHint').textContent = '保存中…';
        try {
          // 空字符串要转成 undefined：后端把「没传」当成「不改」，把空串当成「清空」
          await api('/api/providers', {
            method: 'PUT',
            body: JSON.stringify({ key, baseURL, apiKey: apiKey || undefined }),
          });
          const r = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ provider: key }) }).catch((e) => ({ ok: false, error: e.message }));
          toast(r.ok ? `连通正常：${r.model} · ${r.latencyMs}ms` : `已保存，但没连上：${r.error || '未知错误'}`);
          await loadModels();
        } catch (e) {
          $('#pvHint').innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
          btn.disabled = false;
        }
      };
    }
  } catch (e) {
    box.innerHTML = `<div class="gen-loading">读取失败：${esc(e.message)}</div>`;
  }
}

// ==================== 设置 ====================

async function openSettings() {
  const s = await api('/api/settings');
  const qq = state.qq;
  const provOptions = ['<option value="">不启用</option>']
    .concat(state.providers.map((p) => `<option value="${esc(p.key)}" ${s.avatarProvider === p.key ? 'selected' : ''}>${esc(p.displayName || p.key)}</option>`))
    .join('');

  const m = openModal(`
    <div class="modal-head">
      <h3>设置</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      <div class="field">
        <label>她怎么称呼你</label>
        <input id="s_name" type="text" value="${esc(s.myName || '')}" placeholder="黄昏" />
        <div class="hint">角色自己设了称呼就以角色为准。</div>
      </div>
      <div class="field">
        <label>你的 QQ 号（用来读 QQ 那边的记忆）</label>
        <input id="s_qq" type="text" value="${esc(s.myQqId || '')}" />
        <div class="hint">只读。这里改了之后，她会重新认识你一次。</div>
      </div>

      <div class="field">
        <label>QQ 记忆同步状态</label>
        <div class="import-item" style="cursor:default">
          <div style="flex:1">
            <div class="t">${qq?.profile?.available ? `已读到 ${qq.profile.facts} 条关于你的事` : '暂时读不到'}</div>
            <div class="d">${qq?.profile?.available ? esc((qq.profile.sample || []).slice(0, 2).join(' · ').replace(/用户/g, '你')) : esc(qq?.health?.reason || '')}</div>
          </div>
          <button class="ghost" id="btnRefreshQQ" style="height:30px">刷新</button>
        </div>
      </div>

      <div class="field">
        <label>头像生成（可选）</label>
        <div style="display:flex;gap:8px">
          <select id="s_ap" style="flex:1">${provOptions}</select>
          <input id="s_am" type="text" value="${esc(s.avatarModel || '')}" placeholder="模型名，如 Qwen/Qwen-Image" style="flex:1.4" />
        </div>
        <div class="hint">留空就用首字头像。填了之后创建角色可以选「用 AI 画一张」。</div>
      </div>

      <div class="field">
        <label>聊天背景</label>
        <div style="display:flex;gap:8px">
          <select id="s_wallType" style="flex:1">
            <option value="" ${!s.wallpaperType ? 'selected' : ''}>默认（无背景）</option>
            <option value="image" ${s.wallpaperType === 'image' ? 'selected' : ''}>图片</option>
            <option value="video" ${s.wallpaperType === 'video' ? 'selected' : ''}>视频</option>
          </select>
          <button class="ghost" id="btnScanWall" style="flex:none">扫描壁纸引擎</button>
        </div>
        <input id="s_wallPath" type="text" value="${esc(s.wallpaperPath || '')}" placeholder="或直接粘贴本地图片 / 视频路径" style="margin-top:8px" />
        <div id="wallPicker"></div>
        <div class="hint">读 Wallpaper Engine 的创意工坊目录。视频类可以直接当动态背景；场景/网页类要靠壁纸引擎本体渲染，这里放不了。</div>
      </div>

      <div class="field">
        <label>聊天气泡</label>
        <select id="s_bubble">
          <option value="" ${!s.bubbleStyle ? 'selected' : ''}>经典（圆角带小尾巴）</option>
          <option value="round" ${s.bubbleStyle === 'round' ? 'selected' : ''}>圆润（去掉尾巴）</option>
          <option value="sharp" ${s.bubbleStyle === 'sharp' ? 'selected' : ''}>方正（接近直角）</option>
          <option value="outline" ${s.bubbleStyle === 'outline' ? 'selected' : ''}>描边（浅底细框）</option>
        </select>
      </div>

      <div class="field">
        <label>朗读语言</label>
        <select id="s_ttsLang">
          <option value="auto" ${(s.ttsLang || 'auto') === 'auto' ? 'selected' : ''}>跟随默认（voice-proxy.json）</option>
          <option value="ja" ${s.ttsLang === 'ja' ? 'selected' : ''}>日语</option>
          <option value="zh" ${s.ttsLang === 'zh' ? 'selected' : ''}>中文（不翻译）</option>
          <option value="en" ${s.ttsLang === 'en' ? 'selected' : ''}>英语</option>
          <option value="ko" ${s.ttsLang === 'ko' ? 'selected' : ''}>韩语</option>
        </select>
        <div class="hint">聊天文字始终是中文；只有朗读时先翻成目标语言再合成，跟 QQ 的 <code>voice-proxy.json</code> 一致。云端复刻音色不依赖本地 VoiceStudio；本机克隆音色需要 VoiceStudio 开着，没开且该角色有云端备份时才回落。翻译失败会直接读原文，不会卡住。</div>
      </div>

      <div class="field">
        <label>情绪感知</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text);cursor:pointer;white-space:nowrap;margin:0">
            <input type="checkbox" id="s_emotionOn" ${(s.emotionEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 开启
          </label>
          <select id="s_emotionMode" style="flex:1;min-width:132px">
            <option value="rule" ${(s.emotionMode || 'hybrid') === 'rule' ? 'selected' : ''}>仅规则（最快）</option>
            <option value="hybrid" ${(s.emotionMode || 'hybrid') === 'hybrid' ? 'selected' : ''}>混合（推荐）</option>
            <option value="llm" ${s.emotionMode === 'llm' ? 'selected' : ''}>每次都用模型</option>
          </select>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:var(--text-2);margin:0">平滑
            <input id="s_emotionSmooth" type="number" min="0.05" max="0.9" step="0.05" value="${esc(s.emotionSmoothing || '0.3')}" style="width:66px" />
          </label>
        </div>
        <div class="hint">规则分析零延迟、本轮就生效；混合模式只在没把握时才让模型精修。情绪会调语气、影响自动补表情，但不改主动发消息的闸门。点头像旁的彩色标记能看曲线。</div>
      </div>

      <div class="field">
        <label>长对话摘要</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text);cursor:pointer;white-space:nowrap;margin:0">
            <input type="checkbox" id="s_summaryOn" ${(s.summaryEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 自动整理
          </label>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:var(--text-2);margin:0">每
            <input id="s_summaryTrigger" type="number" min="8" max="120" value="${esc(s.summaryTriggerMessages || '24')}" style="width:66px" /> 条压一次
          </label>
          <button class="ghost" id="btnSummarizeNow" style="height:30px">立即整理</button>
        </div>
        <div class="hint">聊久了把旧消息压成要点，聊再久也不会突然忘掉前面说过什么。要点在「她记得关于你的事 → 对话摘要」里能看、能删。</div>
      </div>

      <div class="field">
        <label>贴纸与图片</label>
        <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;font-size:12px;color:var(--text-2)">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;margin:0"><input type="checkbox" id="s_stickerOn" ${(s.stickerEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 启用贴纸</label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;margin:0"><input type="checkbox" id="s_stickerAuto" ${(s.stickerAuto ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 按情绪自动补图</label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;margin:0"><input type="checkbox" id="s_visionDirect" ${s.visionDirect === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 原图直送多模态模型</label>
        </div>
        <div class="hint">贴纸素材在 <code>web/companion/stickers/</code>。「原图直送」需要主对话模型支持视觉，不支持时自动退回「先让视觉模型看图再转文字」。一次最多发 3 张图。</div>
      </div>

      <div class="field">
        <label>用量 / 健康 / 模型接入</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="ghost" id="btnOpenDash">打开用量与健康</button>
          <button class="ghost" id="btnOpenModels">打开模型接入</button>
        </div>
        <div class="hint">这两个是左侧导航栏里的独立页面，也可以随时从快捷方式 <code>?view=dashboard</code> / <code>?view=models</code> 直达。</div>
      </div>

      <div class="field">
        <label>让她主动找你</label>
        <div style="display:flex;gap:8px;align-items:center">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text);cursor:pointer;white-space:nowrap;margin:0">
            <input type="checkbox" id="s_proactiveOn" ${(s.proactiveEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 开启
          </label>
          <select id="s_proactiveLevel" style="flex:1">
            ${(state.proactive.levels || [])
              .map(
                (l) =>
                  `<option value="${esc(l.key)}" ${(s.proactiveLevel || 'normal') === l.key ? 'selected' : ''}>${esc(l.label)} · 每天 ${l.perDay} 条 · ${esc(l.activeFrom)}-${esc(l.activeTo)}</option>`,
              )
              .join('')}
          </select>
        </div>
        <div class="hint">后台每 30 秒判一次：太久没聊、不在深夜、你没在说话、上一条主动消息已被回过，她才会在当天随机挑的时刻发一条。不会连着自言自语。「桌面通知」只在窗口收进托盘、或者你正在别的程序里时才弹，点通知直接跳到她那个会话；关掉就彻底静音，消息照样进列表。</div>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center">
          <button class="ghost" id="btnProactiveNow">现在让她说一句</button>
          <button class="ghost" id="btnSpeechStatus">语音服务状态</button>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-2);cursor:pointer;margin:0">
            <input type="checkbox" id="s_autoMoment" ${(s.autoMomentEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 自动补动态
          </label>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-2);cursor:pointer;margin:0">
            <input type="checkbox" id="s_notifyOn" ${(s.notifyEnabled ?? '1') === '1' ? 'checked' : ''} style="width:auto;margin:0" /> 桌面通知
          </label>
        </div>
      </div>

      <div class="field">
        <label>从人设库添加</label>
        <button class="ghost" id="btnImport" style="width:100%">打开人设库</button>
        <div class="hint">config/personas 里已经调好的角色，加进来直接能聊。</div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="ghost" data-close>取消</button>
      <button class="primary" id="btnSaveSet">保存</button>
    </div>
  `);

  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  $('#btnRefreshQQ').onclick = async () => {
    const r = await api('/api/qq/refresh', { method: 'POST' });
    toast(r.available ? `读到 ${r.facts} 条记忆` : `还是读不到：${r.reason}`);
    await refreshState();
  };
  $('#btnSummarizeNow').onclick = async () => {
    if (!state.current) return toast('先打开一个会话');
    const btn = $('#btnSummarizeNow');
    btn.disabled = true;
    try {
      const r = await api(`/api/characters/${state.current.id}/summarize`, { method: 'POST' });
      toast(r.triggered ? `已整理 ${r.msgCount} 条消息` : `暂时不用整理：${r.reason || '新消息不够'}`);
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
    }
  };
  $('#btnOpenDash').onclick = () => {
    closeModal();
    setView('dashboard');
  };
  $('#btnOpenModels').onclick = () => {
    closeModal();
    setView('models');
  };
  $('#btnScanWall').onclick = async () => {
    const box = $('#wallPicker');
    box.innerHTML = '<div class="hint" style="margin-top:8px">扫描中…</div>';
    try {
      const r = await api('/api/wallpaper/scan');
      if (!r.items.length) {
        box.innerHTML = `<div class="hint" style="margin-top:8px">没找到壁纸。扫过这些位置：${esc(
          r.dirs.join('、') || '未发现 Steam 目录',
        )}</div>`;
        return;
      }
      const current = $('#s_wallPath').value.trim();
      box.innerHTML = `<div class="wall-grid">${r.items
        .map(
          (it) => `<div class="wall-item${it.playable ? '' : ' no'}${it.media === current ? ' on' : ''}"
             data-media="${esc(it.media)}" data-type="${it.type === 'video' ? 'video' : 'image'}" title="${esc(it.title)}">
          ${it.preview ? `<img src="/api/wallpaper/preview?path=${encodeURIComponent(it.preview)}" alt="" />` : ''}
          <div class="tag">${esc(it.title)}</div>
        </div>`,
        )
        .join('')}</div>
        <div class="hint" style="margin-top:6px">灰掉的是场景/网页类壁纸，要靠壁纸引擎本体渲染，这里放不了。</div>`;
      box.querySelectorAll('.wall-item:not(.no)').forEach((n) => {
        n.onclick = () => {
          box.querySelectorAll('.wall-item').forEach((x) => x.classList.remove('on'));
          n.classList.add('on');
          $('#s_wallType').value = n.dataset.type;
          $('#s_wallPath').value = n.dataset.media;
        };
      });
    } catch (e) {
      box.innerHTML = `<div class="hint" style="margin-top:8px">扫描失败：${esc(e.message)}</div>`;
    }
  };

  $('#btnImport').onclick = openLibrary;

  $('#btnProactiveNow').onclick = async () => {
    const btn = $('#btnProactiveNow');
    btn.disabled = true;
    btn.textContent = '她正在想…';
    try {
      const r = await api('/api/proactive/trigger', {
        method: 'POST',
        body: JSON.stringify({ characterId: state.current?.id || undefined }),
      });
      toast(r.sent?.[0] || r.skipped?.[0] || '没发出去');
      await pulse();
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '现在让她说一句';
    }
  };

  $('#btnSpeechStatus').onclick = async () => {
    let d;
    try {
      d = await api('/api/speech/status?force=1');
    } catch (e) {
      return toast(e.message);
    }
    const row = (k, c) => {
      const verdict = !c.configured
        ? '未配置'
        : c.reachable === false
          ? '不可用'
          : c.reachable === null
            ? '已配置（远程，未探活）'
            : '可用';
      return `<div class="profile-row"><div class="k">${k}</div><div class="v">${verdict} · ${esc(c.reason || c.endpoint || '')}</div></div>`;
    };
    const b = d.ttsBackend || {};
    const tr = b.translate || {};
    const lv = d.localVoices || {};
    const routes = d.ttsRoutes || [];
    const m = openModal(`
      <div class="modal-head">
        <h3>语音服务状态</h3>
        <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="modal-body">
        <div class="profile-fields" style="border-top:none;padding-top:4px;margin-top:0">
          ${row('朗读 TTS', d.tts)}
          ${row('识别 ASR', d.asr)}
          ${row('看图 Vision', d.vision)}
          <div class="profile-row"><div class="k">VoiceStudio</div><div class="v">${lv.reachable ? '可用' : '不可用'} · ${esc(lv.reason || lv.base || '')}</div></div>
          ${b.provider ? `<div class="profile-row"><div class="k">云端后端</div><div class="v">${esc(b.provider)} · ${esc(b.model)} · ${b.voiceCount} 个复刻音色</div></div>` : ''}
          ${b.provider ? `<div class="profile-row"><div class="k">朗读语言</div><div class="v">${tr.enabled ? `中文 → ${esc(tr.target)}（${esc(tr.model)} 翻译）` : '中文（翻译关闭）'} · 当前 ${esc(tr.lang || 'auto')}</div></div>` : ''}
          ${routes.map((r) => `<div class="profile-row"><div class="k">${esc(r.name)}</div><div class="v">${r.backend === 'local' ? '本机克隆' : '云端复刻'} · ${esc(r.label)} · ${r.ready ? '可用' : `不可用 — ${esc(r.reason)}`}</div></div>`).join('')}
        </div>
        <div class="hint" style="margin-top:10px;line-height:1.7">
          <b>朗读按角色分两条链路</b>：有云端复刻音色的角色走硅基流动 CosyVoice；本机克隆音色的角色直连
          VoiceStudio <code>:3900</code>，用你克隆出来的声音。<code>voice-proxy.json</code> 的
          <code>local.preferVoices</code> 里声明「本机优先」的角色，VoiceStudio 没开会回落到
          <b>它自己的</b>云端复刻音色，不会变成别人的声音。两条都不经过 QQ 的 <code>:3910</code> 代理，
          翻译由 Companion 自己做（聊天文字仍是中文）。
          云端可用性是真发一次合成验证的；本地链路会核对音色列表里确实有这个音色 id ——
          VoiceStudio 对未知音色会静默用默认声音，不核对就会「听起来像别人」。
          识别 ASR 是硅基流动 SenseVoice 云端。
        </div>
      </div>
      <div class="modal-foot"><button class="primary" data-close>好</button></div>
    `);
    m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  };

  $('#btnSaveSet').onclick = async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        myName: $('#s_name').value.trim(),
        myQqId: $('#s_qq').value.trim(),
        avatarProvider: $('#s_ap').value,
        avatarModel: $('#s_am').value.trim(),
        wallpaperType: $('#s_wallType').value,
        wallpaperPath: $('#s_wallPath').value.trim(),
        bubbleStyle: $('#s_bubble').value,
        ttsLang: $('#s_ttsLang').value,
        proactiveEnabled: $('#s_proactiveOn').checked ? '1' : '0',
        proactiveLevel: $('#s_proactiveLevel').value,
        autoMomentEnabled: $('#s_autoMoment').checked ? '1' : '0',
        notifyEnabled: $('#s_notifyOn').checked ? '1' : '0',
        emotionEnabled: $('#s_emotionOn').checked ? '1' : '0',
        emotionMode: $('#s_emotionMode').value,
        emotionSmoothing: $('#s_emotionSmooth').value,
        summaryEnabled: $('#s_summaryOn').checked ? '1' : '0',
        summaryTriggerMessages: $('#s_summaryTrigger').value,
        stickerEnabled: $('#s_stickerOn').checked ? '1' : '0',
        stickerAuto: $('#s_stickerAuto').checked ? '1' : '0',
        visionDirect: $('#s_visionDirect').checked ? '1' : '0',
      }),
    });
    closeModal();
    await refreshState();
    applyWallpaper();
    applyBubbleStyle();
    if (state.current) {
      state.current = state.chars.find((c) => c.id === state.current.id) || state.current;
      renderHeader();
    }
    toast('已保存');
  };
}

async function openLibrary() {
  const list = await api('/api/library');
  // 只统计"认真调过的"待添加，模板不主动推给用户
  const pending = list.filter((p) => !p.addedCharacterId && !p.isTemplate);
  const m = openModal(`
    <div class="modal-head">
      <h3>从人设库添加</h3>
      <button class="icon-btn" data-close><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="modal-body">
      <div style="font-size:12px;color:var(--text-3);margin:0 0 12px;line-height:1.6">
        config/personas 里已经调好的角色，加进来原样沿用她的语气，不会再被模型改写一遍。
      </div>
      ${list.length
        ? (() => {
            const picked = list.filter((p) => !p.isTemplate);
            const templates = list.filter((p) => p.isTemplate);
            const item = (p) => {
              const label = p.needsSync ? '需同步' : p.addedCharacterId ? '已添加' : p.isTemplate ? '模板' : '添加';
              const color = p.needsSync
                ? '#b26a00'
                : p.addedCharacterId || p.isTemplate
                  ? 'var(--text-3)'
                  : 'var(--blue-deep)';
              return `<div class="import-item${p.isTemplate ? ' dim' : ''}" data-pid="${esc(p.id)}"${p.addedCharacterId ? ` data-added="${esc(p.addedCharacterId)}"` : ''}${p.needsSync ? ' data-sync="1"' : ''}>
                <div class="avatar emoji" style="background-color:${esc(p.color)};color:${esc(pickFg(p.color))};width:36px;height:36px;font-size:18px">${esc(p.emoji || p.initial)}</div>
                <div style="flex:1;min-width:0">
                  <div class="t">${esc(p.name)}</div>
                  <div class="d">${esc(p.description)}</div>
                  <div style="font-size:11px;color:var(--text-3);margin-top:3px">设定 ${p.setLength} 字 · 示例 ${p.exampleCount} 组${p.emotionCount ? ` · 情绪 ${p.emotionCount} 档` : ''}</div>
                </div>
                <div style="font-size:12px;flex:none;color:${color}">${label}</div>
              </div>`;
            };
            return (
              `<div class="group-label" style="padding:2px 0 6px">认真调过的 · ${picked.length}</div>` +
              picked.map(item).join('') +
              (templates.length
                ? `<details style="margin-top:6px"><summary style="cursor:pointer;font-size:11.5px;color:var(--text-3);padding:6px 0">通用模板 · ${templates.length}（示例对话少于 8 组，不建议加）</summary>${templates.map(item).join('')}</details>`
                : '')
            );
          })()
        : '<div class="gen-loading">人设库是空的，检查 config/personas 目录</div>'}
    </div>
    <div class="modal-foot">
      <button class="ghost" id="btnDescribe" style="margin-right:auto">自己描述一个</button>
      <button class="ghost" data-close>关闭</button>
      ${pending.length ? `<button class="primary" id="btnAddAll">添加全部精品 ${pending.length}</button>` : ''}
    </div>
  `);
  m.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  $('#btnDescribe').onclick = () => {
    closeModal();
    openCreate();
  };

  const addAll = $('#btnAddAll');
  if (addAll) {
    addAll.onclick = async () => {
      const r = await api('/api/library/add-all', { method: 'POST' });
      closeModal();
      await refreshState();
      if (r.added?.length) await openCharacter(r.added[0].id);
      toast(`加进来 ${r.count} 个角色`);
    };
  }

  m.querySelectorAll('[data-pid]').forEach((n) => {
    n.onclick = async () => {
      const addedId = n.dataset.added;
      // 已添加但设定是空壳的，先用最新 YAML 补一次
      if (n.dataset.sync === '1' && addedId) {
        try {
          await api(`/api/library/sync/${addedId}`, { method: 'POST' });
          closeModal();
          await refreshState();
          await openCharacter(addedId);
          toast('已用最新人设重新同步，她的设定完整了');
        } catch (e) {
          toast(e.message);
        }
        return;
      }
      if (addedId) {
        closeModal();
        await openCharacter(addedId);
        return;
      }
      try {
        const ch = await api('/api/library/add', { method: 'POST', body: JSON.stringify({ personaId: n.dataset.pid }) });
        closeModal();
        await refreshState();
        await openCharacter(ch.id);
        toast(`「${ch.name}」进来了，先跟她打个招呼吧`);
      } catch (e) {
        toast(e.message);
      }
    };
  });
}

// ==================== 事件绑定 ====================

$('#list').addEventListener('click', (e) => {
  const contact = e.target.closest('.contact');
  if (contact) {
    const ch = state.chars.find((c) => c.id === contact.dataset.id);
    if (ch) openProfile(ch);
    return;
  }
  const item = e.target.closest('.item');
  if (item) openCharacter(item.dataset.id);
});

// 双击联系人直接进聊天，省一次资料卡
$('#list').addEventListener('dblclick', async (e) => {
  const contact = e.target.closest('.contact');
  if (!contact) return;
  setView('chats');
  await openCharacter(contact.dataset.id);
});

$('#list').addEventListener('contextmenu', (e) => {
  const item = e.target.closest('.item');
  if (!item) return;
  e.preventDefault();
  const ch = state.chars.find((c) => c.id === item.dataset.id);
  if (ch) openMenu(item, ch);
});

$('#search').addEventListener('input', renderList);

$('#btnNew').onclick = openLibrary;
$('#newCard').onclick = openLibrary;
$('#emptyNew').onclick = openLibrary;
$('#btnSettings').onclick = openSettings;
$('#railAvatar').onclick = openSettings;

$('#btnEdit').onclick = () => {
  if (state.current) openDraftEditor(state.current, {}, state.current);
};

$('#btnMore').onclick = (e) => {
  if (state.current) openMenu(e.currentTarget, state.current);
};

$('#btnPrompt').onclick = () => {
  if (state.current) showPrompt(state.current);
};

$('#btnWall').onclick = () => openWallpaperPicker();

$('#btnPickImg').onclick = () => $('#fileInput').click();
$('#btnSticker').onclick = () => void openStickerPicker();
$('#fileInput').onchange = async (e) => {
  const files = [...(e.target.files || [])].slice(0, 3);
  e.target.value = '';
  for (const f of files) await handlePickImage(f);
};

// 点气泡下的「朗读」/ 点语音条播放
$('#messages').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-speak]');
  if (btn) void speakMessage(btn);
  const voice = e.target.closest('.voice-bubble');
  if (voice) toggleVoice(voice);
  const img = e.target.closest('img.msg-img');
  if (img) window.open(img.src, '_blank');
  const q = e.target.closest('[data-quote]');
  if (q) {
    const mid = Number(q.dataset.quote);
    const m = state.messages.find((x) => x.id === mid);
    const text = m ? String(m.content || m.imageDesc || '').split('\n')[0] : '';
    if (text) setQuote(mid, text);
  }
});

$('#btnRecord').onclick = () => {
  if (rec.active) stopRecording();
  else void startRecording();
};

$$('.rail-btn[data-view]').forEach((b) => {
  b.onclick = () => setView(b.dataset.view);
});

// 空间：点赞 / 删除 / 点头像进聊天
$('#spaceFeed').addEventListener('click', async (e) => {
  const likeBtn = e.target.closest('[data-like]');
  if (likeBtn) {
    const liked = likeBtn.dataset.liked === '1';
    const next = !liked;
    likeBtn.dataset.liked = next ? '1' : '0';
    likeBtn.classList.toggle('on', next);
    likeBtn.querySelector('span').textContent = next ? '已赞' : '赞';
    likeBtn.querySelector('svg')?.setAttribute('fill', next ? 'currentColor' : 'none');
    void api(`/api/moments/${likeBtn.dataset.like}/like`, { method: 'POST', body: JSON.stringify({ liked: next }) });
    return;
  }
  const sendBtn = e.target.closest('[data-send]');
  if (sendBtn) {
    e.preventDefault();
    const id = Number(sendBtn.dataset.send);
    const box = sendBtn.closest('.moment-comments');
    const input = box.querySelector('input');
    const content = (input.value || '').trim();
    if (!content) return;
    sendBtn.disabled = true;
    try {
      await api(`/api/moments/${id}/comments`, { method: 'POST', body: JSON.stringify({ content }) });
      input.value = '';
      const list = box.querySelector('.comment-list');
      list.insertAdjacentHTML('beforeend', renderComment({ authorName: state.me.name || '我', content }));
      const cnt = box.querySelector('.c-count');
      if (cnt) cnt.textContent = `${list.children.length} 条评论`;
      // 她的回复由后台待办生成，pulse 轮询发现新评论就会自动刷进来，不再靠一次定时拉取碰运气
    } catch (err) {
      toast(err.message);
    } finally {
      sendBtn.disabled = false;
    }
    return;
  }

  const delBtn = e.target.closest('[data-del]');
  if (delBtn) {
    if (!confirm('删掉这条动态？')) return;
    await api(`/api/moments/${delBtn.dataset.del}`, { method: 'DELETE' });
    delBtn.closest('.moment')?.remove();
    return;
  }
  const open = e.target.closest('[data-open]');
  if (open) {
    setView('chats');
    await openCharacter(open.dataset.open);
  }
});

$('#btnRefreshSpace').onclick = () => loadMoments(false);
$('#btnPostMoment').onclick = () => postMoment();
$('#btnRefreshDash').onclick = () => void loadDashboard();
$('#btnRefreshModels').onclick = () => void loadModels();

const input = $('#input');
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});
$('#btnSend').onclick = () => sendMessage();

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    document.querySelector('.menu')?.remove();
  }
});

window.addEventListener('resize', () => {
  if (state.current) alignMessages();
});

// ==================== 启动 ====================

(async function init() {
  try {
    await refreshState();
    applyWallpaper();
    applyBubbleStyle();
    if (!state.model?.ready) {
      toast('还没配置主对话模型，先去 QQagent 后台设置');
    }
    const target = state.chars.find((c) => c.id === state.lastId) || state.chars[0];
    if (target) await openCharacter(target.id, { silent: true });

    // 支持从快捷方式直接打开某个面板
    const params = new URLSearchParams(location.search);
    const view = params.get('view');
    if (view === 'moments' || view === 'contacts' || view === 'dashboard' || view === 'models') setView(view);
    // 快捷方式直接打开某人聊天（也方便从外部链接定位到某个角色）
    const chatId = params.get('chat');
    if (chatId) {
      const ch = state.chars.find((c) => c.id === chatId);
      if (ch) await openCharacter(ch.id, { silent: true });
    }
    if (params.get('new')) openLibrary();
    if (params.get('settings')) openSettings();
    if (params.get('import')) openLibrary();
    if (params.get('wall')) openWallpaperPicker();
    if (params.get('expand')) {
      // 方便截图/调试：直接展开所有评论区
      setTimeout(() => document.querySelectorAll('.moment-comments').forEach((d) => (d.open = true)), 1200);
    }
    const pid = params.get('profile');
    if (pid) {
      const ch = state.chars.find((c) => c.id === pid);
      if (ch) openProfile(ch);
    }
    const editId = params.get('edit');
    if (editId) {
      const ch = state.chars.find((c) => c.id === editId) || state.chars[0];
      if (ch) openDraftEditor(ch, {}, ch);
    }

    // 主动消息、动态、评论回复都靠这个增量轮询推到界面上
    await pulse();
    setInterval(() => void pulse(), 4000);
    window.addEventListener('focus', () => {
      void pulse();
      // 从托盘点回来时，正开着的这个会话立刻算已读
      if (!document.hidden && state.current?.unread) {
        state.current.unread = 0;
        void api(`/api/characters/${state.current.id}/read`, { method: 'POST' }).catch(() => {});
        renderList();
      }
    });
  } catch (e) {
    toast(`加载失败：${e.message}`);
  }
})();
