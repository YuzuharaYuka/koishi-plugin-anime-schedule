import type { Context } from 'koishi'
import type { AnimeSubscription } from '../types'

export class SubscriptionStore {
  constructor(private ctx: Context) {}

  async listSubscriptions(platform: string, channelId: string): Promise<AnimeSubscription[]> {
    return this.ctx.database.get('anime_subscription', { platform, channelId, enabled: true })
  }

  async addSubscription(platform: string, channelId: string, tid: string, title: string): Promise<void> {
    await this.ctx.database.upsert('anime_subscription', [{
      platform,
      channelId,
      tid,
      title,
      enabled: true,
    }], ['platform', 'channelId', 'tid'])
  }

  /** 取消订阅：只把记录置为停用，保留历史名以便再次订阅时复用 */
  async removeSubscriptions(platform: string, channelId: string, tids: string[]): Promise<void> {
    if (!tids.length) return
    await this.ctx.database.set('anime_subscription', {
      platform,
      channelId,
      tid: { $in: tids },
    } as never, { enabled: false })
  }

  async clearSubscriptions(platform: string, channelId: string): Promise<number> {
    const rows = await this.listSubscriptions(platform, channelId)
    await this.ctx.database.set('anime_subscription', { platform, channelId }, { enabled: false })
    return rows.length
  }

  async disableFinished(resolve: (tids: string[]) => Promise<string[]>): Promise<number> {
    const rows = await this.ctx.database.get('anime_subscription', { enabled: true })
    if (!rows.length) return 0
    const finished = await resolve([...new Set(rows.map(row => row.tid))])
    if (!finished.length) return 0
    await this.ctx.database.set('anime_subscription', { tid: { $in: finished }, enabled: true }, { enabled: false })
    return finished.length
  }
}
