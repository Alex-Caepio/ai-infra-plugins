"""RAG operations for Python StateGraph. Only the bundled runtime executes.

Project code, including its copy of the adapter, is inspected as syntax. Keep
document text out of ordinary inspect results and return it only on request.
"""

_RAG_OPTIONS = ("collection", "documents", "top_k", "threshold", "question_field", "answer_field")
_RAG_NAMES = {key.upper() for key in _RAG_OPTIONS}
_RAG_FIELDS = dict(index_version="str", hits="list[dict]", context_ids="list[str]",
                   status="str", citations="list[str]")
_AGENTIC_FIELDS = dict(rag_decision="str", rag_query="str", rag_attempts="int", rag_call_id="str")
_INTERACTIVE_FIELDS = dict(rag_original_question="str", rag_clarification="str")
_KB_KEYS = {"backend", "index_version", "model_id", "dimensions", "documents"}


def _clarify_routes(retrieve):
    return {"search": retrieve, "end": "__end__"}


def _vector_version(ref, collection, top_k, threshold):
    # Pinned PostgreSQL bindings carry metadata only. Never accept document
    # text, database credentials, or an arbitrary path in place of a version.
    if set(ref) != _KB_KEYS or ref["backend"] != "pgvector":
        raise ValueError("Неверная ссылка на базу знаний.")
    if not isinstance(collection, str) or not collection.strip() or len(collection) > 80 or not collection.isprintable():
        raise ValueError("Выберите коллекцию.")
    version = ref["index_version"]
    if (not isinstance(version, str) or not version.startswith(collection + "@")
            or len(version) != len(collection) + 25 or any(c not in "0123456789abcdef" for c in version[-24:])):
        raise ValueError("Выберите опубликованную версию коллекции.")
    docs = ref["documents"]
    if (not isinstance(docs, list) or not 1 <= len(docs) <= 10
            or any(not isinstance(d, dict) or set(d) != {"name", "bytes"}
                   or not isinstance(d["name"], str) or not d["name"].isprintable()
                   or not 1 <= len(d["name"]) <= 180 or "/" in d["name"] or "\\" in d["name"]
                   or type(d["bytes"]) is not int or not 1 <= d["bytes"] <= 65536 for d in docs)):
        raise ValueError("Ожидаются только имена и размеры документов из базы знаний.")
    if (not isinstance(ref["model_id"], str) or not ref["model_id"].isprintable() or not 1 <= len(ref["model_id"]) <= 160
            or type(ref["dimensions"]) is not int or not 1 <= ref["dimensions"] <= 16000):
        raise ValueError("Проверьте параметры модели эмбеддингов.")
    if type(top_k) is not int or not 1 <= top_k <= 8 or type(threshold) not in (int, float) or not -1 <= threshold <= 1:
        raise ValueError("Выберите 1–8 фрагментов и порог сходства от −1 до 1.")
    return version


def _rag_version(config):
    for key in ("question_field", "answer_field"):
        field = config[key]
        if not isinstance(field, str) or not field.isidentifier() or field in _RAG_FIELDS:
            raise ValueError("Выберите строковое поле State для вопроса и для ответа.")
    if config["question_field"] == config["answer_field"]:
        raise ValueError("Входной вопрос и ответ должны храниться в разных полях State.")
    if isinstance(config["documents"], dict):
        return _vector_version(config["documents"], config["collection"], config["top_k"], config["threshold"])
    return RAG_RUNTIME["validate_collection"](
        config["documents"], config["collection"], config["top_k"], config["threshold"])


