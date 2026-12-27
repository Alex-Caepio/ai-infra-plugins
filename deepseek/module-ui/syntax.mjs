// This function is also embedded verbatim in the offline editor and Harness.
// Return raw source slices. The viewer supplies their colors and text nodes.
export function syntaxTokens(path, text) {
  const ext = path.split('.').pop().toLowerCase()
  const tokens = []
  let offset = 0
  function paint(kind, start, end) {
    if (start > offset) tokens.push(['', text.slice(offset, start)])
    tokens.push([kind, text.slice(start, end)])
    offset = end
  }

  // Only match opening quotes in the lexer. Scanning to the closing quote
  // once keeps incomplete edits and long runs of escapes inexpensive.
  function stringEnd(start, quote) {
    const literal = ext === 'toml' && quote[0] === "'"
    let i = start
    while (i < text.length) {
      if (text.startsWith(quote, i)) return i + quote.length
      if (quote.length === 1 && (text[i] === '\r' || text[i] === '\n')) break
      if (!literal && text[i] === '\\') {
        i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2
      } else i++
    }
    return Math.min(i, text.length)
  }

  const keywords = new Set(('and as assert async await break case class continue def del elif else except finally ' +
    'for from global if import in is lambda match nonlocal not or pass raise return try while with yield').split(' '))
  const builtins = new Set(('None True False abs all any bool bytes callable dict enumerate filter float getattr ' +
    'hasattr int isinstance issubclass iter len list map max min next object open print property range repr reversed ' +
    'round set sorted str sum super tuple type zip').split(' '))
  const lex = {
    __proto__: null,
    py: /#[^\r\n]*|(?:fr|rf|br|rb|[frbu])?("""|'''|"|')|@[\w.]+|[\p{ID_Start}_][\p{ID_Continue}]*|0[xob][\da-f_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?[\d_]+)?j?|[-+*/%<>=!&|^~:]+/giu,
    json: /(")|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
    toml: /#[^\r\n]*|("""|'''|"|')|^\[{1,2}[^\]\r\n]+\]{1,2}|[\w.+-]+|=/gm,
    md: /^#{1,6}[ \t][^\r\n]*|^```[^\r\n]*|`[^`\r\n]+`/gm,
    lock: /#[^\r\n]*|^[\w.-]+|==|[^\s=#]+/gm,
  }[ext]
  const next = /\s*([:=(])/y
  let previous, match
  // Bound DOM work even on a large file with many tiny tokens. Keep the
  // uncolored suffix intact for selection, search and copying.
  while (lex && tokens.length < 24000 && (match = lex.exec(text))) {
    const [word, quote] = match
    next.lastIndex = lex.lastIndex
    let kind
    if (ext === 'md') kind = word[0] === '#' ? 'keyword' : 'string'
    else if (word[0] === '#') kind = 'comment'
    else if (ext === 'lock') kind = word === '==' ? 'operator' : previous === '==' ? 'number' : 'key'
    else if (quote) {
      next.lastIndex = lex.lastIndex = stringEnd(lex.lastIndex, quote)
      const separator = next.exec(text)?.[1]
      kind = (ext === 'json' && separator === ':') || (ext === 'toml' && separator === '=') ? 'key' : 'string'
    } else if (ext === 'json') {
      kind = /^[tfn]/.test(word) ? 'builtin' : 'number'
    } else if (ext === 'toml') {
      if (word[0] === '[') kind = 'keyword'
      else if (word === '=') kind = 'operator'
      else if (next.exec(text)?.[1] === '=') kind = 'key'
      else if (word === 'true' || word === 'false') kind = 'builtin'
      else if (/^[-+.\d]/.test(word)) kind = 'number'
    } else if (word[0] === '@') kind = 'decorator'
    else if (/^[.\d]/.test(word)) kind = 'number'
    else if (/^[-+*/%<>=!&|^~:]/.test(word)) kind = 'operator'
    else if (keywords.has(word)) kind = 'keyword'
    else if (builtins.has(word)) kind = 'builtin'
    else if (previous === 'def' || previous === 'class' || /^[A-Z]/.test(word) || next.exec(text)?.[1] === '(') kind = 'name'
    if (kind) paint(kind, match.index, lex.lastIndex)
    previous = word
  }
  if (offset < text.length) tokens.push(['', text.slice(offset)])
  return tokens
}
