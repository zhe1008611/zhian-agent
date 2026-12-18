import sqlite3
import tempfile
import unittest
from pathlib import Path

import app as zhian_app


class KnowledgeAccessTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "knowledge.db"
        self.original_db_path = zhian_app.DB_PATH
        zhian_app.DB_PATH = str(self.db_path)
        zhian_app.app.config["TESTING"] = True
        conn = sqlite3.connect(self.db_path)
        conn.executescript("""
            CREATE TABLE user(id INTEGER PRIMARY KEY,name TEXT,role TEXT,status TEXT,is_admin INTEGER DEFAULT 0);
            CREATE TABLE asset(id INTEGER PRIMARY KEY,title TEXT,chapter TEXT,kind TEXT,author TEXT,filename TEXT,
                size INTEGER,summary TEXT,uploader_id INTEGER DEFAULT 0,mime TEXT DEFAULT '',
                index_status TEXT DEFAULT 'ok',page_count INTEGER DEFAULT 0);
            CREATE TABLE chunk(id INTEGER PRIMARY KEY,asset_id INTEGER,page INTEGER,seq INTEGER,
                heading TEXT,text TEXT,chars INTEGER,UNIQUE(asset_id,page,seq));
            CREATE TABLE chunk_term(term TEXT,chunk_id INTEGER,PRIMARY KEY(term,chunk_id));
            CREATE TABLE kb_sync_document(local_doc_id TEXT,dataset_id TEXT,local_asset_id INTEGER,sync_status TEXT);
            INSERT INTO user VALUES(1,'Teacher','teacher','active',1),(2,'Student','student','active',0);
            INSERT INTO asset VALUES(1,'网络安全基础','第3章','pdf','','network.pdf',100,'',0,'application/pdf','ok',2);
            INSERT INTO asset VALUES(2,'网络安全题库','题库','docx','','questions.docx',100,'',0,'','ok',1);
            INSERT INTO asset VALUES(3,'旧版资料','课程','txt','','old.txt',100,'',0,'','dify_missing',1);
            INSERT INTO chunk VALUES(1,1,1,0,'第1段','数字签名用于完整性校验。',12);
            INSERT INTO chunk VALUES(2,1,1,1,'第2段','数字签名应当结合证书验证。',14);
            INSERT INTO chunk VALUES(3,2,1,0,'题库答案','数字签名题的标准答案。',13);
            INSERT INTO chunk VALUES(4,3,1,0,'旧片段','数字签名旧资料内容。',13);
            UPDATE asset SET index_status='ok' WHERE id=3;
            INSERT INTO kb_sync_document VALUES('asset:3','dataset',3,'dify_missing');
        """)
        conn.executemany("INSERT INTO chunk_term VALUES(?,?)", [
            ("数字", 1), ("签名", 1), ("完整性", 1),
            ("数字", 2), ("签名", 2), ("证书", 2),
            ("数字", 3), ("签名", 3), ("答案", 3),
            ("数字", 4), ("签名", 4), ("旧资料", 4),
        ])
        conn.commit()
        conn.close()
        self.client = zhian_app.app.test_client()

    def tearDown(self):
        zhian_app.DB_PATH = self.original_db_path
        self.tmp.cleanup()

    def sign_in(self, user_id):
        with self.client.session_transaction() as sess:
            sess["user_id"] = user_id

    def test_search_returns_segment_sequence_and_hides_answer_files(self):
        self.sign_in(2)
        response = self.client.get("/api/search?q=数字签名")
        self.assertEqual(200, response.status_code)
        payload = response.get_json()
        self.assertEqual(2, payload["count"])
        self.assertEqual({1}, {row["asset_id"] for row in payload["items"]})
        self.assertTrue(all("seq" in row for row in payload["items"]))

    def test_assistant_context_only_exposes_answer_assets_to_teacher(self):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        with zhian_app.app.test_request_context("/"):
            from flask import g, session
            g.db = conn
            session["user_id"] = 2
            student_context, _ = zhian_app._local_knowledge_context("标准答案 数字签名", limit=10)
            self.assertNotIn("标准答案", student_context)
            session["user_id"] = 1
            teacher_context, _ = zhian_app._local_knowledge_context("标准答案 数字签名", limit=10)
            self.assertIn("标准答案", teacher_context)

    def test_paginated_reader_merges_same_page_chunks(self):
        self.sign_in(2)
        response = self.client.get("/api/assets/1/pages?page=1")
        self.assertEqual(200, response.status_code)
        body = response.get_json()
        self.assertIn("数字签名用于完整性校验。", body["text"])
        self.assertIn("数字签名应当结合证书验证。", body["text"])
        self.assertIn("第1段", body["heading"])
        self.assertEqual(2, body["total"])

    def test_teacher_only_answer_material_is_protected_on_toc_and_pages(self):
        self.sign_in(2)
        self.assertEqual(403, self.client.get("/api/assets/2/toc").status_code)
        self.assertEqual(403, self.client.get("/api/assets/2/pages?page=1").status_code)
        self.sign_in(1)
        self.assertEqual(200, self.client.get("/api/assets/2/toc").status_code)
        self.assertEqual(200, self.client.get("/api/assets/2/pages?page=1").status_code)

    def test_question_bank_search_is_teacher_only(self):
        self.sign_in(2)
        student = self.client.get("/api/search?q=标准答案")
        self.assertNotIn(2, {row["asset_id"] for row in student.get_json()["items"]})
        self.sign_in(1)
        teacher = self.client.get("/api/search?q=标准答案")
        self.assertIn(2, {row["asset_id"] for row in teacher.get_json()["items"]})

    def test_tombstoned_remote_assets_are_not_searched(self):
        self.sign_in(2)
        response = self.client.get("/api/search?q=旧资料内容")
        self.assertEqual(0, response.get_json()["count"])


if __name__ == "__main__":
    unittest.main()


