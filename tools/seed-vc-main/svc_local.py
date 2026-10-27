"""把 HF 仓库 id 映射到 checkpoints/_dl 下的本地副本。

上游 Seed-VC 的配置里写的是 "openai/whisper-small"、
"nvidia/bigvgan_v2_44khz_128band_512x" 这类 repo id，from_pretrained
会去联网（hf-mirror 经常 429，且本项目要求完全离线可跑）。

本项目的权重是 scripts/svc-fetch-models.mjs 用 curl 分片按文件下的，
落在 checkpoints/_dl/<子目录>/。这里统一做一次映射：
本地目录存在且非空就用本地路径，否则原样返回 repo id（保留联网能力）。
"""

import os

# repo id -> checkpoints/_dl 下的目录名
_LOCAL_DIRS = {
    "openai/whisper-small": "whisper-small",
    "nvidia/bigvgan_v2_44khz_128band_512x": "bigvgan-v2-44k",
}

_ROOT = os.path.dirname(os.path.abspath(__file__))


def resolve(repo_id):
    """repo id 有本地副本就返回本地绝对路径，否则返回原值。"""
    if not isinstance(repo_id, str):
        return repo_id
    sub = _LOCAL_DIRS.get(repo_id)
    if not sub:
        return repo_id
    local = os.path.join(_ROOT, "checkpoints", "_dl", sub)
    # 必须真的有文件落地才算就绪 —— 只建了个 .curlparts 下载中转目录不算，
    # 否则 from_pretrained 会拿到一个空目录然后报看不懂的错。
    if os.path.isdir(local):
        for name in os.listdir(local):
            if os.path.isfile(os.path.join(local, name)):
                return local
    return repo_id


def patch_tree(node):
    """递归替换配置树里所有模型路径字段，返回替换次数。

    处理三种键：tokenizer_name / ssl_model_name / pretrained_model_name_or_path。
    """
    hits = 0
    if isinstance(node, dict):
        for key, value in list(node.items()):
            if key in ("tokenizer_name", "ssl_model_name", "pretrained_model_name_or_path") \
                    and isinstance(value, str):
                resolved = resolve(value)
                if resolved != value:
                    node[key] = resolved
                    hits += 1
            else:
                hits += patch_tree(value)
    elif isinstance(node, list):
        for item in node:
            hits += patch_tree(item)
    return hits
