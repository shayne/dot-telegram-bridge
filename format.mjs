import { Marked } from 'marked'

// Use native entities, never Telegram's MarkdownV2 parser. JavaScript string
// indexes match the UTF-16 offsets Telegram expects, including surrogate pairs.
const parser = new Marked({
  gfm: true,
  extensions: [
    {
      name: 'spoiler',
      level: 'inline',
      start(src) {
        return src.indexOf('||')
      },
      tokenizer(src) {
        const m = /^\|\|([^|\n]+?)\|\|/.exec(src)
        if (m) return { type: 'spoiler', raw: m[0], tokens: this.lexer.inlineTokens(m[1]) }
      },
    },
  ],
})
const types = {
  heading: 'bold',
  strong: 'bold',
  em: 'italic',
  del: 'strikethrough',
  spoiler: 'spoiler',
  codespan: 'code',
  code: 'pre',
  blockquote: 'blockquote',
  link: 'text_link',
}
function web(href) {
  try {
    const url = new URL(href)
    return ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.href.length <= 2048
      ? url.href
      : null
  } catch {
    return null
  }
}
export function format(input, mode = 'markdown') {
  if (mode === 'plain' || !input) return { text: input }
  let text = ''
  const entities = []
  function render(tokens, depth = 0) {
    if (depth > 20) throw Error()
    for (const t of tokens) {
      const start = text.length
      const name = types[t.type]
      if (t.type === 'list') {
        t.items.forEach((item, i) => {
          if (i) text += '\n'
          text += item.task
            ? item.checked
              ? '☑ '
              : '☐ '
            : t.ordered
              ? Number(t.start) + i + '. '
              : '• '
          render(item.tokens, depth + 1)
        })
      } else if (t.type === 'hr') text += '———'
      else if (t.type === 'br') text += '\n'
      else if (t.type === 'table') text += t.raw.trimEnd()
      else if (t.type === 'image') text += t.text || t.href
      else if (t.tokens) render(t.tokens, depth + 1)
      else text += t.text ?? t.raw
      if (name) {
        const length = text.slice(start).trimEnd().length
        const entity = { type: name, offset: start, length }
        if (name === 'text_link') entity.url = web(t.href)
        if (name === 'pre' && /^[\w+#.-]{1,32}$/.test(t.lang)) entity.language = t.lang
        // Preformatted/code spans can't overlap other entities. Blockquotes
        // and links also can't contain another entity of the same kind.
        const conflict = entities.some(
          (e) =>
            e.offset >= start &&
            (e.type === name ||
              e.type === 'code' ||
              e.type === 'pre' ||
              (name === 'blockquote' && e.type === 'text_link')),
        )
        if (length && !conflict && (name !== 'text_link' || entity.url)) entities.push(entity)
      }
      if (t.type !== 'space' && t.raw.endsWith('\n') && !text.endsWith('\n')) text += '\n'
    }
  }
  try {
    render(parser.lexer(input))
  } catch {
    return { text: input }
  }
  if (!text.trim()) return { text: input }
  entities.sort((a, b) => a.offset - b.offset || b.length - a.length)
  return entities.length ? { text, entities: entities.slice(0, 100) } : { text }
}
