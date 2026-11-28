/**
 * 唱歌（歌声转换）服务
 *
 * 用 Seed-VC 的 f0 条件模型做零样本歌声转换：
 * 输入一段「有人唱」的音频，输出「用当前人格音色唱同一首歌」。
 *
 * 为什么必须走 f0 条件分支：
 *   普通语音转换只保留内容，音高会跟着源说话人走，唱出来是跑调的。
 *   f0 条件（44kHz 模型 + RMVPE 提取音高）才能保住旋律。
 *
 * 进程模型：每次转换 spawn 一个 python，跑完即退。
 * GPU 显存只有 8GB，加载一次约 3~4GB，所以用信号量串行化，
 * 避免两个人同时点歌把显存打爆。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from '../core/logger.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 向上找到仓库根。
 *
 * 不能写死 `../..`：源码跑在 src/llm/ 下是两级，编译后跑在 dist/src/llm/ 下是三级，
 * 写死会在其中一种形态下把 .svc-env 指到 dist 里去。
 * 以 package.json 的 name 作为锚点，两种形态都能定位。
 */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    // dist/ 里也有个同名的 package.json，光看 name 会停在 dist。
    // 真正的仓库根一定有 config/app.yaml 和 tools/ 目录。
    const isRoot =
      fs.existsSync(path.join(dir, 'package.json')) &&
      fs.existsSync(path.join(dir, 'config', 'app.yaml')) &&
      fs.existsSync(path.join(dir, 'tools'));
    if (isRoot) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start, '..', '..');
}

const REPO = findRepoRoot(HERE);
const SEEDVC = path.join(REPO, 'tools', 'seed-vc-main');
const VENV_PY = path.join(REPO, '.svc-env', 'Scripts', 'python.exe');
const VOICE_DIR = path.join(REPO, 'voices');
const REF_FALLBACK = path.join(REPO, 'refs', 'voice.wav');

export interface SingingRequest {
  /** 源音频（唱歌片段），任意 librosa 能解码的格式 */
  source: Buffer;
  /** 源文件扩展名，仅用于落临时文件；默认 wav */
  ext?: string;
  /** 人格 id，用来找 voices/<id>-ref.wav */
  personaId: string;
  /** 半音移调：正数升高。变声期/音域不匹配时用 */
  semitones?: number;
  /** 扩散步数：越多越细，30~50 适合唱歌 */
  steps?: number;
  /**
   * 保留伴奏（默认 true）。
   *
   * Seed-VC 只重建"一个人的嗓音"，整轨里的鼓、贝斯、和弦会被丢掉，
   * 所以带伴奏的歌必须先分离人声、只转换人声、再混回去。
   *
   * 关掉 = 只要纯人声。注意**仍然要分离**：直接转整轨，输出里会带着
   * 被 Seed-VC 揉糊的乐器残留，既不是纯人声也不是原伴奏，最难听。
   */
  keepBacking?: boolean;
  signal?: AbortSignal;
}

export interface SingingResult {
  /** 成品音频（wav） */
  audio: Buffer;
  /** 是否走了「分离 + 混回」流程 */
  keptBacking: boolean;
  /** 伴奏/人声响度比，排障用；未分离时为 0 */
  backingRatio: number;
  /**
   * 分离这一步的结局，决定回复怎么说。
   *
   *   ok          分离成功，输入确实带伴奏
   *   dry         分离成功但伴奏轨几乎为空 —— 输入本来就是干声
   *   failed      想分离但失败了（OOM/权重缺失），退回直接转换
   *   unavailable 没装 demucs，压根没法分离
   *
   * 需要这个字段是因为「纯人声」和「带配乐」两种请求下，
   * 同一个 keptBacking=false 可能意味着完全不同的三件事，
   * 不区分就只能说一句含糊的"唱完了"。
   */
  splitNote: 'ok' | 'dry' | 'failed' | 'unavailable';
}