def _rag_literals(app, path):
    module = app.modules.get(module_name(path))
    if not module or module[0] != path:
        return None
    values = {}
    for stmt in module[1].body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            key = stmt.targets[0].id
            if key in values:
                return None
            if key in _RAG_NAMES:
                values[key] = stmt.value
    if len(values) == len(_RAG_OPTIONS):
        # A second assignment in a branch, or an in-place update, makes the
        # value at invocation time ambiguous. Leave that module to the editor.
        bindings = [node for node in ast.walk(module[1]) if isinstance(node, ast.Name)
                    and node.id in _RAG_NAMES and isinstance(node.ctx, (ast.Store, ast.Del))]
        if len(bindings) != len(_RAG_NAMES):
            return None
        return {key.lower(): value for key, value in values.items()}


def _rag_wrapper(app, graph, name):
    # The wrapper captures the registered function as a default argument. Resolve
    # that expression against the lexical scope of its definition, never its label.
    site = app.sites[graph["id"]]
    entry = site["nodes"].get(name)
    if not entry:
        return None
    module, scope = site["module"], site["scope"]
    _, _, first, action = entry
    wrapper = app.target(module, scope, action or first)
    if not wrapper or not isinstance(wrapper[1], FUNCTIONS):
        return None
    fn = wrapper[1]
    if len(fn.args.defaults) != 1 or len(fn.body) != 1 or not isinstance(fn.body[0], ast.Return):
        return None
    call = fn.body[0].value
    if isinstance(call, ast.Await):
        call = call.value
    if isinstance(call, ast.Call):
        return fn, call


def _rag_original(app, graph, name, path, agentic):
    wrapper = _rag_wrapper(app, graph, name)
    if not wrapper:
        return None
    fn, call = wrapper
    site = app.sites[graph["id"]]
    module, scope = site["module"], site["scope"]
    helper = app.target(module, scope, call.func)
    update = "agentic_answer_update" if agentic else "answer_update"
    if (not helper or app.symbols[helper[0]]["source"]["path"] != path
            or helper[1].name not in (update, "async_" + update)):
        return None
    return app.target(module, scope, fn.args.defaults[0])


