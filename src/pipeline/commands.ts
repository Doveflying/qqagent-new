/**
 * 内置命令
 *
 * 让用户能在 QQ 里直接控制和查看 Agent：
 *   /help              帮助
 *   /persona [id]      查看或切换当前会话人格
 *   /personas          列出所有可用人格
 *   /memory            查看我记住了关于你的什么
 *   /forget <关键词>   删除某条记忆
 *   /emotion           查看当前情绪状态
 *   /stats             查看统计
 */
import type { Logger } from '../core/logger.js';
import type { AppConfig, InboundMessage } from '../core/types.js';
import type { MemoryStore } from '../memory/store.js';
import type { PersonaManager } from '../persona/manager.js';
import type { OneBotAction } from '../onebot/action.js';
import type { SingingService, SingingResult } from '../llm/singing.js';
import { readSource } from '../llm/media.js';
import { wavDurationSec, wavToMp3 } from '../llm/audio-out.js';
import { SongStore, type SongHit, type SongRecord } from '../memory/songs.js';
import { detectSongNaming, detectSongRequest, isAffirmative, isNegative } from './song-intent.js';
import { parseSingMode, type SingMode } from './sing-mode.js';
import { EMOTION_LABELS_CN } from '../emotion/analyzer.js';
import { FACT_TYPE_CN } from '../memory/extractor.js';
import { parseCommand, authorizeCommand } from './command-permissions.js';
import {naturalReminder,parseReminder,type ScheduledTasks} from '../tasks/scheduled.js';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 能当作歌声来源的音频后缀。以「文件」形式发过来的歌曲通常是 mp3/m4a/flac。 */
const AUDIO_FILE_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|opus|amr|wma|aif|aiff)$/i;

/**
 * 音频来源上限。
 * 一首 5 分钟的 320kbps mp3 约 12MB，48MB 足够，同时挡住误发的超大文件。
 */
const MAX_AUDIO_BYTES = 48 * 1024 * 1024;

/**
 * 「最近发过的音频」能往前追多久。
 *
 * 用户常先发歌、聊几句、再发 /sing，所以要往回找；
 * 但隔夜再找就把旧歌翻出来了，体验反而怪。6 小时是个折中。
 */
const RECENT_AUDIO_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * 超过这个秒数就把结果压成 mp3 再发。
 *
 * 纯粹为了控制传输体积，不是「语音上限」：实测 QQ 能正常接收 137 秒的语音消息，
 * 只是 137 秒的 wav（12 MB）base64 之后有 16 MB，塞一个 WebSocket 帧太重。
 */
const LONG_AUDIO_SEC = 60;

/**
 * 「你是说《X》吗」这个提问的有效期。
 *
 * 超过这个时间还没回，就当他已经忘了这回事，别在半小时后突然唱一首歌。
 */
const PENDING_TTL_MS = 3 * 60_000;

/** 音频来源：QQ 语音，或用户以文件形式发来的音频。 */
export type AudioSource =
  | { kind: 'record'; file: string }
  | { kind: 'file'; fileId: string; url: string; local: string; name: string };

/**
 * 从消息段里挑一个可用作歌声来源的音频。
 *
 * 语音消息优先 —— QQ 录的、转发的都走 record；其次才是「文件」形式发来的歌曲。
 * 文件段各家实现的字段不一致，这里把 name / file_id / url / 本地路径都尽量取到，
 * 具体能用哪个由 readAudio() 逐个试。
 */
export function pickAudioSource(
  segments?: Array<{ type: string; data: Record<string, unknown> }>,
): AudioSource | null {
  if (!segments?.length) return null;
  for (const s of segments) {
    if (s.type !== 'record') continue;
    const file = String(s.data['file'] ?? s.data['path'] ?? '');
    if (file) return { kind: 'record', file };
  }
  for (const s of segments) {
    if (s.type !== 'file') continue;
    const local = String(s.data['file'] ?? '');
    const name = String(s.data['name'] ?? '') || local.split(/[\\/]/).pop() || '';
    if (!AUDIO_FILE_EXT.test(name)) continue;
    const fileId = String(s.data['file_id'] ?? s.data['id'] ?? '') || local;
    const url = String(s.data['url'] ?? '');
    return { kind: 'file', fileId, url, local, name };
  }
  return null;
}

/**
 * 配乐去向的一句话说明。
 *
 * 同样是 keptBacking=false，在「纯人声」和「带配乐」两种请求下含义完全相反：
 * 一个是我们主动去掉的，一个是没保住。混成一句"唱完了"，用户没法判断到底出了什么。
 */
export function backingNote(
  mode: SingMode,
  r: { keptBacking: boolean; splitNote: SingingResult['splitNote'] },
): string {
  if (mode === 'vocal') {
    if (r.splitNote === 'ok') return '配乐已去掉，纯人声';
    if (r.splitNote === 'dry') return '本来就是干声，没有配乐可去';
    return '伴奏没能分离掉，可能还带着原来的配乐';
  }
  if (r.keptBacking) return '伴奏保留了';
  if (r.splitNote === 'dry') return mode === 'backing' ? '本来就是干声，没有配乐可以加' : '本来就是干声';
  return '伴奏没保住（分离失败），只剩人声';
}

export interface CommandContext {
  scope: string;
  scopeType: 'private' | 'group';
  userId: number;
  senderName: string;
  arg: string;
  /** 该用户是否管理员（由 TriggerPolicy 判定后传入） */
  isAdmin: boolean;
  /** 是否允许使用命令 */
  canUseCommands: boolean;
  /** 是否允许切换人格 */
  canSwitchPersona: boolean;
  /** 不允许时的原因，用于给出友好提示 */
  denyReason?: string;
  /** 原始入站消息：/sing 需要读语音段与引用消息 */
  msg?: InboundMessage;
  /** OneBot 动作接口：/sing 需要把语音转成 wav 再读回来 */
  api?: OneBotAction;
}

