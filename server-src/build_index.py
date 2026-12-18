"""Build page/slide-level text and Chinese bigram indexes for Zhian assets.

The module is intentionally usable from both the web application and the
offline `rebuild_knowledge_base.py` command. Heavy parsers are imported lazily
so a plain text upload does not pay their startup cost.
"""
from __future__ import annotations

import hashlib
import io
import os
import re
import sys
import threading
import time
import zipfile
from pathlib import Path
from typing import Callable


CJK_RE = re.compile(r"[\u4e00-\u9fff]+")
STOP_BIGRAMS = {
    "的是", "了这", "这个", "我们", "可以", "什么", "怎么", "如何", "以及",
    "并且", "但是", "因为", "所以", "如果", "那么", "这些", "那些", "一下",
}
TEXT_CHUNK_CHARS = 1100
TEXT_OVERLAP_CHARS = 100
OCR_MIN_CHARS = 50
_OCR_ENGINE = None
_OCR_ENGINE_LOCK = threading.Lock()
_OCR_RUN_LOCK = threading.Lock()
_OCR_LONG_EDGE = 1536
_OCR_MAX_PIXELS = 32_000_000
_OCR_MAX_IMAGE_BYTES = 32 * 1024 * 1024
_MAX_TEXT_BYTES = 16 * 1024 * 1024


def _bounded_int(name: str, default: int, maximum: int) -> int:
    try:
        return min(maximum, max(0, int(os.environ.get(name, default))))
    except ValueError:
        return default


def _terms(text: str) -> set[str]:
    terms: set[str] = set()
    for seg in CJK_RE.findall(text or ""):
        terms.update(seg[i:i + 2] for i in range(len(seg) - 1)
                     if seg[i:i + 2] not in STOP_BIGRAMS)
    for word in re.findall(r"[A-Za-z][A-Za-z0-9_\-]{1,}", text or ""):
        terms.add(word.lower())
    return terms


def _ocr_engine():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        with _OCR_ENGINE_LOCK:
            if _OCR_ENGINE is None:
                from rapidocr_onnxruntime import RapidOCR
                # Bound the detector's *long* edge. The default instead
                # upscales the short edge even for very wide screenshots.
                _OCR_ENGINE = RapidOCR(det_model_path=None, det_limit_type="max",
                                       det_limit_side_len=_OCR_LONG_EDGE)
    return _OCR_ENGINE


def _image_array(source):
    """Produce a bounded BGR array, handling orientation and transparent diagrams."""
    import numpy as np
    from PIL import Image, ImageOps

    with Image.open(source) as image:
        if image.width * image.height > _OCR_MAX_PIXELS:
            raise ValueError("图片分辨率超过 3200 万像素")
        image.thumbnail((_OCR_LONG_EDGE, _OCR_LONG_EDGE))
        corrected = ImageOps.exif_transpose(image)
        if "A" in corrected.getbands() or "transparency" in corrected.info:
            rgba = corrected.convert("RGBA")
            corrected = Image.new("RGB", rgba.size, "white")
            corrected.paste(rgba, mask=rgba.getchannel("A"))
        rgb = np.asarray(corrected.convert("RGB"))
        return rgb[:, :, ::-1].copy()


def _pdf_array(page):
    import numpy as np
    import pymupdf

    scale = min(2, _OCR_LONG_EDGE / max(page.rect.width, page.rect.height, 1))
    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False,
                          colorspace=pymupdf.csRGB)
    rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape((pix.height, pix.width, 3))
    return rgb[:, :, ::-1].copy()


class _OCR:
    """One bounded OCR budget per file, with deduplication for repeated slide art."""
    def __init__(self, enabled: bool):
        self.remaining = _bounded_int("ZA_KB_OCR_IMAGES_PER_DOC", 48, 500) if enabled else 0
        self.seconds = _bounded_int("ZA_KB_OCR_SECONDS", 90, 900)
        self.started = None
        self.incomplete = False
        self.cache = {}

    def read(self, make_image: Callable, key=None) -> str:
        if key is not None and key in self.cache:
            return self.cache[key]
        if self.started is None:
            self.started = time.monotonic()
        timeout = self.started + self.seconds - time.monotonic()
        if self.remaining <= 0 or timeout <= 0 or not _OCR_RUN_LOCK.acquire(timeout=timeout):
            self.incomplete = True
            return ""
        self.remaining -= 1
        try:
            image = make_image()
            try:
                engine = _ocr_engine()
            except Exception:
                self.remaining = 0  # Avoid repeated initialization failures in this file.
                raise
            result, _ = engine(image)
            text = "\n".join(str(item[1]).strip() for item in (result or [])
                             if len(item) > 1 and item[1])
        except Exception:
            text = ""
        finally:
            _OCR_RUN_LOCK.release()
        if not text:
            self.incomplete = True
        if key is not None:
            self.cache[key] = text
        return text

    def blob(self, blob: bytes) -> str:
        if len(blob) > _OCR_MAX_IMAGE_BYTES:
            self.incomplete = True
            return ""
        return self.read(lambda: _image_array(io.BytesIO(blob)), hashlib.sha256(blob).digest())


