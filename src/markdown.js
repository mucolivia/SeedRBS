// Harness 助手回复的 Markdown 渲染。
//
// 为什么不装 marked / markdown-it：
//   · 这个应用最终以 zip 形式发给同事离线运行，依赖越少越省事；
//   · 助手回复里只需要一小撮语法（标题、列表、代码、表格、加粗、链接），
//     完整 Markdown 规范的绝大多数分支都用不上；
//   · 自己写才能把「可能输出的标签」锁成固定集合 —— 这是安全的关键，见下。
//
// 安全模型（改动前先读这三条）：
//   ① 一律**先转义、再做替换**：原文里的 & < > " ' 先变成实体，所以模型写的
//      `<img onerror=...>` 只会显示成字面文字，不可能变成标签；
//   ② 输出的标签全部由本文件的字符串拼出来，没有一处标签名来自输入，
//      因此不存在注入 <script> / on* 事件的路径；
//   ③ 链接 href 只放行 http: / https: / mailto: 与相对路径，
//      `javascript:` 之类会被降级成纯文字。
//
// 与旧观感的兼容：以前 `.harness-message p` 是 `white-space: pre-wrap`，纯文字的
// 自然换行能保留。改成 HTML 之后，段落内的单个换行显式输出 `<br>`
// （GitHub 的 soft break 会把它吃掉，聊天气泡里那样读起来更差）。

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

// 分隔线：*** / --- / ___（至少三个，允许中间夹空格）。不能匹配到「- 列表项」。
const HR = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char])
}

