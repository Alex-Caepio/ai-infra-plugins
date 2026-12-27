"""Discover callback inputs and updates without importing or evaluating the callback."""
import ast


class _AccessReader(ast.NodeVisitor):
    def __init__(self, param, router):
        self.state = param
        self.router = router
        self.reads, self.writes, self.returns = set(), set(), set()
        # A binding points to possible dictionary origins. Keep local updates
        # separate until a return or unpack actually exports those keys.
        self.bindings = {param.arg: {param}}
        self.keys = {param: self.writes}
        self.observed = set()
        self.partial = False

    def refs(self, expr):
        if isinstance(expr, ast.Name):
            refs = self.bindings.get(expr.id, {None})
            if self.state in refs and len(refs) > 1:
                # The same literal could refer to a different dictionary
                # on another path. A visual rename would affect both.
                self.partial = True
            return refs
        return {None}

    def fields(self, refs):
        if self.state in refs:
            # Returning or spreading the entire State includes keys that
            # cannot be attributed to individual literals in this function.
            self.partial = True
        return {key for ref in refs for key in self.keys.get(ref, {None})}

    def origin(self, expr):
        """Visit an expression whose result may become an update dictionary."""
        if isinstance(expr, ast.Name):
            return self.refs(expr)
        if isinstance(expr, ast.IfExp):
            self.visit(expr.test)
            return self.origin(expr.body) | self.origin(expr.orelse)
        if isinstance(expr, ast.Dict):
            keys = self.keys[expr] = set()
            for key, value in zip(expr.keys, expr.values):
                if key is None:
                    keys.update(self.fields(self.origin(value)))
                else:
                    keys.add(key)
                    self.visit(key)
                    self.visit(value)
        elif isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and expr.func.id == "dict":
            self.keys[expr] = self.update_keys(expr)
        elif isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.BitOr):
            self.keys[expr] = self.fields(self.origin(expr.left) | self.origin(expr.right))
        else:
            self.visit(expr)
            return {None}
        return {expr}

    def update_keys(self, call):
        keys = set()
        for arg in call.args:
            keys.update(self.fields(self.origin(arg)))
        for item in call.keywords:
            if item.arg is None:
                keys.update(self.fields(self.origin(item.value)))
            else:
                keys.add(item)
                self.visit(item.value)
        return keys

    def result(self, value):
        if self.router:
            self.visit(value)
        elif isinstance(value, ast.IfExp):
            self.visit(value.test)
            self.result(value.body)
            self.result(value.orelse)
        elif not (isinstance(value, ast.Constant) and value.value is None):
            refs = self.origin(value)
            self.returns.update(ref for ref in refs if isinstance(ref, ast.Dict))
            self.writes.update(self.fields(refs))

    def visit_Return(self, stmt):
        if stmt.value is not None:
            self.result(stmt.value)

    def visit_Assign(self, stmt):
        if stmt.value is None:
            return
        targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
        refs = self.origin(stmt.value)
        for target in targets:
            if isinstance(target, ast.Name):
                self.bindings[target.id] = refs
            else:
                if self.state in refs:
                    self.partial = True
                self.visit(target)

    visit_AnnAssign = visit_NamedExpr = visit_Assign

    def visit_AugAssign(self, stmt):
        target = stmt.target
        if isinstance(stmt.op, ast.BitOr) and isinstance(target, ast.Name):
            self.record(self.refs(target), self.fields(self.origin(stmt.value)))
            return
        if isinstance(target, ast.Subscript) and self.state in self.refs(target.value):
            self.reads.add(target.slice)
        self.generic_visit(stmt)

    def record(self, refs, keys):
        for ref in refs:
            if ref is not None:
                self.keys[ref].update(keys)

    def visit_Subscript(self, expr):
        refs = self.refs(expr.value)
        if isinstance(expr.ctx, ast.Load):
            if self.state in refs:
                self.reads.add(expr.slice)
            self.observed.update(refs)
        else:
            self.record(refs, {expr.slice})
        if not isinstance(expr.value, ast.Name):
            self.visit(expr.value)
        self.visit(expr.slice)

    def visit_Call(self, call):
        if isinstance(call.func, ast.Attribute):
            refs = self.refs(call.func.value)
            method = call.func.attr
            if refs != {None} and method == "update":
                self.record(refs, self.update_keys(call))
                return
            if refs != {None} and method in ("get", "setdefault", "pop") and call.args:
                key = call.args[0]
                if self.state in refs:
                    self.reads.add(key)
                self.observed.update(refs)
                if method != "get":
                    self.record(refs, {key})
                for arg in [*call.args, *call.keywords]:
                    self.visit(arg)
                return
        self.generic_visit(call)

    def visit_Compare(self, expr):
        self.visit(expr.left)
        left = expr.left
        for op, right in zip(expr.ops, expr.comparators):
            mapping = right
            if (isinstance(right, ast.Call) and isinstance(right.func, ast.Attribute)
                    and right.func.attr == "keys" and not right.args and not right.keywords):
                mapping = right.func.value
            if isinstance(op, (ast.In, ast.NotIn)) and self.state in self.refs(mapping):
                self.reads.add(left)
            else:
                self.visit(right)
            left = right

    def visit_Name(self, expr):
        if isinstance(expr.ctx, ast.Load):
            refs = self.refs(expr)
            self.observed.update(refs)
            if self.state in refs:
                # Whole-state escape, e.g. helper(state), or iteration over
                # unknown keys. Never assume a complete set in these cases.
                self.partial = True
        else:
            self.bindings.pop(expr.id, None)

    def visit_If(self, stmt):
        loop = isinstance(stmt, (ast.For, ast.AsyncFor))
        self.visit(stmt.iter if loop else stmt.test)
        before = self.bindings.copy()
        if loop:
            self.visit(stmt.target)
        for item in stmt.body:
            self.visit(item)
        yes, self.bindings = self.bindings, before
        for item in stmt.orelse:
            self.visit(item)
        for name in yes.keys() | self.bindings.keys():
            left, right = yes.get(name, {None}), self.bindings.get(name, {None})
            self.bindings[name] = left | right

    visit_For = visit_AsyncFor = visit_While = visit_If

    def visit_ListComp(self, expr):
        # Comprehension targets shadow the parameter only inside the expression.
        before = self.bindings.copy()
        for gen in expr.generators:
            self.visit(gen.iter)
            self.visit(gen.target)
            for test in gen.ifs:
                self.visit(test)
        if isinstance(expr, ast.DictComp):
            self.visit(expr.key)
            self.visit(expr.value)
        else:
            self.visit(expr.elt)
        self.bindings = before

    visit_GeneratorExp = visit_SetComp = visit_DictComp = visit_ListComp

    def visit_FunctionDef(self, stmt):
        # A closure can still use the outer state. Don't attribute its
        # return value to the node or rename just a subset of its accesses.
        captured = {name for name, refs in self.bindings.items() if self.state in refs}
        if hasattr(stmt, "args"):
            args = stmt.args
            captured.difference_update(a.arg for a in [*args.posonlyargs, *args.args, *args.kwonlyargs])
        if captured and any(isinstance(n, ast.Name) and n.id in captured
                            and isinstance(n.ctx, ast.Load) for n in ast.walk(stmt)):
            self.partial = True
        if hasattr(stmt, "name"):
            self.bindings.pop(stmt.name, None)

    visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = visit_FunctionDef


