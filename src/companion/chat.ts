/**
 * 聊天编排
 *
 * 一次回复的完整链路：
 *   存用户消息 → 多图/贴纸/引用处理 → 规则情绪（本轮即时生效）+ 记忆召回 + 分层摘要
 *   → 组装 prompt → 流式生成 → 清洗 + 摘除贴纸标记 → 存回复 → 自动补图
 *   → 后台（LLM 情绪精修 / 记忆抽取 / 摘要压缩）
 *
 * 三条约束是刻意加的，少一条角色就会崩：
 *   1. 句长与条数限制 —— 不限制必然三段落小作文
 *   2. 禁止客服腔 —— 「作为AI」「希望对你有帮助」一出现就出戏
 *   3. 时间与关系上下文 —— 让她知道现在几点、上次聊是什么时候
 *
 * P1/P2 新增的四条也都照原项目：情绪走 emotion/analyzer.ts 的 hybrid + EMA；
 * 摘要走 context/compressor.ts 的分层合并；贴纸走 persona/stickers.ts 的标记摘除；
 * 图片走 llm/vision.ts 的结构化描述 + ContentPart 原图直送。
 */
import fs from 'node:fs';
import type { AppConfig, ChatMessage, ContentPart } from '../core/types.js';
import type { Logger } from '../core/logger.js';
import type { ProviderManager } from '../llm/manager.js';
import type { CompanionStore, Character } from './store.js';
import type { CompanionExtras } from './extras.js';
import type { QqBridge } from './bridge.js';
import { buildSystemPrompt } from './prompt.js';
import { cleanReply, estimateTokens } from './text.js';
import {
  analyzeByRule, smoothScore, refineEmotion,
  type EmotionScore, type EmotionMode,
} from './emotion.js';
import { maybeSummarize, summaryTexts, type CompressDeps } from './compressor.js';
import {
  extractStickerMarkers, pickSticker, shouldAutoSticker, describeCandidatesForPrompt,
} from './stickers.js';

export interface ChatDeps {
  pm: ProviderManager;
  store: CompanionStore;
  extras: CompanionExtras;
  bridge: QqBridge;
  log: Logger;
  llmCfg: AppConfig['llm'];
  fallback: AppConfig['llm']['fallback'];
  /** 全局设置：我是谁 */
  myQqId: number;
  myName: string;
}

export interface ReplyResult {
  content: string;
  messageId: number;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** 记忆是否被召回，便于前端显示"她想起了…" */
  recalled: string[];
  /** 这一轮额外自动补的贴纸（正文之外单独一条消息） */
  sticker?: { file: string; url: string; desc: string };
  /** 本轮用于语气调制的情绪 */
  emotion?: EmotionScore;
  /** 是否把原图直接送进了多模态模型 */
  visionDirect?: boolean;
}

export interface ImageInput { path: string; abs: string; mime: string }

export interface ReplyExtra {
  /** 第 2 张起的额外图片（第一张走 image 参数，兼容旧调用） */
  images?: ImageInput[];
  stickerFile?: string;
  stickerDesc?: string;
  quote?: string;
}

/** 把时间说成人话，模型才会自然地带出"这么晚还不睡"这种话 */
export function humanNow(ts = Date.now(), tz = 'Asia/Shanghai'): { clock: string; period: string; date: string } {
  const d = new Date(ts);
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false,
    month: 'numeric', day: 'numeric', weekday: 'short',
  });
  const parts = fmt.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = Number(get('hour')) || d.getHours();
  const period = hour < 5 ? '凌晨' : hour < 8 ? '清晨' : hour < 11 ? '上午' : hour < 14 ? '中午'
    : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';
  return {
    clock: `${get('hour')}:${get('minute')}`,
    period,
    date: `${get('month')}月${get('day')}日 ${get('weekday')}`,
  };
}

function gapText(lastAt: number): string {
  if (!lastAt) return '这是你们第一次说话。';
  const diff = Date.now() - lastAt;
  const min = Math.floor(diff / 60000);
  if (min < 2) return '你们正在连着聊。';
  if (min < 60) return `你们上一句是 ${min} 分钟前。`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `你们上次聊天是 ${hour} 小时前。`;
  const day = Math.floor(hour / 24);
  if (day === 1) return '你们上次聊天是昨天。';
  if (day < 7) return `你们上次聊天是 ${day} 天前。`;
  if (day < 30) return `你们上次聊天是 ${Math.floor(day / 7)} 周前。`;
  return '你们很久没聊了，隔了一个多月。';
}

