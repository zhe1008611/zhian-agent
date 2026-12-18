import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import build_index
import dify_sync
import kb_sync_worker


class FakeDifyClient:
    def __init__(self, config):
        self.config = config
        self.documents = []
        self.segments = {}
        self.calls = []

    def list_documents(self, dataset_id=None):
        return list(self.documents)

    def list_segments(self, document_id, dataset_id=None):
        self.calls.append(("segments", document_id))
        return list(self.segments.get(document_id, []))

    def create_by_file(self, file_path, **kwargs):
        name = kwargs.get("upload_name") or Path(file_path).name
        self.calls.append(("create", Path(file_path).name, name, kwargs.get("indexing_technique")))
        self.documents.append({"id": "created-1", "name": name,
                               "indexing_status": "completed", "updated_at": 7,
                               "enabled": True, "archived": False})
        self.segments["created-1"] = [{"position": 1, "content": "created text"}]
        return {"data": {"document": {"id": "created-1"}, "batch": "b1"}}

    def update_by_file(self, document_id, file_path, **kwargs):
        self.calls.append(("update", document_id, Path(file_path).name))
        self.segments[document_id] = [{"position": 1, "content": Path(file_path).read_text(encoding="utf-8")}]
        doc = next(x for x in self.documents if x["id"] == document_id)
        doc["updated_at"] = int(doc.get("updated_at", 0)) + 1
        return {"data": {"document": {"id": document_id}, "batch": "b2"}}

    def create_by_text(self, *args, **kwargs):
        name, text = args[:2]
        self.calls.append(("create_text", name, kwargs.get("indexing_technique")))
        self.documents.append({"id": "created-text-1", "name": name,
                               "indexing_status": "completed", "updated_at": 7,
                               "enabled": True, "archived": False})
        self.segments["created-text-1"] = [{"position": 1, "content": text}]
        return {"data": {"document": {"id": "created-text-1"}, "batch": "btext"}}

    def update_by_text(self, document_id, name, text, **kwargs):
        self.calls.append(("update_text", document_id, name))
        self.segments[document_id] = [{"position": 1, "content": text}]
        return {"data": {"document": {"id": document_id}, "batch": "btext"}}


class KnowledgeSyncWorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.assets = self.root / "assets-lib"
        self.assets.mkdir()
        self.db_path = self.root / "zhian.db"
        self.conn = sqlite3.connect(self.db_path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript("""
        CREATE TABLE asset(id INTEGER PRIMARY KEY,title TEXT,chapter TEXT,kind TEXT,author TEXT,
          filename TEXT UNIQUE,size INTEGER,summary TEXT,uploader_id INTEGER DEFAULT 0,
          mime TEXT DEFAULT '',index_status TEXT DEFAULT 'pending',page_count INTEGER DEFAULT 0,
          indexed_at INTEGER DEFAULT 0);
        CREATE TABLE chunk(id INTEGER PRIMARY KEY,asset_id INTEGER,page INTEGER,seq INTEGER,
          heading TEXT,text TEXT,chars INTEGER,UNIQUE(asset_id,page,seq));
        CREATE TABLE chunk_term(term TEXT,chunk_id INTEGER,PRIMARY KEY(term,chunk_id));
        CREATE INDEX idx_term ON chunk_term(term);
        """)
        dify_sync.ensure_schema(self.conn)
        path = self.assets / "network.txt"
        path.write_text("数字签名用于验证消息完整性。", encoding="utf-8")
        cur = self.conn.execute(
            "INSERT INTO asset(title,chapter,kind,filename,size,index_status) VALUES(?,?,?,?,?,'pending')",
            ("数字签名", "课程", "txt", path.name, path.stat().st_size))
        self.asset_id = cur.lastrowid
        row = self.conn.execute("SELECT * FROM asset WHERE id=?", (self.asset_id,)).fetchone()
        build_index.index_asset(self.conn, {**dict(row), "path": str(path)}, rebuild=True)
        self.conn.commit()
        self.config_path = self.root / "dify.knowledge.local.json"
        self.config_path.write_text(json.dumps({
            "base_url": "http://127.0.0.1/v1", "dataset_id": "dataset-1",
            "dataset_api_key": "test-key", "allow_dify_writes": True,
        }), encoding="utf-8")
        self.fake = FakeDifyClient(None)
        self.factory = lambda cfg: self.fake

    def _seed_linked_document(self, remote_text, document_id="d1", stamp=1):
        self.fake.documents = [{
            "id": document_id, "name": "network.txt", "indexing_status": "completed",
            "enabled": True, "archived": False, "display_status": "available", "updated_at": stamp,
            "data_source_info": {"upload_file_id": "upload-file-1"},
        }]
        self.fake.segments[document_id] = [{"id": "s1", "position": 1,
                                           "content": remote_text, "enabled": True,
                                           "status": "completed"}]
        asset = self.conn.execute("SELECT * FROM asset WHERE id=?", (self.asset_id,)).fetchone()
        local_hash = dify_sync.sha256_text(kb_sync_worker._text_for_asset(self.conn, self.asset_id))
        remote_hash = dify_sync.sha256_text(dify_sync.segments_text(self.fake.segments[document_id]))
        file_hash = build_index.file_sha256(self.assets / asset["filename"])
        kb_sync_worker._upsert_mapping(
            self.conn, asset=asset, dataset_id="dataset-1", remote_id=document_id,
            local_hash=local_hash, remote_hash=remote_hash, local_file_hash=file_hash,
            source_file_id="upload-file-1", source_filename="network.txt",
            remote_title="network.txt", remote_updated_at=str(stamp),
            segments_checked_at=1000, now=1000)
        self.conn.commit()

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def test_dify_edit_is_imported_as_local_markdown_and_reindexed(self):
        self._seed_linked_document("初始课程内容。")
        first = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                         self.factory, now=1000)
        self.assertEqual("ok", first["status"])
        self.fake.segments["d1"] = [{"id": "s1", "position": 1, "content": "更新后的课程依据，带有引用条件。"}]
        self.fake.documents[0]["updated_at"] = 2
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1100)
        self.assertEqual(1, result["jobs_processed"])
        row = self.conn.execute("SELECT filename,index_status FROM asset WHERE id=?", (self.asset_id,)).fetchone()
        self.assertTrue(row["filename"].endswith(".md"))
        self.assertEqual("ok", row["index_status"])
        self.assertIn("更新后的课程依据", " ".join(
            x[0] for x in self.conn.execute("SELECT text FROM chunk WHERE asset_id=?", (self.asset_id,))))
        self.assertTrue((self.assets / "network.txt").is_file(), "old source must be retained")

    def test_local_edit_updates_dify_only_when_writes_are_enabled(self):
        self._seed_linked_document("数字签名用于验证消息完整性。")
        kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1000)
        path = self.assets / "network.txt"
        path.write_text("数字签名验证课程完整性并核对来源。", encoding="utf-8")
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1100)
        self.assertEqual(1, result["jobs_processed"])
        self.assertIn(("update", "d1", "network.txt"), self.fake.calls)
        status = self.conn.execute("SELECT sync_status FROM kb_sync_document WHERE dify_document_id='d1'").fetchone()[0]
        self.assertEqual("awaiting_remote", status)

    def test_simultaneous_edits_open_conflict_and_preserve_both_versions(self):
        self._seed_linked_document("原始课程依据。")
        kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1000)
        (self.assets / "network.txt").write_text("本地编辑后的课程内容。", encoding="utf-8")
        self.fake.segments["d1"] = [{"id": "s1", "position": 1, "content": "Dify编辑后的课程内容。"}]
        self.fake.documents[0]["updated_at"] = 2
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1100)
        self.assertEqual(1, result["conflicts"])
        self.assertEqual("conflict", self.conn.execute(
            "SELECT sync_status FROM kb_sync_document WHERE dify_document_id='d1'").fetchone()[0])
        self.assertEqual(1, self.conn.execute("SELECT COUNT(*) FROM kb_sync_conflict WHERE status='open'").fetchone()[0])
        snapshots = list((self.root / "knowledge-backups" / "conflicts").rglob("*"))
        self.assertGreaterEqual(len([p for p in snapshots if p.is_file()]), 2)

    def test_remote_documents_are_polled_by_timestamp_and_not_reparsed_each_cycle(self):
        self._seed_linked_document("数字签名课程正文。")
        kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1000)
        initial_calls = len([call for call in self.fake.calls if call[0] == "segments"])
        kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1010)
        current_calls = len([call for call in self.fake.calls if call[0] == "segments"])
        self.assertEqual(initial_calls, current_calls)

    def test_segments_refresh_after_sixty_seconds_without_document_timestamp(self):
        self._seed_linked_document("旧的课程正文。")
        first = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                         self.factory, now=1000)
        self.assertEqual("ok", first["status"])
        before = len([call for call in self.fake.calls if call[0] == "segments"])
        self.fake.segments["d1"] = [{"id": "s1", "position": 1,
                                     "content": "更新后的课程正文。", "enabled": True,
                                     "status": "completed"}]
        # Dify 1.20's document list does not expose updated_at. Polling must still
        # pick this edit up at the configured 60-second segment refresh interval.
        second = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1060)
        after = len([call for call in self.fake.calls if call[0] == "segments"])
        self.assertGreater(after, before)
        self.assertEqual(1, second["jobs_processed"])
        self.assertIn("更新后的课程正文。", " ".join(
            row[0] for row in self.conn.execute("SELECT text FROM chunk WHERE asset_id=?", (self.asset_id,))))

    def test_reindex_only_does_not_publish_unchanged_original_file(self):
        self._seed_linked_document("数字签名用于验证消息完整性。")
        self.conn.execute("UPDATE chunk SET text='重新分词后文本，不代表源文件被改动。' WHERE asset_id=?",
                          (self.asset_id,))
        self.conn.commit()
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1060)
        self.assertEqual(0, result["jobs_processed"])
        self.assertFalse(any(call[0] in ("update", "update_text") for call in self.fake.calls))
        status = self.conn.execute("SELECT sync_status FROM kb_sync_document WHERE dify_document_id='d1'").fetchone()[0]
        self.assertEqual("synced", status)

    def test_old_unmapped_asset_is_local_only_and_never_pushed(self):
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1000)
        self.assertEqual("ok", result["status"])
        status = self.conn.execute("SELECT sync_status FROM kb_sync_document WHERE local_asset_id=?",
                                   (self.asset_id,)).fetchone()[0]
        self.assertEqual("local_only", status)
        self.assertFalse(any(call[0] in ("create", "create_text", "update", "update_text")
                             for call in self.fake.calls))

    def test_new_teacher_upload_uses_readable_title_and_economy_index(self):
        path = self.assets / "upload-abc123.txt"
        path.write_text("新上传课程资料的可检索正文。", encoding="utf-8")
        cur = self.conn.execute(
            "INSERT INTO asset(title,chapter,kind,filename,size,uploader_id,index_status) "
            "VALUES(?,?,?,?,?,?,'ok')", ("网络防护基础", "课程", "txt", path.name,
                                         path.stat().st_size, 8))
        aid = cur.lastrowid
        asset = self.conn.execute("SELECT * FROM asset WHERE id=?", (aid,)).fetchone()
        build_index.index_asset(self.conn, {**dict(asset), "path": str(path)}, rebuild=True)
        self.conn.commit()
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1000)
        self.assertEqual(1, result["jobs_processed"])
        create_call = next(call for call in self.fake.calls if call[0] == "create")
        self.assertEqual("网络防护基础.txt", create_call[2])
        self.assertEqual("economy", create_call[3])
        self.assertNotEqual("upload-abc123.txt", self.fake.documents[0]["name"])

    def test_same_name_unmapped_dify_document_is_not_overwritten(self):
        path = self.assets / "upload-abc123.txt"
        path.write_text("新上传的同名资料。", encoding="utf-8")
        cur = self.conn.execute(
            "INSERT INTO asset(title,chapter,kind,filename,size,uploader_id,index_status) "
            "VALUES(?,?,?,?,?,?,'ok')", ("网络防护基础", "课程", "txt", path.name,
                                         path.stat().st_size, 8))
        aid = cur.lastrowid
        asset = self.conn.execute("SELECT * FROM asset WHERE id=?", (aid,)).fetchone()
        build_index.index_asset(self.conn, {**dict(asset), "path": str(path)}, rebuild=True)
        self.conn.commit()
        self.fake.documents = [{"id": "existing", "name": "网络防护基础.txt",
                                "indexing_status": "completed", "enabled": True, "archived": False}]
        self.fake.segments["existing"] = [{"position": 1, "content": "原远端正文。"}]
        kb_sync_worker.sync_once(self.conn, self.assets, self.config_path, self.factory, now=1000)
        status = self.conn.execute("SELECT sync_status FROM kb_sync_document WHERE local_asset_id=?",
                                   (aid,)).fetchone()[0]
        self.assertEqual("ambiguous", status)
        self.assertFalse(any(call[0] in ("create", "create_text", "update", "update_text")
                             for call in self.fake.calls))

    def test_disabled_remote_document_is_hidden_without_fetching_segments(self):
        self._seed_linked_document("初始正文。")
        self.fake.documents[0]["enabled"] = False
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1000)
        status = self.conn.execute("SELECT sync_status FROM kb_sync_document WHERE dify_document_id='d1'").fetchone()[0]
        self.assertEqual("disabled", status)
        self.assertEqual(0, len([call for call in self.fake.calls if call[0] == "segments"]))
        self.assertEqual("partial", result["status"])

    def test_image_upload_sends_ocr_text_not_unsupported_binary(self):
        path = self.assets / "upload-image.png"
        path.write_bytes(b"not-a-real-image-needed-for-this-mock")
        cur = self.conn.execute(
            "INSERT INTO asset(title,chapter,kind,filename,size,uploader_id,index_status) "
            "VALUES(?,?,?,?,?,?,'ok')", ("网络拓扑图", "课程", "image", path.name,
                                         path.stat().st_size, 8))
        aid = cur.lastrowid
        self.conn.execute("INSERT INTO chunk(asset_id,page,seq,heading,text,chars) VALUES(?,1,0,'','交换机连接边界路由器。',11)",
                          (aid,))
        self.conn.commit()
        result = kb_sync_worker.sync_once(self.conn, self.assets, self.config_path,
                                          self.factory, now=1000)
        call = next(call for call in self.fake.calls if call[0] == "create_text")
        self.assertIn("图像识别与文档提取文本", call[1])
        self.assertEqual("economy", call[2])


if __name__ == "__main__":
    unittest.main()