def inspect_rag(app, graph):
    """Recover the managed block from actual callback bindings and route labels."""
    nodes = {node["id"]: node for node in graph["nodes"]}

    def defined(cb, name, path):
        return (cb.get("definition", {}).get("path") == path
                and app.symbols.get(cb.get("symbol"), {}).get("label") == name)

    def targets_from(source, router, path):
        edges = [e for e in graph["edges"] if e["source"] == source]
        if not all(defined(e.get("router", {}), router, path) for e in edges):
            return {}
        targets = {e.get("label"): e["target"] for e in edges}
        return targets if len(targets) == len(edges) else {}

    for retrieve, node in nodes.items():
        path = node["callback"].get("definition", {}).get("path")
        agentic = defined(node["callback"], "agentic_retrieve", path)
        if not path or not (agentic or defined(node["callback"], "retrieve", path)):
            continue
        literals = _rag_literals(app, path)
        if not literals:
            continue
        targets = targets_from(retrieve, "agentic_route" if agentic else "route", path)
        if set(targets) != ({"found", "empty", "retry"} if agentic else {"found", "empty"}):
            continue
        answer, clarify = targets.get("found"), targets.get("empty")
        if clarify not in nodes:
            continue
        clarification = nodes[clarify]["callback"]
        interactive = agentic and defined(clarification, "interactive_clarify", path)
        if interactive:
            if targets_from(clarify, "clarify_route", path) != _clarify_routes(retrieve):
                continue
        elif not defined(clarification, "clarify", path):
            continue
        if agentic:
            refine = targets["retry"]
            if (refine not in nodes or not defined(nodes[refine]["callback"], "refine", path)
                    or targets_from(refine, "refine_route", path) != {"search": retrieve, "empty": clarify}):
                continue
            decision = "interactive_decide" if interactive else "decide"
            decisions = [key for key, n in nodes.items() if defined(n["callback"], decision, path)
                         and targets_from(key, "decision_route", path) == {"search": retrieve, "direct": answer}]
            if len(decisions) != 1:
                continue
            decide = decisions[0]
        original = _rag_original(app, graph, answer, path, agentic)
        if not original or not isinstance(original[1], FUNCTIONS):
            continue
        try:
            config = {k: ast.literal_eval(v) for k, v in literals.items()}
            version = _rag_version(config)
        except (ValueError, TypeError, RecursionError, OverflowError):
            app.warn(path, "Динамические или некорректные параметры RAG. Откройте настройки в Python.")
            continue
        question, output = config["question_field"], config["answer_field"]
        docs = config.pop("documents")
        if isinstance(docs, dict):
            config.update({k: docs[k] for k in ("backend", "model_id", "dimensions")})
            metadata = docs["documents"]
        else:
            metadata = [dict(name=d["name"], bytes=len(d["text"].encode())) for d in docs]
        graph["rag"] = dict(**config, path=path, retrieve=retrieve, answer=answer, clarify=clarify,
                            original=original[0], index_version=version, interactive=interactive,
                            documents=metadata, strategy="agentic" if agentic else "classic")
        # These adapters use indirect dictionary keys. Resolve their contracts
        # only when the bindings and all six literal parameters are known.
        access = analyze_access(original[1])
        node["callback"]["access"] = dict(reads=[question], writes=[*_RAG_FIELDS, output], partial=False)
        clarification["access"] = dict(reads=[], writes=[output, "citations"], partial=False)
        nodes[answer]["callback"]["access"] = dict(
            reads=sorted(set(access["reads"]) | {question, "hits", "context_ids", "index_version"}),
            writes=sorted((set(access["writes"]) - {question} - _RAG_FIELDS.keys()) | {output, "citations"}),
            partial=access["partial"])
        if agentic:
            graph["rag"].update(decide=decide, refine=refine)
            nodes[decide]["callback"]["access"] = dict(
                reads=[question], writes=[*_RAG_FIELDS, *_AGENTIC_FIELDS], partial=False)
            if interactive:
                nodes[decide]["callback"]["access"]["writes"].extend(_INTERACTIVE_FIELDS)
                clarification["access"] = dict(
                    reads=["status", "rag_decision", "rag_attempts", "rag_original_question",
                           "rag_query", "rag_clarification"],
                    writes=[question, output, *_RAG_FIELDS, *_AGENTIC_FIELDS, "rag_clarification"],
                    partial=False)
            node["callback"]["access"] = dict(
                reads=list(_AGENTIC_FIELDS), writes=[*_RAG_FIELDS, "rag_attempts", "rag_decision", output],
                partial=False)
            nodes[refine]["callback"]["access"] = dict(
                reads=[question, "rag_query", "rag_attempts", "status"],
                writes=["rag_query", "rag_decision", "rag_call_id", "status"], partial=False)
            response = nodes[answer]["callback"]["access"]
            response["reads"] = sorted(set(response["reads"]) | {"rag_decision", "status"})
            response["writes"] = sorted(set(response["writes"]) | {"status"})
        return


def rag_contents(app, graph):
    require(graph and graph.get("rag"), "Выберите граф с настроенным поиском.")
    literals = _rag_literals(app, graph["rag"]["path"])
    require(literals, "Откройте параметры коллекции в Python.")
    docs = ast.literal_eval(literals["documents"])
    require(isinstance(docs, list), "Откройте документы в базе знаний PostgreSQL.")
    return dict(documents=docs, chunks=RAG_RUNTIME["chunk_metadata"](docs))


