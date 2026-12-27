"""KB_TEST_BUILDER enables tests with an isolated, real PostgreSQL + pgvector."""
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "lab"), str(ROOT / "templates/application")]
from knowledge_base import KnowledgeBase, KnowledgeError, _selection, _vector, _version
from rag_runtime import chunk_metadata


DOCS = [
    {"name": "Покупки.md", "text": "Возврат товара в течение двух недель.\n\nОплата банковской картой."},
    {"name": "Контакты.txt", "text": "Телефон магазина."},
]


class KnowledgeTests(unittest.TestCase):
    def test_digest_depends_on_splitter_and_model(self):
        chunks = chunk_metadata(DOCS)
        version = _version("store", DOCS, chunks, "model", 3)
        self.assertEqual(version, _version("store", DOCS, chunks, "model", 3))
        self.assertNotEqual(version, _version("store", DOCS, chunks[::-1], "model", 3))
        self.assertNotEqual(version, _version("store", DOCS, chunks, "other", 3))
        self.assertNotEqual(version, _version("store", DOCS, chunks, "model", 4))

    def test_vector_sanity(self):
        self.assertEqual(json.loads(_vector([3, 4], 2)), [.6, .8])
        for bad in ([math.nan, 1], [1, math.inf], [0, 0], ["text", 2], [1]):
            with self.assertRaises(KnowledgeError):
                _vector(bad, 2)

    def test_context_limit_and_explanations_do_not_emit_excluded_texts(self):
        rows = [dict(chunk_id=f"c{i}", score=.95, text="x"*900) for i in range(5)]
        rows.append(dict(chunk_id="c5", score=-.2, text="secret"))
        found = _selection(rows, "v", 8, .2)
        self.assertEqual(found["context_ids"], ["c0", "c1", "c2", "c3"])
        self.assertEqual(["budget", "threshold"], [row["reason"] for row in found["excluded"]])
        self.assertNotIn("secret", json.dumps(found))
        self.assertEqual(_selection(rows, "v", 1, .2)["excluded"][0]["reason"], "limit")

    def test_reject_bad_inputs_before_db_or_model_access(self):
        kb = KnowledgeBase(None, "workspace", "model", 3, None, chunk_metadata)
        for q, k, threshold in (("", 1, .1), ("x", 9, .1), ("q", True, .5),
                                ("q", 3, math.nan), ("q", 1, 1.01)):
            with self.assertRaises(KnowledgeError):
                kb.search("v", q, k, threshold)
        with self.assertRaises(ValueError):
            kb.stage("test", [{"name": "a.md", "text": ""}])
        with self.assertRaises(ValueError):
            kb.stage("", DOCS)


