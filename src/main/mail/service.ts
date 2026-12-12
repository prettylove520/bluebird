// 邮件操作：文件夹、列表、读信、标记、删除、搜索、附件

import { createWriteStream } from 'fs'
import { rename, rm } from 'fs/promises'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { randomUUID } from 'crypto'
import type { ImapFlow } from 'imapflow'
import { simpleParser, type AddressObject, type Attachment, type ParsedMail } from 'mailparser'
import type {
  Account,
  Address,
  AttachmentInfo,
  Folder,
  MessageDetail,
  MessagePage,
  MessageSummary,
  SpecialUse
} from '../../shared/types'
import { DETAIL_VERSION } from '../../shared/types'
import { parseInvite } from '../calendar'
import { dropBackground, withClient, withMailbox, type Lane } from './imap'
import { isConnectionError } from './errors'
import { classify, CLASSIFY_HEADERS, parseHeaders } from './classify'
import { attachPartNumbers, decodeMimeWords, decodeTextBuffer, findPartInInspected, inlineCidImages, inspectBodyStructure, sanitizePart } from './bodystructure'
import { noteContacts } from '../contacts'
import { getData } from '../userdata'
import { app } from 'electron'
import { basename, dirname, join } from 'path'
import { readJsonSafe, writeJsonSafe } from '../jsonfile'
import { allCachedLists, getCachedDetail, getCachedFolders, getCachedList, getFolderUidValidity, loadPreviews, savePreviews, syncFolderUidValidity } from '../cache'

function mailboxValidity(client: ImapFlow): string {
  const mb = client.mailbox
  return mb && typeof mb === 'object' && mb.uidValidity != null ? String(mb.uidValidity) : ''
}

/** 同步文件夹最新的 UIDVALIDITY；一旦变化，立即失效该文件夹的磁盘/内存缓存与待同步已读队列 */
export function handleFolderUidValidity(accountId: string, folder: string, validity: string): boolean {
  if (!validity) return false
  if (!syncFolderUidValidity(accountId, folder, validity)) return false
  console.warn(`[同步] ${accountId.slice(0, 8)} ${folder} 的 UIDVALIDITY 已变更，清理旧缓存与待同步已读记录`)
  forgetFolder(accountId, folder)
  return true
}

const PAGE_SIZE = 50
/** 核对未读时逐封看标记的最大封数 */
const UNSEEN_SCAN = 3000
/** 每个文件夹上一次记进日志的取信情况（没变就不重复记） */
const listNotes = new Map<string, string>()

const SPECIAL_MAP: Record<string, SpecialUse> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Trash': 'trash',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
  '\\All': 'all',
  '\\Flagged': 'flagged'
}

const SPECIAL_LABEL: Record<SpecialUse, string> = {
  inbox: '收件箱',
  drafts: '草稿箱',
  sent: '已发送',
  archive: '归档',
  all: '所有邮件',
  flagged: '已加星标',
  junk: '垃圾邮件',
  trash: '已删除'
}

const SPECIAL_ORDER: SpecialUse[] = ['inbox', 'drafts', 'sent', 'archive', 'flagged', 'all', 'junk', 'trash']

/** 按文件夹名称兜底识别（有些服务器不报告 special-use） */
function guessSpecial(path: string): SpecialUse | undefined {
  const p = path.toLowerCase()
  if (p === 'inbox') return 'inbox'
  if (/^(sent|sent messages|sent items|已发送|已发送邮件)$/.test(p)) return 'sent'
  if (/^(drafts|draft|草稿箱|草稿)$/.test(p)) return 'drafts'
  if (/^(trash|deleted|deleted messages|deleted items|已删除|垃圾箱)$/.test(p)) return 'trash'
  if (/^(junk|spam|junk e-mail|垃圾邮件)$/.test(p)) return 'junk'
  if (/^(archive|归档)$/.test(p)) return 'archive'
  return undefined
}

// 每个账号的文件夹缓存，用来找「已删除」「已发送」的路径
const folderCache = new Map<string, Folder[]>()

export async function listFolders(account: Account, lane: Lane = 'main'): Promise<Folder[]> {
  // 带上每个文件夹的未读数：服务器不支持 LIST-STATUS 时要一个个问，走代理要好几秒。
  // 刷新侧栏用后台连接（lane = bg），不让它堵在收件箱列表前面
  const list = await withClient(account, (c) => c.list({ statusQuery: { messages: true, unseen: true } }), lane)
  const used = new Set<SpecialUse>()
  const folders: Folder[] = []

  for (const f of list) {
    if (f.flags?.has('\\Noselect') || f.flags?.has('\\NonExistent')) continue
    let special: SpecialUse | undefined = f.specialUse ? SPECIAL_MAP[f.specialUse] : undefined
    if (!special) special = guessSpecial(f.path)
    // 同一种特殊文件夹只认第一个
    if (special && used.has(special)) special = undefined
    if (special) used.add(special)

    const parts = f.delimiter ? f.path.split(f.delimiter) : [f.path]
    folders.push({
      path: f.path,
      name: f.name,
      displayName: special ? SPECIAL_LABEL[special] : f.name,
      specialUse: special,
      unseen: f.status?.unseen ?? 0,
      total: f.status?.messages ?? 0,
      depth: special ? 0 : Math.max(0, parts.length - 1),
      delimiter: f.delimiter || undefined
    })
  }

  folders.sort((a, b) => {
    const ia = a.specialUse ? SPECIAL_ORDER.indexOf(a.specialUse) : 99
    const ib = b.specialUse ? SPECIAL_ORDER.indexOf(b.specialUse) : 99
    if (ia !== ib) return ia - ib
    return a.path.localeCompare(b.path, 'zh-CN')
  })

  folderCache.set(account.id, folders)
  return folders
}

async function findSpecial(account: Account, use: SpecialUse): Promise<string | undefined> {
  let folders = folderCache.get(account.id)
  if (!folders) folders = await listFolders(account)
  return folders.find((f) => f.specialUse === use)?.path
}

export function findSpecialPath(account: Account, use: SpecialUse): Promise<string | undefined> {
  return findSpecial(account, use)
}

// ---------------- 邮件列表 ----------------

interface BodyNode {
  type?: string
  disposition?: string
  dispositionParameters?: Record<string, string>
  parameters?: Record<string, string>
  childNodes?: BodyNode[]
}

function hasAttachment(node?: BodyNode): boolean {
  if (!node) return false
  if (node.disposition?.toLowerCase() === 'attachment') return true
  if (node.childNodes?.length) return node.childNodes.some(hasAttachment)
  const type = node.type?.toLowerCase() || ''
  const named = !!(node.dispositionParameters?.filename || node.parameters?.name)
  return named && !type.startsWith('text/') && node.disposition?.toLowerCase() !== 'inline'
}

function toAddr(list?: { name?: string; address?: string }[]): Address[] {
  return (list || []).map((a) => ({ name: a.name || '', address: a.address || '' }))
}

const SUMMARY_QUERY = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
  // 多取几个邮件头，用来判断是真人来信、系统通知还是订阅邮件
  headers: CLASSIFY_HEADERS
}

// imapflow 的 fetch 结果，这里只用到其中几个字段
interface FetchedMessage {
  uid: number
  seq: number
  flags?: Set<string>
  size?: number
  internalDate?: Date | string
  bodyStructure?: unknown
  headers?: Buffer
  envelope?: {
    date?: Date | string
    subject?: string
    messageId?: string
    inReplyTo?: string
    from?: { name?: string; address?: string }[]
    to?: { name?: string; address?: string }[]
  }
}

/** 从邮件头里取出所有 <...> 形式的 Message-ID */
function messageIds(text?: string): string[] {
  return (text || '').match(/<[^<>\s]+>/g) || []
}

/** 引用链特别长时只留最早的一个（话题的第一封）和最近的 29 个 */
function trimRefs(ids: string[]): string[] {
  return ids.length > 30 ? [ids[0], ...ids.slice(-29)] : ids
}

function toSummary(m: FetchedMessage, accountId: string, folder: string): MessageSummary {
  const date = m.envelope?.date || m.internalDate
  const sender = (m.envelope?.from?.[0]?.address || '').toLowerCase()
  return {
    category: getData().priority.includes(sender) ? 'personal' : classify(sender, m.headers, m.envelope?.from?.[0]?.name || '', m.envelope?.subject || ''),
    accountId,
    folder,
    uid: m.uid,
    seq: m.seq,
    subject: m.envelope?.subject || '',
    from: toAddr(m.envelope?.from),
    to: toAddr(m.envelope?.to),
    date: date ? new Date(date).toISOString() : new Date(0).toISOString(),
    seen: !!m.flags?.has('\\Seen'),
    flagged: !!m.flags?.has('\\Flagged'),
    answered: !!m.flags?.has('\\Answered'),
    hasAttachments: hasAttachment(m.bodyStructure as BodyNode),
    size: m.size || 0,
    messageId: messageIds(m.envelope?.messageId)[0],
    // 回复的是哪封、引用过哪些：串会话用。个别邮件引用链特别长，留最后 30 个就够了
    refs: trimRefs([...new Set([...messageIds(m.headers ? parseHeaders(m.headers)['references'] : ''), ...messageIds(m.envelope?.inReplyTo)])])
  }
}

// 个别邮件服务器不支持只取部分邮件头；遇到过一次就记住，之后不再请求（那个账号的邮件都算「个人」）
const noHeaderFetch = new Set<string>()

async function collect(
  client: ImapFlow,
  account: Account,
  path: string,
  range: string | number[],
  byUid: boolean
): Promise<MessageSummary[]> {
  const run = async (query: object): Promise<MessageSummary[]> => {
    const out: MessageSummary[] = []
    for await (const msg of client.fetch(range, query, { uid: byUid })) {
      out.push(toSummary(msg as unknown as FetchedMessage, account.id, path))
    }
    return out
  }
  const { headers: _headers, ...plain } = SUMMARY_QUERY
  if (noHeaderFetch.has(account.id)) return run(plain)
  try {
    return await run(SUMMARY_QUERY)
  } catch (err) {
    if (!client.usable) throw err
    console.warn(`[${account.email}] 取邮件头失败，改用不带分类的方式`, (err as Error).message)
    noHeaderFetch.add(account.id)
    return run(plain)
  }
}

/** 用已经连着的连接，按 UID 取几封邮件的列表摘要（新邮件监听用，不另外建连接） */
export function summarizeUids(client: ImapFlow, account: Account, path: string, uids: number[]): Promise<MessageSummary[]> {
  return uids.length ? collect(client, account, path, uids, true) : Promise.resolve([])
}

/**
 * 取这个文件夹里所有没读的邮件（最多最近 50 封）。
 * 列表只取最新一页，比这一页还旧的未读邮件不会出现，侧栏却把它算进了红点——有红点找不到邮件。单独问一次服务器补上
 */
export async function listUnseen(account: Account, path: string, skip: number[] = []): Promise<MessageSummary[]> {
  return withMailbox(
    account,
    path,
    async (client) => {
      // 1) 先按服务器的搜索结果。QQ 的搜索时灵时不灵（日志里多次「一次问完没有结果」），不能只靠它
      let searched: number[] = []
      try {
        const r = await client.search({ seen: false }, { uid: true })
        if (Array.isArray(r)) searched = r
      } catch {
        /* 搜索失败就全靠下面的逐封核对 */
      }
      // 2) 再把最近 UNSEEN_SCAN 封的标记逐封取一遍（只取编号和标记，很快），以它为准；
      //    打了删除标记还没清掉的邮件不算——服务器有时把它算进未读数，列表里却永远不会出现
      const exists = client.mailbox ? client.mailbox.exists : 0
      const unseen = new Set<number>()
      let lowest = Infinity
      let scanned = false
      if (exists > 0) {
        try {
          const lo = Math.max(1, exists - UNSEEN_SCAN + 1)
          for await (const msg of client.fetch(`${lo}:*`, { uid: true, flags: true }, { uid: false })) {
            if (!msg.uid) continue
            lowest = Math.min(lowest, msg.uid)
            const flags = msg.flags
            if (flags?.has('\\Deleted')) continue
            if (!flags?.has('\\Seen')) unseen.add(msg.uid)
          }
          scanned = true
        } catch (err) {
          if (!client.usable) throw err
        }
      }
      // 扫描范围以外更旧的，只能信搜索结果
      for (const u of searched) if (!scanned || u < lowest) unseen.add(u)
      const note = `${searched.length}/${scanned ? unseen.size : '-'}`
      if (listNotes.get(account.id + path + '#unseen') !== note) {
        listNotes.set(account.id + path + '#unseen', note)
        console.warn(`[未读] ${account.email} ${path}：搜索找到 ${searched.length} 封，逐封核对${scanned ? `找到 ${unseen.size} 封` : '失败'}`)
      }
      const have = new Set(skip)
      const uids = [...unseen].filter((u) => !have.has(u)).sort((a, b) => b - a).slice(0, 50)
      if (!uids.length) return []
      const got = await collect(client, account, path, uids, true)
      // 3) 整批取摘要时服务器漏掉的（QQ 会这样），一封一封补，补不到完整的就只取信封、日期
      const gotUids = new Set(got.map((m) => m.uid))
      const { headers: _headers, ...plain } = SUMMARY_QUERY
      for (const uid of uids.filter((u) => !gotUids.has(u)).slice(0, 20)) {
        for (const query of [plain, { uid: true, flags: true, envelope: true, internalDate: true, size: true }, { uid: true, flags: true, internalDate: true }]) {
          try {
            const msg = await client.fetchOne(String(uid), query, { uid: true })
            if (msg && msg.uid === uid) {
              const hit = toSummary(msg as unknown as FetchedMessage, account.id, path)
              if (!hit.subject && query !== plain) hit.subject = '（这封邮件服务器只给了部分信息，点开查看）'
              got.push(hit)
              break
            }
          } catch (err) {
            if (!client.usable) throw err
          }
        }
      }
      return got
    },
    'bg'
  )
}

