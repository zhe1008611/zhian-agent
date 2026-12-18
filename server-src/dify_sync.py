"""Safe primitives for synchronizing the local knowledge library with Dify.

This module deliberately does not start a worker or contact Dify on import.
The application must opt in, provide a dataset API key (not a Workspace PAT),
and explicitly enable remote writes in a private local config file.

Deletion is intentionally outside the sync contract. Conflicting edits are
archived and surfaced for review instead of silently overwriting either side.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Optional


SCHEMA = """
CREATE TABLE IF NOT EXISTS kb_sync_document (
  local_doc_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  local_asset_id INTEGER,
  dify_document_id TEXT,
  dify_source_file_id TEXT NOT NULL DEFAULT '',
  dify_storage_key TEXT NOT NULL DEFAULT '',
  local_file_sha256 TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  base_local_sha256 TEXT NOT NULL DEFAULT '',
  base_dify_sha256 TEXT NOT NULL DEFAULT '',
  current_dify_sha256 TEXT NOT NULL DEFAULT '',
  remote_updated_at TEXT NOT NULL DEFAULT '',
  sync_status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT NOT NULL DEFAULT '',
  last_sync_at INTEGER,
  segments_checked_at INTEGER NOT NULL DEFAULT 0,
  source_filename TEXT NOT NULL DEFAULT '',
  sync_batch TEXT NOT NULL DEFAULT '',
  remote_title TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (local_doc_id, dataset_id),
  UNIQUE (dataset_id, dify_document_id)
);
CREATE INDEX IF NOT EXISTS idx_kb_sync_document_status
  ON kb_sync_document(sync_status, updated_at);

CREATE TABLE IF NOT EXISTS kb_sync_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_doc_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('local_to_dify','dify_to_local')),
  operation TEXT NOT NULL CHECK(operation IN ('create','update','import_text')),
  payload_sha256 TEXT NOT NULL,
  payload_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','running','retry','succeeded','blocked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(dataset_id, local_doc_id, direction, payload_sha256)
);
CREATE INDEX IF NOT EXISTS idx_kb_sync_job_due
  ON kb_sync_job(status, next_attempt_at, id);

