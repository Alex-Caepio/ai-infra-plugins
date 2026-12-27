"""Static architecture patterns. Embedded after application.py, never imports a project."""
from collections import defaultdict
import re


def _arch_reachable(starts, links, exclude=()):
    seen = set()
    pending = list(starts)
    while pending:
        node = pending.pop()
        if node not in seen and node not in exclude:
            seen.add(node)
            pending.extend(links.get(node, ()))
    return seen


def _arch_cycles(nodes, out, incoming):
    """Count cyclic strongly connected components, including self-loops, once each."""
    seen, order = set(), []
    for node in nodes:
        stack = [(node, False)]
        while stack:
            name, done = stack.pop()
            if done:
                order.append(name)
            elif name not in seen:
                seen.add(name)
                stack.append((name, True))
                stack.extend((child, False) for child in out[name] if child in nodes)
    # Reserved endpoints and undeclared routes are never intermediate vertices.
    seen = set(incoming).difference(nodes)
    for name in reversed(order):
        if name not in seen:
            group = _arch_reachable([name], incoming, seen) & nodes.keys()
            seen.update(group)
            if len(group) > 1 or name in out[name]:
                yield group


def _arch_body(root):
    """Walk one lexical body. Unused local helpers do not describe the callback."""
    pending = list(reversed(root.body)) if isinstance(root, FUNCTIONS + (ast.Module,)) else [root]
    while pending:
        item = pending.pop()
        if isinstance(item, FUNCTIONS + (ast.ClassDef,)):
            continue
        yield item
        pending.extend(reversed(list(ast.iter_child_nodes(item))))


