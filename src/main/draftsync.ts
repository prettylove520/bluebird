// 草稿同步到服务器：本机的草稿每改一次，就在对应邮箱服务器的「草稿」文件夹里存一份最新的，旧版本删掉；
// 草稿发出去了或者删掉了，服务器上的那份也删掉。这样手机、网页邮箱的草稿箱里也能看到写了一半的信。
// 只往服务器上传，不把服务器上的草稿拉回来（在手机上写的草稿，在「草稿」文件夹里照样能看到）。

import { app } from 'electron'
import { rmSync } from 'fs'
import { join } from 'path'
import type { LocalDraft } from '../shared/types'
import { readJsonSafe, writeJsonSafe } from './jsonfile'
import { getAccount, getSettings } from './store'
import { getData } from './userdata'
import { buildRaw } from './mail/smtp'
import { draftsFolder, dropDraft, putDraft } from './mail/service'

/** 每份草稿在服务器上的那一份：哪个邮箱、哪个文件夹、编号、对应本机的哪个版本 */
interface Mirror {
  accountId: string
  folder: string
  uid?: number
  savedAt: number
}

const file = (): string => join(app.getPath('userData'), 'draft-sync.json')
let mirrors: Record<string, Mirror> | null = null
const load = (): Record<string, Mirror> => (mirrors ??= readJsonSafe<Record<string, Mirror>>(file(), {}))
const save = (): void => {
  try {
    writeJsonSafe(file(), load())
  } catch {
    // 记不下来的话，下次启动会把草稿重新传一遍，不会丢
  }
}

let timer: NodeJS.Timeout | undefined
let running = false
let again = false
let resetGen = 0
/** 失败的草稿：过一会儿再试，免得网络不好时一直重试 */
const failedAt = new Map<string, number>()
/**
 * 服务器明确不让程序往草稿箱里存信的邮箱（QQ 邮箱会回「Mail already saved to Sent by SMTP, no need to APPEND again」）：
 * 记下来不再重试，这些邮箱的草稿只留在本机
 */
const skipFile = (): string => join(app.getPath('userData'), 'draft-sync-skip.json')
let skip: string[] | null = null
const skipped = (): string[] => (skip ??= readJsonSafe<string[]>(skipFile(), []))
const REFUSED = /no need to APPEND|APPEND (?:is )?(?:not allowed|denied|forbidden)|not permitted/i

export function syncEnabled(): boolean {
  return getSettings().compose.syncDrafts !== false
}

/** 备份恢复等场景重置内存与磁盘缓存，避免把旧账号的草稿镜像或跳过列表带入新配置 */
export function resetDraftSyncCache(): void {
  resetGen++
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  mirrors = null
  skip = null
  failedAt.clear()
  again = false
  try {
    rmSync(file(), { force: true })
  } catch {
    // 忽略删除失败
  }
  try {
    rmSync(skipFile(), { force: true })
  } catch {
    // 忽略删除失败
  }
}

/** 草稿有变化时调用：等写信的人停下来几秒再传，免得每敲几个字就传一次 */
export function scheduleDraftSync(delay = 5000): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    void run()
  }, delay)
}

async function run(): Promise<void> {
  if (running) {
    again = true
    return
  }
  running = true
  try {
    await syncOnce()
  } finally {
    running = false
    if (again) {
      again = false
      scheduleDraftSync(1000)
    }
  }
}

