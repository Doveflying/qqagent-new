# -*- coding: utf-8 -*-
"""歌声转换的质量评估（用模型自己的 RMVPE 提音高）。

为什么不能用 librosa 的 pyin：
  带伴奏的整曲里，pyin 会锁到贝斯线上（实测中位 96 Hz、大量帧卡在 fmin），
  拿这个当基准去比输出，相关系数只有 0.02 —— 是尺子错了，不是结果错了。
  Seed-VC 内部用的就是 RMVPE（16 kHz 输入），评估也用同一个才可比。

用法：
  .svc-env/Scripts/python.exe scripts/svc-quality.py <源音频> <转换结果>

输出：
  音高相关      旋律保留程度，>0.85 算好；0.99 级别说明几乎完全跟随
  最优移调相关  扣掉整体移调后的相关。男声转女声时整体会被搬到目标音域，
                这是预期行为，不算跑调
  能量包络相关  节奏/乐句是否对得上。注意源是整轨、输出只有人声时这个值天然偏低
"""
import os
import sys

import librosa
import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
SEEDVC = os.path.join(HERE, "..", "tools", "seed-vc-main")
sys.path.insert(0, SEEDVC)

from modules.rmvpe import RMVPE  # noqa: E402

RMVPE_PT = os.path.join(SEEDVC, "checkpoints", "_dl", "rmvpe.pt")


def extract(path, ext=None):
    y, _ = librosa.load(path, sr=16000, mono=True)
    if ext is None:
        ext = RMVPE(RMVPE_PT, is_half=False, device="cuda" if torch.cuda.is_available() else "cpu")
    with torch.no_grad():
        f0 = ext.infer_from_audio(y)
    return np.asarray(f0, dtype=np.float64), y


def describe(name, f0):
    v = f0[f0 > 0]
    if len(v) == 0:
        print(f"[{name}] 没有检测到音高")
        return
    print(f"[{name}] 有声 {len(v)}/{len(f0)} ({len(v) / len(f0) * 100:.0f}%)  "
          f"中位 {np.median(v):.1f}Hz  范围 {v.min():.0f}~{v.max():.0f}Hz  "
          f"起伏 {1200 * np.log2(v / 440).std():.0f} 音分")


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    fs, ys = extract(sys.argv[1])
    fo, yo = extract(sys.argv[2])
    n = min(len(fs), len(fo))
    fs, fo = fs[:n], fo[:n]
    describe("源", fs)
    describe("输出", fo)

    m = (fs > 0) & (fo > 0)
    print(f"\n共同有声帧 {m.sum()} ({m.sum() / max(n, 1) * 100:.0f}%)")
    if m.sum() < 50:
        print("有效帧太少，无法比较")
        return

    a = 1200 * np.log2(fs[m] / 440)
    b = 1200 * np.log2(fo[m] / 440)
    print(f"  音高相关        {np.corrcoef(a, b)[0, 1]:+.3f}")

    # 整体移调不用单独算：Pearson 相关对"整体加减常数"不变，
    # 所以「移调后的相关」恒等于直接相关，算出来只会误导人。
    # 真正要防的是八度误判 —— 看中位音高的比值是不是接近 2 的整数次幂。
    ratio = np.median(fo[fo > 0]) / max(np.median(fs[fs > 0]), 1e-9)
    oct_dist = abs(np.log2(ratio) - round(np.log2(ratio)))
    print(f"  中位音高比      {ratio:.2f}（距整数八度 {oct_dist:.2f} 个八度；"
          f"接近 0 说明可能整体错八度）")

    # 节奏对照：与音高无关，能独立说明"是不是同一段"
    ea = librosa.feature.rms(y=ys, frame_length=1024, hop_length=160)[0]
    eb = librosa.feature.rms(y=yo, frame_length=1024, hop_length=160)[0]
    k = min(len(ea), len(eb))
    print(f"  能量包络相关    {np.corrcoef(ea[:k], eb[:k])[0, 1]:+.3f}"
          f"   （源是整轨、输出只有人声时天然偏低）")


if __name__ == "__main__":
    main()
