"""Round trips on source text only. Never import or execute the user's module."""
import ast
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/flow"))
import access_writer
from access_reader import analyze_access


def require(ok, stmt, message):
    if not ok:
        raise ValueError(f"{stmt.lineno}. {message}")


access_writer.require = require


def patch(text, reads=None, writes=None, router=False):
    def callback(source):
        fn = ast.parse(source).body[0]
        if isinstance(fn, ast.Assign):
            return fn.value
        if fn.name == "configure":
            return fn.body[0]
        return fn

    fn = callback(text)
    result = analyze_access(fn, router)
    before = {name: result[name] for name in ("reads", "writes")}
    after = {"reads": result["reads"] if reads is None else reads,
             "writes": result["writes"] if writes is None else writes}
    buf = text.encode()
    offsets = [0]
    for line in buf.splitlines(True):
        offsets.append(offsets[-1] + len(line))

    def span(node):
        return offsets[node.lineno-1]+node.col_offset, offsets[node.end_lineno-1]+node.end_col_offset

    def segment(node):
        a, b = span(node)
        return buf[a:b].decode()

    fields = {k: {"type": kind} for k, kind in (
        ("text", "str"), ("answer", "str"), ("score", "int"), ("count", "int"),
        ("done", "bool"), ("total", "float"), ("history", "list[str]"),
        ("events", "list[AnyMessage]"), ("amounts", "dict[str, int]"))}
    changes = access_writer.patch_function(fn, result, before, after, fields, span, segment,
                                           "\r\n" if "\r\n" in text else "\n")
    previous = len(buf)
    for a, b, value in sorted(changes, reverse=True):
        assert 0 <= a <= b <= previous, changes
        previous = a
        buf = buf[:a] + value.encode() + buf[b:]
    final = analyze_access(callback(buf.decode()), router)
    for name in after:
        assert set(final[name]) == set(after[name]), (buf, final, after)
    return buf.decode()


class Writer(unittest.TestCase):
    def test_exact_key_substitution(self):
        source = """async def normalize(data):
    doc = 'question'  # привет question
    if 'question' in data:
        return {"text": data.get("question", "")}
    return dict(text=data['question'])
"""
        expected = source.replace("'question' in", "'answer' in").replace(
            'get("question"', 'get("answer"').replace("['question']", "['answer']").replace("text", "answer")
        self.assertEqual(patch(source, ["answer"], ["answer"]), expected)

    def test_update_alias_and_shared_site(self):
        code = """def revise(state):
    alias = state
    alias['score'] += 1
    return {"score": alias['score']}
"""
        self.assertEqual(patch(code, ["count"], ["count"]), code.replace("score", "count"))
        with self.assertRaisesRegex(ValueError, "одном выражении"):
            patch(code, ["count"])

    def test_routing(self):
        source = "move = lambda s: 'yes' if s['question'] else 'no'"
        self.assertEqual(patch(source, ["text"], router=True), source.replace("question", "text"))
        with self.assertRaisesRegex(ValueError, "lambda"):
            patch(source, ["question", "count"], router=True)
        source = "def move(s): return 'ok'"
        self.assertIn('s.get("count")', patch(source, ["count"], router=True))

    def test_add_and_remove(self):
        source = """def a(s):
    '''привет'''
    # сохраняется в исходнике
    return {"text": f"{s['question']}: ok"}
""".replace("\n", "\r\n")
        changed = patch(source, ["question", "count"], ["text", "score"])
        self.assertIn('s.get("count")  # State · чтение\r\n    return', changed)
        self.assertIn('", "score": 1}', changed)
        self.assertEqual(patch(changed, ["question"], ["text"]), source)

    def test_placeholders(self):
        source = "def start(s): return {}"
        changed = patch(source, ["question", "score"],
                        ["score", "history", "done", "text", "total", "amounts", "events"])
        self.assertTrue(changed.startswith('def start(s):\n    s.get("question")'))
        self.assertIn('{"score": 1, "history": [], "done": True, "text": "…", '
                      '"total": 1.0, "amounts": {}, "events": []}', changed)
        self.assertEqual(patch(changed, [], []), "def start(s):\n    return {}")

    def test_local_definition_and_lambda(self):
        code = "def configure(graph, step):\n    def go(s): return {}\n    graph.add_node(go)"
        changed = patch(code, ["question"], ["text"])
        self.assertIn('def go(s):\n        s.get("question")', changed)
        self.assertIn('\n        return {"text": "…"}\n    graph.add_node(go)', changed)
        code = '''entry = lambda s: {"text": "запятая, скобка}",}'''
        self.assertEqual(patch(patch(code, writes=["text", "score"]), writes=["text"]), code)

    def test_edited_marker_and_handwritten_get_survive(self):
        source = 'def f(state):\n    state.get("text")  # сохранить\n    return {}'
        with self.assertRaisesRegex(ValueError, "Чтение используется"):
            patch(source, reads=[])
        changed = patch(source, reads=["count", "text"])
        self.assertEqual(patch(changed, reads=["text"]), source)
        with self.assertRaisesRegex(ValueError, "Чтение используется"):
            patch(changed.replace("· чтение", "· чтение и комментарий"), reads=["text"])

    def test_multiline_dictionary(self):
        text = """def render(state):
    return {
        "text": ("материал", state.get('answer')),  # note, }
        "score": (1)  # note2
    }
"""
        changed = patch(text, writes=["text", "score", "done"])
        self.assertIn('"score": (1),  # note2\n        "done": True,', changed)
        removed = patch(changed, writes=["text"])
        self.assertIn('("материал", state.get(\'answer\')),  # note, }', removed)
        self.assertIn("# note2", removed)
        self.assertNotIn('"score"', removed)
        self.assertNotIn('"done"', removed)

    def test_complex_expression_refused(self):
        for source, reads, writes in [
                ('def go(s): return {"text": s.get("score")}', [], ["text"]),
                ('def go(s): return {"text": invoke()}', [], []),
                ('def go(s): return {"text": s["a" "b"]}', ["text"], ["text"]),
                ('def go(s): return helper(s)', ["score"], []),
                ('def go(s):\n    if s.get("text"): return {}\n    return {}', ["text"], ["score"]),
                ('def go(s):\n    data = {"text": "x"}\n    return data', [], ["text", "score"])]:
            with self.subTest(source=source), self.assertRaises(ValueError):
                patch(source, reads, writes)


if __name__ == "__main__":
    unittest.main()