CREATE TABLE IF NOT EXISTS kb_sync_conflict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_doc_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  dify_document_id TEXT NOT NULL DEFAULT '',
  base_local_sha256 TEXT NOT NULL DEFAULT '',
  base_dify_sha256 TEXT NOT NULL DEFAULT '',
  local_sha256 TEXT NOT NULL,
  dify_sha256 TEXT NOT NULL,
  local_snapshot_path TEXT NOT NULL DEFAULT '',
  dify_snapshot_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
  detected_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE(dataset_id, local_doc_id, local_sha256, dify_sha256)
);
"""


class SyncError(RuntimeError):
    """Base class for non-secret-bearing sync errors."""


class SyncConfigurationError(SyncError):
    pass


class DifyAPIError(SyncError):
    def __init__(self, status: int, code: str = "", message: str = "") -> None:
        safe_code = re.sub(r"[^A-Za-z0-9_.-]", "", str(code))[:80]
        safe_message = _redact(str(message))[:240]
        super().__init__(f"Dify API HTTP {status}" + (f" ({safe_code})" if safe_code else "")
                         + (f": {safe_message}" if safe_message else ""))
        self.status = int(status)
        self.code = safe_code


def _redact(value: str) -> str:
    value = re.sub(r"(?i)(authorization|api[_-]?key|token|secret|password)(\s*[:=]\s*)[^\s,;]+",
                   r"\1\2[REDACTED]", value)
    value = re.sub(r"\bdpat_[A-Za-z0-9_-]+\b", "[REDACTED]", value)
    value = re.sub(r"\bdataset-[A-Za-z0-9_-]+\b", "[REDACTED]", value)
    value = re.sub(r"\bapp-[A-Za-z0-9_-]+\b", "[REDACTED]", value)
    return value


@dataclass(frozen=True)
class DifyKBConfig:
    base_url: str
    dataset_id: str
    dataset_api_key: str = field(repr=False)
    allow_dify_writes: bool = False
    request_timeout_seconds: int = 30
    workspace_pat_present: bool = False
    allow_remote_host: bool = False
    segment_refresh_seconds: int = 60
    max_upload_mib: int = 14

    @classmethod
    def load(cls, path: os.PathLike[str] | str) -> "DifyKBConfig":
        """Load private KB config. A Workspace PAT is never accepted as dataset key."""
        p = Path(path)
        try:
            data = json.loads(p.read_text(encoding="utf-8-sig"))
        except FileNotFoundError as exc:
            raise SyncConfigurationError(f"Knowledge sync config not found: {p.name}") from exc
        except (OSError, json.JSONDecodeError) as exc:
            raise SyncConfigurationError(f"Knowledge sync config is unreadable: {p.name}") from exc
        # Supported fields are intentionally explicit. Do not silently map
        # workspace_pat to dataset_api_key; Dify uses different auth scopes.
        if not isinstance(data, dict):
            raise SyncConfigurationError("知识库配置应为 JSON 对象。")
        key = str(data.get("dataset_api_key") or "").strip()
        if key and (key.lower().startswith(("dpat_", "app-", "bearer ")) or
                    any(ord(c) < 33 or ord(c) > 126 for c in key)):
            raise SyncConfigurationError("请使用 Dify 知识库专用 API 密钥。")
        base_url = str(data.get("base_url") or "").strip().rstrip("/")
        dataset_id = str(data.get("dataset_id") or "").strip()
        if not key:
            if str(data.get("workspace_pat") or "").strip():
                raise SyncConfigurationError(
                    "A Workspace PAT is configured, but this client requires a Dify dataset API key."
                )
            raise SyncConfigurationError("Missing dataset_api_key in private KB config.")
        parsed = urllib.parse.urlsplit(base_url)
        if (parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username
                or parsed.password or parsed.query or parsed.fragment):
            raise SyncConfigurationError("base_url must be an absolute HTTP(S) Dify API URL.")
        host = (parsed.hostname or "").lower()
        allow_remote = data.get("allow_remote_host") is True
        if host not in ("127.0.0.1", "localhost", "::1") and not allow_remote:
            raise SyncConfigurationError(
                "Remote Dify hosts are disabled. Set allow_remote_host=true only for an explicitly trusted instance."
            )
        if host not in ("127.0.0.1", "localhost", "::1") and parsed.scheme != "https":
            raise SyncConfigurationError("非本机地址必须使用 HTTPS。")
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", dataset_id):
            raise SyncConfigurationError("Missing dataset_id in private KB config.")
        timeout = data.get("request_timeout_seconds", 30)
        try:
            timeout = max(2, min(120, int(timeout)))
        except (TypeError, ValueError):
            timeout = 30
        try:
            refresh = min(3600, max(30, int(data.get("segment_refresh_seconds", 60))))
            upload = min(100, max(1, int(data.get("max_upload_mib", 14))))
        except (ValueError, TypeError):
            raise SyncConfigurationError("同步周期和文件大小必须为整数。") from None
        return cls(base_url, dataset_id, key,
                   data.get("allow_dify_writes") is True, timeout,
                   bool(str(data.get("workspace_pat") or "").strip()), allow_remote, refresh, upload)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create sync metadata tables on the caller's DB connection."""
    conn.executescript(SCHEMA)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(kb_sync_document)")}
    for name, decl in (
        ("dify_source_file_id", "TEXT NOT NULL DEFAULT ''"),
        ("dify_storage_key", "TEXT NOT NULL DEFAULT ''"),
        ("local_file_sha256", "TEXT NOT NULL DEFAULT ''"),
        ("segments_checked_at", "INTEGER NOT NULL DEFAULT 0"),
        ("source_filename", "TEXT NOT NULL DEFAULT ''"),
        ("sync_batch", "TEXT NOT NULL DEFAULT ''"),
        ("remote_title", "TEXT NOT NULL DEFAULT ''"),
    ):
        if name not in columns:
            conn.execute("ALTER TABLE kb_sync_document ADD COLUMN %s %s" % (name, decl))
    conn.execute("CREATE INDEX IF NOT EXISTS idx_kb_sync_source_file "
                 "ON kb_sync_document(dataset_id,dify_source_file_id)")


def sha256_file(path: os.PathLike[str] | str) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