def _merge_ocr(native: str, recognized: str) -> str:
    """Keep the original text even if OCR found only a small portion of it."""
    seen = {re.sub(r"\s+", "", s).casefold() for s in native.splitlines()}
    lines = [native]
    for line in recognized.splitlines():
        key = re.sub(r"\s+", "", line).casefold()
        if key and key not in seen:
            seen.add(key)
            lines.append(line)
    return "\n".join(lines).strip()


def _pdf_pages(path: Path, *, ocr_images: bool = True) -> tuple[list[dict], bool]:
    import pymupdf

    rows: list[dict] = []
    ocr = _OCR(ocr_images)
    with pymupdf.open(path) as doc:
        if doc.needs_pass or len(doc) > 3000:
            raise ValueError("无法索引受保护或超过 3000 页的 PDF")
        for page_no in range(1, len(doc) + 1):
            text = ""
            try:
                page = doc[page_no - 1]
                text = page.get_text("text", sort=True) or ""
                if len(re.sub(r"\s", "", text)) < OCR_MIN_CHARS and page.get_images(full=True):
                    text = _merge_ocr(text, ocr.read(lambda: _pdf_array(page)))
            except Exception:
                ocr.incomplete = True
            rows.extend(_chunks(text, heading=f"第{page_no}页", page=page_no))
    return rows, bool(rows) and ocr.incomplete