@unittest.skipUnless(os.environ.get("KB_TEST_BUILDER"), "Set KB_TEST_BUILDER to run private PostgreSQL tests")
class PgvectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="lgb-kb-")
        cls.addClassCleanup(temp.cleanup)
        base = Path(temp.name)
        cls.root = base / "workspace"
        cls.root.mkdir()
        cls.env = dict(os.environ, XDG_STATE_HOME=str(base / "state"), AI_INFRA_ROOT=str(cls.root),
                       AI_INFRA_RESTRICT_ROOT="1")
        for key in ("AGENT_DATABASE_URL", "AI_INFRA_APPLICATION_DATABASE_URL"):
            cls.env.pop(key, None)
        cls.addClassCleanup(cls.manage, "--stop")
        cls.url = cls.manage("--ensure")["url"]

    @classmethod
    def manage(cls, operation):
        command = [os.environ["KB_TEST_BUILDER"], "application-postgres",
                   "--project", cls.root, operation]
        return json.loads(subprocess.check_output(command, env=cls.env, timeout=90))

    def setUp(self):
        self.workspace = str(self.root / self._testMethodName)
        self.calls = []
        self.kb = self.store()

    def store(self, model="fixture", workspace=None, embed=None):
        return KnowledgeBase(self.url, workspace or self.workspace, model, 3,
                             embed or self.embed, chunk_metadata)

    def embed(self, texts, *, query):
        # Orthogonal test vectors isolate SQL cosine scoring from neural quality.
        self.calls.append((texts, query))
        def direction(text):
            if text == "rare":
                return [-1, -1, -1]
            return [1, 0, 0] if text.startswith("Возврат") else [0, 1, 0] if text.startswith("Оплата") else [0, 0, 1]
        return [direction(text) for text in texts]

    def test_failed_batch_restart_and_workspace_isolation(self):
        version = self.kb.stage("example", DOCS)["index_version"]
        partial = self.kb.build(version, batch_size=1)
        self.assertEqual(partial["indexed_chunks"], 1)
        self.assertFalse(partial["current"])
        with self.assertRaises(KnowledgeError):
            self.kb.contents(version)
        with self.assertRaises(KnowledgeError):
            self.kb.search(version, "Оплата", 2, .5)
        broken = self.store(embed=lambda texts, query: [[0, 0, 0]] * len(texts))
        with self.assertRaises(KnowledgeError):
            broken.build(version)
        self.manage("--stop")
        self.manage("--ensure")
        self.assertEqual(self.kb.stage("example", DOCS), partial)
        ready = self.kb.build(version)
        self.assertTrue(ready["ready"] and ready["current"])
        self.assertEqual(self.kb.build(version), ready)
        self.assertEqual([len(texts) for texts, _ in self.calls], [1, 2])
        self.assertNotIn("Возврат товара", json.dumps(self.kb.list_collections(), ensure_ascii=False))
        self.assertEqual(self.kb.contents(version), dict(documents=DOCS, chunks=chunk_metadata(DOCS)))
        self.assertEqual(self.kb.passages(version, ["c3", "c1"])["chunks"],
                         [chunk_metadata(DOCS)[i] for i in [2, 0]])
        for invalid in [[], ["c1", "c1"], ["c4"], None]:
            with self.assertRaises(KnowledgeError):
                self.kb.passages(version, invalid)
        another = self.store(workspace=self.workspace + "-other")
        self.assertEqual(another.list_collections(), [])
        with self.assertRaises(KnowledgeError):
            another.contents(version)
        with self.assertRaises(KnowledgeError):
            another.search(version, "Оплата", 1, .3)

    def test_cosine_ranking_and_empty_route(self):
        version = self.kb.stage("cosine", DOCS)["index_version"]
        self.kb.build(version)
        result = self.kb.search(version, "Оплата", 1, .5)
        self.assertEqual(result["context_ids"], ["c2"])
        self.assertEqual(result["hits"][0]["line"], 3)
        self.assertAlmostEqual(result["hits"][0]["score"], 1.)
        self.assertTrue(self.calls[-1][1])
        self.assertEqual(self.kb.search(version, "rare", 2, .01)["status"], "empty")
        self.assertEqual(self.kb.search(version, "rare", 2, -1)["context_ids"], ["c1", "c2"])

    def test_version_publication_order_and_model_binding(self):
        first = self.kb.stage("manual", DOCS)["index_version"]
        self.kb.build(first)
        old = self.kb.stage("manual", DOCS[:1])["index_version"]
        new = self.kb.stage("manual", DOCS[1:])["index_version"]
        self.assertTrue(self.kb.list_collections()[-1]["current"])
        self.assertTrue(self.kb.build(new)["current"])
        self.assertFalse(self.kb.build(old)["current"])
        self.assertFalse(self.kb.stage("manual", DOCS)["current"])
        self.assertEqual(self.kb.contents(first)["documents"], DOCS)
        self.assertEqual(self.kb.contents(new)["documents"], DOCS[1:])
        changed = self.store(model="other")
        with self.assertRaises(KnowledgeError):
            changed.search(first, "Оплата", 2, .1)
        self.assertNotEqual(changed.stage("manual", DOCS)["index_version"], first)

    def test_duplicate_jobs_commit_each_batch_once(self):
        with ThreadPoolExecutor(4) as pool:
            jobs = list(pool.map(lambda _: self.kb.stage("dup", DOCS), range(4)))
        self.assertEqual(len(self.kb.list_collections()), 1)
        self.assertEqual(len({j["index_version"] for j in jobs}), 1)
        version = jobs[0]["index_version"]
        def overlapping(texts, *, query):
            self.assertEqual(self.kb.build(version)["indexed_chunks"], 0)
            return self.embed(texts, query=query)
        self.assertTrue(self.store(embed=overlapping).build(version)["ready"])
        self.assertEqual(len(self.calls), 1)


if __name__ == "__main__":
    unittest.main()