def _rag_options(edit, previous=None):
    rag = edit.graph.get("rag") or {}
    current = rag.get("strategy", "classic")
    strategy = edit.action.get("strategy", current)
    require(strategy in ("classic", "agentic"), "Выберите Classic RAG или Agentic RAG.")
    require(strategy == current or current == "classic",
            "Чтобы убрать выбор агента из этого графа, отредактируйте переходы в Python.")
    interactive = edit.action.get("interactive", rag.get("interactive", False))
    require(type(interactive) is bool and (not interactive or strategy == "agentic"),
            "Интерактивное уточнение доступно только для Agentic RAG.")
    require(interactive or not rag.get("interactive"),
            "Чтобы отключить интерактивное уточнение, отредактируйте переходы в Python.")
    if interactive and not rag.get("interactive"):
        edit.warnings.append("После пустого поиска граф может ждать уточнения. Вне Workbench для продолжения "
                             "нужны checkpointer, тот же thread_id и Command(resume=...).")
    config = dict(previous or {})
    for key in _RAG_OPTIONS:
        if key in edit.action:
            config[key] = edit.action[key]
    backend = edit.action.get("backend")
    require(backend in (None, "pgvector", "lexical"), "Неизвестный способ поиска.")
    if backend == "pgvector":
        prior = (previous or {}).get("documents")
        ref = dict(prior) if isinstance(prior, dict) else {}
        ref.update({k: edit.action[k] for k in _KB_KEYS if k in edit.action})
        config["documents"] = ref
    elif backend == "lexical" or "documents" in edit.action:
        require(isinstance(config.get("documents"), list), "Выберите документы для локального поиска.")
    require(all(key in config for key in _RAG_OPTIONS), "Заполните все параметры поиска и выберите поля State.")
    try:
        version = _rag_version(config)
    except ValueError as exc:
        raise EditError("INVALID_RAG", str(exc)) from exc
    schema = edit.graph["schemas"].get("state")
    require(schema and schema.get("definition") and not schema["partial"],
            "Для вставки RAG нужен доступный класс State на основе TypedDict.")
    types = {f["name"]: f["annotation"] for f in schema["fields"]}
    for field in (config["question_field"], config["answer_field"]):
        annotation = types.get(field, "").strip("'\"")
        require(annotation in ("str", "NotRequired[str]", "Required[str]", "typing.NotRequired[str]", "typing.Required[str]"),
                f"Поле State {field} должно иметь тип str без редьюсера.")
    edit.check_rag = {key: config[key] for key in _RAG_OPTIONS if key != "documents"}
    edit.check_rag.update(index_version=version, strategy=strategy, interactive=interactive)
    return config


def _rag_value(value):
    # JSON string quoting is valid Python for the validated string-only
    # dictionaries. One entry per line keeps document diffs independent.
    if isinstance(value, list):
        return "[\n" + "".join("    " + lit(doc) + ",\n" for doc in value) + "]"
    return lit(value)


def configure_rag(edit):
    rag = edit.graph.get("rag")
    require(rag, "Блок RAG не найден. Проверьте функцию ответа и настройки в Python.")
    literals = _rag_literals(edit.app, rag["path"])
    old = {k: ast.literal_eval(v) for k, v in literals.items()}
    new = _rag_options(edit, old)
    require(all(new[key] == old[key] for key in ("question_field", "answer_field")),
            "Чтобы поменять поля RAG, согласуйте их с функцией ответа в редакторе Python.")
    patch = edit.for_path(rag["path"])
    upgrade = (rag["strategy"] != edit.check_rag["strategy"]
               or rag["interactive"] != edit.check_rag["interactive"])
    if (upgrade or isinstance(new["documents"], dict)) and b"def _knowledge(" not in patch.raw:
        # Upgrade the original Classic adapter only if its runtime is intact.
        first = min(v.lineno for v in literals.values())
        end = patch.starts[first-1]
        old_source = patch.raw[:end].replace(b"\r\n", b"\n").rstrip()
        require(hashlib.sha256(old_source).hexdigest() == "ec7775a9e32943fc0f09f5e2e067fbf1bb956aedef1e7f3a1366e2885d57fbbb",
                "Функции поиска изменены в Python. Проверьте адаптер перед переходом на pgvector.")
        patch.put(0, end, (RAG_RUNTIME_SOURCE.rstrip() + "\n\n\n").encode().replace(b"\n", patch.newline))
    if upgrade:
        _upgrade_rag(edit, rag, patch, old, literals)
    for key, value in new.items():
        if old[key] != value:
            patch.replace(literals[key], _rag_value(value).replace("\n", patch.newline.decode()))


