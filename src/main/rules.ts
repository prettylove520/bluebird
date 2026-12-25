// 邮件规则：新邮件到达（或用户点「现在运行」）时，按规则自动处理。规则在本机执行，不会存到邮箱服务器上
import type { Account, MailRule, MessageSummary, RuleAction, RuleCondition } from '../shared/types'
import { getData } from './userdata'
import { archiveMessage, deleteMessage, findSpecialPath, listMessages, moveMessage, setFlag } from './mail/service'

/** 规则要比对的内容 */
export interface RuleTarget {
  uid: number
  /** 发件人的名字和邮箱地址，小写 */
  from: string
  /** 收件人的名字和邮箱地址，小写 */
  to: string
  subject: string
}

const MAX_RULES = 100
const MAX_CONDITIONS = 10
const MAX_ACTIONS = 6
const FIELDS = ['from', 'to', 'subject']
const ACTIONS = ['markRead', 'star', 'move', 'archive', 'trash', 'silent']

const clip = (v: unknown, n: number): string => (typeof v === 'string' ? v.trim().slice(0, n) : '')

/** 界面传来的规则不可信：只留下认识的字段，数量和长度都限制一下 */
export function cleanRules(input: unknown): MailRule[] {
  if (!Array.isArray(input)) return []
  const out: MailRule[] = []
  for (const r of input.slice(0, MAX_RULES) as Partial<MailRule>[]) {
    if (!r || typeof r !== 'object') continue
    const conditions: RuleCondition[] = []
    for (const c of (Array.isArray(r.conditions) ? r.conditions : []).slice(0, MAX_CONDITIONS)) {
      if (!c || !FIELDS.includes(c.field)) continue
      conditions.push({ field: c.field, value: clip(c.value, 200) })
    }
    const actions: RuleAction[] = []
    for (const a of (Array.isArray(r.actions) ? r.actions : []).slice(0, MAX_ACTIONS)) {
      if (!a || !ACTIONS.includes(a.type)) continue
      if (actions.some((x) => x.type === a.type)) continue
      actions.push(a.type === 'move' ? { type: 'move', target: clip(a.target, 500) } : { type: a.type })
    }
    out.push({
      id: clip(r.id, 80) || Math.random().toString(36).slice(2),
      name: clip(r.name, 60),
      enabled: r.enabled !== false,
      accountId: clip(r.accountId, 80),
      match: r.match === 'any' ? 'any' : 'all',
      conditions,
      actions
    })
  }
  return out
}

/** 条件有没有写完整（空条件不算，避免一条空规则把所有邮件都处理了） */
function usable(r: MailRule): boolean {
  return r.enabled && r.conditions.length > 0 && r.conditions.every((c) => c.value.trim()) && r.actions.length > 0 && r.actions.every((a) => a.type !== 'move' || !!a.target)
}

export function ruleMatches(rule: MailRule, t: RuleTarget): boolean {
  const test = (c: RuleCondition): boolean => {
    const hay = c.field === 'from' ? t.from : c.field === 'to' ? t.to : t.subject.toLowerCase()
    return hay.includes(c.value.trim().toLowerCase())
  }
  return rule.match === 'any' ? rule.conditions.some(test) : rule.conditions.every(test)
}

export interface RuleOutcome {
  /** 已经离开收件箱的（移动、归档、删除） */
  gone: Set<number>
  /** 不用再弹通知的（已读、不弹通知，以及离开收件箱的） */
  quiet: Set<number>
  /** 实际处理了多少封 */
  handled: number
}