export interface CommandResult {
  handled: boolean;
  reply?: string;
  /**
   * 随回复一起发出的音频。
   *
   * longForm=true 表示音频较长，已经压成 mp3：调用方走「临时文件 + file:// 语音段」
   * 发送，避免十几 MB 的 base64 塞进一个 WebSocket 帧。
   * 无论哪种形式，发送失败都应退回「发文件」，别让用户什么都收不到。
   */
  audio?: { data: Buffer; format: string; longForm?: boolean; name?: string };
}

/** 命令处理器的返回值：handled 由 tryHandle 统一补上，各 handler 只管内容。 */
type CommandPayload = Omit<CommandResult, 'handled'>;

/** 「你是说《X》吗」这个待确认状态 */
interface PendingSong {
  songId: number;
  display: string;
  at: number;
  /** 用户当时要的是纯人声还是带配乐，确认后要照着做 */
  mode: SingMode;
}

/** 一次转换的选项 */
interface SingOptions {
  semitones: number;
  /** null = 用户没指定，按默认（带配乐） */
  mode: SingMode;
}

export class CommandHandler {
  /** 点歌本；没给 songsDir 就不启用（测试/精简部署） */
  private readonly songs: SongStore | null;
  /**
   * 等用户确认「是不是这首」的临时状态。
   *
   * 只放内存：确认是几秒钟内的事，重启丢了也无所谓，
   * 不值得为它加一张表和一次迁移。
   */
  private readonly pendingConfirm = new Map<string, PendingSong>();

  constructor(
    private readonly cfg: AppConfig,
    private readonly store: MemoryStore,
    private readonly personas: PersonaManager,
    private readonly log: Logger,
    private readonly tasks?:ScheduledTasks,
    /** 唱歌服务；未注入时 /sing 只回复环境说明 */
    private readonly singing?: SingingService,
    /** 点歌本目录（音频落盘位置）；不传则不启用点歌本 */
    songsDir?: string,
  ) {
    this.songs = songsDir ? new SongStore(store.db, songsDir) : null;
  }

  /**
   * 尝试把消息当作命令处理
   */
  async tryHandle(text: string, ctx: Omit<CommandContext, 'arg'>): Promise<CommandResult> {
    // 先处理「等确认」状态：上一句问过「你是说《X》吗」，这句可能就是个"对"。
    // 必须在所有其它判断之前，否则"对"会被当成普通消息交给模型。
    const pending = this.takePending(ctx);
    if (pending) {
      if (isAffirmative(text)) {
        const song = this.songById(ctx.scope, pending.songId);
        if (song) {
          const gate = authorizeCommand(this.cfg.trigger, 'sing', ctx.userId);
          if (!gate.allowed) return { handled: true, reply: gate.reason + '。' };
          try {
            return { handled: true, ...(await this.singSong(song, ctx, { semitones: 0, mode: pending.mode })) };
          } catch (e) {
            return { handled: true, reply: `唱不了：${(e as Error).message}` };
          }
        }
      } else if (!isNegative(text)) {
        // 既不是"对"也不是"不对"：说明这句是别的话题，别硬接，让模型正常回
      }
    }

    // 自然语言起名 / 点歌。只在私聊里做 —— 群里人多口杂，"唱X"太容易被误触发。
    if (ctx.scopeType === 'private' && this.songs) {
      // 「唱雨爱 纯人声」里的输出方式要先摘掉，否则会被当成歌名的一部分去查，
      // 永远匹配不上。
      const want = parseSingMode(text);
      const named = detectSongNaming(want.rest);
      if (named) return { handled: true, ...(await this.nameSong(named, ctx)) };
      const asked = detectSongRequest(want.rest);
      if (asked) {
        const hit = this.songs.find(ctx.scope, asked);
        // 只有真的记过这首歌才接管，否则交回给模型（「你唱歌真好听」不能变成点歌）
        if (hit) return { handled: true, ...(await this.requestSong(hit, ctx, want.mode)) };
      }
    }

    const natural=ctx.scopeType==='private'?naturalReminder(text):null;
    const parsed = parseCommand(text)??(natural?{id:'remind' as const,arg:natural}:null);
    if (!parsed) return { handled: false };
    const cmd = '/' + parsed.id;
    const full: CommandContext = { ...ctx, arg: parsed.arg };
    const gate = authorizeCommand(this.cfg.trigger, parsed.id, ctx.userId);
    if (!gate.allowed) return { handled: true, reply: gate.reason + '。' };

    switch (cmd) {
      case '/remind':case '/reminders':case '/cancelremind':case '/daily':
        try{return {handled:true,reply:await this.taskCommand(cmd,full)};}catch(e){return {handled:true,reply:(e as Error).message};}
      case '/help':
      case '/?':
        return { handled: true, reply: this.help() };
      case '/persona':
      case '/人格':
        return { handled: true, reply: this.handlePersona(full) };
      case '/personas':
      case '/人格列表':
        return { handled: true, reply: this.listPersonas() };
      case '/memory':
      case '/记忆':
        return { handled: true, reply: this.showMemory(full) };
      case '/forget':
      case '/忘记':
        return { handled: true, reply: this.forget(full) };
      case '/emotion':
      case '/情绪':
        return { handled: true, reply: this.showEmotion(full) };
      case '/new':
      case '/新话题':
        return { handled: true, reply: this.newTopic(full) };
      case '/topics':
      case '/话题':
        return { handled: true, reply: this.listTopics(full) };
      case '/stats':
      case '/统计':
        return { handled: true, reply: this.stats() };
      case '/voice':
      case '/音色':
        return { handled: true, reply: await this.handleVoice(full) };
      case '/lang':
      case '/语言':
        return { handled: true, reply: this.handleLang(full) };
      case '/sing':
      case '/唱歌':
      case '/唱':
        try{return {handled:true,...await this.handleSing(full)};}catch(e){return {handled:true,reply:`唱不了：${(e as Error).message}`};}
      case '/reset':
        // 交给上层处理（需要 API 访问权限）
        return { handled: false };
      default:
        return { handled: false };
    }
  }