/** 按 UID 取指定的几封邮件（置顶和推迟的邮件不一定在最新一页里） */
export async function listByUids(account: Account, path: string, uids: number[]): Promise<MessageSummary[]> {
  if (!uids.length) return []
  return withMailbox(account, path, (client) => collect(client, account, path, uids, true))
}

/**
 * 取一页邮件。before 是上一页里最小的序号，不传则取最新一页。
 */
/** 整批取列表时被服务器漏掉的邮件：一封一封地取，完整摘要取不到就只取信封，再不行只取编号、标记和日期 */
async function rescueLost(client: ImapFlow, account: Account, path: string, seqs: number[]): Promise<MessageSummary[]> {
  const { headers: _headers, ...plain } = SUMMARY_QUERY
  const queries: object[] = [SUMMARY_QUERY, plain, { uid: true, flags: true, envelope: true, internalDate: true, size: true }, { uid: true, flags: true, internalDate: true }]
  const out: MessageSummary[] = []
  for (const seq of seqs.slice(0, 20)) {
    for (const query of queries) {
      try {
        let hit: MessageSummary | undefined
        for await (const msg of client.fetch(String(seq), query, { uid: false })) {
          if (msg.seq === seq && msg.uid) hit = toSummary(msg as unknown as FetchedMessage, account.id, path)
        }
        if (hit) {
          if (!hit.subject && query !== SUMMARY_QUERY && query !== plain) hit.subject = '（这封邮件服务器只给了部分信息，点开查看）'
          out.push(hit)
          break
        }
      } catch (err) {
        if (!client.usable) return out
        console.warn(`[列表] ${account.email} 补取序号 ${seq} 失败`, (err as Error).message)
      }
    }
  }
  return out
}

/** 分类规则或「重要联系人」变了，缓存里的分类就不能再直接沿用 */
const CLASSIFY_SIG_VERSION = 1
function classifySig(): string {
  return `${CLASSIFY_SIG_VERSION}|${[...getData().priority].sort().join(',')}`
}

/**
 * 刷新第一页时尽量少取：上次的这一页还在手里（同一个 UIDVALIDITY、分类规则没变），
 * 就只问服务器这 50 封的 UID 和标记（很小、很快），真正没见过的那几封才取完整摘要。
 * 走代理的 Gmail、比较慢的 163，整页重取要好几秒，这样一般不到一秒。
 */
async function collectReusing(
  client: ImapFlow,
  account: Account,
  path: string,
  start: number,
  end: number,
  known: MessageSummary[]
): Promise<MessageSummary[] | null> {
  const byUid = new Map(known.map((m) => [m.uid, m]))
  const slim: { uid: number; seq: number; flags?: Set<string> }[] = []
  for await (const msg of client.fetch(`${start}:${end}`, { uid: true, flags: true })) {
    slim.push({ uid: msg.uid, seq: msg.seq, flags: msg.flags })
  }
  const missing = slim.filter((s) => !byUid.has(s.uid)).map((s) => s.uid)
  // 大半都变了（比如很久没开、或者服务器整理过），不如整页重取
  if (missing.length > PAGE_SIZE / 2) return null
  const fetched = new Map((await summarizeUids(client, account, path, missing)).map((m) => [m.uid, m]))
  const priority = getData().priority
  const out: MessageSummary[] = []
  for (const s of slim) {
    const fresh = fetched.get(s.uid)
    if (fresh) {
      out.push({ ...fresh, seq: s.seq })
      continue
    }
    const old = byUid.get(s.uid)
    if (!old) continue
    out.push({
      ...old,
      seq: s.seq,
      seen: !!s.flags?.has('\\Seen'),
      flagged: !!s.flags?.has('\\Flagged'),
      answered: !!s.flags?.has('\\Answered'),
      category: priority.includes(old.from[0]?.address.toLowerCase() || '') ? 'personal' : old.category
    })
  }
  return out
}

export async function listMessages(
  account: Account,
  path: string,
  before?: number,
  lane: Lane = 'main',
  known?: MessagePage | null
): Promise<MessagePage> {
  return withMailbox(account, path, async (client) => {
    // 这条连接之前已经打开过这个文件夹的话，它记的邮件总数可能是旧的（服务器只在回应命令时才告诉新数目），
    // 直接拿来算范围会漏掉刚到的邮件。取最新一页前先 NOOP 一下，让服务器把最新的总数报过来
    if (!before) await client.noop().catch(() => undefined)
    // QQ 等服务器对 NOOP 不一定报新数目：再用 STATUS 问一次真实总数与 UIDVALIDITY，对不上就把文件夹关掉重新打开，拿到最新状态
    if (!before && client.mailbox) {
      const seen = client.mailbox.exists
      const curVal = mailboxValidity(client)
      const st = await client.status(path, { messages: true, uidValidity: true }).catch(() => undefined)
      const real = st?.messages
      const stVal = st?.uidValidity != null ? String(st.uidValidity) : ''
      if ((typeof real === 'number' && real !== seen) || (stVal && curVal && stVal !== curVal)) {
        try {
          await client.mailboxClose()
          await client.mailboxOpen(path)
          console.warn(`[列表] ${account.email} ${path}：这条连接记的文件夹状态过期了（${seen}→服务器实际 ${real ?? seen}），已重新打开文件夹`)
        } catch {
          /* 重开失败就按原来的数目继续，外层会处理断线 */
        }
      }
    }
    const mb = client.mailbox
    const exists = mb ? mb.exists : 0
    const validity = mailboxValidity(client)
    const validityChanged = handleFolderUidValidity(account.id, path, validity)
    const sig = classifySig()
    const end = before ? Math.min(before - 1, exists) : exists
    if (end < 1) return { messages: [], total: exists, hasMore: false, uidValidity: validity, sig }
    const start = Math.max(1, end - PAGE_SIZE + 1)
    let messages: MessageSummary[] | null = null
    if (!before && !validityChanged && known?.messages.length && validity && known.uidValidity === validity && known.sig === sig && !noHeaderFetch.has(account.id)) {
      messages = await collectReusing(client, account, path, start, end, known.messages)
    }
    messages ??= await collect(client, account, path, `${start}:${end}`, false)
    // 个别邮件服务器（QQ 邮箱实测）整批取的时候会悄悄漏掉某一封——往往正好是那封没读的新邮件，
    // 侧栏有未读红点、列表里却怎么也找不到。少了的那几封单独再取，取不到完整的就退一步只取最基本的信息
    if (messages.length < end - start + 1) {
      const got = new Set(messages.map((m) => m.seq))
      const lost: number[] = []
      for (let seq = start; seq <= end; seq++) if (!got.has(seq)) lost.push(seq)
      const rescued = await rescueLost(client, account, path, lost)
      const lostNote = `${lost.join(',')}/${rescued.length}`
      if (listNotes.get(account.id + path + '#lost') !== lostNote) {
        listNotes.set(account.id + path + '#lost', lostNote)
        console.warn(`[列表] ${account.email} ${path}：服务器整批返回时漏了序号 ${lost.join(',')}，单独补取到 ${rescued.length} 封`)
      }
      messages.push(...rescued)
    }
    messages.sort((a, b) => b.seq - a.seq)
    // 记一笔：服务器说这个文件夹有多少封，这次实际取回多少封（邮件显示得少时靠它判断是服务器没给，还是界面筛掉了）
    const note = `${exists}/${messages.length}/${start}-${end}`
    if (listNotes.get(account.id + path) !== note) {
      listNotes.set(account.id + path, note)
      console.warn(`[列表] ${account.email} ${path}：服务器报告共 ${exists} 封，本次取回 ${messages.length} 封（序号 ${start}-${end}）`)
    }
    harvestContacts(account, path, messages)
    return { messages, total: exists, hasMore: start > 1, uidValidity: validity, sig }
  }, lane)
}

/** 从列表里顺手攒联系人：「已发送」里的收件人，以及给你来过信的真人 */
function harvestContacts(account: Account, path: string, messages: MessageSummary[]): void {
  try {
    const folders = folderCache.get(account.id)
    // 还不知道这是什么文件夹（文件夹列表没取回来）就先不记，免得把垃圾邮件的发件人记成联系人
    if (!folders) return
    const use = folders.find((f) => f.path === path)?.specialUse
    if (use === 'drafts' || use === 'junk' || use === 'trash') return
    const me = account.email.toLowerCase()
    for (const m of messages) {
      // 同一封信在几个文件夹里各有一份（比如 Gmail 的收件箱和「所有邮件」）时只算一次
      const id = m.messageId ? `${account.id}|${m.messageId}` : `${account.id}|${path}|${m.uid}`
      if (use === 'sent') noteContacts(m.to, 'sent', id)
      else if (m.category === 'personal' && m.from[0] && m.from[0].address.toLowerCase() !== me) {
        // 回复过的来信：等于给这个人发过信
        noteContacts([m.from[0]], m.answered ? 'sent' : 'received', id)
      }
    }
  } catch {
    // 攒联系人失败不影响看邮件
  }
}

/**
 * 扫描「已发送」里最近的邮件（只取收件人、抄送，不取正文），把收过信的人都记成联系人。
 * depth：最多看多少封。重复扫描不会重复计数。
 */
export async function scanContacts(account: Account, depth = 1500): Promise<number> {
  const folders = folderCache.get(account.id) ?? (await listFolders(account))
  const sent = folders.find((f) => f.specialUse === 'sent')
  if (!sent) return 0
  return withMailbox(
    account,
    sent.path,
    async (client) => {
      const exists = client.mailbox ? client.mailbox.exists : 0
      const lowest = Math.max(1, exists - depth + 1)
      let seen = 0
      // 从最新的往前，一次取 250 封
      for (let end = exists; end >= lowest; end -= 250) {
        const start = Math.max(lowest, end - 249)
        for await (const msg of client.fetch(`${start}:${end}`, { envelope: true, uid: false })) {
          const env = (msg as unknown as { envelope?: { date?: Date | string; messageId?: string; to?: { name?: string; address?: string }[]; cc?: { name?: string; address?: string }[] }; uid: number }).envelope
          if (!env) continue
          const uid = (msg as unknown as { uid: number }).uid
          const id = env.messageId ? `${account.id}|${env.messageId}` : `${account.id}|${sent.path}|${uid}`
          const when = env.date ? new Date(env.date).getTime() : 0
          noteContacts([...(env.to || []), ...(env.cc || [])], 'sent', id, Number.isFinite(when) ? when : 0)
          seen++
        }
      }
      return seen
    },
    'bg'
  )
}

/** 启动后在后台扫一遍「已发送」：写信时能补全，来信时也不会被当成陌生人 */
export async function warmContacts(account: Account): Promise<void> {
  await scanContacts(account)
}

/**
 * 在一个账号的所有文件夹里搜索（垃圾邮件、已删除、草稿除外）。
 * Gmail 的「所有邮件」已经包含了全部，所以只搜它一个。
 */
export async function searchEverywhere(account: Account, query: string): Promise<MessagePage> {
  const q = query.trim()
  if (!q) return { messages: [], total: 0, hasMore: false }
  const folders = folderCache.get(account.id) ?? (await listFolders(account))
  const all = folders.find((f) => f.specialUse === 'all')
  let targets = all
    ? [all]
    : folders.filter((f) => f.specialUse !== 'trash' && f.specialUse !== 'junk' && f.specialUse !== 'drafts' && f.total > 0)
  // 文件夹特别多的邮箱：收件箱、已发送、归档优先，其余按邮件多少排，最多搜 20 个
  const rank = (f: Folder): number => (f.specialUse === 'inbox' ? 0 : f.specialUse === 'sent' ? 1 : f.specialUse === 'archive' ? 2 : 3)
  targets = [...targets].sort((a, b) => rank(a) - rank(b) || b.total - a.total).slice(0, 20)
  const messages: MessageSummary[] = []
  const seen = new Set<string>()
  let firstError = ''
  let ok = 0
  for (const [i, f] of targets.entries()) {
    try {
      // 要一个文件夹一个文件夹地搜，比较慢：走后台那条连接，搜索期间照样能打开邮件
      const page = await searchMessages(account, f.path, q, 'bg', i < 2)
      // 每个文件夹最多取最近的 40 封，免得一个大文件夹把结果占满
      for (const m of page.messages.slice(0, 40)) {
        // 同一封信在几个文件夹里各有一份时只列一次
        if (m.messageId) {
          if (seen.has(m.messageId)) continue
          seen.add(m.messageId)
        }
        messages.push(m)
      }
      ok++
    } catch (err) {
      const text = (err as Error).message
      firstError ||= text
      // 服务器连不上：后面的文件夹也一样连不上，不用一个个去等超时
      if (/连接服务器失败|找不到服务器|超时|登录失败|授权/.test(text)) break
    }
  }
  if (!ok && firstError) throw new Error(firstError)
  messages.sort((a, b) => b.date.localeCompare(a.date))
  const top = messages.slice(0, 200)
  return { messages: top, total: top.length, hasMore: false }
}

