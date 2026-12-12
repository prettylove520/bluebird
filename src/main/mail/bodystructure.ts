// IMAP BODYSTRUCTURE 树遍历与辅助解码：
// 用于在不下载整封超大邮件的前提下，精准区分正文 Part、内嵌 cid 图片、日历 .ics 与大附件元数据，
// 防止 100 层嵌套畸形 MIME（MIME Bomb）并支持 GBK/GB18030/RFC2047 兼容解码。

import type { MessageStructureObject } from 'imapflow'
import type { AttachmentInfo } from '../../shared/types'

export interface PartDescriptor {
  part: string
  type: string
  charset?: string
  encoding?: string
  size: number
  filename?: string
  contentId?: string
  disposition?: string
}

export interface InspectedBody {
  htmlParts: PartDescriptor[]
  textParts: PartDescriptor[]
  inlineImages: PartDescriptor[]
  calendarPart?: PartDescriptor
  attachments: (AttachmentInfo & { part: string; encoding?: string; charset?: string })[]
}

const MAX_DEPTH = 32
const MAX_NODES = 512

/** 校验并清洗 IMAP BODYSTRUCTURE part 编号（仅允许纯数字点分路径如 "1" / "1.2.3"，防止注入 HEADER/TEXT 等非附件段） */
export function sanitizePart(part?: unknown): string | undefined {
  if (typeof part !== 'string') return undefined
  const t = part.trim()
  if (!t || t.length > 64 || !/^\d+(?:\.\d+)*$/.test(t)) return undefined
  return t
}

/** 截断读取场景下剥离末尾 1~3 个不完整 UTF-8 多字节残尾，避免被误判为 GBK 乱码 */
function stripIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (!buf.length) return buf
  const check = Math.min(buf.length, 4)
  for (let i = 1; i <= check; i++) {
    const b = buf[buf.length - i]
    // ASCII 字节说明之前已完整结束
    if ((b & 0x80) === 0) return buf
    // 找到多字节起始字节（非 10xxxxxx 续字节）
    if ((b & 0xc0) !== 0x80) {
      const expected = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
      return i < expected ? buf.subarray(0, buf.length - i) : buf
    }
  }
  return buf
}

/** 解码未知/非 UTF-8 文本缓冲区（优先声明字符集；无声明且 UTF-8 含乱码时仅当 GB18030/GBK 明显更干净才回落） */
export function decodeTextBuffer(buf: Buffer, declaredCharset?: string, truncated = false): string {
  const cs = (declaredCharset || '').split('*')[0].trim().toLowerCase()
  if (cs && cs !== 'utf-8' && cs !== 'utf8' && cs !== 'us-ascii' && cs !== 'ascii') {
    const normalized = cs === 'gb2312' || cs === 'gbk' ? 'gb18030' : cs
    try {
      return new TextDecoder(normalized, { fatal: false }).decode(buf)
    } catch {
      // 不认识的字符集回落下面逻辑
    }
  }
  const target = truncated ? stripIncompleteUtf8Tail(buf) : buf
  const utf8 = target.toString('utf8')
  const utf8Bad = (utf8.match(/\ufffd/g) || []).length
  if (utf8Bad > 0) {
    for (const fallback of ['gb18030', 'gbk']) {
      try {
        const cand = new TextDecoder(fallback, { fatal: false }).decode(target)
        const candBad = (cand.match(/\ufffd/g) || []).length
        if (candBad < utf8Bad) return cand
      } catch {
        // 当前运行环境不支持则跳过
      }
    }
  }
  return utf8
}

