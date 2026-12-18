# -*- coding: utf-8 -*-
"""本地 Dify DSL 执行引擎 —— 脱离 Dify 服务直接运行 advanced-chat 工作流。

设计目标
--------
读取 dify-apps 下现有的 .yml DSL，在本地复现 Dify 的节点执行语义：
  - start / code / llm / answer / if-else / assigner / knowledge-retrieval /
    question-classifier 七类节点；
  - {{#节点ID.字段#}} / {{#sys.query#}} / {{#conversation.x#}} 变量插值；
  - code 节点为纯 Python main(**kwargs)（现有 DSL 仅用 json/re）；
  - 依赖通过回调注入，不直接耦合 Flask / Dify / 智谱：
      query(query_text, top_k) -> list[dict]      知识检索（复用知安 search_chunks）
      llm(messages, temperature, model) -> str   模型调用（复用 llm_key 直连）
      on_node(title, node_type) -> None          进度事件（可选）
本文件只依赖 PyYAML 与标准库；缺 yaml 时可用 --selftest 之外的方式由后端提供。

安全边界
--------
DSL 来自项目自带的 dify-apps，code 节点为可信代码；本引擎仅执行这些文件。
不执行外部输入的代码。节点输出只在本会话内传递，不写回磁盘。
"""

from __future__ import annotations

import json
import os
import re
import copy
import threading
import time
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED

try:
    import yaml
except ImportError:  # 后端集成时应保证 PyYAML 可用
    yaml = None

_HERE = os.path.dirname(os.path.abspath(__file__))
_DEFAULT_APPS_DIR = os.path.join(
    os.path.dirname(_HERE), "dify-apps（智能体流程DSL备份）"
)
# 交付包内的 dify-apps 目录名可能不带后缀
_ALT_APPS_DIR = os.path.join(os.path.dirname(_HERE), "dify-apps")

# 应用键 -> DSL 文件名（与 DIFY_AGENT_NAMES 对应）
AGENT_DSL_FILE = {
    "manager": "课程总管.yml",
    "teacher": "课程智能体-教.yml",
    "learn": "课程智能体-学.yml",
    "qa": "课程智能体-问.yml",
    "practice": "课程智能体-练.yml",
    "test": "课程智能体-测.yml",
    "lab": "课程智能体-操.yml",
    "evaluate": "课程智能体-评.yml",
}

# 提速：manager 路由默认使用「按需编排候选」（1 次 LLM），
# 完整的「课程总管.yml」含 9 次 LLM，本地模型下会让单条消息等待过久。
# 设置 ZA_LOCAL_FAST_ROUTE=0 可切回完整版，DSL 文件本身不做任何改动。
_AGENT_DSL_FILE_FULL = dict(AGENT_DSL_FILE)
if os.environ.get("ZA_LOCAL_FAST_ROUTE", "1").strip() not in ("0", "false", "False"):
    AGENT_DSL_FILE["manager"] = "课程总管-按需编排候选.yml"

_VAR_RE = re.compile(r"\{\{#([^#]+)#\}\}")


def find_apps_dir(explicit=None):
    """定位 dify-apps 目录。优先级：显式 > 开发目录 > 交付包目录。"""
    candidates = []
    if explicit:
        candidates.append(explicit)
    env = os.environ.get("ZA_DSL_APPS_DIR")
    if env:
        candidates.append(env)
    candidates += [_DEFAULT_APPS_DIR, _ALT_APPS_DIR]
    # 交付包 server-src 与 dify-apps 同级时的相对位置
    candidates.append(os.path.join(_HERE, "..", "dify-apps"))
    # 云端/扁平部署：引擎与 dify-apps 位于同一目录，未设 ZA_DSL_APPS_DIR 时也能找到
    candidates.append(os.path.join(_HERE, "dify-apps"))
    for c in candidates:
        if c and os.path.isdir(c):
            return os.path.abspath(c)
    return os.path.abspath(_DEFAULT_APPS_DIR)


class WorkflowError(RuntimeError):
    pass