/** 对一批邮件执行规则。某条规则失败（比如目标文件夹没了）不影响其余的 */
export async function applyRules(
  account: Account,
  folder: string,
  targets: RuleTarget[],
  signal?: AbortSignal
): Promise<RuleOutcome> {
  const outcome: RuleOutcome = { gone: new Set(), quiet: new Set(), handled: 0 }
  const rules = (getData().rules || []).filter((r) => usable(r) && (!r.accountId || r.accountId === account.id))
  if (!rules.length || !targets.length) return outcome

  // 先算出每封邮件要做什么，再按动作分组一次做完，少发几次请求
  const seen: number[] = []
  const star: number[] = []
  const moves = new Map<string, number[]>()
  const archive: number[] = []
  const trash: number[] = []
  const silentOnly = new Set<number>()
  for (const t of targets) {
    for (const rule of rules) {
      if (!ruleMatches(rule, t)) continue
      let left = false
      for (const a of rule.actions) {
        if (a.type === 'markRead') {
          seen.push(t.uid)
        } else if (a.type === 'silent') {
          outcome.quiet.add(t.uid)
          silentOnly.add(t.uid)
        } else if (a.type === 'star') star.push(t.uid)
        else if (a.type === 'move' && a.target && a.target !== folder && !left) {
          // 目标等于当前文件夹时不产生实际移动，避免误加入 gone/quiet 导致新邮件隐身
          moves.set(a.target, [...(moves.get(a.target) || []), t.uid])
          left = true
        } else if (a.type === 'archive' && !left) {
          archive.push(t.uid)
          left = true
        } else if (a.type === 'trash' && !left) {
          trash.push(t.uid)
          left = true
        }
      }
      // 邮件已经被规划移走，后面的规则不用再看了
      if (left) break
    }
  }

  const succeeded = new Set<number>(silentOnly)
  const run = async (
    what: string,
    fn: (batch: number[]) => Promise<unknown>,
    uids: number[],
    onOk?: (u: number) => void
  ): Promise<void> => {
    const uniq = [...new Set(uids)]
    if (!uniq.length || signal?.aborted) return
    try {
      await fn(uniq)
      for (const u of uniq) {
        succeeded.add(u)
        onOk?.(u)
      }
      return
    } catch (err) {
      if (uniq.length === 1 || (err as { folderLevel?: boolean }).folderLevel) {
        console.warn(`[规则 ${account.email}] ${what}失败：`, (err as Error).message)
        return
      }
      console.warn(`[规则 ${account.email}] 批量${what}失败，降级逐封尝试：`, (err as Error).message)
    }
    // 批处理失败时降级逐封执行，防止单封已被其他端移走的 UID 阻断整批规则
    for (const u of uniq) {
      if (signal?.aborted) return
      try {
        await fn([u])
        succeeded.add(u)
        onOk?.(u)
      } catch (err) {
        console.warn(`[规则 ${account.email}] UID ${u} ${what}失败：`, (err as Error).message)
      }
    }
  }

  // 先做标记，再做移动（移走以后原来的编号就不在这个文件夹里了）
  await run('标为已读', (b) => setFlag(account, folder, b, 'seen', true), seen, (u) => outcome.quiet.add(u))
  await run('加星标', (b) => setFlag(account, folder, b, 'flagged', true), star)
  for (const [target, uids] of moves) {
    await run('移动', (b) => moveMessage(account, folder, b, target), uids, (u) => {
      outcome.gone.add(u)
      outcome.quiet.add(u)
    })
  }
  await run(
    '归档',
    async (b) => {
      const ok = await archiveMessage(account, folder, b)
      if (!ok) throw Object.assign(new Error('这个邮箱没有归档文件夹'), { folderLevel: true })
    },
    archive,
    (u) => {
      outcome.gone.add(u)
      outcome.quiet.add(u)
    }
  )
  // 规则只把邮件移到「已删除」，绝不彻底删除：找不到「已删除」文件夹时（deleteMessage 会直接彻底删）宁可不删
  await run(
    '删除',
    async (b) => {
      const bin = await findSpecialPath(account, 'trash')
      if (!bin || bin === folder) {
        throw Object.assign(new Error('这个邮箱没找到「已删除」文件夹，为了不误删，规则没有删除邮件'), { folderLevel: true })
      }
      await deleteMessage(account, folder, b)
    },
    trash,
    (u) => {
      outcome.gone.add(u)
      outcome.quiet.add(u)
    }
  )

  outcome.handled = succeeded.size
  if (outcome.handled) console.warn(`[规则 ${account.email}] 处理了 ${outcome.handled} 封新邮件`)
  return outcome
}

const summaryTarget = (m: MessageSummary): RuleTarget => ({
  uid: m.uid,
  from: m.from.map((a) => `${a.name || ''} ${a.address || ''}`.trim()).join(' ').toLowerCase(),
  to: m.to.map((a) => `${a.name || ''} ${a.address || ''}`.trim()).join(' ').toLowerCase(),
  subject: m.subject || ''
})

/** 对收件箱里现有的邮件（最新的一页）运行一次规则，返回处理的数量 */
export async function runOnInbox(account: Account): Promise<number> {
  const page = await listMessages(account, 'INBOX')
  const out = await applyRules(account, 'INBOX', page.messages.map(summaryTarget))
  return out.handled
}
