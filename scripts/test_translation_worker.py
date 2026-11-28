"""Exercise offline worker language gating without downloading a model."""
import importlib.util
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
path = Path(__file__).resolve().parents[1] / "src-tauri/src/podcast_subtitles/translate_worker.py"
spec = importlib.util.spec_from_file_location("translate_worker", path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class TranslationWorkerTests(unittest.TestCase):
    def test_language_guard_matches_frontend(self):
        for text, expected in [
            ("Hello world", True), ("Welcome to our 中文 podcast", True),
            ("这里是简体识别结果", False), ("中文里夹杂English词汇不算", False),
            ("これはEnglishの話です", False), ("안녕하세요", False),
            ("Привет world", False), ("", False), ("123 !?", False),
        ]:
            with self.subTest(text=text):
                self.assertEqual(worker.needs_translation(text), expected)

    def test_long_paragraph_keeps_all_tokens(self):
        class Tokenizer:
            def encode(self, text, out_type):
                return text.split()
        text = " ".join("word" + str(i) for i in range(501))
        groups = worker.pieces(text, Tokenizer())
        self.assertTrue(all(len(group) <= 160 for group in groups))
        self.assertEqual([token for group in groups for token in group], text.split())


if __name__ == "__main__":
    unittest.main()
