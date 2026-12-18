"""Guarded background synchronization between Zhian's local KB and one Dify dataset.

This worker is dormant until a private `dify.knowledge.local.json` contains a
dataset API key. Workspace PATs are deliberately rejected by dify_sync.
Remote/local deletions are retained and surfaced for review. Segment edits
coming from Dify are preserved as Markdown sidecars because the dataset API
does not return the original source binary.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

import build_index
import dify_sync


_thread: Optional[threading.Thread] = None
_stop = threading.Event()
_thread_lock = threading.Lock()
_result_lock = threading.Lock()
_last_result: dict[str, Any] = {"status": "idle", "checked_at": None, "reason": "尚未执行同步轮询"}


def _local_id(asset_id: int) -> str:
    return "asset:%d" % int(asset_id)


def _text_for_asset(conn: sqlite3.Connection, asset_id: int) -> str:
    return "\n".join(str(row[0]) for row in conn.execute(
        "SELECT text FROM chunk WHERE asset_id=? ORDER BY page,seq", (asset_id,)))


def _index_local_asset(conn: sqlite3.Connection, asset, path: Path) -> tuple[int, str]:
    data = dict(asset)
    data["path"] = str(path)
    return build_index.index_asset(conn, data, rebuild=True)


def _asset_by_filename(conn: sqlite3.Connection, filename: str):
    return conn.execute("SELECT * FROM asset WHERE filename=?", (filename,)).fetchone()


def _remote_ready(document: dict[str, Any]) -> bool:
    status = str(document.get("indexing_status") or "").lower()
    display = str(document.get("display_status") or "").lower()
    return (document.get("enabled") is not False and document.get("archived") is not True
            and status in ("completed", "available", "indexed")
            and display not in ("disabled", "archived", "error", "indexing", "waiting"))


def _remote_visible(document: dict[str, Any]) -> bool:
    return document.get("enabled") is not False and document.get("archived") is not True


def _source_file_id(document: dict[str, Any]) -> str:
    detail = document.get("data_source_detail_dict") or document.get("data_source_detail") or {}
    upload = detail.get("upload_file") if isinstance(detail, dict) else None
    info = document.get("data_source_info") or document.get("data_source_info_dict") or {}
    if isinstance(upload, dict) and upload.get("id"):
        return str(upload["id"])
    if isinstance(info, dict):
        if info.get("upload_file_id"):
            return str(info["upload_file_id"])
        file_info = info.get("file_info_list") or {}
        file_ids = file_info.get("file_ids") if isinstance(file_info, dict) else None
        if file_ids:
            return str(file_ids[0])
    return ""


def _normal_asset(asset: Any) -> bool:
    try:
        import kb_access
        return not kb_access.excluded(asset)
    except Exception:
        title = str(asset["title"] or "")
        chapter = str(asset["chapter"] or "")
        kind = str(asset["kind"] or "")
        filename = str(asset["filename"] or "")
        return (kind != "task" and not re.search(
            r"题库|试题|试卷|答案|题解|内部|教师专用|answer.?key|score|评分标准",
            title + " " + chapter + " " + filename, re.I))


def _eligible_auto_create(asset: Any) -> bool:
    return (int(asset["uploader_id"] or 0) > 0
            and str(asset["index_status"] or "").lower() in ("ok", "done")
            and Path(str(asset["filename"] or "")).name.lower().startswith("upload-"))


def _readable_title(asset: Any, source: Path) -> str:
    title = re.sub(r"[\\/\x00-\x1f]", " ", str(asset["title"] or "")).strip()
    suffix = source.suffix.lower()
    if suffix and not title.lower().endswith(suffix):
        title += suffix
    return title[:200] or source.name


def _remote_name(document: dict[str, Any]) -> str:
    return Path(str(document.get("name") or "")).name.casefold()


def _remote_stamp(document: dict[str, Any]) -> str:
    return str(document.get("updated_at") or document.get("update_time") or
               document.get("created_at") or document.get("created_time") or "")


def _write_markdown(assets_dir: Path, doc_id: str, title: str, text: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(doc_id))[:80] or uuid.uuid4().hex
    version = dify_sync.sha256_text(text)[:12]
    target = assets_dir / ("dify-%s-%s.md" % (safe, version))
    temp = target.with_suffix(target.suffix + ".partial")
    content = "# %s\n\n%s\n" % (title.strip() or "Dify 同步资料", text.strip())
    if len(content.encode("utf-8")) > 10 * 1024 * 1024:
        raise ValueError("Dify document text exceeds the 10 MiB local import limit")
    if not target.exists():
        with temp.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(content)
        os.replace(temp, target)
    return target


def _upsert_mapping(conn: sqlite3.Connection, *, asset: sqlite3.Row, dataset_id: str,
                    remote_id: str, local_hash: str, remote_hash: str,
                    local_file_hash: str, status: str = "synced",
                    source_file_id: str = "", storage_key: str = "",
                    local_path: Optional[str] = None, remote_updated_at: str = "",
                    now: Optional[int] = None, segments_checked_at: Optional[int] = None,
                    source_filename: str = "", sync_batch: str = "",
                    remote_title: str = "") -> None:
    now = int(now if now is not None else time.time())
    conn.execute(
        "INSERT INTO kb_sync_document(local_doc_id,dataset_id,local_asset_id,dify_document_id,"
        "dify_source_file_id,dify_storage_key,title,local_path,base_local_sha256,base_dify_sha256,"
        "current_dify_sha256,remote_updated_at,sync_status,last_error,last_sync_at,updated_at,local_file_sha256,"
        "segments_checked_at,source_filename,sync_batch,remote_title) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(local_doc_id,dataset_id) DO UPDATE SET local_asset_id=excluded.local_asset_id,"
        "dify_document_id=excluded.dify_document_id,dify_source_file_id=CASE WHEN excluded.dify_source_file_id!='' "
        "THEN excluded.dify_source_file_id ELSE kb_sync_document.dify_source_file_id END,"
        "dify_storage_key=CASE WHEN excluded.dify_storage_key!='' THEN excluded.dify_storage_key "
        "ELSE kb_sync_document.dify_storage_key END,title=excluded.title,local_path=excluded.local_path,"
        "base_local_sha256=excluded.base_local_sha256,base_dify_sha256=excluded.base_dify_sha256,"
        "current_dify_sha256=excluded.current_dify_sha256,remote_updated_at=excluded.remote_updated_at,"
        "sync_status=excluded.sync_status,last_error='',"
        "last_sync_at=excluded.last_sync_at,updated_at=excluded.updated_at,"
        "local_file_sha256=excluded.local_file_sha256,segments_checked_at=excluded.segments_checked_at,"
        "source_filename=excluded.source_filename,sync_batch=excluded.sync_batch,remote_title=excluded.remote_title",
        (_local_id(asset["id"]), dataset_id, asset["id"], remote_id or None,
         source_file_id, storage_key, asset["title"], local_path or asset["filename"],
         local_hash, remote_hash, remote_hash, remote_updated_at, status, "", now, now, local_file_hash,
         int(segments_checked_at if segments_checked_at is not None else now), source_filename,
         sync_batch, remote_title))


def _import_remote(conn: sqlite3.Connection, assets_dir: Path, document: dict[str, Any],
                   text: str, digest: str, dataset_id: str, now: int) -> int:
    remote_id = str(document.get("id") or "")
    title = Path(str(document.get("name") or "Dify 同步资料")).stem[:240]
    if not remote_id:
        raise ValueError("Dify document has no stable id")
    if not _remote_visible(document) or not _remote_ready(document):
        raise ValueError("Dify document is disabled, archived, or not indexed")
    conn.execute("SAVEPOINT import_remote")
    path = _write_markdown(assets_dir, remote_id, title, text)
    filename = path.name
    existing = _asset_by_filename(conn, filename)
    if existing:
        asset_id = int(existing["id"])
        conn.execute("UPDATE asset SET title=?,chapter=?,kind='txt',size=?,summary=?,mime='text/markdown' WHERE id=?",
                     (title, "Dify 同步资料", path.stat().st_size,
                      "由 Dify 知识库分段文本同步生成，原始附件仍保留在 Dify", asset_id))
    else:
        cur = conn.execute(
            "INSERT INTO asset(title,chapter,kind,author,filename,size,summary,uploader_id,mime,index_status,page_count) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (title, "Dify 同步资料", "txt", "Dify 知识库", filename, path.stat().st_size,
             "由 Dify 知识库分段文本同步生成，原始附件仍保留在 Dify", 0,
             "text/markdown", "pending", 0))
        asset_id = int(cur.lastrowid)
    row = conn.execute("SELECT * FROM asset WHERE id=?", (asset_id,)).fetchone()
    _, note = _index_local_asset(conn, row, path)
    row = conn.execute("SELECT index_status FROM asset WHERE id=?", (asset_id,)).fetchone()
    if not row or row["index_status"] not in ("ok", "done", "partial_image", "image_only"):
        conn.execute("ROLLBACK TO import_remote")
        conn.execute("RELEASE import_remote")
        raise RuntimeError(note)
    row = conn.execute("SELECT * FROM asset WHERE id=?", (asset_id,)).fetchone()
    local_hash = dify_sync.sha256_text(_text_for_asset(conn, asset_id))
    _upsert_mapping(conn, asset=row, dataset_id=dataset_id, remote_id=remote_id,
                    local_hash=local_hash, remote_hash=digest,
                    local_file_hash=build_index.file_sha256(path),
                    remote_updated_at=_remote_stamp(document), now=now,
                    segments_checked_at=now, source_file_id=_source_file_id(document),
                    source_filename=str(document.get("name") or ""),
                    remote_title=str(document.get("name") or title))
    conn.execute("RELEASE import_remote")
    return asset_id


def _replace_local_with_remote_text(conn: sqlite3.Connection, assets_dir: Path,
                                    mapping: dict[str, Any], asset: sqlite3.Row,
                                    document: dict[str, Any], text: str, digest: str,
                                    config: dify_sync.DifyKBConfig, now: int) -> None:
    remote_id = str(document.get("id") or mapping.get("dify_document_id") or "")
    title = Path(str(document.get("name") or mapping.get("title") or "Dify 同步资料")).stem[:240]
    path = _write_markdown(assets_dir, remote_id, title, text)
    conn.execute("SAVEPOINT replace_remote_text")
    conn.execute("UPDATE asset SET title=?,chapter='Dify 同步资料',kind='txt',filename=?,size=?,"
                 "summary=?,author='Dify 知识库',mime='text/markdown' WHERE id=?",
                 (title, path.name, path.stat().st_size,
                  "正文同步自 Dify 知识分段，原始附件保留在本地备份", asset["id"]))
    row = conn.execute("SELECT * FROM asset WHERE id=?", (asset["id"],)).fetchone()
    _, note = _index_local_asset(conn, row, path)
    indexed = conn.execute("SELECT index_status FROM asset WHERE id=?", (asset["id"],)).fetchone()
    if not indexed or indexed["index_status"] not in ("ok", "done", "partial_image", "image_only"):
        conn.execute("ROLLBACK TO replace_remote_text")
        conn.execute("RELEASE replace_remote_text")
        raise RuntimeError(note)
    row = conn.execute("SELECT * FROM asset WHERE id=?", (asset["id"],)).fetchone()
    local_hash = dify_sync.sha256_text(_text_for_asset(conn, asset["id"]))
    _upsert_mapping(conn, asset=row, dataset_id=config.dataset_id, remote_id=remote_id,
                    local_hash=local_hash, remote_hash=digest,
                    local_file_hash=build_index.file_sha256(path), status="synced",
                    remote_updated_at=_remote_stamp(document), now=now,
                    segments_checked_at=now, source_file_id=_source_file_id(document),
                    source_filename=str(document.get("name") or ""),
                    remote_title=str(document.get("name") or title))
    conn.execute("RELEASE replace_remote_text")


def _schedule_remote_import(conn: sqlite3.Connection, assets_dir: Path, *, mapping: dict[str, Any],
                            asset: sqlite3.Row, document: dict[str, Any], text: str,
                            digest: str, config: dify_sync.DifyKBConfig, now: int) -> int:
    snapshot_root = assets_dir.parent / "knowledge-backups" / "remote-snapshots"
    snapshot_root.mkdir(parents=True, exist_ok=True)
    snapshot = snapshot_root / ("%s-%s.md" % (asset["id"], digest[:16]))
    if not snapshot.exists():
        snapshot.write_text(text, encoding="utf-8")
    job_id = dify_sync.enqueue_job(
        conn, local_doc_id=mapping["local_doc_id"], dataset_id=config.dataset_id,
        direction="dify_to_local", operation="import_text", payload_sha256=digest,
        payload_path=str(snapshot), now=now)
    conn.execute("UPDATE kb_sync_document SET sync_status='pending_dify_to_local',last_error='',updated_at=? "
                 "WHERE local_doc_id=? AND dataset_id=?",
                 (now, mapping["local_doc_id"], config.dataset_id))
    return job_id


def _archive_conflict(conn: sqlite3.Connection, assets_dir: Path, mapping: dict[str, Any],
                      asset: sqlite3.Row, document: dict[str, Any], local_hash: str,
                      remote_hash: str, remote_text: str, now: int) -> None:
    path = assets_dir / asset["filename"]
    dify_sync.archive_conflict(
        conn, local_doc_id=mapping["local_doc_id"], dataset_id=mapping["dataset_id"],
        dify_document_id=str(document.get("id") or mapping.get("dify_document_id") or ""),
        base_local_sha256=mapping["base_local_sha256"], base_dify_sha256=mapping["base_dify_sha256"],
        local_path=path, remote_text=remote_text,
        archive_root=assets_dir.parent / "knowledge-backups", now=now)
    conn.execute("UPDATE kb_sync_document SET sync_status='conflict',current_dify_sha256=?,last_error=?,updated_at=? "
                 "WHERE local_doc_id=? AND dataset_id=?",
                 (remote_hash, "Both sides changed. Both snapshots are preserved for review.", now,
                  mapping["local_doc_id"], mapping["dataset_id"]))


def _set_result(value: dict[str, Any]) -> None:
    global _last_result
    with _result_lock:
        _last_result = dict(value)


def last_poll_result() -> dict[str, Any]:
    """Return the latest in-process poll result without credentials."""
    with _result_lock:
        return dict(_last_result)


def _ensure_mappings(conn: sqlite3.Connection, assets_dir: Path, dataset_id: str, now: int) -> int:
    count = 0
    rows = conn.execute("SELECT * FROM asset ORDER BY id")
    for asset in rows:
        if not _normal_asset(asset):
            continue
        path = assets_dir / asset["filename"]
        if not path.is_file():
            continue
        local_id = _local_id(asset["id"])
        exists = conn.execute("SELECT 1 FROM kb_sync_document WHERE local_doc_id=? AND dataset_id=?",
                              (local_id, dataset_id)).fetchone()
        if exists:
            continue
        initial_status = "pending_local_create" if _eligible_auto_create(asset) else "local_only"
        conn.execute(
            "INSERT INTO kb_sync_document(local_doc_id,dataset_id,local_asset_id,title,local_path,"
            "local_file_sha256,sync_status,updated_at) VALUES(?,?,?,?,?,?,?,?)",
            (local_id, dataset_id, asset["id"], asset["title"], asset["filename"],
             build_index.file_sha256(path), initial_status, now))
        count += 1
    return count


def _process_one_job(conn: sqlite3.Connection, assets_dir: Path,
                     client: dify_sync.DifyKnowledgeClient,
                     config: dify_sync.DifyKBConfig, now: int) -> bool:
    job = dify_sync.claim_due_job(
        conn, now=now, direction=None if config.allow_dify_writes else "dify_to_local",
        dataset_id=config.dataset_id)
    if not job:
        return False
    row = conn.execute("SELECT * FROM kb_sync_document WHERE local_doc_id=? AND dataset_id=?",
                       (job["local_doc_id"], job["dataset_id"])).fetchone()
    if not row:
        dify_sync.finish_job(conn, job["id"], success=False,
                             error="sync document mapping is missing", now=now)
        conn.commit()
        return True
    mapping = dict(row)
    try:
        if mapping.get("sync_status") in (
                "conflict", "disabled", "dify_missing", "local_missing", "local_only",
                "ambiguous", "index_failed", "excluded"):
            conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                         (now, job["id"]))
            conn.commit()
            return True
        if job["direction"] == "dify_to_local" and job["operation"] == "import_text":
            remote_id = str(mapping.get("dify_document_id") or "")
            remote_docs = client.list_documents(config.dataset_id)
            current_document = next((doc for doc in remote_docs if str(doc.get("id") or "") == remote_id), None)
            if not current_document or not _remote_visible(current_document) or not _remote_ready(current_document):
                conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                             (now, job["id"]))
                conn.execute("UPDATE kb_sync_document SET sync_status='disabled',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (now, mapping["local_doc_id"], config.dataset_id))
                conn.commit()
                return True
            current_text, current_remote_hash = dify_sync.remote_content_snapshot(
                client, remote_id, config.dataset_id)
            if current_remote_hash != job["payload_sha256"]:
                snapshot_root = assets_dir.parent / "knowledge-backups" / "remote-snapshots"
                snapshot_root.mkdir(parents=True, exist_ok=True)
                snapshot = snapshot_root / ("%s-%s.md" % (mapping["local_asset_id"], current_remote_hash[:16]))
                snapshot.write_text(current_text, encoding="utf-8")
                dify_sync.enqueue_job(conn, local_doc_id=mapping["local_doc_id"],
                                      dataset_id=config.dataset_id, direction="dify_to_local",
                                      operation="import_text", payload_sha256=current_remote_hash,
                                      payload_path=str(snapshot), now=now)
                conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                             (now, job["id"]))
                conn.commit()
                return True
            text_path = Path(job["payload_path"])
            snapshot_root = (assets_dir.parent / "knowledge-backups" / "remote-snapshots").resolve()
            if os.path.commonpath((str(snapshot_root), str(text_path.resolve()))) != str(snapshot_root):
                raise ValueError("remote snapshot path is outside the sync backup directory")
            text = text_path.read_text(encoding="utf-8")
            if dify_sync.sha256_text(text) != job["payload_sha256"]:
                raise ValueError("remote snapshot changed after the import was queued")
            document = current_document
            asset = conn.execute("SELECT * FROM asset WHERE id=?", (mapping["local_asset_id"],)).fetchone()
            if not asset:
                dify_sync.finish_job(conn, job["id"], success=False, error="local asset disappeared", now=now)
                conn.commit()
                return True
            current_local_hash = dify_sync.sha256_text(_text_for_asset(conn, int(asset["id"])))
            if (mapping.get("base_local_sha256") and
                    current_local_hash != mapping.get("base_local_sha256")):
                _archive_conflict(conn, assets_dir, mapping, asset, current_document,
                                  current_local_hash, current_remote_hash, current_text, now)
                conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                             (now, job["id"]))
                conn.commit()
                return True
            _replace_local_with_remote_text(conn, assets_dir, mapping, asset, document, text,
                                            job["payload_sha256"], config, now)
            dify_sync.finish_job(conn, job["id"], success=True, now=now)
            conn.commit()
            return True

        if not config.allow_dify_writes:
            conn.execute("UPDATE kb_sync_job SET status='pending',attempts=MAX(0,attempts-1),"
                         "next_attempt_at=?,updated_at=? WHERE id=?", (now, now, job["id"]))
            conn.commit()
            return True
        current_mapping = conn.execute(
            "SELECT * FROM kb_sync_document WHERE local_doc_id=? AND dataset_id=?",
            (mapping["local_doc_id"], config.dataset_id)).fetchone()
        if not current_mapping or current_mapping["sync_status"] in (
                "conflict", "disabled", "local_only", "dify_missing", "local_missing", "ambiguous"):
            conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                         (now, job["id"]))
            conn.commit()
            return True
        mapping = dict(current_mapping)
        source = Path(job["payload_path"]).resolve()
        root = assets_dir.resolve()
        if os.path.commonpath((str(root), str(source))) != str(root) or not source.is_file():
            raise ValueError("sync source is missing or outside assets-lib")
        if build_index.file_sha256(source) != job["payload_sha256"]:
            raise ValueError("local file changed while Dify sync was queued")
        current_asset = conn.execute("SELECT * FROM asset WHERE id=?", (mapping["local_asset_id"],)).fetchone()
        if not current_asset or not _normal_asset(current_asset):
            raise ValueError("local asset is excluded from synchronization")
        if (build_index.file_sha256(source) != job["payload_sha256"] or
                str(current_asset["index_status"] or "").lower() not in ("ok", "done")):
            raise ValueError("local file changed while Dify sync was queued")
        text = _text_for_asset(conn, int(current_asset["id"]))
        if not text.strip():
            raise ValueError("local extraction produced no searchable text")
        if job["operation"] == "create":
            if mapping.get("sync_status") != "pending_local_create" or not _eligible_auto_create(current_asset):
                raise ValueError("only a new indexed teacher upload can be auto-published")
            remote_existing = client.list_documents(config.dataset_id)
            desired_name = _readable_title(current_asset, source).casefold()
            if any(str(item.get("name") or "").casefold() == desired_name for item in remote_existing):
                conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                             (now, job["id"]))
                conn.execute("UPDATE kb_sync_document SET sync_status='ambiguous',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             ("Dify 已存在同名文档，未自动关联或覆盖。", now,
                              mapping["local_doc_id"], config.dataset_id))
                conn.commit()
                return True
        suffix = source.suffix.lower()
        try:
            max_upload = config.max_upload_mib * 1024 * 1024
        except (AttributeError, TypeError):
            max_upload = 14 * 1024 * 1024
        supported_file_types = {".txt", ".md", ".markdown", ".pdf", ".docx", ".xlsx", ".xls",
                                ".csv", ".html", ".htm", ".vtt", ".odt", ".properties", ".mdx"}
        use_binary = suffix in supported_file_types and source.stat().st_size <= max_upload
        readable_name = _readable_title(current_asset, source) if use_binary else (
            str(current_asset["title"] or source.stem) + "（图像识别与文档提取文本）.txt")
        if job["operation"] == "create":
            if use_binary:
                result = client.create_by_file(source, dataset_id=config.dataset_id,
                                               upload_name=readable_name, indexing_technique="economy")
            else:
                result = client.create_by_text(readable_name, text, dataset_id=config.dataset_id,
                                               indexing_technique="economy")
        elif job["operation"] == "update" and mapping.get("dify_document_id"):
            if use_binary:
                result = client.update_by_file(mapping["dify_document_id"], source,
                                               dataset_id=config.dataset_id, upload_name=readable_name)
            else:
                result = client.update_by_text(mapping["dify_document_id"], readable_name, text,
                                               dataset_id=config.dataset_id)
        else:
            raise ValueError("invalid create/update mapping")
        data = result.get("data", result) if isinstance(result, dict) else result
        if isinstance(data, dict):
            document = data.get("document") if isinstance(data.get("document"), dict) else data
            remote_id = str(document.get("id") or mapping.get("dify_document_id") or "")
        else:
            remote_id = str(mapping.get("dify_document_id") or "")
        if not remote_id:
            raise ValueError("Dify write response did not contain a document id")
        asset = current_asset
        local_hash = dify_sync.sha256_text(text)
        response_source_file_id = _source_file_id(document) if isinstance(document, dict) else ""
        batch_id = str(data.get("batch") or "") if isinstance(data, dict) else ""
        conn.execute("UPDATE kb_sync_document SET dify_document_id=?,dify_source_file_id=CASE WHEN ?!='' "
                     "THEN ? ELSE dify_source_file_id END,local_file_sha256=?,"
                     "base_local_sha256=?,remote_updated_at='',sync_status='awaiting_remote',last_error='',updated_at=? "
                     "WHERE local_doc_id=? AND dataset_id=?",
                     (remote_id, response_source_file_id, response_source_file_id,
                      job["payload_sha256"], local_hash, now,
                      mapping["local_doc_id"], mapping["dataset_id"]))
        conn.execute("UPDATE kb_sync_document SET source_filename=?,sync_batch=?,remote_title=? "
                     "WHERE local_doc_id=? AND dataset_id=?",
                     (readable_name, batch_id, readable_name, mapping["local_doc_id"], config.dataset_id))
        dify_sync.finish_job(conn, job["id"], success=True, now=now)
        conn.commit()
    except Exception as exc:
        safe_message = dify_sync._redact(str(exc))[:240]
        if "changed while Dify sync was queued" in safe_message or "snapshot changed" in safe_message:
            conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? WHERE id=?",
                         (now, job["id"]))
            conn.commit()
            return True
        dify_sync.finish_job(conn, job["id"], success=False, error=safe_message, now=now)
        if job["direction"] == "local_to_dify":
            pending_status = "pending_local_create" if job["operation"] == "create" else "pending_local_to_dify"
        else:
            pending_status = "read_failed"
        conn.execute("UPDATE kb_sync_document SET sync_status=?,last_error=?,updated_at=? "
                     "WHERE local_doc_id=? AND dataset_id=?",
                     (pending_status, safe_message, now, mapping["local_doc_id"], mapping["dataset_id"]))
        conn.commit()
    return True


def sync_once(conn: sqlite3.Connection, assets_dir: os.PathLike[str] | str,
              config_path: os.PathLike[str] | str,
              client_factory: Callable[..., dify_sync.DifyKnowledgeClient] = dify_sync.DifyKnowledgeClient,
              *, now: Optional[int] = None, max_jobs: int = 8) -> dict[str, Any]:
    """Poll Dify, identify one-sided edits, queue safe changes, and process jobs."""
    current = int(now if now is not None else time.time())
    assets = Path(assets_dir)
    _set_result({"status": "running", "checked_at": current, "reason": "正在轮询知识库"})
    dify_sync.ensure_schema(conn)
    try:
        config = dify_sync.DifyKBConfig.load(config_path)
    except dify_sync.SyncConfigurationError as exc:
        result = {"status": "disabled", "checked_at": current, "reason": str(exc),
                  "queued": 0, "jobs_processed": 0, "remote_documents": 0,
                  "documents_imported": 0, "conflicts": 0, "writes_enabled": False}
        _set_result(result)
        return result
    try:
        client = client_factory(config)
        remote_docs = client.list_documents(config.dataset_id)
    except Exception as exc:
        result = {"status": "error", "checked_at": current,
                  "reason": "Dify 轮询失败（%s）" % type(exc).__name__,
                  "queued": 0, "jobs_processed": 0, "remote_documents": 0,
                  "documents_imported": 0, "conflicts": 0,
                  "writes_enabled": config.allow_dify_writes}
        _set_result(result)
        return result
    by_name: dict[str, list[dict[str, Any]]] = {}
    by_id = {}
    for item in remote_docs:
        if not isinstance(item, dict):
            continue
        item_id = str(item.get("id") or "")
        if item_id:
            by_id[item_id] = item
        name = _remote_name(item)
        if name:
            by_name.setdefault(name, []).append(item)
    inserted = _ensure_mappings(conn, assets, config.dataset_id, current)
    queued = 0
    processed = 0
    conflicts = 0
    imported = 0
    rows = conn.execute("SELECT * FROM kb_sync_document WHERE dataset_id=? ORDER BY local_asset_id",
                        (config.dataset_id,)).fetchall()
    mapped_remote_ids = {str(row["dify_document_id"] or "") for row in rows if row["dify_document_id"]}

    for record in rows:
        mapping = dict(record)
        if mapping.get("sync_status") in ("conflict", "local_only", "excluded"):
            continue
        asset = conn.execute("SELECT * FROM asset WHERE id=?", (mapping["local_asset_id"],)).fetchone()
        if not asset:
            conn.execute("UPDATE kb_sync_document SET sync_status='local_missing',last_error=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         ("本地资料记录已删除，Dify 原件保留，未传播删除。", current,
                          mapping["local_doc_id"], config.dataset_id))
            continue
        if not _normal_asset(asset):
            conn.execute("UPDATE kb_sync_document SET sync_status='excluded',last_error=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         ("此资料不参与自动同步。", current, mapping["local_doc_id"], config.dataset_id))
            continue
        path = assets / asset["filename"]
        if not path.is_file():
            # Preserve both sides if one source disappears. Deletions never propagate.
            conn.execute("UPDATE kb_sync_document SET sync_status='local_missing',last_error=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         ("Local source is missing. Dify document was not deleted.", current,
                          mapping["local_doc_id"], config.dataset_id))
            continue

        remote = by_id.get(str(mapping.get("dify_document_id") or ""))
        if not remote and mapping.get("dify_source_file_id"):
            source_matches = [d for d in remote_docs
                              if _source_file_id(d) == str(mapping["dify_source_file_id"])]
            if len(source_matches) == 1:
                remote = source_matches[0]
                conn.execute("UPDATE kb_sync_document SET dify_document_id=? WHERE local_doc_id=? AND dataset_id=?",
                             (str(remote.get("id") or ""), mapping["local_doc_id"], config.dataset_id))
            elif len(source_matches) > 1:
                conn.execute("UPDATE kb_sync_document SET sync_status='ambiguous',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             ("Dify 返回多个相同源文件 ID 的文档，需人工核对。", current,
                              mapping["local_doc_id"], config.dataset_id))
                continue
        if not remote and mapping.get("dify_document_id"):
                conn.execute("UPDATE kb_sync_document SET sync_status='dify_missing',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             ("Dify document was removed. Local source has been retained for review.", current,
                              mapping["local_doc_id"], config.dataset_id))
                continue
        if not remote and mapping.get("sync_status") == "pending_local_create":
            desired_name = _readable_title(asset, path).casefold()
            same_name = [doc for doc in by_name.get(desired_name, []) if _remote_visible(doc)]
            if same_name:
                conn.execute("UPDATE kb_sync_document SET sync_status='ambiguous',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             ("Dify 中已有同名文件，未自动覆盖或关联。", current,
                              mapping["local_doc_id"], config.dataset_id))
                conn.execute("UPDATE kb_sync_job SET status='blocked',last_error='superseded',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=? AND status IN ('pending','retry')",
                             (current, mapping["local_doc_id"], config.dataset_id))
                continue

        file_hash = build_index.file_sha256(path)
        if mapping.get("local_file_sha256") and mapping["local_file_sha256"] != file_hash:
            _, note = _index_local_asset(conn, asset, path)
            asset = conn.execute("SELECT * FROM asset WHERE id=?", (asset["id"],)).fetchone()
            if not asset or str(asset["index_status"] or "").lower() not in ("ok", "done"):
                conn.execute("UPDATE kb_sync_document SET sync_status='index_failed',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (note, current, mapping["local_doc_id"], config.dataset_id))
                continue
        local_text = _text_for_asset(conn, asset["id"])
        local_hash = dify_sync.sha256_text(local_text)

        if not remote:
            if mapping.get("sync_status") != "pending_local_create":
                continue
            if not _eligible_auto_create(asset):
                conn.execute("UPDATE kb_sync_document SET sync_status='local_only',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (current, mapping["local_doc_id"], config.dataset_id))
                continue
            operation = "create"
            try:
                job_id = dify_sync.enqueue_job(
                    conn, local_doc_id=mapping["local_doc_id"], dataset_id=config.dataset_id,
                    direction="local_to_dify", operation=operation,
                    payload_sha256=file_hash, payload_path=str(path), now=current)
                queued += 1
                conn.execute("UPDATE kb_sync_document SET local_file_sha256=?,base_local_sha256=?,"
                             "title=?,sync_status='pending_local_create',last_error='',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (file_hash, local_hash, asset["title"], current,
                              mapping["local_doc_id"], config.dataset_id))
            except Exception as exc:
                conn.execute("UPDATE kb_sync_document SET sync_status='error',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (str(exc)[:240], current, mapping["local_doc_id"], config.dataset_id))
            continue

        if not _remote_visible(remote):
            conn.execute("UPDATE kb_sync_document SET sync_status='disabled',last_error=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         ("Dify 文档已禁用或归档，暂不提供检索且不会同步覆盖。", current,
                          mapping["local_doc_id"], config.dataset_id))
            continue
        if not _remote_ready(remote):
            next_status = "index_failed" if str(remote.get("indexing_status") or "").lower() == "error" else "disabled"
            conn.execute("UPDATE kb_sync_document SET sync_status=?,last_error=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         (next_status, "Dify 文档尚不可用，等待重新完成索引。", current,
                          mapping["local_doc_id"], config.dataset_id))
            continue
        remote_id = str(remote.get("id") or "")
        remote_stamp = _remote_stamp(remote)
        cached_remote_hash = mapping.get("current_dify_sha256") or mapping.get("base_dify_sha256") or ""
        needs_segments = (mapping.get("sync_status") == "awaiting_remote" or not cached_remote_hash or
                          not mapping.get("segments_checked_at") or
                          remote_stamp != mapping.get("remote_updated_at") or
                          current - int(mapping.get("segments_checked_at") or 0) >= config.segment_refresh_seconds)
        remote_text = ""
        if needs_segments:
            try:
                conn.commit()
                remote_text, remote_hash = dify_sync.remote_content_snapshot(client, remote_id, config.dataset_id)
                if not remote_text.strip():
                    conn.execute("UPDATE kb_sync_document SET sync_status='remote_empty',last_error=?,"
                                 "segments_checked_at=?,remote_updated_at=?,updated_at=? "
                                 "WHERE local_doc_id=? AND dataset_id=?",
                                 ("Dify 当前没有启用且已完成索引的分段。", current, remote_stamp, current,
                                  mapping["local_doc_id"], config.dataset_id))
                    continue
                conn.execute("UPDATE kb_sync_document SET segments_checked_at=?,remote_updated_at=?,"
                             "current_dify_sha256=?,updated_at=? WHERE local_doc_id=? AND dataset_id=?",
                             (current, remote_stamp, remote_hash, current,
                              mapping["local_doc_id"], config.dataset_id))
            except Exception as exc:
                conn.execute("UPDATE kb_sync_document SET sync_status='read_failed',last_error=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (str(exc)[:240], current, mapping["local_doc_id"], config.dataset_id))
                continue
        else:
            remote_hash = cached_remote_hash
        mapping = dict(conn.execute("SELECT * FROM kb_sync_document WHERE local_doc_id=? AND dataset_id=?",
                                    (mapping["local_doc_id"], config.dataset_id)).fetchone())

        if mapping.get("sync_status") == "awaiting_remote":
            if mapping.get("local_file_sha256") == file_hash:
                conn.execute("UPDATE kb_sync_document SET base_local_sha256=?,base_dify_sha256=?,"
                             "current_dify_sha256=?,remote_updated_at=?,sync_status='synced',last_error='',"
                             "last_sync_at=?,updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (local_hash, remote_hash, remote_hash, remote_stamp, current, current,
                              mapping["local_doc_id"], config.dataset_id))
                continue
            if remote_hash == str(mapping.get("base_local_sha256") or ""):
                dify_sync.enqueue_job(conn, local_doc_id=mapping["local_doc_id"],
                                      dataset_id=config.dataset_id, direction="local_to_dify",
                                      operation="update", payload_sha256=file_hash,
                                      payload_path=str(path), now=current)
                conn.execute("UPDATE kb_sync_document SET local_file_sha256=?,base_local_sha256=?,"
                             "sync_status='pending_local_to_dify',last_error='',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (file_hash, local_hash, current, mapping["local_doc_id"], config.dataset_id))
                queued += 1
                continue
            _archive_conflict(conn, assets, mapping, asset, remote, local_hash,
                              remote_hash, remote_text, current)
            conflicts += 1
            continue
            if remote_hash == str(mapping.get("base_local_sha256") or ""):
                dify_sync.enqueue_job(conn, local_doc_id=mapping["local_doc_id"],
                                      dataset_id=config.dataset_id, direction="local_to_dify",
                                      operation="update", payload_sha256=file_hash,
                                      payload_path=str(path), now=current)
                conn.execute("UPDATE kb_sync_document SET local_file_sha256=?,base_local_sha256=?,"
                             "sync_status='pending_local_to_dify',last_error='',updated_at=? "
                             "WHERE local_doc_id=? AND dataset_id=?",
                             (file_hash, local_hash, current, mapping["local_doc_id"], config.dataset_id))
                queued += 1
                continue
            _archive_conflict(conn, assets, mapping, asset, remote, local_hash,
                              remote_hash, remote_text, current)
            conflicts += 1
            continue

        if not mapping.get("base_local_sha256") and not mapping.get("base_dify_sha256"):
            _upsert_mapping(conn, asset=asset, dataset_id=config.dataset_id,
                            remote_id=remote_id, local_hash=local_hash,
                            remote_hash=remote_hash, local_file_hash=file_hash,
                            status="synced", source_file_id=mapping.get("dify_source_file_id", ""),
                            storage_key=mapping.get("dify_storage_key", ""),
                            remote_updated_at=remote_stamp, now=current)
            continue

        # A changed original file is the explicit local-edit signal. Chunk/index
        # rebuilds alone do not publish, even if a newer parser changes text.
        local_file_changed = bool(mapping.get("local_file_sha256") and
                                  mapping["local_file_sha256"] != file_hash)
        remote_changed = bool(mapping.get("base_dify_sha256") and
                              mapping["base_dify_sha256"] != remote_hash)
        if local_file_changed:
            action = "conflict" if remote_changed else "local_to_dify"
        else:
            action = dify_sync.plan_sync(
                base_local_sha256=mapping.get("base_local_sha256", ""),
                base_dify_sha256=mapping.get("base_dify_sha256", ""),
                # Reindex-only changes are local implementation details.
                local_sha256=mapping.get("base_local_sha256") or local_hash,
                dify_sha256=remote_hash)
        if action in ("unchanged", "equivalent"):
            conn.execute("UPDATE kb_sync_document SET dify_document_id=?,current_dify_sha256=?,"
                          "local_file_sha256=?,remote_updated_at=?,segments_checked_at=?,sync_status='synced',last_error='',"
                         "last_sync_at=?,updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         (remote_id, remote_hash, file_hash, remote_stamp, current, current, current,
                          mapping["local_doc_id"], config.dataset_id))
        elif action == "local_to_dify":
            dify_sync.enqueue_job(conn, local_doc_id=mapping["local_doc_id"], dataset_id=config.dataset_id,
                                  direction="local_to_dify", operation="update",
                                  payload_sha256=file_hash, payload_path=str(path), now=current)
            conn.execute("UPDATE kb_sync_document SET sync_status='pending_local_to_dify',last_error='',updated_at=? "
                         "WHERE local_doc_id=? AND dataset_id=?",
                         (current, mapping["local_doc_id"], config.dataset_id))
            queued += 1
        elif action == "dify_to_local":
            _schedule_remote_import(conn, assets, mapping=mapping, asset=asset, document=remote,
                                    text=remote_text, digest=remote_hash, config=config, now=current)
            queued += 1
        elif action == "conflict":
            _archive_conflict(conn, assets, mapping, asset, remote, local_hash, remote_hash,
                              remote_text, current)
            conflicts += 1

        conn.commit()

    # Import documents created directly in Dify. The dataset API exposes segments,
    # so the local mirror uses indexed Markdown text and retains the original in Dify.
    mapped_ids = {str(row[0]) for row in conn.execute(
        "SELECT dify_document_id FROM kb_sync_document WHERE dataset_id=? AND dify_document_id IS NOT NULL",
        (config.dataset_id,))}
    for document in remote_docs:
        remote_id = str(document.get("id") or "")
        if (not remote_id or remote_id in mapped_ids or not _remote_visible(document)
                or not _remote_ready(document)):
            continue
        if not _normal_asset({"kind": "txt", "title": document.get("name", ""),
                              "chapter": "Dify 知识库", "filename": document.get("name", "")}):
            continue
        try:
            conn.commit()
            remote_text, remote_hash = dify_sync.remote_content_snapshot(client, remote_id, config.dataset_id)
            if not remote_text:
                continue
            asset_id = _import_remote(conn, assets, document, remote_text, remote_hash,
                                      config.dataset_id, current)
            mapped_ids.add(remote_id)
            imported += 1
        except Exception as exc:
            print("[KB Sync] remote document import failed: %s" % type(exc).__name__)

    conn.commit()
    for _ in range(max(0, min(20, int(max_jobs)))):
        if not _process_one_job(conn, assets, client, config, current):
            break
        processed += 1
    status_counts = {str(row["sync_status"]): int(row["n"]) for row in conn.execute(
        "SELECT sync_status,COUNT(*) n FROM kb_sync_document WHERE dataset_id=? GROUP BY sync_status",
        (config.dataset_id,)).fetchall()}
    issue_states = ("conflict", "disabled", "dify_missing", "local_missing", "index_failed",
                    "read_failed", "ambiguous", "error", "remote_empty")
    issues = {state: status_counts[state] for state in issue_states if status_counts.get(state)}
    result = {"status": "partial" if issues else "ok", "checked_at": current,
              "reason": "部分资料待处理：" + "、".join(f"{key} {value} 条" for key, value in issues.items())
              if issues else "",
              "remote_documents": len(remote_docs), "mappings_added": inserted,
              "queued": queued, "jobs_processed": processed, "documents_imported": imported,
              "conflicts": conflicts, "writes_enabled": config.allow_dify_writes,
              "sync_status_counts": status_counts}
    _set_result(result)
    return result


def _worker_loop(server_dir: Path, db_path: Path, assets_dir: Path,
                 config_path: Path, interval: int) -> None:
    while not _stop.is_set():
        conn = None
        try:
            conn = sqlite3.connect(db_path, timeout=30)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            result = sync_once(conn, assets_dir, config_path)
            if result["status"] != "disabled":
                print("[KB Sync]", json.dumps(result, ensure_ascii=False))
        except Exception as exc:
            # Do not print request headers, API keys, or untrusted response bodies.
            print("[KB Sync] cycle failed: %s" % type(exc).__name__)
            _set_result({"status": "error", "checked_at": int(time.time()),
                         "reason": "同步轮询失败（%s）" % type(exc).__name__,
                         "queued": 0, "jobs_processed": 0, "remote_documents": 0,
                         "documents_imported": 0, "conflicts": 0,
                         "writes_enabled": False})
        finally:
            if conn is not None:
                conn.close()
        if _stop.wait(max(15, interval)):
            break


def start_background_worker(server_dir: os.PathLike[str] | str, db_path: os.PathLike[str] | str,
                            assets_dir: os.PathLike[str] | str,
                            config_path: os.PathLike[str] | str,
                            interval_seconds: int = 45) -> bool:
    global _thread
    with _thread_lock:
        if _thread and _thread.is_alive():
            return False
        _stop.clear()
        _thread = threading.Thread(
            target=_worker_loop,
            args=(Path(server_dir), Path(db_path), Path(assets_dir), Path(config_path), int(interval_seconds)),
            name="Zhian-KB-Sync", daemon=True)
        _thread.start()
        return True


def stop_background_worker(timeout_seconds: float = 2.0) -> None:
    _stop.set()
    if _thread and _thread.is_alive():
        _thread.join(max(0, float(timeout_seconds)))
