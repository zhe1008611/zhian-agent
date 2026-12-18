"""知安专题技能。只读取七个受信任的本地文件，不执行技能代码。"""
from functools import lru_cache
from pathlib import Path

CODES = dict(learn="学", qa="问", teacher="教", practice="练", test="测", lab="操", evaluate="评")
ROOT = Path(__file__).resolve().parent / "skills"
MARKER = "【知安专项技能·"


@lru_cache(maxsize=7)
def skill(key):
    if key not in CODES:
        raise KeyError(key)
    text = (ROOT / key / "SKILL.md").read_text(encoding="utf-8")
    header, _, content = text.partition("\n# ")
    title, _, body = content.partition("\n")
    rules = body.partition("## 验收示例")[0].strip()
    if "name: zhian-" + key not in header or not title or not rules or len(rules) > 500:
        raise ValueError("技能文件格式错误 " + key)
    return title, MARKER + title + "】" + rules


def catalog():
    return {key: {"id": "zhian-" + key, "name": skill(key)[0], "code": code}
            for key, code in CODES.items()}


def target(key, node_id, data):
    return key in CODES and data.get("type") == "llm" and (
        key == "teacher" or node_id.startswith("answer_") or
        node_id in {"llm_ba810d1002", "quick_answer15", "review15"})


def with_skill(original, key):
    # 只替换本工具写入的尾段，保留节点原有的输出约束。
    return original.split("\n" + MARKER)[0] + "\n" + skill(key)[1]
