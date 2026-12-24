/**
 * PorterAI Harness · Markdown 渲染（安全优先，无 innerHTML）
 *
 * 支持：标题、段落、**粗体**、*斜体*、~~删除线~~、行内代码、代码块、
 * 有序/无序列表、引用、分隔线、链接、GFM 表格、本地文件引用。
 *
 * 所有文本走 textContent / 自建 DOM；链接只允许 http/https/mailto，
 * 本地路径通过 onFileReference 交给宿主打开。
 */

export function renderMarkdown(source, options = {}) {
  const fragment = document.createDocumentFragment()
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n')
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''

    if (/^\s*$/.test(line)) {
      index += 1
      continue
    }

    // 代码块
    const fence = /^\s*```(\w*)\s*$/.exec(line)
    if (fence !== null) {
      const lang = fence[1] ?? ''
      const code = []
      index += 1
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? '')) {
        code.push(lines[index])
        index += 1
      }
      index += 1
      fragment.appendChild(codeBlock(code.join('\n'), lang))
      continue
    }

    // GFM 表格
    const table = readTable(lines, index, options)
    if (table !== undefined) {
      fragment.appendChild(table.node)
      index = table.nextIndex
      continue
    }

    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const level = Math.min(6, heading[1].length)
      const node = document.createElement(`h${level}`)
      renderInline(heading[2] ?? '', node, options)
      fragment.appendChild(node)
      index += 1
      continue
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      fragment.appendChild(document.createElement('hr'))
      index += 1
      continue
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const quote = document.createElement('blockquote')
      const body = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? '')) {
        body.push((lines[index] ?? '').replace(/^\s*>\s?/, ''))
        index += 1
      }
      const paragraph = document.createElement('p')
      renderInline(body.join('\n'), paragraph, options)
      quote.appendChild(paragraph)
      fragment.appendChild(quote)
      continue
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const list = document.createElement('ul')
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? '')) {
        const item = document.createElement('li')
        renderInline((lines[index] ?? '').replace(/^\s*[-*+]\s+/, ''), item, options)
        list.appendChild(item)
        index += 1
      }
      fragment.appendChild(list)
      continue
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const list = document.createElement('ol')
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index] ?? '')) {
        const item = document.createElement('li')
        renderInline((lines[index] ?? '').replace(/^\s*\d+\.\s+/, ''), item, options)
        list.appendChild(item)
        index += 1
      }
      fragment.appendChild(list)
      continue
    }

    // 段落（收集连续非块级行）
    const paragraphLines = []
    while (index < lines.length) {
      const current = lines[index] ?? ''
      if (/^\s*$/.test(current)) break
      if (/^\s*```/.test(current) || /^(#{1,6})\s+/.test(current) || /^\s*>/.test(current)) break
      if (/^\s*[-*+]\s+/.test(current) || /^\s*\d+\.\s+/.test(current)) break
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(current)) break
      if (readTable(lines, index, options) !== undefined) break
      paragraphLines.push(current)
      index += 1
    }
    const paragraph = document.createElement('p')
    renderInline(paragraphLines.join('\n'), paragraph, options)
    fragment.appendChild(paragraph)
  }

  return fragment
}

/* ───────────────────────────── tables ───────────────────────────── */

function splitTableRow(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells = []
  let cell = ''
  let inCode = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\\') {
      if (text[index + 1] === '|') {
        cell += '|'
        index += 1
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '`') inCode = !inCode
    if (ch === '|' && !inCode) {
      cells.push(cell.trim())
      cell = ''
      continue
    }
    cell += ch
  }
  cells.push(cell.trim())
  return cells
}

function tableAlignment(cell) {
  if (!/^\s*:?-+:?\s*$/.test(cell)) return undefined
  const left = cell.trim().startsWith(':')
  const right = cell.trim().endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return ''
}