class _ArchitectureReader:
    def __init__(self, app):
        self.app = app
        self.symbols = {ident: (module, qual, fn) for (module, qual), defs in app.defs.items()
                        for ident, fn in defs if isinstance(fn, FUNCTIONS)}
        self.bindings, self.changed, self.replaced = {}, set(), set()
        self.parameters = set()
        self.remaining = 300_000

    def binding(self, module, scope, name):
        key = (module, scope)
        if key not in self.bindings:
            values = self.bindings[key] = {}
            defs = self.app.defs.get(key, [])
            root = defs[0][1] if scope and len(defs) == 1 else self.app.modules[module][1]
            if isinstance(root, ast.ClassDef):
                return None
            if isinstance(root, FUNCTIONS):
                args = root.args
                for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
                    if arg:
                        self.parameters.add((*key, arg.arg))
            for item in _arch_body(root):
                if self.remaining <= 0:
                    break
                self.remaining -= 1
                target = None
                if isinstance(item, ast.Assign) and len(item.targets) == 1:
                    target = item.targets[0]
                elif isinstance(item, (ast.AnnAssign, ast.AugAssign)):
                    target = item.target
                if isinstance(target, ast.Name):
                    if target.id in values or isinstance(item, ast.AugAssign):
                        self.replaced.add((*key, target.id))
                    else:
                        values[target.id] = item.value
                if (isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute)
                        and item.func.attr in ('append', 'extend', 'insert', 'remove', 'clear', 'pop')):
                    changes = self.changed if item.func.attr in ('append', 'extend', 'insert') else self.replaced
                    changes.add((*key, dotted(item.func.value)))
        return self.bindings[key].get(name)

    def resolve(self, module, scope, expr):
        """Follow a local binding, a renamed import, or a uniquely resolved function."""
        name = dotted(expr)
        if not name:
            return module, scope, expr
        if isinstance(expr, ast.Name):
            level = scope
            while True:
                value = self.binding(module, level, name)
                key = module, level, name
                if key in self.replaced:
                    return module, level, expr
                if value is not None:
                    return module, level, value
                if key in self.parameters:
                    return module, level, expr
                if not level:
                    break
                level = level.rpartition('.')[0]
        imported, _, key = self.app.api(module, expr).rpartition('.')
        if self.app.modules.get(imported):
            value = self.binding(imported, '', key)
            if value is not None:
                return imported, '', value
        target = self.app.target(module, scope, expr)
        if target and target[0] in self.symbols:
            return self.symbols[target[0]]
        return module, scope, expr

    def tool_list(self, module, scope, arg, tools):
        """Return individual tool expressions, keeping a lower bound for append-only lists."""
        unknown = False
        for _ in range(5):
            if not isinstance(arg, (ast.Name, ast.Attribute)):
                break
            old = arg
            name = self.app.api(module, old).split('.')[-1]
            module, scope, arg = self.resolve(module, scope, old)
            key = module, scope, name
            if key in self.replaced:
                tools.add(None)
                return []
            if key in self.changed:
                tools.add(None)
                unknown = True
            if arg is old:
                break
        if not isinstance(arg, (ast.List, ast.Tuple, ast.Set)):
            tools.add(None)
            return [(module, scope, arg)]
        if not arg.elts and not unknown:
            return None
        if len(arg.elts) > 128:
            tools.add(None)
        roots = []
        for item in arg.elts[:128]:
            if isinstance(item, ast.Starred):
                tools.add(None)
                continue
            target = self.app.api(module, item)
            tools.add(target if '.' in target else (module, target or item))
            roots.append((module, scope, item))
        return roots

    def signals(self, module, scope, root, tools):
        """Bounded call traversal starting at a single registered callback or agent."""
        if root is None:
            return {}
        if self.remaining <= 0:
            tools.add(None)
            return {}
        found, seen = {}, set()
        pending = [(module, scope, root, 0)]
        budget = min(self.remaining, 6000)
        while pending and budget > 0 and self.remaining > 0:
            mod, qual, expr, depth = pending.pop()
            if expr is None or expr in seen or depth > 6 or not self.app.modules.get(mod):
                continue
            seen.add(expr)
            path = self.app.modules[mod][0]
            if isinstance(expr, (ast.Name, ast.Attribute)):
                pending.append((*self.resolve(mod, qual, expr), depth + 1))
            for call in _arch_body(expr):
                if self.remaining <= 0 or budget <= 0:
                    break
                budget -= 1
                self.remaining -= 1
                if not isinstance(call, ast.Call):
                    continue
                api = self.app.api(mod, call.func)
                method = call.func.attr if isinstance(call.func, ast.Attribute) else api.split('.')[-1]
                receiver = api.split('.')[-2].lower() if '.' in api else ''
                loc = ref(path, call)

                def mark(signal):
                    found.setdefault(signal, loc)

                if api in ('langgraph.types.interrupt', 'langchain.agents.middleware.HumanInTheLoopMiddleware'):
                    mark('human')
                if api == 'langgraph.types.Send':
                    mark('send')
                if api == 'langgraph.types.Command' and _argument(call, 'goto') is not None:
                    mark('command')
                if api in ('asyncio.create_task', 'asyncio.ensure_future', 'asyncio.to_thread'):
                    mark('background')
                if method in ('start', 'finish', 'write_data'):
                    mark(method)
                if method in ('Safeguard', 'Guardrails', 'Guardrail', 'PIIMiddleware', 'ModerationMiddleware'):
                    mark('guard')
                if api.startswith('langchain_mcp_adapters.') and method in ('MultiServerMCPClient', 'load_mcp_tools'):
                    mark('mcp')
                invoke = method in ('invoke', 'ainvoke', 'stream', 'astream', 'batch', 'abatch')
                if (method.endswith('Retriever') or method in ('as_retriever', 'create_retriever_tool',
                        'get_relevant_documents', 'aget_relevant_documents', 'similarity_search',
                        'asimilarity_search', 'similarity_search_with_score') or (invoke and 'retriever' in receiver)):
                    mark('retrieval')
                if (method in ('get_model', 'init_chat_model', 'bind_tools', 'with_structured_output')
                        or (method.startswith('Chat') and api.startswith('langchain'))
                        or (invoke and re.search(r'(^|_)(llm|model|chat)($|_)', receiver))):
                    mark('model')

                agent = api in _AGENT_BUILDERS
                supervisor = _TEAM_BUILDERS.get(api) == 'supervisor'
                tool_node = api in ('langgraph.prebuilt.ToolNode', 'langgraph.prebuilt.tool_node.ToolNode')
                if agent:
                    mark('agent')
                    if method == 'create_react_agent':
                        mark('react')
                if agent or supervisor or tool_node or method == 'bind_tools':
                    arg = _argument(call, 'tools', None if supervisor else (1 if agent else 0))
                    if tool_node:
                        mark('tools')
                    if arg is None and (tool_node or any(k.arg is None for k in call.keywords)):
                        tools.add(None)
                    if arg is None or (isinstance(arg, ast.Constant) and arg.value is None):
                        continue
                    roots = self.tool_list(mod, qual, arg, tools)
                    if roots is not None:
                        mark('bound')
                        pending.extend((*item, depth + 1) for item in roots)
                elif method in ('tool', 'from_function', 'create_retriever_tool') and call.args:
                    pending.append((mod, qual, call.args[0], depth + 1))
                elif method not in ('get_model', 'init_chat_model'):
                    target = self.app.target(mod, qual, call.func)
                    if target and target[0] in self.symbols:
                        pending.append((*self.symbols[target[0]], depth + 1))
                    if (invoke or method == 'get_tools') and isinstance(call.func, ast.Attribute):
                        pending.append((mod, qual, call.func.value, depth + 1))
            if {'start', 'finish', 'write_data'} <= found.keys():
                found['background'] = found['write_data']
        if budget <= 0 or self.remaining <= 0:
            tools.add(None)
            self.app.warn(self.app.modules[module][0], 'Architecture analysis limit', root)
        return found