// 有的邮箱（QQ、网易）的服务器搜索不完整：不认「几个条件任选其一」、不认中文、或者干脆搜不到正文。
// 所以搜索分几步：先一次问服务器；没结果或服务器报错，就一个条件一个条件地问；
// 还是没有，就把最近的邮件头取下来，在本地比对主题、发件人、收件人。记住哪个账号用了哪一步，日志里能看到。
const LOCAL_SCAN = 500

/**
 * 文字里是否有这个词。服务器是按「包含这几个字母」来找的：搜 MUSE 会连 museum、amused 一起返回。
 * 英文、数字按整词比对（前后不能紧挨着别的字母数字）；中文等没有空格分词的文字，包含就算。
 */
function containsTerm(text: string, q: string): boolean {
  const t = (text || '').toLowerCase()
  const needle = q.trim().toLowerCase()
  if (!needle) return false
  if (!/[\p{L}\p{N}]/u.test(needle[0]) || !/[\p{L}\p{N}]/u.test(needle[needle.length - 1])) return t.includes(needle)
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  const cjk = /[㐀-鿿぀-ヿ가-힯]/
  const lead = cjk.test(needle[0]) ? '' : '(?<![\\p{L}\\p{N}])'
  const tail = cjk.test(needle[needle.length - 1]) ? '' : '(?![\\p{L}\\p{N}])'
  try {
    return new RegExp(lead + esc + tail, 'u').test(t)
  } catch {
    return t.includes(needle)
  }
}

function matchesLocal(m: MessageSummary, q: string): boolean {
  const hay = [m.subject, ...m.from.flatMap((a) => [a.name, a.address]), ...m.to.flatMap((a) => [a.name, a.address])]
  return hay.some((t) => containsTerm(t || '', q))
}

/**
 * 先在本机缓存里搜：每个文件夹最新的一页邮件（主题、发件人、收件人，加上已经取过的正文摘要）。
 * 不用连服务器，马上有结果；界面先显示这些，服务器的结果回来再合进去。folder 传空字符串是搜所有文件夹
 */
export function searchCached(accountId: string, folder: string, query: string): MessageSummary[] {
  const q = query.trim()
  if (!q) return []
  ensurePreviews()
  let pages: MessagePage[]
  if (folder) {
    const one = getCachedList(accountId, folder)
    pages = one ? [one] : []
  } else pages = allCachedLists(accountId)
  // 搜所有文件夹时，和服务器搜索一样不看已删除、垃圾邮件、草稿
  const skip = new Set(
    folder
      ? []
      : (folderCache.get(accountId) ?? getCachedFolders(accountId) ?? [])
          .filter((f) => f.specialUse === 'trash' || f.specialUse === 'junk' || f.specialUse === 'drafts')
          .map((f) => f.path)
  )
  const seen = new Set<string>()
  const hits: MessageSummary[] = []
  for (const page of pages) {
    for (const m of page.messages) {
      if (!m || m.accountId !== accountId || skip.has(m.folder)) continue
      const key = `${m.folder}|${m.uid}`
      if (seen.has(key)) continue
      const snippet = previewCache.get(cacheKey(accountId, m.folder, m.uid)) || ''
      if (matchesLocal(m, q) || (snippet && containsTerm(snippet, q))) {
        seen.add(key)
        hits.push(m)
      }
    }
  }
  return hits.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 100)
}

/** 邮件头对不上的，再下载正文开头一段核对（服务器的正文搜索只是「包含」，不一定真是这个词） */
const BODY_CHECK = 40
async function bodyHas(client: ImapFlow, uids: number[], q: string): Promise<Set<number>> {
  const ok = new Set<number>()
  if (!uids.length) return ok
  const raws: { uid: number; source: Buffer }[] = []
  for await (const m of client.fetch(uids, { uid: true, source: { maxLength: 65536 } }, { uid: true })) {
    if (m.source) raws.push({ uid: m.uid, source: m.source })
  }
  for (const r of raws) {
    try {
      const parsed = await simpleParser(r.source, {
        skipImageLinks: true,
        skipTextToHtml: true,
        skipTextLinks: true,
        maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML
      })
      const text = [parsed.text || '', parsed.html ? htmlToText(parsed.html) : ''].join('\n')
      if (containsTerm(text, q)) ok.add(r.uid)
    } catch {
      // 解析不了的不算命中
    }
  }
  return ok
}

export async function searchMessages(
  account: Account,
  path: string,
  query: string,
  lane: Lane = 'main',
  deep = true
): Promise<MessagePage> {
  const q = query.trim()
  if (!q) return listMessages(account, path, undefined, lane)
  return withMailbox(
    account,
    path,
    async (client) => {
      const isGmail = account.imap.host === 'imap.gmail.com'
      // 一次服务器搜索；服务器不认这个条件时返回 null（断线才算真出错）
      const ask = async (criteria: object): Promise<number[] | null> => {
        try {
          return (await client.search(criteria, { uid: true })) || []
        } catch (err) {
          if (!client.usable || isConnectionError(err)) throw err
          console.warn(`[搜索 ${account.email}] 服务器不接受这个搜索条件：`, (err as Error).message)
          return null
        }
      }
      const finish = async (uids: number[]): Promise<MessagePage> => {
        const latest = [...uids].sort((a, b) => b - a).slice(0, 100)
        if (!latest.length) return { messages: [], total: 0, hasMore: false }
        let messages = await collect(client, account, path, latest, true)
        messages.sort((a, b) => b.uid - a.uid)
        // 服务器按「包含」来找，会带出不相干的邮件（MUSE → museum）：这里再严格核对一遍。
        // Gmail 的搜索自己是按词来的，不再核对
        if (!isGmail) {
          const hit = messages.filter((m) => matchesLocal(m, q))
          const rest = messages.filter((m) => !matchesLocal(m, q)).slice(0, BODY_CHECK)
          let inBody = new Set<number>()
          try {
            inBody = await bodyHas(client, rest.map((m) => m.uid), q)
          } catch (err) {
            if (!client.usable || isConnectionError(err)) throw err
            console.warn(`[搜索 ${account.email}] 核对正文失败：`, (err as Error).message)
          }
          const before = messages.length
          messages = messages.filter((m) => hit.includes(m) || inBody.has(m.uid))
          if (messages.length < before) console.warn(`[搜索 ${account.email}] 服务器返回 ${before} 封，核对后留下 ${messages.length} 封`)
        }
        return { messages, total: messages.length, hasMore: false }
      }

      // 第一步：一次问完
      const first = await ask(isGmail ? { gmraw: q } : { or: [{ subject: q }, { from: q }, { to: q }, { body: q }] })
      if (isGmail) return finish(first || [])
      if (first?.length) {
        const page = await finish(first)
        // 服务器返回的全是不相干的邮件（有的邮箱不认搜索条件，直接返回一大堆）：核对后没有留下，就继续往下找
        if (page.messages.length || !deep) return page
      }

      // 全部邮箱搜索时，只有收件箱和已发送这两个主要文件夹才往下找，其余的问一次就算了，免得搜索拖太久
      if (!deep) return { messages: [], total: 0, hasMore: false }

      // 第二步：一个条件一个条件地问，结果合起来
      const found = new Set<number>()
      for (const criteria of [{ subject: q }, { from: q }, { to: q }, { text: q }]) {
        for (const uid of (await ask(criteria)) || []) found.add(uid)
      }
      if (found.size) {
        console.warn(`[搜索 ${account.email}] 一次问完没有结果，分开问找到了 ${found.size} 封`)
        return finish([...found])
      }

      // 第三步：服务器怎么问都没有。取最近的邮件头在本地比对（只比对主题、发件人、收件人）
      const exists = client.mailbox ? client.mailbox.exists : 0
      if (exists < 1) return { messages: [], total: 0, hasMore: false }
      const start = Math.max(1, exists - LOCAL_SCAN + 1)
      const recent = await collect(client, account, path, `${start}:${exists}`, false)
      const hit = recent.filter((m) => matchesLocal(m, q)).sort((a, b) => b.uid - a.uid)
      if (hit.length) console.warn(`[搜索 ${account.email}] 服务器没有结果，在最近 ${recent.length} 封里本地比对找到了 ${hit.length} 封`)
      return { messages: hit.slice(0, 100), total: hit.length, hasMore: false }
    },
    lane
  )
}

/**
 * 找出「已发送」里属于某个会话的邮件：也就是你回复这几封邮件时发出去的信。
 * ids 是会话里各封邮件的 Message-ID，最早的排在前面。
 */
// 有的邮箱按邮件头搜索特别慢（要把整个「已发送」翻一遍），甚至干脆不支持。
// 慢过一次、失败过一次的账号，接下来半小时不再去找，免得白白占着连接
const sentLookupOff = new Map<string, number>()
const SENT_LOOKUP_LIMIT = 10000

