import DOMPurify from 'dompurify'
import type { AiMail } from '../../shared/ai'
import type { Address, MessageDetail } from '../../shared/types'

/** 中文输入法正在选词（拼音还没上屏）：这时的回车、Esc、方向键是给输入法的，不能当成快捷键 */
export function isImeComposing(e: KeyboardEvent | { nativeEvent: KeyboardEvent }): boolean {
  const n = 'nativeEvent' in e ? e.nativeEvent : e
  return n.isComposing || n.keyCode === 229
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const pad = (n: number): string => String(n).padStart(2, '0')

/** 列表里的短时间：今天显示时刻，一周内显示星期，今年显示月日 */
export function shortDate(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime()) || d.getTime() === 0) return ''
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const t = d.getTime()
  if (t >= startOfToday) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (t >= startOfToday - 86400000) return '昨天'
  if (t >= startOfToday - 6 * 86400000) return WEEK[d.getDay()]
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

/** 列表里按时间分组的标题 */
export function dateGroup(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime()) || d.getTime() === 0) return '更早'
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const t = d.getTime()
  if (t >= startOfToday) return '今天'
  if (t >= startOfToday - 86400000) return '昨天'
  if (t >= startOfToday - 6 * 86400000) return '最近一周'
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月`
  return `${d.getFullYear()}年${d.getMonth() + 1}月`
}

/** 读信页的完整时间 */
export function fullDate(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function displayName(a?: Address): string {
  if (!a) return '未知发件人'
  return a.name || a.address.split('@')[0] || a.address
}

export function formatAddress(a: Address): string {
  return a.name ? `${a.name} <${a.address}>` : a.address
}

export function joinAddresses(list: Address[]): string {
  return list.map(formatAddress).join(', ')
}

const AVATAR_COLORS = ['#2f6f5e', '#3d5a99', '#8a4f7d', '#a35a2c', '#4b7a2a', '#6a5acd', '#2c7c96', '#9a3f4a']

export function avatarColor(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length]
}

/** 头像上的字：中文名取最后一个字，英文取首字母 */
export function avatarText(a?: Address): string {
  const name = (a?.name || a?.address || '?').trim()
  const cjk = name.match(/[一-鿿]/g)
  if (cjk && cjk.length) return cjk[cjk.length - 1]
  return name.charAt(0).toUpperCase()
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** 纯文本邮件转成 HTML，网址变成链接 */
export function textToHtml(text: string): string {
  const escaped = escapeHtml(text)
  // 网址到中文标点、全角字符为止（「见 https://a.com，谢谢」不能把「，谢谢」也算进去）；句末的标点也不算
  const linked = escaped.replace(/https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef]+/g, (m) => {
    const url = m.replace(/[.,;:!?)\]}]+$/, '')
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${m.slice(url.length)}`
  })
  return `<div class="fm-plain">${linked}</div>`
}

const EMAIL_BASE_CSS = `
html,body{margin:0;padding:0;background:#fff;}
html{overflow-y:hidden;overflow-x:auto;}
body{padding:8px 32px 24px;color:#1f2328;font:14px/1.6 "Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","PingFang SC",sans-serif;word-wrap:break-word;overflow-wrap:anywhere;}
img{max-width:100%;}
table{max-width:100%;}
pre{white-space:pre-wrap;}
a{color:#2f73f6;}
.fm-plain{white-space:pre-wrap;font-family:inherit;}
blockquote{margin:0 0 0 .6em;padding-left:.8em;border-left:3px solid #d5dbe1;color:#57606a;}
`

// 深色模式：把整页颜色反过来（白底变深灰、黑字变浅色），再把图片反回去保持原样
// 深色模式：整页反色。没写底色的邮件，底色用 #e0e5f0——反色后正好是阅读区的深色底（#2b2f38），看不出一块
const EMAIL_DARK_CSS = `
html,body{background:#e0e5f0;}html{filter:invert(.9) hue-rotate(180deg);}
img,video,picture,svg,[background],[style*="background-image"],[style*="background:url"]{filter:invert(1) hue-rotate(180deg);}
:is(img,video,picture,svg,[background],[style*="background-image"],[style*="background:url"]) :is(img,video,picture,svg,[background],[style*="background-image"],[style*="background:url"]){filter:none;}
`

