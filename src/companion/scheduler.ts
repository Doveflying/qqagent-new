/**
 * Companion 后台调度器
 *
 * 原项目里有三套主动消息：群内接话（事件驱动）、定时提醒（DB 状态机 + 1s 轮询）、
 * 独立脚本主动私聊（外部 cron + state 文件）。Companion 是"一个人对着几个好友"
 * 的桌面应用，最贴近第三套，所以判据照 scripts/proactive-dm.mjs 抄：
 *   每天随机一个目标时刻 → 每日上限 → 两条最小间隔 → 用户还在聊就顺延
 *   → 活跃时段 → 失败退避与当天熔断。
 * 另外补了原项目没有的两条：太久没聊才找你、上一条主动消息没被回就不连发。
 *
 * 定时器形态抄 src/tasks/scheduled.ts：setInterval + unref + running 重入锁，
 * 状态落在 companion.db 的 settings/proactive_log，重启不会重复发。
 *
 * 同一条 tick 里还干两件原本挂在 HTTP 请求上的事：
 *   - 太久没更新自动补一条动态（原来只有前端打开空间页才触发）
 *   - 认领「动态评论回复」待办（原来是 void 一个异步，请求断/进程退就丢）
 */
import type { ChatEngine } from './chat.js';
import { errorDetails } from '../core/logger.js';
import { generateCommentReply } from './personaGen.js';
import { composeMoment, type MomentDeps } from './moments.js';

export interface ProactiveLevel {
  label: string;
  perDay: number;
  minGapHours: number;
  activeFrom: string;
  activeTo: string;
  /** 用户 N 分钟内说过话就不插嘴，并把今天的目标时刻往后挪 */
  skipIfUserActiveMinutes: number;
  /** 距上次聊天至少这么久，才值得主动找你 */
  idleHours: number;
}

/** 四档活跃度，照 src/server/api.ts 的 PROACTIVE_PRESETS 收成桌面版参数 */
export const PROACTIVE_LEVELS: Record<string, ProactiveLevel> = {
  quiet: {
    label: '安静', perDay: 1, minGapHours: 12, activeFrom: '12:00', activeTo: '21:00',
    skipIfUserActiveMinutes: 90, idleHours: 6,
  },
  normal: {
    label: '正常', perDay: 2, minGapHours: 8, activeFrom: '10:30', activeTo: '23:00',
    skipIfUserActiveMinutes: 45, idleHours: 3,
  },
  active: {
    label: '活跃', perDay: 4, minGapHours: 4, activeFrom: '09:00', activeTo: '23:30',
    skipIfUserActiveMinutes: 25, idleHours: 1.5,
  },
  wild: {
    label: '话多', perDay: 8, minGapHours: 2, activeFrom: '08:00', activeTo: '23:59',
    skipIfUserActiveMinutes: 10, idleHours: 0.5,
  },
};

export interface SchedulerDeps extends MomentDeps {
  engine: () => ChatEngine;
  myName: () => string;
  setting: (key: string, fallback?: string) => string;
  setSetting: (key: string, value: string) => void;
}

interface ProactiveState {
  dayKey: string;
  count: number;
  targetAt: number;
  lastAt: number;
  failCount: number;
  lastAttemptAt: number;
}

const TICK_MS = 30_000;
const BOOT_DELAY_MS = 3_000;
const MOMENT_GAP = 5 * 3600_000;
const AUTO_MOMENT_MIN_GAP = 60 * 60_000;
const FAIL_BACKOFF_MS = 30 * 60_000;
const MAX_FAIL_PER_DAY = 3;

function shanghaiDayKey(now: number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(now));
}

function shanghaiMinutes(now: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(now));
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

