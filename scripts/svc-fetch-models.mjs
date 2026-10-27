// 补齐唱歌功能需要的全部模型权重
//
//   node scripts/svc-fetch-models.mjs           # 缺什么下什么
//   node scripts/svc-fetch-models.mjs --check   # 只体检，不下载
//
// 需要的东西（总计约 2.4 GB）：
//   DiT f0-44k 主模型   782 MB   Seed-VC 的歌声转换权重（保住音高）
//   rmvpe.pt            172 MB   音高提取器
//   whisper-small       922 MB   内容编码器（只取 safetensors，见下）
//   bigvgan 44khz       466 MB   声码器
//
// 为什么全部走 curl 分片、不用 huggingface_hub：
//   1. hf-mirror 背后是 Xet CAS，SDK 失败重试会把已经下好的 700MB 清零；
//   2. snapshot_download 会把 whisper 的 pytorch_model.bin / flax / tf 三种
//      等价格式一起拖下来（光这三种就 2.7 GB），而 transformers 只读
//      safetensors；bigvgan 仓库里还有两个 1.4 GB 的 discriminator，
//      推理根本用不到。
//   所以这里精确到文件，下到 checkpoints/_dl/<子目录>/，再由 inference.py
//   的 _local_model_dir() 优先识别本地目录。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SEEDVC = path.join(REPO, 'tools', 'seed-vc-main');
const DL = path.join(SEEDVC, 'checkpoints', '_dl');
const VENV_PY = path.join(REPO, '.svc-env', 'Scripts', 'python.exe');
const MIRROR = process.env.HF_ENDPOINT || 'https://hf-mirror.com';

const checkOnly = process.argv.includes('--check');

/**
 * 单文件清单：[HF 仓库, 仓库内路径, 本地相对路径(相对 _dl), 最小 MB]
 * 本地路径为 null 表示就是仓库里的文件名。
 */
const FILES = [
  ['Plachta/Seed-VC', 'DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth', null, 700],
  ['Plachta/Seed-VC', 'config_dit_mel_seed_uvit_whisper_base_f0_44k.yml', null, 0.001],
  ['lj1995/VoiceConversionWebUI', 'rmvpe.pt', null, 100],
  ['openai/whisper-small', 'model.safetensors', 'whisper-small/model.safetensors', 900],
  ['openai/whisper-small', 'config.json', 'whisper-small/config.json', 0.0005],
  ['openai/whisper-small', 'preprocessor_config.json', 'whisper-small/preprocessor_config.json', 0.0001],
  // 下面这几个是 v2 语音转换路径要用的：AstralQuantizer 内部会建
  // WhisperTokenizerFast，缺 vocab/merges 就报 "Can't load tokenizer"。
  ['openai/whisper-small', 'tokenizer.json', 'whisper-small/tokenizer.json', 1],
  ['openai/whisper-small', 'tokenizer_config.json', 'whisper-small/tokenizer_config.json', 0.0001],
  ['openai/whisper-small', 'vocab.json', 'whisper-small/vocab.json', 0.5],
  ['openai/whisper-small', 'merges.txt', 'whisper-small/merges.txt', 0.3],
  ['openai/whisper-small', 'added_tokens.json', 'whisper-small/added_tokens.json', 0.00001],
  ['openai/whisper-small', 'special_tokens_map.json', 'whisper-small/special_tokens_map.json', 0.00001],
  ['openai/whisper-small', 'normalizer.json', 'whisper-small/normalizer.json', 0.0001],
  ['nvidia/bigvgan_v2_44khz_128band_512x', 'bigvgan_generator.pt', 'bigvgan-v2-44k/bigvgan_generator.pt', 400],
  ['nvidia/bigvgan_v2_44khz_128band_512x', 'config.json', 'bigvgan-v2-44k/config.json', 0.0001],
  // v2 语音转换（inference_v2.py）的两份权重。唱歌用不到，但 /sing 之外的
  // 普通变声走这条路，缺了会直接报错。
  // 注意：ASTRAL 的 bsq32/bsq2048 和 campplus 比较小（合计约 177 MB），
  // 仍由 hf_utils 回落到 HF 缓存，没有列在这里。
  ['Plachta/Seed-VC', 'v2/ar_base.pth', 'v2/ar_base.pth', 300],
  ['Plachta/Seed-VC', 'v2/cfm_small.pth', 'v2/cfm_small.pth', 300],
];

