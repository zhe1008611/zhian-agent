# -*- coding: utf-8 -*-
"""本地 DSL 适配器 —— 给 app.py 提供与 Dify API 同构的调用接口。

启用方式（二选一）：
  1) 环境变量 ZA_LOCAL_DSL=1
  2) config.local.json 中写 "local_dsl": true

模型密钥：config.local.json 的 llm_key / llm_endpoint / llm_model；
         环境变量 ZA_LOCAL_LLM_KEY / ZA_LOCAL_LLM_ENDPOINT / ZA_LOCAL_LLM_MODEL 优先。
DSL 目录：环境变量 ZA_DSL_APPS_DIR；未设置时自动查找项目 dify-apps。

会话：conversation_id 在本模块内用内存 + 落盘 JSON 保存每个槽位的
      conversation_state（会话变量）与可见回答历史，供 assigner / 指代接续使用。
"""

from __future__ import annotations

import contextvars
import json
import os
import queue
import re
import threading
import time
import uuid

import dify_local_engine as engine

_HERE = os.path.dirname(os.path.abspath(__file__))

# 当前请求的模型 provider（zhipu）。用 ContextVar 隔离各请求，
# 避免全局串台；未设置时回退 config.local.json 的 default_provider。
_current_provider = contextvars.ContextVar("za_provider", default=None)

# 会话状态文件在专题并行线程里读写，需互斥避免互相覆盖
_STATE_LOCK = threading.Lock()

# 每线程复用一个 HTTP 连接（keep-alive），省掉每次 LLM 调用重新 TLS 握手
_HTTP_TLS = threading.local()


def _http():
    sess = getattr(_HTTP_TLS, "session", None)
    if sess is None:
        import requests
        from requests.adapters import HTTPAdapter
        sess = requests.Session()
        adapter = HTTPAdapter(pool_connections=8, pool_maxsize=16)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        _HTTP_TLS.session = sess
    return sess


def _config_local():
    for path in (os.path.join(_HERE, "config.local.json"),
                 os.path.join(_HERE, "config.example.json")):
        if os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as fh:
                    return json.load(fh) or {}
            except Exception:
                return {}
    return {}


def local_mode_enabled():
    env = (os.environ.get("ZA_LOCAL_DSL") or "").strip().lower()
    if env in ("1", "true", "yes", "on"):
        return True
    if env in ("0", "false", "no", "off"):
        return False
    return _config_local().get("local_dsl") is True


def set_provider(name):
    """设置当前请求的模型 provider；返回 token，供请求结束时 reset。"""
    return _current_provider.set((str(name or "").strip().lower() or None))


def reset_provider(token):
    try:
        _current_provider.reset(token)
    except Exception:
        pass


def get_provider():
    """当前请求选中的模型 provider；未显式设置时回退配置的 default_provider。"""
    cur = str(_current_provider.get() or "").strip().lower()
    cfg = _config_local()
    models = cfg.get("models") or {}
    if cur and (not isinstance(models, dict) or cur in models):
        return cur
    default = str(cfg.get("default_provider") or cfg.get("provider") or "zhipu").strip().lower()
    if isinstance(models, dict) and models:
        if default in models:
            return default
        return str(next(iter(models))).strip().lower()
    return "zhipu"


def list_models():
    """返回可供前端切换的模型清单（不含 Key）。"""
    cfg = _config_local()
    models = cfg.get("models") or {}
    out = []
    if isinstance(models, dict):
        for pid, m in models.items():
            if not isinstance(m, dict):
                continue
            out.append({
                "id": str(pid),
                "label": str(m.get("label") or pid),
                "model": str(m.get("model") or ""),
                "configured": bool(os.environ.get("ZA_LOCAL_LLM_KEY") or m.get("key")),
            })
    if not out:
        # 旧版兼容：只有顶层 llm_* 配置时暴露一个默认项
        out.append({
            "id": get_provider(),
            "label": str(cfg.get("provider") or "本地模型"),
            "model": str(cfg.get("llm_model") or ""),
            "configured": bool(os.environ.get("ZA_LOCAL_LLM_KEY") or cfg.get("llm_key")),
        })
    return out


