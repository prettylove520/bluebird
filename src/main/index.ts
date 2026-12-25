// 主进程入口：窗口、IPC、新邮件通知

import { app, type MenuItemConstructorOptions, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, screen, session, shell, Tray } from 'electron'
import { mkdir, rm, stat, writeFile } from 'fs/promises'
import { basename, extname, join } from 'path'
import { pathToFileURL } from 'url'
import type {
  Account,
  AppInfo,
  ComposeAttachment,
  NewAccountInput,
  OAuthProvider,
  OutgoingMessage,
  ProxySettings,
  MessageDetail,
  MessageSummary,
  Result,
  AttachmentPreview,
  ScheduledMail,
  SendDoneEvent,
  Settings,
  UserData
} from '../shared/types'
import { DETAIL_VERSION } from '../shared/types'
import { buildReply, parseInvite } from './calendar'
import { randomUUID } from 'crypto'
import { BlockList, isIP } from 'net'
import { lookup } from 'dns/promises'
import { dropStateBackup, forgetAccountData, forgetFolderData, getData, updateData, onDraftsChange } from './userdata'
import {
  cacheSize,
  clearCache,
  getCachedDetail,
  getCachedFolders,
  getCachedList,
  getFolderUidValidity,
  putCachedDetail,
  putCachedFolders,
  putCachedList
} from './cache'
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { addOAuthAccount, addPasswordAccount, listPresets, reauthAccount, removeAccount, updateAccount, type AccountPatch } from './accounts'
import { detect } from './presets'
import { cancelOAuth, getAccessToken } from './oauth'
import { buildDiagnostics, redact } from './diagnostics'
import { resetDraftSyncCache, scheduleDraftSync } from './draftsync'
import { cleanAi, dataDir, defaultSettingsCopy, getAccount, getAccounts, getPublicSettings, getSettings, getTranslateKey, saveSettings, setAiKey, setTranslateKey } from './store'
import { translateTexts, translateUsage } from './translate'
import { detectProxy, httpFetch, testProxy, proxyAlive } from './net'
import { flushContacts, isKnownSender, listContacts, removeContact, searchContacts } from './contacts'
import { aiInfo, listModels, runAi, testAi, verifyKey } from './ai'
import { aiHost } from '../shared/ai'
import type { AiRequest } from '../shared/ai'
import { checkForUpdate, checkIfStale, downloadUpdate, initUpdater, installUpdate, updateStatus } from './updater'
import { allowPath, BACKUP_FILE, backupInfo, backupMeta, detectBackup, disableBackup, enableBackup, flushBackup, initBackup, restoreBackup, writeBackup } from './backup'
import { ICON_PNG_BASE64 } from './icon'
import { dropClient, forgetWatcherState, isConnecting, kickWatchers, startWatcher, stopAll, stopWatcher } from './mail/imap'
import { decodeTextBuffer } from './mail/bodystructure'
import {
  archiveMessage,
  deleteMessage,
  getAttachmentBuffer,
  getAttachmentMeta,
  getMessage,
  PREFETCH_MAX_BYTES,
  getPreviews,
  resetMemoryCaches,
  saveAttachmentToFile,
  saveRawMessageToFile,
  searchEverywhere,
  warmContacts,
  scanContacts,
  findSentReplies,
  createFolder,
  renameFolder,
  deleteFolder,
  forgetAccount,
  listByUids,
  listUnseen,
  listFolders,
  emptyFolder,
  listMessages,
  findSpecialPath,
  markAll,
  moveMessage,
  searchMessages,
  setFlag,
  markSeenSoon,
  flushPendingSeen,
  searchCached,
  initPendingSeen,
  resumePendingSeen,
  applyPendingSeen,
  summarizeUids,
  handleFolderUidValidity
} from './mail/service'
import { dropAllWarm, dropWarm, sendMessage, warmSmtp } from './mail/smtp'
import { assertAttachmentsAuthorized, authorizeAttachmentPath, isAuthorizedAttachment, seedAuthorizedAttachments } from './mail/attachment-guard'
import { applyRules, cleanRules, runOnInbox } from './rules'

const APP_ID = 'com.bluebird.desktop'
let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
// 另开的附件预览窗口（看 PDF 用）
const viewers = new Set<BrowserWindow>()
// 「用其他程序打开」落盘的临时附件目录：定时及退出时清理，避免敏感文件长期残留
const openedTempDirs = new Set<string>()
let rendererCrashes = 0
let crashReset: NodeJS.Timeout | undefined

// 通知对象如果只放在局部变量里，可能在用户点击之前就被回收，点了没反应。这里统一留一份引用
const liveNotes = new Set<Notification>()
function showNote(options: { title: string; body?: string; silent?: boolean }, onClick?: () => void): void {
  if (!Notification.isSupported()) return
  // 所有系统通知的声音统一跟「设置 → 通知 → 通知声音」走，不再有的响、有的不响
  const note = new Notification({ ...options, silent: !getSettings().notify.sound })
  liveNotes.add(note)
  const done = (): void => {
    liveNotes.delete(note)
  }
  note.on('click', () => {
    done()
    onClick?.()
  })
  note.on('close', done)
  // 记下系统有没有真的把通知弹出来（不记录标题里的发件人/邮件主题，避免隐私落盘）
  note.on('show', () => console.warn('[通知] 系统已弹出'))
  note.on('failed', (_e, err) => {
    console.warn(`[通知] 系统通知弹出失败：${err}`)
    done()
  })
  // 兜底：有的系统不触发 close，十分钟后不再保留
  setTimeout(done, 10 * 60 * 1000)
  note.show()
}

const appIcon = () => nativeImage.createFromDataURL('data:image/png;base64,' + ICON_PNG_BASE64)

function showWindow(): void {
  if (!win) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// 安装版没有黑色窗口可以看输出，把警告和错误脱敏后写到数据文件夹的 bluebird.log 里，出问题时方便排查
const MAX_LOG_BYTES = 2 * 1024 * 1024
function formatLogArg(a: unknown): string {
  if (a instanceof Error) {
    const code = (a as { code?: unknown }).code
    const tag = code ? `[${String(code)}] ` : ''
    if (a.stack) return tag && !a.stack.includes(String(code)) ? `${tag}${a.stack}` : a.stack
    return `${tag}${a.name}: ${a.message}`
  }
  if (typeof a === 'string') return a
  try {
    return JSON.stringify(a)
  } catch {
    return String(a)
  }
}

function setupFileLog(): void {
  if (!app.isPackaged) return
  const file = join(app.getPath('userData'), 'bluebird.log')
  const oldFile = join(app.getPath('userData'), 'bluebird.old.log')
  let logBytes = 0
  const rotateIfNeeded = (incoming: number): void => {
    try {
      if (logBytes + incoming > MAX_LOG_BYTES && existsSync(file)) {
        try {
          rmSync(oldFile, { force: true })
        } catch {
          // 覆盖即可
        }
        renameSync(file, oldFile)
        logBytes = 0
      }
    } catch {
      // 改名失败就继续往后写
    }
  }
  try {
    if (existsSync(file)) {
      logBytes = statSync(file).size
      rotateIfNeeded(0)
    }
  } catch {
    logBytes = 0
  }
  const write = (level: string, args: unknown[]): void => {
    try {
      // 先对足够长的原文脱敏再截断，避免长令牌/JWT 跨越截断边界漏脱敏
      const raw = args.map(formatLogArg).join(' ').slice(0, 16000)
      const safe = redact(raw).slice(0, 4000)
      const line = `${new Date().toISOString()} [${level}] ${safe}\n`
      const bytes = Buffer.byteLength(line, 'utf8')
      rotateIfNeeded(bytes)
      appendFileSync(file, line)
      logBytes += bytes
    } catch {
      // 写日志失败就算了
    }
  }
  const { warn, error } = console
  console.warn = (...args: unknown[]) => {
    write('warn', args)
    warn(...args)
  }
  console.error = (...args: unknown[]) => {
    write('error', args)
    error(...args)
  }
  process.on('uncaughtException', (err) => write('crash', [err]))
  process.on('unhandledRejection', (err) => write('reject', [err]))
}

// 只允许运行一个实例：再次打开时激活已有窗口
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

app.on('second-instance', () => showWindow())

function send(channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload)
}

// 主屏的背景是深色画面，窗口右上角的按钮要换成浅色才看得清
let lightSymbols = false