function minutesOf(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

/** 在活跃窗口内随机挑一个时刻；秒也随机，避免每天都卡在同一分钟 */
function pickTargetToday(dayKey: string, level: ProactiveLevel): number {
  const from = minutesOf(level.activeFrom);
  const to = minutesOf(level.activeTo);
  const span = Math.max(1, to - from);
  const pick = from + Math.floor(Math.random() * span);
  const ss = Math.floor(Math.random() * 60);
  const hh = String(Math.floor(pick / 60)).padStart(2, '0');
  const mm = String(pick % 60).padStart(2, '0');
  return new Date(`${dayKey}T${hh}:${mm}:${String(ss).padStart(2, '0')}+08:00`).getTime();
}

function blankState(dayKey: string, level: ProactiveLevel): ProactiveState {
  return {
    dayKey,
    count: 0,
    targetAt: pickTargetToday(dayKey, level),
    lastAt: 0,
    failCount: 0,
    lastAttemptAt: 0,
  };
}

function readState(raw: string, dayKey: string, level: ProactiveLevel): ProactiveState {
  try {
    const s = JSON.parse(raw) as Partial<ProactiveState>;
    if (s.dayKey === dayKey && typeof s.count === 'number') {
      return {
        dayKey,
        count: s.count,
        targetAt: Number(s.targetAt) || pickTargetToday(dayKey, level),
        lastAt: Number(s.lastAt) || 0,
        failCount: Number(s.failCount) || 0,
        lastAttemptAt: Number(s.lastAttemptAt) || 0,
      };
    }
  } catch {
    /* 状态坏了就当新的一天重来 */
  }
  return blankState(dayKey, level);
}

export class CompanionScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private stopped = true;
  private lastTickAt = 0;
  private lastError = '';

  constructor(private readonly deps: SchedulerDeps) {}

  private stateKey(characterId: string): string {
    return `proactiveState:${characterId}`;
  }

  private level(): ProactiveLevel {
    return PROACTIVE_LEVELS[this.deps.setting('proactiveLevel', 'normal')] ?? PROACTIVE_LEVELS.normal!;
  }

  private enabled(): boolean {
    return this.deps.setting('proactiveEnabled', '1') === '1';
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const revived = this.deps.store.resetStalePendingReplies(Date.now() - 2 * 60_000);
    if (revived) this.deps.log.info({ count: revived }, '重启后恢复了卡住的评论回复待办');

    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.bootTimer = setTimeout(() => void this.tick(), BOOT_DELAY_MS);
    this.bootTimer.unref();
    this.deps.log.info(
      { tickMs: TICK_MS, enabled: this.enabled(), level: this.level().label },
      'Companion 后台调度器已启动',
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  /** 重入锁：上一轮没跑完不叠加，避免同一条主动消息被生成两遍 */
  async tick(): Promise<void> {
    if (this.stopped || this.running) return this.running ?? undefined;
    this.running = this.runOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async runOnce(): Promise<void> {
    this.lastTickAt = Date.now();
    try {
      await this.processPendingCommentReplies();
      await this.maybeGenerateMoment();
      await this.runProactive();
    } catch (e) {
      this.lastError = (e as Error).message;
      this.deps.log.warn({ ...errorDetails(e) }, '后台调度 tick 失败');
    }
  }

  status() {
    return {
      running: !this.stopped,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      enabled: this.enabled(),
      level: this.deps.setting('proactiveLevel', 'normal'),
      levelInfo: this.level(),
      pendingReplies: this.deps.store.countPendingCommentReplies(),
      recent: this.deps.store.listProactiveRecent(8).map((r) => ({
        ...r,
        name: this.deps.store.getCharacter(r.characterId)?.name ?? '',
      })),
    };
  }

  // ==================== 主动消息 ====================

  /** 返回 null 表示可以发，字符串表示被哪道闸门拦下 */
  private gate(
    characterId: string,
    state: ProactiveState,
    level: ProactiveLevel,
    now: number,
    dayKey: string,
  ): string | null {
    const perDay = level.perDay;
    const minGapMs = level.minGapHours * 3600_000;
    const quietMs = level.skipIfUserActiveMinutes * 60_000;

    if (state.count >= perDay) return `今天已经主动找过 ${state.count} 次（上限 ${perDay}）`;
    if (state.failCount >= MAX_FAIL_PER_DAY) return '今天生成失败太多次，先歇一天';
    if (state.lastAttemptAt && now - state.lastAttemptAt < FAIL_BACKOFF_MS) return '距上次失败不到 30 分钟，退避中';
    if (state.lastAt && now - state.lastAt < minGapMs) return `距上一条主动消息不到 ${level.minGapHours} 小时`;

    // 你正在聊天就别插嘴：把目标时刻往后挪，今天还有机会
    const lastUser = this.deps.store.lastUserMessageAt(characterId);
    if (lastUser && now - lastUser < quietMs) {
      const next = state.targetAt + 30 * 60_000;
      // 只在今天之内顺延；跨过午夜就别挪了，否则会把目标时刻推到明天凌晨
      if (shanghaiDayKey(next) === dayKey && shanghaiMinutes(next) < minutesOf(level.activeTo)) {
        state.targetAt = next;
      }
      return `你 ${Math.ceil((quietMs - (now - lastUser)) / 60000)} 分钟前还在说话，不打扰`;
    }

    if (now < state.targetAt) return '还没到今天随机挑的时刻';
    const mins = shanghaiMinutes(now);
    if (mins < minutesOf(level.activeFrom) || mins > minutesOf(level.activeTo)) return '不在活跃时段';

    // 太久没聊才找你 —— 刚放下手机就弹消息会很打扰
    const ch = this.deps.store.getCharacter(characterId);
    if (ch && now - ch.lastMessageAt < level.idleHours * 3600_000) return '刚聊过没多久';

    // 上一条是她主动发的、你还没回，就别自言自语连发
    const last = this.deps.store.lastMessage(characterId);
    if (last?.proactive) return '上一条主动消息还没被回复';

    // 每小时最多一条，防止档位调高后短时间刷屏
    if (this.deps.store.countProactiveSince(characterId, now - 3600_000) >= 1) return '这一小时已经发过';

    return null;
  }

  private async sendProactive(characterId: string, reason: string): Promise<{ content: string; messageId: number }> {
    // 二次复核：生成要花十几秒，期间用户可能刚好发消息进来（照 reply.ts 的做法）
    const lastUserBefore = this.deps.store.lastUserMessageAt(characterId);
    const result = await this.deps.engine().proactive(characterId, reason);
    const lastUserAfter = this.deps.store.lastUserMessageAt(characterId);
    if (lastUserAfter > lastUserBefore) {
      this.deps.log.info({ character: characterId }, '生成期间用户发消息了，主动消息作废');
      // 已经落库了，整条撤销（消息、日志、预览、未读一起回退）
      this.deps.store.deleteMessage(result.messageId);
      throw new Error('生成期间用户发消息了，本次作废');
    }
    return result;
  }

  async runProactive(opts: { force?: boolean; characterId?: string } = {}): Promise<{ sent: string[]; skipped: string[] }> {
    const sent: string[] = [];
    const skipped: string[] = [];
    if (!opts.force && !this.enabled()) return { sent, skipped };

    const level = this.level();
    const now = Date.now();
    const dayKey = shanghaiDayKey(now);
    const chars = opts.characterId
      ? this.deps.store.listCharacters().filter((c) => c.id === opts.characterId)
      : this.deps.store.listCharacters();

    for (const ch of chars) {
      const key = this.stateKey(ch.id);
      let state = readState(this.deps.setting(key), dayKey, level);
      if (state.dayKey !== dayKey) state = blankState(dayKey, level);

      if (!opts.force) {
        const blocked = this.gate(ch.id, state, level, now, dayKey);
        if (blocked) {
          skipped.push(`${ch.name}：${blocked}`);
          this.deps.setSetting(key, JSON.stringify(state));
          continue;
        }
      }

      const reason = opts.force
        ? '手动触发'
        : `${level.label}档 · ${shanghaiMinutes(now) >= 18 * 60 ? '晚上' : '白天'} · ${state.count + 1}/${level.perDay}`;
      try {
        const r = await this.sendProactive(ch.id, reason);
        sent.push(`${ch.name}：${r.content}`);
        state.count += 1;
        state.lastAt = Date.now();
        state.failCount = 0;
        state.lastAttemptAt = 0;
        this.deps.log.info({ character: ch.name, content: r.content, reason }, '她主动找你说了句话');
      } catch (e) {
        const msg = (e as Error).message;
        state.failCount += 1;
        state.lastAttemptAt = Date.now();
        this.lastError = msg;
        skipped.push(`${ch.name}：生成失败 ${msg}`);
        this.deps.log.warn({ ...errorDetails(e), character: ch.name }, '主动消息生成失败');
      }
      this.deps.setSetting(key, JSON.stringify(state));
    }
    return { sent, skipped };
  }

  /** 给 API 用：立刻让她主动说一句，跳过所有闸门，方便验证链路 */
  async triggerNow(characterId?: string) {
    const id = characterId ?? this.deps.store.listCharacters()[0]?.id;
    if (!id) return { sent: [], skipped: ['还没有好友'] };
    return this.runProactive({ force: true, characterId: id });
  }

  // ==================== 空间动态 ====================

  async maybeGenerateMoment(force = false): Promise<boolean> {
    if (!force && this.deps.setting('autoMomentEnabled', '1') !== '1') return false;
    const now = Date.now();
    const latest = this.deps.store.latestMomentAtAll();
    if (!force && latest && now - latest < MOMENT_GAP) return false;
    const lastAuto = Number(this.deps.setting('autoMomentLastAt', '0')) || 0;
    if (!force && now - lastAuto < AUTO_MOMENT_MIN_GAP) return false;

    try {
      await composeMoment(this.deps);
      this.deps.setSetting('autoMomentLastAt', String(now));
      return true;
    } catch (e) {
      this.deps.log.warn({ ...errorDetails(e) }, '后台自动补动态失败');
      return false;
    }
  }

  // ==================== 动态评论回复 ====================

  async processPendingCommentReplies(): Promise<number> {
    const tasks = this.deps.store.claimPendingCommentReplies(4);
    let done = 0;
    for (const t of tasks) {
      try {
        const ch = this.deps.store.getCharacter(t.characterId);
        if (!ch) {
          this.deps.store.finishPendingCommentReply(t.id);
          continue;
        }
        const comments = this.deps.store.listComments(t.momentId);
        const mine = comments.find((c) => c.id === t.commentId);
        if (!mine) {
          this.deps.store.finishPendingCommentReply(t.id);
          continue;
        }
        // 重启恢复时可能已经回过一次，别重复回
        const already = comments.some((c) => c.author === ch.id && c.createdAt >= mine.createdAt);
        if (already) {
          this.deps.store.finishPendingCommentReply(t.id);
          continue;
        }
        const moment = this.deps.store.listMoments(200).find((m) => m.id === t.momentId);
        const reply = await generateCommentReply(this.deps.pm, this.deps.fallback, {
          name: ch.name,
          rawSystemPrompt: ch.rawSystemPrompt,
          speakingStyle: ch.speakingStyle,
          moment: moment?.content ?? '',
          comment: mine.content,
        });
        if (reply) this.deps.store.addComment(t.momentId, ch.id, reply);
        this.deps.store.finishPendingCommentReply(t.id);
        done++;
      } catch (e) {
        this.deps.store.failPendingCommentReply(t.id, (e as Error).message);
        this.deps.log.warn({ ...errorDetails(e), task: t.id }, '评论回复生成失败，会重试');
      }
    }
    return done;
  }
}