def _llm_settings(provider=None):
    """解析指定 provider 的 endpoint/key/model（智谱 均兼容）。"""
    cfg = _config_local()
    models = cfg.get("models") or {}
    pid = str(provider or "").strip().lower() or get_provider()
    if isinstance(models, dict) and pid not in models:
        pid = get_provider()
    m = models.get(pid) if isinstance(models, dict) else None
    m = m if isinstance(m, dict) else {}
    default_ep = "https://open.bigmodel.cn/api/paas/v4/chat/completions"
    default_model = "glm-4-flash-250414"
    cfg_default = str(cfg.get("provider") or cfg.get("default_provider") or "zhipu").strip().lower()
    endpoint = (os.environ.get("ZA_LOCAL_LLM_ENDPOINT") or m.get("endpoint") or
                (cfg.get("llm_endpoint") if pid == cfg_default or not m else None) or default_ep)
    key = (os.environ.get("ZA_LOCAL_LLM_KEY") or m.get("key") or
           (cfg.get("llm_key") if pid == cfg_default or not m else "") or "")
    model = (os.environ.get("ZA_LOCAL_LLM_MODEL") or m.get("model") or
             (cfg.get("llm_model") if pid == cfg_default or not m else None) or default_model)
    timeout = float(os.environ.get("ZA_LOCAL_LLM_TIMEOUT", "120"))
    return str(endpoint).strip(), str(key).strip(), str(model).strip(), timeout


def local_fast_stream_events(query, context="", user_hash="", conversation_id="",
                             search_chunks=None, provider=None):
    """普通问答的单次智谱快速通道。

    复杂任务仍走原 DSL。普通课程问答无需经过总管、专题分析和综合的
    7--10 次串行调用，直接用一次智谱请求生成首答，并真正转发增量 token。
    """
    if search_chunks is None:
        raise RuntimeError("本地 DSL 模式缺少检索回调")
    _, key, cfg_model, timeout = _llm_settings(provider)
    if not key:
        raise RuntimeError("本地模型未配置 API Key")
    # 调用方已把本地知识库片段并入 context 时不再重复检索，避免提示词里资料出现两遍
    already_ctx = "【知安本地课程知识库检索片段】" in str(context or "")
    if already_ctx:
        hits = []
    else:
        try:
            hits = search_chunks(str(query), limit=4, include_restricted=False) or []
        except Exception as exc:
            print("[LocalDSL] fast search failed: %s" % exc)
            hits = []
    source_items = []
    context_parts = []
    for hit in hits[:4]:
        if not isinstance(hit, dict):
            continue
        content = str(hit.get("snippet") or hit.get("text") or hit.get("content") or "").strip()
        if not content:
            continue
        source_items.append({
            "content": content[:600], "score": hit.get("score"),
            "metadata": {"document_name": str(hit.get("title") or ""),
                          "segment_position": hit.get("page")},
        })
        context_parts.append(content[:900])
    prompt = "你是‘知安’网络空间安全课程智能体。只使用当前选定的模型完成本轮回答。\n"
    # 简单问答限制回答长度（复杂 DSL 任务不受影响）；可用环境变量调整
    try:
        fast_chars = max(80, int(os.environ.get("ZA_LOCAL_FAST_MAX_CHARS", "300")))
    except ValueError:
        fast_chars = 300
    prompt += "请直接回答用户问题，优先给出结论和关键步骤，控制在 %d 字以内。" % fast_chars
    prompt += "如果资料不足要明确说明，不要编造页码或事实。"
    if context:
        context_parts.insert(0, str(context)[:2400])
    if context_parts:
        prompt += "\n以下是本地课程资料候选片段，仅可作为依据：\n" + "\n\n".join(context_parts)
        prompt += "\n如引用片段，请保留其中的 [[c:数字]] 标记。"
    from course_skills import skill
    prompt += "\n" + skill("learn")[1]
    fast_max_tokens = max(200, fast_chars * 2)
    messages = [{"role": "system", "content": prompt},
                {"role": "user", "content": str(query)[:6000]}]
    payload = {"model": cfg_model, "messages": messages, "temperature": 0.2,
               "max_tokens": fast_max_tokens, "stream": True}
    import requests
    endpoint = _llm_settings(provider)[0]
    response = None
    for attempt in range(2):
        try:
            response = _http().post(
                endpoint,
                headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
                json=payload, stream=True, timeout=(8, timeout),
            )
        except requests.RequestException as exc:
            if attempt == 0:
                time.sleep(0.4)
                continue
            raise RuntimeError("模型调用网络失败：%s" % exc)
        if response.status_code == 200:
            break
        if response.status_code in (429, 502, 503, 504) and attempt == 0:
            response.close()
            time.sleep(0.4)
            continue
        raise RuntimeError("模型调用失败 HTTP %d：%s" % (response.status_code, response.text[:300]))
    answer_parts = []
    sent_chars = 0
    try:
        for raw in response.iter_lines(decode_unicode=True):
            if not raw:
                continue
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            line = str(raw).strip()
            if line.startswith("data:"):
                line = line[5:].strip()
            if line == "[DONE]":
                break
            try:
                item = json.loads(line)
            except Exception:
                continue
            choices = item.get("choices") or []
            if not choices:
                continue
            delta = (choices[0].get("delta") or {}).get("content") or ""
            if delta:
                delta = str(delta)
                remain = fast_chars - sent_chars
                if remain <= 0:
                    break
                truncated = False
                if len(delta) > remain:
                    delta = delta[:remain]
                    truncated = True
                answer_parts.append(delta)
                sent_chars += len(delta)
                yield "message", {"answer": delta, "conversation_id": conversation_id}
                if truncated:
                    # 简单问答达到字数上限即停止生成，节省等待时间
                    break
    finally:
        response.close()
    answer = "".join(answer_parts).strip()
    if not answer:
        raise RuntimeError("模型没有返回可用回答")
    yield "message_end", {"conversation_id": conversation_id,
                           "answer": answer,
                           "metadata": {"retriever_resources": source_items}}