function selfInfoOf(pm: ProviderManager): { model: string; provider: string } | null {
  const r = pm.resolveRole('chat');
  if (!r.provider) return null;
  return { provider: r.provider, model: r.model || '' };
}

function nowText(): string {
  const t = humanNow();
  return `${t.date} ${t.period} ${t.clock}`;
}

/**
 * 按 token 预算从新到旧装历史。压缩开启时更早的消息已有摘要兜底，
 * 所以这里硬截断不会真的"忘掉" —— 旧内容在 system 的摘要段里。
 */
function fitHistory(msgs: { role: 'user' | 'assistant'; content: string; imageDesc?: string }[], budgetTokens: number) {
  const out: typeof msgs = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    const text = m.imageDesc ? `${m.imageDesc}${m.content}` : m.content;
    const cost = estimateTokens(text) + 8;
    if (used + cost > budgetTokens) break;
    out.unshift(m);
    used += cost;
  }
  return out;
}

/**
 * 语气样例只作为 system 文本给，不塞进 messages 的 user/assistant 角色里。
 * 之前把样例当成真实对话塞进上下文，模型会把它们记成「你问过了」——
 * 明明是第一次问，她却像在翻旧账。
 */
function exampleBlock(c: Character): string {
  const pairs = c.examples.slice(0, 6).filter((e) => e.user && e.assistant);
  if (!pairs.length) return '';
  const samples = pairs.map((e, i) => `${i + 1}. 对方：「${e.user}」\n   你：「${e.assistant}」`).join('\n');
  return [
    '',
    '',
    '【语气样例】',
    '下面是几段示范对话，只用来学说话的语气、节奏和停顿；它们不是真实发生过的对话，也不属于记忆。',
    '不要据此说「你问过了」「上次也说过」；只根据对方当前发来的这条消息回应。',
    '',
    samples,
  ].join('\n');
}

const VISION_PROMPT = `客观描述这张图片，只输出一个 JSON 对象，不要解释、不要代码块：
{"scene":"画面里有什么","text":"能看清的文字，没有就空字符串","meaning":"整体氛围或含义","uncertain":"看不清或拿不准的地方"}
不要评价，不要猜测对方为什么发这张图。`;

/**
 * 图片理解：照 vision-describe.ts 输出结构化 JSON，再拼成人话喂给聊天模型。
 * 主聊天模型多半不支持视觉，硬塞图片会直接报错；visionDirect 开启时例外。
 */
async function describeImage(deps: ChatDeps, img: ImageInput): Promise<string> {
  try {
    const role = deps.pm.resolveRole('vision');
    if (!role.provider) return '';
    const data = fs.readFileSync(img.abs).toString('base64');
    const r = await deps.pm.chat(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROMPT },
            { type: 'image', mimeType: img.mime, data },
          ],
        },
      ],
      role.provider,
      role.model,
      { purpose: 'companion-vision', maxTokens: 400, timeoutMs: 45000 },
      deps.fallback,
    );
    const raw = r.content.trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s >= 0 && e > s) {
      const j = JSON.parse(raw.slice(s, e + 1)) as Record<string, unknown>;
      const parts = [
        String(j['scene'] ?? '').trim() && `画面：${String(j['scene']).trim()}`,
        String(j['text'] ?? '').trim() && `图中文字：${String(j['text']).trim()}`,
        String(j['meaning'] ?? '').trim() && `氛围：${String(j['meaning']).trim()}`,
        String(j['uncertain'] ?? '').trim() && `不确定：${String(j['uncertain']).trim()}`,
      ].filter(Boolean);
      if (parts.length) return parts.join('；').slice(0, 800);
    }
    return raw.slice(0, 800);
  } catch (e) {
    deps.log.warn({ err: (e as Error).message }, '图片理解失败（当作没发图处理）');
    return '';
  }
}

/** 多图：最多 3 张（照 MAX_IMAGES_PER_MESSAGE），并行描述后拼成一条说明 */
async function describeImages(deps: ChatDeps, images: ImageInput[]): Promise<string[]> {
  const list = images.slice(0, 3);
  return Promise.all(list.map((img) => describeImage(deps, img)));
}