const MB = 1024 * 1024;
const log = (m) => console.log(`[svc] ${m}`);

function sizeOf(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

/**
 * safetensors 的自校验：前 8 字节是 little-endian 的头部长度，
 * 紧接着是那段 JSON，文件总长必须 >= 8 + 头部长度。
 * 只看"文件够大"会把尾部全 0 的残片当成品 —— 之前吃过这个亏。
 */
function safetensorsOk(p) {
  const size = sizeOf(p);
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    const headerLen = Number(head.readBigUInt64LE(0));
    if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > 100 * MB) return false;
    if (size < 8 + headerLen) return false;
    const hdr = Buffer.alloc(headerLen);
    fs.readSync(fd, hdr, 0, headerLen, 8);
    JSON.parse(hdr.toString('utf8')); // 头部是 JSON，坏了会抛
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** torch 权重必须能被 zip 解析，否则就是下载残缺 */
function torchOk(p) {
  const r = spawnSync(VENV_PY, ['-c',
    `import torch;torch.load(r"${p}",map_location="cpu",weights_only=False)`],
    { encoding: 'utf8' });
  return r.status === 0;
}

function fileReady(local, minMb) {
  const p = path.join(DL, local);
  if (sizeOf(p) < minMb * MB) return false;
  if (local.endsWith('.safetensors')) return safetensorsOk(p);
  if (/\.(pth|pt)$/.test(local)) return torchOk(p);
  if (local.endsWith('.json')) {
    try { JSON.parse(fs.readFileSync(p, 'utf8')); return true; } catch { return false; }
  }
  return true;
}

function curlSplit(url, out, parts = 8) {
  const sh = path.join(REPO, 'tools', 'curl-split-dl.sh');
  if (!fs.existsSync(sh)) { log(`缺少下载脚本 ${sh}`); return false; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const r = spawnSync('bash', [sh, url, out, String(parts)], { stdio: 'inherit', cwd: REPO });
  return r.status === 0;
}

const items = FILES.map(([repo, remote, local, minMb]) => ({
  repo, remote, local: local || remote, minMb,
}));

// ── 体检
log(`权重目录：${DL}`);
let missing = 0;
for (const it of items) {
  const ok = fileReady(it.local, it.minMb);
  if (!ok) missing++;
  log(`${ok ? '✓' : '✗'} ${it.local}`);
}
if (checkOnly) {
  log(missing === 0 ? '全部就绪，可以唱歌' : `还缺 ${missing} 项，运行不带 --check 即可补齐`);
  process.exit(0);
}
if (missing === 0) { log('全部就绪，可以唱歌'); process.exit(0); }

// ── 逐个补
fs.mkdirSync(DL, { recursive: true });
for (const it of items) {
  if (fileReady(it.local, it.minMb)) continue;
  const url = `${MIRROR}/${it.repo}/resolve/main/${it.remote}`;
  log(`↓ ${it.local}（${it.repo}）`);
  const out = path.join(DL, it.local);
  if (!curlSplit(url, out)) {
    log(`✗ ${it.local} 下载失败，重跑本脚本可续传`);
    process.exitCode = 1;
    continue;
  }
  if (!fileReady(it.local, it.minMb)) {
    log(`✗ ${it.local} 下完了但校验不过（长度或格式不对）`);
    process.exitCode = 1;
  }
}

log('完成。用 node scripts/svc-convert.mjs --singing --source <音频> 试唱。');