export async function findSentReplies(account: Account, ids: string[]): Promise<MessageSummary[]> {
  const clean = [...new Set((ids || []).filter((id) => typeof id === 'string' && /^<[^<>\s]{3,300}>$/.test(id)))]
  if (!clean.length) return []
  if ((sentLookupOff.get(account.id) ?? 0) > Date.now()) return []
  const sent = await findSpecial(account, 'sent')
  if (!sent) return []
  // 一次问的条件不能太多：第一封（话题的起点）加上最近的十来封
  const asked = clean.length > 12 ? [clean[0], ...clean.slice(-11)] : clean
  const pause = (): void => void sentLookupOff.set(account.id, Date.now() + 30 * 60 * 1000)
  let started = Date.now()
  let timer: NodeJS.Timeout | undefined
  let reject: (err: Error) => void = () => undefined
  const giveUp = new Promise<never>((_, r) => {
    reject = r
  })
  // 从真正开始找的那一刻算时间（前面排队等连接的时间不算）。等太久就不等了：
  // 把后台那条连接断掉（让服务器别再找了），这个账号先歇半小时
  const arm = (): void => {
    clearTimeout(timer)
    started = Date.now()
    timer = setTimeout(() => {
      pause()
      dropBackground(account.id)
      reject(new Error('在「已发送」里找回复用的时间太长，先不找了'))
    }, SENT_LOOKUP_LIMIT)
  }
  const work = withMailbox(
    account,
    sent,
    async (client) => {
      arm()
      const or: Record<string, unknown>[] = asked.map((id) => ({ header: { 'in-reply-to': id } }))
      or.push({ header: { references: asked[0] } })
      const uids = (await client.search(or.length > 1 ? { or } : or[0], { uid: true })) || []
      const latest = uids.sort((a, b) => b - a).slice(0, 30)
      if (!latest.length) return []
      const found = await collect(client, account, sent, latest, true)
      // 服务器是按「包含这段文字」来找的，这里再严格核对一遍
      const want = new Set(clean)
      return found.filter((m) => m.refs?.some((r) => want.has(r)))
    },
    'bg'
  )
  try {
    const list = await Promise.race([work, giveUp])
    if (Date.now() - started > 5000) pause()
    return list
  } catch (err) {
    pause()
    // 上面超时以后，原来那次查找迟早会报错，接住它，别让它变成没人管的报错
    work.catch(() => undefined)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// ---------------- 文件夹管理 ----------------

function checkFolderName(name: string, delimiter?: string): string {
  const n = String(name || '').trim()
  if (!n) throw new Error('请填写文件夹名称')
  if (n.length > 60) throw new Error('文件夹名称太长了')
  if (/[\x00-\x1f\\/%*"]/.test(n) || (delimiter && n.includes(delimiter))) throw new Error('文件夹名称里不能有 / \\ % * " 这些符号')
  return n
}

function plainFolder(account: Account, path: string): Folder {
  const f = folderCache.get(account.id)?.find((x) => x.path === path)
  if (!f) throw new Error('找不到这个文件夹，请刷新后再试')
  if (f.specialUse) throw new Error('收件箱、已发送这类系统文件夹不能改名或删除')
  return f
}

/** 新建文件夹。parent 是上一级文件夹的路径，不传就建在最外层 */
export async function createFolder(account: Account, name: string, parent?: string): Promise<Folder[]> {
  const folders = folderCache.get(account.id) ?? (await listFolders(account))
  const up = parent ? folders.find((f) => f.path === parent) : undefined
  if (parent && !up) throw new Error('找不到上一级文件夹，请刷新后再试')
  const n = checkFolderName(name, up?.delimiter ?? folders.find((f) => f.delimiter)?.delimiter)
  // 建在某个文件夹下面时，路径用那个文件夹自己的分隔符来拼
  await withClient(account, (c) => c.mailboxCreate(up && up.delimiter ? up.path + up.delimiter + n : up ? [up.path, n] : n))
  return listFolders(account)
}

export async function renameFolder(account: Account, path: string, name: string): Promise<Folder[]> {
  const f = plainFolder(account, path)
  const n = checkFolderName(name, f.delimiter)
  const cut = f.delimiter ? path.lastIndexOf(f.delimiter) : -1
  const next = cut >= 0 ? path.slice(0, cut + 1) + n : n
  if (next === path) return folderCache.get(account.id) ?? listFolders(account)
  // 改名会连带改掉下一级文件夹的路径，它们的置顶、推迟记录就全对不上了，所以先不让改
  const kids = folderCache.get(account.id)?.some((x) => f.delimiter && x.path.startsWith(path + f.delimiter))
  if (kids) throw new Error('这个文件夹里还有下一级文件夹，暂时不能改名。可以先把下一级文件夹移走或删除')
  await withClient(account, (c) => c.mailboxRename(path, next))
  forgetFolder(account.id, path)
  return listFolders(account)
}

/**
 * 删除文件夹，里面的邮件会一起删掉。
 * expectedTotal 是用户在确认框里看到的邮件数：动手之前向服务器再问一遍，对不上（比如刚有邮件被移进来）就不删，让用户重新确认
 */
export async function deleteFolder(account: Account, path: string, expectedTotal: number): Promise<Folder[]> {
  const f = plainFolder(account, path)
  const kids = folderCache.get(account.id)?.some((x) => f.delimiter && x.path.startsWith(path + f.delimiter))
  if (kids) throw new Error('这个文件夹里还有下一级文件夹，请先删除或移走它们')
  await withClient(account, async (c) => {
    const now = (await c.status(path, { messages: true })).messages ?? 0
    if (now !== expectedTotal) {
      throw new Error(`这个文件夹里现在有 ${now} 封邮件，和刚才看到的 ${expectedTotal} 封不一样，所以没有删除。请再确认一次`)
    }
    await c.mailboxDelete(path)
  })
  forgetFolder(account.id, path)
  return listFolders(account)
}

/** 文件夹没了（删除、改名或 UIDVALIDITY 变更）：内存里记着的它的附件、摘要与待标已读都清掉，免得串信或误标 */
function forgetFolder(accountId: string, path: string): void {
  const prefix = cacheKey(accountId, path, 0).replace(/0$/, '')
  for (const key of [...attachmentCache.keys()]) if (key.startsWith(prefix)) attachmentCache.delete(key)
  for (const key of [...emptyTried]) if (key.startsWith(prefix)) emptyTried.delete(key)
  cancelPendingSeen(accountId, path)
  ensurePreviews()
  let changed = false
  for (const key of [...previewCache.keys()]) {
    if (key.startsWith(prefix)) {
      previewCache.delete(key)
      changed = true
    }
  }
  if (changed) savePreviews(previewCache)
}

// ---------------- 列表摘要 ----------------

// 启动时把上次存在磁盘上的摘要读回来，列表就不用重新向服务器要
let previewCache = new Map<string, string>()
let previewsLoaded = false
function ensurePreviews(): void {
  if (previewsLoaded) return
  previewsLoaded = true
  previewCache = new Map(Object.entries(loadPreviews()))
}

/** 去掉摘要里没法读的东西：方括号里的链接、裸链接、零宽字符、成串的分隔符 */
function cleanSnippetText(text: string): string {
  return text
    .replace(/\[(?:https?:|cid:|data:)[^\]\s]*\]/gi, ' ')
    .replace(/<?https?:\/\/[^\s<>"'）)\]]+>?/gi, ' ')
    .replace(/[\u200b-\u200f\u2028\u2029\u2060\ufeff\u00ad\u034f]/g, '')
    .replace(/[-_=*~·•|]{3,}/g, ' ')
}

/** 没有纯文本正文时，从 HTML 里把文字抠出来 */
function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    // 邮件被截断时，没闭合的 style/script 一直删到结尾
    .replace(/<(style|script)\b[\s\S]*$/i, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/td)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/<[^>]*$/, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => safeChar(parseInt(n, 16)))
    .replace(/&[a-z]{2,8};/gi, ' ')
}

function safeChar(code: number): string {
  try {
    return code > 31 && code < 0x110000 ? String.fromCodePoint(code) : ' '
  } catch {
    return ' '
  }
}

/** 从正文里提取一行摘要：去掉引用的原文、链接、多余空白 */
function makeSnippet(text: string): string {
  const lines: string[] = []
  for (const raw of cleanSnippetText(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(>|＞)/.test(line)) continue
    // 遇到常见的引用原文分隔线就停止
    if (/^(-{2,}\s*(原始邮件|Original Message|Forwarded message|转发的邮件)|在.{4,60}写道[:：]?$|On .{4,80}wrote:?$|发件人[:：]|From:\s)/i.test(line)) break
    if (line) lines.push(line)
    if (lines.join(' ').length > 200) break
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 180)
}

// 这次运行里已经确认取不到摘要的邮件，避免反复下载
const emptyTried = new Set<string>()

/** 批量取邮件摘要。只下载每封邮件开头一小段，不会把邮件标为已读 */
export async function getPreviews(account: Account, folder: string, uids: number[]): Promise<Record<number, string>> {
  ensurePreviews()
  const out: Record<number, string> = {}
  const missing: number[] = []
  for (const uid of uids) {
    const cached = previewCache.get(cacheKey(account.id, folder, uid))
    // 以前存下来的空摘要、带链接的摘要不算数，重新取一次
    if (cached && !/https?:\/\//i.test(cached)) out[uid] = cached
    else if (cached === '' && emptyTried.has(cacheKey(account.id, folder, uid))) out[uid] = ''
    else missing.push(uid)
  }
  if (!missing.length) return out

  // 摘要是后台慢慢补的，走后台那条连接：一口气要取几十上百封的开头，不能挡着用户打开邮件
  const { raws, changed } = await withMailbox(
    account,
    folder,
    async (client) => {
      if (handleFolderUidValidity(account.id, folder, mailboxValidity(client))) {
        return { raws: [] as { uid: number; source: Buffer }[], changed: true }
      }
      const list: { uid: number; source: Buffer }[] = []
      for await (const m of client.fetch(missing, { uid: true, source: { maxLength: 32768 } }, { uid: true })) {
        if (m.source) list.push({ uid: m.uid, source: m.source })
      }
      return { raws: list, changed: false }
    },
    'bg'
  )
  if (changed) return {}

  for (const r of raws) {
    let snippet = ''
    try {
      const parsed = await simpleParser(r.source, {
        skipImageLinks: true,
        skipTextToHtml: true,
        skipTextLinks: true,
        maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML
      })
      snippet = makeSnippet(parsed.text || '')
      // 很多通知邮件只有 HTML 正文，纯文本是空的或者只剩一堆链接
      if (snippet.length < 12 && parsed.html) {
        const fromHtml = makeSnippet(htmlToText(parsed.html))
        if (fromHtml.length > snippet.length) snippet = fromHtml
      }
    } catch {
      // 截断的邮件偶尔解析失败，没有摘要也无妨
    }
    const key = cacheKey(account.id, folder, r.uid)
    if (!snippet) emptyTried.add(key)
    previewCache.set(key, snippet)
    out[r.uid] = snippet
  }
  savePreviews(previewCache)
  if (previewCache.size > 8000) {
    let n = 0
    for (const k of previewCache.keys()) {
      previewCache.delete(k)
      if (++n >= 2000) break
    }
  }
  return out
}

// ---------------- 读信 ----------------

// 最近打开的邮件的附件缓存，保存/转发附件时不用再下载一次（附带 uidValidity 防串信）
const attachmentCache = new Map<string, { uidValidity: string; atts: Attachment[] }>()
const cacheKey = (accountId: string, folder: string, uid: number): string => `${accountId}|${folder}|${uid}`

// 附件都放在内存里，除了限制封数，还要限制总大小，免得连着打开几封带大附件的邮件就占掉几百兆
const ATTACHMENT_CACHE_BYTES = 120 * 1024 * 1024
/** simpleParser 解析 HTML 的最大长度上限，防超大畸形 HTML 阻塞事件循环或 OOM */
const SIMPLE_PARSER_MAX_HTML = 5 * 1024 * 1024
/** 超过该体积的邮件在读信时改为基于 BODYSTRUCTURE 仅拉正文与内嵌图，大附件按需流式下载 */
const STREAM_SPLIT_BYTES = 2 * 1024 * 1024
/** 整信回落（畸形 BODYSTRUCTURE）的硬上限：超过 20MB 绝不整封拉进内存 */
const HARD_FULL_FETCH_LIMIT = 20 * 1024 * 1024
const MAX_HTML_PART_BYTES = 5 * 1024 * 1024
const MAX_TEXT_PART_BYTES = 2 * 1024 * 1024
const MAX_INLINE_IMG_BYTES = 2 * 1024 * 1024
const MAX_INLINE_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_ICS_BYTES = 400 * 1024
/** 流式落盘（保存附件 / 导出 .eml）的硬上限 */
const MAX_ATTACHMENT_DOWNLOAD_BYTES = 250 * 1024 * 1024
/** 大文件分片拉取块大小：256KB 兼顾低内存占用与代理往返开销 */
const DOWNLOAD_CHUNK_SIZE = 256 * 1024
const DETAIL_HEADERS = ['references', 'reply-to', 'list-unsubscribe', 'list-unsubscribe-post']

export interface AttachmentMeta {
  index: number
  part?: string
  filename: string
  contentType: string
  size: number
}

function remember(key: string, atts: Attachment[], uidValidity = ''): void {
  attachmentCache.delete(key)
  let added = 0
  for (const a of atts) added += a.size || a.content?.length || 0
  // 单封邮件附件总大小已超预算就不进内存缓存，避免单封大附件突破上限
  if (added > ATTACHMENT_CACHE_BYTES) return
  attachmentCache.set(key, { uidValidity, atts })
  const bytes = (): number => {
    let n = 0
    for (const entry of attachmentCache.values()) for (const a of entry.atts) n += a.size || a.content?.length || 0
    return n
  }
  // 最新打开的那一封始终保留
  while (attachmentCache.size > 1 && (attachmentCache.size > 20 || bytes() > ATTACHMENT_CACHE_BYTES)) {
    const oldest = attachmentCache.keys().next().value
    if (oldest === undefined) break
    attachmentCache.delete(oldest)
  }
}

function formatLimitMb(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024)
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
}

/** 从流中安全读取受字节上限约束的 Buffer（配合 imapflow maxBytes 优雅等待流自然结束，避免提前 destroy 与飞行中 FETCH 竞态） */
async function readStreamBounded(
  stream: Readable,
  maxBytes: number,
  allowTruncate = false
): Promise<{ buffer: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let truncated = false
    let exceeded = false
    let overBytes = 0
    let settled = false

    const finishOk = (): void => {
      if (settled) return
      settled = true
      if (exceeded) {
        reject(new Error(`附件内容超过限制（最大 ${formatLimitMb(maxBytes)}）`))
        return
      }
      resolve({ buffer: Buffer.concat(chunks, total), truncated })
    }
    const finishErr = (err: Error): void => {
      if (settled) return
      settled = true
      if (!stream.destroyed) stream.destroy()
      reject(err)
    }

    stream.on('data', (raw: Buffer | string) => {
      if (settled) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      if (exceeded) {
        overBytes += chunk.length
        if (overBytes > 4096) finishErr(new Error(`附件内容超过限制（最大 ${formatLimitMb(maxBytes)}）`))
        return
      }
      if (total + chunk.length > maxBytes) {
        if (allowTruncate) {
          const need = maxBytes - total
          if (need > 0) {
            chunks.push(chunk.subarray(0, need))
            total += need
          }
          truncated = true
          overBytes += chunk.length - Math.max(0, need)
          // 上游通常已通过 maxBytes + 1 限流并马上触发 end；仅在上游未限流持续涌入时兜底销毁
          if (overBytes > 4096) {
            finishOk()
            if (!stream.destroyed) stream.destroy()
          }
          return
        }
        // 非截断模式：优先等待 imapflow LimitedPassthrough 在 maxBytes + 1 处优雅 end 再报错，避免中断飞行中 FETCH
        exceeded = true
        overBytes += total + chunk.length - maxBytes
        if (overBytes > 4096) finishErr(new Error(`附件内容超过限制（最大 ${formatLimitMb(maxBytes)}）`))
        return
      }
      chunks.push(chunk)
      total += chunk.length
    })

    stream.once('end', finishOk)
    // 持续监听 error，防止 settled 后 destroy 引发未捕获事件
    stream.on('error', (err: Error) => finishErr(err))
    stream.once('close', () => {
      if (!settled) {
        if (exceeded) finishErr(new Error(`附件内容超过限制（最大 ${formatLimitMb(maxBytes)}）`))
        else finishErr(new Error('下载连接意外中断'))
      }
    })
  })
}

/** 通过 IMAP FETCH 分片流式拉取指定 Part 到受限 Buffer（必须在 withMailbox 锁内完成消费） */
async function downloadPartBuffer(
  client: ImapFlow,
  uid: number,
  part: string,
  maxBytes: number,
  allowTruncate = false,
  chunkSize = 64 * 1024
): Promise<{ buffer: Buffer; truncated: boolean; contentType?: string; charset?: string; filename?: string } | undefined> {
  const dl = await client.download(String(uid), part, {
    uid: true,
    chunkSize,
    maxBytes: maxBytes + 1
  })
  if (!dl || !dl.content) return undefined
  const { buffer, truncated } = await readStreamBounded(dl.content, maxBytes, allowTruncate)
  return {
    buffer,
    truncated,
    contentType: dl.meta?.contentType,
    charset: dl.meta?.charset,
    filename: dl.meta?.filename
  }
}

/** 将可读流带字节上限原子写入目标文件：先写同目录 .bbtmp，成功后再原子 rename，失败必清理临时文件并在中途强中断时通知回收连接 */
async function writeStreamAtomic(readable: Readable, destPath: string, maxBytes: number, onAbort?: () => void): Promise<number> {
  const tmp = join(dirname(destPath), `.${basename(destPath)}.${randomUUID().slice(0, 8)}.bbtmp`)
  let written = 0
  const limiter = new Transform({
    transform(chunk: Buffer | string, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      written += buf.length
      if (written > maxBytes) {
        cb(new Error(`文件超过大小限制（最大 ${formatLimitMb(maxBytes)}）`))
        return
      }
      cb(null, buf)
    }
  })

  try {
    await pipeline(readable, limiter, createWriteStream(tmp))
    try {
      await rename(tmp, destPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((r) => setTimeout(r, 60))
        await rename(tmp, destPath)
      } else {
        throw err
      }
    }
    return written
  } catch (err) {
    const abortedMidStream = !readable.readableEnded
    if (!readable.destroyed) readable.destroy()
    if (abortedMidStream) {
      onAbort?.()
      // 非网络断线（如超过 250MB 上限、磁盘满或无写权限）主动关闭脏连接时标 noRetry，避免 withMailbox 重连重复下载第二遍
      if (!isConnectionError(err) && err && typeof err === 'object') {
        Object.assign(err, { noRetry: true })
      }
    }
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

function addrs(v?: AddressObject | AddressObject[]): Address[] {
  if (!v) return []
  const arr = Array.isArray(v) ? v : [v]
  return arr.flatMap((o) => o.value.map((a) => ({ name: a.name || '', address: a.address || '' })))
}

function envAddrs(list?: { name?: string; address?: string }[]): Address[] {
  return (list || []).map((a) => ({
    name: decodeMimeWords(a.name || ''),
    address: a.address || ''
  }))
}

const REMOTE_IMG =
  /<(?:img|source|input|iframe)\b[^<>]{0,2048}(?:\bsrc|\bsrcset)\s*=\s*["']?\s*(?:https?:)?\/\/|<video\b[^<>]{0,2048}\bposter\s*=\s*["']?\s*(?:https?:)?\/\/|<link\b[^<>]{0,2048}\bhref\s*=\s*["']?\s*(?:https?:)?\/\/|\b(?:url|(?:-[a-z0-9-]+-)?image-set)\s*\(\s*["']?\s*(?:https?:)?\/\/|@import\s+(?:url\s*\(\s*)?["']?\s*(?:https?:)?\/\/|\bbackground\s*=\s*["']?\s*(?:https?:)?\/\//i

/** 把真正的附件挑出来（排除正文里内嵌显示的图片），统一使用 0-based 连续下标与 BODYSTRUCTURE 对齐 */
function extractVisibleAttachments(parsed: ParsedMail): Attachment[] {
  return parsed.attachments.filter((a) => !(a.related && a.contentDisposition !== 'attachment'))
}

function visibleAttachments(parsed: ParsedMail): AttachmentInfo[] {
  return extractVisibleAttachments(parsed).map((a, index) => ({
    index,
    filename: a.filename || `附件${index + 1}`,
    contentType: a.contentType,
    size: a.size
  }))
}

function sameAddressSet(a: Address[], b: Address[]): boolean {
  if (a.length !== b.length) return false
  const sa = new Set(a.map((x) => x.address.trim().toLowerCase()).filter(Boolean))
  const sb = new Set(b.map((x) => x.address.trim().toLowerCase()).filter(Boolean))
  if (sa.size !== sb.size) return false
  for (const v of sa) if (!sb.has(v)) return false
  return true
}

function buildDetailFromParsed(
  accountId: string,
  folder: string,
  uid: number,
  uidValidity: string,
  flags: Set<string> | undefined,
  parsed: ParsedMail,
  bodyStructure?: unknown
): MessageDetail {
  const html = typeof parsed.html === 'string' ? parsed.html : undefined
  const refs = parsed.references ? (Array.isArray(parsed.references) ? parsed.references : [parsed.references]) : []
  const unsub = unsubscribeInfo(parsed)
  // 会议邀请：日历内容一般作为 text/calendar 附在邮件里，使用 decodeTextBuffer 兼容 GBK/GB18030
  const cal = parsed.attachments.find((a) => /^text\/calendar/i.test(a.contentType) || /\.ics$/i.test(a.filename || ''))
  const ics = cal ? decodeTextBuffer(cal.content) : undefined
  const parsedInvite = ics ? parseInvite(ics) : undefined
  const visible = visibleAttachments(parsed)
  const attachments = bodyStructure
    ? attachPartNumbers(visible, inspectBodyStructure(bodyStructure as Parameters<typeof inspectBodyStructure>[0]).attachments)
    : visible

  return {
    uid,
    accountId,
    folder,
    uidValidity: uidValidity || undefined,
    subject: parsed.subject || '',
    from: addrs(parsed.from),
    to: addrs(parsed.to),
    cc: addrs(parsed.cc),
    replyTo: addrs(parsed.replyTo),
    date: (parsed.date || new Date()).toISOString(),
    messageId: parsed.messageId,
    references: refs,
    html,
    text: parsed.text || '',
    hasRemoteImages: !!html && REMOTE_IMG.test(html),
    attachments,
    flagged: !!flags?.has('\\Flagged'),
    unsubscribe: unsub ? (unsub.oneClick && unsub.url ? 'oneclick' : unsub.mailto ? 'mail' : 'link') : undefined,
    unsubscribeInfo: unsub,
    invite: parsedInvite?.invite,
    inviteIcs: parsedInvite ? ics : undefined,
    v: DETAIL_VERSION
  }
}

/** 邮件太大就不提前取（预取是白送的，不值得为它下载一个大附件） */
export const PREFETCH_MAX_BYTES = 2 * 1024 * 1024

export async function getMessage(
  account: Account,
  folder: string,
  uid: number,
  markSeen = true,
  opts: { lane?: Lane; maxSize?: number } = {}
): Promise<MessageDetail> {
  const cachedSize = getCachedList(account.id, folder)?.messages.find((m) => m.uid === uid)?.size || 0
  const canFastFetch = cachedSize > 0 && cachedSize <= STREAM_SPLIT_BYTES && (!opts.maxSize || cachedSize <= opts.maxSize)

  type FetchOutcome =
    | {
        mode: 'full'
        source: Buffer
        flags?: Set<string>
        uidValidity: string
        bodyStructure?: unknown
      }
    | {
        mode: 'stream'
        detail: MessageDetail
        flags?: Set<string>
        uidValidity: string
      }

  const outcome = await withMailbox<FetchOutcome>(
    account,
    folder,
    async (client) => {
      const validity = mailboxValidity(client)
      if (handleFolderUidValidity(account.id, folder, validity)) {
        throw new Error('该文件夹的邮件索引已更新，请刷新列表后重新打开')
      }

      // 快轨：本地列表已知该邮件 <= 2MB，一次 FETCH 直接拉齐正文与 BODYSTRUCTURE（0 额外 RTT）
      if (canFastFetch) {
        const msg = await client.fetchOne(
          String(uid),
          { uid: true, flags: true, size: true, bodyStructure: true, source: true },
          { uid: true }
        )
        if (!msg || !msg.source) throw new Error('这封邮件已经不存在了（可能已在别处被删除或移动）')
        return { mode: 'full', source: msg.source, flags: msg.flags, uidValidity: validity, bodyStructure: msg.bodyStructure }
      }

      // 轻量探测：未知大小或 > 2MB 时先拉元数据与 BODYSTRUCTURE
      const fetchMeta = async (withHeaders: boolean) =>
        client.fetchOne(
          String(uid),
          {
            uid: true,
            flags: true,
            size: true,
            internalDate: true,
            envelope: true,
            bodyStructure: true,
            ...(withHeaders ? { headers: DETAIL_HEADERS } : {})
          },
          { uid: true }
        )

      let meta: Awaited<ReturnType<typeof fetchMeta>>
      if (noHeaderFetch.has(account.id)) {
        meta = await fetchMeta(false)
      } else {
        try {
          meta = await fetchMeta(true)
        } catch (err) {
          if (isConnectionError(err)) throw err
          noHeaderFetch.add(account.id)
          meta = await fetchMeta(false)
        }
      }
      if (!meta) throw new Error('这封邮件已经不存在了（可能已在别处被删除或移动）')
      const totalSize = meta.size || 0
      if (opts.maxSize && totalSize > opts.maxSize) throw new Error('邮件太大，不提前取')

      // 小邮件（<= 2MB）：同一连接直接拉整信走 simpleParser，保完全兼容
      if (!totalSize || totalSize <= STREAM_SPLIT_BYTES) {
        const msg = await client.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true })
        if (!msg || !msg.source) throw new Error('这封邮件已经不存在了（可能已在别处被删除或移动）')
        return { mode: 'full', source: msg.source, flags: msg.flags ?? meta.flags, uidValidity: validity, bodyStructure: meta.bodyStructure }
      }

      // 大邮件（> 2MB）：仅按 BODYSTRUCTURE 拉取正文、小内嵌图片与 .ics，不下载大附件任何字节
      const inspected = inspectBodyStructure(meta.bodyStructure)

      let html = ''
      let htmlUsed = 0
      for (const p of inspected.htmlParts) {
        const remain = MAX_HTML_PART_BYTES - htmlUsed
        if (remain <= 0) break
        const dl = await downloadPartBuffer(client, uid, p.part, remain, true, 64 * 1024)
        if (!dl || !dl.buffer.length) continue
        htmlUsed += dl.buffer.length
        const piece = decodeTextBuffer(dl.buffer, dl.charset || p.charset)
        html = html ? `${html}\n${piece}` : piece
      }

      let text = ''
      let textUsed = 0
      for (const p of inspected.textParts) {
        const remain = MAX_TEXT_PART_BYTES - textUsed
        if (remain <= 0) break
        const dl = await downloadPartBuffer(client, uid, p.part, remain, true, 64 * 1024)
        if (!dl || !dl.buffer.length) continue
        textUsed += dl.buffer.length
        const piece = decodeTextBuffer(dl.buffer, dl.charset || p.charset)
        text = text ? `${text}\n${piece}` : piece
      }

      // 若邮件结构畸形导致正文与附件均为空，仅在 <= 20MB 时回落整信解析，超 20MB 拒绝整信拉取防 OOM
      if (!html && !text && !inspected.attachments.length) {
        if (totalSize <= HARD_FULL_FETCH_LIMIT) {
          const msg = await client.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true })
          if (msg && msg.source) {
            return { mode: 'full', source: msg.source, flags: msg.flags ?? meta.flags, uidValidity: validity, bodyStructure: meta.bodyStructure }
          }
        } else {
          text = '这封邮件体积超过 20 MB 且结构特殊，已跳过整封载入以防内存占用过高。你可以点击「导出 .eml」用外部工具查看完整内容。'
        }
      }

      // 按需拉取 HTML 中引用到的内嵌 cid: 位图（限制单张 2MB / 总量 8MB）；未被 HTML 引用的带 Content-ID 图片补回附件栏避免丢失
      const unreferencedInline: AttachmentInfo[] = []
      if (inspected.inlineImages.length) {
        const lowerHtml = html ? html.toLowerCase() : ''
        const hasCidInHtml = !!html && /cid:/i.test(html)
        const cidMap = new Map<string, { contentType: string; content: Buffer }>()
        let imgTotal = 0
        for (const img of inspected.inlineImages) {
          const cidLower = (img.contentId || '').toLowerCase()
          const referenced =
            hasCidInHtml &&
            !!cidLower &&
            (lowerHtml.includes(cidLower) || lowerHtml.includes(encodeURIComponent(cidLower).toLowerCase()))
          if (!referenced) {
            const ext = img.type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'img'
            unreferencedInline.push({
              index: inspected.attachments.length + unreferencedInline.length,
              part: img.part,
              filename: img.filename || `图片${unreferencedInline.length + 1}.${ext}`,
              contentType: img.type,
              size: img.size
            })
            continue
          }
          if (!img.contentId || img.size > MAX_INLINE_IMG_BYTES) continue
          if (imgTotal + img.size > MAX_INLINE_TOTAL_BYTES) continue
          const allow = Math.min(MAX_INLINE_IMG_BYTES, MAX_INLINE_TOTAL_BYTES - imgTotal)
          if (allow <= 0) break
          try {
            const dl = await downloadPartBuffer(client, uid, img.part, allow, false, 64 * 1024)
            if (dl && dl.buffer.length) {
              imgTotal += dl.buffer.length
              cidMap.set(img.contentId, { contentType: dl.contentType || img.type, content: dl.buffer })
            }
          } catch {
            // 单张内嵌图片超限或损坏不影响正文阅读
          }
        }
        if (cidMap.size) html = inlineCidImages(html, cidMap)
      }

      // 纯 HTML 大邮件同步派生纯文本，保持快捷回复纯文本引用等能力与 simpleParser 轨一致
      if (!text && html) text = htmlToText(html)

      // 若带会议邀请（.ics），按需拉取并用 decodeTextBuffer 兼容 GBK
      let ics: string | undefined
      let parsedInvite: ReturnType<typeof parseInvite> | undefined
      if (inspected.calendarPart && inspected.calendarPart.size <= MAX_ICS_BYTES) {
        try {
          const dl = await downloadPartBuffer(client, uid, inspected.calendarPart.part, MAX_ICS_BYTES, false, 64 * 1024)
          if (dl && dl.buffer.length) {
            ics = decodeTextBuffer(dl.buffer, dl.charset || inspected.calendarPart.charset)
            parsedInvite = parseInvite(ics)
          }
        } catch {
          // 忽略异常日历分片
        }
      }

      const headersMap = meta.headers ? parseHeaders(meta.headers) : {}
      const refs = trimRefs([
        ...new Set([...messageIds(headersMap['references']), ...messageIds(meta.envelope?.inReplyTo)])
      ])
      const unsub = unsubscribeInfoFromHeaders((k) => headersMap[k] || '')
      const rawDate = meta.envelope?.date || meta.internalDate
      const dObj = rawDate ? new Date(rawDate) : new Date()
      const isoDate = Number.isNaN(dObj.getTime()) ? new Date().toISOString() : dObj.toISOString()
      const fromList = envAddrs(meta.envelope?.from)
      const envReplyTo = envAddrs(meta.envelope?.replyTo)
      // RFC 3501 §7.4.2：原邮件无 Reply-To 时 IMAP ENVELOPE 会自动填 From，需以真实 Reply-To 头为准防止「已发送」回复自己
      const replyToList = meta.headers
        ? (headersMap['reply-to'] || '').trim()
          ? envReplyTo
          : []
        : sameAddressSet(envReplyTo, fromList)
          ? []
          : envReplyTo

      const detail: MessageDetail = {
        uid,
        accountId: account.id,
        folder,
        uidValidity: validity || undefined,
        subject: decodeMimeWords(meta.envelope?.subject || ''),
        from: fromList,
        to: envAddrs(meta.envelope?.to),
        cc: envAddrs(meta.envelope?.cc),
        replyTo: replyToList,
        date: isoDate,
        messageId: messageIds(meta.envelope?.messageId)[0] || meta.envelope?.messageId,
        references: refs,
        html: html || undefined,
        text,
        hasRemoteImages: !!html && REMOTE_IMG.test(html),
        attachments: [
          ...inspected.attachments.map(({ index, part, filename, contentType, size }) => ({
            index,
            part,
            filename,
            contentType,
            size
          })),
          ...unreferencedInline
        ],
        flagged: !!meta.flags?.has('\\Flagged'),
        unsubscribe: unsub ? (unsub.oneClick && unsub.url ? 'oneclick' : unsub.mailto ? 'mail' : 'link') : undefined,
        unsubscribeInfo: unsub,
        invite: parsedInvite?.invite,
        inviteIcs: parsedInvite ? ics : undefined,
        v: DETAIL_VERSION
      }
      return { mode: 'stream', detail, flags: meta.flags, uidValidity: validity }
    },
    opts.lane ?? 'main'
  )

  // 已读标记不用等：正文取回来就先给界面，标记在后面悄悄补上（少一次和服务器来回）
  if (markSeen && !outcome.flags?.has('\\Seen')) markSeenSoon(account, folder, uid, outcome.uidValidity)

  if (outcome.mode === 'stream') return outcome.detail

  // mailparser 默认会把正文里 cid: 引用的内嵌图片替换成 data: 地址
  const parsed = await simpleParser(outcome.source, { maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML })
  remember(cacheKey(account.id, folder, uid), extractVisibleAttachments(parsed), outcome.uidValidity)
  return buildDetailFromParsed(account.id, folder, uid, outcome.uidValidity, outcome.flags, parsed, outcome.bodyStructure)
}