class LocalWorkflow:
    """单个 DSL 工作流的本地执行器（一次 invoke 一个实例，避免状态串扰）。"""

    def __init__(self, dsl_path, query_cb=None, llm_cb=None, progress_cb=None,
                 max_steps=400, max_llm_calls=60, branch_filter=None):
        if yaml is None:
            raise WorkflowError("缺少 PyYAML，无法解析 DSL")
        self.path = dsl_path
        with open(dsl_path, encoding="utf-8") as fh:
            self.doc = yaml.safe_load(fh)
        wf = self.doc.get("workflow") or {}
        graph = wf.get("graph") or {}
        self.nodes = {}
        for n in graph.get("nodes") or []:
            nid = str(n.get("id"))
            self.nodes[nid] = n.get("data") or {}
        self.edges = graph.get("edges") or []
        # 出边：source -> [(edge), ...]
        self.out = defaultdict(list)
        for e in self.edges:
            self.out[str(e.get("source"))].append(e)
        # 入度（用于拓扑序，含分支时仅作兜底顺序）
        self.in_deg = defaultdict(int)
        for e in self.edges:
            self.in_deg[str(e.get("target"))] += 1
        self.conv_vars = {
            str(v.get("name")): (v.get("value") if isinstance(v.get("value"), (str, int, float, bool, list, dict)) else "")
            for v in (wf.get("conversation_variables") or [])
        }
        self.query_cb = query_cb
        self.llm_cb = llm_cb
        self.progress_cb = progress_cb
        self.max_steps = max_steps
        self.max_llm_calls = max_llm_calls
        # 支路精选：DSL 的七条专题支路互相独立但只有部分与当前问题相关。
        # branch_filter(node_id, data, query) -> bool，False 表示跳过该节点。
        # 跳过只影响计算量，不影响图结构；DSL 文件本身不改。
        self.branch_filter = branch_filter
        # 支路精简统计（自测与日志用）
        self.skipped_nodes = []
        # 运行态
        self.results = {}          # node_id -> 节点输出 dict
        self.sys_vars = {}
        self.llm_calls = 0
        self.sources = []
        self.answer_parts = []
        self._answer_by_node = {}
        self._lock = threading.RLock()
        # 独立分支并发上限：DSL 中 7 条专题支路互相独立，串行浪费大量等待。
        # 默认 7 路并发（一轮跑完全部专题）；ZA_LOCAL_PARALLEL=0 可切回串行。
        workers = int(os.environ.get("ZA_LOCAL_PARALLEL_WORKERS", "7") or "7")
        if os.environ.get("ZA_LOCAL_PARALLEL", "1").strip().lower() in ("0", "false", "no", "off"):
            workers = 1
        self.parallel_workers = max(1, workers)

    # ---------- 变量解析 ----------
    def _lookup(self, ref):
        """解析 '节点ID.字段' / 'conversation.x' / 'sys.query'。

        Dify 部分 DSL 会把分隔符写成转义形式 '\\.'（如
        '{{#allviews_filter_xxx\\.sources#}}'），需先归一化，否则
        split('.') 会得到带反斜杠的节点 ID 而取空。
        """
        ref = str(ref or "").strip().replace("\\.", ".")
        if ref.startswith("sys."):
            key = ref[4:]
            return self.sys_vars.get(key, "")
        if ref.startswith("conversation."):
            key = ref[len("conversation."):]
            return self.conv_vars.get(key, "")
        if "." in ref:
            nid, field = ref.split(".", 1)
            data = self.results.get(str(nid))
            if not isinstance(data, dict):
                return ""
            # 支持多段下钻：sys.query / metadata.document_name 等嵌套字段。
            # Dify value_selector 允许 ['start','sys.query'] 这类路径。
            cur = data
            for part in field.split("."):
                if isinstance(cur, dict):
                    cur = cur.get(part, "")
                else:
                    return ""
            return cur
        return self.results.get(ref, "")

    def _interpolate(self, text):
        if not isinstance(text, str) or "#" not in text:
            return text
        def repl(m):
            v = self._lookup(m.group(1))
            if isinstance(v, (dict, list)):
                return json.dumps(v, ensure_ascii=False)
            return "" if v is None else str(v)
        return _VAR_RE.sub(repl, text)

    def _value_selector(self, sel):
        if isinstance(sel, list) and len(sel) >= 2:
            return self._lookup("%s.%s" % (sel[0], sel[1]))
        if isinstance(sel, str):
            return self._lookup(sel)
        return ""

    # ---------- 节点执行 ----------
    def _run_start(self, nid, data):
        out = {}
        for v in data.get("variables") or []:
            name = v.get("variable")
            if not name:
                continue
            default = v.get("default", "")
            out[name] = self.sys_vars.get("inputs", {}).get(name, default)
        # sys.query 作为特殊变量
        out["sys"] = {"query": self.sys_vars.get("query", "")}
        return out

    def _run_code(self, nid, data):
        code = data.get("code") or ""
        kwargs = {}
        for v in data.get("variables") or []:
            var = v.get("variable")
            if not var:
                continue
            kwargs[var] = self._value_selector(v.get("value_selector"))
        ns = {"__builtins__": __builtins__}
        exec(code, ns)  # DSL 为项目可信代码
        fn = ns.get("main")
        if not callable(fn):
            raise WorkflowError("code 节点缺少 main(): %s" % data.get("title"))
        result = fn(**kwargs)
        if not isinstance(result, dict):
            result = {"output": result}
        return result

    def _run_llm(self, nid, data):
        with self._lock:
            self.llm_calls += 1
            call_no = self.llm_calls
        if call_no > self.max_llm_calls:
            raise WorkflowError("LLM 调用超过上限 %d，疑似死循环" % self.max_llm_calls)
        model = (data.get("model") or {}).get("name", "glm-5.1")
        params = (data.get("model") or {}).get("completion_params") or {}
        temperature = params.get("temperature", 0.2)
        messages = []
        for m in data.get("prompt_template") or []:
            role = m.get("role", "user")
            content = self._interpolate(m.get("text", ""))
            messages.append({"role": role, "content": content})
        if self.llm_cb is None:
            raise WorkflowError("未注入 llm 回调")
        text = self.llm_cb(messages, temperature, model)
        return {"text": str(text or "")}

    def _run_knowledge(self, nid, data):
        query = self._value_selector(data.get("query_variable_selector"))
        top_k = ((data.get("multiple_retrieval_config") or {}).get("top_k")) or 8
        if self.query_cb is None:
            hits = []
        else:
            hits = self.query_cb(str(query), int(top_k)) or []
        # 归一化为 Dify knowledge-retrieval 的 result 结构。
        # DSL 下游 code 节点读 h['content'] 与 h['metadata']['document_name']；
        # 知安 search_chunks 返回的是 text/title/page，需映射，否则引用全被过滤。
        normalized = []
        for h in hits:
            if not isinstance(h, dict):
                normalized.append({"content": str(h), "metadata": {}})
                continue
            meta = dict(h.get("metadata") or {})
            content = h.get("content") or h.get("text") or h.get("snippet") or ""
            # 单片段截断：检索原文常为整页，缩短后可显著降低各节点提示词长度
            try:
                chunk_cap = max(200, int(os.environ.get("ZA_LOCAL_KNOWLEDGE_CHUNK_CHARS", "700")))
            except ValueError:
                chunk_cap = 700
            content = str(content)[:chunk_cap]
            if h.get("title") and not meta.get("document_name"):
                meta["document_name"] = h["title"]
            if h.get("page") is not None and meta.get("segment_position") is None:
                meta["segment_position"] = h["page"]
            item = dict(h)
            item["content"] = content
            item["metadata"] = meta
            normalized.append(item)
        with self._lock:
            self.sources.extend(normalized)
        return {"result": normalized}

    def _run_ifelse(self, nid, data):
        """返回匹配的 case_id（sourceHandle）。"""
        cases = data.get("cases") or []
        for case in cases:
            conds = case.get("conditions") or []
            ok = True
            for c in conds:
                left = self._value_selector(c.get("variable_selector"))
                right = c.get("value")
                op = c.get("comparison_operator", "is")
                if op in ("is", "eq", "="):
                    cur = str(left) == str(right)
                elif op in ("is not", "neq", "!="):
                    cur = str(left) != str(right)
                elif op in ("contains",):
                    cur = str(right) in str(left)
                elif op in ("not contains",):
                    cur = str(right) not in str(left)
                elif op in ("is empty", "empty"):
                    cur = not bool(left)
                elif op in ("is not empty", "not empty"):
                    cur = bool(left)
                elif op in ("greater than", ">"):
                    try: cur = float(left) > float(right)
                    except Exception: cur = False
                elif op in ("less than", "<"):
                    try: cur = float(left) < float(right)
                    except Exception: cur = False
                else:
                    cur = str(left) == str(right)
                if not cur:
                    ok = False
                    break
            if ok:
                return str(case.get("case_id") or case.get("id") or "true")
        return "false"

    def _run_assigner(self, nid, data):
        for item in data.get("items") or []:
            if str(item.get("input_type")) != "variable":
                continue
            value = self._value_selector(item.get("value"))
            sel = item.get("variable_selector") or []
            if isinstance(sel, list) and len(sel) >= 2 and str(sel[0]) == "conversation":
                with self._lock:
                    self.conv_vars[str(sel[1])] = value
        return {}

    def _run_question_classifier(self, nid, data):
        """简化：用 llm 让模型输出类名，匹配 instruction 中的候选类。"""
        instruction = self._interpolate(str(data.get("instruction") or ""))
        query = self.sys_vars.get("query", "")
        if not self.llm_cb:
            return {"class": "other"}
        text = self.llm_cb(
            [{"role": "system", "content": instruction + "\n只输出一个类名。"},
             {"role": "user", "content": str(query)}],
            0.1, "glm-5.1")
        classes = [c.get("id") for c in (data.get("classes") or []) if isinstance(c, dict)]
        answer = str(text or "").strip()
        for c in classes:
            if answer == str(c):
                return {"class": c}
        return {"class": answer[:60] if answer else (classes[0] if classes else "other")}

    def _exec_node(self, nid, data):
        t = data.get("type")
        if self.branch_filter is not None:
            try:
                if not self.branch_filter(nid, data, self.sys_vars.get("query", "")):
                    with self._lock:
                        self.skipped_nodes.append(nid)
                    if os.environ.get("ZA_LOCAL_BRANCH_DEBUG", "0").strip() not in ("0", "false", "False"):
                        print("[LocalDSL] 支路裁剪: %s" % (data.get("title") or nid), flush=True)
                    return {}, None
            except Exception:
                pass  # 筛选异常时按原流程执行，保证不影响正确性
        if self.progress_cb:
            try:
                self.progress_cb(str(data.get("title") or t), str(t))
            except Exception:
                pass
        if t == "start":
            return self._run_start(nid, data), None
        if t == "code":
            return self._run_code(nid, data), None
        if t == "llm":
            return self._run_llm(nid, data), None
        if t == "knowledge-retrieval":
            return self._run_knowledge(nid, data), None
        if t == "assigner":
            return self._run_assigner(nid, data), None
        if t == "question-classifier":
            return self._run_question_classifier(nid, data), None
        if t == "answer":
            answer = self._interpolate(data.get("answer", ""))
            with self._lock:
                self.answer_parts.append(str(answer))
                self._answer_by_node[nid] = str(answer)
            return {"answer": answer}, None
        if t == "if-else":
            return {}, self._run_ifelse(nid, data)
        # 未知节点：透传，避免整图失败
        return {}, None

    def _start_nodes(self):
        starts = [nid for nid, d in self.nodes.items() if d.get("type") == "start"]
        if not starts:
            # 兜底：入度为 0 的节点
            starts = [nid for nid in self.nodes if self.in_deg.get(nid, 0) == 0]
        return starts

    def _budget_limited(self, nid):
        """该节点是否属于"可超时降级"的并行分析支路。

        DSL 里七条专题支路是 flowplus_<专题>_<支路键>_analysis（llm 节点），
        它们互相独立、并发执行，总耗时取决于最慢一条；预算到点可安全降级为
        "本轮未取得该维度分析"，综合节点照常出稿。
        主链路节点（flowplus_*_map 任务识别、answer 综合答复、review 复核、
        assigner 状态写回等）不在此列——降级它们会直接损失答案质量。
        """
        data = self.nodes.get(nid) or {}
        if data.get("type") != "llm":
            return False
        return "_analysis" in str(nid) and str(nid).startswith("flowplus_")

    def _resolve_edges(self, nid, handle):
        """返回本节点完成后实际激活的出边列表。

        if-else / question-classifier 只走命中 handle 的分支；其余节点走全部出边。
        """
        edges = self.out.get(nid) or []
        if handle is None:
            return list(edges)
        chosen = [e for e in edges if str(e.get("sourceHandle")) == str(handle)]
        if chosen:
            return chosen
        return [e for e in edges if e.get("sourceHandle") in (None, "", "source")]

    def invoke(self, query, inputs=None, conversation_state=None, sys_overrides=None):
        """执行工作流，返回 dict：answer / sources / conversation / node_count。

        调度：按依赖就绪执行，互相独立的节点（如专题支路的 7 个分析节点）在
        线程池中并发；汇聚节点等待全部激活分支完成后才执行。
        """
        self.results = {}
        self.sources = []
        self.answer_parts = []
        self._answer_by_node = {}
        self.llm_calls = 0
        self.budget_dropped = []
        elapsed = 0.0
        started_at = time.time()
        self.sys_vars = {"query": query, "inputs": inputs or {}}
        if sys_overrides:
            self.sys_vars.update(sys_overrides)
        if conversation_state:
            self.conv_vars.update(conversation_state)

        incoming = defaultdict(list)
        for e in self.edges:
            incoming[str(e.get("target"))].append(e)
        pending = {nid: len(incoming.get(nid, [])) for nid in self.nodes}
        activated = set()
        scheduled = set()
        ready = deque()
        for nid in self._start_nodes():
            activated.add(nid)
            scheduled.add(nid)
            ready.append(nid)

        total = len(scheduled)
        workers = self.parallel_workers

        def run_node(nid):
            data = self.nodes.get(nid)
            if data is None:
                return nid, None, None
            try:
                out, handle = self._exec_node(nid, data)
            except WorkflowError:
                raise
            except Exception as exc:
                raise WorkflowError("节点执行失败 %s(%s): %s" % (
                    data.get("title", nid), nid, exc)) from exc
            return nid, out, handle

        error = None
        # 并行支路的时间预算：七条支路受最慢一条拖累，
        # 超时的支路直接按"本轮未取得分析"降级，让综合节点尽早开始，
        # 而不是继续等最慢支路。ZA_LOCAL_BRANCH_BUDGET_SECONDS=0 表示不限制。
        budget = 0.0
        try:
            budget = float(os.environ.get("ZA_LOCAL_BRANCH_BUDGET_SECONDS", "15") or "15")
        except ValueError:
            budget = 15.0
        with ThreadPoolExecutor(max_workers=workers) as pool:
            inflight = {}

            def submit(nid):
                nonlocal total
                total += 1
                if total > self.max_steps:
                    raise WorkflowError("执行步数超过上限 %d，疑似环路" % self.max_steps)
                fut = pool.submit(run_node, nid)
                inflight[fut] = (nid, time.time())

            while ready:
                submit(ready.popleft())
            while inflight and error is None:
                wait_for = None
                if budget > 0:
                    # 只有"并行分析支路"受预算约束；主链路节点（任务识别、综合答复、
                    # 复核、状态写回）必须等它算完，不能被超时降级。
                    limited = [(f, st) for f, (_n, st) in inflight.items()
                               if self._budget_limited(_n)]
                    if limited:
                        deadline = min(st + budget for _f, st in limited)
                        wait_for = max(0.05, deadline - time.time())
                done, _ = wait(list(inflight), return_when=FIRST_COMPLETED,
                               timeout=wait_for)
                if not done and budget > 0:
                    # 预算到点：把超时节点按降级结果处理，继续推进后续节点
                    now = time.time()
                    overdue = [f for f, (_n, st) in inflight.items()
                               if now - st >= budget and self._budget_limited(_n)]
                    for fut in overdue:
                        nid, _st = inflight.pop(fut)
                        fut.cancel()
                        data = self.nodes.get(nid) or {}
                        with self._lock:
                            self.skipped_nodes.append(nid)
                            self.budget_dropped.append(nid)
                        self.results[nid] = {"text": "", "section": "", "result": ""}
                        print("[LocalDSL] 支路超时降级: %s" % (data.get("title") or nid),
                              flush=True)
                        for e in (self.out.get(nid) or []):
                            t = str(e.get("target"))
                            if t not in self.nodes:
                                continue
                            activated.add(t)
                            if pending.get(t, 0) > 0:
                                pending[t] -= 1
                            if pending.get(t, 0) == 0 and t in activated and t not in scheduled:
                                scheduled.add(t)
                                ready.append(t)
                    while ready and error is None:
                        submit(ready.popleft())
                    continue
                for fut in done:
                    nid, _started = inflight.pop(fut)
                    try:
                        nid, out, handle = fut.result()
                    except Exception as exc:
                        error = exc
                        break
                    if out is not None:
                        self.results[nid] = out
                    chosen = self._resolve_edges(nid, handle)
                    chosen_ids = {id(e) for e in chosen}
                    for e in (self.out.get(nid) or []):
                        t = str(e.get("target"))
                        if t not in self.nodes:
                            continue
                        if id(e) in chosen_ids:
                            activated.add(t)
                        if pending.get(t, 0) > 0:
                            pending[t] -= 1
                        if pending.get(t, 0) == 0 and t in activated and t not in scheduled:
                            scheduled.add(t)
                            ready.append(t)
                while ready and error is None:
                    submit(ready.popleft())
            if error is not None:
                # 其余在途任务直接放弃，避免异常后继续消耗模型额度
                for fut in list(inflight):
                    fut.cancel()
                raise error

        ordered = [(nid, self._answer_by_node[nid]) for nid in self.nodes
                   if nid in self._answer_by_node]
        answer = "\n".join(p for _nid, p in ordered if p and str(p).strip()).strip()
        elapsed = time.time() - started_at
        return {
            "answer": answer,
            "sources": self.sources,
            "conversation": dict(self.conv_vars),
            "node_count": len(self.results),
            "llm_calls": self.llm_calls,
            "skipped_nodes": list(self.skipped_nodes),
            "elapsed": elapsed,
            "budget_dropped": list(self.budget_dropped),
        }