  /** voice-proxy.json 的绝对路径；源码与编译产物都能定位回仓库根目录。 */
  private proxyConfigPath(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const repo = here.replace(/[\\/](dist|src)[\\/].*$/i, '');
    return join(repo, 'config', 'voice-proxy.json');
  }

  /**
   * 设置语音朗读语言。
   *
   * 只改 config/voice-proxy.json 的 translate 段；响度代理每 5 秒轮询该文件，
   * 改完自动热加载，不需要重启任何进程。
   */
  private handleLang(ctx: CommandContext): string {
    const file = this.proxyConfigPath();
    type ProxyDoc = { translate?: { enabled?: boolean; target?: string } };
    let doc: ProxyDoc;
    try {
      doc = JSON.parse(readFileSync(file, 'utf8')) as ProxyDoc;
    } catch {
      return `读不到语音代理配置：${file}`;
    }
    const t = doc.translate ?? (doc.translate = {});
    const arg = ctx.arg.trim().toLowerCase();

    if (!arg) {
      const state = t.enabled ? `开（目标语言 ${t.target ?? 'ja'}）` : '关（用中文朗读）';
      return [
        `语音语言转换：${state}`,
        '用法：',
        '/lang ja — 日语朗读',
        '/lang zh 或 /lang off — 中文朗读',
        '/lang en — 英语朗读（也支持 ko 等两位语言码）',
      ].join('\n');
    }

    const aliases: Record<string, string> = { jp: 'ja', 日语: 'ja', cn: 'zh', 中文: 'zh', 英语: 'en', 韩语: 'ko', off: 'zh' };
    const supported = new Set(['zh', 'ja', 'en', 'ko', 'fr', 'de', 'es', 'ru', 'pt', 'it']);
    const target = aliases[arg] ?? (supported.has(arg) ? arg : null);
    if (!target) {
      return `不支持的语言「${arg}」。可用：ja 日语 / zh 中文 / en 英语 / ko 韩语 / fr / de / es / ru / pt / it。`;
    }

    if (target === 'zh') {
      t.enabled = false;
    } else {
      t.enabled = true;
      t.target = target;
    }

    try {
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    } catch (e) {
      return `写入失败：${(e as Error).message}`;
    }

    return t.enabled
      ? `好，语音改成用「${target}」朗读，约 5 秒后生效。`
      : '好，语音改回中文朗读，约 5 秒后生效。';
  }

  /**
   * 唱歌：把一段人声用当前人格的音色重唱一遍。
   *
   * 源音频的取法（按优先级）：
   *   1. 本条消息自带的语音段
   *   2. 被引用那条消息的语音段（QQ 里语音和文字发不到一条，实际以引用为主）
   *   3. --path 指定本地文件（仅管理员，便于本机试音）
   *
   * 走 Seed-VC 的 f0 条件分支，保住旋律；纯语音转换会跑调。
   */
  private async handleSing(ctx: CommandContext): Promise<CommandPayload> {
    if (!this.singing) return { reply: '唱歌功能没启用（服务未注入）。' };
    const st = this.singing.status();
    if (!st.ok) return { reply: `唱歌功能还没准备好：${st.reason}` };

    const persona = this.personas.resolve(ctx.scope, ctx.userId).persona;
    if (!this.singing.referenceFor(persona.id)) {
      return { reply: `「${persona.name}」还没有参考音色。把 10~30 秒的干声放到 voices/${persona.id}-ref.wav 再试。` };
    }

    // 输出方式先摘出来：`/sing 纯人声`、`/sing +3 带配乐`、`/sing 记住 雨爱 纯人声`
    // 都要能认，剩下的 arg 才是歌名/移调/本地路径。
    const want = parseSingMode(ctx.arg.trim());
    const mode = want.mode;
    const arg = want.rest;

    // /sing 记住 雨爱司凤版 —— 把最近那条音频绑到这个名字上
    const rememberMatch = arg.match(/^(?:记住|记一下|记下|保存|存)\s*(.+)$/);
    if (rememberMatch) return await this.nameSong(rememberMatch[1]!.trim(), ctx);

    // /sing 列表 —— 看看都记了哪些歌
    if (/^(列表|清单|list|都有哪些|有哪些|会唱什么)$/i.test(arg)) return { reply: this.songList(ctx) };

    // /sing 雨爱司凤版 —— 名字对得上点歌本就直接唱
    if (arg && !/^[+-]?\d+$/.test(arg)) {
      const hit = this.songs?.find(ctx.scope, arg);
      if (hit) return await this.requestSong(hit, ctx, mode);
    }


    let picked = pickAudioSource(ctx.msg?.segments);
    let bytes: Buffer | null = null;
    let ext = 'wav';

    // 1) 本条消息自带的语音 / 音频文件
    // 2) 引用消息里的（用户先发歌，再引用它发 /sing —— 这是主要路径）
    if (!picked && ctx.msg) {
      const quote = ctx.msg.segments?.find((s) => s.type === 'reply');
      const quotedId = Number(quote?.data['id'] ?? 0);
      if (quotedId) {
        const row = this.store.db
          .prepare('SELECT raw_segments FROM messages WHERE message_id=? AND scope=? ORDER BY id DESC LIMIT 1')
          .get(quotedId, ctx.scope) as { raw_segments?: string } | undefined;
        try {
          picked = pickAudioSource(JSON.parse(row?.raw_segments ?? '[]'));
        } catch { /* 老消息没有原始段，走下面的提示 */ }
      }
    }

    // 3) 会话里最近一条用户发来的音频
    // 常见操作是先发文件/语音，再单独发一句 /sing（不带引用）。
    // 这时按「最近发过音频」兜底，比回一句「请引用」顺手得多。
    //
    // 但必须带时间窗：隔了一天再发 /sing 还把昨天的歌翻出来唱，比找不到更让人意外。
    // 窗口给 6 小时，消息条数放宽到 30 —— 用户发完歌可能先聊十几句才想起来点歌。
    if (!picked) picked = this.recentAudio(ctx);

    // 4) 管理员直接给本地路径
    if (!picked && arg && ctx.isAdmin) {
      try {
        bytes = readFileSync(arg);
        ext = (arg.match(AUDIO_FILE_EXT)?.[1] ?? 'wav').toLowerCase();
      } catch { /* 不是本地文件 */ }
    }

    if (!picked && !bytes) {
      return {
        reply: [
          '怎么点歌：把一段有人声的音频发给我（语音，或者直接发 mp3 文件都行），然后发 /sing。',
          '引用那条音频再发 /sing 也可以；不引用就用你最近发过的那一条。',
          '想要纯人声就加一句「纯人声」，想留着配乐就说「带配乐」——不说的话按原样保留伴奏。',
          '想让某首歌以后一句话就能点，发完音频说一句「这首叫雨爱」，之后说「唱雨爱」就行。',
          arg && !ctx.isAdmin ? '（/sing 后面跟路径只有管理员能用）' : '',
        ].filter(Boolean).join('\n'),
      };
    }

    if (picked && !bytes) {
      const got = await this.readAudio(picked, ctx);
      bytes = got.bytes;
      ext = got.ext;
    }

    const source = bytes as Buffer | null;
    if (!source) throw new Error('没有拿到可用的音频');
    if (source.length > MAX_AUDIO_BYTES) throw new Error(`音频太大（超过 ${MAX_AUDIO_BYTES / 1024 / 1024}MB）`);

    const semitones = /^[+-]?\d+$/.test(arg) ? Number(arg) : 0;
    return await this.singBuffer(source, ext, ctx, { semitones, mode });
  }

