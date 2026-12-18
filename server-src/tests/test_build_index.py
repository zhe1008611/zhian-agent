import io
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_index


class BuildIndexTests(unittest.TestCase):
    def test_chunks_split_and_keep_unique_sequences_per_page(self):
        text = ("网络空间安全机制说明。" * 190) + "\n" + ("数字签名验证过程。" * 190)
        chunks = build_index._chunks(text, heading="第1页", page=7)
        self.assertGreater(len(chunks), 2)
        self.assertEqual({7}, {item["page"] for item in chunks})
        self.assertEqual(list(range(len(chunks))), [item["seq"] for item in chunks])
        self.assertTrue(all(item["text"] for item in chunks))

    def test_utf8_bom_text_extracts_chinese_search_terms(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "材料.txt"
            path.write_text("\ufeff数字签名验证消息完整性。\r\n", encoding="utf-8")
            chunks, status = build_index.extract_chunks(path)
        self.assertEqual("ok", status)
        self.assertIn("数字签名", chunks[0]["text"])
        self.assertIn("数字", build_index._terms(chunks[0]["text"]))

    def test_docx_pages_have_unique_chunk_keys(self):
        from docx import Document

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "课程资料.docx"
            doc = Document()
            for i in range(90):
                doc.add_paragraph(f"第{i}段网络空间安全知识及其适用条件。")
            doc.save(path)
            chunks, status = build_index.extract_chunks(path)
        self.assertEqual("ok", status)
        self.assertEqual(len(chunks), len({(c["page"], c["seq"]) for c in chunks}))
        self.assertGreater(len({c["page"] for c in chunks}), 1)
        self.assertTrue(all("无固定页码" in c["heading"] for c in chunks))

    def test_pdf_keeps_page_numbers(self):
        import pymupdf

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "材料.pdf"
            doc = pymupdf.open()
            for value in ("数字签名的第一面课程讲解内容，含有足够的可检索正文信息。",
                          "数字签名的第二面验证条件，含有足够的可检索正文信息。"):
                page = doc.new_page()
                page.insert_text((72, 72), value)
            doc.save(path)
            doc.close()
            chunks, status = build_index.extract_chunks(path)
        self.assertEqual("ok", status)
        self.assertEqual([1, 2], [chunk["page"] for chunk in chunks])

    def test_image_ocr_is_lazy_and_reports_empty_image(self):
        from PIL import Image

        class FakeOCR:
            def __call__(self, _image):
                return ([[[0, 0, 10, 10], "身份认证与授权边界", 0.99]], None)

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "流程图.png"
            Image.new("RGB", (16, 16), "white").save(path)
            with patch.object(build_index, "_ocr_engine", return_value=FakeOCR()):
                chunks, status = build_index.extract_chunks(path)
        self.assertEqual("ok", status)
        self.assertIn("身份认证", chunks[0]["text"])

    @staticmethod
    def png(color="white"):
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (480, 320), color).save(buffer, format="PNG")
        return buffer.getvalue()

    def test_scanned_pdf_recovers_native_text_and_ocr_budgets(self):
        import pymupdf
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "讲稿.pdf"
            with pymupdf.open() as pdf:
                for i in range(3):
                    page = pdf.new_page(width=2500, height=800)
                    page.insert_text((72, 72), f"native {i}")
                    page.insert_image(pymupdf.Rect(100, 100, 400, 400), stream=self.png())
                pdf.save(path)
            with patch.object(build_index, "_ocr_engine") as factory:
                factory.return_value.side_effect = [
                    RuntimeError("single page failed"),
                    ([[None, "图片文字", 0.99]], None)]
                with patch.dict(os.environ, {"ZA_KB_OCR_IMAGES_PER_DOC": "2"}):
                    rows, status = build_index.extract_chunks(path)
                self.assertEqual(status, "partial_image")
                self.assertEqual(2, factory.return_value.call_count)
                self.assertLessEqual(max(factory.return_value.call_args.args[0].shape), 1537)
                self.assertEqual([1, 2, 3], [r["page"] for r in rows])
                self.assertIn("native 1", rows[1]["text"])
                self.assertIn("图片文字", rows[1]["text"])
            with patch.object(build_index, "_ocr_engine") as factory:
                rows, status = build_index.extract_chunks(path, ocr_images=False)
                self.assertEqual("partial_image", status)
                self.assertEqual(3, len(rows))
                factory.assert_not_called()

    def test_docx_preserves_paragraph_table_and_image_order(self):
        from docx import Document

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "图文.docx"
            doc = Document()
            doc.add_paragraph("开头")
            doc.add_table(rows=1, cols=1).cell(0, 0).text = "表格"
            doc.add_picture(io.BytesIO(self.png()))
            doc.add_paragraph("结尾")
            doc.save(path)
            with patch.object(build_index, "_ocr_engine") as factory:
                factory.return_value.return_value = ([[None, "图中内容", 0.95]], None)
                rows, status = build_index.extract_chunks(path)
            self.assertEqual("ok", status)
            self.assertIn("无固定页码", rows[0]["heading"])
            self.assertEqual("开头\n表格\n图中内容\n结尾", rows[0]["text"])

    def test_pptx_indexes_grouped_shapes_and_deduplicates_picture_ocr(self):
        from pptx import Presentation
        from pptx.util import Inches

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "图文.pptx"
            source = Presentation()
            for idx in range(2):
                slide = source.slides.add_slide(source.slide_layouts[6])
                group = slide.shapes.add_group_shape()
                group.shapes.add_textbox(0, 0, Inches(2), Inches(1)).text = f"课程标题 {idx}"
                group.shapes.add_picture(io.BytesIO(self.png()), 0, Inches(2))
            source.save(path)
            with patch.object(build_index, "_ocr_engine") as factory:
                factory.return_value.return_value = ([[None, "图片文字", 0.95]], None)
                rows, status = build_index.extract_chunks(path)
                self.assertEqual("ok", status)
                factory.return_value.assert_called_once()
                self.assertEqual([1, 2], [r["page"] for r in rows])
                self.assertTrue(all("图片文字" in r["text"] for r in rows))
                self.assertIn("课程标题 1", rows[1]["text"])
            rows, status = build_index.extract_chunks(path, ocr_images=False)
            self.assertEqual("partial_image", status)
            self.assertIn("课程标题 0", rows[0]["text"])

    def test_pptx_indexes_chart_labels_and_values(self):
        from pptx import Presentation
        from pptx.chart.data import CategoryChartData
        from pptx.enum.chart import XL_CHART_TYPE
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "统计.pptx"
            book = Presentation()
            slide = book.slides.add_slide(book.slide_layouts[6])
            data = CategoryChartData()
            data.categories = ["低", "中", "高"]
            data.add_series("风险数量", [1, 2, 3])
            slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, 0, 0,
                                   Inches(5), Inches(3), data)
            book.save(path)
            rows, status = build_index.extract_chunks(path, ocr_images=False)
        self.assertEqual("ok", status)
        self.assertIn("风险数量", rows[0]["text"])
        self.assertIn("类别", rows[0]["text"])
        self.assertIn("高", rows[0]["text"])
        self.assertIn("3.0", rows[0]["text"])

    def test_xlsx_uses_worksheet_labels_and_distinct_sheet_cursors(self):
        from openpyxl import Workbook
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "表格.xlsx"
            book = Workbook()
            book.active.title = "学习材料"
            book.active["A1"] = "第一章"
            book.create_sheet("复习材料")["A1"] = "第二章"
            book.save(path)
            book.close()
            rows, status = build_index.extract_chunks(path)
            self.assertEqual("ok", status)
            self.assertEqual(["工作表 学习材料", "工作表 复习材料"], [r["heading"] for r in rows])
            self.assertEqual([1, 2], [r["page"] for r in rows])

    def test_xlsx_embedded_image_is_ocrd_and_position_is_qualified(self):
        from openpyxl import Workbook
        from openpyxl.drawing.image import Image as XLImage
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "图表.xlsx"
            image_path = Path(tmp) / "图.png"
            image_path.write_bytes(self.png())
            book = Workbook()
            sheet = book.active
            sheet.title = "拓扑"
            sheet["A1"] = "网段规划"
            sheet.add_image(XLImage(str(image_path)), "B2")
            book.save(path)
            book.close()
            with patch.object(build_index, "_ocr_engine") as factory:
                factory.return_value.return_value = ([[None, "管理区接入层", 0.99]], None)
                rows, status = build_index.extract_chunks(path)
        self.assertEqual("ok", status)
        image_row = next(row for row in rows if "管理区接入层" in row["text"])
        self.assertIn("工作表位置未标定", image_row["heading"])

    def test_blank_image_and_disabled_ocr_are_not_indexed(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "图.png"
            path.write_bytes(self.png())
            with patch.object(build_index, "_ocr_engine") as factory:
                factory.return_value.return_value = (None, None)
                self.assertEqual(([], "image_only"), build_index.extract_chunks(path))
                self.assertEqual(([], "image_only"), build_index.extract_chunks(path, ocr_images=False))
                factory.return_value.assert_called_once()

    def test_rebuild_indexes_and_references_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "教材.txt").write_text("密码学包含加密与数字签名。", encoding="utf-8")
            conn = sqlite3.connect(":memory:")
            conn.row_factory = sqlite3.Row
            conn.executescript("""
                CREATE TABLE asset(id INTEGER PRIMARY KEY, filename TEXT, kind TEXT,
                                   index_status TEXT, page_count INTEGER, indexed_at INTEGER);
                CREATE TABLE chunk(id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id INTEGER,
                                   page INTEGER, seq INTEGER, heading TEXT, text TEXT, chars INTEGER,
                                   UNIQUE(asset_id,page,seq));
                CREATE TABLE chunk_term(term TEXT, chunk_id INTEGER, PRIMARY KEY(term,chunk_id));
            """)
            conn.execute("INSERT INTO asset(id,filename,kind) VALUES(1,'教材.txt','txt')")
            row = {"id": 1, "filename": "教材.txt", "kind": "txt", "path": str(root / "教材.txt")}
            count, note = build_index.index_asset(conn, row)
            self.assertGreater(count, 0)
            self.assertIn("ok", note)
            self.assertEqual(1, conn.execute("SELECT page_count FROM asset WHERE id=1").fetchone()[0])
            self.assertGreater(conn.execute("SELECT count(*) FROM chunk_term").fetchone()[0], 0)
            self.assertEqual(1, conn.execute("SELECT count(*) FROM chunk").fetchone()[0])
            self.assertTrue(conn.in_transaction)
            conn.commit()
            (root / "教材.txt").write_text(" \n \n ", encoding="utf-8")
            self.assertEqual(0, build_index.index_asset(conn, row)[0])
            self.assertEqual(1, conn.execute("SELECT count(*) FROM chunk").fetchone()[0])
            (root / "教材.txt").write_text("新正文", encoding="utf-8")
            with patch.object(build_index, "_terms", side_effect=ValueError("test rollback")):
                self.assertEqual(0, build_index.index_asset(conn, row)[0])
            self.assertIn("密码学", conn.execute("SELECT text FROM chunk").fetchone()[0])
            self.assertGreater(conn.execute("SELECT count(*) FROM chunk_term").fetchone()[0], 0)
            conn.close()

    def test_corrupt_pdf_keeps_previous_index_on_rebuild_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "bad.pdf"
            path.write_bytes(b"not a pdf")
            conn = sqlite3.connect(":memory:")
            conn.row_factory = sqlite3.Row
            conn.executescript("""
                CREATE TABLE asset(id INTEGER PRIMARY KEY, filename TEXT, kind TEXT,
                                   index_status TEXT, page_count INTEGER, indexed_at INTEGER);
                CREATE TABLE chunk(id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id INTEGER,
                                   page INTEGER, seq INTEGER, heading TEXT, text TEXT, chars INTEGER,
                                   UNIQUE(asset_id,page,seq));
                CREATE TABLE chunk_term(term TEXT, chunk_id INTEGER, PRIMARY KEY(term,chunk_id));
            """)
            conn.execute("INSERT INTO asset(id,filename,kind,index_status) VALUES(1,'bad.pdf','pdf','ok')")
            conn.execute("INSERT INTO chunk(asset_id,page,seq,text,chars) VALUES(1,1,0,'旧索引',3)")
            count, note = build_index.index_asset(conn, {"id": 1, "filename": "bad.pdf",
                "kind": "pdf", "path": str(path)}, rebuild=True)
            self.assertEqual(0, count)
            self.assertIn("索引构建失败", note)
            self.assertEqual(1, conn.execute("SELECT count(*) FROM chunk").fetchone()[0])
            self.assertEqual("failed", conn.execute("SELECT index_status FROM asset WHERE id=1").fetchone()[0])
            conn.close()


if __name__ == "__main__":
    unittest.main()