function hasContent(d: LocalDraft): boolean {
  const text = String(d.html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim()
  return !!(
    String(d.to || '').trim() ||
    String(d.cc || '').trim() ||
    String(d.bcc || '').trim() ||
    String(d.subject || '').trim() ||
    text ||
    (Array.isArray(d.attachments) && d.attachments.length > 0)
  )
}

async function syncOnce(): Promise<void> {
  const gen = resetGen
  const m = load()
  const on = syncEnabled()
  // 正在撤销倒计时里的信：还没真正发出，草稿先不动，等发出去再一起删
  const queued = new Set(getData().scheduled.filter((x) => x.undo && x.draftId).map((x) => x.draftId))
  const drafts = on ? getData().drafts.filter((d) => hasContent(d) && !queued.has(d.id)) : []
  const want = new Map(drafts.map((d) => [d.id, d]))
  let dirty = false

  // 清理已经不存在草稿的失败重试记录（还原 del: 前缀，避免误清删除失败退避记录）
  for (const key of [...failedAt.keys()]) {
    const rawId = key.startsWith('del:') ? key.slice(4) : key
    if (!want.has(rawId) && !(rawId in m)) failedAt.delete(key)
  }

  // 1. 本机已经没有的（发出去了、删掉了、关掉了同步）：删掉服务器上的那份
  for (const [id, mirror] of Object.entries(m)) {
    if (want.has(id) || queued.has(id)) continue
    const last = failedAt.get(`del:${id}`)
    if (last && Date.now() - last < 60000) {
      scheduleDraftSync(60000)
      continue
    }
    const account = getAccount(mirror.accountId)
    try {
      if (account && mirror.uid) await dropDraft(account, mirror.folder, mirror.uid)
      delete m[id]
      failedAt.delete(`del:${id}`)
      dirty = true
    } catch (err) {
      failedAt.set(`del:${id}`, Date.now())
      console.warn(`[草稿同步] 删除服务器上的旧草稿失败，过一会儿重试：${(err as Error).message}`)
      scheduleDraftSync(60000)
    }
  }

  // 2. 新写的、改过的：存一份新的上去，再删旧的
  for (const d of drafts) {
    const mirror = m[d.id]
    if (mirror && mirror.savedAt === d.savedAt && mirror.accountId === d.accountId) continue
    const last = failedAt.get(d.id)
    if (last && Date.now() - last < 60000) {
      scheduleDraftSync(60000)
      continue
    }
    const account = getAccount(d.accountId)
    if (!account || skipped().includes(account.id)) continue
    try {
      const folder = await draftsFolder(account)
      if (!folder) continue
      const { raw, messageId } = await buildRaw(
        account,
        {
          accountId: d.accountId,
          to: d.to,
          cc: d.cc,
          bcc: d.bcc,
          subject: d.subject,
          html: d.html,
          text: '',
          attachments: d.attachments,
          inReplyTo: d.inReplyTo,
          references: d.references
        },
        { id: d.id, version: d.savedAt }
      )
      // 换了发件邮箱：旧邮箱里的那份单独删
      const sameBox = mirror && mirror.accountId === d.accountId && mirror.folder === folder
      const uid = await putDraft(account, folder, raw, messageId, sameBox ? mirror.uid : undefined)
      if (mirror && !sameBox && mirror.uid) {
        const old = getAccount(mirror.accountId)
        if (old) {
          await dropDraft(old, mirror.folder, mirror.uid).catch((e) =>
            console.warn(`[草稿同步] 切换发件账号后清理旧箱草稿失败：${(e as Error).message}`)
          )
        }
      }
      // 备份恢复重置期间中止写回旧镜像
      if (gen !== resetGen) return
      // 上传期间若草稿已被删除或进入发信队列，避免写回过期镜像并尽量删掉刚上传的孤儿草稿
      const latestData = getData()
      const stillQueued = latestData.scheduled.some((x) => x.undo && x.draftId === d.id)
      const latestDraft = latestData.drafts.find((x) => x.id === d.id)
      if (!latestDraft || stillQueued) {
        if (uid) {
          await dropDraft(account, folder, uid).catch((e) =>
            console.warn(`[草稿同步] 清理已发送/已删除的孤儿草稿失败：${(e as Error).message}`)
          )
        }
        delete m[d.id]
      } else {
        // 若上传期间用户又改了草稿，仍记下新 uid 但保持 savedAt = d.savedAt 并触发下一轮续传
        m[d.id] = { accountId: d.accountId, folder, uid, savedAt: d.savedAt }
        if (latestDraft.savedAt !== d.savedAt || latestDraft.accountId !== d.accountId) again = true
      }
      dirty = true
      failedAt.delete(d.id)
    } catch (err) {
      const text = (err as Error).message
      if (REFUSED.test(text)) {
        skipped().push(account.id)
        try {
          writeJsonSafe(skipFile(), skipped())
        } catch {
          // 记不下来，下次启动会再试一次
        }
        console.warn(`[草稿同步] ${account.email} 的服务器不允许程序往草稿箱存信（${text}），这个邮箱的草稿只保存在本机`)
        continue
      }
      failedAt.set(d.id, Date.now())
      console.warn(`[草稿同步] ${account.email} 存草稿到服务器失败，过一会儿再试：${text}`)
      scheduleDraftSync(60000)
    }
  }
  if (dirty && gen === resetGen) save()
}
