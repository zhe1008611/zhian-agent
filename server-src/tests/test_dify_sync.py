import io
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
import urllib.error

import dify_sync


class SyncModuleTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        dify_sync.ensure_schema(self.db)

    def tearDown(self):
        self.db.close()

    def test_workplace_pat_is_not_accepted_as_dataset_key(self):
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp) / "sync.json"
            p.write_text(json.dumps({"base_url": "http://localhost/v1",
                                     "dataset_id": "d1",
                                     "workspace_pat": "dpat_do_not_print"}), encoding="utf-8")
            with self.assertRaises(dify_sync.SyncConfigurationError) as raised:
                dify_sync.DifyKBConfig.load(p)
            self.assertNotIn("dpat_do_not_print", str(raised.exception))

    def test_secret_redactor_covers_dataset_keys(self):
        secret = "dataset-test-key"
        redacted = dify_sync._redact("request failed with " + secret)
        self.assertNotIn(secret, redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_remote_host_is_blocked_by_default(self):
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp) / "sync.json"
            p.write_text(json.dumps({"base_url": "https://example.invalid/v1",
                                     "dataset_id": "d1", "dataset_api_key": "dataset-key"}),
                         encoding="utf-8")
            with self.assertRaises(dify_sync.SyncConfigurationError):
                dify_sync.DifyKBConfig.load(p)

    def test_safe_sync_planning(self):
        self.assertEqual("local_to_dify", dify_sync.plan_sync(
            base_local_sha256="", base_dify_sha256="", local_sha256="a", dify_sha256=""))
        self.assertEqual("dify_to_local", dify_sync.plan_sync(
            base_local_sha256="", base_dify_sha256="", local_sha256="", dify_sha256="b"))
        self.assertEqual("local_to_dify", dify_sync.plan_sync(
            base_local_sha256="a", base_dify_sha256="b", local_sha256="c", dify_sha256="b"))
        self.assertEqual("dify_to_local", dify_sync.plan_sync(
            base_local_sha256="a", base_dify_sha256="b", local_sha256="a", dify_sha256="c"))
        self.assertEqual("conflict", dify_sync.plan_sync(
            base_local_sha256="a", base_dify_sha256="b", local_sha256="c", dify_sha256="d"))
        self.assertEqual("equivalent", dify_sync.plan_sync(
            base_local_sha256="a", base_dify_sha256="b", local_sha256="c", dify_sha256="c"))

    def test_job_is_idempotent_retryable_and_never_deletes(self):
        payload_hash = "a" * 64
        first = dify_sync.enqueue_job(self.db, local_doc_id="doc1", dataset_id="kb1",
                                      direction="local_to_dify", operation="create",
                                      payload_sha256=payload_hash, now=100)
        second = dify_sync.enqueue_job(self.db, local_doc_id="doc1", dataset_id="kb1",
                                       direction="local_to_dify", operation="create",
                                       payload_sha256=payload_hash, now=200)
        self.assertEqual(first, second)
        with self.assertRaises(ValueError):
            dify_sync.enqueue_job(self.db, local_doc_id="doc1", dataset_id="kb1",
                                  direction="local_to_dify", operation="delete",
                                  payload_sha256=payload_hash, now=200)
        self.db.commit()
        job = dify_sync.claim_due_job(self.db, now=300)
        self.assertEqual("running", job["status"])
        self.assertEqual(1, job["attempts"])
        self.assertEqual("retry", dify_sync.finish_job(self.db, first, success=False,
                                                       error="invalid token dpat_abcd", now=300))
        saved = self.db.execute("SELECT last_error FROM kb_sync_job WHERE id=?", (first,)).fetchone()[0]
        self.assertNotIn("dpat_abcd", saved)
        self.assertEqual("retry", self.db.execute("SELECT status FROM kb_sync_job WHERE id=?",
                                                    (first,)).fetchone()[0])

    def test_claim_is_scoped_to_dataset(self):
        first = dify_sync.enqueue_job(self.db, local_doc_id="doc1", dataset_id="dataset-a",
                                      direction="local_to_dify", operation="create",
                                      payload_sha256="a" * 64, now=100)
        second = dify_sync.enqueue_job(self.db, local_doc_id="doc2", dataset_id="dataset-b",
                                       direction="local_to_dify", operation="create",
                                       payload_sha256="b" * 64, now=100)
        self.db.commit()
        claimed = dify_sync.claim_due_job(self.db, now=100, dataset_id="dataset-b")
        self.assertEqual(second, claimed["id"])
        self.assertNotEqual(first, claimed["id"])

    def test_conflict_snapshots_keep_both_sides_and_are_idempotent(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            local = root / "lesson.pdf"
            local.write_bytes(b"local binary version")
            one = dify_sync.archive_conflict(
                self.db, local_doc_id="asset-1", dataset_id="kb-1", dify_document_id="remote-1",
                base_local_sha256="base-l", base_dify_sha256="base-r", local_path=local,
                remote_text="Dify edited text", archive_root=root, now=123)
            two = dify_sync.archive_conflict(
                self.db, local_doc_id="asset-1", dataset_id="kb-1", dify_document_id="remote-1",
                base_local_sha256="base-l", base_dify_sha256="base-r", local_path=local,
                remote_text="Dify edited text", archive_root=root, now=124)
            self.assertEqual(one, two)
            row = self.db.execute("SELECT * FROM kb_sync_conflict WHERE id=?", (one,)).fetchone()
            self.assertEqual(b"local binary version", Path(row["local_snapshot_path"]).read_bytes())
            self.assertEqual("Dify edited text", Path(row["dify_snapshot_path"]).read_text(encoding="utf-8"))
            self.assertEqual("open", row["status"])

    def test_client_rejects_write_by_default_and_sends_dataset_key_on_list(self):
        requests = []

        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self): return b'{"data": [], "has_more": false}'

        def opener(req, timeout):
            requests.append((req, timeout))
            return Response()

        cfg = dify_sync.DifyKBConfig("http://localhost/v1", "dataset-1", "dataset-key-test")
        client = dify_sync.DifyKnowledgeClient(cfg, opener=opener)
        self.assertEqual([], client.list_documents())
        self.assertEqual("Bearer dataset-key-test", requests[0][0].get_header("Authorization"))
        with tempfile.TemporaryDirectory() as temp:
            f = Path(temp) / "a.txt"
            f.write_text("hello", encoding="utf-8")
            with self.assertRaises(dify_sync.SyncConfigurationError):
                client.create_by_file(f)

    def test_api_errors_do_not_echo_dataset_api_key(self):
        secret = "dataset-secret-value"

        def opener(req, timeout):
            body = json.dumps({"code": "unauthorized", "message": f"bad key {secret}"}).encode()
            raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, io.BytesIO(body))

        client = dify_sync.DifyKnowledgeClient(
            dify_sync.DifyKBConfig("http://localhost/v1", "d1", secret), opener=opener)
        with self.assertRaises(dify_sync.DifyAPIError) as raised:
            client.list_documents()
        self.assertNotIn(secret, str(raised.exception))

    def test_segments_have_deterministic_hash(self):
        segments = [{"position": 2, "content": "second", "enabled": True, "status": "completed"},
                    {"position": 1, "content": "first", "enabled": True, "status": "completed"},
                    {"position": 3, "content": "disabled secret", "enabled": False, "status": "completed"},
                    {"position": 4, "content": "unfinished secret", "enabled": True, "status": "indexing"},
                    {"position": 5, "content": "question", "answer": "answer text",
                     "enabled": True, "status": "completed"}]
        text = dify_sync.segments_text(segments)
        self.assertEqual("first\n\nsecond\n\nquestion\n答：answer text", text)
        self.assertEqual(dify_sync.sha256_text(text), dify_sync.sha256_text(text.replace("\n", "\r\n")))

    def test_dify_120_document_pagination_honors_has_more(self):
        calls = []
        docs = [{"id": str(i), "name": f"file-{i}.txt"} for i in range(100)]

        class Response:
            def __init__(self, payload): self.payload = payload
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self): return json.dumps(self.payload).encode()

        def opener(req, timeout):
            calls.append(req.full_url)
            return Response({"data": docs, "has_more": False, "total": 100, "page": 1, "limit": 100})

        client = dify_sync.DifyKnowledgeClient(
            dify_sync.DifyKBConfig("http://localhost/v1", "d1", "ds-test"), opener=opener)
        self.assertEqual(100, len(client.list_documents()))
        self.assertEqual(1, len(calls), "exactly-full final page must not trigger an empty extra request")

    def test_segment_refresh_default_is_sixty_seconds(self):
        with tempfile.TemporaryDirectory() as temp:
            p = Path(temp) / "sync.json"
            p.write_text(json.dumps({"base_url": "http://localhost/v1", "dataset_id": "d1",
                                     "dataset_api_key": "ds-test"}), encoding="utf-8")
            self.assertEqual(60, dify_sync.DifyKBConfig.load(p).segment_refresh_seconds)

    def test_dify_document_source_file_mapping_shape(self):
        import kb_sync_worker
        self.assertEqual("file-id-1", kb_sync_worker._source_file_id({
            "data_source_info": {"upload_file_id": "file-id-1"}}))
        self.assertEqual("file-id-2", kb_sync_worker._source_file_id({
            "data_source_detail_dict": {"upload_file": {"id": "file-id-2"}}}))


if __name__ == "__main__":
    unittest.main()