function readTable(lines, start, options) {
  const headerLine = lines[start] ?? ''
  const delimiterLine = lines[start + 1] ?? ''
  if (!headerLine.includes('|') || !delimiterLine.includes('|')) return undefined
  const headers = splitTableRow(headerLine)
  const delimiters = splitTableRow(delimiterLine)
  if (headers.length === 0 || headers.length !== delimiters.length) return undefined
  const alignments = delimiters.map(tableAlignment)
  if (alignments.some((alignment) => alignment === undefined)) return undefined

  const table = document.createElement('table')
  const head = document.createElement('thead')
  const headRow = document.createElement('tr')
  headers.forEach((header, index) => {
    const cell = document.createElement('th')
    const alignment = alignments[index]
    if (alignment !== undefined && alignment !== '') cell.style.textAlign = alignment
    renderInline(header, cell, options)
    headRow.appendChild(cell)
  })
  head.appendChild(headRow)
  table.appendChild(head)

  const body = document.createElement('tbody')
  let nextIndex = start + 2
  while (nextIndex < lines.length) {
    const rowLine = lines[nextIndex] ?? ''
    if (rowLine.trim() === '' || !rowLine.includes('|') || /^\s*```/.test(rowLine)) break
    const cells = splitTableRow(rowLine)
    if (cells.length !== headers.length) break
    const row = document.createElement('tr')
    cells.forEach((cellText, index) => {
      const cell = document.createElement('td')
      const alignment = alignments[index]
      if (alignment !== undefined && alignment !== '') cell.style.textAlign = alignment
      renderInline(cellText, cell, options)
      row.appendChild(cell)
    })
    body.appendChild(row)
    nextIndex += 1
  }
  if (body.childNodes.length > 0) table.appendChild(body)
  return { node: table, nextIndex }
}

/* ───────────────────────────── code ───────────────────────────── */

function codeBlock(code, lang) {
  const wrapper = document.createElement('div')
  wrapper.className = 'code-block'
  const header = document.createElement('div')
  header.className = 'code-header'
  const label = document.createElement('span')
  label.textContent = lang || 'text'
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'copy-button'
  copy.textContent = '复制'
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(code).then(() => {
      copy.textContent = '已复制'
      setTimeout(() => {
        copy.textContent = '复制'
      }, 1200)
    })
  })
  header.append(label, copy)
  const pre = document.createElement('pre')
  const codeEl = document.createElement('code')
  codeEl.textContent = code
  pre.appendChild(codeEl)
  wrapper.append(header, pre)
  return wrapper
}

/* ───────────────────────────── inline ───────────────────────────── */

/** 行内语法：先按 token 切分，再递归处理，避免正则嵌套导致 HTML 注入。 */
function renderInline(text, parent, options) {
  const pattern = /(\*\*[^*]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\((?:<[^>\n]+>|[^)\s]+)\))/g
  let lastIndex = 0
  let match
  const source = String(text)

  while ((match = pattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      appendText(parent, source.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('**')) {
      const strong = document.createElement('strong')
      appendText(strong, token.slice(2, -2))
      parent.appendChild(strong)
    } else if (token.startsWith('`')) {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      parent.appendChild(code)
    } else if (token.startsWith('*')) {
      const em = document.createElement('em')
      appendText(em, token.slice(1, -1))
      parent.appendChild(em)
    } else if (token.startsWith('~~')) {
      const del = document.createElement('del')
      appendText(del, token.slice(2, -2))
      parent.appendChild(del)
    } else {
      const linkMatch = /^\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/.exec(token)
      if (linkMatch !== null) {
        const label = linkMatch[1] ?? ''
        const target = (linkMatch[2] ?? linkMatch[3] ?? '').trim()
        if (isSafeUrl(target)) {
          const link = document.createElement('a')
          link.href = target
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          appendText(link, label)
          parent.appendChild(link)
        } else {
          appendFileReference(parent, label, target, options)
        }
      } else {
        appendText(parent, token)
      }
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < source.length) appendText(parent, source.slice(lastIndex))
}

function appendFileReference(parent, label, target, options) {
  const reference = parseFileReference(target)
  if (reference === null) {
    appendText(parent, `[${label}](${target})`)
    return
  }
  const handler = typeof options?.onFileReference === 'function' ? options.onFileReference : undefined
  const node = document.createElement(handler === undefined ? 'span' : 'a')
  node.className = 'file-reference'
  node.title = target
  node.dataset.path = reference.path
  if (reference.line !== undefined) node.dataset.line = String(reference.line)
  if (reference.endLine !== undefined) node.dataset.endLine = String(reference.endLine)
  if (handler !== undefined) {
    node.href = '#'
    node.addEventListener('click', (event) => {
      event.preventDefault()
      handler(reference)
    })
  }
  appendText(node, label)
  parent.appendChild(node)
}

function parseFileReference(raw) {
  let value = raw.trim()
  if (value === '' || value.startsWith('#')) return null
  if (value.startsWith('//')) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value)) return null

  let line
  let endLine
  const lineMatch = /#L(\d+)(?:-L?(\d+))?$/.exec(value)
  if (lineMatch !== null) {
    line = Number(lineMatch[1])
    endLine = lineMatch[2] === undefined ? line : Number(lineMatch[2])
    value = value.slice(0, lineMatch.index)
  }
  value = value.trim()
  if (value === '') return null
  return {
    path: value,
    ...(line === undefined ? {} : { line, endLine }),
  }
}

function appendText(parent, text) {
  const parts = String(text).split('\n')
  parts.forEach((part, index) => {
    if (index > 0) parent.appendChild(document.createElement('br'))
    if (part !== '') parent.appendChild(document.createTextNode(part))
  })
}

function isSafeUrl(url) {
  const value = String(url).trim().toLowerCase()
  return value.startsWith('http://') || value.startsWith('https://') || value.startsWith('mailto:')
}