function titleBarColors(): { color: string; symbolColor: string; height: number } {
  // 按钮区域的底色透明，直接透出界面本身的颜色
  const light = lightSymbols || nativeTheme.shouldUseDarkColors
  return { color: 'rgba(0,0,0,0)', symbolColor: light ? '#f2f2f4' : '#3a3a3c', height: 44 }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: 'Bluebird Mail',
    icon: appIcon(),
    show: false,
    autoHideMenuBar: true,
    // 和界面深色模式的列表底色一致，启动时不会先闪一下别的灰
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#2b2f38' : '#ffffff',
    // 去掉系统标题栏，界面一直铺到顶部；右上角保留 Windows 自带的最小化/最大化/关闭按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarColors(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win?.show())
  // 界面顶部可拖动窗口的区域（列表顶部、读信顶栏）在 Windows 上被当成标题栏，右键会弹出「还原/关闭」系统菜单，
  // 界面自己的右键菜单（比如文件夹菜单）就出不来。拦下来，把鼠标位置换算成窗口内坐标交给界面处理
  win.on('system-context-menu', (e) => {
    if (!win || win.isDestroyed()) return
    e.preventDefault()
    const c = screen.getCursorScreenPoint()
    const b = win.getContentBounds()
    const z = win.webContents.getZoomFactor() || 1
    win.webContents.send('window:contextmenu', { x: (c.x - b.x) / z, y: (c.y - b.y) / z })
  })
  // 界面里的报错也记到日志里
  // 新旧版本的 Electron 传参方式不同：旧版是 (事件, 级别数字, 内容…)，新版把它们都放在事件对象里
  win.webContents.on('console-message', (e: { level?: unknown; message?: string }) => {
    const lv = e?.level
    const isError = typeof lv === 'number' ? lv >= 3 : lv === 'error'
    const text = e?.message ?? ''
    // 这两类是浏览器内核的例行提示，不是程序出错，记下来只会把日志撑大
    if (/ResizeObserver loop|Content Security Policy/i.test(text)) return
    if (isError) console.error(`[界面] ${text}`)
  })
  win.webContents.on('render-process-gone', (_e: unknown, details: { reason: string }) => {
    console.error(`[界面] 渲染进程退出：${details.reason}`)
    // 设置窗口里正在预览的颜色不能就这么留着，换回已保存的
    nativeTheme.themeSource = getSettings().general.theme
    // 界面崩了会变成一片空白，自动重新加载；连续崩溃就不再重试，避免死循环
    if (details.reason !== 'clean-exit' && !quitting && rendererCrashes++ < 3) {
      // 重新加载后稳定运行一分钟，就不算「连续崩溃」了
      clearTimeout(crashReset)
      crashReset = setTimeout(() => {
        rendererCrashes = 0
      }, 60000)
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.reload()
      }, 500)
    }
  })
  // 系统切换深色/浅色时，标题栏按钮颜色跟着变
  nativeTheme.on('updated', () => win?.setTitleBarOverlay(titleBarColors()))
  // 开启「关闭时缩到托盘」后，点关闭只是隐藏窗口，程序继续在后台收信
  win.on('close', (e) => {
    if (!quitting && getSettings().general.closeToTray) {
      e.preventDefault()
      win?.hide()
    }
  })
  win.on('focus', () => {
    win?.flashFrame(false)
    checkIfStale()
    // 监听连接要是断了正在等重连，切回窗口时马上去连，不等到下一次重试
    kickWatchers()
  })
  win.on('closed', () => {
    win = null
    // 主窗口关了，另开的附件预览窗口也跟着关
    for (const v of [...viewers]) if (!v.isDestroyed()) v.close()
  })

  // 右键：输入框里的剪切/复制/粘贴，邮件正文里选中文字后复制，链接和图片的复制。
  // 程序自己有右键菜单的地方（邮件列表、侧边栏）会自己拦下，不会走到这里
  win.webContents.on('context-menu', (_e, params) => {
    const wc = win?.webContents
    if (!wc) return
    const items: MenuItemConstructorOptions[] = []
    const f = params.editFlags
    if (params.isEditable) {
      items.push(
        { label: '撤销', role: 'undo', enabled: f.canUndo },
        { label: '重做', role: 'redo', enabled: f.canRedo },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: f.canCut },
        { label: '复制', role: 'copy', enabled: f.canCopy },
        { label: '粘贴', role: 'paste', enabled: f.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: f.canSelectAll }
      )
    } else {
      if (params.selectionText.trim()) items.push({ label: '复制', role: 'copy' })
      if (params.linkURL) {
        const link = params.linkURL
        items.push({ label: link.startsWith('mailto:') ? '复制邮箱地址' : '复制链接地址', click: () => clipboard.writeText(link.replace(/^mailto:/i, '')) })
      }
      if (params.mediaType === 'image') items.push({ label: '复制图片', click: () => wc.copyImageAt(params.x, params.y) })
      // 邮件正文在一个内嵌框架里（地址是 about:srcdoc）：没选中文字时也给「全选」，选中后再复制
      const inMailBody = params.frameURL.startsWith('about:')
      if (items.length || inMailBody) items.push({ label: '全选', role: 'selectAll' })
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win ?? undefined })
  })

  // 邮件里的链接一律用系统浏览器打开；mailto 链接在本程序里写信
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^mailto:/i.test(url)) {
      send('compose:mailto', url)
    } else if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => undefined)
    }
    return { action: 'deny' }
  })

  // 仅在开发模式下放行 Vite 开发服务器同源导航；打包态严禁读取环境变量放行外部地址
  const devOrigin = (() => {
    if (app.isPackaged || !process.env['ELECTRON_RENDERER_URL']) return ''
    try {
      return new URL(process.env['ELECTRON_RENDERER_URL']).origin
    } catch {
      return ''
    }
  })()
  const isDevOrigin = (url: string): boolean => {
    if (!devOrigin) return false
    try {
      return new URL(url).origin === devOrigin
    } catch {
      return false
    }
  }

  // 防止界面被导航到别的页面
  win.webContents.on('will-navigate', (e, url) => {
    if (isDevOrigin(url)) return
    e.preventDefault()
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => undefined)
  })

  // 防止邮件正文 iframe 借 <meta refresh> 或其他方式自行跳转到外部网页或任意本地文件
  const rendererFileUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href.toLowerCase()
  win.webContents.on('will-frame-navigate', (e: { url: string; isMainFrame?: boolean; preventDefault: () => void }) => {
    const url = e.url || ''
    if (!e.isMainFrame) {
      if (url === 'about:srcdoc' || url === 'about:blank' || url.startsWith('about:srcdoc#')) return
      e.preventDefault()
      return
    }
    if (isDevOrigin(url)) return
    if (url.toLowerCase().split(/[?#]/)[0] === rendererFileUrl) return
    e.preventDefault()
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// ---------------- 新邮件监听 ----------------

/** 现在是否处于免打扰时间段（支持跨零点，比如 22:00 到 08:00） */
function inQuietHours(): boolean {
  const n = getSettings().notify
  if (!n.quietEnabled) return false
  const toMin = (t: string): number => {
    const [h, m] = t.split(':').map(Number)
    return (h || 0) * 60 + (m || 0)
  }
  const now = new Date()
  const cur = now.getHours() * 60 + now.getMinutes()
  const start = toMin(n.quietStart)
  const end = toMin(n.quietEnd)
  if (start === end) return false
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

function watch(account: Account): void {
  startWatcher(
    account,
    async (incoming) => {
      console.warn(`[新邮件] ${account.email} 收到 ${incoming.length} 封`)
      let mails = incoming
      let gone = new Set<number>()
      // 先按邮件规则处理（最多等 8 秒，超时主动中止后续规则动作，避免超时放进列表后后台又把邮件移走）
      const rulesCtrl = new AbortController()
      let rulesTimer: ReturnType<typeof setTimeout> | undefined
      try {
        const done = await Promise.race([
          applyRules(
            account,
            'INBOX',
            incoming.map((m) => ({ uid: m.uid, from: `${m.fromName} ${m.address}`.trim().toLowerCase(), to: m.to, subject: m.subject })),
            rulesCtrl.signal
          ),
          new Promise<null>((resolve) => {
            rulesTimer = setTimeout(() => {
              rulesCtrl.abort()
              resolve(null)
            }, 8000)
          })
        ])
        // 已读的、规则要求不弹通知的、已经被移走的邮件不再提醒
        if (done) {
          mails = incoming.filter((m) => !done.quiet.has(m.uid))
          gone = done.gone
        }
      } catch (err) {
        console.warn(`[规则 ${account.email}] 执行失败：`, (err as Error).message)
      } finally {
        if (rulesTimer) clearTimeout(rulesTimer)
      }
      const n = getSettings().notify
      // 屏蔽的发件人不提醒；开启「只通知真人来信」后，通知和订阅类邮件也不提醒（重要发件人除外）
      const d = getData()
      mails = mails.filter((m) => {
        if (d.blocked.includes(m.address) || d.blocked.includes('@' + (m.address.split('@')[1] || ''))) return false
        return !n.onlyPersonal || m.category === 'personal' || d.priority.includes(m.address)
      })
      const quiet = !n.enabled || inQuietHours()
      // 界面要刷新列表；该提醒的那几封也带过去，窗口里会弹一条提示
      const first = mails[0]
      // 新邮件的列表摘要：存进本地缓存（下次打开收件箱先显示的就是它），也随事件交给界面直接插进列表
      const fresh = incoming.filter((m) => m.summary && !gone.has(m.uid)).map((m) => m.summary as MessageSummary)
      // 取摘要超时或失败的新邮件：先用提醒里已有的发件人、主题、时间凑一条临时的，让它马上出现在列表里；
      // 过一会儿界面从服务器取回完整列表时会换成真的（只给界面，不写进本地缓存）
      const stand = incoming
        .filter((m) => !m.summary && !gone.has(m.uid))
        .map(
          (m): MessageSummary => ({
            category: m.category,
            accountId: account.id,
            folder: 'INBOX',
            uid: m.uid,
            seq: 1_000_000_000 + m.uid,
            subject: m.subject,
            from: [{ name: m.fromName, address: m.address }],
            to: [],
            date: m.date || new Date().toISOString(),
            seen: false,
            flagged: false,
            answered: false,
            hasAttachments: false,
            size: 0
          })
        )
      // 若规则执行期间 INBOX 发生 UIDVALIDITY 变更，不能把旧 UID 空间的摘要并入新缓存或推给界面
      const batchValidity = incoming[0]?.uidValidity
      const curValidity = getFolderUidValidity(account.id, 'INBOX')
      if (batchValidity && curValidity && batchValidity !== curValidity) {
        send('mail:changed', { accountId: account.id })
        return
      }
      if (fresh.length) {
        try {
          const cached = getCachedList(account.id, 'INBOX')
          if (cached && (!batchValidity || !cached.uidValidity || cached.uidValidity === batchValidity)) {
            const have = new Set(cached.messages.map((m) => m.uid))
            const add = fresh.filter((m) => !have.has(m.uid))
            if (add.length) putCachedList(account.id, 'INBOX', { ...cached, messages: [...add, ...cached.messages].slice(0, 100), total: cached.total + add.length })
          }
        } catch (err) {
          console.warn(`[新邮件] 更新本地缓存失败`, (err as Error).message)
        }
      }
      send('mail:new', {
        accountId: account.id,
        count: incoming.length,
        messages: [...fresh, ...stand],
        notify: quiet || !first ? undefined : { count: mails.length, uid: first.uid, from: n.showContent ? first.from : '', subject: n.showContent ? first.subject : '' }
      })
      if (quiet || !mails.length) {
        console.warn(`[通知] ${account.email} 的 ${incoming.length} 封新邮件没有提醒：${!n.enabled ? '通知开关是关的' : quiet ? '在免打扰时间内' : '已读、被规则静音或被屏蔽'}`)
        return
      }
      // 窗口没在前面时，让任务栏图标闪一下
      if (win && !win.isDestroyed() && win.isVisible() && !win.isFocused()) win.flashFrame(true)
      if (!Notification.isSupported()) {
        console.warn('[通知] 这台电脑不支持系统通知')
        return
      }
      const silent = !n.sound
      const options = !n.showContent
        ? { title: 'Bluebird Mail', body: `${account.email} 有 ${mails.length} 封新邮件`, silent }
        : mails.length === 1
          ? { title: mails[0].from, body: mails[0].subject, silent }
          : { title: `${account.email} 收到 ${mails.length} 封新邮件`, body: mails.map((m) => m.subject).slice(0, 3).join('\n'), silent }
      const only = mails.length === 1 ? mails[0].uid : undefined
      showNote(options, () => {
        showWindow()
        send('mail:open', { accountId: account.id, folder: 'INBOX', uid: only })
      })
    },
    () => send('mail:changed', { accountId: account.id }),
    (client, uids) => summarizeUids(client, account, 'INBOX', uids),
    (validity) => {
      handleFolderUidValidity(account.id, 'INBOX', validity)
    }
  )
}

// 一个个错开启动：七八个邮箱同时去建立监听连接，会和正在加载邮件列表的连接抢网络（尤其是经过代理的时候）
let watchTimers: NodeJS.Timeout[] = []
function watchAll(): void {
  for (const t of watchTimers) clearTimeout(t)
  watchTimers = getAccounts().map((a, i) =>
    setTimeout(() => {
      const fresh = getAccount(a.id)
      if (fresh) watch(fresh)
    }, i * 1500)
  )
}

// ---------------- 定时任务：稍后处理到点、定时发送 ----------------

const pushData = (): void => send('data:changed', getData())

/** 邮件的键是「账号|文件夹|UID」，文件夹名里可能也有竖线，所以从两头拆 */
function parseKey(key: string): { accountId: string; folder: string; uid: number } {
  const first = key.indexOf('|')
  const last = key.lastIndexOf('|')
  return { accountId: key.slice(0, first), folder: key.slice(first + 1, last), uid: Number(key.slice(last + 1)) }
}

const sending = new Set<string>()
// 已经发出去的邮件对应的草稿。界面保存草稿时是整份列表一起交过来的，万一它手里的列表还是旧的，不能把这些草稿又带回来
const sentDrafts = new Set<string>()

// 因为网络没通而没发出去时，隔多久再试（分钟）。试完这几次还不行才标记为失败
const RETRY_MINUTES = [1, 2, 5, 10, 20, 30]
// 晚了不超过这么久的，打开程序后直接补发；更久的先问用户
const MISSED_HOURS = 12

// 正在发的邮件，退出程序前要等它们发完
const inflight = new Map<string, Promise<void>>()
// 这次运行里点「发送」排进来的邮件（用户就在跟前）。不在这里面的是上次没来得及发、这次补发的
const liveUndo = new Set<string>()

/**
 * manual：用户手动点的「立即发送」，失败了直接报错，不排队重试。
 * unattended：用户不在跟前（上次留下的补发、退出程序时赶着发）——暂时连不上就留在队列里过会儿再试，而不是当场报失败
 */
function sendScheduled(item: ScheduledMail, manual = false, unattended = false): Promise<void> {
  const running = inflight.get(item.id)
  if (running) return running
  const job = doSendScheduled(item, manual, unattended).finally(() => inflight.delete(item.id))
  inflight.set(item.id, job)
  return job
}

async function doSendScheduled(item: ScheduledMail, manual: boolean, unattended: boolean): Promise<void> {
  if (sending.has(item.id)) return
  sending.add(item.id)
  const subject = item.message.subject || '（无主题）'
  // 服务器是不是已经收下了。收下以后不管再出什么岔子，都不能再当成「没发出去」
  let accepted = false
  const remove = (): void => {
    const d = getData()
    const patch: Partial<UserData> = { scheduled: d.scheduled.filter((s) => s.id !== item.id) }
    // 「撤销发送」的邮件发出去了，对应的草稿就没用了
    if (item.undo && item.draftId) {
      sentDrafts.add(item.draftId)
      if (d.drafts.some((x) => x.id === item.draftId)) patch.drafts = d.drafts.filter((x) => x.id !== item.draftId)
    }
    updateData(patch)
    // 上一版 state.json 的备份里还有这封信：万一以后主文件读不出来、退回去用备份，不能把它再发一遍
    if (item.undo) dropStateBackup()
  }
  const announce = (): void => {
    if (!item.undo) return
    const r = item.message.replyTo
    const done: SendDoneEvent = {
      id: item.id,
      ok: true,
      replyTo: r ? { accountId: r.accountId || item.message.accountId, folder: r.folder, uid: r.uid } : undefined
    }
    send('send:done', done)
  }
  try {
    const account = getAccount(item.message.accountId)
    if (!account) throw new Error('发件账号已被删除')
    // 服务器一收下就把它移出队列：后面存「已发送」可能要很久，这期间退出程序不能导致下次启动再发一遍
    await sendMessage(account, item.message, {
      onAccepted: () => {
        accepted = true
        // 先告诉界面「已发送」，不用等存「已发送」文件夹
        announce()
        remove()
        pushData()
      }
    })
    if (!accepted) {
      accepted = true
      announce()
    }
    remove()
    if (!item.undo) showNote({ title: '定时邮件已发送', body: subject, silent: true })
  } catch (err) {
    const error = (err as Error).message
    if (accepted) {
      // 信已经发出去了，只是收尾（多半是写本机的记录）出了问题
      console.warn('邮件已发出，但收尾时出错', error)
      return
    }
    const tries = item.tries ?? 0
    const retryable =
      !manual && (!item.undo || unattended) && (err as { retryable?: boolean }).retryable === true && tries < RETRY_MINUTES.length
    if (retryable) {
      // 多半是刚开机、刚唤醒，网络或代理还没准备好：过一会儿自动再试
      const retryAt = Date.now() + RETRY_MINUTES[tries] * 60 * 1000
      updateData({ scheduled: getData().scheduled.map((s) => (s.id === item.id ? { ...s, tries: tries + 1, retryAt } : s)) })
      console.warn(`邮件暂时没发出去，${RETRY_MINUTES[tries]} 分钟后重试：${error}`)
    } else if (item.undo) {
      // 刚点「发送」的邮件没发出去：不留在定时队列里，内容还在草稿里，让用户改了再发
      updateData({ scheduled: getData().scheduled.filter((s) => s.id !== item.id) })
      dropStateBackup()
      const done: SendDoneEvent = { id: item.id, ok: false, error, draftId: item.draftId }
      send('send:done', done)
      if (!win || win.isDestroyed() || !win.isVisible() || !win.isFocused()) {
        showNote({ title: '邮件没有发出去', body: `${subject}\n${error}\n内容还在草稿里` }, () => showWindow())
      }
    } else {
      updateData({ scheduled: getData().scheduled.map((s) => (s.id === item.id ? { ...s, error, held: undefined, retryAt: undefined } : s)) })
      showNote({ title: '定时邮件发送失败', body: `${subject}\n${error}` }, () => showWindow())
    }
  } finally {
    sending.delete(item.id)
    liveUndo.delete(item.id)
    pushData()
  }
}

function tick(): void {
  const now = Date.now()
  const d = getData()

  // 推迟的邮件到点了：放回收件箱、标为未读、弹提醒
  const due = Object.entries(d.snoozed).filter(([, s]) => s.until <= now)
  if (due.length) {
    const rest = { ...d.snoozed }
    for (const [key] of due) delete rest[key]
    updateData({ snoozed: rest })
    pushData()
    for (const [key, info] of due) {
      const ref = parseKey(key)
      const account = getAccount(ref.accountId)
      if (!account) continue
      // 一个会话一起推迟的：只提醒最新的那一封，其余的悄悄回到列表里
      if (info.quiet) {
        send('mail:changed', { accountId: ref.accountId })
        continue
      }
      const unread = (): Promise<void> => setFlag(account, ref.folder, ref.uid, 'seen', false)
      unread()
        // 刚开机、刚唤醒时网络可能还没好：一分钟后再试一次
        .catch(() => new Promise<void>((resolve) => setTimeout(resolve, 60000)).then(unread))
        .catch((err) => console.warn('稍后处理到点，但没能把邮件标为未读', (err as Error).message))
        .finally(() => send('mail:changed', { accountId: ref.accountId }))
      if (getSettings().notify.enabled) {
        showNote({ title: `提醒：${info.from}`, body: info.subject || '（无主题）', silent: !getSettings().notify.sound }, () => {
          showWindow()
          send('mail:open', { accountId: ref.accountId, folder: ref.folder, uid: ref.uid })
        })
      }
    }
  }

  // 定时发送：到点的发出去。网络问题会自动重试几次；其他失败等用户处理
  const missed: ScheduledMail[] = []
  for (const item of d.scheduled) {
    if (item.sendAt > now || item.error || (item.retryAt ?? 0) > now || sending.has(item.id)) continue
    // 点了「发送」、还没来得及发就退出了程序的邮件：用户本来就是要立刻发的，不管隔了多久都补发
    if (item.undo) {
      void sendScheduled(item, false, !liveUndo.has(item.id))
      continue
    }
    // 程序没开或电脑睡着，错过了很久：不自作主张补发，等用户决定（按最后一次打算发送的时间算，重试过的也一样）
    if (now - Math.max(item.sendAt, item.retryAt ?? 0) > MISSED_HOURS * 3600 * 1000) missed.push(item)
    else void sendScheduled(item)
  }
  if (missed.length) {
    const ids = new Set(missed.map((m) => m.id))
    const error = `已经过了计划时间 ${MISSED_HOURS} 个多小时（当时 Bluebird Mail 没有运行），没有自动发出。`
    updateData({ scheduled: getData().scheduled.map((s) => (ids.has(s.id) ? { ...s, error, held: true } : s)) })
    pushData()
    showNote(
      { title: '有定时邮件错过了发送时间', body: missed.map((m) => m.message.subject || '（无主题）').slice(0, 3).join('\n') },
      () => showWindow()
    )
  }
}

// ---------------- 让设置生效 ----------------

function applySettings(): void {
  const g = getSettings().general
  nativeTheme.themeSource = g.theme

  if (g.closeToTray && !tray) {
    tray = new Tray(appIcon().resize({ width: 16, height: 16 }))
    tray.setToolTip('Bluebird Mail')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开 Bluebird Mail', click: () => showWindow() },
        {
          label: '写邮件',
          click: () => {
            showWindow()
            send('compose:new', null)
          }
        },
        { type: 'separator' },
        {
          label: '退出',
          click: () => {
            quitting = true
            app.quit()
          }
        }
      ])
    )
    tray.on('click', () => showWindow())
  } else if (!g.closeToTray && tray) {
    tray.destroy()
    tray = null
  }

  // 开发模式下登记开机启动会把 electron.exe 本身加进去，所以只对安装版生效
  if (app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: g.launchAtLogin })
  }
}

// ---------------- IPC ----------------

function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R> | R): void {
  ipcMain.handle(channel, async (_e, ...args): Promise<Result<R>> => {
    const started = Date.now()
    try {
      return { ok: true, data: await fn(...(args as A)) }
    } catch (err) {
      console.error(`[${channel}]`, err)
      return { ok: false, error: (err as Error)?.message || String(err) }
    } finally {
      // 哪一步慢了记到日志里，以后查「为什么卡」有据可依（只记是哪种操作和用时，不记内容）
      const ms = Date.now() - started
      // 打开邮件是用户直接等着的，1.2 秒就记；其余的 3 秒才记
      if (ms > (channel === 'mail:get' ? 1200 : 3000)) console.warn(`[慢] ${channel} 用了 ${(ms / 1000).toFixed(1)} 秒`)
    }
  })
}

