import io
import json
import unittest
from unittest.mock import patch

import save


class SaveTests(unittest.TestCase):
    def test_write_protocol(self):
        notebook = {"name": "navi", "id": "book-id", "closed": False}
        doc_id = "20261206170000-abcdef1"
        report = "# 报告\r\n\n正文\n"
        calls = []

        def respond(req, timeout):
            self.assertEqual(req.get_method(), "POST")
            self.assertEqual(req.get_header("Authorization"), "token test-only")
            calls.append((req.full_url, json.loads(req.data)))
            data = {"notebooks": [notebook]} if len(calls) == 1 else doc_id
            return io.BytesIO(json.dumps({"code": 0, "data": data}).encode())

        with patch.dict("os.environ", SIYUAN_URL="https://notes.invalid/", SIYUAN_TOKEN="test-only"), patch.object(save, "build_opener") as op:
            op.return_value.open.side_effect = respond
            self.assertEqual(save.save("navi", "/daily/test", report), f"siyuan://blocks/{doc_id}")
        self.assertEqual(calls, [
            ("https://notes.invalid/api/notebook/lsNotebooks", {}),
            ("https://notes.invalid/api/filetree/createDocWithMd", {"notebook": "book-id", "path": "/daily/test", "markdown": report}),
        ])

    def test_missing_closed_or_ambiguous_notebook_never_writes(self):
        book = {"name": "navi", "id": "123"}
        for books in ([], [{**book, "closed": True}], [book, book]):
            with self.subTest(books=books), patch.object(save, "api", return_value={"notebooks": books}) as api:
                with self.assertRaises(ValueError):
                    save.save("navi", "/report", "content")
                api.assert_called_once_with("/api/notebook/lsNotebooks", {})

    def test_invalid_input_never_contacts_api(self):
        for path, md in (("/", "report"), ("/daily/../name", "report"), ("/report", " \n")):
            with self.subTest(path=path), patch.object(save, "api") as api:
                with self.assertRaises(ValueError):
                    save.save("navi", path, md)
                api.assert_not_called()

    def test_api_error_does_not_echo_response_or_fake_success(self):
        for raw in (b'{"code":-1,"msg":"private"}', b'<html>private</html>'):
            with self.subTest(raw=raw), patch.object(save, "build_opener") as op:
                op.return_value.open.return_value = io.BytesIO(raw)
                with self.assertRaises(ValueError) as err:
                    save.save("navi", "/report", "data")
                self.assertNotIn("private", str(err.exception))
                self.assertEqual(op.return_value.open.call_count, 1)

    def test_write_without_document_id_is_not_success_or_retried(self):
        with patch.object(save, "api", side_effect=[{"notebooks": [{"name": "navi", "id": "book"}]}, None]) as api:
            with self.assertRaisesRegex(ValueError, "文档 ID"):
                save.save("navi", "/report", "data")
            self.assertEqual(api.call_count, 2)


if __name__ == "__main__":
    unittest.main()