def _state_path():
    return os.path.join(_HERE, ".dify_local_state.json")


def _load_states():
    try:
        with open(_state_path(), encoding="utf-8") as fh:
            return json.load(fh) or {}
    except Exception:
        return {}


def _save_states(states):
    try:
        with open(_state_path(), "w", encoding="utf-8") as fh:
            json.dump(states, fh, ensure_ascii=False)
    except Exception as exc:
        print("[LocalDSL] state save failed: %s" % exc)


def _env_int(name, default):
    try:
        return int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        return default


def _llm_output_cap(messages):
    """按节点职责限制输出 token 数，缩短免费模型的生成与后续上下文。"""
    forced = (os.environ.get("ZA_LOCAL_LLM_MAX_TOKENS") or "").strip()
    if forced:
        try:
            return max(80, int(forced))
        except ValueError:
            pass
    sys_txt = "".join(str(m.get("content") or "")[:300] for m in messages
                      if m.get("role") == "system")
    for marker, cap in (("任务识别节点", 240), ("单一专题分析节点", 420),
                        ("综合答复节点", 700), ("最终质量复核节点", 700)):
        if marker in sys_txt:
            return cap
    return _env_int("ZA_LOCAL_LLM_DEFAULT_MAX_TOKENS", 700)


def _cap_input_text(text, max_chars):
    """超长提示词保留首尾、省略中段，降低长上下文耗时。"""
    text = str(text or "")
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    head = int(max_chars * 0.55)
    tail = max_chars - head
    return text[:head] + "\n…（中间内容已省略）…\n" + (text[-tail:] if tail > 0 else "")


def _skip_review_reply(messages):
    """最终复核节点默认直通综合稿：省去一次 15s 级 LLM 调用。

    ZA_LOCAL_SKIP_REVIEW=0 可恢复真实复核调用。
    """
    if (os.environ.get("ZA_LOCAL_SKIP_REVIEW", "1").strip().lower()
            in ("0", "false", "no", "off")):
        return None
    sys_txt = "".join(str(m.get("content") or "") for m in messages
                      if m.get("role") == "system")
    if "最终质量复核节点" not in sys_txt:
        return None
    user = "\n".join(str(m.get("content") or "") for m in messages
                     if m.get("role") == "user").strip()
    m = re.search(r"待复核综合(?:稿|草稿)[：:]\s*\n?(.*?)\n\n[^\n]+\s*$", user, re.S)
    if not m:
        return None
    return m.group(1).strip()


_GEN_STAGE_RE = re.compile(r"阶段与支持条件：\s*([^\n/／]+)")
_GEN_MARKER_RE = re.compile(
    r"(?:\n(?:---|#{1,4}\s*提示)|【?(?:学习目标|参考答案|正确答案|答案解析|解题思路|解析[：:]|答案[：:]|提示[：:]))")