_ARCH_PRIORITY = (
    'hierarchical-supervisor', 'supervisor', 'swarm', 'mcp', 'agentic-rag', 'plan-execute',
    'evaluator-optimizer', 'reflection', 'react', 'rag', 'human-in-the-loop', 'background',
    'functional', 'tool-calling', 'guardrails', 'parallel', 'subgraph', 'router', 'cycle',
    'agent', 'sequential',
)


def _detect_architecture(reader, graph):
    site = reader.app.sites[graph['id']]
    module, scope = site['module'], graph.get('scope', '')
    nodes = {n['id']: n for n in graph['nodes']}
    source = graph['source']
    hints = set(graph.get('architecture_hints', ()))
    patterns, tools = {}, set()

    def add(key, text, loc, names, confidence='high'):
        pattern = patterns.setdefault(key, dict(id=key, confidence=confidence, evidence=[], nodes=set()))
        names = [name for name in names if name in nodes]
        pattern['nodes'].update(names)
        item = dict(text=text, path=loc['path'], line=loc['line'])
        if len(names) == 1:
            owner = nodes[names[0]]
            definition = owner['callback'].get('definition', {})
            if (owner.get('index_symbol') and definition.get('path') == loc['path']
                    and definition['line'] <= loc['line'] <= definition['end_line']):
                item['index_symbol'] = owner['index_symbol']
        if len(pattern['evidence']) < 3 and item not in pattern['evidence']:
            pattern['evidence'].append(item)

    for key, text in (
        ('hierarchical-supervisor', 'Супервизор делегирует работу другому супервизору'),
        ('supervisor', 'create_supervisor координирует агентов'),
        ('swarm', 'create_swarm объединяет агентов'),
        ('functional', 'Точка входа задана декоратором @entrypoint'),
        ('mcp', 'Агент загружает инструменты через клиент MCP'),
        ('react', 'Вызов create_react_agent'),
        ('tool-calling', 'Агенту переданы инструменты'),
    ):
        if key in hints:
            add(key, text, source, nodes)

    out, incoming, plain = defaultdict(set), defaultdict(set), defaultdict(set)
    branches, joins, locations = set(), set(), {}
    callbacks = {}

    def callback_signals(symbol):
        if symbol not in callbacks:
            callbacks[symbol] = reader.signals(*reader.symbols[symbol], tools)
        return callbacks[symbol]

    for edge in graph['edges']:
        start, end = edge['source'], edge['target']
        sources = start if isinstance(start, list) else [start]
        loc = edge['location']
        router = edge.get('router', {})
        command = edge.get('command')
        # A Command may carry only a state update, without routing to another node.
        if edge['kind'] == 'dynamic' and not router and isinstance(start, str):
            symbol = nodes.get(start, {}).get('callback', {}).get('symbol')
            if symbol in reader.symbols:
                signals = callback_signals(symbol)
                command = signals.get('command')
                if not command and 'send' not in signals:
                    continue
                loc = command or signals['send']
        if end == '__dynamic__' and 'tools' in nodes:
            label = router.get('label', '')
            head, _, tail = label.partition('.')
            api = '.'.join(filter(None, (reader.app.imports.get(module, {}).get(head, head), tail)))
            if api in ('langgraph.prebuilt.tools_condition', 'langgraph.prebuilt.tool_node.tools_condition'):
                # Built-in router returns "tools" or END. Keep the editable graph intact.
                end = 'tools'
        for name in sources:
            locations[name, end] = loc
            out[name].add(end)
            incoming[end].add(name)
            if edge['kind'] == 'edge' and edge.get('label') != 'call':
                plain[name].add(end)
            if edge['kind'] in ('conditional', 'dynamic'):
                branches.add(name)
                text = 'Command задаёт следующий узел' if command else 'Условный переход'
                confidence = 'medium' if edge.get('confidence') == 'INFERRED' else 'high'
                add('router', text, loc, [name, end], confidence)
        if len(set(sources)) > 1:
            joins.add((frozenset(sources), end))
            add('parallel', 'Узел ждёт завершения нескольких веток', loc, sources + [end])
        if router.get('dynamic_route') and router.get('symbol') in reader.symbols:
            signals = callback_signals(router['symbol'])
            if 'send' in signals:
                add('parallel', 'Маршрутизатор распределяет работу через Send', signals['send'], sources, 'medium')
    for start, targets in plain.items():
        targets = targets & nodes.keys()
        if len(targets) > 1:
            add('parallel', 'Из одной точки выходят несколько безусловных переходов',
                locations[start, min(targets)], [start, *targets])
    cycles = list(_arch_cycles(nodes, out, incoming))
    for group in cycles:
        start = min(group)
        add('cycle', 'Путь возвращается в исходный узел', locations[start, min(out[start] & group)], group,
            'medium' if hints else 'high')

    # Keep the original syntax for each runnable. Display labels can be truncated.
    steps = []
    if graph['kind'] == 'RunnableSequence':
        stack = [site['call']]
        while stack:
            part = stack.pop()
            if isinstance(part, ast.BinOp) and isinstance(part.op, ast.BitOr):
                stack.extend([part.right, part.left])
            else:
                steps.append(part)
    by_signal = defaultdict(dict)
    words = {}
    rag = graph.get('rag')
    agentic = rag and rag.get('strategy') == 'agentic'
    for index, (name, node) in enumerate(nodes.items()):
        cb = node.get('callback', {})
        loc = node['location']
        label = cb.get('label', '').split('.')[-1]
        words[name] = set(re.findall('[a-z]+', (name + ' ' + (label if label.isidentifier() else '')).lower()))
        expr = site.get('agents', {}).get(name)
        mod = site.get('agent_modules', {}).get(name, module)
        root = (mod, scope, expr)
        if expr is None:
            if name in site.get('nodes', {}):
                _, _, first, action = site['nodes'][name]
                root = (module, scope, action or first)
            elif graph['kind'] == 'LangChain agent' and index == 0:
                root = (module, scope, site['call'])
            elif index < len(steps):
                root = (module, scope, steps[index])
        signals = (callback_signals(cb['symbol']) if cb.get('symbol') in reader.symbols
                   else reader.signals(*root, tools))
        if rag and name == rag['retrieve']:
            loc = cb['definition']
            signals = dict(signals, retrieval=loc)
            if not agentic:
                add('rag', 'Обязательный поиск и ответ по источникам', loc, [name, rag['answer']])
        if agentic and name == rag['decide']:
            # inspect_rag has already resolved the adapter, callbacks and
            # branch labels. A node called "decide" alone is not evidence.
            node['role'] = 'agent'
            by_signal['agent'][name] = cb['definition']
            add('agentic-rag', 'Агент выбирает поиск в базе знаний или прямой ответ',
                locations[name, rag['retrieve']], [name, rag['retrieve'], rag['answer']])
            add('agentic-rag', 'После пустой выдачи агент может изменить запрос или попросить уточнение',
                locations[rag['refine'], rag['retrieve']], [rag['refine'], rag['clarify']])
            if rag.get('interactive'):
                add('agentic-rag', 'Ответ пользователя возобновляет поиск в том же графе',
                    locations[rag['clarify'], rag['retrieve']], [rag['clarify'], rag['retrieve']])
        if rag and name == rag['answer'] and rag['original'] in reader.symbols:
            signals = {**signals, **callback_signals(rag['original'])}
        for key, location in signals.items():
            by_signal[key][name] = location
        if node.get('subgraph'):
            add('subgraph', 'Узел запускает вложенный граф', loc, [name])
        if 'agent' in signals:
            add('agent', 'Фабрика создаёт агента', signals['agent'], [name])
            by_signal['model'][name] = signals['agent']
        if 'react' in signals and 'react' not in hints:
            add('react', 'Вызов create_react_agent', signals['react'], [name])
        if ('bound' in signals or 'tools' in signals) and 'tool-calling' not in hints:
            add('tool-calling', 'Инструменты переданы модели или ToolNode',
                signals.get('bound', signals.get('tools')), [name])
        for signal_name, key, text in (
            ('human', 'human-in-the-loop', 'Выполнение приостанавливается для ответа человека'),
            ('guard', 'guardrails', 'Вызов проверки безопасности'),
            ('background', 'background', 'Запуск задачи или передача сведений о её ходе'),
            ('mcp', 'mcp', 'Вызов адаптера MCP'),
        ):
            if signal_name in signals:
                add(key, text, signals[signal_name], [name])
        default = 'agent' if node['kind'] == 'agent' else 'task'
        node.setdefault('role', next((role for role in ('human', 'guard', 'agent', 'model', 'retrieval', 'tools')
                                     if role in signals), default))

    if site.get('compile'):
        for kw in site['compile'][1].keywords:
            if kw.arg in ('interrupt_before', 'interrupt_after'):
                names = reader.app.literal(kw.value, {})
                if isinstance(names, (str, list)) and names:
                    targets = list(nodes) if names == '*' else names if isinstance(names, list) else [names]
                    add('human-in-the-loop', 'Задана точка остановки ' + kw.arg, graph['compile'], targets)
                    for name in targets:
                        if name in nodes:
                            nodes[name]['role'] = 'human'

    models, retrieval = by_signal['model'], by_signal['retrieval']
    for group in cycles:
        executors = group & by_signal['tools'].keys()
        if executors and (group & models.keys()):
            add('react', 'Модель и ToolNode находятся в одном цикле',
                by_signal['tools'][min(executors)], group)
        judges = {n for n in group if words[n] & {'evaluate', 'evaluator', 'judge', 'grader', 'grade'}}
        critics = {n for n in group if words[n] & {'critique', 'critic', 'reflect', 'reflection', 'review'}}
        writers = {n for n in group if words[n] & {'write', 'draft', 'generate', 'generator', 'revise', 'rewrite', 'optimize', 'improve'}}
        if judges & branches and writers - judges:
            add('evaluator-optimizer', 'После оценки возможен возврат к генерации',
                nodes[min(judges & branches)]['location'], writers | judges, 'medium')
        if critics and writers - critics:
            add('reflection', 'Цикл связывает генерацию и разбор результата',
                nodes[min(critics)]['location'], writers | critics, 'medium')
        for n in sorted(group & branches):
            workers = {w for w in out[n] & group if nodes[w]['role'] == 'agent' or nodes[w].get('subgraph')}
            if len(workers) > 1 and 'supervisor' in words[n] and 'supervisor' not in hints:
                nodes[n]['role'] = 'supervisor'
                add('supervisor', 'Координатор выбирает исполнителя и получает результат',
                    nodes[n]['location'], [n, *workers], 'medium')

    planners = {n for n in nodes if words[n] & {'plan', 'planner'}}
    executors = {n for n in nodes if words[n] & {'execute', 'executor', 'act'}}
    for name in sorted(planners):
        for target in sorted(out[name] & executors):
            replan = {n for n in out[target] & nodes.keys() if words[n] & {'replan', 'replanner'}}
            reads = nodes[target].get('callback', {}).get('access', {}).get('reads', [])
            if replan or 'plan' in reads:
                add('plan-execute', 'Узел исполнения получает план от планировщика',
                    locations[name, target], [name, target, *replan], 'medium')

    upstream = _arch_reachable(models, incoming)
    for name in sorted(upstream & retrieval.keys()):
        add('rag', 'Результаты поиска доступны на пути к модели', retrieval[name], [name])
        if ('react' in patterns and name in patterns['react']['nodes']) or name in by_signal['agent']:
            add('agentic-rag', 'Агент может вызвать инструмент поиска документов', retrieval[name], [name])
            patterns['agentic-rag']['nodes'].update(models)
    if 'rag' in patterns:
        patterns['rag']['nodes'].update(_arch_reachable(retrieval, out) & models.keys())
    if (nodes and not cycles and not branches and not joins and 'parallel' not in patterns
            and all(len(out[n]) <= 1 and len(incoming[n]) <= 1 for n in nodes)
            and (len(nodes) >= 2 or ('__start__' in out and '__end__' in incoming))
            and sum(len(out[n] & nodes.keys()) for n in nodes) == len(nodes) - 1):
        add('sequential', 'Узлы образуют одну последовательность', source, nodes)

    ordered = [patterns[key] for key in _ARCH_PRIORITY if key in patterns]
    for pattern in ordered:
        pattern['nodes'] = [n for n in nodes if n in pattern['nodes']]
    agents = graph.get('agent_count', len(by_signal['agent']) or int(bool(graph.get('registry_ids')) or 'react' in patterns))
    if hints & {'supervisor', 'swarm'} and (graph.get('truncated') or any(
            e['target'] == '__dynamic__' and e.get('label') == 'handoff' for e in graph['edges'])):
        agents = None
        tools.add(None)
    tools_count = None if None in tools or 'mcp' in hints else len(tools)
    metrics = dict(agents=agents, tools=tools_count, cycles=len(cycles), branches=len(branches), joins=len(joins))
    if tools_count is None and tools - {None}:
        metrics['tools_min'] = len(tools - {None})
    graph['architecture'] = dict(
        primary=ordered[0]['id'] if ordered else 'unknown', patterns=ordered,
        metrics=metrics,
    )


def detect_architectures(app):
    reader = _ArchitectureReader(app)
    for graph in app.graphs:
        _detect_architecture(reader, graph)
