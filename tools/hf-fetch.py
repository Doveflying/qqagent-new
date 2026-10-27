"""用 huggingface_hub 官方协议下载权重，带重试与完整性校验。

为什么不用自写的多线程下载：
hf-mirror 背后是 Xet CAS，对 Range 请求的响应并不总是可靠，多线程拼出来的
文件大小对、尾部却是 0（torch.load 报 "failed finding central directory"）。
官方 SDK 走 Xet 分块协议并做校验，慢一点但不会坏。

    python tools/hf-fetch.py
"""
import os
import sys
import time

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_ETAG_TIMEOUT", "60")
os.environ.setdefault("HF_HUB_DOWNLOAD_TIMEOUT", "60")

from huggingface_hub import hf_hub_download  # noqa: E402

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(ROOT, "seed-vc-main", "checkpoints")
DL = os.path.join(CACHE, "_dl")
os.makedirs(DL, exist_ok=True)

FILES = [
    ("Plachta/Seed-VC", "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth", 700),
    ("Plachta/Seed-VC", "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml", 1),
    ("lj1995/VoiceConversionWebUI", "rmvpe.pt", 100),
]


def verify(path: str, min_mb: int) -> bool:
    """torch 权重必须能被 zip 解析；小于预期直接判废。"""
    if not os.path.exists(path) or os.path.getsize(path) < min_mb * 1024 * 1024:
        return False
    if path.endswith((".pth", ".pt")):
        try:
            import torch
            torch.load(path, map_location="cpu", weights_only=False)
        except Exception as e:
            print(f"  校验失败：{e}", flush=True)
            return False
    return True


def main():
    for repo, name, min_mb in FILES:
        target = os.path.join(DL, name)
        if verify(target, min_mb):
            print(f"✓ 已就绪 {name}", flush=True)
            continue
        if os.path.exists(target):
            # 不删除：覆盖写。某些环境把 rm 拦成"移到回收站"，大文件会失败。
            print(f"✗ 已损坏，将覆盖重下 {name}", flush=True)
        for attempt in range(1, 9):
            try:
                print(f"↓ {name}（第 {attempt} 次）", flush=True)
                got = hf_hub_download(repo_id=repo, filename=name, cache_dir=CACHE, force_download=True)
                import shutil
                shutil.copyfile(got, target)
                if verify(target, min_mb):
                    print(f"✓ 完成 {name} {os.path.getsize(target) / 1024**2:.0f}MB", flush=True)
                    break
            except Exception as e:
                print(f"  失败：{type(e).__name__} {str(e)[:160]}", flush=True)
                time.sleep(5 * attempt)
        else:
            print(f"!! {name} 多次失败，请手动下载", flush=True)
            sys.exit(1)


if __name__ == "__main__":
    main()