def _chunks(text: str, heading: str = "", *, page: int = 1) -> list[dict]:
    text = re.sub(r"\r\n?", "\n", text or "")
    text = re.sub(r"[\t\u00a0 ]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if not text:
        return []
    out, pos, seq = [], 0, 0
    while pos < len(text):
        end = min(len(text), pos + TEXT_CHUNK_CHARS)
        if end < len(text):
            boundary = max(text.rfind("\n", pos + 500, end), text.rfind("。", pos + 500, end),
                           text.rfind("；", pos + 500, end), text.rfind(".", pos + 500, end))
            if boundary > pos + 500:
                end = boundary + 1
        piece = text[pos:end].strip()
        if piece:
            out.append({"page": int(page), "seq": seq, "heading": heading or "", "text": piece})
            seq += 1
        if end >= len(text):
            break
        pos = max(pos + 1, end - TEXT_OVERLAP_CHARS)
    return out


def _text_chunks(text: str, kind: str) -> list[dict]:
    """Keep the numeric reader cursor separate from the human source label."""
    rows = _chunks(text)
    for number, row in enumerate(rows, start=1):
        row.update(page=number, seq=0, heading=f"文本片段 {number}（{kind} 无固定页码）")
    return rows


def _parse_docx(path: Path, *, ocr: _OCR | None = None) -> list[dict]:
    from docx import Document
    from docx.text.paragraph import Paragraph

    doc = Document(path)
    parts = []
    for block in doc.iter_inner_content():
        if isinstance(block, Paragraph):
            value = block.text.strip()
            if value:
                parts.append(value)
            if ocr:
                # Embedded media only. Never fetch linked images or external URLs.
                for rid in block._p.xpath(".//a:blip/@r:embed"):
                    try:
                        text = ocr.blob(doc.part.related_parts[rid].blob)
                    except (KeyError, ValueError):
                        ocr.incomplete = True
                        continue
                    if text:
                        parts.append(text)
        else:
            for row in block.rows:
                vals = [cell.text.strip().replace("\n", " / ") for cell in row.cells]
                value = " | ".join(v for v in vals if v)
                if value:
                    parts.append(value)
    return _text_chunks("\n".join(parts), "DOCX")


def _slide_shapes(shapes):
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from _slide_shapes(shape.shapes)
        else:
            yield shape


def _parse_pptx(path: Path, *, ocr_images: bool = True, ocr: _OCR | None = None) -> list[dict]:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    rows = []
    ocr = ocr or _OCR(ocr_images)
    pres = Presentation(path)
    for slide_no, slide in enumerate(pres.slides, start=1):
        parts, pictures = [], []
        for shape in _slide_shapes(slide.shapes):
            if getattr(shape, "has_text_frame", False) and shape.text.strip():
                parts.append(shape.text.strip())
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    vals = [cell.text.strip() for cell in row.cells]
                    if any(vals):
                        parts.append(" | ".join(vals))
            if getattr(shape, "has_chart", False):
                try:
                    chart = shape.chart
                    chart_text = ["图表"]
                    if chart.has_title:
                        chart_text.append(chart.chart_title.text_frame.text)
                    if chart.plots:
                        categories = []
                        for index, item in enumerate(chart.plots[0].categories):
                            if index >= 5000:
                                ocr.incomplete = True
                                break
                            categories.append(str(item.label))
                        if categories:
                            chart_text.append("类别：" + "、".join(categories))
                    for index, series in enumerate(chart.series):
                        if index >= 50:
                            ocr.incomplete = True
                            break
                        values = list(series.values)[:5000]
                        chart_text.append(str(series.name) + "：" +
                                          "、".join(str(value) for value in values))
                    parts.append("\n".join(chart_text))
                except Exception:
                    # Keep other slide text/indexing usable when a chart is malformed.
                    ocr.incomplete = True
            if shape.shape_type == MSO_SHAPE_TYPE.PICTURE:
                pictures.append(shape)
        text = "\n".join(parts)
        sparse = len(re.sub(r"\s", "", text)) < OCR_MIN_CHARS
        for picture in pictures:
            # Ignore small decorative logos on slides with a substantial text layer.
            if not sparse and picture.width * picture.height < pres.slide_width * pres.slide_height / 5:
                continue
            if not ocr_images:
                ocr.incomplete = True
                continue
            try:
                text = _merge_ocr(text, ocr.blob(picture.image.blob))
            except Exception:
                ocr.incomplete = True
        rows.extend(_chunks(text, heading=f"第{slide_no}张幻灯片", page=slide_no))
    return rows


def _parse_xlsx(path: Path, *, ocr: _OCR | None = None) -> list[dict]:
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True, data_only=True)
    rows = []
    try:
        for page_no, sheet in enumerate(book.worksheets, start=1):
            if (sheet.max_row or 0) * (sheet.max_column or 0) > 2_000_000:
                raise ValueError("工作表超过 200 万单元格")
            vals = []
            for row in sheet.iter_rows(values_only=True):
                cells = [str(x).strip() for x in row if x is not None and str(x).strip()]
                if cells:
                    vals.append(" | ".join(cells))
            rows.extend(_chunks("\n".join(vals), heading="工作表 " + sheet.title, page=page_no))
    finally:
        book.close()
    if ocr:
        try:
            with zipfile.ZipFile(path) as archive:
                media = [name for name in archive.namelist()
                         if name.lower().startswith("xl/media/") and not name.endswith("/")]
                for name in media:
                    info = archive.getinfo(name)
                    if info.file_size > _OCR_MAX_IMAGE_BYTES:
                        ocr.incomplete = True
                        continue
                    text = ocr.blob(archive.read(name))
                    if text:
                        rows.extend(_chunks(text, heading="嵌入图片 OCR（工作表位置未标定）",
                                            page=len(rows) + 1))
        except Exception:
            # A broken embedded drawing must not discard table values.
            ocr.incomplete = True
    return rows


def _parse_xls(path: Path) -> list[dict]:
    import xlrd

    book = xlrd.open_workbook(path, on_demand=True)
    rows = []
    try:
        for page_no, sheet in enumerate(book.sheets(), start=1):
            if sheet.nrows * sheet.ncols > 2_000_000:
                raise ValueError("工作表超过 200 万单元格")
            vals = []
            for row_no in range(sheet.nrows):
                cells = [str(x).strip() for x in sheet.row_values(row_no) if str(x).strip()]
                if cells:
                    vals.append(" | ".join(cells))
            rows.extend(_chunks("\n".join(vals), heading="工作表 " + sheet.name, page=page_no))
    finally:
        book.release_resources()
    return rows


def _parse_image(path: Path) -> list[dict]:
    if path.stat().st_size > _OCR_MAX_IMAGE_BYTES:
        raise ValueError("图片超过 32 MiB")
    image = _image_array(path)
    text = _OCR(True).read(lambda: image)
    return _text_chunks(text, "图片 OCR") if text else []


