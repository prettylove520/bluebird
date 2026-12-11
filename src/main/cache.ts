// 本地缓存：把文件夹列表、每个文件夹最新一页邮件、正文摘要和读过的邮件正文存到磁盘
// 作用：启动和切换文件夹时先显示缓存，再在后台向服务器要最新的；断网时也能看已经缓存的内容
// 位置：数据文件夹下的 cache 目录，按账号分开。附件不缓存，需要时再下载

import { app } from 'electron'
import { createHash, randomUUID } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'fs'
import { readdir, rename, rm, stat, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import type { Folder, MessageDetail, MessagePage } from '../shared/types'

const MAX_DETAILS_PER_ACCOUNT = 400
const MAX_DETAIL_BYTES = 3 * 1024 * 1024

const root = (): string => join(app.getPath('userData'), 'cache')

function dirFor(accountId: string, sub: string): string {
  const d = join(root(), accountId.replace(/[^a-zA-Z0-9-]/g, '_'), sub)
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

const hash = (s: string): string => createHash('sha1').update(s).digest('hex')

function read<T>(file: string): T | undefined {
  try {
    if (!existsSync(file)) return undefined
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

// 按文件路径串行化的原子写队列：防止并发 writeFile 交错截断 JSON，并在 clearCache 或文件夹 UIDVALIDITY 变更后丢弃过期排队的写任务
const writeQueues = new Map<string, Promise<void>>()
let globalClearGen = 0
const accountClearGen = new Map<string, number>()
const folderClearGen = new Map<string, number>()
const folderGenKey = (accountId: string, folder: string): string => `${accountId}|${folder}`

function writeAtomic(file: string, content: string, accountId?: string, folder?: string): void {
  const g0 = globalClearGen
  const a0 = accountId ? (accountClearGen.get(accountId) ?? 0) : 0
  const fKey = accountId && folder ? folderGenKey(accountId, folder) : ''
  const f0 = fKey ? (folderClearGen.get(fKey) ?? 0) : 0
  const stale = (): boolean =>
    globalClearGen !== g0 ||
    (!!accountId && (accountClearGen.get(accountId) ?? 0) !== a0) ||
    (!!fKey && (folderClearGen.get(fKey) ?? 0) !== f0)
  const prev = writeQueues.get(file) ?? Promise.resolve()
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      if (stale()) return
      const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`
      await writeFile(tmp, content, 'utf8')
      if (stale()) {
        await rm(tmp, { force: true }).catch(() => undefined)
        return
      }
      try {
        await rename(tmp, file)
      } catch {
        // Windows 杀软或并发读短暂占用时退回直接写，并清理临时文件
        if (!stale()) await writeFile(file, content, 'utf8')
        await rm(tmp, { force: true }).catch(() => undefined)
      }
    })
    .catch((err) => console.warn('写缓存失败', (err as Error).message))
    .finally(() => {
      if (writeQueues.get(file) === task) writeQueues.delete(file)
    })
  writeQueues.set(file, task)
}

/** 写缓存失败不影响任何功能，所以只记一条日志 */
function write(file: string, data: unknown, accountId?: string, folder?: string): void {
  writeAtomic(file, JSON.stringify(data), accountId, folder)
}

export function getCachedFolders(accountId: string): Folder[] | undefined {
  return read<Folder[]>(join(dirFor(accountId, ''), 'folders.json'))
}

export function putCachedFolders(accountId: string, folders: Folder[]): void {
  write(join(dirFor(accountId, ''), 'folders.json'), folders, accountId)
}

function readRawList(accountId: string, folder: string): MessagePage | undefined {
  return read<MessagePage>(join(dirFor(accountId, 'lists'), hash(folder) + '.json'))
}

export function getCachedList(accountId: string, folder: string): MessagePage | undefined {
  const page = readRawList(accountId, folder)
  if (!page) return undefined
  const expected = loadValidities(accountId)[folder]
  if (expected && page.uidValidity !== expected) return undefined
  return page
}

/** 这个账号缓存着的所有文件夹的最新一页（本机搜索用） */
export function allCachedLists(accountId: string): MessagePage[] {
  try {
    const dir = dirFor(accountId, 'lists')
    const validities = loadValidities(accountId)
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => read<MessagePage>(join(dir, f)))
      .filter((p): p is MessagePage => {
        if (!p || !Array.isArray(p.messages)) return false
        const folder = p.messages[0]?.folder
        if (!folder) return true
        const expected = validities[folder]
        return !expected || p.uidValidity === expected
      })
  } catch {
    return []
  }
}

export function putCachedList(accountId: string, folder: string, page: MessagePage): void {
  const expected = getFolderUidValidity(accountId, folder)
  if (expected && page.uidValidity && page.uidValidity !== expected) return
  write(join(dirFor(accountId, 'lists'), hash(folder) + '.json'), page, accountId, folder)
}

// ---------- 文件夹 UIDVALIDITY ----------

const validityCache = new Map<string, Record<string, string>>()

function loadValidities(accountId: string): Record<string, string> {
  let map = validityCache.get(accountId)
  if (!map) {
    map = read<Record<string, string>>(join(dirFor(accountId, ''), 'validity.json')) || {}
    validityCache.set(accountId, map)
  }
  return map
}

export function getFolderUidValidity(accountId: string, folder: string): string | undefined {
  const known = loadValidities(accountId)[folder]
  if (known) return known
  const page = readRawList(accountId, folder)
  return page?.uidValidity || undefined
}

/**
 * 同步某文件夹最新的 UIDVALIDITY。
 * 若与已记录的旧值不同，返回 true 并清理该文件夹旧的列表缓存与不匹配的正文缓存文件，避免邮箱重建后串信。
 */
export function syncFolderUidValidity(accountId: string, folder: string, uidValidity: string): boolean {
  if (!uidValidity) return false
  const map = loadValidities(accountId)
  const prev = map[folder] ?? readRawList(accountId, folder)?.uidValidity
  if (prev === uidValidity) {
    if (!map[folder]) {
      map[folder] = uidValidity
      write(join(dirFor(accountId, ''), 'validity.json'), map, accountId)
    }
    return false
  }
  map[folder] = uidValidity
  write(join(dirFor(accountId, ''), 'validity.json'), map, accountId)
  if (!prev) return false

  // UIDVALIDITY 变更：先递增文件夹级代数阻断所有排队中的旧列表/旧正文写回，再清理旧文件
  const fKey = folderGenKey(accountId, folder)
  folderClearGen.set(fKey, (folderClearGen.get(fKey) ?? 0) + 1)
  try {
    rmSync(join(dirFor(accountId, 'lists'), hash(folder) + '.json'), { force: true })
  } catch {
    // 清理失败无妨
  }
  try {
    const dir = dirFor(accountId, 'mails')
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const p = join(dir, name)
      const d = read<MessageDetail>(p)
      if (d && d.folder === folder && d.uidValidity !== uidValidity) {
        try {
          unlinkSync(p)
        } catch {
          // 单个删除失败无妨
        }
      }
    }
  } catch {
    // 目录不存在或清理失败无妨
  }
  return true
}

const detailFile = (accountId: string, folder: string, uid: number): string =>
  join(dirFor(accountId, 'mails'), hash(`${folder}|${uid}`) + '.json')

export function getCachedDetail(accountId: string, folder: string, uid: number): MessageDetail | undefined {
  const d = read<MessageDetail>(detailFile(accountId, folder, uid))
  if (!d) return undefined
  const expected = getFolderUidValidity(accountId, folder)
  // 已知文件夹 UIDVALIDITY 时严格要求匹配（旧版缺少 uidValidity 的缓存亦不放行，防止串信与误标已读）
  if (expected && d.uidValidity !== expected) return undefined
  return d
}

let writesSincePrune = 0
const pruning = new Set<string>()

export function putCachedDetail(detail: MessageDetail): void {
  const expected = getFolderUidValidity(detail.accountId, detail.folder)
  // 异步慢请求拿到的是旧 UIDVALIDITY 的正文时，禁止回灌覆盖新缓存
  if (expected && detail.uidValidity && detail.uidValidity !== expected) return
  const json = JSON.stringify(detail)
  // 特别大的邮件（通常是内嵌了很多图片）不缓存
  if (json.length > MAX_DETAIL_BYTES) return
  writeAtomic(detailFile(detail.accountId, detail.folder, detail.uid), json, detail.accountId, detail.folder)
  if (++writesSincePrune >= 50) {
    writesSincePrune = 0
    void prune(detail.accountId)
  }
}

/** 正文缓存太多时，异步删掉最久没动过的（不阻塞主进程事件循环） */
async function prune(accountId: string): Promise<void> {
  if (pruning.has(accountId)) return
  pruning.add(accountId)
  try {
    const dir = dirFor(accountId, 'mails')
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json'))
    if (names.length <= MAX_DETAILS_PER_ACCOUNT) return
    const files: { name: string; time: number }[] = []
    for (const name of names) {
      try {
        const st = await stat(join(dir, name))
        files.push({ name, time: st.mtimeMs })
      } catch {
        // 文件可能刚被删
      }
    }
    if (files.length <= MAX_DETAILS_PER_ACCOUNT) return
    files.sort((a, b) => a.time - b.time)
    for (const f of files.slice(0, files.length - MAX_DETAILS_PER_ACCOUNT)) {
      await unlink(join(dir, f.name)).catch(() => undefined)
    }
  } catch {
    // 清理失败无所谓
  } finally {
    pruning.delete(accountId)
  }
}

// ---------- 正文摘要 ----------

let previews: Record<string, string> | null = null
let previewTimer: NodeJS.Timeout | null = null
const previewFile = (): string => {
  if (!existsSync(root())) mkdirSync(root(), { recursive: true })
  return join(root(), 'previews.json')
}

export function loadPreviews(): Record<string, string> {
  if (!previews) previews = read<Record<string, string>>(previewFile()) || {}
  return previews
}

/** 摘要变化很频繁，攒几秒再一起原子写盘 */
export function savePreviews(map: Map<string, string>): void {
  if (previewTimer) return
  previewTimer = setTimeout(() => {
    previewTimer = null
    write(previewFile(), Object.fromEntries(map))
  }, 4000)
}

// ---------- 清理 ----------

export function clearCache(accountId?: string): void {
  try {
    if (accountId) {
      accountClearGen.set(accountId, (accountClearGen.get(accountId) ?? 0) + 1)
      for (const k of [...folderClearGen.keys()]) {
        if (k.startsWith(accountId + '|')) folderClearGen.delete(k)
      }
      validityCache.delete(accountId)
      rmSync(join(root(), accountId.replace(/[^a-zA-Z0-9-]/g, '_')), { recursive: true, force: true })
    } else {
      globalClearGen++
      folderClearGen.clear()
      if (previewTimer) {
        clearTimeout(previewTimer)
        previewTimer = null
      }
      validityCache.clear()
      rmSync(root(), { recursive: true, force: true })
      previews = {}
    }
  } catch (err) {
    console.warn('清除缓存失败', (err as Error).message)
  }
}

/** 缓存占了多少空间（字节，异步遍历避免阻塞主线程） */
export async function cacheSize(): Promise<number> {
  const walk = async (dir: string): Promise<number> => {
    let total = 0
    for (const name of await readdir(dir)) {
      const p = join(dir, name)
      try {
        const st = await stat(p)
        total += st.isDirectory() ? await walk(p) : st.size
      } catch {
        // 并发清理期间文件可能已消失
      }
    }
    return total
  }
  try {
    return existsSync(root()) ? await walk(root()) : 0
  } catch {
    return 0
  }
}