// 只允许 http(s) / mailto / 相对路径；返回空串表示「这个链接不可用」。
export function safeHref(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value) || /^mailto:/i.test(value)) return value
  if (/^(\/|#|\.{1,2}\/)/.test(value)) return value
  return ''
}

// 行内语法。入参必须是**已经转义过**的文本。
function inline(text) {
  let out = text

  // 行内代码先抽成占位符，免得里面的 * _ ~~ 被当成强调。
  // 占位符用 Unicode 私用区字符，正常回复里不会出现。
  const codes = []
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code)
    return `\uE000${codes.length - 1}\uE001`
  })

  // [文本](链接)。URL 部分允许一层平衡括号，否则 `[x](javascript:alert(1))`
  // 这种嵌套括号会把 `)` 留在正文里。
  out = out.replace(/\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g, (whole, label, href) => {
    const safe = safeHref(href)
    if (!safe) return label || whole
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })

  // 裸链接。用「URL 安全字符」的白名单而不是「排除若干标点」——
  // 后者会把中文标点（，。；：）一口吞进链接里。
  // 前一个字符必须是空白或左括号，避免把已生成的 href="…" 再包一层。
  // 注：此时文本已转义，URL 里的 `&` 已经是 `&amp;`，白名单包含 & a m p ; 故不受影响。
  out = out.replace(/(^|[\s(])(https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&*+;=%]+)/g,
    (_, lead, url) => `${lead}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)

  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  // 斜体：前后都不能紧贴字母数字，否则 snake_case / __init__ 会被吃掉。
  // （下划线加粗 __text__ 故意不支持 —— 这个项目的上下文里 Python 双下划线方法
  //   出现频率太高，模型回复里写 __call__ 的概率远大于写加粗。）
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>')
  out = out.replace(/(^|[^\w_])_([^_\n]+)_(?=$|[^\w_])/g, '$1<em>$2</em>')

  out = out.replace(/\uE000(\d+)\uE001/g, (_, index) => `<code>${codes[Number(index)]}</code>`)
  return out
}

function fenceMatch(line) {
  return line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/)
}

function splitCells(row) {
  let value = row.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) value = value.slice(0, -1)
  // 支持 \| 转义竖线
  return value.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
}

function isTableRule(line) {
  if (!line || !line.includes('-') || !line.includes('|')) return false
  return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)
}

function renderTable(headerLine, ruleLine, bodyLines) {
  const aligns = splitCells(ruleLine).map((cell) => {
    const start = cell.startsWith(':')
    const end = cell.endsWith(':')
    if (start && end) return 'center'
    if (end) return 'right'
    return start ? 'left' : ''
  })
  const cellHtml = (tag, value, index) => {
    const align = aligns[index] ? ` style="text-align:${aligns[index]}"` : ''
    return `<${tag}${align}>${inline(escapeHtml(value))}</${tag}>`
  }
  let html = '<div class="md-table"><table><thead><tr>'
  splitCells(headerLine).forEach((value, index) => { html += cellHtml('th', value, index) })
  html += '</tr></thead>'
  if (bodyLines.length) {
    html += '<tbody>'
    for (const row of bodyLines) {
      html += '<tr>'
      splitCells(row).forEach((value, index) => { html += cellHtml('td', value, index) })
      html += '</tr>'
    }
    html += '</tbody>'
  }
  return `${html}</table></div>`
}

// 列表按缩进递归建树。items 每项是 { indent, ordered, text }。
function renderList(items) {
  let cursor = 0
  function walk(baseIndent) {
    const ordered = items[cursor].ordered
    let html = ordered ? '<ol>' : '<ul>'
    while (cursor < items.length && items[cursor].indent >= baseIndent) {
      if (items[cursor].indent > baseIndent) {
        // 首项就比当前层更深（缩进不规范的输入）：递归兜住，不会死循环
        html += walk(items[cursor].indent)
        continue
      }
      const item = items[cursor]
      cursor += 1
      let body = inline(escapeHtml(item.text))
      if (cursor < items.length && items[cursor].indent > baseIndent) {
        body += walk(items[cursor].indent)
      }
      html += `<li>${body}</li>`
    }
    return `${html}${ordered ? '</ol>' : '</ul>'}`
  }
  return walk(items[0].indent)
}

function listItemOf(line) {
  if (HR.test(line.trim())) return null
  const match = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/)
  if (!match) return null
  return {
    indent: match[1].replace(/\t/g, '    ').length,
    ordered: /\d/.test(match[2]),
    text: match[3],
  }
}

// 这一行开始是否是一张表：本行含竖线，且下一行是 |---|:--:|
function isTableStart(lines, at) {
  return Boolean(lines[at]?.includes('|')) && at + 1 < lines.length && isTableRule(lines[at + 1])
}

// 这一行是否是「新块的开始」——是的话段落就要断开。
function startsBlock(line) {
  if (!line.trim()) return true
  if (fenceMatch(line)) return true
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true
  if (/^\s{0,3}>/.test(line)) return true
  if (HR.test(line.trim())) return true
  if (listItemOf(line)) return true
  return false
}

/**
 * 把一段 Markdown 渲染成安全 HTML。非字符串 / 空 / 纯空白都返回 ''。
 */
export function renderMarkdown(source) {
  if (typeof source !== 'string') return ''
  const text = source.replace(/\r\n?/g, '\n')
  if (!text.trim()) return ''

  const lines = text.split('\n')
  const html = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    if (!line.trim()) { index += 1; continue }

    // ── 代码围栏（围栏内不做任何替换，只转义） ──
    const fence = fenceMatch(line)
    if (fence) {
      const marker = fence[1]
      const body = []
      index += 1
      const closing = new RegExp(`^\\s{0,3}[${marker[0]}]{${marker.length},}\\s*$`)
      while (index < lines.length && !closing.test(lines[index])) {
        body.push(lines[index])
        index += 1
      }
      index += 1 // 跳过收尾围栏（没写收尾时就走到末尾，越界无副作用）
      const language = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : ''
      html.push(`<pre class="md-code"${language}><code>${escapeHtml(body.join('\n'))}</code></pre>`)
      continue
    }

    // ── 分隔线 ──
    if (HR.test(line.trim())) {
      html.push('<hr>')
      index += 1
      continue
    }

    // ── 标题（整体下移到 h3–h6：面板只有 340–380px，h1 在里面太大） ──
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6)
      html.push(`<h${level}>${inline(escapeHtml(heading[2]))}</h${level}>`)
      index += 1
      continue
    }

    // ── 引用（内部递归，所以引用里也能写列表 / 代码） ──
    if (/^\s{0,3}>/.test(line)) {
      const body = []
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
        body.push(lines[index].replace(/^\s{0,3}>\s?/, ''))
        index += 1
      }
      html.push(`<blockquote>${renderMarkdown(body.join('\n'))}</blockquote>`)
      continue
    }

    // ── 表格：本行含竖线，且下一行是 |---|:--:| ──
    if (isTableStart(lines, index)) {
      const headerLine = line
      const ruleLine = lines[index + 1]
      index += 2
      const body = []
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        body.push(lines[index])
        index += 1
      }
      html.push(renderTable(headerLine, ruleLine, body))
      continue
    }

    // ── 列表 ──
    if (listItemOf(line)) {
      const items = []
      while (index < lines.length && lines[index].trim()) {
        const item = listItemOf(lines[index])
        if (item) {
          items.push(item)
          index += 1
          continue
        }
        // 表格 / 别的块起始不能当成上一项的续行，否则整张表会被吸进 li 里
        if (isTableStart(lines, index) || startsBlock(lines[index])) break
        // 懒续行：紧跟在列表项后的普通文字算上一项的续写
        if (items.length) {
          items[items.length - 1].text += ` ${lines[index].trim()}`
          index += 1
          continue
        }
        break
      }
      html.push(renderList(items))
      continue
    }

    // ── 段落 ──
    const paragraph = []
    while (index < lines.length && lines[index].trim() && !startsBlock(lines[index])) {
      if (paragraph.length && isTableStart(lines, index)) break
      paragraph.push(lines[index])
      index += 1
    }
    if (!paragraph.length) {
      // 兜底：这一行是某种没识别的块起始，按单行段落吃掉，保证 index 一定前进
      paragraph.push(lines[index])
      index += 1
    }
    html.push(`<p>${paragraph.map((row) => inline(escapeHtml(row))).join('<br>')}</p>`)
  }

  return html.join('')
}