def _rag_adapter(config):
    options = "\n".join(f"{key.upper()} = {_rag_value(value)}" for key, value in config.items())
    return RAG_RUNTIME_SOURCE.rstrip() + "\n\n\n" + options + '''


def retrieve(state):
    return retrieve_update(state, QUESTION_FIELD, ANSWER_FIELD, DOCUMENTS, COLLECTION, TOP_K, THRESHOLD)


def route(state):
    return "found" if state["context_ids"] else "empty"


def clarify(state):
    return clarify_update(state, ANSWER_FIELD)
'''


def _rag_extend_state(edit, fields):
    schema = edit.graph["schemas"]["state"]
    conflicts = sorted({f["name"] for f in schema["fields"]} & fields.keys())
    require(not conflicts, "Поля для поиска уже заняты. Переименуйте в State: " + ", ".join(conflicts))
    source = schema["definition"]
    module = module_name(source["path"])
    tree = edit.app.modules[module][1]
    cls = next((node for node in ast.walk(tree) if isinstance(node, ast.ClassDef)
                and node.lineno == source["line"]), None)
    require(cls and any(edit.app.api(module, base) in ("typing.TypedDict", "typing_extensions.TypedDict")
                        for base in cls.bases), "Автоматическое расширение доступно для State на основе TypedDict.")
    require(cls.body[-1].lineno > cls.lineno, "Перенесите поля класса State на отдельные строки.")
    patch = edit.for_path(source["path"])
    # Do not make newly introduced keys required at START.
    optional = any(kw.arg == "total" and isinstance(kw.value, ast.Constant)
                   and kw.value.value is False for kw in cls.keywords)
    if not optional:
        require(not cls.decorator_list, "Добавьте поля State вручную для класса с декоратором.")
        require(cls in tree.body, "Вынесите класс State на уровень модуля или укажите total=False.")
        if edit.app.imports[module].get("_RagOptional") != "typing.NotRequired":
            require(b"_RagOptional" not in patch.raw, "Псевдоним _RagOptional уже занят в модуле State.")
            patch.before(cls, ["from typing import NotRequired as _RagOptional", ""])
    last = cls.body[-1]
    indent = patch.lines[last.lineno-1][:last.col_offset]
    end = patch.starts[last.end_lineno]
    lines = []
    for key, annotation in fields.items():
        field_type = annotation if optional else f"_RagOptional[{annotation}]"
        lines.append(indent + f"{key}: {field_type}".encode())
    prefix = b"" if patch.raw[:end].endswith(b"\n") else patch.newline
    patch.put(end, end, prefix + patch.newline.join(lines) + patch.newline)