def segments_text(segments: list[Mapping[str, Any]]) -> str:
    """Return a deterministic text snapshot from Dify's indexed segments."""
    ordered = sorted(segments, key=lambda row: (
        int(row.get("position") or 0), str(row.get("id") or "")))
    parts = []
    for row in ordered:
        if row.get("enabled") is False or row.get("status", "completed") != "completed":
            continue
        text = str(row.get("content") or "").strip()
        answer = str(row.get("answer") or "").strip()
        if answer:
            text = f"{text}\n答：{answer}"
        if text:
            parts.append(text)
    return "\n\n".join(parts)


def plan_sync(*, base_local_sha256: str, base_dify_sha256: str,
              local_sha256: str, dify_sha256: str) -> str:
    """Choose a safe direction using independent per-side baselines.

    Returns unchanged, local_to_dify, dify_to_local, equivalent, or conflict.
    Since local file hashes and Dify parsed-text hashes may differ in format,
    only compare each side to its own baseline.
    """
    local_changed = bool(local_sha256 and base_local_sha256 and
                         local_sha256 != base_local_sha256)
    dify_changed = bool(dify_sha256 and base_dify_sha256 and
                        dify_sha256 != base_dify_sha256)
    if not base_local_sha256 and not base_dify_sha256:
        if local_sha256 and not dify_sha256:
            return "local_to_dify"
        if dify_sha256 and not local_sha256:
            return "dify_to_local"
        if local_sha256 and dify_sha256:
            return "equivalent" if local_sha256 == dify_sha256 else "conflict"
        return "unchanged"
    if local_changed and dify_changed:
        # Hashes only prove exact equality for like-for-like text formats.
        # Callers should pass text hashes here for remote-authored text.
        return "equivalent" if local_sha256 == dify_sha256 else "conflict"
    if local_changed:
        return "local_to_dify"
    if dify_changed:
        return "dify_to_local"
    # An unbased new document on one side should be imported/created.
    if local_sha256 and not dify_sha256:
        return "local_to_dify"
    if dify_sha256 and not local_sha256:
        return "dify_to_local"
    return "unchanged"


def enqueue_job(conn: sqlite3.Connection, *, local_doc_id: str, dataset_id: str,
                direction: str, operation: str, payload_sha256: str,
                payload_path: str = "", now: Optional[int] = None) -> int:
    """Enqueue an idempotent job. Deletes are not valid operations."""
    if direction not in ("local_to_dify", "dify_to_local"):
        raise ValueError("invalid sync direction")
    if operation not in ("create", "update", "import_text"):
        raise ValueError("unsupported sync operation; deletion propagation is disabled")
    if not re.fullmatch(r"[a-fA-F0-9]{64}", payload_sha256 or ""):
        raise ValueError("payload_sha256 must be a SHA-256 digest")
    created = int(now if now is not None else time.time())
    key = hashlib.sha256("|".join((dataset_id, local_doc_id, direction,
                                    operation, payload_sha256)).encode()).hexdigest()
    conn.execute(
        """INSERT INTO kb_sync_job
           (local_doc_id,dataset_id,direction,operation,payload_sha256,payload_path,
            status,attempts,next_attempt_at,idempotency_key,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'pending',0,?,?,?,?)
           ON CONFLICT(dataset_id,local_doc_id,direction,payload_sha256) DO UPDATE SET
           operation=excluded.operation, payload_path=excluded.payload_path, status='pending',
           attempts=0, next_attempt_at=excluded.next_attempt_at, last_error='',
           updated_at=excluded.updated_at, idempotency_key=excluded.idempotency_key
           WHERE kb_sync_job.status='succeeded' OR
                 (kb_sync_job.status='blocked' AND kb_sync_job.last_error='superseded')""",
        (local_doc_id, dataset_id, direction, operation, payload_sha256,
         payload_path, created, key, created, created))
    row = conn.execute(
        "SELECT id FROM kb_sync_job WHERE dataset_id=? AND local_doc_id=? AND direction=? AND payload_sha256=?",
        (dataset_id, local_doc_id, direction, payload_sha256)).fetchone()
    return int(row[0])