def analyze_access(fn, router=False):
    """Return source-ordered names and their literal AST sites for the patcher."""
    params = fn.args.posonlyargs + fn.args.args
    if not params:
        return dict(param=None, reads=[], writes=[], read_sites={}, write_sites={}, returns=[], partial=True)
    scan = _AccessReader(params[0], router)
    if isinstance(fn, ast.Lambda):
        scan.result(fn.body)
    else:
        for stmt in fn.body:
            scan.visit(stmt)

    def position(node):
        return node.lineno, node.col_offset

    def sites(keys):
        found = {}
        for key in sorted(keys - {None}, key=position):
            if isinstance(key, ast.Constant) and type(key.value) is str:
                name = key.value
            elif isinstance(key, ast.keyword) and key.arg is not None:
                name = key.arg
            else:
                scan.partial = True
                continue
            found.setdefault(name, []).append(key)
        return found

    reads = sites(scan.reads)
    writes = {} if router else sites(scan.writes)
    # Renaming only the literal in a local update could break other code
    # that depends on its original keys, e.g. out['b'] = out['a'] + 1.
    for local in scan.observed - {None, scan.state}:
        if not scan.keys[local].isdisjoint(scan.writes):
            scan.partial = True
    return dict(param=params[0].arg, reads=list(reads), writes=list(writes),
                read_sites=reads, write_sites=writes, returns=sorted(scan.returns, key=position),
                partial=scan.partial or None in scan.writes)