def invoke_agent(agent_key, query, inputs=None, conversation_state=None,
                 apps_dir=None, query_cb=None, llm_cb=None, progress_cb=None,
                 branch_filter=None):
    """按应用键调用对应 DSL。"""
    fname = AGENT_DSL_FILE.get(agent_key)
    if not fname:
        raise WorkflowError("未知应用键: %s" % agent_key)
    base = find_apps_dir(apps_dir)
    path = os.path.join(base, fname)
    if not os.path.isfile(path):
        # 尝试无后缀目录
        alt = os.path.join(find_apps_dir(_ALT_APPS_DIR), fname)
        if os.path.isfile(alt):
            path = alt
        else:
            raise WorkflowError("找不到 DSL 文件: %s" % path)
    wf = LocalWorkflow(path, query_cb=query_cb, llm_cb=llm_cb, progress_cb=progress_cb,
                       branch_filter=branch_filter)
    return wf.invoke(query, inputs=inputs, conversation_state=conversation_state)


# ---------------- 自测 ----------------
if __name__ == "__main__":
    import sys
    base = find_apps_dir()
    print("apps_dir:", base)
    if not os.path.isdir(base):
        print("未找到 DSL 目录"); sys.exit(1)
    # 桩模型：验证图能跑通（不产生真实答案）
    def stub_llm(messages, temp, model):
        return "【桩答复】" + (messages[-1]["content"][:40] if messages else "")
    def stub_query(q, k):
        return [{"content": "桩资料：" + q[:20], "score": 0.9}]
    files = sorted(f for f in os.listdir(base) if f.endswith(".yml"))
    for f in files:
        if "候选" in f:
            continue
        wf = LocalWorkflow(os.path.join(base, f), query_cb=stub_query, llm_cb=stub_llm)
        try:
            r = wf.invoke("测试问题", inputs={"role": "student"})
            print("%-24s nodes=%3d llm=%2d answer=%d字" % (
                f[:24], r["node_count"], r["llm_calls"], len(r["answer"])))
        except Exception as exc:
            print("%-24s ERROR: %s" % (f[:24], exc))
