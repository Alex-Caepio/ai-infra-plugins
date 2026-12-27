// Each check uses the observed trace as well as a prediction. A wrong answer
// can be retried on the same thread, without paying for a model call.
export function lessons() {
  const has = (frames, name) => frames.some(frame => frame.nodes.includes(name))
  return [
    {
      title: 'StateGraph и маршруты', goal: 'Выполните первый шаг model. Найдите условие, которое ведёт к tools.',
      concept: 'StateGraph задаёт схему вычисления. Узел читает State и возвращает изменённые поля. Ребро выбирает следующий узел. В этом примере model записывает поле status, а маршрутизатор читает его.',
      experiment: 'В graph.py найдите маршрут completed. Предскажите, что случится, если модель сразу вернёт текст. Проверьте прогноз в записи «Один раунд».',
      quiz: 'Где выбирается следующий узел после model?',
      options: ['В add_node при регистрации model', 'В add_conditional_edges по status', 'В редьюсере messages'],
      correct: 1, hint: 'Откройте graph.py. Найдите функцию, которая читает s["status"].',
      check: frames => frames.some(f => f.nodes.includes('model') && f.next.includes('tools')),
    },
    {
      title: 'State и редьюсеры', goal: 'Дойдите до tools. Сравните messages до и после шага, затем откройте state.py.',
      concept: 'Редьюсер объединяет старое значение поля и обновление узла. Без редьюсера одно новое значение обычно заменяет прежнее. В этом графе messages использует add_messages.',
      experiment: 'Сравните ответ функции answer в nodes.py со снимком State после второго вызова model. Какие сообщения пришли из предыдущих шагов?',
      quiz: 'Что сделает add_messages, если придёт сообщение с уже известным ID?',
      options: ['Удалит весь диалог', 'Всегда добавит дубликат', 'Обновит сообщение с этим ID'],
      correct: 2, hint: 'Список сообщений объединяется по ID. На шаге tools у нового сообщения свой ID.',
      check: frames => frames.some(f => f.nodes.includes('tools') && f.state.messages.at(-1)?.type === 'tool'),
    },
    {
      title: 'Цикл и лимит шагов', scenario: 'short',
      concept: 'Ребро tools → model замыкает цикл. Поле rounds считает успешные ходы модели. Граф завершится, когда модель ответит или исчерпает лимит.',
      experiment: 'Включите «Обычный запуск» и посчитайте, сколько раз изменяется rounds за три шага графа.',
      goal: 'Завершите запуск с лимитом в один раунд. Сравните маршрут с первым уроком.',
      quiz: 'Почему в этом запуске граф не вызвал lookup?',
      options: ['В последнем раунде allow_tools равен False', 'Исчезло ребро tools → model', 'Сработал тайм-аут'],
      correct: 0, hint: 'В nodes.py сравните номер хода с max_rounds. Сам граф остался прежним.',
      check: frames => frames.at(-1).state.rounds === 1 && frames.at(-1).state.status === 'completed' && !has(frames, 'tools'),
    },
    {
      title: 'Контрольные точки и ветки', scenario: 'normal',
      concept: 'Checkpoint хранит состояние и список следующих узлов. Просмотр старой точки ничего не выполняет. Вызов aupdate_state создаёт от неё новую ветку.',
      experiment: 'В режиме Python сравните ветки с вопросами hours, returns и delivery. Проверьте, где впервые отличаются ответы инструмента.',
      goal: 'Завершите запуск. Выберите START в истории, создайте ветку с вопросом returns и пройдите её до конца.',
      quiz: 'Что произошло с первым ответом после update_state?',
      options: ['Он стёрт', 'Он остался в исходной ветке', 'Он стал системным сообщением'],
      correct: 1, hint: 'Сравните результаты в списке веток. Новая контрольная точка ссылается на прежнюю.',
      check: (frames, fault, branches) => has(frames, 'update_state') && frames.at(-1).state.status === 'completed' &&
        frames.at(-1).state.question === 'returns' && (!branches || branches.some(b => b.status === 'finished' && b.question !== 'returns')),
    },
    {
      title: 'Команда и подграфы', team: true,
      concept: 'Подграф можно использовать как узел. Внутри каждого рецензента работают check и report. Обе ветки читают один снимок черновика, а родитель получает их обновления одним шагом.',
      experiment: 'Откройте reviewers.py и state.py. Найдите поле note и объясните, почему его нет в State родительского графа.',
      goal: 'Выполните draft и обе проверки. Найдите в reviews два отзыва одной редакции.',
      quiz: 'Когда начинает работать judge?',
      options: ['Сразу после facts', 'Сразу после draft', 'Когда завершены facts и policy'],
      correct: 2, hint: 'Посмотрите на add_edge(list(ROLES), "judge"). Редьюсер merge_reviews сохранит оба результата.',
      check: frames => frames.some(f => f.nodes.includes('facts') && f.nodes.includes('policy') &&
        ['facts', 'policy'].every(role => (f.state.revision + ':' + role) in f.state.reviews)),
    },
    {
      title: 'Прерывание и человек', team: true,
      concept: 'interrupt сохраняет точку ожидания. При продолжении узел запускается с начала. Действия до interrupt могут повториться, поэтому доставку выполняет отдельный узел.',
      experiment: 'Повторите запуск с противоположным решением и сравните последние узлы. Затем выберите «Один раунд». Почему на этот раз не было согласования?',
      goal: 'Дойдите до interrupt, прочитайте вторую редакцию и примите решение. При одобрении выполните deliver.',
      quiz: 'Что передаёт решение при продолжении потока?',
      options: ['Command(resume=…) с ID прерывания', 'Новый вызов с исходным вопросом', 'Увеличение recursion_limit'],
      correct: 0, hint: 'Узел approval повторно входит в функцию. Вызов interrupt возвращает переданный ответ.',
      check: frames => has(frames, 'approval') && frames.at(-1).state.revision === 2 &&
        ['published', 'rejected'].includes(frames.at(-1).state.status),
    },
    {
      title: 'Тайм-аут и повтор', scenario: 'timeout',
      concept: 'TimeoutPolicy ограничивает время одной попытки. RetryPolicy определяет, какие ошибки нужно повторить. В Lab разрешены две попытки по одной секунде.',
      experiment: 'Сравните «Тайм-аут» и «Ошибка связи». Откройте функцию transient в model.py и найдите оба типа исключений.',
      goal: 'Выполните model с тайм-аутом. Сравните число попыток с полем rounds.',
      quiz: 'Сколько раундов записано после успешной второй попытки первого вызова?',
      options: ['Два', 'Один', 'Ни одного'],
      correct: 1, hint: 'Неудачная попытка прервалась до возврата обновления State.',
      check: (frames, fault) => fault === 'timeout' && frames.some(f => f.attempts === 2 && f.state.rounds === 1),
    },
    {
      title: 'Сбой и восстановление', scenario: 'failure',
      concept: 'После исчерпания попыток незавершённый шаг остаётся в контрольной точке. В Lab каждый запрос обрабатывает новый процесс Python. По thread_id он находит историю в SQLite.',
      experiment: 'В режиме Python сохраните ID потока со сбоем, перезагрузите страницу и откройте его по ID. После восстановления сравните первый checkpoint и список сообщений.',
      goal: 'Вызовите сбой, восстановите шаг и завершите граф. В Python поток можно открыть заново между действиями.',
      quiz: 'Что нужно для продолжения после закрытия процесса?',
      options: ['Только текст вопроса', 'Случайный новый thread_id', 'Сохранённые checkpoints и прежний thread_id'],
      correct: 2, hint: 'Посмотрите ID потока и первой контрольной точки. Новый процесс загружает их из SQLite.',
      check: (frames, fault) => fault === 'failure' && frames.at(-1).state.status === 'completed' && !has(frames, 'update_state'),
    },
  ]
}