/** svc_split.py 的输出 */
interface SplitResult {
  vocals: string;
  instrumental: string;
  sr: number;
  vocalRms: number;
  instRms: number;
  instRatio: number;
  seconds: number;
}

/**
 * 伴奏/人声响度比低于这个值，就当这段音频本来就是干声。
 *
 * 实测：带伴奏的整曲是 2.33，纯人声录的通常 < 0.1。
 * 0.3 留足余量 —— 宁可多混一次（伴奏很轻，混了也听不出差别），
 * 也不要把干声硬塞进 demucs 引入分离伪影。
 */
const MIN_BACKING_RATIO = 0.3;

/**
 * 各步骤的超时（毫秒）。
 *
 * 转换耗时和音频长度基本成正比（实测 137 秒的歌约 220 秒，RTF≈1.6），
 * 但会被 GPU 争用拖慢 —— 实测同一首 154 秒的歌跑了 7 分 59 秒还没完，
 * 正好卡在原来写死的 8 分钟上被强杀，用户白等一场。
 * 所以按「分离出的人声有多长」动态给，留足 6 倍余量。
 */
const SPLIT_TIMEOUT_MS = 15 * 60_000;
const MIX_TIMEOUT_MS = 5 * 60_000;
const CONVERT_MIN_TIMEOUT_MS = 15 * 60_000;
const CONVERT_RTF_BUDGET = 6;

/**
 * 转换步的超时预算。
 *
 * 导出是为了让测试能锁住「长歌不能被 8 分钟砍掉」这个行为 ——
 * 之前写死 8 分钟，一首 154 秒的歌跑到 7 分 59 秒被强杀，白等一场。
 */
export function convertTimeoutMs(audioSeconds: number): number {
  if (!Number.isFinite(audioSeconds) || audioSeconds <= 0) return CONVERT_MIN_TIMEOUT_MS;
  return Math.max(CONVERT_MIN_TIMEOUT_MS, audioSeconds * CONVERT_RTF_BUDGET * 1000);
}

export interface SingingStatus {
  ok: boolean;
  reason?: string;
  device?: string;
}

export class SingingService {
  /** 同一时刻只允许一个转换任务 */
  private busy = false;
  /** 最近一次失败原因（面板/日志排障用） */
  lastError: string | null = null;

  constructor(
    private readonly log: Logger,
    /** 单次转换超时（毫秒） */
    private readonly timeoutMs = 8 * 60_000,
  ) {}

  /** 环境自检：venv、仓库、模型权重是否都在 */
  status(): SingingStatus {
    if (!fs.existsSync(VENV_PY)) return { ok: false, reason: `缺少 Python 环境：${VENV_PY}（先跑 svc-setup.cmd）` };
    if (!fs.existsSync(SEEDVC)) return { ok: false, reason: `缺少 Seed-VC：${SEEDVC}` };
    const dl = path.join(SEEDVC, 'checkpoints', '_dl');
    // 权重至少几十 MB，配置文件只有几 KB —— 门槛分开设，别把 yml 当残缺。
    // whisper-small / bigvgan 在子目录里，同样是唱歌必需的：漏检会让 /sing
    // 先回"准备好了"，然后在真正推理时才炸。
    const need: Array<[string, number]> = [
      ['DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth', 1024 * 1024],
      ['config_dit_mel_seed_uvit_whisper_base_f0_44k.yml', 128],
      ['rmvpe.pt', 1024 * 1024],
      [path.join('whisper-small', 'model.safetensors'), 100 * 1024 * 1024],
      [path.join('whisper-small', 'config.json'), 128],
      [path.join('bigvgan-v2-44k', 'bigvgan_generator.pt'), 50 * 1024 * 1024],
      [path.join('bigvgan-v2-44k', 'config.json'), 128],
    ];
    for (const [f, minBytes] of need) {
      const p = path.join(dl, f);
      if (!fs.existsSync(p)) return { ok: false, reason: `缺少唱歌模型：${f}` };
      if (fs.statSync(p).size < minBytes) return { ok: false, reason: `模型文件不完整：${f}` };
    }
    return { ok: true, device: 'cuda/cpu 自动' };
  }

