import json
import os
import sqlite3
import tempfile
import unittest

from flask import has_app_context

import app as zhian_app


class DifyOrchestratorTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.old_db_path = zhian_app.DB_PATH
        zhian_app.DB_PATH = os.path.join(self.temp_dir.name, "test.db")
        db = sqlite3.connect(zhian_app.DB_PATH)
        try:
            db.executescript(zhian_app.SCHEMA)
        finally:
            db.close()

        self.originals = {
            "load_dify_cfg": zhian_app.load_dify_cfg,
            "has_input": zhian_app._dify_app_has_input,
            "blocking": zhian_app._dify_chat_blocking,
            "stream": zhian_app._dify_stream_events,
        }
        zhian_app.load_dify_cfg = lambda: {
            "base_url": "http://127.0.0.1/v1", "connect_timeout": 2, "read_timeout": 60,
            "apps": {key: {"api_key": "test"} for key in zhian_app.DIFY_AGENT_NAMES},
        }
        zhian_app._dify_app_has_input = lambda _app, _variable: True
        self.client = zhian_app.app.test_client()

    def tearDown(self):
        if has_app_context():
            zhian_app.close_db()
        for name, value in self.originals.items():
            if name == "has_input":
                zhian_app._dify_app_has_input = value
            elif name == "blocking":
                zhian_app._dify_chat_blocking = value
            elif name == "stream":
                zhian_app._dify_stream_events = value
            else:
                zhian_app.load_dify_cfg = value
        zhian_app.DB_PATH = self.old_db_path
        self.temp_dir.cleanup()

    def ask(self, text, chat_id, shortcut=None, agent="manager"):
        payload = {
            "messages": [{"role": "user", "content": text}],
            "user_id": "test-user", "role": "student", "chat_id": chat_id, "agent": agent,
        }
        if shortcut:
            payload["shortcut"] = shortcut
        response = self.client.post("/api/llm/chat", json=payload)
        self.assertEqual(response.status_code, 200)
        body = response.get_data(as_text=True)
        response.close()
        self.assertIn("data: [DONE]", body)
        events = []
        for line in body.splitlines():
            if not line.startswith("data: ") or line == "data: [DONE]":
                continue
            events.append(json.loads(line[6:]))
        return body, events

    def test_direct_single_and_parallel_multi_agent_paths(self):
        specialist_calls = []
        synthesis_queries = []
        def blocking(agent, query, _user, inputs=None, conversation_id="", timeout=None, provider=None):
            intent = (inputs or {}).get("intent")
            if agent == "manager" and intent == "route":
                if query.startswith("multi:"):
                    decision = {"mode": "route", "agents": ["learn", "test"], "response_to_user": ""}
                elif query.startswith("restricted:"):
                    decision = {"mode": "route", "agents": ["教", "学"], "response_to_user": ""}
                elif query.startswith("misc:"):
                    decision = {"mode": "direct", "agents": [], "response_to_user": "direct answer"}
                else:
                    decision = {"mode": "route", "agents": ["learn"], "response_to_user": ""}
                return {"answer": json.dumps(decision), "conversation_id": "manager-route"}
            if agent != "manager":
                specialist_calls.append(agent)
            if agent == "test":
                return {"answer": "test specialist answer", "conversation_id": "test-conversation"}
            return {"answer": "learn specialist answer", "conversation_id": "learn-conversation"}

        def stream(agent, query, _user, inputs, _conversation, timeout=None, provider=None):
            if agent == "manager" and (inputs or {}).get("intent") == "synthesize":
                synthesis_queries.append(query)
                answer = json.dumps({"mode": "synthesize", "response_to_user": "combined answer",
                                     "next_task_summary": "continue next time"})
            else:
                answer = "single specialist answer"
            yield "message", {"event": "message", "answer": answer, "conversation_id": agent + "-stream"}
            yield "workflow_finished", {"event": "workflow_finished", "data": {"status": "succeeded"}}

        zhian_app._dify_chat_blocking = blocking
        zhian_app._dify_stream_events = stream

        direct, _ = self.ask("misc: greetings", "chat-direct")
        self.assertIn("direct answer", direct)

        single, _ = self.ask("single: concept", "chat-single")
        self.assertIn("single specialist answer", single)

        multi, _ = self.ask("multi: two topics", "chat-multi")
        self.assertIn("combined answer", multi)

        restricted, _ = self.ask("restricted: teacher and learning question", "chat-restricted")
        self.assertIn("combined answer", restricted)
        self.assertNotIn("teacher", specialist_calls)
        self.assertIn("learn", specialist_calls)
        self.assertTrue(any('"status": "denied"' in query for query in synthesis_queries))

        db = sqlite3.connect(zhian_app.DB_PATH)
        try:
            conversations = set(db.execute("SELECT chat_id,agent_key FROM dify_conversation").fetchall())
            self.assertIn(("chat-single", "manager_route"), conversations)
            self.assertIn(("chat-single", "learn"), conversations)
            self.assertIn(("chat-multi", "learn"), conversations)
            self.assertIn(("chat-multi", "test"), conversations)
            self.assertIn(("chat-multi", "manager_synth"), conversations)
            saved = db.execute("SELECT summary_json FROM agent_handoff WHERE chat_id='chat-multi'").fetchone()
            self.assertEqual(json.loads(saved[0])["next_step"], "continue next time")
        finally:
            db.close()

    def test_home_shortcuts_skip_manager_route_and_call_only_mapped_specialist(self):
        blocked_route_calls = []
        specialist_calls = []
        specialist_inputs = []

        def blocking(agent, *_args, **_kwargs):
            blocked_route_calls.append(agent)
            raise AssertionError("known home shortcut must not call manager route")

        def stream(agent, query, _user, inputs, _conversation, timeout=None, provider=None):
            specialist_calls.append(agent)
            specialist_inputs.append((agent, inputs or {}))
            yield "node_started", {"event": "node_started", "data": {
                "title": "检查请求范围", "inputs": {"private_input": "must-not-be-forwarded"}}}
            yield "message", {"event": "message", "answer": "shortcut answer"}
            yield "workflow_finished", {"event": "workflow_finished",
                                        "data": {"status": "succeeded"}}

        zhian_app._dify_chat_blocking = blocking
        zhian_app._dify_stream_events = stream
        original_config = zhian_app.load_dify_cfg
        def quick_config():
            cfg = original_config()
            cfg["apps"]["learn"]["quick_mode"] = True
            cfg["apps"]["practice"]["quick_mode"] = True
            return cfg
        zhian_app.load_dify_cfg = quick_config
        def parameters_lookup(*_args):
            raise AssertionError("known shortcut must not make a blocking /parameters lookup")
        zhian_app._dify_app_has_input = parameters_lookup
        for shortcut, expected_agent in (
            ("home_knowledge", "learn"),
            ("home_lab", "lab"),
            ("home_review", "practice"),
        ):
            body, events = self.ask("shortcut query", "shortcut-" + shortcut, shortcut=shortcut)
            self.assertIn("shortcut answer", body)
            self.assertIn('"progress": "检查请求范围"', body)
            self.assertNotIn("must-not-be-forwarded", body)
            self.assertEqual(expected_agent, events[0]["agent_key"])
            self.assertEqual(expected_agent, events[-1]["agent_key"])
        self.assertEqual([], blocked_route_calls)
        self.assertEqual(["learn", "lab", "practice"], specialist_calls)
        self.assertEqual([
            ("learn", {"za_mode": "quick"}),
            ("lab", {}),
            ("practice", {"za_mode": "quick"}),
        ], specialist_inputs)

    def test_student_cannot_directly_call_teacher_agent(self):
        response = self.client.post("/api/llm/chat", json={
            "messages": [{"role": "user", "content": "备课"}],
            "chat_id": "student-teacher-denied", "agent": "teacher",
        })
        self.assertEqual(403, response.status_code)

    def test_unknown_shortcut_falls_back_to_manager(self):
        routes = []

        def route(agent, *args, **kwargs):
            routes.append(agent)
            return {"answer": json.dumps({"mode": "direct", "response_to_user": "normal"})}

        zhian_app._dify_chat_blocking = route
        response = self.client.post("/api/llm/chat", json={
            "messages": [{"role": "user", "content": "shortcut query"}],
            "chat_id": "invalid-home-shortcut", "agent": "manager", "shortcut": "manager",
        }, buffered=True)
        self.assertEqual(200, response.status_code)
        self.assertEqual(["manager"], routes)
        self.assertIn("normal", response.get_data(as_text=True))
        response.close()

    def test_role_policy_blocks_teacher_specialist_for_student(self):
        allowed, denied = zhian_app._apply_route_role_policy(
            ["teach", "learn", "teach"], "student")
        self.assertEqual(allowed, ["learn"])
        self.assertEqual(denied, ["teach"])
        allowed, denied = zhian_app._apply_route_role_policy(
            ["teach", "learn"], "teacher")
        self.assertEqual(allowed, ["teach", "learn"])
        self.assertEqual(denied, [])

    def test_fallback_keeps_all_relevant_specialists(self):
        decision = zhian_app._route_fallback(
            "为什么认证？请给我练习题、测评题，做学情分析并设计实验。", "student")
        self.assertIsNotNone(decision)
        self.assertEqual(decision["agents"], ["evaluate", "assess", "lab", "practice", "qa"])

    def test_explicit_full_review_selects_seven_specialists(self):
        self.assertTrue(zhian_app._requests_full_specialist_review("请全方位分析这个学习任务"))
        self.assertTrue(zhian_app._requests_full_specialist_review("让七个智能体都分析一次"))
        self.assertFalse(zhian_app._requests_full_specialist_review("给我全面讲解一下认证"))

    def test_handoff_records_denied_and_failed_specialists(self):
        summary = zhian_app._build_handoff(
            "检查本次任务", "student", {}, "已完成可用部分", [
                {"agent": "课程智能体-教", "status": "denied", "answer": ""},
                {"agent": "课程智能体-学", "status": "failed", "answer": ""},
            ])
        self.assertEqual(summary["unresolved_points"], [
            "角色权限限制：课程智能体-教", "部分专题调用失败：课程智能体-学"
        ])


if __name__ == "__main__":
    unittest.main()
