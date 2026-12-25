// 发信：用 SMTP 发出，需要时再把一份存到「已发送」

import nodemailer from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer'
import SMTPConnection from 'nodemailer/lib/smtp-connection'
import type Mail from 'nodemailer/lib/mailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import * as socks from 'socks'
import { existsSync, statSync } from 'fs'
import { hostname } from 'os'
import type { Account, OutgoingMessage } from '../../shared/types'
import { getAccessToken, invalidateAccessToken } from '../oauth'
import { getAccount, getSecret } from '../store'
import { proxyRouteOrDirect } from '../net'
import { noteContacts } from '../contacts'
import { isAuthorizedAttachment } from './attachment-guard'
import { friendlyError, isAuthError, isConnectionError } from './errors'
import { appendMessage, findSpecialPath, getAttachmentBuffer, setFlag } from './service'

/** EHLO 里的主机名必须是 ASCII；中文电脑名会被部分服务器拒绝 */
function ehloName(): string {
  const h = hostname()
  return /^[a-zA-Z0-9.-]+$/.test(h) ? h : 'localhost'
}

async function createTransport(account: Account, password?: string) {
  const user = account.auth.user || account.email
  let auth: SMTPTransport.Options['auth']
  let accessToken: string | undefined
  if (account.auth.type === 'oauth2') {
    accessToken = await getAccessToken(account.id, account.auth.oauthProvider!)
    auth = { type: 'OAuth2', user, accessToken }
  } else {
    const pass = password ?? (getSecret(account.id) as { password?: string } | undefined)?.password
    if (!pass) throw new Error('账号缺少密码或授权码')
    auth = { user, pass }
  }

  // nodemailer 支持 proxy 这个选项，但它的类型说明里没写
  const options: SMTPTransport.Options & { proxy?: string } = {
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    requireTLS: !account.smtp.secure,
    auth,
    name: ehloName(),
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
    tls: { servername: account.smtp.host }
  }

  // 代理软件的端口连不上时改成直连（虚拟网卡模式下直连也能出国）
  const route = account.useProxy ? (await proxyRouteOrDirect()).route : null
  if (route) options.proxy = route

  const transporter = nodemailer.createTransport(options)
  // nodemailer 自带 HTTP 代理支持，SOCKS 代理需要手动挂上 socks 模块
  if (route?.startsWith('socks5:')) {
    transporter.set('proxy_socks_module', socks)
  }
  return { transporter, accessToken }
}

export async function testSmtp(account: Account, password?: string): Promise<void> {
  try {
    const { transporter: t } = await createTransport(account, password)
    await t.verify()
    t.close()
  } catch (err) {
    throw new Error('发信服务器（SMTP）：' + friendlyError(err, { host: account.smtp.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined }))
  }
}

// ---------- 提前连好发信服务器 ----------
// 点「发送」后有几秒可以撤销。趁这几秒先把到发信服务器的连接建好、登录好，倒计时一结束直接把信交出去，
// 省掉临发才去连接、握手、登录的那两三秒（走代理时更久）。提前连接没成、或者等的时候断了，就照老办法现连现发。

interface Warm {
  conn?: SMTPConnection
  accessToken?: string
  /** 连好并登录成功是 true */
  ready: Promise<boolean>
  dead: boolean
  timer?: ReturnType<typeof setTimeout>
}
const warm = new Map<string, Warm>()

function closeConn(conn?: SMTPConnection): void {
  if (!conn) return
  try {
    conn.close()
  } catch {
    // 已经断了
  }
}

export function dropWarm(accountId: string, w?: Warm): void {
  const cur = warm.get(accountId)
  if (!cur || (w && cur !== w)) return
  warm.delete(accountId)
  if (cur.timer) {
    clearTimeout(cur.timer)
    cur.timer = undefined
  }
  cur.dead = true
  closeConn(cur.conn)
}

export function dropAllWarm(): void {
  for (const id of [...warm.keys()]) dropWarm(id)
}