// ---------- HTML / CSS 白名单净化 ----------

const COMMON_FORBID_TAGS = [
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base',
  'svg', 'math', 'noscript', 'audio', 'video', 'source', 'track', 'canvas',
  'dialog', 'portal', 'template', 'title', 'head', 'html', 'body'
]

const COMMON_FORBID_ATTR = [
  'ping', 'srcset', 'srcdoc', 'formaction', 'autofocus', 'autoplay',
  'popover', 'popovertarget', 'popovertargetaction', 'contenteditable',
  'accesskey', 'tabindex', 'xmlns', 'xlink:href', 'is'
]

// 编辑器直接位于主窗口 DOM，仅放行纯排版内联 CSS 属性（严禁 position / z-index / background-image / url()）
const SAFE_EDITOR_STYLE_PROPS = new Set([
  'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'font-style',
  'text-decoration', 'text-decoration-line', 'text-decoration-color', 'text-align',
  'vertical-align', 'line-height', 'letter-spacing', 'white-space', 'word-break',
  'overflow-wrap', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-color', 'border-width', 'border-style', 'border-collapse', 'border-spacing',
  'width', 'max-width', 'height', 'list-style-type'
])

/** 剥离 CSS 注释并还原 CSS 转义序列，防止 \75rl() / position/*x*\/:fixed 绕过检测 */
function decodeCss(css: string): string {
  let out = css
  let prev = ''
  while (out !== prev) {
    prev = out
    out = out.replace(/\/\*[\s\S]*?\*\//g, '')
  }
  return out
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16)
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\ufffd'
      try {
        return String.fromCodePoint(cp)
      } catch {
        return '\ufffd'
      }
    })
    .replace(/\\([^\n\r\f0-9a-fA-F])/g, '$1')
}

/** 链接类属性只放行白名单协议，其余一律去掉 */
function urlAllowed(name: string, value: string, allowRemote: boolean): boolean {
  const v = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase()
  if (!v) return false
  if (name === 'href') return /^(https?:\/\/|mailto:|tel:|#)/.test(v)
  // 图片：内嵌位图随时可以（不放行 data:image/svg+xml）；远程的只有用户点过「显示图片」才留
  if (/^(data:image\/(png|x-png|jpe?g|pjpeg|gif|webp|bmp);|cid:)/.test(v)) return true
  return allowRemote && /^https?:\/\//.test(v)
}

function isAllowedCssUrl(raw: string, allowRemote: boolean): boolean {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '')
  return urlAllowed('src', cleaned, allowRemote)
}

function cssUrlsSafe(decodedValue: string, allowRemote: boolean): boolean {
  const hasImageSet = /(?:-[a-z0-9-]+-)?image-set\s*\(/i.test(decodedValue)
  // image-set() 可能用裸字符串写远程地址，未允许远程图片时直接禁用
  if (hasImageSet && !allowRemote) return false
  const urls = decodedValue.matchAll(/url\s*\(([^)]*)\)/gi)
  for (const m of urls) {
    if (!isAllowedCssUrl(m[1] || '', allowRemote)) return false
  }
  if (hasImageSet) {
    // 先剔除合法的 type("image/png") 参数，避免把 MIME 类型里的斜杠误判为地址
    const withoutType = decodedValue.replace(/\btype\s*\(\s*["'][^"']*["']\s*\)/gi, '')
    const quoted = withoutType.matchAll(/["']([^"']+)["']/g)
    for (const m of quoted) {
      const candidate = m[1] || ''
      if (/[/:.]/.test(candidate) && !isAllowedCssUrl(candidate, allowRemote)) return false
    }
  }
  return true
}

