import type { Bot, Context, Logger } from 'koishi'
import { h } from 'koishi'
import { LOG_MESSAGES } from '../constants'
import type { Config } from '../config'
import type { AnimeChannel, Digest, DigestKind } from '../types'
import { buildForward, renderText } from '../render/text'
import { errorMessage } from '../utils'

/** 推送记录的保留时间，超过后可以被清理 */
export const DISPATCH_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

/** 去重键：同一目标、同一通知类型下唯一 */
export function digestKey(kind: DigestKind, date: string): string {
  return `digest:${kind}:${date}`
}

/** 开播提醒的去重键：同一部作品的同一场次只提醒一次 */
export function updateKey(tid: string, atMs: number): string {
  return `update:${tid}:${atMs}`
}

/**
 * 文本形态的投递，按平台能力选择普通文本或合并转发。
 * 合并转发的依据是适配器是否声明 `message.forward`，同时要求处于群聊：私聊里没有意义。
 */
export async function sendTextDigest(
  bot: Bot | undefined,
  guildId: string,
  config: Config,
  digest: Digest,
): Promise<h.Fragment> {
  const canForward = config.output.useForward && !!guildId && !!bot?.supports('message.forward')
  if (!canForward) return renderText(config, digest)
  return buildForward(config, digest)
}

/** 未完成的发送超过五分钟后允许重新抢占，旧发送者只能修改自己的记录。 */
const LEASE_MS = 5 * 60_000

export class DispatchGuard {
  constructor(
    private ctx: Context,
    private logger: Logger,
  ) {}

  /** 唯一索引仲裁并发插入。仅已确认发送的记录返回 null，其他错误由调度器重试。 */
  async reserve(platform: string, channelId: string, digestKind: DigestKind, dedupeKey: string): Promise<number | null> {
    const key = { platform, channelId, digestKind, dedupeKey }
    const [row] = await this.ctx.database.get('anime_dispatch', key)
    if (row) {
      if (!row.pending) return null
      if (Date.now() - row.dispatchedAt < LEASE_MS) throw new Error('其他发送任务正在处理')
      await this.ctx.database.remove('anime_dispatch', { id: row.id, pending: true })
      // 删除前原任务可能已完成。
      const [current] = await this.ctx.database.get('anime_dispatch', key)
      if (current && !current.pending) return null
    }
    try {
      const claim = await this.ctx.database.create('anime_dispatch', {
        ...key, dispatchedAt: Date.now(), pending: true,
      })
      return claim.id
    } catch (error) {
      const [current] = await this.ctx.database.get('anime_dispatch', key)
      if (current && !current.pending) return null
      throw error
    }
  }

  async complete(id: number): Promise<void> {
    try {
      await this.ctx.database.set('anime_dispatch', { id, pending: true }, {
        pending: false, dispatchedAt: Date.now(),
      })
    } catch (error) {
      // 消息已被平台接收，不能走发送失败的释放和重试流程。
      this.logger.error('[dispatch] 消息已送达，但记录 %d 确认失败: %s', id, errorMessage(error))
    }
  }

  async release(id: number): Promise<void> {
    try {
      await this.ctx.database.remove('anime_dispatch', { id, pending: true })
    } catch (error) {
      this.logger.warn('[dispatch] 释放记录 %d 失败: %s', id, errorMessage(error))
    }
  }

  /** 清理过期记录，避免表无限增长 */
  async cleanup(): Promise<void> {
    try {
      const removed = await this.ctx.database.remove('anime_dispatch', {
        dispatchedAt: { $lt: Date.now() - DISPATCH_RETENTION_MS },
      })
      if (removed.removed) this.logger.debug('[dispatch] 已清理过期推送记录: %d 条', removed.removed)
    } catch (error) {
      this.logger.warn('[dispatch] %s', LOG_MESSAGES.cleanupFailed, error)
    }
  }
}

/** 把构建好的推送投递到指定频道，图片渲染失败时降级为文本 */
export class Dispatcher {
  constructor(
    private ctx: Context,
    private config: Config,
    private logger: Logger,
    private renderDigest: (digest: Digest) => Promise<Buffer>,
  ) {}

  async deliver(channel: AnimeChannel, digest: Digest): Promise<void> {
    const bot = this.findBot(channel)
    if (this.config.output.format === 'image') {
      let buffer: Buffer | undefined
      try {
        buffer = await this.renderDigest(digest)
      } catch (error) {
        this.logger.warn('[dispatch] 出图失败，改用文本发送: %s', errorMessage(error))
      }
      if (buffer) return this.send(channel, h.image(buffer, 'image/jpeg'), bot)
    }
    const content = await sendTextDigest(bot, channel.guildId, this.config, digest)
    await this.send(channel, content, bot)
  }

  /**
   * 投递一条消息。受理机器人找不到时（`botId` 已下线或换号）本来就走广播；`sendMessage` 自身
   * 失败也要退到广播一次：适配器与平台的连接可能只是暂时不可用（如 NapCat / OneBot 端没起来），
   * 此时同一频道上其它已连接的分身仍能把消息发出去。两条路都失败才向上抛，由调用方释放去重记录。
   */
  async send(channel: Pick<AnimeChannel, 'platform' | 'channelId' | 'botId'>, content: h.Fragment, bot = this.findBot(channel)): Promise<void> {
    const scope = [`${channel.platform}:${channel.channelId}`]
    if (bot) {
      try {
        const ids = await bot.sendMessage(channel.channelId, content)
        if (!ids.length) throw new Error('机器人未返回消息 ID')
        return
      } catch (error) {
        this.logger.debug(
          '[dispatch] 受理机器人 (%s) 发送失败，改用广播: %s',
          channel.botId,
          errorMessage(error),
        )
      }
    } else {
      this.logger.debug('[dispatch] 找不到受理机器人（%s），改用广播发送', channel.botId)
    }
    const ids = await this.ctx.broadcast(scope, content)
    if (!ids.length) throw new Error('广播未返回消息 ID')
  }

  private findBot(channel: Pick<AnimeChannel, 'platform' | 'botId'>): Bot | undefined {
    return this.ctx.bots.find((item) => item.platform === channel.platform && item.selfId === channel.botId)
  }
}
