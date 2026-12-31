import { h, type Session } from 'koishi'
import type { HandlerContext } from './handlers'
import { commitBatch, planBatch, resolveBatch, type BackupSettings, type Batch } from './services/batch'
import { scope, canManage, denied, kinds, preferences, validatePreferences } from './services/preferences'

const MAX_BYTES = 2 * 1024 * 1024
type Options = { preview?: boolean; replace?: boolean; settings?: boolean }
type Pending = { batch: Batch; snapshot: string; expires: number }

function key(session: Session) {
  return JSON.stringify([session.platform, session.selfId, scope(session).channelId, session.userId])
}

function parseSettings(data: unknown): BackupSettings {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('缺少设置')
  const { enabled, ...p } = data as BackupSettings
  if (enabled !== undefined && (!Array.isArray(enabled) || !enabled.every(k => kinds.includes(k)))) throw new Error('无效开关')
  return { ...validatePreferences(p), enabled }
}

export function parseBackup(raw: string, settings = false) {
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('备份过大')
  if (raw.startsWith('{')) {
    const data = JSON.parse(raw)
    if (data.version !== 1 || !Array.isArray(data.subscriptions)) throw new Error('格式错误')
    const ids = data.subscriptions.map((row: { tid?: unknown }) => {
      if (typeof row?.tid !== 'string') throw new Error('无效条目')
      return row.tid
    }) as string[]
    return { ids, settings: settings ? parseSettings(data.settings) : undefined }
  }
  if (settings) throw new Error('需要完整备份')
  const ids = raw.split(/[\s,，、;；]+/).filter(Boolean)
  if (!ids.length) throw new Error('清单为空')
  return { ids }
}

// 仅读取适配器传递的附件，不接受用户输入的文件路径或下载地址。
async function readAttachment(deps: HandlerContext, session: Session) {
  const file = [...(session.quote?.elements ?? []), ...(session.elements ?? [])].find(el => el.type === 'file')
  const src = file?.attrs.src ?? file?.attrs.url
  if (typeof src !== 'string') return ''
  if (/^data:application\/json;base64,/i.test(src)) {
    if (src.length > MAX_BYTES * 2) throw new Error('附件过大')
    return Buffer.from(src.slice(src.indexOf(',') + 1), 'base64').toString('utf8')
  }
  const url = new URL(src)
  if (url.protocol !== 'https:' || await deps.ctx.http.isLocal(src)) throw new Error('不支持此附件来源')
  const stream = await deps.ctx.http.get(src, { responseType: 'stream', redirect: 'error', timeout: 10000 })
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('附件过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export class BackupCommands {
  private pending = new Map<string, Pending>()
  constructor(private deps: HandlerContext) {}

  async export(session: Session<'authority'>, options: { json?: boolean; full?: boolean; text?: boolean }) {
    if (!canManage(session)) return denied
    const { platform, channelId } = scope(session)
    if (!channelId) return '无法识别会话。'
    const { digest } = this.deps
    const rows = await digest.listSubscriptions(platform, channelId)
    if (!options.json && !options.full) {
      if (!rows.length) return '当前会话暂无订阅。'
      const ids = rows.map(row => row.tid.replace(/^bgm:/, ''))
      for (let i = 0; i < ids.length; i += 100) {
        await session.send(h.text('番剧导入 ' + ids.slice(i, i + 100).join(',')))
      }
      return
    }
    const channel = await digest.getChannel(platform, channelId)
    const settings = options.full ? {
      ...preferences(channel), enabled: kinds.filter(kind => channel?.[`${kind}Enabled`]),
    } : undefined
    const json = JSON.stringify({
      version: 1, subscriptions: rows.map(({ tid, title }) => ({ tid, title })), settings,
    })
    if (options.text) return h.text(json)
    const file = h.file(Buffer.from(json), 'application/json')
    file.attrs.title = 'anime-schedule-backup.json'
    try {
      const sent = await session.send(file)
      if (sent?.length) return
    } catch {
      // 部分 QQ 适配器不支持文件。
    }
    return json.length <= 3000 ? h.text(json) : '文件发送失败，请使用「番剧导出」分段导出订阅代码。'
  }

  async import(session: Session<'authority'>, input: string, options: Options) {
    if (!canManage(session)) return denied
    if (!scope(session).channelId || !session.userId) return '无法识别会话或用户。'
    const id = key(session)
    this.pending.delete(id)
    let parsed: ReturnType<typeof parseBackup>
    try {
      const raw = (input.trim().startsWith('<file') || !input.trim() ? await readAttachment(this.deps, session) : input).trim()
      if (!raw) return '请在指令后粘贴 ID 清单、JSON，或引用 JSON 文件。选项写在数据前。'
      parsed = parseBackup(raw, options.settings)
    } catch {
      return '无法读取备份。请检查版本、格式和附件大小（最多 2 MB），恢复设置需要完整备份。也可直接粘贴 JSON。'
    }
    const { ctx, digest, config } = this.deps
    await digest.index.ensure()
    const batch = { ...resolveBatch(this.deps, parsed.ids), replace: options.replace, settings: parsed.settings }
    if (!options.preview && !options.replace && !options.settings) return h.text(await commitBatch(this.deps, session, batch))
    const plan = await planBatch(ctx.database, session, batch, config.range.maxPerChannel)
    const lines = ['导入预览', ...plan.preview]
    if (plan.blocked) lines.push('无法导入，请先修正数据。')
    else if (options.preview) lines.push('仅预览，未写入。')
    else {
      const pending = { batch, snapshot: plan.snapshot, expires: Date.now() + 60000 }
      this.pending.set(id, pending)
      ctx.setTimeout(() => {
        if (this.pending.get(id) === pending) this.pending.delete(id)
      }, 60000)
      lines.push('确认后将覆盖相应数据。请在 60 秒内发送「确认导入」。')
    }
    return h.text(lines.join('\n'))
  }

  async confirm(session: Session<'authority'>) {
    if (!canManage(session)) return denied
    if (!scope(session).channelId || !session.userId) return '无法识别会话或用户。'
    const id = key(session)
    const pending = this.pending.get(id)
    this.pending.delete(id)
    if (!pending || pending.expires <= Date.now()) return '没有待确认的导入，或已超时。'
    return h.text(await commitBatch(this.deps, session, pending.batch, pending.snapshot))
  }
}