def _rag_answer(edit, answer, config, fields, agentic):
    site = edit.site
    entry = site["nodes"].get(answer)
    require(entry, "Выберите переход к явно зарегистрированной функции ответа.")
    stmt, call, first, action = entry
    callback = action or first
    original = edit.app.target(site["module"], site["scope"], callback)
    require(original and isinstance(original[1], FUNCTIONS), "Укажите именованную функцию ответа с аргументом State.")
    fn = original[1]
    args = fn.args
    positional = args.posonlyargs + args.args
    require(positional and len(positional) - len(args.defaults) <= 1 and None not in args.kw_defaults
            and not any(arg.arg in ("config", "store", "writer", "runtime")
                        for arg in positional[1:] + args.kwonlyargs)
            and not any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(fn)),
            "Для вставки нужна функция ответа, которая принимает State без дополнительных параметров LangGraph и возвращает словарь.")
    cb = next(n["callback"] for n in edit.graph["nodes"] if n["id"] == answer)
    require(not cb.get("dynamic_route") and not cb.get("interrupt"),
            "Для Command или interrupt подключите поиск вручную в Python.")
    access = cb["access"]
    question, output = config["question_field"], config["answer_field"]
    require(access["partial"] or question in access["reads"] or output in access["reads"],
            "Функция ответа должна читать вопрос или текст из выбранных полей State.")
    require(output in access["writes"] or (not access["writes"] and access["partial"]),
            "Функция ответа не возвращает выбранное поле State. Проверьте функцию и поле ответа.")
    require(not set(access["writes"]).intersection(fields),
            "Функция ответа обновляет служебные поля поиска. Переименуйте их перед вставкой RAG.")
    async_fn = isinstance(fn, ast.AsyncFunctionDef)
    update = "agentic_answer_update" if agentic else "answer_update"
    name = "_rag_answer"
    edit.patch.before(stmt, [
        f"{'async ' if async_fn else ''}def {name}(state, original={edit.patch.expression(callback)}):",
        f"    return {'await ' if async_fn else ''}_rag.{'async_' if async_fn else ''}{update}(",
        "        state, original, _rag.QUESTION_FIELD, _rag.ANSWER_FIELD, _rag.DOCUMENTS, _rag.COLLECTION",
        "    )",
        "",
    ])
    if action is None:
        keyword = "action=" if any(kw.arg == "node" for kw in call.keywords) else ""
        name = f"{lit(answer)}, {keyword}{name}"
    edit.patch.replace(callback, name)


def _rag_extensions(agentic, interactive):
    """Fields and runtime fragments to append in the same migration."""
    fields, source = {}, ""
    if agentic:
        fields.update(_AGENTIC_FIELDS)
        source += "\n\n" + AGENTIC_RUNTIME_SOURCE.strip() + "\n"
    if interactive:
        fields.update(_INTERACTIVE_FIELDS)
        source += "\n\n" + INTERACTIVE_RUNTIME_SOURCE.strip() + "\n"
    return fields, source


def _wire_rag(edit, edge, stmt, value, retrieve, clarify, answer, upgrade=False):
    """Keep the incoming branch or join intact and insert nodes before that edge."""
    _, builder = edit.insertion()
    agentic = edit.check_rag["strategy"] == "agentic"
    interactive = edit.check_rag["interactive"]
    entry = retrieve
    registrations, lines = [], []

    def conditional(source, router, targets):
        lines.append(f'{builder}.add_conditional_edges({lit(source)}, _rag.{router}, {lit(targets)})')
        edit.expected_edges.extend((lit(source), target, "conditional", label) for label, target in targets.items())

    routes = {"found": answer, "empty": clarify}
    if agentic:
        decide, refine = edit.new_name("decide"), edit.new_name("refine")
        entry = decide
        decision = "interactive_decide" if interactive else "decide"
        registrations.extend([f'{builder}.add_node("decide", _rag.{decision})',
                              f'{builder}.add_node("refine", _rag.refine)'])
        edit.expected_nodes.update((decide, refine))
        edit.check_rag.update(decide=decide, refine=refine)
        conditional(decide, "decision_route", {"search": retrieve, "direct": answer})
        routes["retry"] = refine
        edit.warnings.append("Agentic RAG использует модель для выбора маршрута. Возможны два поиска на вопрос.")
    if not upgrade:
        callback = "agentic_retrieve" if agentic else "retrieve"
        clarification = "interactive_clarify" if interactive else "clarify"
        registrations.extend([f'{builder}.add_node("retrieve", _rag.{callback})',
                              f'{builder}.add_node("clarify", _rag.{clarification})'])
        edit.expected_nodes.update((retrieve, clarify))
        conditional(retrieve, "agentic_route" if agentic else "route", routes)
        if interactive:
            conditional(clarify, "clarify_route", _clarify_routes(retrieve))
        else:
            lines.append(f'{builder}.add_edge("clarify", "__end__")')
            edit.expected_edges.append((lit(clarify), "__end__", "edge", ""))
    if agentic:
        conditional(refine, "refine_route", {"search": retrieve, "empty": clarify})
    edit.patch.before(stmt, registrations)
    edit.patch.replace(value, lit(entry))
    edit.add_lines(lines)
    edit.expected_edges.remove(edge_signature(edge))
    edit.expected_edges.append(edge_signature(dict(edge, target=entry)))
    edit.check_rag.update(answer=answer, retrieve=retrieve, clarify=clarify)