/**
 * 订阅邮件一般会在邮件头里写明退订方式（List-Unsubscribe）：一个网址、一个邮箱地址，或者两个都有。
 * 如果还带着 List-Unsubscribe-Post，说明这个网址支持「一键退订」，不用打开网页。
 */
function unsubscribeInfoFromHeaders(value: (key: string) => string): { url?: string; mailto?: string; oneClick: boolean } | undefined {
  const raw = value('list-unsubscribe')
  if (!raw) return undefined
  const targets = (raw.match(/<[^<>]+>/g) || []).map((t) => t.slice(1, -1).replace(/\s+/g, ''))
  const url = targets.find((t) => /^https:\/\//i.test(t)) || targets.find((t) => /^http:\/\//i.test(t))
  const mailto = targets.find((t) => /^mailto:/i.test(t))
  if (!url && !mailto) return undefined
  const oneClick = /List-Unsubscribe=One-Click/i.test(value('list-unsubscribe-post')) && !!url && /^https:/i.test(url)
  return { url, mailto, oneClick }
}

function unsubscribeInfo(parsed: ParsedMail): { url?: string; mailto?: string; oneClick: boolean } | undefined {
  const lines = (parsed as unknown as { headerLines?: { key: string; line: string }[] }).headerLines || []
  const value = (key: string): string =>
    (lines.find((l) => l.key === key)?.line || '')
      .replace(/^[^:]*:/, '')
      .replace(/\r?\n[ \t]+/g, ' ')
      .trim()
  return unsubscribeInfoFromHeaders(value)
}

function pickAttachmentFromCache(atts: Attachment[], index: number, expectedFilename?: string): Attachment | undefined {
  const byIdx = atts[index]
  const want = (expectedFilename || '').trim().toLowerCase()
  if (byIdx && (!want || (byIdx.filename || '').trim().toLowerCase() === want)) return byIdx
  if (want) {
    const byName = atts.find((a) => (a.filename || '').trim().toLowerCase() === want)
    if (byName) return byName
  }
  return byIdx
}

function getCachedAttachmentHit(
  accountId: string,
  folder: string,
  uid: number,
  index: number,
  expectedFilename?: string
): Attachment | undefined {
  const key = cacheKey(accountId, folder, uid)
  const knownValidity = getFolderUidValidity(accountId, folder)
  const hit = attachmentCache.get(key)
  if (!hit || (knownValidity && hit.uidValidity !== knownValidity)) return undefined
  return pickAttachmentFromCache(hit.atts, index, expectedFilename)
}

function getCachedDetailAttachment(
  accountId: string,
  folder: string,
  uid: number,
  index: number,
  expectedFilename?: string,
  validPart?: string
): AttachmentInfo | undefined {
  const detail = getCachedDetail(accountId, folder, uid)
  if (!detail) return undefined
  if (validPart) {
    const byPart = detail.attachments.find((a) => a.part === validPart)
    if (byPart) return byPart
  }
  const byIdx = detail.attachments.find((a) => a.index === index)
  const want = (expectedFilename || '').trim().toLowerCase()
  if (byIdx && (!want || (byIdx.filename || '').trim().toLowerCase() === want)) return byIdx
  if (want) {
    const byName = detail.attachments.find((a) => (a.filename || '').trim().toLowerCase() === want)
    if (byName) return byName
  }
  return byIdx
}

function matchInspectedAttachment(
  inspected: ReturnType<typeof inspectBodyStructure>,
  index: number,
  validPart?: string,
  expectedFilename?: string
): { part: string; filename: string; contentType: string; size: number; charset?: string } | undefined {
  if (validPart) {
    const byPart = findPartInInspected(inspected, validPart)
    if (byPart) return byPart
  }
  const want = (expectedFilename || '').trim().toLowerCase()
  const byIdx = inspected.attachments[index]
  if (byIdx && (!want || byIdx.filename.trim().toLowerCase() === want)) return byIdx
  if (want) {
    const byName = inspected.attachments.find((a) => a.filename.trim().toLowerCase() === want)
    if (byName) return byName
    const imgByName = inspected.inlineImages.find((a) => (a.filename || '').trim().toLowerCase() === want)
    if (imgByName) return findPartInInspected(inspected, imgByName.part)
  }
  // 无 expectedFilename 时允许直接按连续 0-based 下标命中
  return want ? undefined : byIdx
}

function pickFromParsedFallback(parsed: ParsedMail, index: number, expectedFilename?: string): Attachment | undefined {
  const visible = extractVisibleAttachments(parsed)
  const want = (expectedFilename || '').trim().toLowerCase()
  if (want) {
    const byVisIdx = visible[index]
    if (byVisIdx && (byVisIdx.filename || '').trim().toLowerCase() === want) return byVisIdx
    const byVisName = visible.find((a) => (a.filename || '').trim().toLowerCase() === want)
    if (byVisName) return byVisName
    // 兼容旧版草稿中按 parsed.attachments 原始下标保存的附件
    const byRawIdx = parsed.attachments[index]
    if (byRawIdx && (byRawIdx.filename || '').trim().toLowerCase() === want) return byRawIdx
    const byRawName = parsed.attachments.find((a) => (a.filename || '').trim().toLowerCase() === want)
    if (byRawName) return byRawName
  }
  return visible[index] || parsed.attachments[index]
}

/** 获取附件元数据（文件名、类型、体积、IMAP part）：优先零流量命中缓存或仅拉 BODYSTRUCTURE */
export async function getAttachmentMeta(
  account: Account,
  folder: string,
  uid: number,
  index: number,
  hintPart?: string,
  expectedFilename?: string
): Promise<AttachmentMeta> {
  const validPart = sanitizePart(hintPart)
  const mem = getCachedAttachmentHit(account.id, folder, uid, index, expectedFilename)
  const disk = getCachedDetailAttachment(account.id, folder, uid, index, expectedFilename, validPart)
  if (mem) {
    return {
      index,
      part: validPart || sanitizePart(disk?.part),
      filename: mem.filename || disk?.filename || expectedFilename || `附件${index + 1}`,
      contentType: mem.contentType || disk?.contentType || 'application/octet-stream',
      size: mem.size || mem.content?.length || disk?.size || 0
    }
  }
  if (disk) {
    return {
      index: disk.index,
      part: validPart || sanitizePart(disk.part),
      filename: disk.filename || expectedFilename || `附件${index + 1}`,
      contentType: disk.contentType || 'application/octet-stream',
      size: disk.size || 0
    }
  }

  return withMailbox(
    account,
    folder,
    async (client) => {
      const validity = mailboxValidity(client)
      if (handleFolderUidValidity(account.id, folder, validity)) {
        throw new Error('该文件夹的邮件索引已更新，请刷新列表后重试')
      }
      const msg = await client.fetchOne(String(uid), { uid: true, size: true, bodyStructure: true }, { uid: true })
      if (!msg) throw new Error('这封邮件已经不存在了')
      const inspected = inspectBodyStructure(msg.bodyStructure)
      const hit = matchInspectedAttachment(inspected, index, validPart, expectedFilename)
      if (hit) {
        return {
          index,
          part: hit.part,
          filename: hit.filename,
          contentType: hit.contentType,
          size: hit.size
        }
      }
      // 兜底：结构畸形或旧草稿下标漂移时，仅在 <= 20MB 整信解析
      if ((msg.size || 0) > HARD_FULL_FETCH_LIMIT) throw new Error('找不到这个附件（邮件体积过大且结构异常）')
      const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })
      if (!full || !full.source) throw new Error('这封邮件已经不存在了')
      const parsed = await simpleParser(full.source, { maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML })
      remember(cacheKey(account.id, folder, uid), extractVisibleAttachments(parsed), validity)
      const att = pickFromParsedFallback(parsed, index, expectedFilename)
      if (!att) throw new Error('找不到这个附件')
      return {
        index,
        filename: att.filename || `附件${index + 1}`,
        contentType: att.contentType || 'application/octet-stream',
        size: att.size || att.content?.length || 0
      }
    },
    'bg'
  )
}

