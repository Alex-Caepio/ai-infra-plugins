"""Plan edits against an immutable source snapshot, using exact Python spans."""
import difflib
import io
import keyword
import tokenize
import tomllib


class EditError(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def require(condition, message, code="EDIT_UNSUPPORTED"):
    if not condition:
        raise EditError(code, message)


def identifier(name):
    return isinstance(name, str) and name.isidentifier() and not keyword.iskeyword(name) and len(name) <= 128


def python_path(path):
    if not isinstance(path, str) or not path.endswith(".py") or len(path) > 1024:
        return False
    return all(part not in ("", ".", "..") and not part.startswith(".") and "\\" not in part
               for part in path.split("/"))


def lit(value):
    # JSON-style string quotes are Python-compatible for these literal names.
    return json.dumps(value, ensure_ascii=False)


class SourcePatch:
    def __init__(self, source):
        self.raw = source.read_bytes()
        self.raw.decode("utf-8")
        self.lines = self.raw.splitlines(keepends=True)
        self.starts = [0]
        for line in self.lines:
            self.starts.append(self.starts[-1] + len(line))
        self.changes = []
        self.newline = b"\r\n" if b"\r\n" in self.raw else b"\n"

    def span(self, node):
        return (self.starts[node.lineno-1]+node.col_offset, self.starts[node.end_lineno-1]+node.end_col_offset)

    def put(self, start, end, text):
        value = text.encode("utf-8") if isinstance(text,str) else text
        self.changes.append((start,end,value))

    def replace(self, node, text):
        self.put(*self.span(node), text)

    def expression(self, node):
        a,b = self.span(node)
        return self.raw[a:b].decode("utf-8")

    def before(self, stmt, lines):
        start = self.starts[stmt.lineno-1]
        indent = self.raw[start:start+stmt.col_offset]
        require(not indent.strip(), "The statement shares its line with other code")
        block = self.newline.join(indent+line.encode("utf-8") for line in lines)+self.newline
        self.put(start,start,block)

    def remove_statement(self, stmt):
        start,end = self.span(stmt)
        first,last = self.starts[stmt.lineno-1],self.starts[stmt.end_lineno]
        prefix,suffix = self.raw[first:start], self.raw[end:last]
        require(not prefix.strip() and (not suffix.strip() or suffix.lstrip().startswith(b"#")),
                "Remove this compound statement in the code editor")
        if suffix.lstrip().startswith(b"#"):
            self.put(start,end,b"")
        else:
            self.put(first,last,b"")

    def comma(self, start, end):
        for token in tokenize.tokenize(io.BytesIO(self.raw).readline):
            if token.type != tokenize.OP or token.string != ",":
                continue
            row,col = token.start
            offset = self.starts[row-1] + len(self.lines[row-1].decode("utf-8")[:col].encode("utf-8"))
            if start <= offset < end:
                return offset
        return None

    def remove_item(self, container, item, end_node=None):
        items = container.keys if isinstance(container, ast.Dict) else container.elts
        ends = container.values if isinstance(container, ast.Dict) else items
        index = items.index(item)
        start = self.span(item)[0]
        end = self.span(end_node or item)[1]
        next_start = self.span(items[index+1])[0] if index+1<len(items) else self.span(container)[1]-1
        comma = self.comma(end,next_start)
        if comma is None and index:
            comma = self.comma(self.span(ends[index-1])[1],start)
        self.put(start,end,b"")
        if comma is not None:
            self.put(comma,comma+1,b"")
        return comma

    def insert_item(self, container, text):
        items = container.values if isinstance(container, ast.Dict) else container.elts
        if not items:
            end = self.span(container)[1]-1
            self.put(end,end,text)
            return
        end = self.span(items[-1])[1]
        # Insert after the last value, before any trailing comma or comment.
        self.put(end,end,", "+text)

    def finish(self):
        raw = self.raw
        unique = sorted(set(self.changes),key=lambda p:(p[0],p[1]))
        cursor = len(raw)
        for start,end,text in reversed(unique):
            require(end<=cursor and start<=end, "Overlapping source edits")
            raw=raw[:start]+text+raw[end:]
            cursor=start
        return raw


def topology(graph):
    nodes = set(n["id"] for n in graph["nodes"] if n["kind"]!="unknown")
    edges = [edge_signature(e) for e in graph["edges"]]
    return nodes,sorted(edges)


def edge_signature(edge):
    origin = edge["source"]
    return (lit(origin),edge["target"],edge["kind"],edge.get("label") or "")


def expr_argument(call, position, name):
    return call.args[position] if len(call.args)>position else next((kw.value for kw in call.keywords if kw.arg==name),None)


class VisualEdit:
    def __init__(self, app, action):
        self.app, self.action = app, action
        self.patches, self.new_files, self.warnings = {}, {}, []
        selected = next((g for g in app.graphs if g["id"]==action.get("graph")),None)
        require(selected is not None, "Select a graph from the current preview")
        self.graph = selected
        self.site = app.sites[selected["id"]]
        self.path = self.site["path"]
        self.patch = self.for_path(self.path)
        self.expected_nodes,self.expected_edges = topology(selected)
        self.check_topology = selected["kind"]=="StateGraph"
        self.check_callback = None
        self.check_agent = None
        self.check_rag = None

    def for_path(self,path):
        if path not in self.patches:
            self.patches[path]=SourcePatch(self.app.source/path)
        return self.patches[path]

    def target(self,value,origin=False):
        terminals = ("__start__",) if origin else ("__end__",)
        require(isinstance(value,str) and (value in terminals or value in self.expected_nodes),
                "Select a valid connected node")
        return value

    def new_name(self,name):
        require(isinstance(name,str) and 0<len(name)<=128 and not name.startswith("__")
                and not any(ord(ch)<32 for ch in name) and name not in self.expected_nodes,
                "Choose a unique node name")
        return name

    def insertion(self):
        require(self.graph.get("editable") and self.site["compile"], "Graph needs a direct compile() registration")
        stmt,call = self.site["compile"]
        builder = dotted(call.func.value)
        require(builder is not None, "Dynamic builder expression")
        return stmt,builder

    def add_lines(self,lines):
        stmt,_ = self.insertion()
        self.patch.before(stmt,lines)

    def add_imports(self,imports):
        if not imports:
            return
        tree=self.app.modules[self.site["module"]][1]
        for index,stmt in enumerate(tree.body):
            if index==0 and isinstance(stmt,ast.Expr) and isinstance(stmt.value,ast.Constant) and isinstance(stmt.value.value,str):
                continue
            if isinstance(stmt,ast.ImportFrom) and stmt.module=="__future__":
                continue
            self.patch.before(stmt,imports)
            return
        raise EditError("EDIT_UNSUPPORTED","Cannot place imports in this module")

    def callback_binding(self,symbol,path=None,name=None,anchor=None):
        # Resolve a top-level function by the same definition IDs the index uses.
        if symbol:
            match=next(((module,func,ident) for (module,func),defs in self.app.defs.items()
                        if len(defs)==1 for ident,fn in defs if ident==symbol and isinstance(fn,FUNCTIONS)),None)
            require(match is not None,"Select a resolved Python function")
            module,qualified,_ = match
            location=self.app.symbols[symbol]["source"]
            path=location["path"]
            parent,_,name=qualified.rpartition(".")
            if parent:
                require(module==self.site["module"] and (self.site["scope"]==parent or self.site["scope"].startswith(parent+".")),
                        "Function is local to another scope")
                require(anchor is not None and location["line"]<anchor.lineno,"Function is defined after this registration")
                return name,[]
        else:
            module=module_name(path)
        require(identifier(name) and all(identifier(p) for p in module.split(".")),
                "Function must belong to an importable Python module")
        if module==self.site["module"]:
            if symbol and anchor is not None and not self.site["scope"]:
                require(location["line"]<anchor.lineno,"Function is defined after this graph")
            # A local declaration with the same spelling would shadow the global.
            require(not self.site["scope"] or (self.site["module"],self.site["scope"]+"."+name) not in self.app.defs,
                    "Function name is shadowed in this factory")
            return name,[]
        reserved=set()
        tree=self.app.modules[self.site["module"]][1]
        for node in ast.walk(tree):
            if isinstance(node,ast.Name):
                reserved.add(node.id)
            elif isinstance(node,ast.alias):
                reserved.add(node.asname or node.name.split(".")[0])
            elif isinstance(node,FUNCTIONS):
                reserved.add(node.name)
            elif isinstance(node,ast.arg):
                reserved.add(node.arg)
        alias="_builder_"+name
        while alias in reserved:
            alias+="_"
        return alias,[f"from {module} import {name} as {alias}"]

    def add_node(self):
        name=self.new_name(self.action.get("name"))
        stmt,builder=self.insertion()
        symbol=self.action.get("symbol")
        path,func=self.action.get("path"),self.action.get("function")
        extra=[]
        if not symbol:
            require(python_path(path) and identifier(func),"Choose a Python file and function name")
            if path==self.path:
                require((self.site["module"],func) not in self.app.defs and (self.site["module"],self.site["scope"]+"."+func) not in self.app.defs,
                        "Function already exists")
                extra=[f"def {func}(state):","    return {}",""]
                expression,imports=func,[]
            else:
                target=self.app.source/path
                require((module_name(path),func) not in self.app.defs,"Function already exists")
                stub=f"def {func}(state):\n    return {{}}\n"
                if target.is_file():
                    patch=self.for_path(path)
                    patch.put(len(patch.raw),len(patch.raw),patch.newline*2+stub.replace("\n",patch.newline.decode()).encode())
                else:
                    require(target.parent.is_dir(),"Choose an existing package directory")
                    self.new_files[path]=stub
                expression,imports=self.callback_binding(None,path,func,stmt)
        else:
            expression,imports=self.callback_binding(symbol,anchor=stmt)
        self.add_imports(imports)
        self.add_lines(extra+[f"{builder}.add_node({lit(name)}, {expression})"])
        self.expected_nodes.add(name)
        self.check_callback=(name,path or self.app.symbols[symbol]["source"]["path"],func or self.app.symbols[symbol]["label"])

    def rebind_node(self):
        name=self.action.get("node")
        found=self.site["nodes"].get(name)
        require(found is not None,"This node is created dynamically")
        stmt,call,first,action=found
        symbol=self.action.get("symbol")
        expression,imports=self.callback_binding(symbol,anchor=stmt)
        self.add_imports(imports)
        if action is not None:
            self.patch.replace(action,expression)
        elif first is not None:
            keyword_node=any(kw.arg=="node" for kw in call.keywords)
            self.patch.replace(first,lit(name)+(", action=" if keyword_node else ", ")+expression)
        else:
            raise EditError("EDIT_UNSUPPORTED","Cannot identify the callback expression")
        self.check_callback=(name,self.app.symbols[symbol]["source"]["path"],self.app.symbols[symbol]["label"])

    def rename_node(self):
        old=self.action.get("node")
        new=self.new_name(self.action.get("name"))
        found=self.site["nodes"].get(old)
        require(found is not None,"This node is created dynamically")
        stmt,call,first,action=found
        if action is not None:
            require(isinstance(first,ast.Constant) and first.value==old,"Node name is dynamic")
            self.patch.replace(first,lit(new))
        else:
            require(first is not None and dotted(first),"Node name is dynamic")
            expression=self.patch.expression(first)
            keyword_node=any(kw.arg=="node" for kw in call.keywords)
            self.patch.replace(first,lit(new)+(", action=" if keyword_node else ", ")+expression)
        for index,edge in enumerate(self.graph["edges"]):
            sources=edge["source"] if isinstance(edge["source"],list) else [edge["source"]]
            if old not in sources and edge["target"]!=old:
                continue
            site=self.site["edges"].get(index)
            require(site is not None,"A dynamic route refers to this node. Update it in Python first")
            _,call,target,pair=site
            method=call.func.attr
            if old in sources:
                if method=="set_finish_point":
                    source=expr_argument(call,0,"key")
                else:
                    source=expr_argument(call,0,"source" if method=="add_conditional_edges" else "start_key")
                if isinstance(source,(ast.Tuple,ast.List)):
                    candidates=[item for item in source.elts if isinstance(item,ast.Constant) and item.value==old]
                    require(len(candidates)==1,"Join predecessors are generated dynamically")
                    self.patch.replace(candidates[0],lit(new))
                else:
                    require(isinstance(source,ast.Constant) and source.value==old,"Transition source is dynamic")
                    self.patch.replace(source,lit(new))
            if edge["target"]==old:
                require(isinstance(target,ast.Constant) and target.value==old,"Transition target is dynamic")
                self.patch.replace(target,lit(new))
            replacement=dict(edge,source=[new if p==old else p for p in sources] if isinstance(edge["source"],list) else new if edge["source"]==old else edge["source"],
                             target=new if edge["target"]==old else edge["target"])
            self.expected_edges.remove(edge_signature(edge))
            self.expected_edges.append(edge_signature(replacement))
        self.expected_nodes.remove(old)
        self.expected_nodes.add(new)

    def add_edge(self):
        stmt,builder=self.insertion()
        origin=self.action.get("source")
        if isinstance(origin,list):
            require(2<=len(origin)<=32 and len(set(origin))==len(origin),"Choose at least two distinct predecessors")
            require(all(self.target(value,True)!="__start__" for value in origin),"START cannot be part of a join")
            source_expr=lit(origin)
            kind="join"
        else:
            source_expr=lit(self.target(origin,True))
            kind="edge"
        target=self.target(self.action.get("target"))
        sig=(lit(origin),target,kind,"")
        require(sig not in self.expected_edges,"This transition already exists")
        self.add_lines([f"{builder}.add_edge({source_expr}, {lit(target)})"])
        self.expected_edges.append(sig)

    def edge_at(self):
        index=self.action.get("edge")
        require(type(index) is int and 0<=index<len(self.graph["edges"]),"Select a current transition")
        site=self.site["edges"].get(index)
        require(site is not None,"The transition is generated dynamically. Edit its Python source")
        return self.graph["edges"][index],site

    def remove_edge(self):
        edge,(stmt,call,value,pair)=self.edge_at()
        if pair:
            mapping,key=pair
            if len(mapping.keys)==1:
                self.patch.remove_statement(stmt)
            else:
                self.patch.remove_item(mapping,key,value)
            self.warnings.append("Проверьте значения, возвращаемые роутером после удаления ветки.")
        else:
            self.patch.remove_statement(stmt)
        self.expected_edges.remove(edge_signature(edge))

    def redirect_edge(self):
        edge,(_,_,value,_)=self.edge_at()
        require(value is not None,"This transition cannot be redirected directly")
        target=self.target(self.action.get("target"))
        self.patch.replace(value,lit(target))
        self.expected_edges.remove(edge_signature(edge))
        replacement=dict(edge,target=target)
        self.expected_edges.append(edge_signature(replacement))

    def add_condition(self):
        stmt,builder=self.insertion()
        source=self.target(self.action.get("source"),True)
        require(source!="__start__","Select an ordinary node for this router")
        require(not any(e["source"]==source and e["kind"] in ("conditional","dynamic") for e in self.graph["edges"]),
                "A router already exists. Add a branch to that route")
        branches=self.action.get("branches")
        require(isinstance(branches,dict) and 1<=len(branches)<=32,"Supply a mapping of branch names to nodes")
        require(all(isinstance(k,str) and 0<len(k)<=128 for k in branches),"Invalid branch label")
        for label,target in branches.items():
            self.target(target)
            self.expected_edges.append((lit(source),target,"conditional",label))
        expression,imports=self.callback_binding(self.action.get("symbol"),anchor=stmt)
        self.add_imports(imports)
        self.add_lines([f"{builder}.add_conditional_edges({lit(source)}, {expression}, {lit(branches)})"])

    def add_branch(self):
        edge,(_,_,_,pair)=self.edge_at()
        require(pair is not None,"This conditional route has no editable literal map")
        mapping,_=pair
        label=self.action.get("label")
        require(isinstance(label,str) and 0<len(label)<=128,"Choose a branch label")
        require(all(isinstance(key,ast.Constant) and isinstance(key.value,str) for key in mapping.keys),
                "The mapping has dynamic keys")
        require(label not in [key.value for key in mapping.keys],"Branch already exists")
        target=self.target(self.action.get("target"))
        self.patch.insert_item(mapping,lit(label)+": "+lit(target))
        self.expected_edges.append((lit(edge["source"]),target,"conditional",label))
        self.warnings.append("Убедитесь, что роутер возвращает новый ключ ветки.")

    def remove_node(self):
        name=self.action.get("node")
        found=self.site["nodes"].get(name)
        require(found is not None,"This node is generated dynamically")
        self.patch.remove_statement(found[0])
        removed=set()
        for index,edge in enumerate(self.graph["edges"]):
            sources=edge["source"] if isinstance(edge["source"],list) else [edge["source"]]
            if name in sources or edge["target"]==name:
                site=self.site["edges"].get(index)
                require(site and edge["kind"] in ("edge","join"),"Redirect conditional or dynamic transitions before deleting the node")
                if site[0] not in removed:
                    self.patch.remove_statement(site[0])
                    removed.add(site[0])
                self.expected_edges.remove(edge_signature(edge))
        self.expected_nodes.remove(name)

    def agent_model(self):
        call=self.site["call"]
        value=expr_argument(call,0,"model")
        model=self.action.get("model")
        require(self.graph.get("agent",{}).get("editable_model") and isinstance(model,str) and 0<len(model)<=256,"Select an explicit model argument")
        self.patch.replace(value,lit(model))
        self.check_agent=("model",model)

    def agent_tool(self,remove=False):
        call=self.site["call"]
        tools=expr_argument(call,1,"tools")
        require(self.graph.get("agent",{}).get("editable_tools"),"Tools must be a static list or tuple")
        if remove:
            index=self.action.get("tool")
            require(isinstance(tools,(ast.List,ast.Tuple)) and type(index) is int and 0<=index<len(tools.elts),"Select a tool")
            removed_comma=self.patch.remove_item(tools,tools.elts[index])
            if isinstance(tools,ast.Tuple) and len(tools.elts)==2:
                # A tuple with one remaining element needs a trailing comma.
                other=tools.elts[1-index]
                end=self.patch.span(other)[1]
                comma=self.patch.comma(end,self.patch.span(tools)[1]-1)
                if comma is None or comma==removed_comma:
                    self.patch.put(end,end,",")
        else:
            stmt=self.site["statement"]
            expression,imports=self.callback_binding(self.action.get("symbol"),anchor=stmt)
            self.add_imports(imports)
            if tools is None:
                args=[*call.args,*[kw.value for kw in call.keywords]]
                if args:
                    end=self.patch.span(max(args,key=lambda n:self.patch.span(n)[1]))[1]
                    self.patch.put(end,end,", tools=["+expression+"]")
                else:
                    end=self.patch.span(call)[1]-1
                    self.patch.put(end,end,"tools=["+expression+"]")
            else:
                require(expression not in [ast.unparse(t) for t in tools.elts],"Tool already exists")
                if isinstance(tools,ast.Tuple) and not tools.elts:
                    expression+=","
                self.patch.insert_item(tools,expression)
        self.warnings.append("Проверьте сигнатуру и контракт инструмента LangChain.")

    def sequence(self):
        require(self.graph.get("editable_sequence"),"Select a literal Runnable sequence")
        steps=self.action.get("steps")
        require(isinstance(steps,list) and 2<=len(steps)<=64 and all(isinstance(s,str) and len(s)<=200 for s in steps),"Enter two or more Runnable expressions")
        for step in steps:
            expr=ast.parse(step,mode="eval").body
            require(dotted(expr) is not None,"Use defined Runnable names or dotted attributes")
        self.patch.replace(self.site["call"]," | ".join(steps))
        self.check_agent=("sequence",steps)

    def add_field(self):
        schema=self.graph["schemas"].get(self.action.get("schema"))
        name,annotation=self.action.get("name"),self.action.get("annotation")
        require(schema and schema.get("definition") and identifier(name)
                and isinstance(annotation,str) and 0<len(annotation)<=500
                and all(f["name"]!=name for f in schema["fields"]),"Choose a unique State field and a type")
        ast.parse(annotation,mode="eval")
        definition=schema["definition"]
        target=next((cls for ident,cls in [item for defs in self.app.defs.values() for item in defs]
                     if isinstance(cls,ast.ClassDef) and self.app.symbols[ident]["source"]==definition),None)
        require(target is not None and target.body and target.body[-1].lineno>target.lineno,"Use the code editor for an inline schema")
        patch=self.for_path(definition["path"])
        last=target.body[-1]
        end=patch.starts[last.end_lineno]
        indent=patch.raw[patch.starts[last.lineno-1]:patch.starts[last.lineno-1]+last.col_offset]
        prefix=b"" if patch.raw[:end].endswith(b"\n") else patch.newline
        patch.put(end,end,prefix+indent+(name+": "+annotation).encode()+patch.newline)

    def field(self):
        schema=self.graph["schemas"].get(self.action.get("schema"))
        require(schema and schema.get("definition"),"Select a resolved State schema")
        field=next((f for f in schema["fields"] if f["name"]==self.action.get("field")),None)
        require(field is not None,"Select a State field")
        path=field["source"]["path"]
        module=self.app.modules.get(module_name(path))
        require(module is not None,"Unresolved schema module")
        stmt=next((n for n in ast.walk(module[1]) if isinstance(n,ast.AnnAssign)
                   and n.lineno==field["source"]["line"] and isinstance(n.target,ast.Name)
                   and n.target.id==field["name"]),None)
        require(stmt is not None,"Unresolved field annotation")
        return schema,field,stmt,path

    def field_type(self):
        _,_,stmt,path=self.field()
        annotation=self.action.get("annotation")
        require(isinstance(annotation,str) and 0<len(annotation)<=500,"Enter a Python type annotation")
        ast.parse(annotation,mode="eval")
        self.for_path(path).replace(stmt.annotation,annotation)

    def rename_field(self):
        schema,field,stmt,path=self.field()
        old,new=field["name"],self.action.get("name")
        require(identifier(new) and new!=old and all(f["name"]!=new for f in schema["fields"]),"Choose a unique State field")
        self.for_path(path).replace(stmt.target,new)
        references={}
        lambdas=[]
        related=set()
        for g in self.app.graphs:
            schemas=[s for s in g["schemas"].values() if s]
            if not any(any(f["source"]==field["source"] and f["name"]==old for f in s["fields"]) for s in schemas):
                continue
            related.add(g["id"])
            require(not any(any(f["name"]==new for f in s["fields"]) for s in schemas),"Name conflicts in another graph")
            sites=self.app.sites[g["id"]]
            for n in g["nodes"]:
                cb=n["callback"]
                if cb.get("symbol"):
                    references[(cb["symbol"],False)]=True
                else:
                    found=sites["nodes"].get(n["id"])
                    expression=(found[3] if found[3] is not None else found[2]) if found else None
                    if isinstance(expression,ast.Lambda):
                        lambdas.append((sites["path"],expression,False))
                    else:
                        self.warnings.append("Есть внешний или динамический узел: "+n["id"]+"; проверьте его контракт.")
            for index,e in enumerate(g["edges"]):
                router=e.get("router")
                if router and router.get("symbol"):
                    references[(router["symbol"],True)]=True
                elif router:
                    site=sites["edges"].get(index)
                    if site:
                        call=site[1]
                        expression=expr_argument(call,0 if call.func.attr=="set_conditional_entry_point" else 1,"path")
                        if isinstance(expression,ast.Lambda):
                            lambdas.append((sites["path"],expression,True))
                            continue
                    self.warnings.append("Проверьте динамический роутер: "+str(e["source"]))
        shared={symbol for symbol,_ in references}
        for g in self.app.graphs:
            if g["id"] in related:
                continue
            symbols={n["callback"].get("symbol") for n in g["nodes"]} | {e.get("router",{}).get("symbol") for e in g["edges"]}
            if not shared.intersection(symbols):
                continue
            incompatible=any(any(f["name"]==old and f["source"]!=field["source"] for f in s["fields"])
                             for s in g["schemas"].values() if s)
            require(not incompatible,"The callback is shared with another State schema. Edit the shared contract in Python first")
            self.warnings.append("Функция используется и в другом графе: "+g["name"])
        seen=set()
        def patch_access(location,fn,router):
            access=analyze_access(fn,router)
            if access["partial"]:
                self.warnings.append("Частичный анализ State: "+location+":"+str(fn.lineno))
            for site in access["read_sites"].get(old,[])+access["write_sites"].get(old,[]):
                seen.add((location,id(site)))
                patch=self.for_path(location)
                if isinstance(site,ast.keyword):
                    start,_=patch.span(site)
                    patch.put(start,start+len(old.encode()),new)
                else:
                    patch.replace(site,lit(new))
        for (symbol,router) in references:
            found=next(((ident,fn) for defs in self.app.defs.values() for ident,fn in defs if ident==symbol),None)
            if not found or not isinstance(found[1],FUNCTIONS):
                continue
            patch_access(self.app.symbols[symbol]["source"]["path"],found[1],router)
        for location,fn,router in lambdas:
            patch_access(location,fn,router)
        # Follow single-assignment results of known callbacks in ordinary
        # test functions. Only rewrite the exact dictionary-access sites.
        writer_symbols={symbol for symbol,router in references if not router}
        for (mod,qual),defs in self.app.defs.items():
            for ident,fn in defs:
                if not isinstance(fn,FUNCTIONS) or (ident,False) in references:
                    continue
                assignments={}
                stores={}
                for item in fn.body:
                    if isinstance(item,ast.Assign) and len(item.targets)==1 and isinstance(item.targets[0],ast.Name) and isinstance(item.value,ast.Call):
                        resolved=self.app.target(mod,qual,item.value.func)
                        if resolved and resolved[0] in writer_symbols:
                            assignments[item.targets[0].id]=resolved[0]
                for item in ast.walk(fn):
                    if isinstance(item,ast.Name) and isinstance(item.ctx,ast.Store):
                        stores[item.id]=stores.get(item.id,0)+1
                if not assignments:
                    continue
                location=self.app.symbols[ident]["source"]["path"]
                for item in ast.walk(fn):
                    key=None
                    if isinstance(item,ast.Subscript) and isinstance(item.value,ast.Name) and item.value.id in assignments and stores.get(item.value.id)==1:
                        key=item.slice
                    elif isinstance(item,ast.Call) and isinstance(item.func,ast.Attribute) and item.func.attr=="get" and isinstance(item.func.value,ast.Name) and stores.get(item.func.value.id)==1 and item.func.value.id in assignments and item.args:
                        key=item.args[0]
                    if isinstance(key,ast.Constant) and key.value==old and (location,id(key)) not in seen:
                        self.for_path(location).replace(key,lit(new))
                        seen.add((location,id(key)))
        # Surface unmatched literal uses across the package, including tests.
        # They may belong to a different State or public JSON contract.
        for _,(file,tree) in ((m,v) for m,v in self.app.modules.items() if v is not None):
            for node in ast.walk(tree):
                if isinstance(node,ast.Constant) and node.value==old and (file,id(node)) not in seen:
                    self.warnings.append(f"Проверьте оставшееся использование {old}: {file}:{node.lineno}")
                    if len(self.warnings)>=100:
                        break

    def apply(self):
        operations={
            "insert_rag":lambda:insert_rag(self), "configure_rag":lambda:configure_rag(self),
            "add_node":self.add_node,"rebind_node":self.rebind_node,"remove_node":self.remove_node,"rename_node":self.rename_node,
            "add_edge":self.add_edge,"remove_edge":self.remove_edge,"redirect_edge":self.redirect_edge,
            "add_condition":self.add_condition,"add_branch":self.add_branch,
            "agent_model":self.agent_model,"agent_add_tool":self.agent_tool,
            "agent_remove_tool":lambda:self.agent_tool(True),
            "field_type":self.field_type,"field_add":self.add_field,"rename_field":self.rename_field,"sequence":self.sequence,
        }
        kind=self.action.get("kind")
        require(kind in operations,"Unknown visual edit")
        if kind.startswith("agent_"):
            require(self.graph["kind"]=="LangChain agent","Select a LangChain agent")
        elif kind=="sequence":
            require(self.graph["kind"]=="RunnableSequence","Select a LangChain Runnable sequence")
        elif not kind.startswith("field_") and kind!="rename_field":
            require(self.graph["kind"]=="StateGraph","Select a StateGraph")
        operations[kind]()
        for path,patch in self.patches.items():
            (self.app.source/path).write_bytes(patch.finish())
        for path,content in self.new_files.items():
            (self.app.source/path).write_text(content,encoding="utf-8")

    def verify(self,after):
        candidates=[g for g in after.graphs if g["name"]==self.graph["name"] and g["source"]["path"]==self.path]
        require(len(candidates)==1,"Graph could not be resolved after editing")
        graph=candidates[0]
        if self.check_rag is not None:
            require(graph.get("rag") and all(graph["rag"].get(k)==v for k,v in self.check_rag.items()),
                    "Не удалось восстановить RAG из изменённого Python-кода. Проверьте функцию ответа и импорты.")
        if self.check_topology:
            nodes,edges=topology(graph)
            require(nodes==self.expected_nodes and edges==sorted(self.expected_edges),"The edited Python graph did not match the requested change")
        if self.check_callback:
            name,path,func=self.check_callback
            n=next((n for n in graph["nodes"] if n["id"]==name),None)
            require(n and n["callback"].get("definition",{}).get("path")==path and
                    (n["callback"].get("symbol") or "").split(":")[-2].split(".")[-1]==func.split(".")[-1],
                    "New callback could not be resolved")
        if self.check_agent:
            key,value=self.check_agent
            actual=graph.get("sequence") if key=="sequence" else graph["agent"][key]
            require(actual==value,"LangChain parameter did not match preview")


def validate_text(path,raw):
    try:
        if path.endswith(".py"):
            compile(raw,path,"exec",dont_inherit=True)
        elif path=="langgraph.json" or path.endswith("/langgraph.json"):
            json.loads(raw)
        elif path=="pyproject.toml" or path.endswith("/pyproject.toml"):
            tomllib.loads(raw.decode("utf-8"))
    except (SyntaxError,ValueError,TypeError) as exc:
        line=getattr(exc,"lineno",None)
        raise EditError("INVALID_APPLICATION_CODE",f"{path}{':'+str(line) if line else ''}: {type(exc).__name__}") from exc


def file_changes(base,after,source):
    originals={item["path"]:item["revision"] for item in base.files}
    changes=[]
    for item in after.files:
        path,rev=item["path"],item["revision"]
        before=originals.get(path)
        if before==rev:
            continue
        raw=(after.source/path).read_bytes()
        validate_text(path,raw)
        require(len(raw)<=512*1024,"Edited source exceeds 512 KiB")
        content=raw.decode("utf-8")
        old=(source/path).read_bytes().decode("utf-8") if before else ""
        diff="".join(difflib.unified_diff(old.splitlines(keepends=True),content.splitlines(keepends=True),
                                         fromfile="a/"+path,tofile="b/"+path))
        changes.append(dict(path=path,revision=before,content=content,diff=diff))
    return changes


def edit_main():
    tmp=Path(sys.argv[1])
    try:
        request=json.loads((tmp/"request.json").read_bytes())
        meta=json.loads((tmp/"metadata.json").read_bytes())
        base=Application(tmp/"source")
        base.inspect()
        require(request.get("base_revision")==base.revision,"Source files changed after the project was opened","STALE_APPLICATION")
        overlay=tmp/"draft"
        shutil.copytree(base.source,overlay)
        originals={f["path"]:f["revision"] for f in base.files}
        for change in request.get("changes",[]):
            path,content=change["path"],change["content"]
            prior=originals.get(path)
            require(prior==change.get("revision"),"Source revision changed","STALE_APPLICATION")
            require(prior is not None or python_path(path),"Only new Python source files are supported")
            target=overlay/path
            require(target.parent.is_dir(),"Choose an existing package directory")
            raw=content.encode("utf-8")
            validate_text(path,raw)
            target.write_bytes(raw)
        app=Application(overlay)
        app.inspect()
        warnings=[]
        if request.get("action") is not None:
            action=request["action"]
            if action.get("kind")=="rag_contents":
                graph=next((g for g in app.graphs if g["id"]==action["graph"]),None)
                require(graph and graph.get("rag"),"Коллекция недоступна. Обновите схему.")
                print(json.dumps(rag_contents(app,graph),ensure_ascii=False,separators=(",",":")))
                return
            if action.get("kind")=="rag_preview":
                require(any(g["id"]==action["graph"] for g in app.graphs),"Выберите граф заново.")
                query=action.get("question")
                require(isinstance(query,str) and 0<len(query.strip())<=2000,"Введите вопрос длиной до 2000 символов.")
                try:
                    preview=RAG_RUNTIME["preview"](query,action.get("documents"),action.get("collection"),
                                                  action.get("top_k"),action.get("threshold"))
                except ValueError as exc:
                    raise EditError("INVALID_COLLECTION",str(exc)) from exc
                print(json.dumps({"rag_preview":preview},ensure_ascii=False,separators=(",",":")))
                return
            visual=VisualEdit(app,request["action"])
            visual.apply()
            after=Application(overlay)
            after.inspect()
            visual.verify(after)
            app=after
            warnings=list(dict.fromkeys(visual.warnings))
        changes=file_changes(base,app,base.source)
        require(len(changes)<=40,"Too many changed files")
        digest=hashlib.sha256(json.dumps([base.revision,[{k:v for k,v in c.items() if k!="diff"} for c in changes]],
                                       ensure_ascii=False,separators=(",",":"),sort_keys=True).encode()).hexdigest()
        result=dict(base_revision=base.revision,revision=app.revision,plan_id=digest,changes=changes,
                    warnings=warnings,preview=project_result(app,None,dict(engine="ast",status="draft"),meta))
        print(json.dumps(result,ensure_ascii=False,separators=(",",":")))
    except EditError as error:
        print(json.dumps(dict(error=dict(code=error.code,message=error.message)),ensure_ascii=False))
    except (SyntaxError,ValueError,UnicodeError,TypeError,KeyError,AttributeError,OSError) as exc:
        print(json.dumps(dict(error=dict(code="INVALID_APPLICATION_CODE",message=type(exc).__name__))))
