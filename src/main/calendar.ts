// 日历邀请：读懂邮件里的 .ics（iCalendar），并生成「接受 / 待定 / 拒绝」的回复。
// 不依赖第三方库，只处理邮件邀请里常见的那部分：单个活动、时间、地点、组织者、参加者

import type { CalendarInvite, InviteAnswer } from '../shared/types'

interface Prop {
  name: string
  params: Record<string, string>
  value: string
  /** 原来的整行（回复时原样带回去） */
  line: string
}

/** 把「折行」的内容接回去，再拆成一行一个属性 */
function readProps(ics: string): Prop[] {
  const lines = ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n')
  const out: Prop[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    // 冒号前面是名字和参数；参数值可以用引号括起来，里面可能有冒号
    let inQuote = false
    let at = -1
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') inQuote = !inQuote
      else if (ch === ':' && !inQuote) {
        at = i
        break
      }
    }
    if (at < 1) continue
    const head = line.slice(0, at)
    const value = line.slice(at + 1)
    const parts: string[] = []
    let cur = ''
    inQuote = false
    for (const ch of head) {
      if (ch === '"') inQuote = !inQuote
      if (ch === ';' && !inQuote) {
        parts.push(cur)
        cur = ''
      } else cur += ch
    }
    parts.push(cur)
    const params: Record<string, string> = {}
    for (const p of parts.slice(1)) {
      const eq = p.indexOf('=')
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '')
    }
    out.push({ name: parts[0].toUpperCase(), params, value, line })
  }
  return out
}

// 一次扫完：「\\n」（转义的反斜杠后面跟着 n）不能被当成换行
const unescapeText = (v: string): string => v.replace(/\\([nN,;\\])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c))
const escapeText = (v: string): string => v.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')

// Outlook 等用 Windows 的时区名，换成通用 IANA 名字
const WIN_TZ: Record<string, string> = {
  'china standard time': 'Asia/Shanghai',
  'taipei standard time': 'Asia/Taipei',
  'tokyo standard time': 'Asia/Tokyo',
  'korea standard time': 'Asia/Seoul',
  'singapore standard time': 'Asia/Singapore',
  'se asia standard time': 'Asia/Bangkok',
  'india standard time': 'Asia/Kolkata',
  'sri lanka standard time': 'Asia/Colombo',
  'myanmar standard time': 'Asia/Yangon',
  'west asia standard time': 'Asia/Tashkent',
  'arabian standard time': 'Asia/Dubai',
  'arab standard time': 'Asia/Riyadh',
  'arabic standard time': 'Asia/Baghdad',
  'israel standard time': 'Asia/Jerusalem',
  'turkey standard time': 'Europe/Istanbul',
  'utc': 'UTC',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'w. europe standard time': 'Europe/Berlin',
  'romance standard time': 'Europe/Paris',
  'central europe standard time': 'Europe/Budapest',
  'central european standard time': 'Europe/Warsaw',
  'e. europe standard time': 'Europe/Bucharest',
  'fle standard time': 'Europe/Kiev',
  'gtb standard time': 'Europe/Bucharest',
  'russian standard time': 'Europe/Moscow',
  'north asia standard time': 'Asia/Krasnoyarsk',
  'south africa standard time': 'Africa/Johannesburg',
  'pacific standard time': 'America/Los_Angeles',
  'mountain standard time': 'America/Denver',
  'central standard time': 'America/Chicago',
  'central standard time (mexico)': 'America/Mexico_City',
  'eastern standard time': 'America/New_York',
  'atlantic standard time': 'America/Halifax',
  'e. south america standard time': 'America/Sao_Paulo',
  'pacific sa standard time': 'America/Santiago',
  'aus central standard time': 'Australia/Darwin',
  'aus eastern standard time': 'Australia/Sydney',
  'w. australia standard time': 'Australia/Perth',
  'new zealand standard time': 'Pacific/Auckland'
}

/** 某个时刻在某个时区比 UTC 快多少毫秒 */
function offsetAt(utc: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(new Date(utc))) if (x.type !== 'literal') p[x.type] = Number(x.value)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second)
  return asUtc - Math.floor(utc / 1000) * 1000
}

