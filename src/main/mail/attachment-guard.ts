// 发信附件路径授权白名单：只允许用户经由系统文件选择框、原生拖放（isTrusted）
// 或启动时本机已有草稿/定时队列登记过的普通文件作为附件发送，阻断渲染进程任意读盘外发。

import { app } from 'electron'
import { realpathSync, statSync } from 'fs'
import { isAbsolute, relative, sep } from 'path'
import type { ComposeAttachment, UserData } from '../../shared/types'

const authorized = new Set<string>()
const MAX_AUTHORIZED = 2000

/** 规范化并确认路径指向普通文件；数据目录内仅允许显式选中的日志/诊断文件 */
function resolveSafeFile(p: string): string | null {
  if (typeof p !== 'string' || !p.trim()) return null
  try {
    if (!statSync(p).isFile()) return null
    const real = realpathSync(p)
    const data = realpathSync(app.getPath('userData'))
    const rel = relative(data.toLowerCase(), real.toLowerCase())
    const insideUserData = rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    if (insideUserData && !/\.(log|txt|zip)$/.test(rel)) return null
    return real.toLowerCase()
  } catch {
    return null
  }
}

/** 登记用户显式选定（文件对话框或原生拖放）的附件路径 */
export function authorizeAttachmentPath(p: string): boolean {
  const real = resolveSafeFile(p)
  if (!real) return false
  if (authorized.size >= MAX_AUTHORIZED) {
    const oldest = authorized.values().next().value
    if (oldest !== undefined) authorized.delete(oldest)
  }
  authorized.add(real)
  return true
}

/** 校验该本地文件是否可作为邮件附件发送 */
export function isAuthorizedAttachment(p: string): boolean {
  const real = resolveSafeFile(p)
  return !!real && authorized.has(real)
}

/** 启动时从本机既有 state.json 预登记未发出的草稿与定时邮件里的本地附件 */
export function seedAuthorizedAttachments(data: UserData): void {
  const register = (list?: ComposeAttachment[]): void => {
    if (!Array.isArray(list)) return
    for (const a of list) {
      if (a?.path) authorizeAttachmentPath(a.path)
    }
  }
  for (const d of data.drafts || []) register(d.attachments)
  for (const s of data.scheduled || []) register(s.message?.attachments)
}

/** 校验一组附件里的本地路径是否全部经过授权 */
export function assertAttachmentsAuthorized(attachments?: ComposeAttachment[]): void {
  if (!Array.isArray(attachments)) return
  for (const a of attachments) {
    if (a?.path && !isAuthorizedAttachment(a.path)) {
      throw new Error(`附件「${a.filename || '未命名'}」未通过本机文件选择或拖放授权，已拒绝发送`)
    }
  }
}