function decodeEncodedWordBytes(enc: string, payload: string): Buffer {
  if (enc.toUpperCase() === 'B') return Buffer.from(payload, 'base64')
  const bytes: number[] = []
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i]
    if (ch === '_') bytes.push(0x20)
    else if (ch === '=' && i + 2 < payload.length && /^[0-9a-fA-F]{2}$/.test(payload.slice(i + 1, i + 3))) {
      bytes.push(parseInt(payload.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(payload.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

/** 兜底解码参数或邮件头中可能残余的 RFC 2047 编码词（合并相邻同字符集字节，防止多字节汉字被拆断，兼容 charset*lang） */
export function decodeMimeWords(input: string): string {
  if (!input || !input.includes('=?')) return input
  const re = /=\?([^?\s]+)\?([bqBQ])\?([^?]*)\?=/g
  let out = ''
  let lastIndex = 0
  let pendingCharset = ''
  let pendingChunks: Buffer[] = []

  const flush = (): void => {
    if (!pendingChunks.length) return
    out += decodeTextBuffer(Buffer.concat(pendingChunks), pendingCharset)
    pendingChunks = []
    pendingCharset = ''
  }

  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    const gap = input.slice(lastIndex, m.index)
    const charset = m[1].split('*')[0].trim().toLowerCase()
    const isAdjacentEncoded = pendingChunks.length > 0 && /^[ \t\r\n]*$/.test(gap)

    if (!isAdjacentEncoded) {
      flush()
      out += gap
    } else if (charset !== pendingCharset) {
      // RFC 2047 规定相邻编码词间纯空白忽略，但字符集不同需分别解码
      flush()
    }

    try {
      pendingCharset = charset
      pendingChunks.push(decodeEncodedWordBytes(m[2], m[3]))
    } catch {
      flush()
      out += m[0]
    }
    lastIndex = re.lastIndex
  }

  flush()
  out += input.slice(lastIndex)
  return out
}

function appendPercentDecoded(bytes: number[], text: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '%' && i + 2 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(text.charCodeAt(i) & 0xff)
    }
  }
}

function appendLiteralBytes(bytes: number[], text: string): void {
  const raw = Buffer.from(text, 'utf8')
  for (let i = 0; i < raw.length; i++) bytes.push(raw[i])
}

/** 从 dispositionParameters / parameters 里兼容提取文件名（支持 RFC 2231 混合编码续段与 RFC 2047） */
function extractFilename(node: MessageStructureObject): string {
  const pick = (params?: Record<string, string>, baseKey = 'filename'): string => {
    if (!params) return ''
    const lower: Record<string, string> = {}
    for (const [k, v] of Object.entries(params)) lower[k.toLowerCase()] = v
    if (lower[baseKey]) return decodeMimeWords(lower[baseKey])
    if (lower[baseKey + '*']) return decodeRfc2231([{ encoded: true, val: lower[baseKey + '*'] }])
    // RFC 2231 分段参数：filename*0*=utf-8''...; filename*1=literal%20text
    const parts: { idx: number; encoded: boolean; val: string }[] = []
    for (const [k, v] of Object.entries(lower)) {
      const m = new RegExp(`^${baseKey}\\*(\\d+)(\\*?)$`).exec(k)
      if (m) parts.push({ idx: Number(m[1]), encoded: m[2] === '*', val: v })
    }
    if (!parts.length) return ''
    parts.sort((a, b) => a.idx - b.idx)
    if (parts.some((p) => p.encoded)) return decodeRfc2231(parts)
    return decodeMimeWords(parts.map((p) => p.val).join(''))
  }
  return (pick(node.dispositionParameters, 'filename') || pick(node.parameters, 'name')).trim()
}

function decodeRfc2231(parts: { encoded: boolean; val: string }[]): string {
  let charset = 'utf-8'
  let headerParsed = false
  const bytes: number[] = []
  try {
    for (const p of parts) {
      let text = p.val
      if (p.encoded && !headerParsed) {
        headerParsed = true
        const m = /^([^']*)'[^']*'(.*)$/.exec(text)
        if (m) {
          charset = m[1] || 'utf-8'
          text = m[2]
        }
      }
      if (p.encoded) appendPercentDecoded(bytes, text)
      else appendLiteralBytes(bytes, text)
    }
    return decodeTextBuffer(Buffer.from(bytes), charset)
  } catch {
    return parts.map((p) => p.val).join('')
  }
}

function estimateDecodedSize(size?: number, encoding?: string): number {
  const raw = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 0
  if (encoding === 'base64') return Math.floor(raw * 0.75)
  return raw
}

/** 遍历 IMAP BODYSTRUCTURE，区分正文、内嵌图片、日历邀请与附件列表 */
export function inspectBodyStructure(root?: MessageStructureObject): InspectedBody {
  const out: InspectedBody = { htmlParts: [], textParts: [], inlineImages: [], attachments: [] }
  if (!root || typeof root !== 'object') return out

  let visited = 0
  const walk = (node: MessageStructureObject, depth: number, inRelated: boolean, isRoot: boolean): void => {
    if (!node || depth > MAX_DEPTH || ++visited > MAX_NODES) return
    const type = (node.type || '').toLowerCase().trim()
    const disposition = (node.disposition || '').toLowerCase().trim()
    const encoding = (node.encoding || '').toLowerCase().trim()
    const filename = extractFilename(node)
    const part = node.part || (isRoot && !node.childNodes?.length ? '1' : '')

    // 嵌套转发邮件（message/rfc822）统一作为 .eml 附件保留，防止 imapflow 复用父节点 part 导致整封带头原文渗入正文或拆散内部附件
    if (type === 'message/rfc822') {
      if (part) {
        out.attachments.push({
          index: out.attachments.length,
          part,
          filename: filename || `转发邮件${out.attachments.length + 1}.eml`,
          contentType: type,
          size: estimateDecodedSize(node.size, encoding),
          encoding
        })
      }
      return
    }

    if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
      const nextRelated = inRelated || type === 'multipart/related'
      for (const child of node.childNodes) walk(child, depth + 1, nextRelated, false)
      return
    }

    if (!part) return

    const contentId = (node.id || '').replace(/^<|>$/g, '').trim()
    const charset = (node.parameters?.charset || node.parameters?.CHARSET || '').trim() || undefined
    const size = estimateDecodedSize(node.size, encoding)
    const desc: PartDescriptor = {
      part,
      type: type || 'application/octet-stream',
      charset,
      encoding,
      size,
      filename: filename || undefined,
      contentId: contentId || undefined,
      disposition: disposition || undefined
    }

    const isCalendar = desc.type === 'text/calendar' || /\.ics$/i.test(filename)
    if (isCalendar && !out.calendarPart) out.calendarPart = desc

    // 带 Content-ID 的非显式 attachment 图片先记为候选内嵌图；若最终未被 HTML cid: 引用，上层会补回附件列表避免丢失
    const isInlineCidImage = !!contentId && desc.type.startsWith('image/') && disposition !== 'attachment'
    if (isInlineCidImage) {
      out.inlineImages.push(desc)
      return
    }

    const isExplicitAttachment = disposition === 'attachment'
    const isNamedNonBody =
      !!filename &&
      (desc.type !== 'text/plain' && desc.type !== 'text/html') &&
      !(inRelated && !!contentId && disposition !== 'attachment')
    // 带文件名的 text/plain 或 text/html（如 log.txt 未写 disposition）在已有正文后归为附件，避免拼进正文
    const isNamedTextAttachment =
      !!filename &&
      (desc.type === 'text/plain' || desc.type === 'text/html') &&
      disposition !== 'inline' &&
      (out.htmlParts.length > 0 || out.textParts.length > 0)
    // 无 contentId 的非 text/multipart 二进制节点（含 Apple Mail 无名 inline 图片/PDF）均归为附件，不静默丢弃
    const isUnnamedBinary =
      !filename &&
      !desc.type.startsWith('text/') &&
      !desc.type.startsWith('multipart/') &&
      !contentId

    if (isExplicitAttachment || isNamedNonBody || isNamedTextAttachment || isUnnamedBinary) {
      out.attachments.push({
        index: out.attachments.length,
        part,
        filename: filename || `附件${out.attachments.length + 1}`,
        contentType: desc.type,
        size,
        encoding,
        charset
      })
      return
    }

    if (desc.type === 'text/html') out.htmlParts.push(desc)
    else if (desc.type === 'text/plain') out.textParts.push(desc)
  }

  walk(root, 0, false, true)
  return out
}

const SAFE_INLINE_IMAGE = /^image\/(png|x-png|jpe?g|pjpeg|gif|webp|bmp)$/i

/** 把 HTML 中引用的 cid: 图片替换为 data: Base64 URL（仅限安全位图 MIME，不放行 SVG） */
export function inlineCidImages(html: string, cidMap: Map<string, { contentType: string; content: Buffer }>): string {
  if (!html || !cidMap.size || !/cid:/i.test(html)) return html
  const lookup = new Map<string, string>()
  for (const [rawId, item] of cidMap) {
    if (!SAFE_INLINE_IMAGE.test(item.contentType)) continue
    const dataUrl = `data:${item.contentType};base64,${item.content.toString('base64')}`
    const key = rawId.replace(/^<|>$/g, '').trim().toLowerCase()
    if (key) lookup.set(key, dataUrl)
  }
  if (!lookup.size) return html
  return html.replace(/cid:([^"'\s)>]+)/gi, (full, rawRef: string) => {
    const ref = rawRef.trim().toLowerCase()
    const direct = lookup.get(ref)
    if (direct) return direct
    try {
      const decoded = decodeURIComponent(rawRef).trim().toLowerCase()
      return lookup.get(decoded) ?? full
    } catch {
      return full
    }
  })
}

/** 把 BODYSTRUCTURE 解析出的 part 编号尽量匹配到 mailparser 生成的可见附件列表，方便后续按 part 流式下载 */
export function attachPartNumbers(parsedVisible: AttachmentInfo[], bodyAtts: InspectedBody['attachments']): AttachmentInfo[] {
  if (!parsedVisible.length || !bodyAtts.length) return parsedVisible
  const used = new Set<number>()
  return parsedVisible.map((att, pos) => {
    const name = (att.filename || '').trim().toLowerCase()
    const ct = (att.contentType || '').trim().toLowerCase()
    // 1. 优先文件名 + contentType 精确匹配
    let hit = bodyAtts.findIndex((b, i) => !used.has(i) && b.filename.trim().toLowerCase() === name && b.contentType.toLowerCase() === ct)
    // 2. 次优仅文件名匹配
    if (hit < 0 && name) hit = bodyAtts.findIndex((b, i) => !used.has(i) && b.filename.trim().toLowerCase() === name)
    // 3. 兜底同序号且同 contentType
    if (hit < 0 && pos < bodyAtts.length && !used.has(pos) && bodyAtts[pos].contentType.toLowerCase() === ct) hit = pos
    if (hit >= 0) {
      used.add(hit)
      return { ...att, part: bodyAtts[hit].part }
    }
    return att
  })
}

/** 在 BODYSTRUCTURE 解析结果（含普通附件与可能被补回附件栏的未引用内嵌图）中按 part 号查找元数据 */
export function findPartInInspected(
  inspected: InspectedBody,
  part: string
): { part: string; filename: string; contentType: string; size: number; charset?: string } | undefined {
  const att = inspected.attachments.find((a) => a.part === part)
  if (att) return att
  const img = inspected.inlineImages.find((a) => a.part === part)
  if (img) {
    const ext = img.type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'img'
    return {
      part: img.part,
      filename: img.filename || `图片.${ext}`,
      contentType: img.type,
      size: img.size,
      charset: img.charset
    }
  }
  return undefined
}