/** 按括号深度完整匹配并清洗 (?:-\w+-)?image-set(...)，防止内嵌 url() 括号导致截断绕过 */
function sanitizeImageSets(css: string, allowRemote: boolean): string {
  const headRe = /(?:-[a-z0-9-]+-)?image-set\s*\(/gi
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = headRe.exec(css)) !== null) {
    const start = match.index
    if (start < cursor) continue
    out += css.slice(cursor, start)
    let i = headRe.lastIndex
    let depth = 1
    let quote = ''
    while (i < css.length && depth > 0) {
      const ch = css[i]
      if (quote) {
        if (ch === '\\') i += 2
        else {
          if (ch === quote) quote = ''
          i++
        }
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '(') depth++
      else if (ch === ')') depth--
      i++
    }
    const segment = css.slice(start, i)
    if (depth === 0 && allowRemote && cssUrlsSafe(segment, true)) out += segment
    else out += 'none'
    cursor = i
    headRe.lastIndex = i
  }
  return out + css.slice(cursor)
}

/** 清洗沙箱 iframe 邮件内的 <style> 块：定点循环防二次拼接逃逸、全量转义 <、校全 url/image-set 与定位 */
function sanitizeStyleSheet(css: string, allowRemote: boolean): string {
  let out = css
  for (let round = 0; round < 8; round++) {
    const prev = out
    out = decodeCss(out)
      .replace(/<\/style/gi, '')
      .replace(/@(import|charset|namespace)\b(?:"[^"]*"|'[^']*'|[^;{}])*(?:;|$)/gi, '')
      .replace(/expression\s*\([^)]*\)/gi, 'none')
      .replace(/(?:behavior|-moz-binding)\s*:[^;{}]*(?:;|$|(?=\}))/gi, '')
      .replace(/position\s*:\s*(fixed|sticky)\b/gi, 'position:static')
      .replace(/url\s*\(([^)]*)\)/gi, (full, inner: string) => (isAllowedCssUrl(inner || '', allowRemote) ? full : 'none'))
    out = sanitizeImageSets(out, allowRemote)
    if (out === prev) break
  }
  // 兜底：彻底阻断任何畸形/未闭合引号拼出的 @import 与裸 `<`（杜绝 </style> 闭合逃逸）
  return out
    .replace(/@(import|charset|namespace)\b/gi, '@blocked-$1')
    .replace(/\bexpression\s*\(/gi, 'none(')
    .replace(/</g, '\\3c ')
}