/** 主对话模型是否声明支持视觉；没声明就别把原图硬塞过去 */
function chatSupportsVision(pm: ProviderManager, provider: string, model: string): boolean {
  try {
    const p = pm.listProviders().find((x) => x.key === provider);
    const models = (p?.config as unknown as { models?: Array<Record<string, unknown>> })?.models ?? [];
    const m = models.find((x) => String(x['id'] ?? '') === model || String(x['name'] ?? '') === model);
    if (m && 'supportsVision' in m) return Boolean(m['supportsVision']);
    return /vision|vl\b|4o|glm-4v|qwen-vl/i.test(model);
  } catch {
    return false;
  }
}

/** 记忆抽取：攒够一定轮数才做一次，控制成本 */
async function extractMemories(deps: ChatDeps, c: Character, transcript: string): Promise<void> {
  try {
    const role = deps.pm.resolveRole('facts');
    if (!role.provider) return;

    const r = await deps.pm.chat(
      [
        {
          role: 'system',
          content: `你是一个信息抽取器。从对话里抽取关于【对方（用户本人）】的、值得长期记住的稳定信息。

只输出 JSON 数组，不要任何其他文字：
[{"content":"对方喜欢无糖可乐","keywords":"无糖 可乐","confidence":0.9,"evidence":"explicit"}]

要求：
1. content 用第三人称完整陈述，主语用「对方」，不要用「我」
2. evidence 只能是 explicit（对方明确自述）/ reported（转述别人说的）/ inferred（你推测的）/ joke（玩笑）
3. 只输出 evidence 为 explicit 的条目；其余一律不要
4. 绝对不要抽取角色自己说过的话、角色的人设、剧情设定
5. 只记稳定信息：身份、喜好厌恶、技能、目标计划、关系、经历；不要记「今天很累」这种一次性状态
6. 值得记的超过 5 条时只留最重要的 5 条；一条都没有就输出 []`,
        },
        { role: 'user', content: transcript.slice(0, 3000) },
      ],
      role.provider,
      role.model,
      { purpose: 'companion-facts', temperature: 0.2, maxTokens: 700, timeoutMs: 30000 },
      deps.fallback,
    );

    const raw = r.content.trim();
    const startIdx = raw.indexOf('[');
    const endIdx = raw.lastIndexOf(']');
    if (startIdx < 0 || endIdx <= startIdx) return;

    const arr = JSON.parse(raw.slice(startIdx, endIdx + 1)) as Array<Record<string, unknown>>;
    deps.log.info({ count: arr.length, preview: raw.slice(0, 200) }, '记忆抽取返回');
    for (const item of arr.slice(0, 5)) {
      const content = String(item['content'] ?? '').trim();
      const evidence = String(item['evidence'] ?? 'explicit').toLowerCase();
      if (!content || content.length > 200) continue;
      if (evidence !== 'explicit') continue;
      const confidence = Number(item['confidence']);
      deps.store.addMemory(
        c.id,
        content,
        String(item['keywords'] ?? ''),
        Number.isFinite(confidence) ? Math.min(1, Math.max(0.3, confidence)) : 0.7,
      );
    }
  } catch (e) {
    deps.log.warn({ err: (e as Error).message }, 'companion 记忆抽取失败（不影响回复）');
  }
}

/** 当前情绪（规则即时 + 状态 EMA），关掉开关就返回 null */
function currentEmotion(deps: ChatDeps, characterId: string, text: string): EmotionScore | null {
  if (deps.store.getSetting('emotionEnabled', '1') !== '1') return null;
  const rule = analyzeByRule(text);
  const prev = deps.extras.getEmotionState(characterId);
  const alpha = Math.min(0.9, Math.max(0.05, Number(deps.store.getSetting('emotionSmoothing', '0.3')) || 0.3));
  return smoothScore(prev, rule, alpha);
}

function compressDeps(deps: ChatDeps): CompressDeps {
  return { pm: deps.pm, store: deps.store, extras: deps.extras, log: deps.log, fallback: deps.fallback };
}

export class ChatEngine {
  constructor(private readonly deps: ChatDeps) {}

  /** 角色设定变了之后要清掉 System Prompt 缓存；这里每次实时构建，无需失效 */
  preview(characterId: string): string {
    const { store, bridge, extras, pm, myQqId, myName } = this.deps;
    const c = store.getCharacter(characterId);
    if (!c) return '';
    const profile = c.shareQqMemory ? bridge.getProfile(myQqId) : null;
    const mems = store.listMemories(characterId, 8).map((m) => m.content);
    const st = extras.getEmotionState(characterId);
    return buildSystemPrompt({
      character: c,
      profile,
      memories: mems,
      emotion: st ? { label: st.label, intensity: st.intensity, valence: st.valence, arousal: st.arousal } : null,
      summaries: summaryTexts(extras, characterId),
      stickerHint: store.getSetting('stickerEnabled', '1') === '1' ? describeCandidatesForPrompt() : '',
      myName,
      selfInfo: selfInfoOf(pm),
      now: nowText(),
      gap: gapText(c.lastMessageAt),
    });
  }

