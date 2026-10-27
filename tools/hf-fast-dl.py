#!/usr/bin/env python
"""多线程分段下载 HuggingFace 镜像文件（带 206 校验与哈希校验）。

hf-mirror 单连接经常只有 300KB/s 左右，分 8 段并发能跑满带宽。

关键点：必须确认服务端真的返回了 206 Partial Content。某些代理会忽略
Range 直接回 200 全量，此时多线程会互相覆盖，文件大小对但内容已损坏
（表现为 torch.load 报 "failed finding central directory"）。这里每个
分片先落到独立文件、校验长度后再拼接，最后用 HF 的 etag(sha256) 复核。

    python tools/hf-fast-dl.py <url> <输出文件> [线程数]
"""
import hashlib
import os
import shutil
import sys
import threading
import time
import urllib.request

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
lock = threading.Lock()
done = [0]


def head(url: str) -> tuple[int, str, str]:
    """跟随重定向拿到最终地址、总长度和 sha256 etag。"""
    req = urllib.request.Request(url, headers=UA, method="HEAD")
    with urllib.request.urlopen(req, timeout=30) as r:
        size = int(r.headers.get("Content-Length", 0))
        etag = (r.headers.get("X-Linked-Etag") or r.headers.get("ETag") or "").strip('"')
        return size, r.geturl(), etag


def fetch(url: str, start: int, end: int, part: str, idx: int) -> bool:
    """把 [start, end] 下载到独立分片文件，校验长度。"""
    want = end - start + 1
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={**UA, "Range": f"bytes={start}-{end}"})
            with urllib.request.urlopen(req, timeout=60) as r:
                if r.status != 206:
                    raise IOError(f"服务端未返回 206（实际 {r.status}），不支持分段")
                got = 0
                with open(part, "wb") as f:
                    while True:
                        chunk = r.read(262144)
                        if not chunk:
                            break
                        f.write(chunk)
                        got += len(chunk)
                        with lock:
                            done[0] += len(chunk)
            if got != want:
                raise IOError(f"分片长度 {got}，期望 {want}")
            return True
        except Exception as e:
            if attempt == 5:
                print(f"\n[分片 {idx}] 失败：{e}", flush=True)
                return False
            with lock:
                done[0] -= os.path.getsize(part) if os.path.exists(part) else 0
            time.sleep(2 * (attempt + 1))
    return False


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    url, out = sys.argv[1], sys.argv[2]
    workers = int(sys.argv[3]) if len(sys.argv) > 3 else 8

    size, final, etag = head(url)
    if size <= 0:
        print("拿不到文件大小，退回单线程")
        urllib.request.urlretrieve(url, out)
        return
    print(f"总大小 {size / 1024**2:.1f} MB，{workers} 线程，etag={etag[:16] or '无'}", flush=True)

    if os.path.exists(out) and os.path.getsize(out) == size:
        if not etag or sha256(out) == etag:
            print("文件已完整存在，跳过")
            return
        print("已存在但哈希不符，重新下载")

    tmpdir = out + ".parts"
    os.makedirs(tmpdir, exist_ok=True)
    step = size // workers
    spans = []
    for i in range(workers):
        a = i * step
        b = size - 1 if i == workers - 1 else (i + 1) * step - 1
        spans.append((a, b))

    parts = [os.path.join(tmpdir, f"{i:03d}") for i in range(workers)]
    threads = [
        threading.Thread(target=fetch, args=(final, a, b, parts[i], i), daemon=True)
        for i, (a, b) in enumerate(spans)
    ]
    t0 = time.time()
    for t in threads:
        t.start()
    while any(t.is_alive() for t in threads):
        time.sleep(1)
        pct = min(100.0, done[0] / size * 100)
        speed = done[0] / max(1e-6, time.time() - t0) / 1024**2
        print(f"\r  {pct:5.1f}%  {done[0] / 1024**2:7.1f}/{size / 1024**2:.0f} MB  {speed:5.2f} MB/s", end="", flush=True)
    for t in threads:
        t.join()
    print()

    # 拼接
    with open(out, "wb") as w:
        for i, p in enumerate(parts):
            want = spans[i][1] - spans[i][0] + 1
            if not os.path.exists(p) or os.path.getsize(p) != want:
                print(f"⚠ 分片缺失或长度不符：{p}")
                return
            with open(p, "rb") as r:
                shutil.copyfileobj(r, w, 1 << 20)

    real = os.path.getsize(out)
    if real != size:
        print(f"⚠ 拼接后大小不符：{real}/{size}")
        return
    if etag and len(etag) == 64:
        got = sha256(out)
        if got != etag:
            print(f"⚠ 哈希不符：{got[:16]} != {etag[:16]}（文件已损坏，请重下）")
            return
        print("✅ 哈希校验通过")
    shutil.rmtree(tmpdir, ignore_errors=True)
    print(f"完成：{out}（{real / 1024**2:.1f} MB，{time.time() - t0:.0f}s）")


if __name__ == "__main__":
    main()
