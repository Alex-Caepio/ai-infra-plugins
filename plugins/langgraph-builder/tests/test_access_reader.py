"""The reader sees syntax only, including callbacks that cannot be imported."""
import ast
from pathlib import Path
import sys
import textwrap
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/flow"))
from access_reader import analyze_access


class AccessReaderTest(unittest.TestCase):
    def check(self, code, reads, writes, *, partial=False, router=False):
        fn = ast.parse(textwrap.dedent(code)).body[0]
        result = analyze_access(fn.value if isinstance(fn, ast.Expr) else fn, router)
        self.assertEqual(result["reads"], reads)
        self.assertEqual(result["writes"], writes)
        self.assertEqual(result["partial"], partial)
        return result

    def test_async_fields_in_source_order_and_repeat_sites(self):
        result = self.check("""
            async def enrich(data: State, /, config=None):
                raise RuntimeError("never execute")
                alias = data
                if 'name' not in alias:
                    return {"text": data.get("question", data.get('text'))}
                return {"text": f"{data['name']} {alias['question'].strip()}",
                        "profile": {"name": config['unrelated']}}
        """, ["name", "question", "text"], ["text", "profile"])
        self.assertEqual(result["param"], "data")
        self.assertEqual(len(result["read_sites"]["question"]), 2)
        self.assertEqual(len(result["write_sites"]["text"]), 2)
        self.assertEqual(len(result["returns"]), 2)

    def test_conditional_and_router_lambdas(self):
        self.check("""lambda s: {'text': s['input']} if s.get('ok') else {'pending': True}""",
                   ["input", "ok"], ["text", "pending"])
        self.check("""lambda x: 'yes' if x.get('n', 0) > 2 and 'b' in x else 'no'""",
                   ["n", "b"], [], router=True)
        self.check("""
            def choose(s):
                branch = "next" if s.get("ok") else "done"
                return branch
        """, ["ok"], [], router=True)

    def test_local_mutations_export_only_update_keys(self):
        result = self.check("""
            def run(s):
                cache = {'irrelevant': 1}
                cache.update(other=2)
                patch: dict = {"text": s['body']['value']}
                same = patch
                same['copy'] = cache
                patch.update({'n': 1}, flag=s.get('enabled', False))
                patch |= dict(score=2.0)
                return patch
        """, ["body", "enabled"], ["text", "copy", "n", "flag", "score"])
        self.assertEqual(len(result["returns"]), 1)
        self.assertIsInstance(result["write_sites"]["score"][0], ast.keyword)
        self.assertIsInstance(result["write_sites"]["flag"][0], ast.keyword)

    def test_branches_unpack_and_merge_dicts(self):
        self.check("""
            def run(state):
                if state['flag']:
                    delta = {'one': 1}
                else:
                    delta = dict(two=2)
                return {**delta, 'three': 3} | {"four": state.get("input")}
        """, ["flag", "input"], ["one", "two", "three", "four"])

    def test_state_mutations(self):
        result = self.check("""
            def run(state):
                s = state
                s['count'] += 1
                state['text'] = s['question']
                state.update(done=True, **{'extra': 1})
                s.setdefault("status", "running")
                return {}
        """, ["count", "question", "status"], ["count", "text", "done", "extra", "status"])
        self.assertEqual(result['read_sites']['count'], result['write_sites']['count'])

    def test_loops_and_ambiguous_aliases(self):
        self.check("""
            def batch(s):
                data = {}
                for item in s['items']:
                    if 'title' in s.keys():
                        data['last'] = item['name']
                return data if s['ready'] else None
        """, ["items", "title", "ready"], ["last"])
        self.check("""
            def select(s):
                source = s if s.get('ok') else fallback
                return {'text': source['query']}
        """, ["ok", "query"], ["text"], partial=True)
        self.check("""
            def reuse(s):
                out = {'count': s['n']}
                out['done'] = out['count'] > 0
                return {**out}
        """, ["n"], ["count", "done"], partial=True)

    def test_shadowing_and_unrelated_lookups(self):
        self.check("""
            def callback(state):
                def other(state):
                    return {'skip': state['skip']}
                f = lambda s: s.get("skip")
                # state["comment"]
                rows = [state['row'] for state in state['items']]
                tmp = {"old": rows}
                tmp = {"answer": state.get("question")}
                state = {"key": "value"}
                state["key"] = 2
                return tmp
        """, ["items", "question"], ["answer"])

    def test_incomplete_lookups_and_dictionary_escapes(self):
        self.check("""
            def callback(s):
                alias = s
                def inner():
                    return alias['input']
                return {'text': s['input'] + inner()}
        """, ["input"], ["text"], partial=True)
        self.check("lambda s: {'text': (lambda: s['input'])()}", [], ["text"], partial=True)
        for expression in ("s[k]", "s.get(k)", "s[f'k{n}']", "k in s", "helper(s)", "list(s.values())"):
            with self.subTest(expression=expression):
                self.check(f"lambda s: {{'known': s['first'], 'x': {expression}}}",
                           ["first"], ["known", "x"], partial=True)
        for expression in ("**s", "**helper()", "k: 1", "**{k: 1}"):
            with self.subTest(expression=expression):
                self.check(f"lambda s: {{'a': s.get('ok'), {expression}}}",
                           ["ok"], ["a"], partial=True)
        self.check("lambda: {}", [], [], partial=True)
        self.check("lambda s: s", [], [], partial=True)
        self.check("lambda s: build(s['question'])", ["question"], [], partial=True)


if __name__ == "__main__":
    unittest.main()