// 内网、本机这类地址段：邮件里给的网址指向这些地方的话不替用户访问
const PRIVATE_NETS = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as [string, number][]) {
  PRIVATE_NETS.addSubnet(net, bits, 'ipv4')
}
for (const [net, bits] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['::ffff:0:0:0', 96],
  ['2001:db8::', 32]
] as [string, number][]) {
  PRIVATE_NETS.addSubnet(net, bits, 'ipv6')
}

function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '')
  const family = isIP(ip)
  if (family === 4) return PRIVATE_NETS.check(ip, 'ipv4')
  if (family !== 6) return false
  // 「::ffff:1.2.3.4」这种写法其实是 IPv4 地址
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return PRIVATE_NETS.check(mapped[1], 'ipv4')
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip)
  if (hex) {
    const a = parseInt(hex[1], 16)
    const b = parseInt(hex[2], 16)
    return PRIVATE_NETS.check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, 'ipv4')
  }
  return PRIVATE_NETS.check(ip, 'ipv6')
}

/** 退订网址能不能替用户访问：必须是公网上的正常域名，解析出来的地址也不能是内网或本机（解析失败或超时一律拒绝） */
async function isSafePublicHost(hostname: string): Promise<boolean> {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  const bare = host.replace(/^\[|\]$/g, '')
  if (!bare) return false
  if (isIP(bare)) return !isPrivateAddress(bare)
  // 必须是合法公网域名格式（排除无点主机名、纯数字伪 IP 与保留/内网专用后缀）
  if (
    host.length > 253 ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ||
    /(^|\.)(localhost|local|localdomain|internal|lan|home|corp|intranet|home\.arpa|arpa|invalid|test|example|onion|alt|private)$/.test(host)
  ) {
    return false
  }
  const tld = host.slice(host.lastIndexOf('.') + 1)
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const found = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), 5000)
      })
    ])
    return found.length > 0 && found.every((a) => !isPrivateAddress(a.address))
  } catch {
    // 严格失败关闭：解析失败或超时绝不放行，防止借代理侧内网 DNS 触发 SSRF
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 交给界面之前：去掉只给主进程用的退订地址，补上「是不是陌生发件人」 */
function forReader(account: Account, detail: MessageDetail): MessageDetail {
  const { unsubscribeInfo: _info, inviteIcs: _ics, ...rest } = detail
  const sender = (detail.from[0]?.address || '').toLowerCase()
  const d = getData()
  const mine = getAccounts().some((a) => a.email.toLowerCase() === sender)
  const newSender =
    !!sender &&
    !mine &&
    // 订阅邮件有退订按钮就够了；机器发的通知也不用问
    !detail.unsubscribe &&
    !/(^|[-_.+])(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|mailer(-daemon)?|postmaster|bounces?)([-_.+]|@)/i.test(sender) &&
    !d.priority.includes(sender) &&
    !d.blocked.includes(sender) &&
    !(d.accepted || []).includes(sender) &&
    !isKnownSender(sender)
  void account
  // 退订会联系谁：给界面一个只用来显示的说明（邮箱地址，或者网址的域名），让用户确认前看得到
  let unsubscribeTarget: string | undefined
  if (_info) {
    try {
      if (detail.unsubscribe === 'mail' && _info.mailto) unsubscribeTarget = decodeURIComponent(_info.mailto.replace(/^mailto:/i, '').split('?')[0]).slice(0, 120)
      else if (_info.url) unsubscribeTarget = new URL(_info.url).hostname
    } catch {
      // 地址写得不规范就不显示
    }
  }
  return { ...rest, newSender, unsubscribeTarget }
}

function need(accountId: string): Account {
  if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('账号参数无效')
  const a = getAccount(accountId)
  if (!a) throw new Error('账号不存在')
  return a
}

function needFolder(folder: unknown): string {
  if (typeof folder !== 'string' || !folder.trim() || folder.length > 512 || /[\0\r\n]/.test(folder)) {
    throw new Error('文件夹路径无效')
  }
  return folder
}

function needUid(uid: unknown): number {
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error('邮件编号无效')
  }
  return uid
}