  /**
   * 真正跑一次转换并把结果打包成发送载荷。
   *
   * 抽出来是因为「直接发音频」和「从点歌本里点」要走完全相同的路径 ——
   * 分离、混音、压 mp3、长音频判定这些逻辑不该有第二份实现。
   */
  private async singBuffer(
    source: Buffer,
    ext: string,
    ctx: Omit<CommandContext, 'arg'>,
    opts: SingOptions,
  ): Promise<CommandPayload> {
    const singing = this.singing;
    if (!singing) return { reply: '唱歌功能没启用（服务未注入）。' };
    const persona = this.personas.resolve(ctx.scope, ctx.userId).persona;
    const { semitones, mode } = opts;

    // 先回一句"开始了"。
    //
    // 整首歌的分离 + 转换要好几分钟，中间没有任何输出；不先应一声，
    // 用户根本分不清是在跑、还是根本没收到（实测就有人等到 8 分钟来问"有在做吗"）。
    // 发失败、甚至 api 上压根没这个方法，都不能挡住真正的转换。
    try {
      await ctx.api?.sendToScope?.(
        ctx.scope,
        mode === 'vocal'
          ? '收到，开始唱了。要先分出人声再换音色，几分钟，唱完直接发你。'
          : '收到，开始唱了。带伴奏的要先分人声，几分钟，唱完直接发你。',
      );
    } catch { /* 提示发不出去不影响转换 */ }

    const result = await singing.convert({
      source,
      ext,
      personaId: persona.id,
      semitones,
      // 没说就按默认：带配乐。纯人声也照样分离，只是不混回去。
      keepBacking: mode !== 'vocal',
    });
    const audio = result.audio;

    // 长音频压成 mp3 再发：137 秒的 wav 有 12 MB，base64 之后 16 MB，
    // 塞进一个 WebSocket 帧太重。mp3 只有 2~3 MB，语音段照样能播。
    //
    // 注意：实测 QQ 能收远超 60 秒的语音，所以这里不是「改发文件」，
    // 只是换个更省带宽的容器，发送方式仍然是语音。
    const tail = [
      semitones ? `移调 ${semitones > 0 ? '+' : ''}${semitones} 半音` : '',
      // 说清楚配乐的去向，否则用户会以为是功能坏了
      backingNote(mode, result),
    ].filter(Boolean).map((s) => `（${s}）`).join('');

    const secs = wavDurationSec(audio);
    if (secs > LONG_AUDIO_SEC) {
      const mp3 = await wavToMp3(audio);
      if (mp3) {
        const stamp = new Date().toISOString().slice(5, 19).replace(/[:T-]/g, '');
        return {
          reply: `唱完了，${Math.round(secs)} 秒。${tail}`,
          audio: { data: mp3, format: 'mp3', longForm: true, name: `sing-${persona.id}-${stamp}.mp3` },
        };
      }
      // 没有 ffmpeg 就发原 wav，顶多慢一点
    }

    return { reply: `唱完了。${tail}`, audio: { data: audio, format: 'wav' } };
  }

  /** 会话里最近一条用户发来的音频（带 6 小时时间窗） */
  private recentAudio(ctx: Omit<CommandContext, 'arg'>): AudioSource | null {
    const rows = this.store.db
      .prepare(
        "SELECT raw_segments FROM messages WHERE scope=? AND user_id=? AND role='user' " +
          'AND raw_segments IS NOT NULL AND created_at >= ? ORDER BY id DESC LIMIT 30',
      )
      .all(ctx.scope, ctx.userId, Date.now() - RECENT_AUDIO_WINDOW_MS) as Array<{ raw_segments: string }>;
    for (const r of rows) {
      try {
        const picked = pickAudioSource(JSON.parse(r.raw_segments));
        if (picked) return picked;
      } catch { /* 坏段跳过 */ }
    }
    return null;
  }