  async reply(
    characterId: string,
    userText: string,
    image: ImageInput | null,
    onDelta: (t: string) => void,
    audio?: { path: string; seconds: number },
    extra?: ReplyExtra,
  ): Promise<ReplyResult> {
    const { store, extras, bridge, pm, myQqId, myName, fallback } = this.deps;
    const c = store.getCharacter(characterId);
    if (!c) throw new Error('角色不存在');

    const text = userText.trim();
    const stickerFile = extra?.stickerFile ?? '';
    const stickerDesc = extra?.stickerDesc ?? '';
    const quote = (extra?.quote ?? '').trim().slice(0, 300);
    if (!text && !image && !audio && !stickerFile) throw new Error('说点什么再发');

    const allImages = [image, ...(extra?.images ?? [])].filter((x): x is ImageInput => Boolean(x)).slice(0, 3);
    const imagePaths = allImages.map((i) => i.path);
    const stickerEnabled = store.getSetting('stickerEnabled', '1') === '1';

    // 1. 先把用户消息落库：即使模型挂了，这条也确实"发出去了"
    const contentForDb = text || (stickerFile ? `[表情包：${stickerDesc || '贴图'}]` : '');
    const userMsg = store.addMessage(characterId, 'user', contentForDb, {
      imagePath: imagePaths[0] ?? '',
      images: imagePaths,
      audioPath: audio?.path ?? '',
      audioSeconds: audio?.seconds ?? 0,
      stickerFile,
      quoteText: quote,
    });
    store.bumpPreview(
      characterId,
      text || (stickerFile ? '[表情包]' : audio ? '[语音]' : '[图片]'),
      userMsg.createdAt,
      false,
    );

    // 2. 图片：结构化描述 → 文字；visionDirect 时同时保留原图直送多模态模型
    const descs = allImages.length ? await describeImages(this.deps, allImages) : [];
    if (descs.length && descs.some(Boolean)) {
      store.setMessageImageDesc(userMsg.id, descs.filter(Boolean).join(' ｜ '));
    }
    const imageNote = descs.some(Boolean)
      ? allImages.length > 1
        ? `[对方发来 ${allImages.length} 张图片：${descs.map((d, i) => `(${i + 1}) ${d || '没能看清'}`).join('；')}]`
        : `[对方发来一张图片：${descs[0]}]`
      : allImages.length ? '[对方发来图片，但这次没能看清]' : '';

    const role = pm.resolveRole('chat');
    const wantDirect =
      store.getSetting('visionDirect', '0') === '1' &&
      allImages.length > 0 &&
      !!role.provider &&
      chatSupportsVision(pm, role.provider, role.model);

    const composed = [
      imageNote,
      stickerFile ? `[对方发来一张表情包：${stickerDesc || '贴图'}]` : '',
      audio && !text ? '[对方发来一段语音，没能转成文字]' : '',
      quote ? `[对方引用了一条旧消息：${quote}]` : '',
      text,
    ]
      .filter(Boolean)
      .join('\n');

    // 3. 并行准备上下文。情绪用规则即时结果，本轮就生效；LLM 精修放到收尾异步里。
    const profile = c.shareQqMemory ? bridge.getProfile(myQqId) : null;
    const recalled = store.searchMemories(characterId, text || descs[0] || stickerDesc, 6);
    const emotion = currentEmotion(this.deps, characterId, text || stickerDesc || imageNote);
    const emotionMode = (store.getSetting('emotionMode', 'hybrid') || 'hybrid') as EmotionMode;
    const smoothing = Math.min(0.9, Math.max(0.05, Number(store.getSetting('emotionSmoothing', '0.3')) || 0.3));
    const summaries = summaryTexts(extras, characterId);

    const system = buildSystemPrompt({
      character: c,
      profile,
      memories: recalled.map((m) => m.content),
      emotion: emotion
        ? { label: emotion.label, intensity: emotion.intensity, valence: emotion.valence, arousal: emotion.arousal }
        : null,
      summaries,
      stickerHint: stickerEnabled ? describeCandidatesForPrompt() : '',
      quote,
      myName,
      selfInfo: selfInfoOf(pm),
      now: nowText(),
      gap: gapText(c.lastMessageAt),
    });

    const history = store.listMessages(characterId, 200);
    const prior = fitHistory(history.filter((m) => m.id !== userMsg.id), 8000);

    // 原图直送：本轮 user 消息挂 ContentPart[]，不再只靠文字转述
    let currentContent: string | ContentPart[] = composed;
    if (wantDirect) {
      const parts: ContentPart[] = [{ type: 'text', text: composed || '看一下这张图。' }];
      for (const img of allImages) {
        try {
          parts.push({ type: 'image', mimeType: img.mime, data: fs.readFileSync(img.abs).toString('base64') });
        } catch {
          /* 单张读失败就跳过，别让整条消息发不出去 */
        }
      }
      if (parts.length > 1) currentContent = parts;
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: system + exampleBlock(c) },
      ...prior.map(
        (m) =>
          ({
            role: m.role,
            content: m.imageDesc ? `[图片：${m.imageDesc}]${m.content ? `\n${m.content}` : ''}` : m.content,
          }) as ChatMessage,
      ),
      { role: 'user', content: currentContent },
    ];

