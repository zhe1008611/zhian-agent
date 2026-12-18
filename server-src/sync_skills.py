"""把同一份技能写入 Dify 可导入 DSL。只更新目标 system 文本，不重新排版工作流。"""
import json
from pathlib import Path
import yaml
from course_skills import CODES, target, with_skill


def field(node, key):
    return next(v for k, v in node.value if k.value == key)


def render(source, key):
    tree = yaml.compose(source)
    nodes = field(field(field(tree, "workflow"), "graph"), "nodes").value
    expected = yaml.safe_load(source)
    changes = []
    for raw, node in zip(nodes, expected["workflow"]["graph"]["nodes"]):
        data = node["data"]
        if not target(key, str(node["id"]), data):
            continue
        template = data["prompt_template"]
        i = next(i for i, m in enumerate(template) if m["role"] == "system")
        msg = template[i]
        span = field(field(field(raw, "data"), "prompt_template").value[i], "text")
        msg["text"] = with_skill(msg["text"], key)
        changes.append((span.start_mark.index, span.end_mark.index,
                        json.dumps(msg["text"], ensure_ascii=False)))
    for start, end, value in sorted(changes, reverse=True):
        source = source[:start] + value + source[end:]
    if not changes or yaml.safe_load(source) != expected:
        raise ValueError("工作流校验失败 " + key)
    return source, len(changes)


def main():
    base = Path(__file__).resolve().parents[1] / "dify-apps"
    files = {}
    for key, code in CODES.items():
        name = "课程智能体-" + code
        paths = [base / (name + ".yml")]
        if key in ("learn", "practice"):
            paths.append(base / (name + "-首页快速模式候选.yml"))
        for path in paths:
            raw = path.read_bytes().decode("utf-8")
            updated, count = render(raw, key)
            if raw != updated:
                files[path] = updated.encode("utf-8")
            print(path.name, count)
    for path, data in files.items():
        path.write_bytes(data)
    print("更新文件", len(files))


if __name__ == "__main__":
    main()