function needUids(uids: unknown): number | number[] {
  if (typeof uids === 'number') return needUid(uids)
  if (!Array.isArray(uids) || uids.length > 5000) throw new Error('邮件编号列表无效')
  for (const u of uids) needUid(u)
  return uids as number[]
}

function needIndex(index: unknown): number {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 10000) {
    throw new Error('附件序号无效')
  }
  return index
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(makeError()), ms)
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// 双击就能执行代码、含宏、加载脚本或能绕过系统安全提示的文件类型：不直接打开，只允许另存
const DANGEROUS_EXT = new Set(
  (
    '.exe .bat .cmd .com .scr .pif .js .jse .vbs .vbe .vb .vbp .wsf .wsh .ws .wsc .sct .ps1 .ps2 .psc1 .psm1 .ps1xml .msh .msh1 .msh2 .mshxml .msh1xml .msh2xml ' +
    '.msi .msp .msc .lnk .hta .jar .jnlp .reg .cpl .ocx .dll .sys .drv .efi ' +
    '.chm .url .scf .inf .gadget .application .appref-ms .appx .msix .appinstaller .iso .img .vhd .vhdx .wim .cab .xll ' +
    '.settingcontent-ms .library-ms .search-ms .searchconnector-ms .diagcab .rdp .iqy .slk ' +
    '.html .htm .xhtml .svg .mht .mhtml .docm .xlsm .pptm .dotm .xltm .xlam .ppam .sldm .vsmacros .py .pyw .sh .rb .pl'
  ).split(' ')
)

/**
 * 给从邮件里存下来的文件打上「来自互联网」的标记（和浏览器下载的文件一样），
 * 这样 Office 会用受保护视图打开，Windows 运行它之前也会先提醒
 */
async function markFromInternet(file: string): Promise<void> {
  if (process.platform !== 'win32') return
  await writeFile(file + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => undefined)
}

// 可以直接在界面里看的图片（类型按扩展名定，不信邮件里自己写的）
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}
const TEXT_EXT = new Set(['.txt', '.log', '.csv', '.md', '.json', '.xml', '.ini', '.yml', '.yaml'])

let pdfSes: ReturnType<typeof session.fromPartition> | null = null
/** 看 PDF 的窗口用单独的一套网络环境：只许读本机的这个文件，任何联网请求都拦掉（PDF 自己也不能往外发东西） */
function pdfSession(): ReturnType<typeof session.fromPartition> {
  if (!pdfSes) {
    pdfSes = session.fromPartition('bluebird-pdf-viewer')
    pdfSes.webRequest.onBeforeRequest((details, done) => {
      done({ cancel: /^(https?|wss?|ftp):/i.test(details.url) })
    })
  }
  return pdfSes
}

// 打印 / 存 PDF 窗口使用的隔离 Session：按当前临时 mail.html 精确白名单限制 file:// 访问，
// 未允许远程图片时拦截一切联网请求，避免打印窗口共享默认 Cookie 或借 file:// 泄露本地文件
const allowedPrintUrls = new Set<string>()
let printSesBlock: ReturnType<typeof session.fromPartition> | null = null
let printSesRemote: ReturnType<typeof session.fromPartition> | null = null
function printSession(allowRemote: boolean): ReturnType<typeof session.fromPartition> {
  if (allowRemote) {
    if (!printSesRemote) {
      printSesRemote = session.fromPartition('bluebird-print-remote', { cache: false })
      printSesRemote.webRequest.onBeforeRequest((details, done) => {
        const u = details.url
        if (/^(data:|about:)/i.test(u) || /^https?:\/\//i.test(u)) return done({ cancel: false })
        if (/^file:\/\//i.test(u) && allowedPrintUrls.has(u.toLowerCase().split(/[?#]/)[0])) return done({ cancel: false })
        done({ cancel: true })
      })
    }
    return printSesRemote
  }
  if (!printSesBlock) {
    printSesBlock = session.fromPartition('bluebird-print-block', { cache: false })
    printSesBlock.webRequest.onBeforeRequest((details, done) => {
      const u = details.url
      if (/^(data:|about:)/i.test(u)) return done({ cancel: false })
      if (/^file:\/\//i.test(u) && allowedPrintUrls.has(u.toLowerCase().split(/[?#]/)[0])) return done({ cancel: false })
      done({ cancel: true })
    })
  }
  return printSesBlock
}

const WIN_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])([ .]|$)/i

function safeFilename(name: string): string {
  let clean = (name || '附件').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '')
  if (!clean || clean === '.' || clean === '..') clean = '附件'
  if (clean.length > 180) {
    // 截断超长文件名时保留扩展名，避免把 .exe 等后缀截断导致类型判断失效
    const ext = extname(clean).slice(0, 24)
    const stem = clean.slice(0, Math.max(1, 180 - ext.length)).replace(/[. ]+$/, '') || '附件'
    clean = stem + ext
  }
  // 在截断和去尾随空格之后再检查保留设备名，防止「con<180空格>.txt」截断后绕过
  if (WIN_RESERVED_NAME.test(clean)) {
    const ext = extname(clean).slice(0, 24)
    const stem = clean.slice(0, clean.length - ext.length)
    clean = ('_' + stem).slice(0, Math.max(2, 180 - ext.length)) + ext
  }
  return clean
}

