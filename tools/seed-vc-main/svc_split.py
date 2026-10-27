# -*- coding: utf-8 -*-
"""人声/伴奏分离。

Seed-VC 是「换音色」模型：它把输入当成一个人的嗓音重新合成，
鼓、贝斯、和弦不在重建目标里，所以直接转整首歌，配乐必然消失。
要保住伴奏，只能先分离、只转换人声、再混回去。

输出目录下写 vocals.wav / instrumental.wav，并在 stdout 打一行 JSON
（Node 侧解析，避免靠文件名猜）。
"""
import json
import os
import sys

import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.audio import AudioFile
from demucs.pretrained import get_model


def main():
    src, outdir = sys.argv[1], sys.argv[2]
    os.makedirs(outdir, exist_ok=True)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = get_model("htdemucs")
    model.to(device)
    model.eval()

    wav = AudioFile(src).read(streams=0, samplerate=model.samplerate, channels=model.audio_channels)
    ref = wav.mean(0)
    wav = (wav - ref.mean()) / (ref.std() + 1e-8)

    with torch.no_grad():
        sources = apply_model(model, wav[None], device=device, progress=False, split=True, overlap=0.25)[0]
    sources = sources * ref.std() + ref.mean()

    names = model.sources  # ['drums','bass','other','vocals']
    vi = names.index("vocals")
    vocals = sources[vi]
    inst = torch.zeros_like(vocals)
    for i in range(len(names)):
        if i != vi:
            inst += sources[i]

    sr = model.samplerate
    vp = os.path.join(outdir, "vocals.wav")
    ip = os.path.join(outdir, "instrumental.wav")
    sf.write(vp, vocals.cpu().numpy().T, sr)
    sf.write(ip, inst.cpu().numpy().T, sr)

    # 伴奏占比：决定要不要真的混回去。
    # 纯干声的输入，伴奏轨几乎是空的，混进去只会引入分离伪影。
    rv = float(torch.sqrt((vocals ** 2).mean()))
    ri = float(torch.sqrt((inst ** 2).mean()))
    ratio = ri / max(rv, 1e-9)

    print("SPLIT_JSON " + json.dumps({
        "vocals": vp,
        "instrumental": ip,
        "sr": sr,
        "vocalRms": rv,
        "instRms": ri,
        "instRatio": ratio,
        "seconds": vocals.shape[-1] / sr,
    }), flush=True)


if __name__ == "__main__":
    main()
