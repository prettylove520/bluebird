// IMAP 连接管理：每个账号一个「操作连接」用来读信/改标记，
// 外加一个常驻在收件箱的「监听连接」用 IDLE 接收新邮件推送

import { ImapFlow, type ImapFlowOptions } from 'imapflow'
import type { Account, MessageSummary } from '../../shared/types'
import { getAccessToken, invalidateAccessToken } from '../oauth'
import { getSecret, getSettings } from '../store'
import { proxyRouteOrDirect, withProxySlot } from '../net'
import { friendlyError, isAuthError, isConnectionError } from './errors'
import { classify, CLASSIFY_HEADERS } from './classify'
import type { MailCategory } from '../../shared/types'

const CLIENT_INFO = { name: 'Bluebird', version: '0.1.0', vendor: 'Bluebird' }

export async function buildImapOptions(account: Account, override?: { password?: string }): Promise<ImapFlowOptions> {
  let auth: ImapFlowOptions['auth']
  const user = account.auth.user || account.email
  if (account.auth.type === 'oauth2') {
    const accessToken = await getAccessToken(account.id, account.auth.oauthProvider!)
    auth = { user, accessToken }
  } else {
    const pass = override?.password ?? (getSecret(account.id) as { password?: string } | undefined)?.password
    if (!pass) throw new Error('账号缺少密码或授权码，请在账号设置里重新填写')
    auth = { user, pass }
  }

  const opts: ImapFlowOptions = {
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth,
    logger: false,
    // 网易邮箱要求客户端用 ID 命令表明身份，否则会报 Unsafe Login
    clientInfo: CLIENT_INFO,
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 5 * 60 * 1000,
    // 有些服务器会悄悄断开长时间 IDLE 的连接，定期重新发 IDLE
    maxIdleTime: 4 * 60 * 1000,
    tls: { servername: account.imap.host }
  }
  // 非 SSL 端口（一般是 143）必须先升级成加密连接再登录，避免密码明文传输
  if (!account.imap.secure) opts.doSTARTTLS = true

  // 要走代理的账号：代理软件的端口连不上时改成直连（虚拟网卡模式下直连也能出国）；
  // 直连不通就别干等，12 秒内报错
  if (account.useProxy) {
    const { route, fellBack } = await proxyRouteOrDirect()
    if (route) opts.proxy = route
    else if (fellBack) opts.connectionTimeout = 12000
  }
  return opts
}

interface Conn {
  client?: ImapFlow
  connecting?: Promise<ImapFlow>
  /** 每次主动断开加一，用来识别「连上时已经被要求断开」的连接 */
  gen: number
}

function closeQuietly(client: ImapFlow): void {
  client.logout().catch(() => {
    try {
      client.close()
    } catch {
      // 已经断了
    }
  })
}

const conns = new Map<string, Conn>()

// 每条连接的忙闲：busy 是正在做的事的数量，last 是最后一次用完的时间。保活只在闲了一阵子之后才去敲一下
// bytes/moved：正在用的时候，收发的字节数最后一次变化是什么时候（看连接是不是在干活就看它）
const activity = new WeakMap<ImapFlow, { busy: number; last: number; bytes?: number; moved?: number }>()
const traffic = (client: ImapFlow): number => {
  try {
    // stats() 是 imapflow 自带的字节计数，类型声明里漏了
    const st = (client as unknown as { stats: () => { sent: number; received: number } }).stats()
    return st.sent + st.received
  } catch {
    return 0
  }
}
function track(client: ImapFlow): () => void {
  const a = activity.get(client) ?? { busy: 0, last: Date.now() }
  activity.set(client, a)
  if (a.busy === 0) {
    a.bytes = traffic(client)
    a.moved = Date.now()
  }
  a.busy++
  return () => {
    a.busy = Math.max(0, a.busy - 1)
    a.last = Date.now()
  }
}

/**
 * 保活：连接闲了一分钟以上，就发个 NOOP 问一声。
 * 经过代理的连接闲久了常被代理或服务器悄悄断掉，下次要用时才发现，得先等它超时再重连，邮件就会卡很久；
 * 提前敲一下，断了的在后台就重连好，用的时候已经是通的。8 秒没回应就当它已经断了。
 */