/** 流式下载单个附件并原子落盘（优先走内存缓存或 IMAP Part 分片流，支持最高 250MB 零 OOM） */
export async function saveAttachmentToFile(
  account: Account,
  folder: string,
  uid: number,
  index: number,
  destPath: string,
  hintPart?: string,
  expectedFilename?: string
): Promise<void> {
  const validPart = sanitizePart(hintPart)
  const mem = getCachedAttachmentHit(account.id, folder, uid, index, expectedFilename)
  if (mem) {
    await writeStreamAtomic(Readable.from([mem.content]), destPath, MAX_ATTACHMENT_DOWNLOAD_BYTES)
    return
  }

  const diskPart = validPart || sanitizePart(getCachedDetailAttachment(account.id, folder, uid, index, expectedFilename)?.part)

  await withMailbox(
    account,
    folder,
    async (client) => {
      const validity = mailboxValidity(client)
      if (handleFolderUidValidity(account.id, folder, validity)) {
        throw new Error('该文件夹的邮件索引已更新，请刷新列表后重试')
      }

      const tryStreamPart = async (part: string): Promise<boolean> => {
        const dl = await client.download(String(uid), part, {
          uid: true,
          chunkSize: DOWNLOAD_CHUNK_SIZE,
          maxBytes: MAX_ATTACHMENT_DOWNLOAD_BYTES + 1
        })
        if (!dl || !dl.content) return false
        await writeStreamAtomic(dl.content, destPath, MAX_ATTACHMENT_DOWNLOAD_BYTES, () => client.close())
        return true
      }

      if (diskPart && (await tryStreamPart(diskPart))) return

      // 缓存未命中或缓存 part 失效：向服务器拉一次轻量 BODYSTRUCTURE
      const msg = await client.fetchOne(String(uid), { uid: true, size: true, bodyStructure: true }, { uid: true })
      if (!msg) throw new Error('这封邮件已经不存在了')
      const inspected = inspectBodyStructure(msg.bodyStructure)
      const hit = matchInspectedAttachment(inspected, index, validPart, expectedFilename)
      if (hit?.part && hit.part !== diskPart && (await tryStreamPart(hit.part))) return

      // 兜底：无可用 BODYSTRUCTURE part 时，仅 <= 20MB 回落整信解析
      if ((msg.size || 0) > HARD_FULL_FETCH_LIMIT) {
        throw new Error('该邮件结构异常且超过 20 MB，无法安全提取附件，请尝试导出 .eml')
      }
      const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })
      if (!full || !full.source) throw new Error('这封邮件已经不存在了')
      const parsed = await simpleParser(full.source, { maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML })
      remember(cacheKey(account.id, folder, uid), extractVisibleAttachments(parsed), validity)
      const att = pickFromParsedFallback(parsed, index, expectedFilename)
      if (!att) throw new Error('找不到这个附件')
      await writeStreamAtomic(Readable.from([att.content]), destPath, MAX_ATTACHMENT_DOWNLOAD_BYTES)
    },
    'bg'
  )
}