def extract_chunks(path: os.PathLike[str] | str, kind: str = "", *,
                   ocr_images: bool = True) -> tuple[list[dict], str]:
    p = Path(path)
    ext = p.suffix.lower()
    if ext in (".docx", ".pptx", ".pptm", ".xlsx"):
        with zipfile.ZipFile(p) as z:
            if len(z.filelist) > 25_000 or sum(f.file_size for f in z.filelist) > 512 * 1024 * 1024:
                raise ValueError("Office 文件解压后超出限制")
    if ext == ".pdf":
        rows, partial_image = _pdf_pages(p, ocr_images=ocr_images)
        return rows, "partial_image" if partial_image else "image_only" if not rows else "ok"
    if ext in (".docx", ".pptx", ".pptm"):
        ocr = _OCR(ocr_images)
        rows = (_parse_docx(p, ocr=ocr) if ext == ".docx" else
                _parse_pptx(p, ocr_images=ocr_images, ocr=ocr))
        return rows, "image_only" if not rows else "partial_image" if ocr.incomplete else "ok"
    if ext in (".xls", ".xlsx"):
        ocr = _OCR(ocr_images) if ext == ".xlsx" else None
        rows = _parse_xlsx(p, ocr=ocr) if ext == ".xlsx" else _parse_xls(p)
        return rows, "failed" if not rows else "partial_image" if ocr and ocr.incomplete else "ok"
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"):
        rows = _parse_image(p) if ocr_images else []
        return rows, "ok" if rows else "image_only"
    if ext in (".txt", ".md", ".csv", ".log", ".json"):
        if p.stat().st_size > _MAX_TEXT_BYTES:
            raise ValueError("纯文本超过 16 MiB")
        try:
            text = p.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            text = p.read_text(encoding="gb18030", errors="replace")
        rows = _text_chunks(text, ext[1:].upper())
        return rows, "ok" if rows else "failed"
    return [], "skipped"


def index_asset(db, asset, rebuild: bool = True) -> tuple[int, str]:
    asset = dict(asset)
    asset_id = int(asset["id"])
    base = Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).parent
    path = Path(asset.get("path") or (base / "assets-lib" / asset["filename"]))
    if not path.is_file():
        db.execute("UPDATE asset SET index_status='failed' WHERE id=?", (asset_id,))
        return 0, "索引构建失败，原始文件不存在"
    try:
        rows, status = extract_chunks(path, asset.get("kind", ""),
                                      ocr_images=asset.get("ocr_images", True))
        if not rows:
            if db.execute("SELECT 1 FROM chunk WHERE asset_id=? LIMIT 1", (asset_id,)).fetchone():
                db.execute("UPDATE asset SET index_status='failed' WHERE id=?", (asset_id,))
                return 0, "索引构建失败，未提取到正文，已保留旧索引"
            db.execute("UPDATE asset SET index_status=?,page_count=0 WHERE id=?", (status, asset_id))
            return 0, "索引构建失败，未提取到可检索正文（%s）" % status
        page_count = max((r["page"] for r in rows), default=0)
        # A caller (such as the sync worker) may own a larger transaction.
        # Commit only this savepoint and never commit or roll back its changes.
        db.execute("SAVEPOINT za_reindex")
        try:
            if rebuild:
                db.execute("DELETE FROM chunk_term WHERE chunk_id IN (SELECT id FROM chunk WHERE asset_id=?)",
                           (asset_id,))
                db.execute("DELETE FROM chunk WHERE asset_id=?", (asset_id,))
            for row in rows:
                cur = db.execute(
                    "INSERT INTO chunk(asset_id,page,seq,heading,text,chars) VALUES(?,?,?,?,?,?)",
                    (asset_id, row["page"], row["seq"], row["heading"], row["text"], len(row["text"])))
                cid = cur.lastrowid
                terms = sorted(_terms(row["text"]))
                db.executemany("INSERT OR IGNORE INTO chunk_term(term,chunk_id) VALUES(?,?)",
                               [(term, cid) for term in terms])
            db.execute("UPDATE asset SET index_status=?,page_count=?,indexed_at=strftime('%s','now') WHERE id=?",
                       (status, page_count, asset_id))
            # 同步预聚合词频表，检索无需再对 chunk_term 全表 GROUP BY（失败不影响索引结果）
            try:
                db.execute("CREATE TABLE IF NOT EXISTS term_df "
                           "(term TEXT PRIMARY KEY, df INTEGER NOT NULL) WITHOUT ROWID")
                db.execute("DELETE FROM term_df")
                db.execute("INSERT INTO term_df(term,df) SELECT term, COUNT(*) FROM chunk_term GROUP BY term")
            except Exception as exc:
                print("[build_index] term_df refresh skipped: %s" % exc)
        except Exception:
            db.execute("ROLLBACK TO za_reindex")
            raise
        finally:
            db.execute("RELEASE za_reindex")
        if status == "partial_image":
            return len(rows), "已索引可读取的正文，部分图片未识别（partial_image）"
        return len(rows), "索引完成（%s）" % status
    except Exception as exc:
        db.execute("UPDATE asset SET index_status='failed' WHERE id=?", (asset_id,))
        return 0, "索引构建失败：%s" % type(exc).__name__


def file_sha256(path: os.PathLike[str] | str) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()