  /**
   * 取出「等确认」状态。
   *
   * 一次性消费：不管这句是不是"对"，问过就清掉 —— 否则用户聊十句之后
   * 突然来一句"对"，就会被理解成要唱歌。
   */
  private takePending(ctx: Omit<CommandContext, 'arg'>): PendingSong | null {
    const key = this.pendingKey(ctx);
    const p = this.pendingConfirm.get(key);
    if (!p) return null;
    this.pendingConfirm.delete(key);
    if (Date.now() - p.at > PENDING_TTL_MS) return null;
    return p;
  }

  /** 确认状态按「会话 + 用户」隔离：群里别人的一句"对"不能替他把歌点了 */
  private pendingKey(ctx: { scope: string; userId: number }): string {
    return `${ctx.scope}#${ctx.userId}`;
  }

  private songById(scope: string, id: number): SongRecord | null {
    return this.songs?.byId(scope, id) ?? null;
  }

  /**
   * 给一首歌起名，存进点歌本。
   *
   * 音频来源和 /sing 完全一致：本条消息自带的 → 会话里最近那条。
   * 存的是**音频本体**，不是路径 —— NapCat 的临时目录会被定期清理。
   */
  private async nameSong(rawName: string, ctx: Omit<CommandContext, 'arg'>): Promise<CommandPayload> {
    if (!this.songs) return { reply: '点歌本没启用。' };
    const name = rawName.trim();
    if (!name) return { reply: '歌名呢？比如「这首叫雨爱司凤版」。' };
    if (!this.singing) return { reply: '唱歌功能没启用（服务未注入）。' };

    const picked = pickAudioSource(ctx.msg?.segments) ?? this.recentAudio(ctx);
    if (!picked) {
      return {
        reply: `没找到要记住的音频。先把「${name}」发给我（语音或 mp3 都行），再说一句「这首叫${name}」。`,
      };
    }

    let got: { bytes: Buffer; ext: string };
    try {
      got = await this.readAudio(picked, ctx);
    } catch (e) {
      return { reply: `记住失败：${(e as Error).message}` };
    }
    if (got.bytes.length > MAX_AUDIO_BYTES) {
      return { reply: `音频太大（超过 ${MAX_AUDIO_BYTES / 1024 / 1024}MB）。` };
    }

    try {
      const rec = this.songs.save(ctx.scope, name, got.bytes, got.ext);
      return {
        reply: `记住了：《${rec.display}》。以后说「唱${rec.display}」我直接唱；名字说得不太一样的话，我会先问一句是不是这首。`,
      };
    } catch (e) {
      return { reply: `记住失败：${(e as Error).message}` };
    }
  }

  /**
   * 点歌。
   *
   * 名字**完全一致就直接唱** —— 用户已经说准了，再回一句"是这首吗"纯属废话。
   * 只有只是"像"（比如他说「雨爱」而库里是「雨爱司凤版」）才确认一次，
   * 因为这时候自作主张替他选，唱错了比不唱更烦。
   */
  private async requestSong(
    hit: SongHit,
    ctx: Omit<CommandContext, 'arg'>,
    mode: SingMode = null,
  ): Promise<CommandPayload> {
    if (!this.singing) return { reply: '唱歌功能没启用（服务未注入）。' };
    const gate = authorizeCommand(this.cfg.trigger, 'sing', ctx.userId);
    if (!gate.allowed) return { reply: gate.reason + '。' };

    if (hit.exact) {
      try {
        return await this.singSong(hit.song, ctx, { semitones: 0, mode });
      } catch (e) {
        return { reply: `唱不了：${(e as Error).message}` };
      }
    }

    // 确认状态里要带上输出方式：用户说的是「唱雨爱 纯人声」，
    // 确认之后也得按纯人声唱，不能退回去带配乐。
    this.pendingConfirm.set(this.pendingKey(ctx), {
      songId: hit.song.id,
      display: hit.song.display,
      at: Date.now(),
      mode,
    });
    return { reply: `你是说《${hit.song.display}》吗？是的话我就唱。` };
  }

  /**
   * 从点歌本里取音频开唱。
   *
   * 走 singBuffer 这条唯一路径，保证「点歌」和「直接发音频」的分离、混音、
   * 长音频压缩逻辑完全一致 —— 否则两边早晚会跑偏。
   */
  private async singSong(
    song: SongRecord,
    ctx: Omit<CommandContext, 'arg'>,
    opts: SingOptions,
  ): Promise<CommandPayload> {
    const p = this.songs?.pathOf(song);
    if (!p) return { reply: `《${song.display}》的音频文件不见了，重发一遍再让我记。` };
    const bytes = readFileSync(p);
    if (bytes.length === 0) return { reply: `《${song.display}》存的文件是空的，重发一遍再让我记。` };

    const out = await this.singBuffer(bytes, song.ext, ctx, opts);
    this.songs?.touch(song.id);
    return out;
  }

  /** 点歌本清单 */
  private songList(ctx: Omit<CommandContext, 'arg'>): string {
    const list = this.songs?.list(ctx.scope) ?? [];
    if (list.length === 0) {
      return '点歌本还是空的。发一首歌给我，再说一句「这首叫雨爱」，我就记住了。';
    }
    return [
      '我会唱这些：',
      ...list.map((s, i) => `${i + 1}. ${s.display}${s.usedCount > 0 ? `（唱过 ${s.usedCount} 次）` : ''}`),
      '说「唱XX」就行。',
    ].join('\n');
  }