def _upgrade_rag(edit, rag, patch, old, literals):
    # Only migrate a generated adapter. Preserve literal edits and limit all
    # graph changes to the previously verified callback and edge sites.
    add_agentic = rag["strategy"] == "classic"
    interactive = edit.check_rag["interactive"]
    message = "Код RAG изменён. Проверьте адаптер и переходы в Python перед обновлением."
    end = patch.starts[min(v.lineno for v in literals.values())-1]
    source = patch.raw.replace(b"\r\n", b"\n").decode().rstrip()
    if b"def _knowledge(" not in patch.raw:
        # configure_rag already verified and scheduled this legacy update.
        source = RAG_RUNTIME_SOURCE.rstrip() + "\n\n\n" + patch.raw[end:].replace(b"\r\n", b"\n").decode().rstrip()
    _, existing = _rag_extensions(agentic=rag["strategy"] == "agentic", interactive=False)
    require(source == (_rag_adapter(old) + existing).rstrip(), message)
    fields, extension = _rag_extensions(add_agentic, interactive)
    callback = next(n["callback"] for n in edit.graph["nodes"] if n["id"] == rag["answer"])
    require(callback.get("definition", {}).get("path") == edit.path
            and not set(callback["access"]["writes"]).intersection(fields), message)
    _rag_extend_state(edit, fields)
    patch.put(len(patch.raw), len(patch.raw), extension.encode().replace(b"\n", patch.newline))
    if add_agentic:
        _upgrade_agentic(edit, rag, message)
    if interactive:
        _upgrade_clarification(edit, rag, message)


def _upgrade_clarification(edit, rag, message):
    # Replace only the generated callbacks and the terminal edge. Node names
    # may have changed, and comments around the original calls must survive.
    _, builder = edit.insertion()
    clarify, retrieve = rag["clarify"], rag["retrieve"]
    for role in ("clarify", "decide"):
        if role not in rag:  # Classic upgrades already registered the new decision.
            continue
        node = edit.site["nodes"].get(rag[role])
        require(node and dotted(node[3]) == "_rag." + role, message)
        edit.patch.replace(node[3], "_rag.interactive_" + role)
    edges = edit.graph["edges"]
    incoming = [e["source"] for e in edges if e["target"] == clarify]
    outgoing = [i for i, e in enumerate(edges) if e["source"] == clarify]
    require(len(incoming) == (2 if "refine" in rag else 1)
            and len(outgoing) == 1 and outgoing[0] in edit.site["edges"]
            and not any(e["kind"] == "dynamic" or (e["kind"] == "join" and clarify in e["source"])
                        for e in edges), message)
    index = outgoing[0]
    _, call, target, _ = edit.site["edges"][index]
    require(dotted(call.func) == builder + ".add_edge" and len(call.args) == 2 and not call.keywords
            and isinstance(call.args[0], ast.Constant) and call.args[0].value == clarify
            and isinstance(target, ast.Constant) and target.value == "__end__", message)
    routes = _clarify_routes(retrieve)
    edit.patch.replace(call.func, builder + ".add_conditional_edges")
    edit.patch.replace(target, "_rag.clarify_route, " + lit(routes))
    edit.expected_edges.remove(edge_signature(edges[index]))
    edit.expected_edges.extend((lit(clarify), dest, "conditional", label) for label, dest in routes.items())


