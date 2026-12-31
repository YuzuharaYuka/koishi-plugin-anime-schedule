import type { Context, Logger } from 'koishi'

export function registerModels(ctx: Context): void {
  ctx.model.extend('anime_channel', {
    id: 'unsigned',
    platform: 'string',
    channelId: 'string',
    guildId: 'string',
    preferences: 'text',
    skipDates: 'text',
    botId: 'string',
    dailyEnabled: 'boolean',
    nightEnabled: 'boolean',
    weeklyEnabled: 'boolean',
    seasonEnabled: 'boolean',
    enabled: 'boolean',
  }, { autoInc: true })

  ctx.model.extend('anime_subscription', {
    id: 'unsigned',
    platform: 'string',
    channelId: 'string',
    tid: 'string',
    title: 'string',
    enabled: 'boolean',
  }, { autoInc: true })

  ctx.model.extend('anime_dispatch', {
    id: 'unsigned',
    platform: 'string',
    channelId: 'string',
    digestKind: 'string',
    dedupeKey: 'string',
    dispatchedAt: 'double',
  }, { autoInc: true })
}

// 旧库可能已有重复行。先按主键保留最新设置，再添加具名索引，兼容已建表的 SQLite。
export async function prepareStorage(ctx: Context, logger: Logger): Promise<void> {
  // SQLite 重建列类型时不能同时添加新列。等毫秒时间戳完成迁移，再补发送状态。
  await ctx.database.prepared()
  ctx.model.extend('anime_dispatch', { pending: { type: 'boolean', initial: false } })
  await ctx.database.prepared()
  const keys = {
    anime_channel: ['platform', 'channelId'],
    anime_subscription: ['platform', 'channelId', 'tid'],
    anime_dispatch: ['platform', 'channelId', 'digestKind', 'dedupeKey'],
  } as const
  for (const table of Object.keys(keys) as (keyof typeof keys)[]) {
    const columns = keys[table]
    const name = table + '_identity'
    const driver = ctx.database.select(table).driver
    const existing = (await driver.getIndexes(table)).find(index => index.name === name)
    if (existing?.unique && Object.keys(existing.keys).join() === columns.join()) continue

    const rows = await ctx.database.get(table, {})
    const latest = new Map<string, number>()
    const obsolete: number[] = []
    for (const row of rows) {
      const key = JSON.stringify(columns.map(field => Reflect.get(row, field)))
      const id = latest.get(key)
      if (id !== undefined) obsolete.push(Math.min(id, row.id))
      latest.set(key, Math.max(id ?? row.id, row.id))
    }
    if (obsolete.length) {
      logger.warn('[storage] %s 合并 %d 条重复记录，保留最大 ID', table, obsolete.length)
      for (let i = 0; i < obsolete.length; i += 500) {
        await ctx.database.remove(table, { id: { $in: obsolete.slice(i, i + 500) } })
      }
    }
    const index = {
      name,
      unique: true,
      keys: Object.fromEntries(columns.map(field => [field, 'asc'] as const)),
    }
    ctx.model.extend(table, {}, { indexes: [index] })
    // 等待驱动完成索引创建后才开放写入。
    await ctx.database.prepared()
  }
}