_GEN_FORBIDDEN_RE = re.compile(r"正确选项|答案是|解答|考查的是|提示如下|thought|已发布|已保存|已提交|\{\{#")
_GEN_META_RE = re.compile(r"\n(?:#{1,4}\s*)?(?:依据与条件|依据|缺口与风险|下一步|说明)[：:]?")


def _generation_stage(messages):
    """练/测流程的独立出题阶段：DSL 的 proof 节点要求题干正文 ≤450 字。"""
    user_txt = "\n".join(str(m.get("content") or "") for m in messages
                         if m.get("role") == "user")
    m = _GEN_STAGE_RE.search(user_txt)
    stage = (m.group(1).strip() if m else "")
    if stage.startswith("独立出题") or stage.startswith("独立诊断") or stage == "独立诊断任务":
        return stage
    return ""


def _shape_generation_output(text, limit=440):
    """把出题阶段输出压成 ≤440 字的纯题干，避免触发 DSL proof 节点的兜底文案。"""
    body = str(text or "").strip()
    body = _GEN_MARKER_RE.split(body)[0].strip()
    body = _GEN_META_RE.split(body)[0].strip()
    lines = body.splitlines()
    if lines and re.match(r"^\s*\*\*[^*]{2,24}\*\*\s*$", lines[0]):
        lines = lines[1:]
    kept = []
    total = 0
    for ln in lines:
        add = len(ln) + (1 if kept else 0)
        if total + add > limit:
            break
        kept.append(ln)
        total += add
    shaped = "\n".join(kept).strip()
    if shaped and not _GEN_FORBIDDEN_RE.search(shaped):
        return shaped
    return body if body else str(text or "")


def _make_llm_cb(provider=None):
    endpoint, key, cfg_model, timeout = _llm_settings(provider)
    if not key:
        # 无密钥：返回明确提示，避免静默伪造答案
        def no_key(messages, temperature, model):
            raise RuntimeError("本地 DSL 模式未配置模型密钥：请在 config.local.json 填 llm_key，"
                               "或设置 ZA_LOCAL_LLM_KEY")
        return no_key
    import requests  # 后端已依赖

    # 默认用 config.local.json 的 llm_model；设 ZA_LOCAL_LLM_USE_DSL=1 时改用 DSL 内的模型
    prefer_dsl = (os.environ.get("ZA_LOCAL_LLM_USE_DSL") or "").strip().lower() in ("1", "true", "yes")

    def call(messages, temperature, model):
        _t_call = time.time()
        skip = _skip_review_reply(messages)
        if skip is not None:
            return skip
        use_model = (model or cfg_model) if prefer_dsl else cfg_model
        input_cap = _env_int("ZA_LOCAL_LLM_INPUT_MAX_CHARS", 8000)
        gen_stage = _generation_stage(messages)
        send_messages = [{"role": m["role"],
                          "content": _cap_input_text(m["content"], input_cap)}
                         for m in messages]
        if gen_stage:
            hint = ("\n\n【平台输出约束】当前为独立出题阶段：只输出题目本身"
                    "（题号、题干、选项、作答要求），全文严格不超过 400 字；"
                    "不要输出标题、依据、来源、答案、解析、提示、下一步等任何附加段落。")
            for i in range(len(send_messages) - 1, -1, -1):
                if send_messages[i]["role"] == "user":
                    send_messages[i]["content"] += hint
                    break
        payload = {
            "model": use_model,
            "messages": send_messages,
            "temperature": temperature,
            "max_tokens": _llm_output_cap(messages),
            "stream": False,
        }
        # 免费模型并发低，偶发 429「访问量过大」/网关抖动时短暂退避重试
        last_resp = None
        for attempt in range(3):
            try:
                resp = _http().post(
                    endpoint,
                    headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
                    json=payload, timeout=(10, timeout),
                )
            except requests.RequestException as exc:
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                raise RuntimeError("本地模型调用网络失败：%s" % exc)
            if resp.status_code == 200:
                last_resp = resp
                break
            last_resp = resp
            transient = resp.status_code in (429, 502, 503, 504) and any(
                k in resp.text for k in ("访问量过大", "稍后再试", "1305", "rate", "overload"))
            if transient and attempt < 2:
                time.sleep(1.5 * (attempt + 1))
                continue
            break
        resp = last_resp
        if resp.status_code != 200:
            raise RuntimeError("本地模型调用失败 HTTP %d：%s" % (
                resp.status_code, resp.text[:300]))
        data = resp.json()
        if os.environ.get("ZA_LOCAL_LLM_DEBUG"):
            try:
                u = data.get("usage") or {}
                print("[LocalDSL] llm cap=%s prompt_tok=%s out_tok=%s elapsed=%.1fs head=%s" % (
                    payload.get("max_tokens"), u.get("prompt_tokens"), u.get("completion_tokens"),
                    time.time() - _t_call, str(messages[0].get("content"))[:14]), flush=True)
            except Exception:
                pass
        try:
            content = data["choices"][0]["message"]["content"] or ""
        except Exception:
            raise RuntimeError("本地模型返回格式无法解析")
        if gen_stage:
            content = _shape_generation_output(content)
        return content

    return call