/** 通过浏览器原生 CSSStyleDeclaration 解析结果清洗内联 style，彻底免疫注释/十六进制转义绕过 */
function sanitizeInlineStyle(el: HTMLElement, allowRemote: boolean, forEditor: boolean): void {
  if (!el.hasAttribute('style')) return
  const style = el.style
  if (forEditor) {
    const kept: [string, string, string][] = []
    for (let i = 0; i < style.length; i++) {
      const prop = style[i].toLowerCase()
      if (!SAFE_EDITOR_STYLE_PROPS.has(prop)) continue
      const val = style.getPropertyValue(prop)
      const dec = decodeCss(val)
      if (!dec || /url\s*\(|(?:-[a-z0-9-]+-)?image-set\s*\(|expression\s*\(|@import|behavior\s*:/i.test(dec)) continue
      kept.push([prop, val, style.getPropertyPriority(prop)])
    }
    el.removeAttribute('style')
    for (const [prop, val, prio] of kept) el.style.setProperty(prop, val, prio)
    return
  }
  const toRemove: string[] = []
  for (let i = 0; i < style.length; i++) {
    const prop = style[i].toLowerCase()
    const val = style.getPropertyValue(prop)
    const dec = decodeCss(val)
    if (
      prop === 'behavior' ||
      prop === '-moz-binding' ||
      (prop === 'position' && /^(fixed|sticky)$/i.test(dec.trim())) ||
      /expression\s*\(|@import|behavior\s*:/i.test(dec) ||
      (/url\s*\(|(?:-[a-z0-9-]+-)?image-set\s*\(/i.test(dec) && !cssUrlsSafe(dec, allowRemote))
    ) {
      toRemove.push(prop)
    }
  }
  for (const prop of toRemove) style.removeProperty(prop)
  if (!style.length) el.removeAttribute('style')
}

/** 把文本节点里不在链接或样式内的裸网址补成可点击的安全链接 */
function linkifyFragment(root: DocumentFragment): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const hits: Text[] = []
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text
    if (!/https?:\/\//i.test(t.data)) continue
    if (t.parentElement?.closest('a,script,style,textarea,title')) continue
    hits.push(t)
  }
  if (!hits.length) return
  const re = /https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef]+/gi
  for (const t of hits) {
    const frag = document.createDocumentFragment()
    let last = 0
    for (const m of t.data.matchAll(re)) {
      // 句末的标点不算网址的一部分
      const url = m[0].replace(/[.,;:!?)\]}，。；：！？）】]+$/, '')
      if (url.length < 9) continue
      const at = m.index ?? 0
      if (at > last) frag.append(t.data.slice(last, at))
      const a = document.createElement('a')
      a.href = url
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      a.textContent = url
      frag.append(a)
      last = at + url.length
    }
    if (!last) continue
    if (last < t.data.length) frag.append(t.data.slice(last))
    t.replaceWith(frag)
  }
}

/** 净化邮件正文 HTML（供沙箱 iframe 阅读与打印使用）：DOMPurify 白名单 + 样式/属性逐项复检 + 裸链接补全 */
function sanitizeEmailHtml(html: string, allowRemote: boolean): string {
  const frag = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORCE_BODY: true,
    ADD_TAGS: ['style'],
    FORBID_TAGS: COMMON_FORBID_TAGS,
    FORBID_ATTR: COMMON_FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true
  }) as unknown as DocumentFragment

  frag.querySelectorAll('style').forEach((styleEl) => {
    const cleaned = sanitizeStyleSheet(styleEl.textContent || '', allowRemote)
    if (cleaned.trim()) styleEl.textContent = cleaned
    else styleEl.remove()
  })

  frag.querySelectorAll('*').forEach((node) => {
    const el = node as HTMLElement
    if (el.tagName === 'STYLE') return
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase()
      if (name === 'href' || name === 'src' || name === 'background' || name === 'poster') {
        if (!urlAllowed(name, attr.value, allowRemote)) el.removeAttribute(attr.name)
      }
    }
    sanitizeInlineStyle(el, allowRemote, false)
    if (el.tagName === 'A') {
      const href = (el.getAttribute('href') || '').trim()
      if (href && !href.startsWith('#')) {
        el.setAttribute('target', '_blank')
        el.setAttribute('rel', 'noopener noreferrer')
      } else {
        el.removeAttribute('target')
      }
    }
  })

  linkifyFragment(frag)
  const box = document.createElement('div')
  box.appendChild(frag)
  return box.innerHTML
}

/** 仅执行邮件 HTML 净化与纯文本转 HTML（供 Reader 按 [detail, allowRemote] 缓存，切换深色不重跑 DOMPurify） */
export function sanitizeEmailBody(detail: MessageDetail, allowRemote: boolean): string {
  return detail.html ? sanitizeEmailHtml(detail.html, allowRemote) : textToHtml(detail.text)
}

