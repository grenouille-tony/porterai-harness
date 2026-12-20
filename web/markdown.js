/**
 * PorterAI Harness · 极简 Markdown 渲染（安全优先）
 *
 * 不用 innerHTML：所有文本走 textContent，链接只允许 http/https/mailto。
 * 支持：标题、段落、**粗体**、*斜体*、`行内代码`、代码块、有序/无序列表、引用、分隔线、链接。
 *
 * 这是刻意的"小而可控"：聊天界面不需要完整 CommonMark，但绝不能有 XSS。
 */

export function renderMarkdown(source) {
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

    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const level = Math.min(6, heading[1].length)
      const node = document.createElement(`h${level}`)
      renderInline(heading[2] ?? '', node)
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
      renderInline(body.join('\n'), paragraph)
      quote.appendChild(paragraph)
      fragment.appendChild(quote)
      continue
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const list = document.createElement('ul')
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? '')) {
        const item = document.createElement('li')
        renderInline((lines[index] ?? '').replace(/^\s*[-*+]\s+/, ''), item)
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
        renderInline((lines[index] ?? '').replace(/^\s*\d+\.\s+/, ''), item)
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
      paragraphLines.push(current)
      index += 1
    }
    const paragraph = document.createElement('p')
    renderInline(paragraphLines.join('\n'), paragraph)
    fragment.appendChild(paragraph)
  }

  return fragment
}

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

/** 行内语法：先按 token 切分，再递归处理，避免正则嵌套导致 HTML 注入。 */
function renderInline(text, parent) {
  const pattern = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g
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
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (linkMatch !== null && isSafeUrl(linkMatch[2])) {
        const link = document.createElement('a')
        link.href = linkMatch[2]
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        appendText(link, linkMatch[1])
        parent.appendChild(link)
      } else {
        appendText(parent, token)
      }
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < source.length) appendText(parent, source.slice(lastIndex))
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