export function explainStep(frame, template, fault) {
  const { nodes, next, state, interrupt, failure, attempts } = frame
  if (failure) return 'Две попытки исчерпаны. Состояние осталось на прежней контрольной точке. Восстановление повторит незавершённый вызов уже без сбоя.'
  if (interrupt) return 'Узел approval остановился на interrupt(). Решение ещё не записано. При продолжении LangGraph запустит функцию approval с начала и вернёт ваш выбор из interrupt().'
  const retry = attempts > 1 ? (fault === 'timeout' ? 'Первая попытка превысила 1 с. ' : 'Первая попытка завершилась ошибкой соединения. ') +
    'RetryPolicy повторила вызов. В State попал только успешный результат. ' : ''
  const role = nodes[0]
  const details = {
    START: 'Начальное состояние принято. Обычное ребро из START передаёт управление в ' + next[0] + '.',
    update_state: 'Изменение создало отдельную контрольную точку. Исходная ветка сохранилась, следующие узлы получат обновлённый State.',
    model: state.status === 'tools' ? 'Модель запросила lookup. В messages появились вопрос и вызов инструмента. Условное ребро читает status и выбирает tools.'
      : state.rounds === 1 ? 'В единственном раунде модель сразу вернула ответ. Условное ребро ведёт в END.'
        : 'Модель получила результат инструмента и вернула текст. Статус completed завершает цикл.',
    tools: 'ToolNode выполнил lookup. Редьюсер add_messages добавил ToolMessage к истории. Обычное ребро возвращает управление в model.',
    draft: 'Автор создал редакцию ' + state.revision + '. Оба подграфа получат одну версию текста. Они выполняются в одном шаге родительского графа.',
    judge: ({
      revise: 'Есть замечания и остался бюджет. В feedback записана причина доработки. Следующим сработает draft.',
      ready: 'Оба отзыва текущей редакции пусты. Маршрут ready ведёт к согласованию.',
      exhausted: 'Есть замечания, но лимит редакций исчерпан. Граф завершился без публикации.',
    })[state.status],
    approval: state.status === 'approved' ? 'Решение принято. Следующий шаг имитирует доставку.' : 'Отказ завершил граф. Узел deliver не выполнялся.',
    deliver: 'Граф завершён со статусом published. В лаборатории получатель имитирует доставку, сообщения никуда не уходят.',
  }
  if (template === 'review-team' && nodes.includes('policy')) return 'Подграфы facts и policy завершили check → report. Редьюсер merge_reviews объединил ответы по ключу «редакция:роль». Теперь judge видит оба результата.'
  return retry + (details[role] ?? '')
}