  /**
   * 把选中的音频来源落成字节。
   *
   * 语音走 OneBot 的 get_record 转 wav（QQ 语音是 silk/amr，librosa 读不了）；
   * 文件则依次试：段里自带的 url → 段里的本地路径 → get_file 返回的 base64/url/路径。
   * 各家 OneBot 实现对「文件」的支持差异很大，所以这里宁可多试几条路，也不假设某个字段一定有。
   */
  private async readAudio(src: AudioSource, ctx: Omit<CommandContext, 'arg'>): Promise<{ bytes: Buffer; ext: string }> {
    const opts = {
      allowedDirs: this.cfg.speech.allowedDirs,
      maxBytes: MAX_AUDIO_BYTES,
      timeoutMs: 60_000,
    };

    if (src.kind === 'record') {
      const converted = await ctx.api!.getRecord(src.file, 'wav', { timeoutMs: 60_000 });
      const target = converted.url || converted.file || '';
      if (!target) throw new Error('取不到这条语音的音频');
      return { bytes: await readSource(target, opts), ext: 'wav' };
    }

    // mp3/flac/m4a 交给 librosa（libsndfile 1.2 起原生支持 mp3），不用先转码
    const ext = (src.name.match(AUDIO_FILE_EXT)?.[1] ?? 'mp3').toLowerCase();
    const tries: string[] = [];
    if (src.url) tries.push(src.url);
    // 有的实现直接把本地绝对路径塞进 file
    if (src.local && /[\\/]/.test(src.local)) tries.push(src.local);
    if (src.fileId) {
      try {
        const info = await ctx.api!.getFile(src.fileId, { timeoutMs: 60_000 });
        if (info.base64) return { bytes: Buffer.from(info.base64, 'base64'), ext };
        if (info.url) tries.push(info.url);
        if (info.file) tries.push(info.file);
      } catch { /* 私聊文件部分实现不支持 get_file，靠段里的 url 兜底 */ }
    }

    let lastErr: unknown;
    for (const target of [...new Set(tries)]) {
      try {
        if (/^https?:/i.test(target)) return { bytes: await readSource(target, opts), ext };
        // get_file 给的是 NapCat 自己的临时目录，未必在 speech.allowedDirs 里。
        // 这条路径来自 OneBot 而不是用户输入，直接读是安全的（仍然限大小、限普通文件）。
        const local = this.readLocalAudio(target);
        if (local) return { bytes: local, ext };
        return { bytes: await readSource(target, opts), ext };
      } catch (e) {
        lastErr = e;
      }
    }

    // NapCat 的临时文件会被定期清理，隔久了 get_file 可能给回一个已经不存在的路径。
    // 这种情况用户重发一次就好，别让他以为是功能坏了。
    // readSource 里第一句就是 fs.realpath，文件没了会抛 ENOENT，正好用来判类型。
    if (tries.length === 0 || /ENOENT|no such file/i.test(String((lastErr as Error)?.message ?? ''))) {
      throw new Error('这条音频的临时文件已经被清理了，重新发一遍再 /sing 就行');
    }
    throw new Error(`取不到这个文件的音频${lastErr ? `：${(lastErr as Error).message}` : ''}`);
  }

  /** 直接读本地音频；只接受普通文件且不超过上限。 */
  private readLocalAudio(target: string): Buffer | null {
    try {
      const st = statSync(target);
      if (!st.isFile() || st.size > MAX_AUDIO_BYTES) return null;
      return readFileSync(target);
    } catch {
      return null;
    }
  }