/** 在 SMTPConnection 上执行单步异步调用：同时监听 error/end 防服务器静默断连永不 settle，完成后清理监听 */
function runSmtpStep(conn: SMTPConnection, invoke: (cb: (err?: Error | null) => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      conn.removeListener('error', onErr)
      conn.removeListener('end', onEnd)
    }
    const onErr = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('发信服务器连接已断开'))
    }
    conn.once('error', onErr)
    conn.once('end', onEnd)
    try {
      invoke((err) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve()
      })
    } catch (err) {
      onErr(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 点了「发送」、还在撤销倒计时里的时候调用 */
export function warmSmtp(account: Account): void {
  dropWarm(account.id)
  const w: Warm = { dead: false, ready: Promise.resolve(false) }
  w.ready = (async (): Promise<boolean> => {
    const { transporter: t, accessToken } = await createTransport(account)
    if (w.dead) {
      t.close()
      return false
    }
    w.accessToken = accessToken
    // 防御性探测 nodemailer 内部结构：若将来升级 nodemailer 内部字段变更，优雅回退常规发信而非报错
    const inner = (t as unknown as {
      transporter?: { options?: SMTPConnection.Options; getSocket?: SocketGetter; getAuth?: (a: object) => unknown }
    }).transporter
    const own = (t as unknown as { getSocket?: SocketGetter | false }).getSocket
    const getSocket: SocketGetter | undefined =
      typeof own === 'function' ? own : typeof inner?.getSocket === 'function' ? inner.getSocket.bind(inner) : undefined
    if (!inner?.options || !getSocket || typeof inner.getAuth !== 'function') {
      t.close()
      dropWarm(account.id, w)
      return false
    }
    const extra = await new Promise<Record<string, unknown> | false | undefined>((resolve, reject) =>
      getSocket(inner.options, (err, so) => (err ? reject(err) : resolve(so)))
    )
    if (w.dead) {
      const sock = extra ? (extra.connection as { destroy?(): void } | undefined) : undefined
      sock?.destroy?.()
      t.close()
      return false
    }
    const options = extra && extra.connection ? { ...inner.options, ...extra } : inner.options
    const auth = inner.getAuth({})
    // 所需选项与鉴权信息均已提取完毕，关闭临时 transporter 释放内部事件监听
    t.close()
    const conn = new SMTPConnection(options)
    w.conn = conn
    conn.on('error', () => {
      w.dead = true
    })
    conn.once('end', () => {
      w.dead = true
    })
    await runSmtpStep(conn, (cb) => conn.connect(((err?: Error) => cb(err)) as () => void))
    if (w.dead) {
      closeConn(conn)
      return false
    }
    // allowsAuth：服务器在握手时说了支持登录（类型说明里没有这个字段）
    if (auth && ((conn as unknown as { allowsAuth?: boolean }).allowsAuth || (options as { forceAuth?: boolean }).forceAuth)) {
      await runSmtpStep(conn, (cb) => conn.login(auth as Parameters<SMTPConnection['login']>[0], cb))
    }
    if (w.dead) {
      closeConn(conn)
      return false
    }
    return true
  })().catch(() => {
    dropWarm(account.id, w)
    return false
  })
  warm.set(account.id, w)
  // 一直没用上（撤销了、或者排到别的时间发）：一分钟后关掉，不占着服务器的连接
  w.timer = setTimeout(() => dropWarm(account.id, w), 60000)
  w.timer.unref?.()
}
type SocketGetter = (options: unknown, cb: (err: Error | null, socketOptions?: Record<string, unknown> | false) => void) => void

/** 有提前连好、现在还活着的连接就用它发，返回 true；没有就返回 false，由调用方照老办法发 */
async function sendWarm(
  account: Account,
  envelope: { from: string | false; to: string[] },
  raw: Buffer,
  onToken?: (token?: string) => void
): Promise<boolean> {
  const w = warm.get(account.id)
  if (!w) return false
  warm.delete(account.id)
  if (w.timer) {
    clearTimeout(w.timer)
    w.timer = undefined
  }
  const ok = await w.ready
  const conn = w.conn
  if (!ok || w.dead || !conn) {
    closeConn(conn)
    return false
  }
  onToken?.(w.accessToken)
  try {
    await runSmtpStep(conn, (cb) => conn.send(envelope as SMTPConnection.Envelope, raw, cb))
    return true
  } finally {
    closeConn(conn)
  }
}

/** 把用户输入的收件人（可能用中文逗号、分号分隔）规范一下 */
function normalizeRecipients(s: string): string {
  return s
    .replace(/[，；;]/g, ',')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .join(', ')
}

/** 发送失败的错误；retryable 表示是网络/代理问题，过一会儿再试可能就好了 */
function sendError(err: unknown, account: Account): Error {
  return Object.assign(new Error('发送失败：' + friendlyError(err, { host: account.smtp.host, useProxy: account.useProxy, oauth: account.auth.type === 'oauth2' ? account.auth.oauthProvider : undefined })), {
    retryable: !isAuthError(err) && isConnectionError(err)
  })
}

/**
 * 把一封要发的信组装成完整的邮件原文。发信、存「已发送」、存草稿都用它，保证是同一份。
 * draft：存草稿用——没有收件人也行；附件找不到就跳过而不是报错；加上草稿的编号和每个版本独有的 Message-ID
 */
/**
 * 附件路径是界面传来的，主进程再把一道关：必须是通过系统文件框、原生拖放或本机既有草稿登记过的普通文件，
 * 且不能是 Bluebird 自己数据文件夹里的凭据/配置文件。万一界面被恶意内容攻破，也没法借「发邮件」把本机文件带出去
 */
function attachableFile(p: string): boolean {
  return isAuthorizedAttachment(p)
}

export async function buildRaw(
  account: Account,
  msg: OutgoingMessage,
  draft?: { id: string; version: number }
): Promise<{ envelope: { from: string | false; to: string[] }; raw: Buffer; messageId?: string }> {
  const to = normalizeRecipients(msg.to)
  const cc = normalizeRecipients(msg.cc)
  const bcc = normalizeRecipients(msg.bcc)

  const attachments: Mail.Attachment[] = []
  const MAX_FORWARD_SINGLE = 35 * 1024 * 1024
  const MAX_FORWARD_TOTAL = 50 * 1024 * 1024
  const MAX_LOCAL_TOTAL = 100 * 1024 * 1024
  let forwardedBytes = 0
  let totalBytes = 0

  for (const a of msg.attachments) {
    if (a.path) {
      // 草稿或定时邮件是从别的电脑的备份里恢复来的话，附件原来的位置在这台电脑上不存在
      if (!existsSync(a.path)) {
        if (draft) continue
        throw new Error(`附件「${a.filename}」在这台电脑上找不到了，请重新添加后再发送`)
      }
      if (!attachableFile(a.path)) {
        if (draft) continue
        throw new Error(`附件「${a.filename}」不能发送：未通过文件选择/拖放授权，或位于受保护的数据目录内`)
      }
      let fileSize = 0
      try {
        fileSize = statSync(a.path).size
      } catch {
        if (draft) continue
        throw new Error(`附件「${a.filename}」无法读取，请重新添加后再发送`)
      }
      if (totalBytes + fileSize > MAX_LOCAL_TOTAL) {
        if (draft) continue
        throw new Error('附件总大小超过 100 MB 上限，无法直接通过邮件发送，请改用网盘链接')
      }
      totalBytes += fileSize
      attachments.push({ filename: a.filename, path: a.path })
    } else if (a.fromMessage) {
      // 转发的附件来自原邮件所在的账号，不一定是现在发信的账号
      const source = getAccount(a.fromMessage.accountId)
      if (!source) {
        if (draft) continue
        throw new Error('原邮件所在的账号已被删除，无法转发附件')
      }
      const budget = Math.min(MAX_FORWARD_SINGLE, MAX_FORWARD_TOTAL - forwardedBytes, MAX_LOCAL_TOTAL - totalBytes)
      if (budget <= 0) {
        if (draft) continue
        throw new Error('转发的附件总大小超过上限，请先保存到本地再分批发送')
      }
      let att: Awaited<ReturnType<typeof getAttachmentBuffer>>
      try {
        att = await getAttachmentBuffer(source, a.fromMessage.folder, a.fromMessage.uid, a.fromMessage.index, {
          maxBytes: budget,
          part: a.fromMessage.part,
          expectedFilename: a.filename
        })
      } catch (err) {
        if (draft) continue
        // 取原邮件附件时连不上服务器，也算「过一会儿再试可能就好」
        const text = (err as Error).message
        throw Object.assign(new Error(`没能取到要转发的附件：${text}`), { retryable: /连接服务器失败|找不到服务器/.test(text) })
      }
      forwardedBytes += att.content.length
      totalBytes += att.content.length
      attachments.push({ filename: att.filename || a.filename, content: att.content, contentType: att.contentType })
    }
  }

  const options: Mail.Options = {
    from: { name: account.name || account.email, address: account.email },
    to: to || undefined,
    cc: cc || undefined,
    bcc: bcc || undefined,
    subject: msg.subject,
    html: msg.html,
    text: msg.text,
    attachments,
    inReplyTo: msg.inReplyTo,
    references: msg.references?.length ? msg.references : undefined
  }

  // 回复日历邀请：除了文字，再附上一份日历回复，对方的日历程序才能识别
  if (msg.calendarReply) (options as Mail.Options & { icalEvent?: unknown }).icalEvent = { method: 'REPLY', content: msg.calendarReply }

  let messageId: string | undefined
  if (draft) {
    // 每存一个版本换一个 Message-ID：服务器不支持返回新邮件编号时，靠它找到刚存进去的那一份
    messageId = `<draft.${draft.id}.${draft.version}@bluebird.local>`
    options.messageId = messageId
    options.headers = { 'X-Bluebird-Draft': draft.id }
  }

  // 先在本地生成完整邮件，这样发出去的和存到「已发送」的是同一份
  const node = new MailComposer(options).compile()
  const envelope = node.getEnvelope()
  const raw = await new Promise<Buffer>((resolve, reject) =>
    node.build((err, buf) => (err ? reject(err) : resolve(buf)))
  )
  return { envelope, raw, messageId }
}

export async function sendMessage(
  account: Account,
  msg: OutgoingMessage,
  hooks?: {
    /** 服务器已经收下这封信（之后存「已发送」等收尾工作还没做） */
    onAccepted?: () => void
    /** 这封信不是用户自己写给谁的（比如退订邮件），收件人不记进联系人 */
    skipContacts?: boolean
  }
): Promise<{ savedToSent: boolean }> {
  const to = normalizeRecipients(msg.to)
  const cc = normalizeRecipients(msg.cc)
  const bcc = normalizeRecipients(msg.bcc)
  if (!to && !cc && !bcc) throw new Error('请至少填写一个收件人')

  const { envelope, raw } = await buildRaw(account, msg)

  let lastUsedToken: string | undefined
  const send = async (): Promise<void> => {
    lastUsedToken = undefined
    // 撤销倒计时里已经提前连好的话，直接用那条连接发
    if (await sendWarm(account, envelope, raw, (tok) => { lastUsedToken = tok })) return
    const { transporter: t, accessToken } = await createTransport(account)
    lastUsedToken = accessToken
    try {
      await t.sendMail({ envelope, raw })
    } finally {
      t.close()
    }
  }

  try {
    await send()
  } catch (err) {
    if (account.auth.type === 'oauth2' && isAuthError(err) && lastUsedToken) {
      invalidateAccessToken(account.id, lastUsedToken)
      try {
        await send()
      } catch (err2) {
        throw sendError(err2, account)
      }
    } else {
      throw sendError(err, account)
    }
  }

  try {
    hooks?.onAccepted?.()
  } catch {
    // 回调出错不影响发送结果
  }
  // 给谁发过信，下次写信时就能自动补全
  try {
    const list: { name: string; address: string }[] = []
    const re = /(?:"?([^"<,;]*?)"?\s*)?<([^<>\s]+@[^<>\s]+)>|([^\s,;<>"]+@[^\s,;<>"]+)/g
    let hit: RegExpExecArray | null
    while ((hit = re.exec(`${to}, ${cc}, ${bcc}`))) list.push({ name: (hit[1] || '').trim(), address: hit[2] || hit[3] })
    if (!hooks?.skipContacts) noteContacts(list, 'sent')
  } catch {
    // 记不下来也不影响发信
  }

  // 下面这些失败了不影响「已发出」这个结果
  let savedToSent = false
  if (account.appendSent) {
    try {
      const sent = await findSpecialPath(account, 'sent')
      if (sent) {
        await appendMessage(account, sent, raw, ['\\Seen'])
        savedToSent = true
      }
    } catch (err) {
      console.warn('保存到已发送失败', err)
    }
  }
  if (msg.replyTo) {
    // 回复时可能换了发件账号，「已回复」要标在原邮件所在的账号上
    const owner = (msg.replyTo.accountId && getAccount(msg.replyTo.accountId)) || account
    setFlag(owner, msg.replyTo.folder, msg.replyTo.uid, 'answered', true).catch(() => undefined)
  }
  return { savedToSent }
}