/** 解析 DTSTART/DTEND：返回毫秒；全天的活动按本机时区的 0 点算，校验日期范围避免非法数字静默进位 */
function parseTime(p: Prop): { ms: number; allDay: boolean } | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(p.value.trim())
  if (!m) return undefined
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined
  const checkDate = new Date(Date.UTC(y, mo - 1, d))
  if (checkDate.getUTCFullYear() !== y || checkDate.getUTCMonth() !== mo - 1 || checkDate.getUTCDate() !== d) return undefined
  if (m[4] === undefined || p.params.VALUE === 'DATE') return { ms: new Date(y, mo - 1, d).getTime(), allDay: true }
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] || 0)]
  if (h > 23 || mi > 59 || s > 60) return undefined
  if (m[7]) return { ms: Date.UTC(y, mo - 1, d, h, mi, s), allDay: false }
  const wall = Date.UTC(y, mo - 1, d, h, mi, s)
  const tzName = (p.params.TZID || '').trim()
  if (tzName) {
    const tz = WIN_TZ[tzName.toLowerCase()] || tzName
    try {
      // 先猜一个，再按那一刻的时差修正（夏令时切换的那几小时也够用）
      let guess = wall - offsetAt(wall, tz)
      guess = wall - offsetAt(guess, tz)
      if (Number.isFinite(guess)) return { ms: guess, allDay: false }
    } catch {
      // 不认识的时区名，按本机时区算
    }
  }
  return { ms: new Date(y, mo - 1, d, h, mi, s).getTime(), allDay: false }
}

const mailOf = (v: string): string => v.replace(/^mailto:/i, '').trim().toLowerCase()

const RULE_DAYS: Record<string, string> = { MO: '周一', TU: '周二', WE: '周三', TH: '周四', FR: '周五', SA: '周六', SU: '周日' }
function describeRule(rule: string): string {
  const r: Record<string, string> = {}
  for (const part of rule.split(';')) {
    const [k, v] = part.split('=')
    if (k && v) r[k.toUpperCase()] = v
  }
  const every = Number(r.INTERVAL) > 1 ? `每 ${r.INTERVAL} ` : '每'
  let text = ''
  if (r.FREQ === 'DAILY') text = `${every}天`
  else if (r.FREQ === 'WEEKLY') text = `${every}周` + (r.BYDAY ? `（${r.BYDAY.split(',').map((d) => RULE_DAYS[d.replace(/^[-+\d]+/, '')] || d).join('、')}）` : '')
  else if (r.FREQ === 'MONTHLY') text = `${every}个月`
  else if (r.FREQ === 'YEARLY') text = `${every}年`
  else return '重复活动'
  return `重复活动：${text}重复`
}

export interface ParsedInvite {
  invite: CalendarInvite
  /** 回复时要原样带回去的几行 */
  lines: { dtstart: string; dtend?: string; organizer?: string; recurrenceId?: string; rrule?: string }
  /** 受邀人里的邮箱地址（小写） */
  attendeeAddresses: string[]
}