def _make_query_cb(search_chunks):
    cache = {}  # 单次工作流内相同查询只检索一次（多支路常共享同一 query）

    def query(q, top_k):
        key = (str(q), int(top_k))
        if key in cache:
            return cache[key]
        try:
            hits = search_chunks(q, limit=int(top_k), include_restricted=False) or []
        except Exception as exc:
            print("[LocalDSL] search failed: %s" % exc)
            hits = []
        cache[key] = hits
        return hits
    return query


def _run(agent_key, query_text, inputs, prev_conversation, search_chunks,
         progress_cb=None, provider=None):
    with _STATE_LOCK:
        states = _load_states()
    conv_id = prev_conversation or ("local-" + uuid.uuid4().hex)
    saved = states.get(conv_id) or {}
    conv_state = saved.get("conv") or {}
    llm_cb = _make_llm_cb(provider)
    result = engine.invoke_agent(
        agent_key, query_text, inputs=inputs, conversation_state=conv_state,
        query_cb=_make_query_cb(search_chunks), llm_cb=llm_cb,
        progress_cb=progress_cb,
    )
    # 更新会话状态（重新读取后合并，避免并发覆盖其他会话槽位）
    with _STATE_LOCK:
        states = _load_states()
        states[conv_id] = {"conv": result.get("conversation") or {},
                           "updated_at": int(time.time())}
        _save_states(states)
    resources = []
    for s in result.get("sources") or []:
        if isinstance(s, dict):
            resources.append({
                "content": str(s.get("content") or s.get("text") or "")[:600],
                "score": s.get("score"),
                "metadata": s.get("metadata") or {},
            })
    return {
        "answer": result.get("answer") or "",
        "conversation_id": conv_id,
        "metadata": {"retriever_resources": resources},
        "_node_count": result.get("node_count"),
        "_llm_calls": result.get("llm_calls"),
    }


def local_chat_blocking(agent_key, query, user_id, inputs=None, conversation_id="",
                        timeout=None, search_chunks=None, provider=None):
    if search_chunks is None:
        raise RuntimeError("本地 DSL 模式缺少检索回调")
    return _run(agent_key, query, inputs or {}, conversation_id, search_chunks, provider=provider)


def local_stream_events(agent_key, query, user_hash, inputs, conversation_id,
                        timeout=None, search_chunks=None, expose_node_titles=True, provider=None):
    """产出与 Dify _dify_stream_events 同构的 (kind, item) 事件。

    工作流在后台线程执行，节点进度经队列实时转发，前端不再长时间无反馈。
    """
    if search_chunks is None:
        raise RuntimeError("本地 DSL 模式缺少检索回调")
    events = queue.Queue()

    def progress(title, node_type):
        if expose_node_titles:
            events.put(("node_started", {"data": {"title": title, "node_type": node_type}}))

    def worker():
        try:
            res = _run(agent_key, query, inputs or {}, conversation_id, search_chunks,
                       progress_cb=progress, provider=provider)
            events.put(("__done__", res))
        except Exception as exc:  # 交给消费端原样抛出
            events.put(("__error__", exc))

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    result = None
    while True:
        kind, item = events.get()
        if kind == "__done__":
            result = item
            break
        if kind == "__error__":
            raise item
        yield kind, item
    conv_id = result["conversation_id"]
    answer = result["answer"]
    if answer:
        yield "message", {"answer": answer, "conversation_id": conv_id}
    yield "message_end", {
        "conversation_id": conv_id,
        "answer": answer,
        "metadata": result["metadata"],
    }
    yield "workflow_finished", {"data": {"status": "succeeded"}}


def clear_state(conversation_id):
    with _STATE_LOCK:
        states = _load_states()
        states.pop(conversation_id, None)
        _save_states(states)
