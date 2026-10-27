#!/usr/bin/env bash
# 用 curl 并发分片下载 HF 镜像上的大文件。
#
# 为什么不用 Python 多线程或 huggingface_hub：
#   - urllib 遇到代理会把 Range 请求退化成 200 全量，多线程互相覆盖，
#     文件大小对、尾部却是 0；
#   - huggingface_hub 走 Xet 协议时，失败重试会把已下载的 750MB 清零。
#   - curl -L 对 302 和 Range 的处理是可靠的，每个分片独立成文件再拼接。
#
# 用法：bash tools/curl-split-dl.sh <url> <输出文件> [分片数]
set -uo pipefail

URL="$1"
OUT="$2"
N="${3:-8}"

HDRS=$(curl -sIL -m 30 "$URL" | tr -d '\r')
SIZE=$(printf '%s\n' "$HDRS" | awk 'tolower($1)=="content-length:"{v=$2} END{print v}')

# 判断能不能分片。
# 这个镜像对两类文件的重定向目标不一样：
#   LFS 大文件  → 302 到 cas-bridge.xethub.hf.co，认 Range，可以分片
#   普通小文件  → 307 到 /api/resolve-cache/...，重定向后 Range 头被丢掉，
#                 每个分片都会拿到整个文件，长度校验永远不过（曾经因此卡死）
# 所以只要链路上出现 resolve-cache，或者文件本身不到 1MB，就整体下载。
if printf '%s\n' "$HDRS" | grep -qi "resolve-cache" || [ -z "${SIZE:-}" ] || [ "$SIZE" -lt 1048576 ]; then
  echo "整体下载（${SIZE:-未知} 字节，非 LFS 或体积过小）"
  mkdir -p "$(dirname "$OUT")"
  # 镜像会间歇性限流，HEAD 和 GET 都可能返回几十字节的错误页，重试几次
  for try in 1 2 3 4 5; do
    curl -sL -m 300 --connect-timeout 20 --retry 2 --retry-delay 3 -o "$OUT.tmp" "$URL" || true
    if [ -s "$OUT.tmp" ]; then mv -f "$OUT.tmp" "$OUT"; echo "✓ 完成 $OUT（$(stat -c%s "$OUT") 字节）"; exit 0; fi
    echo "  第 $try 次为空，重试"
    sleep 3
  done
  echo "✗ 下载失败"; exit 1
fi
echo "总大小 $SIZE 字节，分 $N 片"

DIR="${OUT}.curlparts"
mkdir -p "$DIR"
STEP=$(( (SIZE + N - 1) / N ))

for i in $(seq 0 $((N-1))); do
  A=$((i * STEP))
  B=$((A + STEP - 1))
  [ "$B" -ge "$SIZE" ] && B=$((SIZE - 1))
  WANT=$((B - A + 1))
  PART="$DIR/part$(printf %02d "$i")"
  if [ -f "$PART" ] && [ "$(stat -c%s "$PART" 2>/dev/null || echo 0)" -eq "$WANT" ]; then
    echo "  分片 $i 已完成，跳过"
    continue
  fi
  (
    # 先写 .tmp 再改名。
    # 直接 `curl -o "$PART"` 会先把已有分片截断，进程一旦被杀（Ctrl+C、
    # 任务超时、脚本被停），原本完好的分片就变成几百字节的残片 —— 这个坑
    # 真的踩过一次，把已经下好的 181MB rmvpe.pt 打坏了。
    TMP="$PART.tmp"
    for try in 1 2 3 4 5; do
      curl -sL -m 1800 --connect-timeout 20 --retry 3 --retry-delay 2 -r "$A-$B" -o "$TMP" "$URL" || true
      GOT=$(stat -c%s "$TMP" 2>/dev/null || echo 0)
      if [ "$GOT" -eq "$WANT" ]; then mv -f "$TMP" "$PART"; break; fi
      echo "  分片 $i 第 $try 次不完整（$GOT/$WANT），重试"
      sleep 2
    done
  ) &
done
wait

# 校验并拼接。
# 注意：不要写成 `: > OUT` 再循环 `cat >> OUT`。在 Git Bash + 大文件的情况下
# 那套写法出现过"没有真正清空、旧内容残留"，结果拼出 1.3GB 的废文件。
# 这里一次性把所有分片喂给 cat、用单个 > 重定向，天然覆盖。
PARTS=()
for i in $(seq 0 $((N-1))); do
  A=$((i * STEP)); B=$((A + STEP - 1))
  [ "$B" -ge "$SIZE" ] && B=$((SIZE - 1))
  WANT=$((B - A + 1))
  PART="$DIR/part$(printf %02d "$i")"
  GOT=$(stat -c%s "$PART" 2>/dev/null || echo 0)
  if [ "$GOT" -ne "$WANT" ]; then
    echo "✗ 分片 $i 长度 $GOT，期望 $WANT"; exit 1
  fi
  PARTS+=("$PART")
done
cat "${PARTS[@]}" > "$OUT"

REAL=$(stat -c%s "$OUT")
if [ "$REAL" -ne "$SIZE" ]; then
  echo "✗ 拼接后 $REAL，期望 $SIZE"; exit 1
fi
echo "✓ 完成 $OUT（$REAL 字节）"
