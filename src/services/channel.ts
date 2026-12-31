import type { Context } from 'koishi'
import type { AnimeChannel } from '../types'

export class ChannelStore {
  constructor(private ctx: Context) {}

  async getChannel(platform: string, channelId: string): Promise<AnimeChannel | null> {
    const rows = await this.ctx.database.get('anime_channel', { platform, channelId })
    return rows[0] ?? null
  }

  async ensureChannel(channel: Omit<AnimeChannel, 'id'>): Promise<void> {
    await this.ctx.database.upsert('anime_channel', [channel], ['platform', 'channelId'])
  }

  async setKinds(
    platform: string,
    channelId: string,
    patch: Partial<Pick<AnimeChannel, 'dailyEnabled' | 'nightEnabled' | 'weeklyEnabled' | 'seasonEnabled'>>,
  ): Promise<void> {
    await this.ctx.database.set('anime_channel', { platform, channelId }, patch)
  }
}