def _upgrade_agentic(edit, rag, message):
    retrieve, answer, clarify = rag["retrieve"], rag["answer"], rag["clarify"]
    edges = edit.graph["edges"]
    incoming = [i for i, e in enumerate(edges) if e["target"] == retrieve]
    outgoing = [i for i, e in enumerate(edges) if e["source"] == retrieve]
    sites = edit.site["edges"]
    require(len(incoming) == 1 and len(outgoing) == 2 and all(i in sites for i in incoming + outgoing)
            and not any(e["kind"] == "dynamic" for e in edges)
            and sum(e["target"] == answer for e in edges) == 1, message)
    stmt, _, value, _ = sites[incoming[0]]
    _, route, _, pair = sites[outgoing[0]]
    router = expr_argument(route, 1, "path")
    node = edit.site["nodes"].get(retrieve)
    require(value is not None and pair and sites[outgoing[1]][1] is route and dotted(router) == "_rag.route"
            and node and dotted(node[3]) == "_rag.retrieve", message)
    _, call = _rag_wrapper(edit.app, edit.graph, answer)
    require(dotted(call.func) in ("_rag.answer_update", "_rag.async_answer_update"), message)
    edit.patch.replace(call.func, dotted(call.func).replace("answer_update", "agentic_answer_update"))
    edit.patch.replace(node[3], "_rag.agentic_retrieve")
    edit.patch.replace(router, "_rag.agentic_route")
    edit.patch.insert_item(pair[0], '"retry": "refine"')
    edit.expected_edges.append((lit(retrieve), "refine", "conditional", "retry"))
    _wire_rag(edit, edges[incoming[0]], stmt, value, retrieve, clarify, answer, upgrade=True)


def insert_rag(edit):
    require(not edit.graph.get("rag"), "Поиск уже подключён. Выберите его настройки на схеме.")
    edge, (stmt, _, value, _) = edit.edge_at()
    answer = edge["target"]
    require(value is not None and answer != "__end__" and edge["kind"] in ("conditional", "edge", "join"),
            "Выберите входящий переход к узлу ответа.")
    require(sum(e["target"] == answer for e in edit.graph["edges"]) == 1
            and not any(e["kind"] == "dynamic" for e in edit.graph["edges"]),
            "Узел ответа должен иметь один вход. Для выбранной ветки выделите отдельный узел ответа.")
    retrieve, clarify = edit.new_name("retrieve"), edit.new_name("clarify")
    config = _rag_options(edit)
    path = Path(edit.path).with_name("builder_rag.py").as_posix()
    module = module_name(path)
    require(module not in edit.app.modules and not (edit.app.source/path).exists()
            and all(identifier(p) for p in module.split(".")),
            "Нужен свободный модуль builder_rag.py рядом с файлом графа.")
    tree = edit.app.modules[edit.site["module"]][1]
    reserved = {"_rag", "_rag_answer"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            name = node.id
        elif isinstance(node, ast.alias):
            name = node.asname or node.name.partition(".")[0]
        elif isinstance(node, ast.arg):
            name = node.arg
        elif isinstance(node, FUNCTIONS + (ast.ClassDef,)):
            name = node.name
        else:
            continue
        require(name not in reserved, f"Имя {name} занято в модуле графа. Переименуйте его перед вставкой RAG.")

    agentic = edit.check_rag["strategy"] == "agentic"
    extra, extension = _rag_extensions(agentic, edit.check_rag["interactive"])
    fields = _RAG_FIELDS | extra
    _rag_extend_state(edit, fields)
    _rag_answer(edit, answer, config, fields, agentic)
    edit.new_files[path] = _rag_adapter(config) + extension
    edit.add_imports([f"import {module} as _rag"])
    _wire_rag(edit, edge, stmt, value, retrieve, clarify, answer)
    if isinstance(config["documents"], dict):
        edit.warnings.append("В builder_rag.py сохранятся имена файлов и ссылка на версию PostgreSQL. Для запуска нужен доступ к той же базе знаний.")
    else:
        edit.warnings.append("Копии выбранных документов сохранятся в builder_rag.py. Проверьте их перед публикацией проекта.")
