import type { Context, Session } from 'koishi'
import type { HandlerContext } from '../handlers'
import { channelPatch, scope, labels, kinds, preferencePatch, type Preferences, type Kind } from './preferences'

export type BackupSettings = Preferences & { enabled?: Kind[] }
export type Batch = {
  items: Map<string, string>
  invalid: string[]
  duplicates: number
  replace?: boolean
  settings?: BackupSettings
}

export function parseId(raw: string) {
  const match = /^(?:bgm:|id[:：])?(\d+)$/i.exec(raw.trim())
  const id = match && Number(match[1])
  return id && Number.isSafeInteger(id) ? 'bgm:' + id : null
}

export function resolveBatch(deps: HandlerContext, ids: string[]): Batch {
  const items = new Map<string, string>()
  const invalid: string[] = []
  let duplicates = 0
  for (const raw of ids) {
    const tid = parseId(raw)
    const entry = tid && deps.digest.index.bySubjectId(Number(tid.slice(4)))
    if (!tid || !entry) invalid.push(raw)
    else if (items.has(tid)) duplicates++
    else items.set(tid, entry.zhHans || entry.zhHant || entry.title)
  }
  return { items, invalid, duplicates }
}

export async function planBatch(db: Context['database'], session: Session, batch: Batch, limit: number) {
  const where = scope(session)
  const rows = await db.get('anime_subscription', where)
  const active = new Set(rows.filter(row => row.enabled).map(row => row.tid))
  const inactive = new Set(rows.filter(row => !row.enabled).map(row => row.tid))
  const additions = [...batch.items.keys()].filter(id => !active.has(id))
  const removed = batch.replace ? [...active].filter(id => !batch.items.has(id)) : []
  const restored = additions.filter(id => inactive.has(id)).length
  const total = active.size + additions.length - removed.length
  const over = limit > 0 && total > limit
  const blocked = over || (!!batch.replace && !!batch.invalid.length)
  const summary = [
    `新增 ${additions.length - restored} 部，恢复 ${restored} 部，已有 ${batch.items.size - additions.length} 部`,
    `移除 ${removed.length} 部，重复 ${batch.duplicates} 项，无效 ${batch.invalid.length} 项`,
    `合计 ${total} 部`,
  ]
  if (batch.invalid.length) summary.push('无效或未收录  ' + batch.invalid.slice(0, 8).map(s => s.slice(0, 40)).join('、'))
  if (over) summary.push(`超出订阅上限 ${limit} 部，请减少条目后重试。`)
  const preview = [...summary]
  if (batch.settings) preview.push('将恢复群设置，覆盖当前自定义值。开启的定时表  ' + ((batch.settings.enabled?.map(kind => labels[kind]).join('、') ?? '保持不变') || '无'))
  const [channel] = batch.settings ? await db.get('anime_channel', where) : []
  const snapshot = JSON.stringify([[...active].sort(), channel])
  return { additions, removed, summary, preview, blocked, snapshot, channel }
}

// 只在确认时重新读取并提交，等待用户回复期间不持有数据库事务。
export async function commitBatch(deps: HandlerContext, session: Session, batch: Batch, snapshot?: string, compact = false) {
  const where = scope(session)
  if (!where.channelId) return '无法识别会话。'
  let result = '写入失败，请稍后重试。'
  await deps.ctx.database.withTransaction(async db => {
    const plan = await planBatch(db, session, batch, deps.config.range.maxPerChannel)
    if (snapshot && plan.snapshot !== snapshot) {
      result = '本会话的订阅或设置已有变化，请重新导入。'
      return
    }
    if (plan.blocked) {
      result = ['未写入', ...plan.summary].join('\n')
      return
    }
    if (plan.removed.length) await db.set('anime_subscription', { ...where, tid: { $in: plan.removed } }, { enabled: false })
    for (let i = 0; i < plan.additions.length; i += 100) {
      await db.upsert('anime_subscription', plan.additions.slice(i, i + 100).map(tid => ({
        ...where, tid, title: batch.items.get(tid)!, enabled: true,
      })), ['platform', 'channelId', 'tid'])
    }
    if (batch.settings) {
      const { enabled, ...p } = batch.settings
      const switches = enabled && Object.fromEntries(kinds.map(kind => [kind + 'Enabled', enabled.includes(kind)]))
      await db.upsert('anime_channel', [{
        ...channelPatch(session), ...preferencePatch(deps.config, plan.channel ?? null, p), ...switches,
      }], ['platform', 'channelId'])
    }
    const names = plan.additions.slice(0, 8).map(id => batch.items.get(id)).join('、')
    if (compact && batch.items.size === 1 && !batch.invalid.length && !batch.duplicates) {
      const [name] = batch.items.values()
      result = names ? `已订阅《${name}》。` : `已订阅过《${name}》。`
      return
    }
    const lines = names ? ['已订阅  ' + names + (plan.additions.length > 8 ? ' 等' : '')] : []
    lines.push(...plan.summary)
    if (batch.settings) lines.push('已恢复群设置。')
    result = lines.join('\n')
  })
  if (batch.settings) deps.scheduler.invalidate()
  return result
}