function keepAlive(account: Account, client: ImapFlow, lane: Lane): void {
  let activeDead: NodeJS.Timeout | undefined
  const timer = setInterval(() => {
    const a = activity.get(client) ?? { busy: 0, last: Date.now() }
    activity.set(client, a)
    if (!client.usable || a.busy > 0 || Date.now() - a.last < 55000) return
    // 复用 track() 同步刷新 a.bytes 与 a.moved，避免空闲刚发起 NOOP 时被 5 秒 watchdog 误判卡死
    const release = track(client)
    const key = connKey(account.id, lane)
    const gen = conns.get(key)?.gen
    const dead = setTimeout(() => {
      activeDead = undefined
      // main 连接是打开邮件用的：断了马上在后台重连好，不等用户点开邮件时才去连（那时要多等好几秒，走代理还可能十几秒）
      console.warn(`[保活] ${account.email}（${lane}）连接没有回应，已断开${lane === 'main' ? '，马上在后台重连' : '，下次用时重连'}`)
      try {
        client.close()
      } catch {
        // 已经断了
      }
      if (lane === 'main' && gen !== undefined) {
        setTimeout(() => {
          // 这期间账号被删了、改了设置、电脑睡了（会主动断开、gen 会变）就不要再连
          const c = conns.get(key)
          if (!c || c.gen !== gen || c.client?.usable || c.connecting) return
          void getClient(account, 'main').catch((err) => console.warn(`[保活] ${account.email}（main）后台重连失败`, (err as Error).message))
        }, 1500)
      }
    }, 8000)
    activeDead = dead
    client
      .noop()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(dead)
        if (activeDead === dead) activeDead = undefined
        release()
      })
  }, 30000)
  // 卡死检查：连接正在用（打开邮件、刷新列表），却很久一个字节都没收发，多半是代理那头已经悄悄断了。
  // 不管它的话，这个请求和排在后面的请求会一直挂着（日志里见过刷新列表等了 60 秒）。
  // 直接断开，正在做的事会按「连接断了」自动换一条新连接重做一次
  const stallMs = lane === 'main' ? 20000 : 40000
  const watchdog = setInterval(() => {
    const a = activity.get(client)
    if (!a || a.busy === 0 || !client.usable) return
    const now = Date.now()
    const bytes = traffic(client)
    if (bytes !== a.bytes) {
      a.bytes = bytes
      a.moved = now
      return
    }
    if (now - (a.moved ?? now) < stallMs) return
    console.warn(`[卡住] ${account.email}（${lane}）${Math.round((now - (a.moved ?? now)) / 1000)} 秒没有任何数据往来，断开后换新连接重试`)
    a.moved = now
    try {
      client.close()
    } catch {
      // 已经断了
    }
  }, 5000)
  client.on('close', () => {
    clearInterval(timer)
    clearInterval(watchdog)
    if (activeDead) clearTimeout(activeDead)
    activeDead = undefined
  })
}

/**
 * 每个账号有两条操作连接：
 * main 给「用户正等着」的事用——打开邮件、标记、移动、发信后的收尾；
 * bg 给后台慢慢做的事用——列表里的摘要、全局搜索、找会话里自己的回复。
 * 分开以后，后台的事再慢也不会让打开邮件排队等着。
 */
export type Lane = 'main' | 'bg'
const connKey = (accountId: string, lane: Lane): string => (lane === 'bg' ? `${accountId}#bg` : accountId)

// 记录单次 connect 失败对应的 OAuth accessToken：hedge 并发竞速时每条尝试独立绑定，避免后启动尝试覆盖先失败尝试的令牌
const errorTokens = new WeakMap<object, string>()

function isAbortError(err: unknown): boolean {
  const e = err as { name?: string; code?: string } | undefined
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR'
}