/** 将已净化的邮件正文包裹为完整的沙箱 iframe 文档 */
export function wrapEmailDocument(body: string, allowRemote: boolean, dark = false): string {
  const remote = allowRemote ? ' https: http:' : ''
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `img-src data: cid:${remote}`,
    `style-src 'unsafe-inline'${remote}`,
    `font-src data:${remote}`,
    'media-src data:'
  ].join('; ')
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<style>${EMAIL_BASE_CSS}${dark ? EMAIL_DARK_CSS : ''}</style></head><body>${body}</body></html>`
  )
}

/** 生成放进沙箱 iframe 的完整页面；默认不加载远程图片，防止追踪 */
export function buildEmailDocument(detail: MessageDetail, allowRemote: boolean, dark = false): string {
  return wrapEmailDocument(sanitizeEmailBody(detail, allowRemote), allowRemote, dark)
}

/** 打印 / 存 PDF 用的版面：顶上带主题、发件人、时间，正文始终用浅色 */
export function buildPrintDocument(detail: MessageDetail, allowRemote: boolean): string {
  const remote = allowRemote ? ' https: http:' : ''
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `img-src data: cid:${remote}`,
    `style-src 'unsafe-inline'${remote}`,
    `font-src data:${remote}`
  ].join('; ')
  const body = detail.html ? sanitizeEmailHtml(detail.html, allowRemote) : textToHtml(detail.text)
  const row = (label: string, value: string): string =>
    value ? `<tr><td class="k">${label}</td><td>${escapeHtml(value)}</td></tr>` : ''
  const head =
    `<div class="bb-print-head"><h1>${escapeHtml(detail.subject || '（无主题）')}</h1><table>` +
    row('发件人', joinAddresses(detail.from)) +
    row('收件人', joinAddresses(detail.to)) +
    row('抄送', joinAddresses(detail.cc)) +
    row('时间', fullDate(detail.date)) +
    (detail.attachments.length ? row('附件', detail.attachments.map((a) => a.filename).join('、')) : '') +
    '</table></div>'
  const css =
    '.bb-print-head{font-family:"Microsoft YaHei UI","Segoe UI",Arial,sans-serif;border-bottom:1px solid #ccc;margin:0 0 18px;padding:0 0 12px;color:#111}' +
    '.bb-print-head h1{font-size:18px;margin:0 0 10px}' +
    '.bb-print-head table{border-collapse:collapse;font-size:12.5px}' +
    '.bb-print-head td{padding:2px 0;vertical-align:top}' +
    '.bb-print-head td.k{color:#666;padding-right:14px;white-space:nowrap}'
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<title>${escapeHtml(detail.subject || '邮件')}</title>` +
    `<style>${EMAIL_BASE_CSS}${css}</style></head><body>${head}${body}</body></html>`
  )
}

const DROP_TAGS =
  'script,style,link,meta,base,iframe,frame,frameset,object,embed,form,input,button,select,textarea,title,svg,math,' +
  'noscript,xmp,noembed,noframes,plaintext,listing,template,video,audio,source,track,picture,canvas,applet,dialog'

/**
 * 回复/转发/草稿恢复时把 HTML 放进主窗口编辑器：
 * 使用 DOMPurify + 严格内联 CSS 属性白名单清洗，剥离所有 id/class/name（防 DOM Clobbering 与界面样式劫持），
 * 仅保留编辑器自身依赖的 data-signature / data-quote-head 标记。
 */
export function sanitizeForQuote(html: string, allowRemote: boolean, _keepClass = false): string {
  const frag = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORCE_BODY: true,
    FORBID_TAGS: [...COMMON_FORBID_TAGS, 'style'],
    FORBID_ATTR: [...COMMON_FORBID_ATTR, 'id', 'class', 'name'],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ['data-signature', 'data-quote-head'],
    RETURN_DOM_FRAGMENT: true
  }) as unknown as DocumentFragment

  frag.querySelectorAll('*').forEach((node) => {
    const el = node as HTMLElement
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase()
      if (name === 'href' || name === 'src' || name === 'background' || name === 'poster') {
        if (!urlAllowed(name, attr.value, allowRemote)) el.removeAttribute(attr.name)
      }
    }
    sanitizeInlineStyle(el, allowRemote, true)
    if (el.tagName === 'IMG' && !el.getAttribute('src')) el.remove()
  })

  const box = document.createElement('div')
  box.appendChild(frag)
  return box.innerHTML
}

