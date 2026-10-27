# -*- coding: utf-8 -*-
"""把转换后的人声和伴奏混回去。

关键点：**响度要对齐原人声轨**，而不是简单相加。
Seed-VC 输出的电平由它自己决定（通常顶到接近满刻度），
直接和伴奏相加，人声会比原来响得多、把配乐盖住。

用法：svc_mix.py <转换后人声> <原人声> <伴奏> <输出>
"""
import json
import sys

import numpy as np
import soundfile as sf


def load_mono(p):
    y, sr = sf.read(p, dtype="float32", always_2d=True)
    return y.mean(axis=1), sr


def main():
    conv_p, orig_p, inst_p, out_p = sys.argv[1:5]

    conv, sr_c = load_mono(conv_p)
    orig, sr_o = load_mono(orig_p)
    inst, sr_i = sf.read(inst_p, dtype="float32", always_2d=True)
    sr = sr_i

    # 采样率不一致就按线性插值对齐（这几个文件都应该是 44.1k，兜底而已）
    def resample(y, s0):
        if s0 == sr:
            return y
        n = int(round(len(y) * sr / s0))
        return np.interp(np.linspace(0, len(y) - 1, n), np.arange(len(y)), y)

    conv = resample(conv, sr_c)
    orig = resample(orig, sr_o)

    # 长度以伴奏为准：转换后的人声短了就补静音，长了才裁。
    # 反过来按 min 裁会把伴奏尾巴切掉，听起来像歌被截断了。
    n = len(inst)
    if len(conv) < n:
        conv = np.pad(conv, (0, n - len(conv)))
    else:
        conv = conv[:n]
    orig = orig[:n] if len(orig) >= n else np.pad(orig, (0, n - len(orig)))

    # 响度只在两者重叠的区间里算：补出来的静音会把 RMS 拉低，
    # 用带静音的长度去算增益会让人声偏小。
    m = min(len(conv), len(orig))
    rms_c = float(np.sqrt((conv[:m] ** 2).mean()))
    rms_o = float(np.sqrt((orig[:m] ** 2).mean()))
    gain = rms_o / max(rms_c, 1e-9)
    # 别为了追响度把人声推到削波
    peak = float(np.abs(conv).max()) * gain
    if peak > 0.95:
        gain *= 0.95 / peak
    conv = conv * gain

    # 单声道人声铺到伴奏的声道数上
    if inst.shape[1] > 1:
        v = np.repeat(conv[:, None], inst.shape[1], axis=1)
    else:
        v = conv[:, None]

    mix = inst + v
    peak = float(np.abs(mix).max())
    if peak > 0.98:
        mix *= 0.97 / peak

    sf.write(out_p, mix.astype(np.float32), sr)
    print("MIX_JSON " + json.dumps({
        "out": out_p,
        "sr": sr,
        "seconds": len(mix) / sr,
        "gain": gain,
        "vocalRms": rms_o,
        "instRms": float(np.sqrt((inst ** 2).mean())),
        "peak": float(np.abs(mix).max()),
    }), flush=True)


if __name__ == "__main__":
    main()