  /** 找该人格的参考音色 */
  referenceFor(personaId: string): string | null {
    const candidates = [
      path.join(VOICE_DIR, `${personaId}-ref.wav`),
      path.join(REPO, 'refs', `${personaId}-ref.wav`),
      REF_FALLBACK,
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  }

  async convert(req: SingingRequest): Promise<SingingResult> {
    const st = this.status();
    if (!st.ok) throw new Error(st.reason ?? '唱歌环境未就绪');
    if (this.busy) throw new Error('正在唱上一首，等它唱完再点');

    const reference = this.referenceFor(req.personaId);
    if (!reference) throw new Error('找不到参考音色（voices/ 下没有对应的 -ref.wav）');

    this.busy = true;
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qqagent-sing-'));
    const src = path.join(dir, `source.${(req.ext ?? 'wav').replace(/[^a-z0-9]/gi, '') || 'wav'}`);
    const outDir = path.join(dir, 'out');
    try {
      await fsp.writeFile(src, req.source);
      await fsp.mkdir(outDir, { recursive: true });
      const started = Date.now();

      // 1) 先分离。两种输出都得先分：
      //    - 带配乐：只有拿人声轨去转换，配乐才留得住
      //    - 纯人声：直接转整轨，输出会带着被 Seed-VC 揉糊的乐器残留，
      //      既不是纯人声也不是原伴奏，是最难听的中间态
      //    干声分离出来的伴奏轨几乎是空的（instRatio 很小），这时直接用原音频转换，
      //    免得白白引入分离伪影。
      const wantBacking = req.keepBacking !== false;
      let convertFrom = src;
      let split: SplitResult | null = null;
      let splitNote: SingingResult['splitNote'] = 'unavailable';
      if (this.canSplit()) {
        try {
          split = await this.split(src, path.join(dir, 'stems'), req.signal);
          if (split.instRatio >= MIN_BACKING_RATIO) {
            convertFrom = split.vocals;
            splitNote = 'ok';
          } else {
            split = null; // 基本是干声，别多此一举
            splitNote = 'dry';
          }
        } catch (e) {
          // 分离失败不该让整件事失败：退回直接转换，只是配乐会丢
          this.log.warn({ err: (e as Error).message }, '人声分离失败，改为直接转换');
          split = null;
          splitNote = 'failed';
        }
      }

      // 2) 转换。时长已知（分离给过 seconds），据此估超时
      const vocal = await this.convertOne(convertFrom, reference, outDir, req, split?.seconds ?? 0);

      // 3) 带配乐才混回。响度按原人声轨对齐，保住原本的人声/伴奏比例。
      if (split && wantBacking) {
        const mixed = await this.mix(vocal, split, dir, req.signal);
        this.log.info(
          {
            persona: req.personaId,
            steps: req.steps ?? 30,
            ms: Date.now() - started,
            kb: Math.round(mixed.length / 1024),
            backing: Number(split.instRatio.toFixed(2)),
          },
          '🎤 唱歌转换完成（保留伴奏）',
        );
        this.lastError = null;
        return { audio: mixed, keptBacking: true, backingRatio: split.instRatio, splitNote };
      }

      this.log.info(
        {
          persona: req.personaId,
          steps: req.steps ?? 30,
          ms: Date.now() - started,
          kb: Math.round(vocal.length / 1024),
          split: splitNote,
          backing: Number((split?.instRatio ?? 0).toFixed(2)),
        },
        wantBacking ? '🎤 唱歌转换完成' : '🎤 唱歌转换完成（纯人声）',
      );
      this.lastError = null;
      return { audio: vocal, keptBacking: false, backingRatio: split?.instRatio ?? 0, splitNote };
    } catch (e) {
      this.lastError = (e as Error).message;
      throw e;
    } finally {
      this.busy = false;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** 分离人声/伴奏（demucs）。权重缺失或没装 demucs 时返回 null。 */
  private canSplit(): boolean {
    if (!fs.existsSync(path.join(SEEDVC, 'svc_split.py'))) return false;
    return true;
  }

  private async split(src: string, outDir: string, signal?: AbortSignal): Promise<SplitResult> {
    const stdout = await this.run(['svc_split.py', src, outDir], signal, true, SPLIT_TIMEOUT_MS);
    const line = stdout.split(/\r?\n/).find((l) => l.startsWith('SPLIT_JSON '));
    if (!line) throw new Error('分离没有返回结果');
    return JSON.parse(line.slice('SPLIT_JSON '.length)) as SplitResult;
  }

  private async mix(vocal: Buffer, split: SplitResult, dir: string, signal?: AbortSignal): Promise<Buffer> {
    const vocalPath = path.join(dir, 'converted-vocal.wav');
    await fsp.writeFile(vocalPath, vocal);
    const out = path.join(dir, 'mixed.wav');
    await this.run(['svc_mix.py', vocalPath, split.vocals, split.instrumental, out], signal, false, MIX_TIMEOUT_MS);
    return fsp.readFile(out);
  }

  /** 跑一次 inference.py，返回产出音频 */
  private async convertOne(
    from: string,
    reference: string,
    outDir: string,
    req: SingingRequest,
    /** 音频时长（秒），用来估超时；未知传 0 走最小超时 */
    seconds: number,
  ): Promise<Buffer> {
    const steps = Math.min(80, Math.max(10, req.steps ?? 30));
    const args = [
      'inference.py',
      '--source', from,
      '--target', reference,
      '--output', outDir,
      '--f0-condition', 'True',
      '--diffusion-steps', String(steps),
    ];
    if (req.semitones) args.push('--semi-tone-shift', String(req.semitones));
    await this.run(args, req.signal, false, convertTimeoutMs(seconds));

    const produced = (await fsp.readdir(outDir)).filter((f) => f.endsWith('.wav'));
    if (produced.length === 0) throw new Error('推理没有产出音频');
    // 目录里可能留着上一轮的产物，取最新的那个
    const withTime = await Promise.all(
      produced.map(async (f) => ({ f, t: (await fsp.stat(path.join(outDir, f))).mtimeMs })),
    );
    withTime.sort((a, b) => b.t - a.t);
    return fsp.readFile(path.join(outDir, withTime[0]!.f));
  }

  /**
   * 跑一个 Python 脚本。
   *
   * capture=true 时返回 stdout（分离脚本要靠它把结果路径传回来）；
   * 默认只关心退出码，stdout 逐行写 debug 日志。
   */
  private run(args: string[], signal?: AbortSignal, capture = false, timeoutMs = this.timeoutMs): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(VENV_PY, args, {
        cwd: SEEDVC,
        env: {
          ...process.env,
          // 权重已经在 checkpoints/_dl 里，禁止再去 HF 校验，避免卡网络
          HF_HUB_OFFLINE: '1',
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`唱歌超时（>${Math.round(timeoutMs / 60000)} 分钟）`));
      }, timeoutMs);
      const onAbort = () => { child.kill('SIGKILL'); reject(new Error('已取消')); };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (b: Buffer) => {
        const text = b.toString('utf8');
        if (capture) { stdout = (stdout + text).slice(-20000); return; }
        const line = text.trim();
        if (line) this.log.debug({ line: line.slice(0, 200) }, 'svc');
      });
      child.stderr?.on('data', (b: Buffer) => {
        stderr = (stderr + b.toString('utf8')).slice(-4000);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`启动 Python 失败：${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) return resolve(stdout);
        const tail = stderr.split('\n').filter(Boolean).slice(-3).join(' | ');
        reject(new Error(`推理失败（退出码 ${code}）：${tail.slice(0, 300)}`));
      });
    });
  }
}