/** 把邮件正文的 HTML 转成 Markdown。邮件的排版千奇百怪，这里只求文字、链接、列表、标题不丢 */
export function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelectorAll(DROP_TAGS).forEach((el) => el.remove())
  const walk = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent || '').replace(/\s+/g, ' ')
    if (node.nodeType !== 1) return ''
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()
    const inner = (): string => [...el.childNodes].map(walk).join('')
    const flat = (): string => inner().replace(/\s+/g, ' ').trim()
    if (/^h[1-6]$/.test(tag)) {
      const t = flat()
      return t ? `\n\n${'#'.repeat(Number(tag[1]))} ${t}\n\n` : ''
    }
    switch (tag) {
      case 'br':
        return '\n'
      case 'hr':
        return '\n\n---\n\n'
      case 'strong':
      case 'b': {
        const t = flat()
        return t ? `**${t}**` : ''
      }
      case 'em':
      case 'i': {
        const t = flat()
        return t ? `*${t}*` : ''
      }
      case 'a': {
        const t = flat()
        const href = el.getAttribute('href') || ''
        if (!/^(https?:|mailto:)/i.test(href)) return t
        if (!t || t === href) return href
        return `[${t}](${href})`
      }
      case 'img': {
        const src = el.getAttribute('src') || ''
        const alt = (el.getAttribute('alt') || '').trim()
        return /^https?:/i.test(src) && alt ? `![${alt}](${src})` : ''
      }
      case 'ul':
      case 'ol': {
        let n = 0
        const lines = [...el.children]
          .filter((c) => c.tagName === 'LI')
          .map((li) => `${tag === 'ol' ? `${++n}.` : '-'} ${walk(li).replace(/\s*\n\s*/g, ' ').trim()}`)
        return `\n\n${lines.join('\n')}\n\n`
      }
      case 'tr': {
        const cells = [...el.children].map((c) => walk(c).replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean)
        return cells.length ? cells.join(' | ') + '\n' : ''
      }
      case 'blockquote': {
        const t = inner().trim()
        return t ? `\n\n${t.split('\n').map((l) => '> ' + l).join('\n')}\n\n` : ''
      }
      case 'pre':
        return `\n\n\`\`\`\n${el.textContent || ''}\n\`\`\`\n\n`
      case 'p':
      case 'div':
      case 'table':
      case 'section':
      case 'article':
      case 'header':
      case 'footer':
      case 'li':
        return `\n\n${inner()}\n\n`
      default:
        return inner()
    }
  }
  return walk(doc.body)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 整封邮件的 Markdown 或纯文字版本，用于复制 */
export function mailAsText(detail: MessageDetail, markdown: boolean): string {
  const body = detail.html ? htmlToMarkdown(detail.html) : detail.text.trim()
  const plain = (t: string): string =>
    t
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/^#{1,6} /gm, '')
  const lines = [
    ['发件人', joinAddresses(detail.from)],
    ['收件人', joinAddresses(detail.to)],
    ['抄送', joinAddresses(detail.cc)],
    ['时间', fullDate(detail.date)]
  ].filter(([, v]) => v)
  if (markdown) {
    return `# ${detail.subject || '（无主题）'}\n\n${lines.map(([k, v]) => `- **${k}：** ${v}`).join('\n')}\n\n---\n\n${body}\n`
  }
  return `${detail.subject || '（无主题）'}\n${lines.map(([k, v]) => `${k}：${v}`).join('\n')}\n\n${plain(body)}\n`
}

export function quoteHeader(detail: MessageDetail): string {
  const from = detail.from[0]
  return `在 ${fullDate(detail.date)}，${escapeHtml(from ? formatAddress(from) : '对方')} 写道：`
}

export function prefixSubject(subject: string, prefix: 'Re' | 'Fwd'): string {
  const re = prefix === 'Re' ? /^(re|回复|答复)\s*[:：]/i : /^(fwd?|转发)\s*[:：]/i
  return re.test(subject.trim()) ? subject : `${prefix}: ${subject}`
}

/** 「稍后处理」和「定时发送」用的几个常用时间 */
export function timePresets(now = new Date()): { label: string; at: number }[] {
  const at = (dayOffset: number, hour: number): number => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, 0, 0, 0)
    return d.getTime()
  }
  const out: { label: string; at: number }[] = []
  const h = now.getHours()
  out.push({ label: '3 小时后', at: now.getTime() + 3 * 3600 * 1000 })
  if (h < 17) out.push({ label: '今天晚上 20:00', at: at(0, 20) })
  out.push({ label: '明天上午 9:00', at: at(1, 9) })
  out.push({ label: '后天上午 9:00', at: at(2, 9) })
  // 下周一；今天就是周一时指的是七天后
  const toMonday = (8 - now.getDay()) % 7 || 7
  out.push({ label: '下周一上午 9:00', at: at(toMonday, 9) })
  return out
}

