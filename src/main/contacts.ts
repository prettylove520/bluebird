// 联系人：写信时用来自动补全收件人。
// 没有单独的通讯录，是从往来邮件里慢慢攒出来的：给谁发过信、谁给你发过信（机器发的通知不算）。
// 只存在本机的 contacts.json 里。

import { app } from 'electron'
import { join } from 'path'
import type { Contact } from '../shared/types'
import { readJsonSafe, writeJsonSafe } from './jsonfile'
import { pinyinKeys, type PinyinKeys } from './pinyin'

interface Entry {
  name: string
  /** 分数越高排得越靠前：发过信的比只收过信的高 */
  score: number
  last: number
  /** 给这个人发过信 */
  sent?: boolean
  /** 见过的几封邮件的标识（最多记 3 个）。用来判断「是不是第一次来信」，也防止同一封信被反复计数 */
  ids?: string[]
  /** 用户在设置里删掉了：不再提示，也不再自动收集回来 */
  removed?: boolean
}

let book: Record<string, Entry> | null = null
let timer: NodeJS.Timeout | null = null
const file = (): string => join(app.getPath('userData'), 'contacts.json')

function load(): Record<string, Entry> {
  if (!book) book = readJsonSafe<Record<string, Entry>>(file(), {})
  return book
}

function persistContactsNow(): void {
  try {
    // 攒得太多时仅淘汰低分活跃联系人，单独保留 removed 墓碑（最多 2000 条）防止已删联系人复活
    const b = load()
    const entries = Object.entries(b)
    const active = entries.filter(([, e]) => !e.removed)
    const removed = entries.filter(([, e]) => e.removed)
    if (active.length > 5000 || removed.length > 2000) {
      const keepActive = active.sort((x, y) => y[1].score - x[1].score || y[1].last - x[1].last).slice(0, 4000)
      const keepRemoved = removed.sort((x, y) => y[1].last - x[1].last).slice(0, 2000)
      book = Object.fromEntries([...keepActive, ...keepRemoved])
    }
    writeJsonSafe(file(), book)
  } catch (err) {
    console.warn('保存联系人失败', (err as Error).message)
  }
}

function saveSoon(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    persistContactsNow()
  }, 5000)
}

/** 退出程序前补刷尚未落盘的联系人变更 */
export function flushContacts(): void {
  if (!timer) return
  clearTimeout(timer)
  timer = null
  persistContactsNow()
}

const VALID = /^[^@\s<>"',;]+@[^@\s<>"',;]+\.[^@\s<>"',;]+$/
const ROBOT = /(^|[-_.+])(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|mailer(-daemon)?|postmaster|bounces?|unsubscribe|unsub|leave)([-_.+]|@)/i

/**
 * 记下一批地址。kind：sent = 你给他们发过信；received = 他们给你发过信。
 * id 是那封邮件的标识：同一封邮件不管列表刷新多少次、程序重启多少次，都只算一次。不传就每次都算（用于刚发出的信）。
 */
export function noteContacts(list: { name?: string; address?: string }[], kind: 'sent' | 'received', id?: string, when?: number): void {
  const b = load()
  let changed = false
  for (const a of list) {
    const address = (a.address || '').trim().toLowerCase()
    if (!VALID.test(address) || ROBOT.test(address)) continue
    const e = b[address] ?? { name: '', score: 0, last: 0 }
    if (e.removed) continue
    if (id) {
      const ids = e.ids ?? []
      if (ids.includes(id)) continue
      // 只需要知道「是不是不止一封」，记满 3 个 id 后不再增加 ids，但仍更新最近往来时间与发信显示名
      if (ids.length >= 3) {
        const ts = when && when > 0 ? when : Date.now()
        const name = (a.name || '').trim().replace(/^['"]|['"]$/g, '')
        let updated = false
        if (ts > e.last) {
          e.last = ts
          updated = true
        }
        if (kind === 'sent' && !e.sent) {
          e.sent = true
          updated = true
        }
        if (name && name.toLowerCase() !== address && (!e.name || kind === 'sent') && name !== e.name) {
          e.name = name
          updated = true
        }
        if (updated) {
          b[address] = e
          changed = true
        }
        continue
      }
      e.ids = [...ids, id]
    }
    const name = (a.name || '').trim().replace(/^['"]|['"]$/g, '')
    if (name && name.toLowerCase() !== address && (!e.name || kind === 'sent')) e.name = name
    e.score += kind === 'sent' ? 5 : 1
    if (kind === 'sent') e.sent = true
    e.last = Math.max(e.last, when && when > 0 ? when : Date.now())
    b[address] = e
    changed = true
  }
  if (changed) saveSoon()
}

// 名字的拼音关键字（按需算，同一个名字只算一次）
const pyCache = new Map<string, PinyinKeys | null>()
function keysOf(name: string): PinyinKeys | null {
  if (!name) return null
  let k = pyCache.get(name)
  if (k === undefined) {
    k = pinyinKeys(name)
    if (pyCache.size > 8000) {
      let n = 0
      for (const old of pyCache.keys()) {
        pyCache.delete(old)
        if (++n >= 2000) break
      }
    }
    pyCache.set(name, k)
  }
  return k
}

/** 按输入的几个字找联系人：名字、地址里包含就算，也认拼音（全拼的姓、首字母），开头匹配的排前面 */
export function searchContacts(query: string, limit = 8): Contact[] {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const letters = /^[a-z]{1,20}$/.test(q)
  const b = load()
  const hits: { c: Contact; rank: number }[] = []
  for (const [address, e] of Object.entries(b)) {
    if (e.removed) continue
    const name = e.name.toLowerCase()
    let starts = address.startsWith(q) || name.startsWith(q)
    let found = starts || address.includes(q) || name.includes(q)
    let py = 0
    if (!found && letters) {
      const k = keysOf(e.name)
      if (k) {
        // 拼音：开头对上（zhang、zjg、zhangjg）排前面；只打两个字母以上时，中间对上也算
        if (k.mixed.startsWith(q) || k.initials.startsWith(q)) py = 2
        else if (q.length >= 2 && (k.mixed.includes(q) || k.initials.includes(q))) py = 1
      }
      if (py) {
        found = true
        starts = py === 2
      }
    }
    if (!found) continue
    hits.push({ c: { name: e.name, address }, rank: (starts ? 1000 : 0) + (e.sent ? 500 : 0) + Math.min(e.score, 400) + Math.min(e.last / 1e11, 20) })
  }
  return hits
    .sort((x, y) => y.rank - x.rank)
    .slice(0, limit)
    .map((h) => h.c)
}

/** 这个发件人是不是「认识的」：给他发过信，或者收到过他不止一封信 */
export function isKnownSender(address: string): boolean {
  const e = load()[String(address || '').trim().toLowerCase()]
  return !!e && !e.removed && (!!e.sent || (e.ids?.length ?? 0) >= 2)
}

/** 设置里的联系人列表：发过信的排前面，其次按最近往来 */
export function listContacts(): (Contact & { sent: boolean; last: number })[] {
  return Object.entries(load())
    .filter(([, e]) => !e.removed)
    .map(([address, e]) => ({ name: e.name, address, sent: !!e.sent, last: e.last }))
    .sort((x, y) => Number(y.sent) - Number(x.sent) || y.last - x.last)
}

/** 删掉一个联系人（记一笔「删过」及时间戳，免得下次扫描又收集回来） */
export function removeContact(address: string): void {
  const b = load()
  const key = String(address || '').trim().toLowerCase()
  if (!b[key]) return
  b[key] = { name: '', score: 0, last: Date.now(), removed: true }
  saveSoon()
}
