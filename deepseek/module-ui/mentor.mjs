import { readProvider } from './provider.mjs'

const templates = {
  'tool-loop': {
    nodes: ['model', 'tools'],
    fields: ['ticket_id', 'question', 'messages', 'rounds', 'status', 'text'],
    guide: 'model выбирает tools или END по status. Из tools граф возвращается к model. ' +
      'В последнем раунде вызовы инструментов запрещены. Историю объединяет add_messages.',
  },
  'review-team': {
    nodes: ['draft', 'facts', 'policy', 'judge', 'approval', 'deliver'],
    fields: ['ticket_id', 'question', 'revision', 'text', 'reviews', 'feedback', 'status'],
    guide: 'После draft параллельно выполняются подграфы facts и policy. merge_reviews объединяет ' +
      'отзывы по редакции и роли. judge выбирает доработку, approval или END при исчерпании попыток ' +
      'доработки. В approval вызов interrupt ждёт решения. Только одобрение ведёт в deliver.',
  },
}
const keys = ['name', 'provider', 'question', 'template', 'nodes', 'next', 'fields', 'status']
const subset = (list, allowed) => Array.isArray(list) && list.length <= allowed.length &&
  list.every(value => allowed.includes(value))

function valid(inputs) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      Object.keys(inputs).some(key => !keys.includes(key))) return false
  const { name, provider, question, template, nodes, next, fields, status } = inputs
  if (typeof template !== 'string' || !Object.hasOwn(templates, template)) return false
  const allowed = ['START', 'END', '__start__', '__end__', ...templates[template].nodes]
  return typeof name === 'string' && ['openai', 'deepseek'].includes(provider) &&
    typeof question === 'string' && question.trim().length > 0 && question.length <= 1000 &&
    ['ready', 'waiting', 'finished', 'failed'].includes(status) &&
    subset(nodes, allowed) && subset(next, allowed) && subset(fields, templates[template].fields)
}

async function readReply(response) {
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 65536) throw new Error('Response too large')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return value.choices?.[0]?.message?.content
}

export async function askMentor(root, inputs, signal, request = fetch) {
  if (!valid(inputs)) return { error: 'Проверьте выбранный шаг и задайте вопрос длиной до 1000 символов.' }
  const { name, provider, template, question, nodes, next, fields, status } = inputs
  const deepseek = provider === 'deepseek'
  let settings
  try {
    settings = await readProvider(root, name, provider)
  } catch {
    return { error: deepseek
      ? 'Проверьте общий ключ DeepSeek и отдельные настройки этого агента.'
      : 'Проверьте имя агента и сохраните ключ в карточке OpenAI API key.' }
  }
  const { api_key, model_id } = settings
  if (question.includes(api_key) || model_id.includes(api_key)) {
    return { error: 'Уберите ключ API из текста вопроса и имени модели.' }
  }
  const system = 'Ты наставник по LangGraph на Python. Кратко ответь по-русски простым текстом. ' +
    'Объясни механизм на выбранном шаге. Дай одну подсказку и предложи эксперимент вместо готового решения. ' +
    'nodes — выполненные узлы, next — следующие, fields — имена изменённых полей, status — этап запуска. ' +
    'Значения State тебе неизвестны. Не выдумывай их и не проси ключи или личные данные. ' +
    templates[template].guide
  const timeout = AbortSignal.timeout(30000)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    deadline.throwIfAborted()
    const url = deepseek ? 'https://api.deepseek.com/chat/completions' : 'https://api.openai.com/v1/chat/completions'
    const response = await request(url, {
      method: 'POST', redirect: 'error', signal: deadline,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + api_key },
      body: JSON.stringify({
        model: model_id,
        ...(deepseek ? { max_tokens: 800, thinking: { type: 'disabled' } } : { max_completion_tokens: 1200, store: false }),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: JSON.stringify({ question: question.trim(), template, nodes, next, fields, status }) },
        ],
      }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status)) return { error: 'Проверьте ключ и доступ к модели у провайдера.' }
      if ([402, 429].includes(response.status)) return { error: 'Проверьте баланс и лимиты запросов у провайдера.' }
      return { error: 'Провайдер отклонил запрос. Проверьте имя модели или повторите позже.' }
    }
    const reply = await readReply(response)
    if (typeof reply !== 'string' || !reply.trim() || reply.length > 6000 || reply.includes(api_key)) {
      return { error: 'Не удалось прочитать ответ наставника. Попробуйте ещё раз.' }
    }
    return { data: { message: reply.trim() } }
  } catch {
    // Transport errors and provider payloads can contain credentials.
    return { error: timeout.aborted ? 'Наставник не ответил за 30 секунд.' : 'Не удалось получить ответ наставника.' }
  }
}