  /**
   * 列出 / 切换语音音色。
   *
   * 音色列表来自本地语音服务（OpenAI 兼容）的 /health，写入走本机管理面板的
   * speech.tts.voice，热生效。切换后由 speech-backend 调度器保留，不会被默认
   * 音色覆盖回退。
   */
  private async handleVoice(ctx: CommandContext): Promise<string> {
    const current = this.cfg.speech.tts.voice || '(未设置)';
    let voices: Array<{ id: string; name: string }> = [];
    for (const url of ['http://127.0.0.1:3910/health', 'http://127.0.0.1:3900/v1/audio/voices']) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const doc = (await res.json()) as { voices?: Array<Record<string, unknown>> };
        const list = (doc.voices ?? []).map((v) => ({
          id: String(v['id'] ?? v['voice_id'] ?? ''),
          name: String(v['name'] ?? ''),
        }));
        if (list.length > 0) { voices = list; break; }
      } catch { /* 换下一个入口 */ }
    }

    const arg = ctx.arg.trim();
    if (!arg) {
      if (voices.length === 0) return `当前音色：${current}\n本地语音服务没有响应，暂时列不出音色。`;
      const lines = voices.map((v, i) => `${i + 1}. ${v.name}${v.id === current ? '  ← 当前' : ''}`);
      return [`当前音色：${current}`, '可用音色：', ...lines, '用法：/voice 名字 或 /voice 序号'].join('\n');
    }
    if (voices.length === 0) return '本地语音服务没有响应，暂时不能切换音色。';

    const byIndex = /^\d+$/.test(arg) ? voices[Number(arg) - 1] : undefined;
    const byName = voices.find((v) => v.name === arg) ?? voices.find((v) => v.id === arg);
    const target = byIndex ?? byName;
    if (!target) return `没找到音色「${arg}」。发 /voice 看列表。`;
    if (target.id === current) return `已经是「${target.name}」了。`;

    const port = this.cfg.server?.port ?? 3081;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ patch: { 'speech.tts.voice': target.id } }),
        signal: AbortSignal.timeout(8000),
      });
      const doc = (await res.json()) as { ok?: boolean; error?: string };
      if (!doc.ok) return `切换失败：${doc.error ?? res.status}`;
      return `音色已换成「${target.name}」，下一句起生效。`;
    } catch (e) {
      return `切换失败：${(e as Error).message}`;
    }
  }

  private help(): string {
    const p = this.cfg.persona.commandPrefix;
    return [
      '🐱 可用命令：',
      `${p} <人格id> [keep|new] — 切换人格；保留历史或新开话题`,
      `${p}s — 列出所有人格`,
      '/memory — 查看我记得关于你的什么',
      '/forget <关键词> — 让我忘掉某条记忆',
      '/emotion — 查看你当前的情绪状态',
      '/new [标题] — 开一个新话题（旧话题保留）',
      '/topics — 查看/切换本会话的话题',
      '/stats — 查看统计信息',
      '/help — 显示这条帮助',
      '/remind 10m 喝水 — 创建提醒（也支持明天09:00或日期时间）',
      '/reminders — 查看本会话自己的提醒；/cancelremind <任务ID> — 取消',
      '/daily — 本群最近24小时日报；/daily at 21:00 — 每日定时日报',
      '/sing — 引用一条语音，用当前人格音色唱出来（/sing +3 可升三度）',
      '/sing 纯人声 — 只要人声、去掉配乐；/sing 带配乐 — 保留伴奏（默认）',
      '/sing 列表 — 查看点歌本里都记了哪些歌',
      '私聊里也可以直接说话：「这首叫雨爱司凤版」记一首，「唱雨爱司凤版」直接点',
    ].join('\n');
  }

  private handlePersona(ctx: CommandContext): string {
    if (!this.cfg.persona.commandEnabled) {
      return '（人格切换功能已关闭）';
    }

    // 查看当前人格
    if (!ctx.arg) {
      const { persona, source } = this.personas.resolve(ctx.scope, ctx.userId);
      const sourceLabel: Record<string, string> = {
        session: '本会话设置',
        user: '你的个人设置',
        'config-scope': '配置文件指定',
        default: '默认人格',
      };
      return [
        `当前人格：${persona.emoji} ${persona.name}`,
        `${persona.description}`,
        `（来源：${sourceLabel[source] ?? source}）`,
        '',
        `用 ${this.cfg.persona.commandPrefix} <人格id> 切换，或发 ${this.cfg.persona.commandPrefix}s 看全部。`,
      ].join('\n');
    }

    const args=ctx.arg.toLowerCase().split(/\s+/);
    const target = args[0]!.replace(/^@/, '');
    const mode=args[1]??'keep';
    if(args.length>2 || !['keep','new','--new'].includes(mode)) return '用法：/persona <id> [keep|new]\nkeep保留历史；new新开话题，旧话题保留。';
    if (!this.personas.has(target)) {
      const ids = this.personas.list().map((x) => x.id).join(', ');
      return `没有叫「${target}」的人格。\n可用：${ids}`;
    }

    this.personas.switchForSession(ctx.scope, target, mode === 'keep' ? 'keep' : 'new');

    const persona = this.personas.get(target)!;
    return `人格已切换为 ${persona.emoji} ${persona.name}\n${persona.description}\n${mode === 'keep' ? '历史保留，旧人格回复仅作资料。' : '已新开话题，旧话题可以用 /topics 切回。'}`;
  }

  private async taskCommand(cmd:string,ctx:CommandContext):Promise<string>{
    if(!this.tasks)return '定时任务服务尚未启动';
    if(cmd==='/remind'){const parsed=parseReminder(ctx.arg,this.cfg.app.timezone),task=this.tasks.createReminder(ctx.scope,ctx.userId,parsed.text,parsed.dueAt);return '⏰ 已创建提醒：'+task.text+'\n时间：'+new Date(task.due_at).toLocaleString('zh-CN',{timeZone:task.timezone,hour12:false})+'（'+task.timezone+'）\nID：'+task.id;}
    if(cmd==='/reminders'){const tasks=this.tasks.list(ctx.scope,ctx.isAdmin?undefined:ctx.userId).filter(t=>['pending','running','unknown'].includes(t.state));return tasks.length?tasks.map(t=>t.id+' | '+t.kind+' | '+t.state+' | '+new Date(t.due_at).toLocaleString('zh-CN',{timeZone:t.timezone})+' | '+t.text).join('\n'):'没有待执行任务';}
    if(cmd==='/cancelremind')return this.tasks.cancel(ctx.arg,ctx.scope,ctx.isAdmin?undefined:ctx.userId)?'已取消任务':'任务不存在、无权限或正在执行';
    if(ctx.scopeType!=='group')return '日报只用于群聊';
    if(ctx.arg.startsWith('at ')){if(!ctx.isAdmin)return '定时日报配置仅限管理员';const task=this.tasks.createDaily(ctx.scope,ctx.userId,ctx.arg.slice(3).trim());return '每日'+task.clock+'（'+task.timezone+'）发送本群最近24小时日报；ID：'+task.id;}
    return this.tasks.digest(ctx.scope);
  }

  private listPersonas(): string {
    const list = this.personas.list();
    const current = this.personas.resolve('', 0);
    const lines = ['🎭 可用人格：'];
    for (const p of list) {
      const mark = p.id === current.persona.id ? ' ← 当前默认' : '';
      lines.push(`${p.emoji} ${p.id} — ${p.name}：${p.description}${mark}`);
    }
    lines.push('');
    lines.push(`用 ${this.cfg.persona.commandPrefix} <id> 切换`);
    return lines.join('\n');
  }

  private showMemory(ctx: CommandContext): string {
    const user = this.store.getUser(ctx.userId);
    const facts = this.store.getFactsByUser(ctx.userId, {
      scope: ctx.scope,
      shareableOnly: this.cfg.memory.retrieval.crossScopeSharing === 'identity-facts',
      sharing: this.cfg.memory.retrieval.crossScopeSharing,
      limit: 30,
    });
    if (facts.length === 0) {
      return '我还没有记住关于你的具体事情。多聊聊，我会慢慢记住的～';
    }

    const lines = [`🧠 关于你（${user?.nickname || ctx.userId}）我记得：`];
    const byType = new Map<string, string[]>();
    for (const f of facts) {
      const list = byType.get(f.fact_type) ?? [];
      list.push(f.content);
      byType.set(f.fact_type, list);
    }
    for (const [type, items] of byType) {
      lines.push('');
      lines.push(`【${FACT_TYPE_CN[type] ?? type}】`);
      for (const it of items.slice(0, 8)) lines.push(`· ${it}`);
    }

    const stats = this.store.stats();
    lines.push('');
    lines.push(`（共 ${facts.length} 条关于你的记忆，总计 ${stats.facts} 条）`);
    lines.push('想删掉某条？发 /forget <关键词>');
    return lines.join('\n');
  }

  private forget(ctx: CommandContext): string {
    if (!ctx.arg) return '用法：/forget <关键词>\n例如：/forget 可乐';
    const kw = ctx.arg;
    const facts = this.store.getFactsByUser(ctx.userId, { scope:ctx.scope, sharing:this.cfg.memory.retrieval.crossScopeSharing, shareableOnly:this.cfg.memory.retrieval.crossScopeSharing==='identity-facts', limit:500 });
    const matched = facts.filter((f) => f.content.includes(kw) || f.keywords.includes(kw));
    if (matched.length === 0) return `没找到包含「${kw}」的记忆。`;
    for (const f of matched) this.store.deleteFact(f.id);
    this.log.info({ userId: ctx.userId, keyword: kw, deleted: matched.length }, '用户删除记忆');
    return `已忘掉 ${matched.length} 条关于「${kw}」的记忆：\n${matched.map((f) => `· ${f.content}`).join('\n')}`;
  }

  /**
   * /new [标题] —— 开一个新话题。
   * 旧话题不会丢，只是从此不再进入上下文；可用 /topics 切回。
   */
  private newTopic(ctx: CommandContext): string {
    const title = ctx.arg?.trim() || '';
    const id = this.store.newConversation(ctx.scope, title);
    const conv = this.store.getConversation(id);
    return [
      `已开新话题：${conv?.title ?? '新话题'}`,
      '（之前的话题都保留了，发 /topics 可以切回去）',
      '这一条之后说的内容都会算在新话题里。',
    ].join('\n');
  }

  /** /topics —— 列出本会话的话题，可带序号切换 */
  private listTopics(ctx: CommandContext): string {
    const list = this.store.listConversations(ctx.scope, { includeArchived: true });
    if (list.length === 0) return '还没有任何话题。';

    const current = this.store.currentConversationId(ctx.scope);
    const lines = [`💬 本会话共有 ${list.length} 个话题：`, ''];
    list.forEach((c, i) => {
      const mark = c.id === current ? ' ← 当前' : '';
      const when = new Date(c.last_active).toLocaleDateString('zh-CN');
      const tokens = c.token_usage > 0 ? ` ｜ ${c.token_usage} tokens` : '';
      const arch = c.archived ? '（已归档）' : '';
      lines.push(`${i + 1}. ${c.title || '未命名'}${arch} ｜ ${c.message_count} 条 ｜ ${when}${tokens}${mark}`);
    });
    lines.push('');
    lines.push('发 /topics <序号> 切换，或 /new <标题> 开新话题。');

    // 带参数就切换
    const idx = Number(ctx.arg?.trim());
    if (Number.isFinite(idx) && idx >= 1 && idx <= list.length) {
      const target = list[idx - 1]!;
      const ok = this.store.switchConversation(ctx.scope, target.id);
      return (
        (ok ? `已切到话题：${target.title || '未命名'}\n\n` : '切换失败。\n\n') +
        lines.join('\n')
      );
    }
    if (ctx.arg?.trim()) {
      lines.unshift(`没有第 ${ctx.arg.trim()} 个话题。`, '');
    }
    return lines.join('\n');
  }

  private showEmotion(ctx: CommandContext): string {    const state = this.store.getEmotionState(ctx.userId, ctx.scope);
    if (!state) return '我还没分析出你的情绪状态。多聊几句吧～';
    const label = EMOTION_LABELS_CN[state.label] ?? state.label;
    const bar = (v: number, lo: number, hi: number) => {
      const n = Math.round(((v - lo) / (hi - lo)) * 10);
      return '█'.repeat(Math.max(0, Math.min(10, n))) + '░'.repeat(10 - Math.max(0, Math.min(10, n)));
    };
    return [
      `📊 你当前的情绪状态：${label}`,
      '',
      `效价(好坏) ${bar(state.valence, -1, 1)} ${state.valence.toFixed(2)}`,
      `唤醒(激动) ${bar(state.arousal, 0, 1)} ${state.arousal.toFixed(2)}`,
      `支配(掌控) ${bar(state.dominance, 0, 1)} ${state.dominance.toFixed(2)}`,
      `强度      ${bar(state.intensity, 0, 1)} ${state.intensity.toFixed(2)}`,
      '',
      `（基于最近 ${state.samples} 次分析，置信度 ${(state.confidence * 100).toFixed(0)}%）`,
    ].join('\n');
  }

  private stats(): string {
    const s = this.store.stats();
    const usage = this.store.stats();
    void usage;
    return [
      '📈 统计信息：',
      `用户 ${s.users} 人`,
      `会话 ${s.sessions} 个`,
      `消息 ${s.messages} 条`,
      `长期记忆 ${s.facts} 条`,
      `摘要 ${s.summaries} 条`,
      `情绪记录 ${s.emotionRecords} 条`,
    ].join('\n');
  }
}