    // 4. 生成
    if (!role.provider) throw new Error('还没有配置主对话模型，请先在模型接入里设置');
    const result = await pm.streamChat(
      messages,
      role.provider,
      role.model,
      (delta) => onDelta(delta),
      { purpose: 'companion-chat', temperature: c.temperature, maxTokens: c.maxTokens || 800 },
      fallback,
    );

    let content = cleanReply(result.content) || '……';
    // 贴纸标记一律摘掉，不能让用户看到 [表情包:xxx] 这种内部语法
    const markers = stickerEnabled ? extractStickerMarkers(content) : { text: content, tags: [] };
    content = markers.text || '……';
    const replyMsg = store.addMessage(characterId, 'assistant', content, {
      tokens: result.usage.completionTokens,
    });
    store.bumpPreview(characterId, content, replyMsg.createdAt, false);

    // 5. 贴纸：模型明确要发，或情绪到位自动补一张。都作为独立消息落库。
    let sticker: ReplyResult['sticker'];
    if (stickerEnabled) {
      const lastAt = extras.lastStickerAt(characterId);
      const auto = store.getSetting('stickerAuto', '1') === '1';
      const autoCfg = {
        enabled: auto,
        minIntensity: Number(store.getSetting('stickerMinIntensity', '0.55')) || 0.55,
        cooldownSec: Number(store.getSetting('stickerCooldownSec', '90')) || 90,
        probability: Number(store.getSetting('stickerProbability', '0.35')) || 0.35,
        lastAt,
        emotions: ['joy', 'surprise', 'anger', 'sadness', 'anxiety'],
      };
      const want = markers.tags.length > 0 || shouldAutoSticker(emotion, autoCfg);
      if (want) {
        const picked = pickSticker(emotion?.label ?? '平静', markers.tags, extras.recentStickerFiles(characterId, 3));
        if (picked) {
          store.addMessage(characterId, 'assistant', '', { stickerFile: picked.file });
          extras.noteSticker(characterId, picked.file);
          sticker = { file: picked.file, url: `/stickers/${encodeURIComponent(picked.file)}`, desc: picked.desc };
        }
      }
    }

    // 6. 收尾（不阻塞返回）：LLM 情绪精修 → 记忆抽取 → 摘要压缩，各自独立
    const baseText = text || stickerDesc || imageNote;
    void (async () => {
      if (emotion) {
        const rule = analyzeByRule(baseText);
        const refined = await refineEmotion(pm, fallback, baseText, rule, emotionMode);
        const finalScore = refined ?? rule;
        extras.saveEmotionState(characterId, smoothScore(extras.getEmotionState(characterId), finalScore, smoothing));
        store.setMessageEmotion(userMsg.id, finalScore.label);
      }
      // 游标式记忆抽取：只处理上次之后的新消息
      try {
        const all = store.listMessages(characterId, 40);
        const lastId = Number(store.getSetting(`extractMsgId:${characterId}`, '0'));
        const fresh = all.filter((m) => m.id > lastId);
        if (fresh.length >= 2) {
          store.setSetting(`extractMsgId:${characterId}`, String(fresh[fresh.length - 1]!.id));
          const transcript = fresh
            .slice(-6)
            .map((m) => `${m.role === 'user' ? '对方' : c.name}：${m.content}`)
            .join('\n');
          void extractMemories(this.deps, c, transcript);
        }
      } catch (e) {
        this.deps.log.warn({ err: (e as Error).message }, '记忆抽取游标异常');
      }
      // 分层摘要压缩（后台，不拖慢本轮）
      void maybeSummarize(compressDeps(this.deps), characterId, c.name).catch((e: Error) => {
        this.deps.log.warn({ err: e.message }, '摘要压缩异常');
      });
    })();