/** 按字节上限流式读取单个附件到 Buffer（用于图片/文本预览与转发附件；超限时优雅限流防 OOM） */
export async function getAttachmentBuffer(
  account: Account,
  folder: string,
  uid: number,
  index: number,
  opts: { maxBytes: number; allowTruncate?: boolean; part?: string; expectedFilename?: string; lane?: Lane }
): Promise<{ filename: string; contentType: string; charset?: string; content: Buffer; truncated: boolean }> {
  const validPart = sanitizePart(opts.part)
  const mem = getCachedAttachmentHit(account.id, folder, uid, index, opts.expectedFilename)
  if (mem) {
    if (mem.content.length > opts.maxBytes) {
      if (opts.allowTruncate) {
        return {
          filename: mem.filename || opts.expectedFilename || `附件${index + 1}`,
          contentType: mem.contentType || 'application/octet-stream',
          content: mem.content.subarray(0, opts.maxBytes),
          truncated: true
        }
      }
      throw new Error(`附件内容超过限制（最大 ${formatLimitMb(opts.maxBytes)}）`)
    }
    return {
      filename: mem.filename || opts.expectedFilename || `附件${index + 1}`,
      contentType: mem.contentType || 'application/octet-stream',
      content: mem.content,
      truncated: false
    }
  }

  const disk = getCachedDetailAttachment(account.id, folder, uid, index, opts.expectedFilename, validPart)
  const preferredPart = validPart || sanitizePart(disk?.part)
  const chunkSize = opts.maxBytes <= 512 * 1024 ? 64 * 1024 : DOWNLOAD_CHUNK_SIZE

  return withMailbox(
    account,
    folder,
    async (client) => {
      const validity = mailboxValidity(client)
      if (handleFolderUidValidity(account.id, folder, validity)) {
        throw new Error('该文件夹的邮件索引已更新，请刷新列表后重试')
      }

      const tryPart = async (part: string, fallbackName?: string, fallbackType?: string, fallbackCharset?: string) => {
        const dl = await downloadPartBuffer(client, uid, part, opts.maxBytes, !!opts.allowTruncate, chunkSize)
        if (!dl) return undefined
        return {
          filename: dl.filename || fallbackName || opts.expectedFilename || `附件${index + 1}`,
          contentType: dl.contentType || fallbackType || 'application/octet-stream',
          charset: dl.charset || fallbackCharset,
          content: dl.buffer,
          truncated: dl.truncated
        }
      }

      if (preferredPart) {
        if (!opts.allowTruncate && disk?.size && disk.size > opts.maxBytes * 1.15) {
          throw new Error(`附件内容超过限制（最大 ${formatLimitMb(opts.maxBytes)}）`)
        }
        const hit = await tryPart(preferredPart, disk?.filename, disk?.contentType)
        if (hit) return hit
      }

      const msg = await client.fetchOne(String(uid), { uid: true, size: true, bodyStructure: true }, { uid: true })
      if (!msg) throw new Error('这封邮件已经不存在了')
      const inspected = inspectBodyStructure(msg.bodyStructure)
      const partMeta = matchInspectedAttachment(inspected, index, validPart, opts.expectedFilename)
      if (partMeta?.part && partMeta.part !== preferredPart) {
        if (!opts.allowTruncate && partMeta.size > opts.maxBytes * 1.15) {
          throw new Error(`附件内容超过限制（最大 ${formatLimitMb(opts.maxBytes)}）`)
        }
        const hit = await tryPart(partMeta.part, partMeta.filename, partMeta.contentType, partMeta.charset)
        if (hit) return hit
      }

      if ((msg.size || 0) > HARD_FULL_FETCH_LIMIT) {
        throw new Error('附件内容超过限制（邮件超过 20 MB 且无法按分片提取）')
      }
      const full = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })
      if (!full || !full.source) throw new Error('这封邮件已经不存在了')
      const parsed = await simpleParser(full.source, { maxHtmlLengthToParse: SIMPLE_PARSER_MAX_HTML })
      remember(cacheKey(account.id, folder, uid), extractVisibleAttachments(parsed), validity)
      const att = pickFromParsedFallback(parsed, index, opts.expectedFilename)
      if (!att) throw new Error('找不到这个附件')
      if (att.content.length > opts.maxBytes) {
        if (opts.allowTruncate) {
          return {
            filename: att.filename || `附件${index + 1}`,
            contentType: att.contentType || 'application/octet-stream',
            content: att.content.subarray(0, opts.maxBytes),
            truncated: true
          }
        }
        throw new Error(`附件内容超过限制（最大 ${formatLimitMb(opts.maxBytes)}）`)
      }
      return {
        filename: att.filename || `附件${index + 1}`,
        contentType: att.contentType || 'application/octet-stream',
        content: att.content,
        truncated: false
      }
    },
    opts.lane ?? 'bg'
  )
}

/** 流式导出邮件原文到 .eml 文件，不改变已读状态，避免超大邮件整信进内存 */
export async function saveRawMessageToFile(account: Account, folder: string, uid: number, destPath: string): Promise<void> {
  await withMailbox(
    account,
    folder,
    async (client) => {
      if (handleFolderUidValidity(account.id, folder, mailboxValidity(client))) {
        throw new Error('该文件夹的邮件索引已更新，请刷新列表后重试')
      }
      const dl = await client.download(String(uid), undefined, {
        uid: true,
        chunkSize: DOWNLOAD_CHUNK_SIZE,
        maxBytes: MAX_ATTACHMENT_DOWNLOAD_BYTES + 1
      })
      if (!dl || !dl.content) throw new Error('这封邮件已经不存在了（可能已在别处被删除或移动）')
      await writeStreamAtomic(dl.content, destPath, MAX_ATTACHMENT_DOWNLOAD_BYTES, () => client.close())
    },
    'bg'
  )
}

// ---------------- 标记、移动、删除（都支持一次处理多封） ----------------

type Uids = number | number[]

/** 把 UID 列表切成小段，避免一条 IMAP 命令过长被服务器拒绝 */
function chunks(uids: Uids, size = 200): string[] {
  const list = Array.isArray(uids) ? uids : [uids]
  const out: string[] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size).join(','))
  return out
}

/** 连接中途断了：抛一个带 NoConnection 的错误，让 withMailbox 重连后再试一次 */
function lostConnection(client: ImapFlow): void {
  if (!client.usable) throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' })
}

/** imapflow 的移动/删除失败时只返回 false 不报错，这里统一检查 */
function ensure(ok: unknown, client: ImapFlow, message: string): void {
  if (ok) return
  lostConnection(client)
  throw new Error(message)
}

/**
 * 移动邮件。服务器不支持 MOVE 命令时要「先复制再删除」，
 * 必须确认复制成功了才能删原件，否则目标文件夹不存在或已满时邮件就丢了。
 */
async function safeMove(client: ImapFlow, range: string, target: string): Promise<void> {
  if (client.capabilities?.has('MOVE')) {
    ensure(await client.messageMove(range, target, { uid: true }), client, '移动失败：服务器拒绝了这次操作（目标文件夹可能已被删除或改名，请刷新后重试）')
    return
  }
  ensure(await client.messageCopy(range, target, { uid: true }), client, '移动失败：无法复制到目标文件夹（文件夹可能已被删除、改名或已满），邮件仍在原处')
  // 复制已经成功，这一步失败不能整段重来（否则目标文件夹里会多出一份）
  let removed = false
  try {
    removed = !!(await client.messageDelete(range, { uid: true }))
  } catch {
    removed = false
  }
  if (!removed) {
    throw Object.assign(new Error('邮件已复制到目标文件夹，但原处的那一份没能删除，刷新后可以手动删掉'), { noRetry: true })
  }
}

export async function setFlag(
  account: Account,
  folder: string,
  uids: Uids,
  flag: 'seen' | 'flagged' | 'answered',
  value: boolean
): Promise<void> {
  // 用户或定时逻辑显式改动已读状态时，先取消同 UID 的后台标已读重试，避免重试把刚标为未读的邮件又覆盖回已读
  if (flag === 'seen') cancelPendingSeen(account.id, folder, uids)
  const imapFlag = flag === 'seen' ? '\\Seen' : flag === 'flagged' ? '\\Flagged' : '\\Answered'
  await withMailbox(account, folder, async (client) => {
    for (const range of chunks(uids)) {
      const ok = value
        ? await client.messageFlagsAdd(range, [imapFlag], { uid: true })
        : await client.messageFlagsRemove(range, [imapFlag], { uid: true })
      // 有的文件夹不允许改某些标记，这种情况 imapflow 也返回 false，所以只在断线时才当成出错
      if (!ok) lostConnection(client)
    }
  })
}

// 打开邮件时的「标为已读」是后台悄悄发给服务器的。代理一抖就可能没发成，邮件在服务器上仍是未读，
// 下次刷新列表就又变回「新」。所以：没发成的自动重试几次；重试期间本机先记住「这封已读」，列表里不会变回未读；
// 同时绑定 UIDVALIDITY 且支持被用户手动「标为未读」立即取消，绝不串信或覆盖用户操作。
interface PendingSeenEntry {
  token: number
  timer?: NodeJS.Timeout
  /** 是否已经启动向服务器发送的流程（启动加载时先置 false，等延迟恢复时再发） */
  started: boolean
}
interface PendingSeenBucket {
  uidValidity: string
  entries: Map<number, PendingSeenEntry>
}
const pendingSeen = new Map<string, PendingSeenBucket>()
let nextSeenToken = 1
let pendingSeenLoaded = false
const seenKey = (accountId: string, folder: string): string => `${accountId}|${folder}`
// 还没告诉服务器的「已读」也记在磁盘上：程序在重试期间被关掉的话，下次启动接着发
const pendingSeenFile = (): string => join(app.getPath('userData'), 'pending-seen.json')
type SavedPendingSeen = Record<string, number[] | { uidValidity?: string; uids: number[] }>

let pendingSeenTimer: NodeJS.Timeout | undefined

function persistPendingSeenNow(): void {
  if (pendingSeenTimer) {
    clearTimeout(pendingSeenTimer)
    pendingSeenTimer = undefined
  }
  try {
    const out: Record<string, { uidValidity?: string; uids: number[] }> = {}
    for (const [k, bucket] of pendingSeen) {
      if (bucket.entries.size) {
        out[k] = {
          ...(bucket.uidValidity ? { uidValidity: bucket.uidValidity } : {}),
          uids: [...bucket.entries.keys()]
        }
      }
    }
    writeJsonSafe(pendingSeenFile(), out)
  } catch {
    // 记不下来不要紧，只是关掉程序后不会接着重试
  }
}