def claim_due_job(conn: sqlite3.Connection, *, now: Optional[int] = None,
                  stale_after_seconds: int = 600,
                  direction: Optional[str] = None,
                  dataset_id: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Atomically claim the oldest due job and recover abandoned leases."""
    current = int(now if now is not None else time.time())
    conn.execute("BEGIN IMMEDIATE")
    try:
        scope = " AND dataset_id=?" if dataset_id else ""
        scope_args = (dataset_id,) if dataset_id else ()
        conn.execute(
            "UPDATE kb_sync_job SET status='retry',next_attempt_at=?,updated_at=? "
            "WHERE status='running' AND updated_at<?" + scope,
            (current, current, current - max(60, int(stale_after_seconds))) + scope_args)
        if direction is not None and direction not in ("local_to_dify", "dify_to_local"):
            raise ValueError("invalid sync job direction")
        direction_filter = "AND direction=? " if direction else ""
        args = (current, direction) if direction else (current,)
        row = conn.execute(
            "SELECT * FROM kb_sync_job WHERE "
            "(status IN ('pending','retry') OR (status='blocked' AND last_error!='superseded')) "
            "AND next_attempt_at<=? " + direction_filter + scope + " ORDER BY id LIMIT 1",
            args + scope_args).fetchone()
        if row is None:
            conn.commit()
            return None
        conn.execute("UPDATE kb_sync_job SET status='running',attempts=attempts+1,updated_at=? WHERE id=?",
                     (current, row["id"]))
        claimed = conn.execute("SELECT * FROM kb_sync_job WHERE id=?", (row["id"],)).fetchone()
        conn.commit()
        return dict(claimed)
    except Exception:
        conn.rollback()
        raise


def finish_job(conn: sqlite3.Connection, job_id: int, *, success: bool,
               error: str = "", now: Optional[int] = None,
               max_attempts: int = 8) -> str:
    current = int(now if now is not None else time.time())
    row = conn.execute("SELECT attempts FROM kb_sync_job WHERE id=?", (job_id,)).fetchone()
    if row is None:
        raise KeyError("sync job not found")
    attempts = int(row[0])
    if success:
        conn.execute("UPDATE kb_sync_job SET status='succeeded',last_error='',updated_at=? WHERE id=?",
                     (current, job_id))
        return "succeeded"
    clean_error = _redact(str(error))[:500]
    if attempts >= max_attempts:
        # Keep a slow recovery probe so temporary credential/provider outages
        # can heal without an operator editing the file or DB manually.
        status, retry_at = "blocked", current + 3600
    else:
        status = "retry"
        retry_at = current + min(3600, 2 ** min(attempts, 10) * 5)
    conn.execute("UPDATE kb_sync_job SET status=?,last_error=?,next_attempt_at=?,updated_at=? WHERE id=?",
                 (status, clean_error, retry_at, current, job_id))
    return status


def archive_conflict(conn: sqlite3.Connection, *, local_doc_id: str,
                     dataset_id: str, dify_document_id: str,
                     base_local_sha256: str, base_dify_sha256: str,
                     local_path: os.PathLike[str] | str,
                     remote_text: str,
                     archive_root: os.PathLike[str] | str,
                     now: Optional[int] = None) -> int:
    """Preserve both edits in immutable snapshots and open a conflict record."""
    local_path = Path(local_path)
    if not local_path.is_file():
        raise FileNotFoundError("local conflict snapshot source is missing")
    local_hash = sha256_file(local_path)
    remote_hash = sha256_text(remote_text)
    conflict_dir = Path(archive_root) / "conflicts" / re.sub(r"[^A-Za-z0-9_.-]", "_", local_doc_id)
    conflict_dir.mkdir(parents=True, exist_ok=True)
    # Preserve original extension for local-side review; never overwrite snapshots.
    local_target = conflict_dir / f"local-{local_hash[:16]}{local_path.suffix.lower()}"
    remote_target = conflict_dir / f"dify-{remote_hash[:16]}.txt"
    if not local_target.exists():
        local_target.write_bytes(local_path.read_bytes())
    if not remote_target.exists():
        remote_target.write_text(remote_text, encoding="utf-8")
    detected = int(now if now is not None else time.time())
    conn.execute(
        """INSERT OR IGNORE INTO kb_sync_conflict
           (local_doc_id,dataset_id,dify_document_id,base_local_sha256,base_dify_sha256,
            local_sha256,dify_sha256,local_snapshot_path,dify_snapshot_path,status,detected_at)
           VALUES(?,?,?,?,?,?,?,?,?,'open',?)""",
        (local_doc_id, dataset_id, dify_document_id, base_local_sha256, base_dify_sha256,
         local_hash, remote_hash, str(local_target), str(remote_target), detected))
    row = conn.execute(
        "SELECT id FROM kb_sync_conflict WHERE dataset_id=? AND local_doc_id=? AND local_sha256=? AND dify_sha256=?",
        (dataset_id, local_doc_id, local_hash, remote_hash)).fetchone()
    return int(row[0])


class _RejectRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise SyncError("Dify 服务返回重定向，已停止以保护凭据。")


class DifyKnowledgeClient:
    """Minimal Dify dataset-API client; never uses Workspace PATs."""

    def __init__(self, config: DifyKBConfig,
                 opener: Optional[Callable[..., Any]] = None) -> None:
        if not config.dataset_api_key or config.dataset_api_key.lower().startswith(("dpat_", "app-")):
            raise SyncConfigurationError("Dify dataset API key is required.")
        self.config = config
        self._opener = opener or urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _RejectRedirect()).open

    def _request(self, method: str, path: str, *, query: Optional[Mapping[str, Any]] = None,
                 json_body: Optional[Mapping[str, Any]] = None,
                 file_path: Optional[os.PathLike[str] | str] = None,
                 upload_name: Optional[str] = None,
                 multipart_fields: Optional[Mapping[str, str]] = None) -> Any:
        url = self.config.base_url.rstrip("/") + "/" + path.lstrip("/")
        if query:
            url += "?" + urllib.parse.urlencode(query)
        headers = {"Authorization": "Bearer " + self.config.dataset_api_key,
                   "Accept": "application/json"}
        body: Optional[bytes]
        if json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif file_path is not None:
            if not self.config.allow_dify_writes:
                raise SyncConfigurationError("Remote writes are disabled in local KB config.")
            p = Path(file_path)
            if not p.is_file():
                raise FileNotFoundError("sync payload file is missing")
            boundary = "----ZhianSync" + uuid.uuid4().hex
            mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
            filename = re.sub(r'[\\/"\x00-\x1f]', "_", upload_name or p.name)
            prefix = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
                      f"Content-Type: {mime}\r\n\r\n").encode("utf-8")
            suffix = f"--{boundary}--\r\n".encode("ascii")
            parts = [prefix + p.read_bytes() + b"\r\n"]
            for field, value in (multipart_fields or {}).items():
                safe_field = re.sub(r"[^A-Za-z0-9_.-]", "_", str(field))
                parts.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"{safe_field}\"\r\n"
                              f"Content-Type: application/json; charset=utf-8\r\n\r\n{value}\r\n").encode("utf-8"))
            body = b"".join(parts) + suffix
            headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
        else:
            body = None
        req = urllib.request.Request(url, data=body, method=method.upper(), headers=headers)
        try:
            with self._opener(req, timeout=self.config.request_timeout_seconds) as response:
                raw = response.read()
                if not raw:
                    return {}
                try:
                    return json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise SyncError("Dify API returned an unreadable response.") from exc
        except urllib.error.HTTPError as exc:
            try:
                data = json.loads(exc.read().decode("utf-8", "replace"))
            except Exception:
                data = {}
            raise DifyAPIError(exc.code) from None
        except urllib.error.URLError as exc:
            # Do not propagate URL details which may contain credentials.
            raise SyncError("Dify API connection failed.") from None

    @staticmethod
    def _data(result: Any) -> Any:
        if isinstance(result, dict) and "data" in result:
            return result["data"]
        return result

    def list_documents(self, dataset_id: Optional[str] = None) -> list[dict[str, Any]]:
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        page, limit, rows = 1, 100, []
        while page <= 10000:
            result = self._request("GET", f"datasets/{did}/documents",
                                   query={"page": page, "limit": limit})
            data = result.get("data") if isinstance(result, dict) else result
            if isinstance(data, dict):
                batch = data.get("data") or data.get("documents") or []
                has_more = bool(data.get("has_more"))
            elif isinstance(data, list):
                batch = data
                has_more = bool(result.get("has_more")) if isinstance(result, dict) else len(data) >= limit
            else:
                raise SyncError("Unexpected Dify document-list response.")
            rows.extend(item for item in batch if isinstance(item, dict))
            if not has_more or not batch:
                break
            page += 1
        return rows

    def list_segments(self, document_id: str, dataset_id: Optional[str] = None) -> list[dict[str, Any]]:
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        docid = urllib.parse.quote(document_id, safe="")
        page, limit, rows = 1, 100, []
        while page <= 10000:
            result = self._request("GET", f"datasets/{did}/documents/{docid}/segments",
                                   query={"page": page, "limit": limit})
            data = result.get("data") if isinstance(result, dict) else result
            if isinstance(data, dict):
                batch = data.get("data") or data.get("segments") or []
                has_more = bool(data.get("has_more"))
            elif isinstance(data, list):
                batch = data
                has_more = bool(result.get("has_more")) if isinstance(result, dict) else len(data) >= limit
            else:
                raise SyncError("Unexpected Dify segment-list response.")
            rows.extend(item for item in batch if isinstance(item, dict))
            if not has_more or not batch:
                break
            page += 1
        return rows

    def indexing_status(self, batch_id: str,
                        dataset_id: Optional[str] = None) -> Any:
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        batch = urllib.parse.quote(batch_id, safe="")
        result = self._request("GET", f"datasets/{did}/documents/{batch}/indexing-status")
        return self._data(result)

    def create_by_file(self, file_path: os.PathLike[str] | str, *,
                       dataset_id: Optional[str] = None,
                       upload_name: Optional[str] = None,
                       indexing_technique: str = "economy") -> Any:
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        # Dify API accepts multipart file plus indexing_technique.
        p = Path(file_path)
        return self._request("POST", f"datasets/{did}/document/create-by-file",
                             file_path=p, upload_name=upload_name,
                             multipart_fields={"data": json.dumps({
                                 "indexing_technique": indexing_technique,
                                 "doc_language": "Chinese",
                                 "process_rule": {"mode": "automatic"},
                             }, ensure_ascii=False)})

    def update_by_file(self, document_id: str, file_path: os.PathLike[str] | str, *,
                       dataset_id: Optional[str] = None, upload_name: Optional[str] = None) -> Any:
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        docid = urllib.parse.quote(document_id, safe="")
        return self._request("POST", f"datasets/{did}/documents/{docid}/update-by-file",
                             file_path=file_path, upload_name=upload_name,
                             multipart_fields={"data": json.dumps({
                                 "indexing_technique": "economy",
                                 "doc_language": "Chinese",
                                 "process_rule": {"mode": "automatic"},
                             }, ensure_ascii=False)})

    def create_by_text(self, name: str, text: str, *,
                       dataset_id: Optional[str] = None,
                       indexing_technique: str = "economy") -> Any:
        if not self.config.allow_dify_writes:
            raise SyncConfigurationError("Remote writes are disabled in local KB config.")
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        return self._request("POST", f"datasets/{did}/document/create-by-text",
                             json_body={"name": name, "text": text,
                                        "indexing_technique": indexing_technique,
                                        "doc_language": "Chinese", "process_rule": {"mode": "automatic"}})

    def update_by_text(self, document_id: str, name: str, text: str, *,
                       dataset_id: Optional[str] = None) -> Any:
        if not self.config.allow_dify_writes:
            raise SyncConfigurationError("Remote writes are disabled in local KB config.")
        did = urllib.parse.quote(dataset_id or self.config.dataset_id, safe="")
        docid = urllib.parse.quote(document_id, safe="")
        return self._request("POST", f"datasets/{did}/documents/{docid}/update-by-text",
                             json_body={"name": name, "text": text, "doc_language": "Chinese",
                                        "process_rule": {"mode": "automatic"}})

    def delete_document(self, *_: Any, **__: Any) -> None:
        raise SyncConfigurationError(
            "Automatic deletion propagation is disabled. Archive or disable a document explicitly."
        )


def remote_content_snapshot(client: DifyKnowledgeClient, document_id: str,
                            dataset_id: Optional[str] = None) -> tuple[str, str]:
    """Fetch segment text and return (text, sha256); does not download source binaries."""
    text = segments_text(client.list_segments(document_id, dataset_id))
    return text, sha256_text(text)