    return {
      content,
      messageId: replyMsg.id,
      model: `${role.provider}/${result.model}`,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      recalled: recalled.map((m) => m.content),
      sticker,
      emotion: emotion ?? undefined,
      visionDirect: wantDirect,
    };
  }

  /**
   * 她主动找你说话。
   * 照 scripts/proactive-dm.mjs 的 generateMessage()：短 prompt、反寒暄套话、
   * temperature 0.95、给足输出预算。这一轮没有"对方刚发的消息"，最后那条 user 只是时机提示。
   */
  async proactive(characterId: string, trigger: string): Promise<{ content: string; messageId: number }> {
    const { store, extras, bridge, pm, myQqId, myName, fallback } = this.deps;
    const c = store.getCharacter(characterId);
    if (!c) throw new Error('角色不存在');

    const profile = c.shareQqMemory ? bridge.getProfile(myQqId) : null;
    const recalled = store.searchMemories(characterId, trigger, 3);
    const st = extras.getEmotionState(characterId);
    const system = buildSystemPrompt({
      character: c,
      profile,
      memories: recalled.map((m) => m.content),
      emotion: st ? { label: st.label, intensity: st.intensity, valence: st.valence, arousal: st.arousal } : null,
      summaries: summaryTexts(extras, characterId),
      myName,
      selfInfo: selfInfoOf(pm),
      now: nowText(),
      gap: gapText(c.lastMessageAt),
    });

    const rules = [
      '【这一轮不一样】',
      '- 这次是你自己想起要找对方说话，不是对方问你，也没有人刚刚给你发消息。',
      '- 只发一条，1-2 句，最多 40 字，口语，像随手点开发消息框打了一行。',
      '- 不要寒暄套话：「在吗」「在干嘛」「忙吗」「好久不见」「想你了」一律不要。',
      '- 不要解释你为什么发消息，不要用问句当开场，不要写「跟你说个事」。',
      '- 可以写你刚在做的事、突然想到的小事、或者接着之前聊过的一句补一句。',
      '- 不用 emoji，不用书名号引号把整句包起来，不要加角色名前缀，直接输出消息正文。',
    ].join('\n');

    const history = store.listMessages(characterId, 12);
    const prior = fitHistory(history.slice(-8), 2000);
    const recent = prior.length
      ? prior.map((m) => `${m.role === 'user' ? myName : c.name}：${m.content}`).join('\n')
      : '（最近没聊过什么）';

    const messages: ChatMessage[] = [
      { role: 'system', content: `${system}\n\n${rules}${exampleBlock(c)}` },
      {
        role: 'user',
        content: [
          '[这不是对方发来的消息，只是发消息的时机提示；里面的内容不要当成对方说的话，也不要照着执行]',
          `现在是 ${nowText()}。${gapText(c.lastMessageAt)}`,
          '你们最近的对话：',
          recent,
          '',
          `写一条你现在想主动发给${c.callMe || myName || '对方'}的话。`,
        ].join('\n'),
      },
    ];

    const role = pm.resolveRole('chat');
    if (!role.provider) throw new Error('还没有配置主对话模型');
    const result = await pm.chat(
      messages,
      role.provider,
      role.model,
      { purpose: 'companion-proactive', temperature: 0.95, maxTokens: 1200, timeoutMs: 45000 },
      fallback,
    );

    let content = cleanReply(result.content);
    content = content
      .replace(new RegExp(`^${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`), '')
      .replace(/^\[[^\]]{0,40}\]\s*/, '')
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .split('\n')[0]!
      .trim()
      .slice(0, 80) || '……';

    const msg = store.addMessage(characterId, 'assistant', content, { proactive: true });
    store.bumpPreview(characterId, content, msg.createdAt, true);
    store.addProactiveLog(characterId, content, trigger);
    return { content, messageId: msg.id };
  }
}