/** 把时间写成「今天 20:00」「明天 9:00」「10月8日 9:00」这样 */
export function friendlyTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const diff = Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0) / 86400000)
  const time = `${d.getHours()}:${pad(d.getMinutes())}`
  if (diff === 0) return `今天 ${time}`
  if (diff === 1) return `明天 ${time}`
  if (diff === 2) return `后天 ${time}`
  // 不是今年的要带上年份，不然去年的备份看着像刚做的
  const year = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}年`
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${time}`
}

/** datetime-local 输入框需要的格式 */
export function toLocalInput(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 账号小图标上的字：取显示名称的第一个字，没有名称时取邮箱地址的第一个字 */
export function accountInitial(a: { name: string; email: string }): string {
  return ((a.name || '').trim() || a.email).charAt(0).toUpperCase()
}

// 常见邮箱的叫法；不在这里面的用域名的第一段
const PROVIDER_TAGS: Record<string, string> = {
  qq: 'QQ',
  foxmail: 'Foxmail',
  '163': '163',
  '126': '126',
  yeah: 'Yeah',
  '139': '139',
  sina: '新浪',
  sohu: '搜狐',
  aliyun: '阿里云',
  gmail: 'Gmail',
  googlemail: 'Gmail',
  outlook: 'Outlook',
  hotmail: 'Hotmail',
  live: 'Live',
  icloud: 'iCloud',
  me: 'iCloud',
  yahoo: 'Yahoo',
  proton: 'Proton',
  protonmail: 'Proton'
}

/**
 * 每个邮箱在列表里显示的短标签：用户自己起了就用自己的；
 * 没起的按邮箱服务商取（QQ、Gmail、公司域名…），两个邮箱撞名了就改用 @ 前面的那一段来区分
 */
export function accountTags(accounts: { id: string; email: string; tag?: string }[]): Record<string, string> {
  const auto = (email: string): string => {
    const first = ((email.split('@')[1] || '').toLowerCase().replace(/^(mail|vip|exmail)\./, '').split('.')[0] || '').trim()
    return PROVIDER_TAGS[first] || (first ? first.charAt(0).toUpperCase() + first.slice(1, 8) : '邮箱')
  }
  const base = accounts.map((a) => (a.tag || '').trim() || auto(a.email))
  const count = new Map<string, number>()
  for (const b of base) count.set(b, (count.get(b) || 0) + 1)
  const out: Record<string, string> = {}
  accounts.forEach((a, i) => {
    const custom = (a.tag || '').trim()
    out[a.id] = custom || ((count.get(base[i]) || 0) > 1 ? a.email.split('@')[0].slice(0, 8) || base[i] : base[i])
  })
  return out
}

/** 账号小图标上的字：取标签的头一两个字（QQ、Gm、16、公…），比只用名字的第一个字好认——几个邮箱的显示名称经常是同一个 */
export function tagMark(tag: string): string {
  const t = (tag || '').trim()
  if (!t) return '?'
  // 汉字一个就够占满了；字母数字取两个
  return /^[\x00-\x7f]{2}/.test(t) ? t.slice(0, 2) : t.charAt(0)
}

/** 邮件的纯文字正文；只有 HTML 的邮件就从 HTML 里取出文字 */
export function plainText(d: MessageDetail): string {
  if (d.text && d.text.trim()) return d.text
  if (!d.html) return ''
  try {
    const doc = new DOMParser().parseFromString(d.html, 'text/html')
    doc.querySelectorAll('style,script,head').forEach((n) => n.remove())
    return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n')
  } catch {
    return ''
  }
}

/** 交给 AI 的邮件内容 */
export function aiMailOf(d: MessageDetail): AiMail {
  return { from: joinAddresses(d.from), to: joinAddresses(d.to), subject: d.subject, date: d.date, text: plainText(d) }
}