function registerIpc(): void {
  const info = (): AppInfo => ({ version: app.getVersion(), dataDir: dataDir(), packaged: app.isPackaged })

  handle('app:state', () => ({
    accounts: getAccounts(),
    settings: getPublicSettings(),
    presets: listPresets(),
    info: info(),
    data: getData(),
    // 上次缓存的文件夹列表，界面可以立刻显示出来
    folders: Object.fromEntries(getAccounts().map((a) => [a.id, getCachedFolders(a.id) ?? null]))
  }))

  // 界面只能改这几项；定时发送队列由主进程自己管理
  handle('data:update', (patch: Partial<UserData>) => {
    const allowed: Partial<UserData> = {}
    if (patch.pinned) allowed.pinned = patch.pinned
    if (patch.snoozed) allowed.snoozed = patch.snoozed
    if (patch.priority) allowed.priority = patch.priority
    if (patch.blocked) allowed.blocked = patch.blocked
    if (patch.templates) allowed.templates = patch.templates
    if (patch.quickReplies) allowed.quickReplies = patch.quickReplies
    if (patch.drafts) {
      allowed.drafts = patch.drafts
        .filter((x) => !sentDrafts.has(x.id))
        .map((d) => ({
          ...d,
          // 草稿里的本地路径附件必须经过授权，避免渲染进程通过保存草稿洗白未授权路径
          attachments: Array.isArray(d.attachments) ? d.attachments.filter((a) => !a.path || isAuthorizedAttachment(a.path)) : []
        }))
    }
    if (patch.accepted) allowed.accepted = patch.accepted
    if (patch.rules) allowed.rules = cleanRules(patch.rules)
    return updateData(allowed)
  })

  // 对收件箱里现有的邮件运行一次规则（只看最新的一页）
  handle('rules:run', async () => {
    let handled = 0
    for (const a of getAccounts()) {
      try {
        handled += await runOnInbox(a)
      } catch (err) {
        console.warn(`[规则 ${a.email}] 运行失败：`, (err as Error).message)
      }
    }
    return handled
  })

  handle('schedule:add', (message: OutgoingMessage, sendAt: number) => {
    need(message.accountId)
    if (typeof sendAt !== 'number' || !Number.isFinite(sendAt) || sendAt <= 0) throw new Error('定时发送的时间无效')
    if (!message.to.trim() && !message.cc.trim() && !message.bcc.trim()) throw new Error('请至少填写一个收件人')
    assertAttachmentsAuthorized(message.attachments)
    return updateData({ scheduled: [...getData().scheduled, { id: randomUUID(), sendAt, message }] })
  })
  // 撤销发送：点「发送」后先等几秒再真正发出。放进和定时发送同一个队列里，这样即使这几秒里退出了程序，下次打开也会补发
  handle('send:later', (message: OutgoingMessage, seconds: number, draftId?: string) => {
    need(message.accountId)
    if (!message.to.trim() && !message.cc.trim() && !message.bcc.trim()) throw new Error('请至少填写一个收件人')
    assertAttachmentsAuthorized(message.attachments)
    const wait = Math.min(60, Math.max(1, Math.round(Number(seconds) || 5))) * 1000
    const item: ScheduledMail = {
      id: randomUUID(),
      sendAt: Date.now() + wait,
      message,
      undo: true,
      draftId: typeof draftId === 'string' ? draftId : undefined
    }
    liveUndo.add(item.id)
    // 趁撤销倒计时这几秒，先把到发信服务器的连接建好
    const sender = getAccount(message.accountId)
    if (sender) warmSmtp(sender)
    const data = updateData({ scheduled: [...getData().scheduled, item] })
    setTimeout(() => {
      const current = getData().scheduled.find((s) => s.id === item.id)
      if (current) void sendScheduled(current)
    }, wait)
    return { id: item.id, data }
  })
  handle('send:undo', (id: string) => {
    if (sending.has(id)) throw new Error('来不及了，这封邮件已经在发送')
    const target = getData().scheduled.find((s) => s.id === id)
    if (!target) throw new Error('来不及了，这封邮件已经发出去了')
    liveUndo.delete(id)
    const remaining = getData().scheduled.filter((s) => s.id !== id)
    const data = updateData({ scheduled: remaining })
    // 撤销发送且该账号没有其他即将发出的邮件时，立即释放预热的 SMTP 连接
    if (!remaining.some((s) => s.message.accountId === target.message.accountId && s.sendAt - Date.now() < 60000)) {
      dropWarm(target.message.accountId)
    }
    // 上一版 state.json 的备份里还留着这封信，删掉它：撤销了的信绝不能因为读了旧备份又被发出去
    dropStateBackup()
    return data
  })
  handle('schedule:cancel', (id: string) => {
    if (sending.has(id)) throw new Error('这封邮件正在发送中，来不及取消了')
    updateData({ scheduled: getData().scheduled.filter((s) => s.id !== id) })
  })
  handle('schedule:sendNow', async (id: string) => {
    const item = getData().scheduled.find((s) => s.id === id)
    if (!item) throw new Error('这封定时邮件已经不在队列里了')
    if (sending.has(id)) throw new Error('这封邮件正在发送中，请稍候')
    updateData({ scheduled: getData().scheduled.map((s) => (s.id === id ? { ...s, error: undefined, held: undefined, retryAt: undefined, tries: 0 } : s)) })
    await sendScheduled({ ...item, error: undefined }, true)
    const failed = getData().scheduled.find((s) => s.id === id)
    if (failed?.error) throw new Error(failed.error)
    return getData()
  })
  handle('mail:unseen', (accountId: string, folder: string, skip: number[]) => {
    const cleanSkip = (Array.isArray(skip) ? skip : []).filter((u) => Number.isSafeInteger(u) && u > 0).slice(0, 5000)
    return listUnseen(need(accountId), needFolder(folder), cleanSkip)
  })
  handle('mail:listByUids', (accountId: string, folder: string, uids: number[]) => {
    if (!Array.isArray(uids) || uids.length > 5000) throw new Error('邮件编号列表无效')
    for (const u of uids) needUid(u)
    return listByUids(need(accountId), needFolder(folder), uids)
  })


  handle('settings:defaults', () => defaultSettingsCopy())
  handle('settings:save', (settings: Settings) => {
    const before = JSON.stringify(getSettings().proxy)
    const draftsBefore = getSettings().compose.syncDrafts
    saveSettings(settings)
    applySettings()
    // 打开或关掉了「草稿同步到服务器」：马上补传或删掉服务器上的那份
    if (getSettings().compose.syncDrafts !== draftsBefore) scheduleDraftSync(1000)
    // 只有代理变了才需要重新建立连接
    if (JSON.stringify(getSettings().proxy) !== before) {
      dropAllWarm()
      for (const a of getAccounts()) dropClient(a.id)
      watchAll()
    }
    return getPublicSettings()
  })

  // 主屏背景图：选好的图片缩小后存到数据文件夹，界面用 data URL 显示
  const homeImageFile = (): string => join(dataDir(), 'home-background.jpg')
  const readHomeImage = (): string | null =>
    existsSync(homeImageFile()) ? 'data:image/jpeg;base64,' + readFileSync(homeImageFile()).toString('base64') : null

  handle('home:image', () => readHomeImage())
  handle('home:pick', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: '选择主屏背景图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png'] }]
    })
    if (res.canceled || !res.filePaths[0]) return null
    let img = nativeImage.createFromPath(res.filePaths[0])
    if (img.isEmpty()) throw new Error('这张图片打不开，请换一张 JPG 或 PNG 图片')
    // 太大的照片缩到 2560 像素宽，够清晰又不占地方
    if (img.getSize().width > 2560) img = img.resize({ width: 2560, quality: 'best' })
    writeFileSync(homeImageFile(), img.toJPEG(88))
    return readHomeImage()
  })
  handle('home:clear', () => {
    if (existsSync(homeImageFile())) unlinkSync(homeImageFile())
    return true
  })

  handle('window:controls', (light: boolean) => {
    lightSymbols = !!light
    win?.setTitleBarOverlay(titleBarColors())
    return true
  })

  handle('proxy:test', (proxy: ProxySettings) => testProxy(proxy))
  handle('proxy:detect', () => detectProxy())
  handle('proxy:alive', (proxy: ProxySettings) => proxyAlive(proxy))

  // 任务栏图标右下角的未读数小红点（Windows）；托盘提示里也写上
  handle('app:badge', (dataUrl: string, count: number) => {
    const n = Math.max(0, Math.floor(Number(count) || 0))
    if (win && !win.isDestroyed()) {
      const img = n && typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png;base64,') ? nativeImage.createFromDataURL(dataUrl) : null
      win.setOverlayIcon(img, n ? `${n} 封未读` : '')
    }
    tray?.setToolTip(n ? `Bluebird Mail · ${n} 封未读` : 'Bluebird Mail')
    return true
  })
  // 导出诊断信息：不含密码、令牌、密钥，存成一个文本文件，存好后在文件夹里选中它
  handle('app:exportDiagnostics', async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    const res = await dialog.showSaveDialog(win!, {
      title: '导出诊断信息',
      defaultPath: join(app.getPath('desktop'), `青鸟邮诊断-${stamp}.txt`),
      filters: [{ name: '文本文件', extensions: ['txt'] }]
    })
    if (res.canceled || !res.filePath) return false
    await writeFile(res.filePath, buildDiagnostics(), 'utf8')
    shell.showItemInFolder(res.filePath)
    return true
  })
  handle('app:openDataDir', async () => {
    const err = await shell.openPath(dataDir())
    if (err) throw new Error(err)
    return true
  })

  handle('accounts:detect', (email: string) => detect(email))

  handle('accounts:addPassword', async (input: NewAccountInput) => {
    const account = await addPasswordAccount(input)
    watch(account)
    return account
  })

  handle('accounts:addOAuth', async (provider: OAuthProvider, name?: string) => {
    const account = await addOAuthAccount(provider, name)
    watch(account)
    return account
  })

  handle('accounts:cancelOAuth', () => cancelOAuth())

  // 同一封邮件并发打开时复用同一条在飞拉取（按 accountId|folder|uidValidity|uid 隔离），避免重复下载与 UIDVALIDITY 串信
  const inflightGet = new Map<string, { promise: Promise<MessageDetail>; markedSeen: boolean }>()
  const clearInflightGet = (accountId?: string): void => {
    if (!accountId) {
      inflightGet.clear()
      return
    }
    const prefix = `${accountId}|`
    for (const k of [...inflightGet.keys()]) {
      if (k.startsWith(prefix)) inflightGet.delete(k)
    }
  }

  handle('accounts:reauth', async (id: string) => {
    dropWarm(id)
    const account = await reauthAccount(id)
    dropWarm(id)
    watch(account)
    return account
  })

  handle('accounts:update', async (id: string, patch: AccountPatch) => {
    dropWarm(id)
    const account = await updateAccount(id, patch)
    dropWarm(id)
    watch(account)
    return account
  })

  handle('accounts:remove', (id: string) => {
    dropWarm(id)
    clearInflightGet(id)
    stopWatcher(id)
    removeAccount(id)
    forgetAccountData(id)
    clearCache(id)
    pushData()
    return true
  })

  handle('mail:folders', async (accountId: string) => {
    const folders = await listFolders(need(accountId), 'bg')
    putCachedFolders(accountId, folders)
    return folders
  })
  handle('mail:list', async (accountId: string, folder: string, before?: number) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const b = before === undefined || before === null ? undefined : needUid(before)
    // 刷新第一页时把上次存的那一页交给它：只补取变了的，不用整页重取
    const page = applyPendingSeen(account.id, f, await listMessages(account, f, b, 'main', b ? null : getCachedList(account.id, f)))
    // 只缓存最新的一页，下次打开时先显示它
    if (!b) putCachedList(account.id, f, page)
    return page
  })
  // 手动点刷新：把这几个邮箱的连接断开重连，服务器那边改了设置（比如 163 的「收取全部邮件」）才会生效
  handle('mail:reconnect', (ids: string[]) => {
    for (const id of Array.isArray(ids) ? ids : []) dropClient(String(id))
  })
  handle('cache:list', (accountId: string, folder: string) => {
    const f = needFolder(folder)
    const c = getCachedList(accountId, f)
    return c ? applyPendingSeen(accountId, f, c) : null
  })
  handle('cache:info', () => cacheSize())
  handle('cache:clear', () => {
    clearInflightGet()
    resetMemoryCaches()
    clearCache()
    return cacheSize()
  })
  handle('mail:search', (accountId: string, folder: string, q: string) => searchMessages(need(accountId), needFolder(folder), String(q || '')))
  // 本机缓存里先搜一遍（不连服务器，马上有结果）
  handle('cache:search', (accountId: string, folder: string, q: string) => {
    need(accountId)
    const f = String(folder || '')
    const hits = searchCached(accountId, f, String(q || ''))
    // 按文件夹把「已读但还没告诉服务器」的补上
    const byFolder = new Map<string, typeof hits>()
    for (const m of hits) byFolder.set(m.folder, [...(byFolder.get(m.folder) ?? []), m])
    return [...byFolder.entries()].flatMap(([path, messages]) => applyPendingSeen(accountId, path, { messages }).messages)
  })
  handle('mail:previews', (accountId: string, folder: string, uids: number[]) => {
    const list = (Array.isArray(uids) ? uids : []).filter((u) => Number.isSafeInteger(u) && u > 0).slice(0, 200)
    return getPreviews(need(accountId), needFolder(folder), list)
  })
  handle('mail:get', async (accountId: string, folder: string, uid: number, markSeen?: boolean) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const wantSeen = markSeen !== false
    // 读过的邮件正文不会变，直接用缓存；已读标记在后台补上
    const cached = getCachedDetail(account.id, f, u)
    // 旧版本存下来的缓存里没有退订信息，遇到就重新取一次
    if (cached && cached.v === DETAIL_VERSION) {
      if (wantSeen) markSeenSoon(account, f, u, cached.uidValidity)
      return forReader(account, cached)
    }

    const startValidity = getFolderUidValidity(account.id, f) || ''
    const key = `${account.id}|${f}|${startValidity}|${u}`
    const existing = inflightGet.get(key)
    if (existing) {
      try {
        const detail = await existing.promise
        if (!getAccount(account.id)) throw new Error('账号不存在')
        const curValidity = getFolderUidValidity(account.id, f)
        if (curValidity && detail.uidValidity && curValidity !== detail.uidValidity) {
          throw new Error('该文件夹的邮件索引已更新，请刷新列表后重新打开')
        }
        if (wantSeen && !existing.markedSeen) markSeenSoon(account, f, u, detail.uidValidity)
        return forReader(account, detail)
      } catch (err) {
        if (cached) return forReader(account, cached)
        throw err
      }
    }

    const fetchWithRecovery = async (): Promise<MessageDetail> => {
      const slowError = (): Error => Object.assign(new Error('连接服务器超时'), { slow: true })
      const firstPromise = getMessage(account, f, u, wantSeen)
      // 防止超时分支抛弃 firstPromise 时触发未处理拒绝
      void firstPromise.catch(() => undefined)
      try {
        return await raceWithTimeout(firstPromise, 15000, slowError)
      } catch (first) {
        if (!(first as { slow?: boolean }).slow) throw first
        if (isConnecting(account.id, 'main')) {
          // 前台 main 连接还在排队或握手：复用同一条正在进行的请求继续等待，绝不发起重复拉取
          console.warn(`[打开邮件] ${account.email} 15 秒还在等连接，继续等待当前请求`)
          return await raceWithTimeout(firstPromise, 60000, slowError)
        }
        console.warn(`[打开邮件] ${account.email} 15 秒没有回应，断开重连后再试一次`)
        dropClient(account.id, undefined, true)
        const retryPromise = getMessage(account, f, u, wantSeen)
        void retryPromise.catch(() => undefined)
        return await raceWithTimeout(retryPromise, 40000, slowError)
      }
    }

    const run = fetchWithRecovery()
      .then((detail) => {
        if (!getAccount(account.id)) throw new Error('账号不存在')
        const curValidity = getFolderUidValidity(account.id, f)
        if (curValidity && detail.uidValidity && curValidity !== detail.uidValidity) {
          throw new Error('该文件夹的邮件索引已更新，请刷新列表后重新打开')
        }
        putCachedDetail(detail)
        return detail
      })
      .finally(() => {
        if (inflightGet.get(key)?.promise === run) inflightGet.delete(key)
      })
    inflightGet.set(key, { promise: run, markedSeen: wantSeen })

    try {
      return forReader(account, await run)
    } catch (err) {
      // 没连上服务器：旧缓存虽然没有退订信息，正文还是能看的
      if (cached && getAccount(account.id)) return forReader(account, cached)
      throw err
    }
  })
  // 提前把马上可能要看的邮件取回来存好（鼠标停在上面、J/K 翻信时的前后几封）。不改已读状态，走后台连接，出错不吭声
  const prefetching = new Set<string>()
  handle('mail:prefetch', async (accountId: string, folder: string, uids: number[]) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const list = (Array.isArray(uids) ? uids : []).filter((u) => Number.isSafeInteger(u) && u > 0).slice(0, 6)
    for (const uid of list) {
      const key = `${account.id}|${f}|${uid}`
      const inflightKey = `${account.id}|${f}|${getFolderUidValidity(account.id, f) || ''}|${uid}`
      if (prefetching.has(key) || inflightGet.has(inflightKey)) continue
      const cached = getCachedDetail(account.id, f, uid)
      if (cached && cached.v === DETAIL_VERSION) continue
      prefetching.add(key)
      try {
        const detail = await getMessage(account, f, uid, false, { lane: 'bg', maxSize: PREFETCH_MAX_BYTES })
        putCachedDetail(detail)
      } catch {
        // 取不到就算了，真点开的时候会再取一次并报告错误
      } finally {
        prefetching.delete(key)
      }
    }
    return true
  })
  handle('mail:searchAll', (accountId: string, q: string) => searchEverywhere(need(accountId), String(q || '')))
  handle('contacts:search', (q: string) => searchContacts(String(q || '')))
  handle('contacts:list', () => listContacts())
  handle('contacts:remove', (address: string) => removeContact(String(address || '')))
  handle('contacts:scan', async () => {
    let seen = 0
    for (const a of getAccounts()) seen += await scanContacts(a).catch(() => 0)
    return { scanned: seen, total: listContacts().length }
  })

  // 退订：地址以邮件头里写的为准（重新从邮件里读，不用界面传来的），按能做到的最省事的方式来
  handle('mail:unsubscribe', async (accountId: string, folder: string, uid: number) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const uId = needUid(uid)
    const cached = getCachedDetail(account.id, f, uId)
    const detail = cached && cached.v === DETAIL_VERSION ? cached : await getMessage(account, f, uId, false)
    const info = detail.unsubscribeInfo
    if (!info) throw new Error('这封邮件没有提供退订方式')
    if (info.oneClick && info.url) {
      const u = new URL(info.url)
      if (
        u.protocol !== 'https:' ||
        (u.port !== '' && u.port !== '443') ||
        u.username ||
        u.password ||
        !(await isSafePublicHost(u.hostname))
      ) {
        throw new Error('这封邮件给的退订地址不正常，没有替你访问')
      }
      let res: Response
      try {
        res = await httpFetch(info.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
          // 不跟着跳转走（跳转可以把请求引到别的地方去），也不带任何登录信息
          redirect: 'error',
          credentials: 'omit',
          useProxy: account.useProxy,
          timeoutMs: 20000
        })
      } catch (err) {
        throw new Error(`没能连上对方的退订服务：${(err as Error).message || '请求失败'}`)
      }
      void res.body?.cancel().catch(() => undefined)
      if (!res.ok) throw new Error(`对方的退订服务没有接受这次请求（${res.status}）`)
      return 'done' as const
    }
    if (info.mailto) {
      const m = /^mailto:([^?]+)(?:\?(.*))?$/i.exec(info.mailto)
      const to = m ? decodeURIComponent(m[1]) : ''
      if (!/^[^@\s,;]+@[^@\s,;]+$/.test(to)) throw new Error('这封邮件给的退订地址不正常')
      const params = new URLSearchParams(m?.[2] || '')
      // 主题和正文按对方要求的写（有的退订系统靠里面的编号认人），但只留普通文字：去掉换行等控制字符，长度也有限
      const clean = (text: string | null, max: number, keepLines: boolean): string =>
        (text || '')
          .replace(keepLines ? /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]+/g : /[\x00-\x1f\x7f]+/g, ' ')
          .trim()
          .slice(0, max)
      const subject = clean(params.get('subject'), 150, false) || 'unsubscribe'
      const body = clean(params.get('body'), 500, true) || 'unsubscribe'
      await sendMessage(account, { accountId, to, cc: '', bcc: '', subject, html: '', text: body, attachments: [] }, { skipContacts: true })
      return 'mailed' as const
    }
    if (info.url && /^https?:\/\//i.test(info.url)) {
      await shell.openExternal(info.url)
      return 'opened' as const
    }
    throw new Error('这封邮件没有提供可用的退订方式')
  })
  // 日历邀请：回复「接受 / 待定 / 拒绝」。邀请内容以邮件原文为准（重新读，不用界面传来的），回复只发给邀请里写的组织者
  const inviteDetail = async (accountId: string, folder: string, uid: number): Promise<{ account: Account; detail: MessageDetail }> => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const cached = getCachedDetail(account.id, f, u)
    const detail = cached && cached.v === DETAIL_VERSION ? cached : await getMessage(account, f, u, false)
    return { account, detail }
  }
  handle('invite:respond', async (accountId: string, folder: string, uid: number, answer: string) => {
    if (answer !== 'accepted' && answer !== 'tentative' && answer !== 'declined') throw new Error('不认识的回复方式')
    const { account, detail } = await inviteDetail(accountId, folder, uid)
    const parsed = detail.inviteIcs ? parseInvite(detail.inviteIcs) : undefined
    if (!parsed || parsed.invite.method !== 'REQUEST' || parsed.invite.cancelled) throw new Error('这封邮件不是可以回复的邀请')
    const organizer = parsed.invite.organizer
    if (!organizer) throw new Error('这个邀请没有写明组织者，没法回复')
    // 回复里写的必须是邀请上列着的那个地址，组织者的日历才认：先找这个邮箱自己，再找自己的其他邮箱（邀请是发到别的邮箱再转进来的）
    const mine = [account.email, ...getAccounts().map((a) => a.email)].map((e) => e.toLowerCase())
    const listed = mine.find((e) => parsed.attendeeAddresses.includes(e))
    const reply = buildReply(parsed, { name: account.name || '', address: listed || account.email }, answer)
    await sendMessage(
      account,
      { accountId, to: organizer.address, cc: '', bcc: '', subject: reply.subject, html: '', text: reply.text, attachments: [], calendarReply: reply.ics },
      { skipContacts: true }
    )
    const key = `${parsed.invite.uid}|${parsed.invite.sequence}`
    const invites = { ...(getData().invites || {}), [key]: answer }
    // 只留最近的几百条
    const keys = Object.keys(invites)
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete invites[k]
    return updateData({ invites })
  })
  // 添加到日历：把邀请存成临时的 .ics，交给系统里的日历程序（Outlook、Windows 日历之类）打开
  handle('invite:open', async (accountId: string, folder: string, uid: number) => {
    const { detail } = await inviteDetail(accountId, folder, uid)
    if (!detail.inviteIcs || !parseInvite(detail.inviteIcs)) throw new Error('这封邮件里没有日历邀请')
    const file = join(app.getPath('temp'), `Bluebird-日历-${randomUUID().slice(0, 8)}.ics`)
    await writeFile(file, detail.inviteIcs, 'utf8')
    await markFromInternet(file)
    const err = await shell.openPath(file)
    // 程序有时要几秒才读完这个文件；过一阵再删
    setTimeout(() => void rm(file, { force: true }).catch(() => undefined), 10 * 60 * 1000)
    if (err) throw new Error('没有找到能打开日历文件的程序。可以先在 Windows 里装好 Outlook 或设置默认的日历应用')
    return true
  })

  handle('mail:flag', (accountId: string, folder: string, uids: number | number[], flag: 'seen' | 'flagged', value: boolean) => {
    if (flag !== 'seen' && flag !== 'flagged') throw new Error('不支持的标记类型')
    return setFlag(need(accountId), needFolder(folder), needUids(uids), flag, !!value)
  })
  handle('mail:markAll', (accountId: string, folder: string, seen: boolean) => markAll(need(accountId), needFolder(folder), !!seen))
  handle('mail:empty', (accountId: string, folder: string) => emptyFolder(need(accountId), needFolder(folder)))
  // 会话里你自己发出去的回复（在「已发送」里）。有的邮箱不支持这样查，没查成就返回空值（界面保持原样）
  handle('mail:threadSent', (accountId: string, ids: string[]) =>
    findSentReplies(need(accountId), Array.isArray(ids) ? ids.slice(0, 200) : []).catch(() => null)
  )
  // 文件夹：新建、改名、删除。改名和删除后，这个文件夹原来的缓存、置顶和推迟记录都作废
  const afterFolderChange = (accountId: string, folders: Awaited<ReturnType<typeof listFolders>>, gone?: string): typeof folders => {
    if (gone) {
      clearCache(accountId)
      forgetFolderData(accountId, gone)
      pushData()
    }
    putCachedFolders(accountId, folders)
    return folders
  }
  handle('folders:create', async (accountId: string, name: string, parent?: string) =>
    afterFolderChange(accountId, await createFolder(need(accountId), name, parent || undefined))
  )
  handle('folders:rename', async (accountId: string, path: string, name: string) => {
    const folders = await renameFolder(need(accountId), String(path), name)
    // 名字没变的话什么都没发生，原来的缓存和记录都留着
    return afterFolderChange(accountId, folders, folders.some((f) => f.path === String(path)) ? undefined : String(path))
  })
  handle('folders:delete', async (accountId: string, path: string, expectedTotal: number) =>
    afterFolderChange(accountId, await deleteFolder(need(accountId), String(path), Number(expectedTotal) || 0), String(path))
  )
  // 外观设置还没保存时先看看效果：只是临时换一下颜色，传空就换回已保存的
  handle('theme:preview', (theme: string | null) => {
    nativeTheme.themeSource = theme === 'light' || theme === 'dark' || theme === 'system' ? theme : getSettings().general.theme
    return true
  })
  handle('mail:delete', (accountId: string, folder: string, uids: number | number[]) => deleteMessage(need(accountId), needFolder(folder), needUids(uids)))
  handle('mail:archive', (accountId: string, folder: string, uids: number | number[]) => archiveMessage(need(accountId), needFolder(folder), needUids(uids)))
  handle('mail:move', (accountId: string, folder: string, uids: number | number[], target: string) =>
    moveMessage(need(accountId), needFolder(folder), needUids(uids), needFolder(target))
  )
  handle('mail:send', (msg: OutgoingMessage) => {
    assertAttachmentsAuthorized(msg.attachments)
    return sendMessage(need(msg.accountId), msg)
  })

  handle('attachment:save', async (accountId: string, folder: string, uid: number, index: number, part?: string, filename?: string) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const idx = needIndex(index)
    const meta = await getAttachmentMeta(account, f, u, idx, part, filename)
    const res = await dialog.showSaveDialog(win!, {
      defaultPath: join(app.getPath('downloads'), safeFilename(meta.filename || '附件'))
    })
    if (res.canceled || !res.filePath) return false
    await saveAttachmentToFile(account, f, u, idx, res.filePath, meta.part, filename || meta.filename)
    await markFromInternet(res.filePath)
    return true
  })

  // 把邮件导出成 .eml 原文件，Outlook、Foxmail 等都能打开（流式落盘，避免超大邮件占满内存）
  handle('mail:export', async (accountId: string, folder: string, uid: number, name: string) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const res = await dialog.showSaveDialog(win!, {
      defaultPath: join(app.getPath('downloads'), safeFilename(name || '邮件') + '.eml'),
      filters: [{ name: '邮件文件', extensions: ['eml'] }]
    })
    if (res.canceled || !res.filePath) return false
    await saveRawMessageToFile(account, f, u, res.filePath)
    return true
  })

  // 打印 / 存成 PDF：在隔离 Session 的不可见窗口里排版。窗口禁用脚本、拦截子框架导航并限制文件/联网访问
  handle('mail:print', async (html: string, pdf: boolean, name: string, allowRemote = false) => {
    if (typeof html !== 'string' || html.length > 12 * 1024 * 1024) throw new Error('要打印的邮件内容过大，无法生成')
    let target = ''
    if (pdf) {
      const res = await dialog.showSaveDialog(win!, {
        defaultPath: join(app.getPath('downloads'), safeFilename(name || '邮件') + '.pdf'),
        filters: [{ name: 'PDF 文件', extensions: ['pdf'] }]
      })
      if (res.canceled || !res.filePath) return false
      target = res.filePath
    }
    const dir = join(app.getPath('temp'), 'bluebird', 'print-' + randomUUID())
    const file = join(dir, 'mail.html')
    const fileUrl = pathToFileURL(file).href.toLowerCase()
    let pw: BrowserWindow | null = null
    const cleanup = (): void => {
      allowedPrintUrls.delete(fileUrl)
      if (pw && !pw.isDestroyed()) pw.destroy()
      void rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(file, html, 'utf8')
      allowedPrintUrls.add(fileUrl)
      pw = new BrowserWindow({
        show: false,
        width: 900,
        height: 1200,
        webPreferences: {
          javascript: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          session: printSession(!!allowRemote)
        }
      })
      pw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      // 邮件里如果藏了自动跳转或子框架递归加载自身，全部拦下
      pw.webContents.on('will-navigate', (e: { preventDefault(): void }) => e.preventDefault())
      pw.webContents.on('will-frame-navigate', (e: { url: string; isMainFrame?: boolean; preventDefault(): void }) => {
        if (!e.isMainFrame || e.url.toLowerCase().split(/[?#]/)[0] !== fileUrl) e.preventDefault()
      })
      await pw.loadFile(file)
      if (pdf) {
        const data: Buffer = await pw.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
        await writeFile(target, data)
        return true
      }
      const winToPrint = pw
      return await new Promise<boolean>((resolve, reject) => {
        winToPrint.webContents.print({ printBackground: true }, (ok: boolean, reason: string) => {
          // 用户在打印对话框里点了取消不算出错
          if (ok || !reason || /cancel/i.test(reason)) resolve(ok)
          else reject(new Error(`打印失败：${reason}`))
        })
      })
    } finally {
      cleanup()
    }
  })

  // ---------- 备份与恢复 ----------
  handle('backup:info', () => backupInfo())
  handle('backup:detect', () => detectBackup())
  handle('backup:pickFolder', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: '选择存放备份的文件夹（建议选云盘的同步文件夹）',
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths[0]) return null
    allowPath(res.filePaths[0], 'dir')
    return res.filePaths[0]
  })
  handle('backup:enable', (folder: string, password?: string) => enableBackup(folder, password || undefined))
  handle('backup:disable', () => disableBackup())
  handle('backup:now', async () => {
    await writeBackup(true)
    return backupInfo()
  })
  handle('backup:pickFile', async () => {
    const cfg = await backupInfo()
    const res = await dialog.showOpenDialog(win!, {
      title: '选择 Bluebird Mail 的备份文件',
      defaultPath: cfg.folder ? join(cfg.folder, BACKUP_FILE) : undefined,
      properties: ['openFile'],
      filters: [{ name: 'Bluebird 备份', extensions: ['bbk'] }]
    })
    if (res.canceled || !res.filePaths[0]) return null
    allowPath(res.filePaths[0], 'file')
    return backupMeta(res.filePaths[0])
  })
  handle('backup:restore', async (file: string, password: string) => {
    const before = getAccounts().map((a) => a.id)
    // 账号换了一批之后：连接、缓存和界面都按现在磁盘上的账号重新来一遍
    const resync = (): void => {
      clearInflightGet()
      dropAllWarm()
      resetDraftSyncCache()
      stopAll()
      for (const id of before) {
        forgetWatcherState(id)
        forgetAccount(id)
      }
      resetMemoryCaches()
      clearCache()
      // 自己选的主屏背景图不在备份里，这台电脑上没有的话就换回默认背景
      const s = getSettings()
      if (s.general.homeBackground === 'custom' && !existsSync(join(dataDir(), 'home-background.jpg'))) {
        saveSettings({ ...s, general: { ...s.general, homeBackground: 'auto' } })
      }
      applySettings()
      seedAuthorizedAttachments(getData())
      watchAll()
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.reload()
      }, 600)
    }
    try {
      const result = await restoreBackup(file, password)
      resync()
      return result
    } catch (err) {
      // 密码不对、文件读不了这类情况什么都没动，直接把原因告诉用户；
      // 已经动过数据又退回去的，也要重新同步一遍，免得界面和后台对不上
      if ((err as { touched?: boolean }).touched) resync()
      throw err
    }
  })

  // 设置里的「发一条测试通知」：用来确认系统通知到底能不能弹出来
  // 翻译。密钥只进不出：界面只知道「填了没有」和最后四位
  const translateInfo = (): { hasKey: boolean; tail: string } => {
    const key = getTranslateKey() || ''
    return { hasKey: !!key, tail: key ? key.replace(/:fx$/, '').slice(-4) : '' }
  }
  handle('translate:info', () => translateInfo())
  handle('translate:setKey', async (key: string) => {
    const k = String(key || '').trim()
    if (k) {
      if (!/^[A-Za-z0-9:_-]{20,80}$/.test(k)) throw new Error('这不像是 DeepL 的密钥。密钥在 DeepL 网站的「账户 → API 密钥」里，一般是一长串字母数字，免费版以 :fx 结尾')
      // 先试一下能不能用，不能用就不保存
      await translateUsage(k)
    }
    setTranslateKey(k)
    return translateInfo()
  })
  handle('translate:usage', () => translateUsage())
  handle('translate:texts', (texts: string[], xml: boolean) => translateTexts(texts, !!xml))
  // AI 助手。密钥只进不出：界面只知道「填了没有」和最后四位
  handle('ai:info', (candidate: Settings['ai']) => aiInfo(cleanAi(candidate)))
  handle('ai:setKey', async (key: string, candidate: Settings['ai']) => {
    const k = String(key || '').trim()
    const ai = cleanAi(candidate)
    const host = aiHost(ai.baseUrl)
    if (!host) throw new Error('先填好接口地址，再保存密钥（密钥只会发到这个地址）')
    let note: string | undefined
    if (k) {
      if (k.length < 8 || k.length > 400 || /\s/.test(k)) throw new Error('这不像是一个 API 密钥。密钥是一长串字母数字，中间没有空格，请重新复制一下')
      // 先向服务商确认一下，不能用就不保存
      note = (await verifyKey(ai, k)).note
    }
    setAiKey(host, k)
    return { ...aiInfo(ai), note }
  })
  handle('ai:models', (candidate: Settings['ai']) => listModels(cleanAi(candidate)))
  handle('ai:test', (candidate: Settings['ai']) => testAi(cleanAi(candidate)))
  handle('ai:run', (req: AiRequest) => runAi(req))
  handle('update:status', () => updateStatus())
  handle('update:check', () => checkForUpdate(true))
  handle('update:download', () => downloadUpdate())
  handle('update:install', () => {
    if (inflight.size > 0 || getData().scheduled.some((x) => x.undo)) throw new Error('有邮件正在发送，等它发完再更新')
    // 这是真的要退出了：不能被「关闭时留在托盘」拦下来
    quitting = true
    installUpdate()
    return true
  })
  handle('notify:test', () => {
    if (!Notification.isSupported()) return { supported: false }
    showNote({ title: 'Bluebird Mail 测试通知', body: '能看到这一条，说明新邮件通知可以正常弹出。', silent: !getSettings().notify.sound }, () => showWindow())
    return { supported: true }
  })

  handle('clipboard:write', (text: string) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })

  // 预览附件：先取元数据按扩展名分流，图片/文本受字节上限流式读取，PDF 流式落盘后在只读小窗口查看，不支持的格式零下载直接拒绝
  handle('attachment:preview', async (accountId: string, folder: string, uid: number, index: number, part?: string, filename?: string): Promise<AttachmentPreview> => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const idx = needIndex(index)
    const meta = await getAttachmentMeta(account, f, u, idx, part, filename)
    const expected = filename || meta.filename
    const name = safeFilename(meta.filename || '附件').replace(/[. ]+$/, '') || '附件'
    const ext = extname(name).toLowerCase()
    const image = IMAGE_TYPES[ext]
    if (image) {
      const imageLimit = 15 * 1024 * 1024
      if (meta.size > imageLimit * 1.15) throw new Error('这张图片太大了，请用「保存」或「用其他程序打开」来看')
      let att: Awaited<ReturnType<typeof getAttachmentBuffer>>
      try {
        att = await getAttachmentBuffer(account, f, u, idx, { maxBytes: imageLimit, part: meta.part, expectedFilename: expected })
      } catch (err) {
        if (/超过限制/.test((err as Error).message)) {
          throw new Error('这张图片太大了，请用「保存」或「用其他程序打开」来看')
        }
        throw err
      }
      return { kind: 'image', name, url: `data:${image};base64,${att.content.toString('base64')}` }
    }
    if (TEXT_EXT.has(ext)) {
      const limit = 400 * 1024
      const att = await getAttachmentBuffer(account, f, u, idx, {
        maxBytes: limit,
        allowTruncate: true,
        part: meta.part,
        expectedFilename: expected
      })
      const text = decodeTextBuffer(att.content, att.charset, att.truncated)
      return { kind: 'text', name, text, truncated: att.truncated }
    }
    if (ext === '.pdf') {
      const dir = join(app.getPath('temp'), 'bluebird', 'pdf-' + randomUUID())
      await mkdir(dir, { recursive: true })
      const file = join(dir, name)
      try {
        await saveAttachmentToFile(account, f, u, idx, file, meta.part, expected)
        await markFromInternet(file)
      } catch (err) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        throw err
      }
      const v = new BrowserWindow({
        width: 1000,
        height: 820,
        title: name,
        icon: appIcon(),
        autoHideMenuBar: true,
        backgroundColor: '#525659',
        // 这个窗口只用来看 PDF：没有任何程序接口，也不允许跳转或再开新窗口
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, plugins: true, session: pdfSession() }
      })
      v.setMenu(null)
      viewers.add(v)
      v.on('closed', () => {
        viewers.delete(v)
        void rm(dir, { recursive: true, force: true }).catch(() => undefined)
      })
      v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      v.webContents.on('will-navigate', (e) => e.preventDefault())
      // PDF 里的链接点了也不跳转（看 PDF 的部件在子框架里，要单独拦）
      v.webContents.on('will-frame-navigate', (e: { url: string; preventDefault: () => void }) => {
        if (/^(https?|ftp|mailto):/i.test(e.url)) e.preventDefault()
      })
      v.on('page-title-updated', (e) => e.preventDefault())
      try {
        // 文件名里可能有 %、# 这些符号，要换成规范的文件地址才打得开
        await v.loadURL(pathToFileURL(file).href)
      } catch (err) {
        if (!v.isDestroyed()) v.destroy()
        throw new Error(`没能打开预览：${(err as Error).message}。可以点附件右边的保存按钮存下来再看`)
      }
      return { kind: 'window', name }
    }
    throw new Error('这种文件不能直接预览，请用「打开」')
  })

  handle('attachment:open', async (accountId: string, folder: string, uid: number, index: number, part?: string, filename?: string) => {
    const account = need(accountId)
    const f = needFolder(folder)
    const u = needUid(uid)
    const idx = needIndex(index)
    const meta = await getAttachmentMeta(account, f, u, idx, part, filename)
    // Windows 会忽略文件名结尾的点和空格，先去掉再判断类型，防止「xxx.exe.」这种写法蒙混过关（高危文件零字节下载拦截）
    const name = safeFilename(meta.filename || '附件').replace(/[. ]+$/, '') || '附件'
    if (DANGEROUS_EXT.has(extname(name).toLowerCase())) {
      throw new Error('这是可执行文件，为了安全不直接打开。如果确认来源可靠，请先「保存」再自行处理。')
    }
    const dir = join(app.getPath('temp'), 'bluebird', 'open-' + randomUUID())
    await mkdir(dir, { recursive: true })
    const file = join(dir, name)
    try {
      await saveAttachmentToFile(account, f, u, idx, file, meta.part, filename || meta.filename)
      await markFromInternet(file)
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
    openedTempDirs.add(dir)
    // 敏感附件不长期驻留磁盘：30 分钟后尝试清理（若仍被外部程序占用则在退出时兜底清理）
    setTimeout(() => {
      void rm(dir, { recursive: true, force: true })
        .then(() => openedTempDirs.delete(dir))
        .catch(() => undefined)
    }, 30 * 60 * 1000).unref?.()
    const err = await shell.openPath(file)
    if (err) {
      openedTempDirs.delete(dir)
      void rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw new Error(err)
    }
    return true
  })

  // 仅接受来自主窗口预加载脚本在原生 drop（isTrusted）事件中同步上报的文件路径
  ipcMain.on('attachment:authorizeDrop', (e, paths: unknown) => {
    if (!win || e.sender !== win.webContents || !Array.isArray(paths)) {
      e.returnValue = false
      return
    }
    for (const p of paths.slice(0, 50)) {
      if (typeof p === 'string') authorizeAttachmentPath(p)
    }
    e.returnValue = true
  })

  handle('dialog:pickFiles', async (): Promise<ComposeAttachment[]> => {
    const res = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'] })
    if (res.canceled) return []
    const out: ComposeAttachment[] = []
    for (const p of res.filePaths) {
      if (!authorizeAttachmentPath(p)) continue
      const s = await stat(p)
      out.push({ path: p, filename: basename(p), size: s.size })
    }
    return out
  })

  handle('shell:open', (url: string) => {
    if (/^https?:\/\//i.test(url)) return shell.openExternal(url)
    throw new Error('不支持的链接')
  })
}

// ---------------- 启动 ----------------

app.whenReady().then(() => {
  if (!gotLock) return
  setupFileLog()
  // 要在日志文件接好之后再写，不然这一行进不了 bluebird.log
  console.warn(`[启动] Bluebird ${app.getVersion()} 启动`)
  initBackup()
  // Windows 靠这个标识决定通知归谁。安装版用固定的标识（和开始菜单里的快捷方式对应）；
  // 没安装、直接运行的开发版没有快捷方式，用固定标识的话系统会把通知悄悄丢掉，所以改用程序自己的路径
  app.setAppUserModelId(app.isPackaged ? APP_ID : process.execPath)
  // 安装版不需要浏览器自带的菜单：否则 Ctrl+R 会刷新界面、Ctrl+W 会关窗口、Ctrl+Shift+I 会打开开发者工具
  if (app.isPackaged) Menu.setApplicationMenu(null)
  // 清掉以前「打开附件」「打印」留下的临时文件
  void rm(join(app.getPath('temp'), 'bluebird'), { recursive: true, force: true }).catch(() => undefined)
  // 把本机既有草稿和定时队列里的附件路径预登记进白名单
  seedAuthorizedAttachments(getData())
  registerIpc()
  let notifiedVersion = ''
  initUpdater((s) => {
    send('update:status', s)
    // 发现新版本、或者下载好了：窗口没在前面（缩在托盘里、被别的窗口盖住）时，用系统通知提醒一次
    if ((s.state === 'available' || s.state === 'ready') && s.version && `${s.state}${s.version}` !== notifiedVersion) {
      notifiedVersion = `${s.state}${s.version}`
      if (!win || win.isDestroyed() || !win.isVisible() || !win.isFocused()) {
        showNote(
          {
            title: s.state === 'available' ? 'Bluebird Mail 发现新版本' : 'Bluebird Mail 新版本已下载好',
            body: s.state === 'available' ? `${s.version} 可以更新了，点这里打开程序，再决定要不要下载` : `${s.version} 已经下载好，点这里打开程序，再点「重启并更新」`,
            silent: true
          },
          () => showWindow()
        )
      }
    }
  })
  applySettings()
  createWindow()
  // 先把上次遗留的待标已读队列同步载入内存（确保启动前 20 秒内手动标未读或 UIDVALIDITY 变更能即时取消），20 秒后再发起网络重试
  initPendingSeen((id) => getAccount(id))
  watchAll()
  // 草稿同步到服务器：草稿一有变化就（停几秒后）上传；启动后也补传一次上次没传成的
  onDraftsChange(() => scheduleDraftSync())
  scheduleDraftSync(30000)
  // 上次关掉程序时还没来得及告诉服务器的「已读」，等连接建好后接着发
  setTimeout(() => resumePendingSeen((id) => getAccount(id)), 20000)
  // 启动后稍等一下处理错过的定时任务，之后每 20 秒检查一次
  setTimeout(tick, 5000)
  setInterval(tick, 20000)
  // 稍后在后台把「已发送」里最近的收件人记成联系人（一个账号一个账号来，失败了也无所谓）
  // 先把每个邮箱的「已删除」「已发送」最新一页取回来存进缓存（点「已删除」「已发送」时马上就有，不用现等几秒），再收集联系人
  setTimeout(() => {
    void (async () => {
      for (const a of getAccounts()) {
        for (const use of ['trash', 'sent', 'drafts'] as const) {
          try {
            const path = await findSpecialPath(a, use)
            if (path) putCachedList(a.id, path, applyPendingSeen(a.id, path, await listMessages(a, path, undefined, 'bg', getCachedList(a.id, path))))
          } catch {
            // 取不到就算了，点开时再现取
          }
        }
      }
      for (const a of getAccounts()) await warmContacts(a).catch(() => undefined)
    })()
  }, 15000)

  // 电脑睡眠唤醒后，旧连接基本都断了，全部重建
  powerMonitor.on('suspend', () => console.warn('[电源] 电脑进入睡眠'))
  let resumeRun = 0
  const onResume = (why: string): void => {
    const run = ++resumeRun
    const woke = Date.now()
    console.warn(`[电源] ${why}，等网络恢复后重新连接邮箱`)
    // 刚醒来时网络（尤其是 DNS、代理）常常还没恢复，马上重连只会一片报错。
    // 以前固定等 4 秒；现在每半秒探一次，域名能解析了就马上重连（最少等 1 秒，最多 10 秒）
    void (async () => {
      await new Promise((r) => setTimeout(r, 1000))
      const host = getAccounts().find((a) => !a.useProxy)?.imap.host || 'imap.gmail.com'
      while (Date.now() - woke < 10000) {
        const ok = await Promise.race([
          lookup(host).then(() => true, () => false),
          new Promise<boolean>((r) => setTimeout(() => r(false), 1500))
        ])
        if (ok) break
        await new Promise((r) => setTimeout(r, 500))
      }
      if (run !== resumeRun) return
      console.warn(`[电源] 唤醒 ${((Date.now() - woke) / 1000).toFixed(1)} 秒后网络就绪，开始重连`)
      dropAllWarm()
      for (const a of getAccounts()) dropClient(a.id)
      watchAll()
      // OAuth 令牌睡一晚早过期了：趁连接排队的时候先把令牌刷新好，不用等轮到连接时再去换
      for (const a of getAccounts()) {
        if (a.auth.type === 'oauth2' && a.auth.oauthProvider) void getAccessToken(a.id, a.auth.oauthProvider).catch(() => undefined)
      }
      send('mail:changed', { accountId: '*' })
    })()
  }
  powerMonitor.on('resume', () => onResume('电脑唤醒'))
  // Windows 的「现代待机」（关屏后的低功耗状态）不一定发睡眠/唤醒通知，但会把程序整个冻住：
  // 这段时间里既不收信也不检查连接，醒来后要等每条连接自己超时才重连，新邮件就晚了好几分钟。
  // 用一个每 5 秒跳一次的心跳来发现「程序被暂停过」：两次心跳隔了 30 秒以上，就当作刚唤醒，马上全部重连
  let beat = Date.now()
  setInterval(() => {
    const now = Date.now()
    const gap = now - beat
    beat = now
    if (gap > 30000) onResume(`程序被系统暂停了 ${Math.round(gap / 1000)} 秒（关屏待机），刚恢复`)
  }, 5000)
})

app.on('window-all-closed', () => {
  // 收信的连接在 before-quit 里统一断开：有邮件还没发完的话，要先留着连接把它发完
  app.quit()
})

let flushedSends = false
let flushingSends = false

app.on('before-quit', (e) => {
  // 刚点了「发送」、还在可以撤销的那几秒里就退出程序：用户是要这封信发出去的，所以先把它发完再退出。
  // 正在发的邮件（包括定时邮件）也等它发完，免得发到一半被掐断
  const waiting = getData().scheduled.filter((x) => x.undo && !x.error && !sending.has(x.id) && (x.retryAt ?? 0) <= Date.now())
  if (!flushedSends && (waiting.length > 0 || inflight.size > 0)) {
    e.preventDefault()
    if (flushingSends) return
    flushingSends = true
    if (win && !win.isDestroyed()) win.hide()
    const jobs = [...inflight.values(), ...waiting.map((item) => sendScheduled(item, false, true))]
    const limit = new Promise<void>((resolve) => setTimeout(resolve, 45000))
    void Promise.race([Promise.allSettled(jobs).then(() => undefined), limit]).finally(() => {
      flushedSends = true
      quitting = true
      app.quit()
    })
    return
  }
  quitting = true
  // 清理本次会话里打开附件产生的临时目录
  for (const dir of [...openedTempDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true })
      openedTempDirs.delete(dir)
    } catch {
      // 若外部程序仍占着文件，留待下次启动时兜底清理
    }
  }
  // 还没来得及写盘的待标已读队列、联系人与自动备份，退出前补上
  flushPendingSeen()
  flushContacts()
  flushBackup()
  dropAllWarm()
  stopAll()
})