function makeAbortError(): Error {
  return Object.assign(new Error('连接已取消'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/**
 * 可中断的 IMAP 连接：imapflow 在 TCP/TLS 握手阶段调用 close() 会清除 connectTimeout 但不会 reject connect()，
 * 因此必须与 signal 的 abort 事件竞速，确保 hedge 取消时立即 reject 归还 withProxySlot 代理槽位，
 * 并给迟到完成的 connect() 挂尾钩关闭多余 socket。
 */
function connectAbortable(client: ImapFlow, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    closeQuietly(client)
    return Promise.reject(makeAbortError())
  }
  const p = client.connect()
  if (!signal) return p
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      closeQuietly(client)
      void p.then(
        () => closeQuietly(client),
        () => undefined
      )
      reject(makeAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      () => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) {
          closeQuietly(client)
          reject(makeAbortError())
        } else {
          resolve()
        }
      },
      (err) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

async function openClient(account: Account, lane: Lane | 'watch' = 'main'): Promise<ImapFlow> {
  const make = async (onStart?: () => void, signal?: AbortSignal): Promise<ImapFlow> => {
    if (signal?.aborted) throw makeAbortError()
    // 从取登录令牌开始算：令牌过期要先去 Google 换新的，这段时间也算在「连上用了多久」里
    const started = Date.now()
    const opts = await buildImapOptions(account)
    if (signal?.aborted) throw makeAbortError()
    const usedToken = opts.auth.accessToken
    const client = new ImapFlow(opts)
    // 一定要监听 error，否则断线时会让整个主进程崩溃；被 hedge 主动取消的连接不刷警告日志
    client.on('error', (err: Error) => {
      if (!signal?.aborted) console.warn(`[imap ${account.email}]`, err.message)
    })
    // 通过代理连的话排队连：一下子冒出十几条连接，有的代理软件会直接掐断。用户正等着的排在前面
    try {
      await (account.useProxy
        ? withProxySlot(
            () => {
              if (signal?.aborted) throw makeAbortError()
              onStart?.()
              return connectAbortable(client, signal)
            },
            lane === 'main' ? 0 : lane === 'bg' ? 1 : 2,
            signal
          )
        : (onStart?.(), connectAbortable(client, signal)))
    } catch (err) {
      if (signal?.aborted) {
        closeQuietly(client)
        throw makeAbortError()
      }
      if (usedToken && err && typeof err === 'object') errorTokens.set(err, usedToken)
      throw err
    }
    if (signal?.aborted) {
      closeQuietly(client)
      throw makeAbortError()
    }
    const took = Date.now() - started
    if (took > 2000) console.warn(`[慢] 连上 ${account.email}（${lane}）用了 ${(took / 1000).toFixed(1)} 秒${opts.proxy ? '，走代理' : account.useProxy ? '，代理端口没开、改直连' : ''}`)
    return client
  }
  // 睡眠唤醒、换网络之后，偶尔有一条连接会卡在握手上半分钟以上（日志里见过 37 秒），而同一时刻新开一条两三秒就通。
  // 所以等一小会儿还没连上，就同时再开一条，谁先通用谁，另一条立刻取消并释放代理槽位
  // 只给用户正等着的 main 连接做，而且从「真正开始连」起算——排队等位置的时间不算，否则一排队就多开一条，反而把代理压得更慢
  const connectOnce = (): Promise<ImapFlow> =>
    lane === 'main'
      ? hedge(make, 6000, () => console.warn(`[慢] ${account.email}（${lane}）连了 6 秒还没连上，同时再开一条试试`))
      : make()
  try {
    return await connectOnce()
  } catch (err) {
    // OAuth 令牌可能被提前吊销，仅作废本次抛出错误实际使用的非空失效令牌后再试一次
    const failedToken = err && typeof err === 'object' ? errorTokens.get(err) : undefined
    if (account.auth.type === 'oauth2' && isAuthError(err) && failedToken) {
      invalidateAccessToken(account.id, failedToken)
      return await connectOnce()
    }
    throw err
  }
}

/** 先跑一次；after 毫秒后还没结果就再并行跑一次，先成功的算数并立刻中止另一条连接释放槽位。都失败才报第一个错 */
function hedge(
  make: (onStart?: () => void, signal?: AbortSignal) => Promise<ImapFlow>,
  after: number,
  onHedge: () => void
): Promise<ImapFlow> {
  return new Promise((resolve, reject) => {
    let done = false
    let running = 0
    let firstErr: unknown
    let timer: ReturnType<typeof setTimeout> | undefined
    let hedged = false
    const controllers = new Set<AbortController>()
    const abortOthers = (winner?: AbortController): void => {
      for (const c of controllers) {
        if (c !== winner && !c.signal.aborted) c.abort()
      }
      controllers.clear()
    }
    const run = (first: boolean): void => {
      running++
      const ctrl = new AbortController()
      controllers.add(ctrl)
      make(
        first
          ? () => {
              timer = setTimeout(() => {
                if (done || hedged) return
                hedged = true
                onHedge()
                run(false)
              }, after)
            }
          : undefined,
        ctrl.signal
      ).then(
        (client) => {
          controllers.delete(ctrl)
          if (done) {
            closeQuietly(client)
            return
          }
          done = true
          clearTimeout(timer)
          abortOthers(ctrl)
          resolve(client)
        },
        (err) => {
          controllers.delete(ctrl)
          running--
          if (firstErr === undefined && !isAbortError(err)) firstErr = err
          if (!done && running === 0) {
            done = true
            clearTimeout(timer)
            abortOthers()
            reject(firstErr ?? err)
          }
        }
      )
    }
    run(true)
  })
}

export async function getClient(account: Account, lane: Lane = 'main'): Promise<ImapFlow> {
  const key = connKey(account.id, lane)
  let c = conns.get(key)
  if (!c) {
    c = { gen: 0 }
    conns.set(key, c)
  }
  if (c.client?.usable) return c.client
  if (c.connecting) return c.connecting

  const conn = c
  const gen = conn.gen
  const attempt = openClient(account, lane)
    .then((client) => {
      // 连接途中被要求断开（改了设置、删了账号、电脑刚唤醒）：这条连接不能留着
      if (conn.gen !== gen) {
        closeQuietly(client)
        throw Object.assign(new Error('连接已被重置'), { code: 'NoConnection' })
      }
      conn.client = client
      keepAlive(account, client, lane)
      client.on('close', () => {
        if (conn.client === client) conn.client = undefined
      })
      return client
    })
    .finally(() => {
      if (conn.connecting === attempt) conn.connecting = undefined
    })
  conn.connecting = attempt
  return attempt
}

/** 这个账号的操作连接是不是正在连（排队等位置、握手中）。支持按 lane 精确查询，避免后台建连拖慢前台恢复 */
export function isConnecting(accountId: string, lane?: Lane): boolean {
  if (lane) return !!conns.get(connKey(accountId, lane))?.connecting
  return !!conns.get(accountId)?.connecting || !!conns.get(connKey(accountId, 'bg'))?.connecting
}

/**
 * 断开一个账号的操作连接，下次用到时会重新连。
 * 传了 only：只有当前连接还是出问题的那一条时才断开——几个请求同时失败时，
 * 先失败的已经重连好了，后失败的不能把这条新连接又关掉。
 */
export function dropClient(accountId: string, only?: ImapFlow, mainOnly = false): void {
  // 两条连接（main 和 bg）都看一遍；accountId 本身已经带着 #bg 时只会对上它自己那一条。
  // mainOnly：只断前台那条（打开邮件卡住时），后台正在跑的同步、搜索不受连累
  for (const key of mainOnly ? [accountId] : [accountId, connKey(accountId, 'bg')]) {
    const c = conns.get(key)
    if (!c) continue
    if (only) {
      if (c.client === only) c.client = undefined
      continue
    }
    c.gen++
    // 正在连的那一条已经作废，后面的请求不要再搭它的车
    c.connecting = undefined
    const client = c.client
    c.client = undefined
    if (client) closeQuietly(client)
  }
  if (only?.usable) closeQuietly(only)
}

/** 只断开后台那条连接（后台的事卡住了、不想再等的时候用） */
export function dropBackground(accountId: string): void {
  const c = conns.get(connKey(accountId, 'bg'))
  if (!c) return
  c.gen++
  c.connecting = undefined
  const client = c.client
  c.client = undefined
  if (client) closeQuietly(client)
}

/** 锁定一个文件夹执行操作；连接断了会自动重连再试一次 */
export async function withMailbox<T>(
  account: Account,
  path: string,
  fn: (client: ImapFlow) => Promise<T>,
  lane: Lane = 'main'
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let client: ImapFlow
    try {
      client = await getClient(account, lane)
    } catch (err) {
      // 正在连的时候连接被重置了，重新连一次
      if (attempt === 0 && (err as { code?: string })?.code === 'NoConnection') continue
      throw new Error(friendlyError(err, { host: account.imap.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
    }
    const done = track(client)
    try {
      const lock = await client.getMailboxLock(path)
      try {
        return await fn(client)
      } finally {
        lock.release()
      }
    } catch (err) {
      // noRetry：这个操作已经做了一半（比如复制完了），整段重来会重复，只能把情况告诉用户
      if (attempt === 0 && !(err as { noRetry?: boolean }).noRetry && (isConnectionError(err) || !client.usable)) {
        dropClient(account.id, client)
        continue
      }
      throw new Error(friendlyError(err, { host: account.imap.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
    } finally {
      done()
    }
  }
}

/** 不需要锁定文件夹的操作（比如列出文件夹） */
export async function withClient<T>(account: Account, fn: (client: ImapFlow) => Promise<T>, lane: Lane = 'main'): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let client: ImapFlow
    try {
      client = await getClient(account, lane)
    } catch (err) {
      // 正在连的时候连接被重置了，重新连一次
      if (attempt === 0 && (err as { code?: string })?.code === 'NoConnection') continue
      throw new Error(friendlyError(err, { host: account.imap.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
    }
    const done = track(client)
    try {
      return await fn(client)
    } catch (err) {
      if (attempt === 0 && (isConnectionError(err) || !client.usable)) {
        dropClient(account.id, client)
        continue
      }
      throw new Error(friendlyError(err, { host: account.imap.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
    } finally {
      done()
    }
  }
}

/** 添加账号时测试 IMAP 能否登录 */
export async function testImap(account: Account, password?: string): Promise<void> {
  const client = new ImapFlow(await buildImapOptions(account, { password }))
  client.on('error', () => undefined)
  try {
    await client.connect()
    await client.logout()
  } catch (err) {
    client.close()
    throw new Error('收信服务器（IMAP）：' + friendlyError(err, { host: account.imap.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
  }
}

// ---------------- 新邮件监听 ----------------

export interface NewMailInfo {
  uid: number
  /** 这批新邮件拉取时 INBOX 的 UIDVALIDITY，供上层合并缓存前校验 */
  uidValidity?: string
  /** 发件人邮箱地址（小写） */
  address: string
  category: MailCategory
  from: string
  /** 发件人的名字（没有名字时是空） */
  fromName: string
  /** 收件人的名字和邮箱地址，小写，用空格隔开（给邮件规则比对用） */
  to: string
  subject: string
  /** 邮件头里的日期（ISO），没有就是空 */
  date?: string
  /** 这封邮件在列表里要显示的摘要（监听连接顺手取回来的，界面可以直接插进列表，不用再连一次服务器） */
  summary?: MessageSummary
}

interface Watcher {
  client?: ImapFlow
  stopped: boolean
  retry: number
  timer?: NodeJS.Timeout
  /** 定时问一下服务器有没有新邮件 */
  poll?: NodeJS.Timeout
  /** 上次看到收件箱里有多少封；变了就去看有没有新邮件（不光靠服务器推送） */
  exists: number
  /** 正在查新邮件；查的时候又有变化，查完再来一遍 */
  checking?: boolean
  again?: boolean
  /** 正在建立连接 */
  connecting?: boolean
  /** 断线后正在等下一次重连：别等了，现在就连 */
  kick?: () => void
}

// 有的邮箱（QQ 邮箱尤其明显）虽然支持「有新邮件就推送」，实际经常不推。所以每隔一会儿主动问一次，
// 服务器回答时会顺带报告新邮件。间隔在「设置 → 通知」里可以调，默认 15 秒
function pollMs(): number {
  const sec = Number(getSettings().notify.checkSeconds)
  // 太密了服务器会嫌烦，太疏了提醒不及时，限制在 5 秒到 5 分钟之间
  return Math.min(300, Math.max(5, Number.isFinite(sec) && sec > 0 ? sec : 15)) * 1000
}

// 每个账号收件箱里已经见过的最大 UID 及其 UIDVALIDITY；重连后同 UIDVALIDITY 下比它大的就是断线期间到的新邮件。
// 若 UIDVALIDITY 变更（邮箱迁移/重建），旧 UID 序列已作废，必须重置基线并清理旧缓存，否则会永久漏信或串信。
const lastSeenState = new Map<string, { uidValidity: string; uid: number }>()

function mailboxValidity(client: ImapFlow): string {
  const mb = client.mailbox
  return mb && typeof mb === 'object' && mb.uidValidity != null ? String(mb.uidValidity) : ''
}

export function forgetWatcherState(accountId: string): void {
  lastSeenState.delete(accountId)
}

/** 取一批邮件的发件人和主题，用来弹通知；只要未读的 */
async function fetchNewInfos(client: ImapFlow, range: string, byUid: boolean, afterUid = 0): Promise<{ mails: NewMailInfo[]; maxUid: number }> {
  const mails: NewMailInfo[] = []
  let maxUid = 0
  for await (const msg of client.fetch(range, { uid: true, envelope: true, flags: true, headers: CLASSIFY_HEADERS }, { uid: byUid })) {
    // 「n:*」这种写法即使没有更新的邮件，服务器也会把最后一封返回来，要自己筛掉
    if (msg.uid <= afterUid) continue
    if (msg.uid > maxUid) maxUid = msg.uid
    if (msg.flags?.has('\\Seen')) continue
    const f = msg.envelope?.from?.[0]
    const address = (f?.address || '').toLowerCase()
    mails.push({
      uid: msg.uid,
      address,
      category: classify(address, msg.headers, f?.name || '', msg.envelope?.subject || ''),
      from: f?.name || f?.address || '未知发件人',
      fromName: f?.name || '',
      to: (msg.envelope?.to || []).map((a) => `${a.name || ''} ${a.address || ''}`.trim()).join(' ').toLowerCase(),
      subject: msg.envelope?.subject || '（无主题）',
      date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : undefined
    })
  }
  return { mails, maxUid }
}

const watchers = new Map<string, Watcher>()

export function startWatcher(
  account: Account,
  onNew: (mails: NewMailInfo[]) => void,
  onChange: () => void,
  /** 取一批新邮件在列表里显示用的摘要 */
  summarize?: (client: ImapFlow, uids: number[]) => Promise<MessageSummary[]>,
  /** 检测到 INBOX 的 UIDVALIDITY 变更时通知上层失效旧缓存 */
  onValidityChange?: (validity: string) => void
): void {
  stopWatcher(account.id)
  const w: Watcher = { stopped: false, retry: 0, exists: 0 }
  watchers.set(account.id, w)

  const schedule = (proxyDown = false): void => {
    if (w.stopped) return
    // 最久隔 1 分钟再试（以前会越等越久，最长 5 分钟，这期间到的新邮件都要等重连上才提醒）
    const delays = [5, 15, 30, 60]
    // 代理软件没开的时候不用越等越久：它一开就该马上连上，探一下代理端口很便宜
    const delay = proxyDown ? 10000 : delays[Math.min(w.retry, delays.length - 1)] * 1000
    if (!proxyDown) w.retry++
    w.timer = setTimeout(run, delay)
  }

  const run = async (): Promise<void> => {
    if (w.stopped) return
    w.timer = undefined
    let client: ImapFlow
    w.connecting = true
    try {
      client = await openClient(account, 'watch')
      w.connecting = false
    } catch (err) {
      w.connecting = false
      console.warn(`[watch ${account.email}] 连接失败`, (err as Error).message)
      schedule((err as { code?: string }).code === 'PROXY_DOWN')
      return
    }
    if (w.stopped) {
      client.logout().catch(() => undefined)
      return
    }
    w.client = client
    client.on('close', () => {
      if (w.client === client) w.client = undefined
      if (w.poll) clearTimeout(w.poll)
      w.poll = undefined
      schedule()
    })
    // 查有没有新邮件：按 UID 取比「已经见过的最大编号」更大的。服务器推送（exists）或探活确认有增长时走这里，
    // 推送丢了也不会漏；两边同时触发时排队，一次只查一遍，不会提醒两次
    const check = async (): Promise<void> => {
      if (w.checking) {
        w.again = true
        return
      }
      w.checking = true
      try {
        do {
          w.again = false
          const state = lastSeenState.get(account.id)
          if (!state || w.stopped || w.client !== client || !client.usable) break
          const curValidity = mailboxValidity(client)
          if (curValidity && state.uidValidity && curValidity !== state.uidValidity) {
            const box = client.mailbox
            const newest = box && box.uidNext ? box.uidNext - 1 : 0
            console.warn(`[watch ${account.email}] INBOX UIDVALIDITY 变更（${state.uidValidity} → ${curValidity}），重置监听基线`)
            lastSeenState.set(account.id, { uidValidity: curValidity, uid: newest })
            onValidityChange?.(curValidity)
            onChange()
            break
          }
          const after = state.uid
          let result: { mails: NewMailInfo[]; maxUid: number }
          try {
            result = await fetchNewInfos(client, `${after + 1}:*`, true, after)
          } catch (err) {
            console.warn(`[watch ${account.email}] 获取新邮件失败`, (err as Error).message)
            onChange()
            break
          }
          // 取的这会儿监听已经被换掉了（唤醒、改设置）：新的监听会负责，这里不要再提醒一遍
          if (w.stopped || w.client !== client) break
          const batchValidity = curValidity || state.uidValidity
          if (result.maxUid > after) {
            lastSeenState.set(account.id, { uidValidity: batchValidity, uid: result.maxUid })
          }
          if (result.mails.length) {
            if (batchValidity) for (const m of result.mails) m.uidValidity = batchValidity
            await attachSummaries(client, result.mails)
            if (w.stopped || w.client !== client) break
            onNew(result.mails.slice(-20))
          } else if (result.maxUid > after) onChange()
        } while (w.again)
      } finally {
        w.checking = false
      }
    }
    // 给新邮件顺手取回列表要用的摘要；取不到（或太慢）就算了，界面会自己再去取
    const attachSummaries = async (c: ImapFlow, mails: NewMailInfo[]): Promise<void> => {
      if (!summarize || !mails.length) return
      try {
        const list = await Promise.race([summarize(c, mails.slice(-20).map((m) => m.uid)), new Promise<MessageSummary[]>((resolve) => setTimeout(() => resolve([]), 6000))])
        const byUid = new Map(list.map((m) => [m.uid, m]))
        for (const m of mails) m.summary = byUid.get(m.uid)
      } catch (err) {
        console.warn(`[watch ${account.email}] 取新邮件摘要失败`, (err as Error).message)
      }
    }
    // 执行 STATUS / 重开邮箱期间抑制 imapflow 内部同步 emit('exists')，防止抢跑 check() 或提前改写 w.exists
    let suppressExists = false
    client.on('exists', (data: { count: number; prevCount: number }) => {
      if (suppressExists) return
      w.exists = data.count
      if (data.count > data.prevCount) void check()
      else if (data.count < data.prevCount) onChange()
    })
    client.on('expunge', () => onChange())
    client.on('flags', () => onChange())

    try {
      await client.mailboxOpen('INBOX')
      if (w.stopped) return
      w.retry = 0
      w.exists = client.mailbox ? client.mailbox.exists : 0
      // 支持标准 IDLE 且推送可靠的服务器（Gmail/Outlook/163/iCloud 等）不再每 15 秒强行打断 IDLE 和空转 UID FETCH，
      // 仅按至少 90 秒间隔发 NOOP 检测静默断线；QQ 等推送不可靠或不支持 IDLE 的服务器用轻量 STATUS (UIDNEXT) 探查新信
      const unreliableIdle = !client.capabilities?.has('IDLE') || account.provider === 'qq' || /(^|\.)qq\.com$/i.test(account.imap.host)
      const nextPollMs = (): number => (unreliableIdle ? pollMs() : Math.max(pollMs(), 90000))
      if (w.poll) clearTimeout(w.poll)
      // 每次问完再定下一次：间隔随时按设置里的最新值来，上一次还没回来也不会堆积
      const ask = (): void => {
        if (w.stopped || w.client !== client || !client.usable) return
        // 连接被代理或路由悄悄掐断时，NOOP/STATUS 不会报错也不会回来，监听就这么干等下去、再也收不到新邮件。
        // 阶段性重置超时：每阶段 12-15 秒没回应就认定断了，关掉它，close 事件会触发自动重连
        let dead: NodeJS.Timeout | undefined
        const armDead = (ms: number): void => {
          if (dead) clearTimeout(dead)
          dead = setTimeout(() => {
            if (w.stopped || w.client !== client) return
            console.warn(`[watch ${account.email}] 连接没有回应，重新连接`)
            try {
              client.close()
            } catch {
              // 已经断了
            }
          }, ms)
        }
        armDead(12000)
        void (async () => {
          try {
            await client.noop().catch(() => undefined)
            if (w.stopped || w.client !== client || !client.usable) return
            const now = client.mailbox ? client.mailbox.exists : w.exists
            const boxUidNext = client.mailbox && client.mailbox.uidNext ? client.mailbox.uidNext - 1 : 0
            const curState = lastSeenState.get(account.id)
            const curSeen = curState?.uid ?? 0
            let shouldCheck = now > w.exists || (curState !== undefined && boxUidNext > curSeen)
            if (now !== w.exists) {
              const grew = now > w.exists
              w.exists = now
              if (grew) console.warn(`[watch ${account.email}] 没收到推送，但收件箱多了邮件`)
              else onChange()
            }
            // QQ 等对 IDLE 与 NOOP 都可能漏报新邮件的邮箱：用轻量 STATUS(uidNext/messages/uidValidity) 确认真有增长再 UID FETCH
            if (!shouldCheck && unreliableIdle && curState) {
              const prevExists = w.exists
              suppressExists = true
              try {
                armDead(12000)
                const st = await client.status('INBOX', { uidNext: true, messages: true, uidValidity: true }).catch(() => undefined)
                if (w.stopped || w.client !== client || !client.usable) return
                if (st) {
                  const stValidity = st.uidValidity != null ? String(st.uidValidity) : ''
                  if (stValidity && curState.uidValidity && stValidity !== curState.uidValidity) {
                    const newest = st.uidNext ? st.uidNext - 1 : 0
                    console.warn(`[watch ${account.email}] STATUS 检测到 UIDVALIDITY 变更（${curState.uidValidity} → ${stValidity}），重建监听连接`)
                    lastSeenState.set(account.id, { uidValidity: stValidity, uid: newest })
                    onValidityChange?.(stValidity)
                    onChange()
                    client.close()
                    return
                  }
                  const hasNew = (st.uidNext && st.uidNext - 1 > curSeen) || (typeof st.messages === 'number' && st.messages > prevExists)
                  const shrunk = typeof st.messages === 'number' && st.messages < prevExists
                  if (hasNew || shrunk) {
                    // QQ 等服务器当前 SELECT 视图可能已过期：延长超时并重开 INBOX 刷新视图，再核对 UIDVALIDITY
                    armDead(15000)
                    try {
                      await client.mailboxClose()
                      await client.mailboxOpen('INBOX')
                    } catch {
                      client.close()
                      return
                    }
                    if (w.stopped || w.client !== client || !client.usable) return
                    const reopenValidity = mailboxValidity(client)
                    if (reopenValidity && curState.uidValidity && reopenValidity !== curState.uidValidity) {
                      const newest = client.mailbox && client.mailbox.uidNext ? client.mailbox.uidNext - 1 : 0
                      console.warn(`[watch ${account.email}] 重开 INBOX 检测到 UIDVALIDITY 变更（${curState.uidValidity} → ${reopenValidity}）`)
                      lastSeenState.set(account.id, { uidValidity: reopenValidity, uid: newest })
                      onValidityChange?.(reopenValidity)
                      onChange()
                      return
                    }
                    w.exists = client.mailbox ? client.mailbox.exists : (st.messages ?? prevExists)
                    if (hasNew) shouldCheck = true
                    else onChange()
                  }
                }
              } finally {
                suppressExists = false
              }
            }
            if (shouldCheck) void check()
          } finally {
            if (dead) clearTimeout(dead)
            if (!w.stopped && w.client === client && client.usable) {
              w.poll = setTimeout(ask, nextPollMs())
            }
          }
        })()
      }
      w.poll = setTimeout(ask, nextPollMs())
      // 打开后 imapflow 会自动进入 IDLE 等待推送；服务器不支持 IDLE 时会退化成定时探查
      const box = client.mailbox
      const validity = mailboxValidity(client)
      const newest = box && box.uidNext ? box.uidNext - 1 : 0
      const prev = lastSeenState.get(account.id)
      if (!prev) {
        // 第一次连上：只记下当前位置和 UIDVALIDITY，已有的邮件不提醒（收件箱是空的就从 0 算起）
        lastSeenState.set(account.id, { uidValidity: validity, uid: newest })
        if (validity) onValidityChange?.(validity)
      } else if (validity && prev.uidValidity && prev.uidValidity !== validity) {
        // UIDVALIDITY 变化：邮箱已重建，作废旧基线与缓存并通知界面全量刷新
        console.warn(`[watch ${account.email}] 重连检测到 UIDVALIDITY 变更（${prev.uidValidity} → ${validity}），重置监听基线`)
        lastSeenState.set(account.id, { uidValidity: validity, uid: newest })
        onValidityChange?.(validity)
        onChange()
      } else {
        if (validity && !prev.uidValidity) {
          lastSeenState.set(account.id, { uidValidity: validity, uid: prev.uid })
          onValidityChange?.(validity)
        }
        if (newest > prev.uid) {
          // 断线重连：把断线期间到的新邮件补上提醒
          await check()
        } else if (newest) {
          // 重连了但没有新邮件：已读状态之类可能变了，让界面刷新一下
          onChange()
        }
      }
    } catch (err) {
      console.warn(`[watch ${account.email}] 打开收件箱失败`, (err as Error).message)
      client.close()
    }
  }

  w.kick = () => {
    if (w.stopped || w.client || w.connecting || !w.timer) return
    clearTimeout(w.timer)
    w.retry = 0
    void run()
  }
  void run()
}

/** 窗口切回来、网络恢复时调用：断线后正在干等重连的监听，现在就去连，不用等到下一次重试 */
export function kickWatchers(): void {
  for (const w of watchers.values()) w.kick?.()
}

export function stopWatcher(accountId: string): void {
  const w = watchers.get(accountId)
  if (!w) return
  w.stopped = true
  if (w.timer) clearTimeout(w.timer)
  if (w.poll) clearTimeout(w.poll)
  w.client?.logout().catch(() => w.client?.close())
  watchers.delete(accountId)
}

export function stopAll(): void {
  for (const id of [...watchers.keys()]) stopWatcher(id)
  for (const id of [...conns.keys()]) dropClient(id)
}