/** 连续快速翻信时合并多次 fsyncSync，300ms 后批量落盘；退出前由 flushPendingSeen 同步刷盘 */
function savePendingSeen(): void {
  if (pendingSeenTimer) return
  pendingSeenTimer = setTimeout(persistPendingSeenNow, 300)
}

export function flushPendingSeen(): void {
  if (pendingSeenTimer) persistPendingSeenNow()
}

/** 启动早期（watchAll 之前）同步把磁盘队列载入内存：确保启动后任意手动标未读或 UIDVALIDITY 变更都能即时取消旧条目 */
export function initPendingSeen(find: (accountId: string) => Account | undefined): void {
  if (pendingSeenLoaded) return
  pendingSeenLoaded = true
  const saved = readJsonSafe<SavedPendingSeen>(pendingSeenFile(), {})
  let pruned = false
  for (const [k, raw] of Object.entries(saved)) {
    const cut = k.indexOf('|')
    if (cut < 0) {
      pruned = true
      continue
    }
    const accountId = k.slice(0, cut)
    const folder = k.slice(cut + 1)
    if (!find(accountId)) {
      pruned = true
      continue
    }
    const uids = Array.isArray(raw) ? raw : Array.isArray(raw?.uids) ? raw.uids : []
    const savedValidity = Array.isArray(raw) ? '' : typeof raw?.uidValidity === 'string' ? raw.uidValidity : ''
    const knownValidity = getFolderUidValidity(accountId, folder) || ''
    // 磁盘里已知当前 UIDVALIDITY 且与旧队列不符（或老格式无 uidValidity）直接丢弃，绝不倒灌
    if (knownValidity && savedValidity !== knownValidity) {
      pruned = true
      continue
    }
    const validUids = uids.slice(0, 200).filter((u) => Number.isInteger(u))
    if (!validUids.length) {
      pruned = true
      continue
    }
    const entries = new Map<number, PendingSeenEntry>()
    for (const uid of validUids) entries.set(uid, { token: nextSeenToken++, started: false })
    pendingSeen.set(seenKey(accountId, folder), { uidValidity: savedValidity || knownValidity, entries })
  }
  if (pruned) savePendingSeen()
}

/** 取消指定文件夹（或指定 UID 列表）的后台待标已读重试 */
export function cancelPendingSeen(accountId: string, folder: string, uids?: Uids): void {
  const key = seenKey(accountId, folder)
  const bucket = pendingSeen.get(key)
  if (!bucket) return
  let changed = false
  if (uids === undefined) {
    for (const entry of bucket.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    bucket.entries.clear()
    pendingSeen.delete(key)
    changed = true
  } else {
    const list = Array.isArray(uids) ? uids : [uids]
    for (const uid of list) {
      const entry = bucket.entries.get(uid)
      if (!entry) continue
      if (entry.timer) clearTimeout(entry.timer)
      bucket.entries.delete(uid)
      changed = true
    }
    if (!bucket.entries.size) pendingSeen.delete(key)
  }
  if (changed) savePendingSeen()
}

function launchPendingSeen(account: Account, folder: string, uid: number, expectedValidity: string, entry: PendingSeenEntry): void {
  const key = seenKey(account.id, folder)
  const token = entry.token
  entry.started = true
  const isAlive = (): boolean => pendingSeen.get(key)?.entries.get(uid)?.token === token
  const cleanup = (): void => {
    const cur = pendingSeen.get(key)
    if (!cur || cur.entries.get(uid)?.token !== token) return
    if (entry.timer) clearTimeout(entry.timer)
    cur.entries.delete(uid)
    if (!cur.entries.size) pendingSeen.delete(key)
    savePendingSeen()
  }

  const delays = [3000, 10000, 30000, 90000]
  const attempt = (n: number): void => {
    entry.timer = undefined
    if (!isAlive()) return
    withMailbox(account, folder, async (client) => {
      const curValidity = mailboxValidity(client)
      handleFolderUidValidity(account.id, folder, curValidity)
      if (expectedValidity && curValidity && curValidity !== expectedValidity) {
        // 服务端 UIDVALIDITY 已变更：放弃过期的标已读，绝不误标无辜新邮件
        return
      }
      if (!isAlive()) return
      const ok = await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
      if (!ok) lostConnection(client)
    }).then(
      () => cleanup(),
      (err) => {
        if (!isAlive()) return
        if (n < delays.length) {
          entry.timer = setTimeout(() => attempt(n + 1), delays[n])
        } else {
          cleanup()
          console.warn(`[已读] ${account.email} ${folder} 的一封邮件（uid ${uid}）标已读失败，服务器上仍是未读：${(err as Error).message}`)
        }
      }
    )
  }
  attempt(0)
}

/** 延迟调用：对启动时载入内存、且期间未被取消或失效的待标已读条目发起网络重试（绝不重新读盘倒灌） */
export function resumePendingSeen(find: (accountId: string) => Account | undefined): void {
  initPendingSeen(find)
  for (const [k, bucket] of [...pendingSeen.entries()]) {
    const cut = k.indexOf('|')
    if (cut < 0) continue
    const accountId = k.slice(0, cut)
    const folder = k.slice(cut + 1)
    const account = find(accountId)
    if (!account) {
      cancelPendingSeen(accountId, folder)
      continue
    }
    const knownValidity = getFolderUidValidity(accountId, folder) || ''
    if (knownValidity && bucket.uidValidity && bucket.uidValidity !== knownValidity) {
      cancelPendingSeen(accountId, folder)
      continue
    }
    for (const [uid, entry] of [...bucket.entries.entries()]) {
      if (!entry.started) launchPendingSeen(account, folder, uid, bucket.uidValidity || knownValidity, entry)
    }
  }
}

export function markSeenSoon(account: Account, folder: string, uid: number, uidValidity?: string): void {
  const key = seenKey(account.id, folder)
  const knownValidity = getFolderUidValidity(account.id, folder) || ''
  // 传入的 uidValidity 已落后于当前已知 UIDVALIDITY：直接丢弃，禁止销毁现有新队列
  if (uidValidity && knownValidity && uidValidity !== knownValidity) return
  const expectedValidity = uidValidity || knownValidity
  let bucket = pendingSeen.get(key)
  if (bucket && bucket.uidValidity && expectedValidity && bucket.uidValidity !== expectedValidity) {
    cancelPendingSeen(account.id, folder)
    bucket = undefined
  }
  if (!bucket) {
    bucket = { uidValidity: expectedValidity, entries: new Map() }
    pendingSeen.set(key, bucket)
  } else if (!bucket.uidValidity && expectedValidity) {
    bucket.uidValidity = expectedValidity
  }
  const prev = bucket.entries.get(uid)
  if (prev?.timer) clearTimeout(prev.timer)
  const entry: PendingSeenEntry = { token: nextSeenToken++, started: true }
  bucket.entries.set(uid, entry)
  savePendingSeen()
  launchPendingSeen(account, folder, uid, expectedValidity, entry)
}

/** 列表里把「已经读了、只是还没告诉服务器」的邮件按已读显示 */
export function applyPendingSeen<T extends { messages: { uid: number; seen: boolean }[]; uidValidity?: string }>(accountId: string, folder: string, page: T): T {
  const bucket = pendingSeen.get(seenKey(accountId, folder))
  if (!bucket || !bucket.entries.size || !page?.messages?.length) return page
  if (page.uidValidity && bucket.uidValidity && page.uidValidity !== bucket.uidValidity) return page
  return { ...page, messages: page.messages.map((m) => (bucket.entries.has(m.uid) && !m.seen ? { ...m, seen: true } : m)) }
}

/** 把文件夹里的邮件全部标为已读（seen=true）或全部标为未读（seen=false），返回改动的数量 */
export async function markAll(account: Account, folder: string, seen: boolean): Promise<number> {
  cancelPendingSeen(account.id, folder)
  return withMailbox(account, folder, async (client) => {
    const uids = (await client.search({ seen: !seen }, { uid: true })) || []
    for (const range of chunks(uids)) {
      const ok = seen
        ? await client.messageFlagsAdd(range, ['\\Seen'], { uid: true })
        : await client.messageFlagsRemove(range, ['\\Seen'], { uid: true })
      if (!ok) lostConnection(client)
    }
    return uids.length
  })
}

/** 清空文件夹（彻底删除里面的所有邮件）。只允许用在「已删除」和「垃圾邮件」上 */
export async function emptyFolder(account: Account, folder: string): Promise<number> {
  const folders = folderCache.get(account.id) ?? (await listFolders(account))
  const use = folders.find((f) => f.path === folder)?.specialUse
  if (use !== 'trash' && use !== 'junk') throw new Error('只能清空「已删除」和「垃圾邮件」文件夹')
  cancelPendingSeen(account.id, folder)
  return withMailbox(account, folder, async (client) => {
    const uids = (await client.search({ all: true }, { uid: true })) || []
    for (const range of chunks(uids)) {
      ensure(await client.messageDelete(range, { uid: true }), client, '清空失败：服务器拒绝了删除操作')
    }
    return uids.length
  })
}

export async function deleteMessage(account: Account, folder: string, uids: Uids): Promise<void> {
  cancelPendingSeen(account.id, folder, uids)
  const trash = await findSpecial(account, 'trash')
  await withMailbox(account, folder, async (client) => {
    for (const range of chunks(uids)) {
      if (trash && trash !== folder) {
        await safeMove(client, range, trash)
      } else {
        // 已经在「已删除」里，或者没有「已删除」文件夹：彻底删除
        ensure(await client.messageDelete(range, { uid: true }), client, '删除失败：服务器拒绝了这次操作')
      }
    }
  })
}

export async function moveMessage(account: Account, folder: string, uids: Uids, target: string): Promise<void> {
  if (target === folder) return
  cancelPendingSeen(account.id, folder, uids)
  await withMailbox(account, folder, async (client) => {
    for (const range of chunks(uids)) {
      await safeMove(client, range, target)
    }
  })
}

/** 归档；返回 false 表示这个邮箱没有归档文件夹 */
export async function archiveMessage(account: Account, folder: string, uids: Uids): Promise<boolean> {
  // Gmail 没有单独的归档文件夹，移到「所有邮件」就等于去掉收件箱标签
  const archive = (await findSpecial(account, 'archive')) || (account.provider === 'gmail' ? await findSpecial(account, 'all') : undefined)
  if (!archive || archive === folder) return false
  await moveMessage(account, folder, uids, archive)
  return true
}

/** 服务器草稿文件夹的路径；没有就返回 undefined */
export async function draftsFolder(account: Account): Promise<string | undefined> {
  return findSpecial(account, 'drafts')
}

/**
 * 把草稿的一个新版本存进服务器的草稿文件夹，再彻底删掉旧版本（不是移到「已删除」）。
 * 返回新版本在服务器上的编号；服务器没告诉编号时，用 Message-ID 搜一下
 */
export async function putDraft(account: Account, folder: string, raw: Buffer, messageId: string | undefined, oldUid?: number): Promise<number | undefined> {
  return withClient(account, async (client) => {
    const res = (await client.append(folder, raw, ['\\Draft', '\\Seen'])) as { uid?: number } | false
    let uid = res && typeof res.uid === 'number' ? res.uid : undefined
    const lock = await client.getMailboxLock(folder)
    try {
      if (!uid && messageId) {
        const hits = await client.search({ header: { 'message-id': messageId } }, { uid: true })
        if (hits && hits.length) uid = Math.max(...hits)
      }
      if (oldUid && oldUid !== uid) await client.messageDelete(String(oldUid), { uid: true })
    } finally {
      lock.release()
    }
    return uid
  }, 'bg')
}

/** 彻底删掉服务器草稿文件夹里的一份草稿 */
export async function dropDraft(account: Account, folder: string, uid: number): Promise<void> {
  await withMailbox(
    account,
    folder,
    async (client) => {
      await client.messageDelete(String(uid), { uid: true })
    },
    'bg'
  )
}

export async function appendMessage(account: Account, folder: string, raw: Buffer, flags: string[]): Promise<void> {
  await withClient(account, async (client) => {
    await client.append(folder, raw, flags)
  })
}

export function forgetAccount(accountId: string): void {
  folderCache.delete(accountId)
  for (const key of [...attachmentCache.keys()]) {
    if (key.startsWith(accountId + '|')) attachmentCache.delete(key)
  }
  for (const key of [...pendingSeen.keys()]) {
    if (key.startsWith(accountId + '|')) cancelPendingSeen(accountId, key.slice(accountId.length + 1))
  }
  ensurePreviews()
  let changed = false
  for (const key of [...previewCache.keys()]) {
    if (key.startsWith(accountId + '|')) {
      previewCache.delete(key)
      changed = true
    }
  }
  if (changed) savePreviews(previewCache)
}

/** 用户在设置里点了「清除缓存」：内存里的摘要也要清掉，否则过几秒又会被写回磁盘 */
export function resetMemoryCaches(): void {
  previewsLoaded = true
  // 清空原来那个对象而不是换一个新的：等着写盘的定时器手里拿的是它
  previewCache.clear()
  emptyTried.clear()
  attachmentCache.clear()
}