/** 读邮件里的日历内容；隔离 VALARM 等嵌套子组件，兼容大文件切片与省略 DTSTART 的取消通知 */
export function parseInvite(ics: string): ParsedInvite | undefined {
  if (!ics || ics.length > 4 * 1024 * 1024 || !/BEGIN:VCALENDAR/i.test(ics)) return undefined
  // 超长企业日程仅提取前导 METHOD 与首个 VEVENT 切片解析，避免整份解析卡顿或直接丢弃邀请
  let source = ics
  if (source.length > 400_000) {
    const methodMatch = /^METHOD:[^\r\n]+/im.exec(source)
    const startIdx = source.search(/^BEGIN:VEVENT[ \t]*$/im)
    if (startIdx < 0) return undefined
    const endMatch = /^END:VEVENT[ \t]*$/im.exec(source.slice(startIdx))
    const endIdx = endMatch ? startIdx + endMatch.index + endMatch[0].length : Math.min(source.length, startIdx + 200_000)
    source = `BEGIN:VCALENDAR\r\n${methodMatch ? methodMatch[0] + '\r\n' : ''}${source.slice(startIdx, endIdx)}\r\nEND:VCALENDAR`
  }
  const props = readProps(source)
  const method = (props.find((p) => p.name === 'METHOD')?.value || 'PUBLISH').trim().toUpperCase()
  const begin = props.findIndex((p) => p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT')
  if (begin < 0) return undefined
  // 维护嵌套深度：仅收集 VEVENT 顶层（depth === 0）属性，隔离 BEGIN:VALARM ... END:VALARM 等子组件避免污染描述与参会人
  const ev: Prop[] = []
  let depth = 0
  for (let i = begin + 1; i < props.length; i++) {
    const p = props[i]
    if (p.name === 'BEGIN') {
      depth++
      continue
    }
    if (p.name === 'END') {
      if (depth === 0 && p.value.toUpperCase() === 'VEVENT') break
      if (depth > 0) depth--
      continue
    }
    if (depth === 0) ev.push(p)
  }
  const get = (name: string): Prop | undefined => ev.find((p) => p.name === name)

  const startProp = get('DTSTART')
  const start = startProp && parseTime(startProp)
  // RFC 5546 允许 METHOD:CANCEL 省略 DTSTART；非 CANCEL 邀请仍需有效开始时间
  if ((!startProp || !start) && method !== 'CANCEL') return undefined
  const endProp = get('DTEND')
  let endMs = endProp ? parseTime(endProp)?.ms : undefined
  if (endMs === undefined && start) {
    const rawDur = (get('DURATION')?.value || '').trim()
    const dur = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(rawDur)
    if (dur && (dur[1] || dur[2] || dur[3] || dur[4] || dur[5])) {
      const secs = (((Number(dur[1] || 0) * 7 + Number(dur[2] || 0)) * 24 + Number(dur[3] || 0)) * 60 + Number(dur[4] || 0)) * 60 + Number(dur[5] || 0)
      endMs = start.ms + secs * 1000
    }
  }
  if (endMs !== undefined && start && endMs < start.ms) endMs = undefined

  const orgProp = get('ORGANIZER')
  const organizer = orgProp && mailOf(orgProp.value) ? { name: unescapeText(orgProp.params.CN || ''), address: mailOf(orgProp.value) } : undefined
  const attendeeProps = ev.filter((p) => p.name === 'ATTENDEE')
  const status = (get('STATUS')?.value || '').trim().toUpperCase()
  const rrule = get('RRULE')

  let reply: CalendarInvite['reply']
  if (method === 'REPLY' && attendeeProps[0]) {
    const a = attendeeProps[0]
    reply = { name: unescapeText(a.params.CN || ''), address: mailOf(a.value), status: (a.params.PARTSTAT || 'NEEDS-ACTION').toLowerCase() }
  }
  const description = unescapeText(get('DESCRIPTION')?.value || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const invite: CalendarInvite = {
    method: (['REQUEST', 'CANCEL', 'REPLY', 'PUBLISH'].includes(method) ? method : 'PUBLISH') as CalendarInvite['method'],
    uid: (get('UID')?.value || '').trim().slice(0, 300),
    sequence: Number(get('SEQUENCE')?.value) || 0,
    summary: unescapeText(get('SUMMARY')?.value || '').slice(0, 300) || '（没有标题的活动）',
    start: start ? start.ms : 0,
    end: endMs,
    allDay: start ? start.allDay : false,
    location: unescapeText(get('LOCATION')?.value || '').slice(0, 300) || undefined,
    description: description ? description.slice(0, 600) : undefined,
    organizer,
    attendees: attendeeProps.length,
    reply,
    recurring: rrule ? describeRule(rrule.value) : undefined,
    cancelled: method === 'CANCEL' || status === 'CANCELLED'
  }
  return {
    invite,
    lines: {
      dtstart: startProp?.line || '',
      dtend: endProp?.line,
      organizer: orgProp?.line,
      recurrenceId: get('RECURRENCE-ID')?.line,
      rrule: rrule?.line
    },
    attendeeAddresses: attendeeProps.map((p) => mailOf(p.value))
  }
}

/**
 * 日历文件规定每行最多 75 个字节，长行要折成几行（续行以空格开头）。
 * 以前按 60 个「字」折，一个汉字占 3 个字节，中文标题一行能到 180 字节，严格的日历程序会读错；
 * 还可能把一个表情符号从中间切开。现在按字节数折，不切断任何一个字
 */
const fold = (line: string): string => {
  const out: string[] = []
  let cur = ''
  let bytes = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8')
    // 第一行最多 75 字节；后面的行开头有一个空格，所以正文最多 74 字节
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur)
      cur = ''
      bytes = 0
    }
    cur += ch
    bytes += n
  }
  out.push(cur)
  return out.map((l, i) => (i ? ' ' + l : l)).join('\r\n')
}

const STATUS_TEXT: Record<InviteAnswer, { part: string; verb: string }> = {
  accepted: { part: 'ACCEPTED', verb: '已接受' },
  tentative: { part: 'TENTATIVE', verb: '待定' },
  declined: { part: 'DECLINED', verb: '已拒绝' }
}

/** 生成给组织者的日历回复（iTIP REPLY） */
export function buildReply(parsed: ParsedInvite, me: { name: string; address: string }, answer: InviteAnswer): { ics: string; subject: string; text: string } {
  const { invite, lines } = parsed
  const st = STATUS_TEXT[answer]
  const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const cleanCn = me.name ? me.name.replace(/[\x00-\x1f\x7f"\\]/g, '').trim() : ''
  const cn = cleanCn ? `;CN="${cleanCn}"` : ''
  const body = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Bluebird//Mail//CN',
    'VERSION:2.0',
    'METHOD:REPLY',
    'BEGIN:VEVENT',
    `UID:${invite.uid}`,
    `SEQUENCE:${invite.sequence}`,
    `DTSTAMP:${now}`,
    lines.dtstart,
    ...(lines.dtend ? [lines.dtend] : []),
    ...(lines.recurrenceId ? [lines.recurrenceId] : []),
    `SUMMARY:${escapeText(invite.summary)}`,
    ...(lines.organizer ? [lines.organizer] : []),
    `ATTENDEE;PARTSTAT=${st.part}${cn}:mailto:${me.address}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ]
  return {
    ics: body.map(fold).join('\r\n') + '\r\n',
    subject: `${st.verb}：${invite.summary}`,
    text: `${me.name || me.address} ${st.verb}了活动「${invite.summary}」。`
  }
}
