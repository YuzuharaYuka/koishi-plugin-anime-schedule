import { ChangeMonitor } from './changes'
import { dueAt, effective, kinds, preferences, type Kind } from './preferences'
import { h } from 'koishi'
import type { Context, Logger } from 'koishi'
import { DIGEST_LABELS, getMessages } from '../constants'
import type { Config } from '../config'
import type { Digest, DigestItem, DigestKind, AnimeChannel } from '../types'
import type { DigestService } from './digest'
import type { Dispatcher, DispatchGuard } from './dispatch'
import { digestKey, updateKey } from './dispatch'
import { formatClock, formatDate, getSeasonStartMonth, today } from '../utils/time'

const RETRY_MINUTES = [1, 5, 15]

interface Retry {
  at: number
  attempt: number
}

function channelKey(channel: Pick<AnimeChannel, 'platform' | 'channelId'>): string {
  return JSON.stringify([channel.platform, channel.channelId])
}

/** 一次调度里单个推送类型的结果，用于日志汇总 */
interface PushResult {
  kind: DigestKind
  targets: number
  sent: number
  skipped: number
  failed: number
}

/**
 * 定时推送调度。对表而不是用长定时器：所有时刻按配置时区换算，服务器时区、夏令时与休眠都
 * 不会让推送漂移。判定只要求「当天该时刻已过」，因此进程在推送时刻之后启动也能补上；
 * 当天是否真的发过由 `DispatchGuard` 的唯一键决定。
 */
export class Scheduler {
  private changes = new ChangeMonitor()
  private timer: (() => void) | null = null
  private running = false
  private lastMinuteKey = ''
  private lastReminderAt = 0
  private date = ''
  private readonly handled = new Set<string>()
  private readonly wake = new Map<Kind, number>()
  private readonly queryAttempts = new Map<Kind, number>()
  private revision = 0
  private readonly retries = new Map<string, Retry>()

  constructor(
    private ctx: Context,
    private config: Config,
    private logger: Logger,
    private digest: DigestService,
    private dispatcher: Dispatcher,
    private guard: DispatchGuard,
    private warmCovers?: (digest: Digest) => Promise<void>,
  ) {}

  start(): void {
    this.timer = this.ctx.setInterval(() => void this.tick(), 30 * 1000)
    this.logger.debug('[scheduler] 调度已启动，推送时刻按 %s 计算', this.config.timeZone)
  }

  stop(): void {
    if (this.timer) {
      this.timer()
      this.timer = null
    }
  }

  /** 每 30 秒对表一次，同一分钟内只跑一轮 */
  private async tick(): Promise<void> {
    const now = Date.now()
    const minuteKey = `${formatDate(now, this.config.timeZone)} ${formatClock(now, this.config.timeZone)}`
    if (minuteKey === this.lastMinuteKey) return
    this.lastMinuteKey = minuteKey
    await this.runDue(now)
  }

  private async runDue(now: number): Promise<void> {
    if (this.running) {
      this.logger.debug('[scheduler] 上一轮调度尚未结束，跳过本次触发')
      return
    }
    this.running = true
    try {
      const due = this.dueKinds(now)
      const reminder = this.reminderDue(now)
      for (const kind of due) await this.pushKind(kind, now)
      if (reminder) await this.pushUpdateReminders(now)
    } catch (error) {
      this.logger.error('[scheduler] 调度执行失败:', error)
    } finally {
      this.running = false
    }
  }

  /**
   * 开播提醒的独立轮询间隔：调度器对表更频繁，但提醒没必要，实际频率由
   * `updatePollMinutes` 控制（默认 10 分钟）。
   */
  private reminderDue(now: number): boolean {
    const interval = this.config.schedule.updatePollMinutes * 60 * 1000
    if (this.lastReminderAt !== 0 && now - this.lastReminderAt < interval) return false
    this.lastReminderAt = now
    return true
  }

  // 只在下一个群到点、失败重试或设置变化后重新查询频道。
  invalidate(): void {
    this.revision++
    this.wake.clear()
  }

  private dueKinds(now: number): Kind[] {
    const date = today(this.config.timeZone, now)
    return kinds.filter(kind => this.config.push[`${kind}Enabled`]
      && (kind !== 'season' || this.isSeasonStart(date))
      && (this.date !== date || now >= (this.wake.get(kind) ?? 0)))
  }

  /** 本地日期是否是季度首日（1 / 4 / 7 / 10 月的 1 日） */
  private isSeasonStart(date: string): boolean {
    const [year, month, day] = date.split('-').map(Number)
    return day === 1 && getSeasonStartMonth(month) === month && year > 0
  }

  async pushKind(kind: Kind, now = Date.now()): Promise<PushResult> {
    const result: PushResult = { kind, targets: 0, sent: 0, skipped: 0, failed: 0 }
    const date = today(this.config.timeZone, now)
    if (date !== this.date) {
      this.date = date
      this.handled.clear()
      this.retries.clear()
      this.queryAttempts.clear()
      this.wake.clear()
    }
    if (now < (this.wake.get(kind) ?? 0)) return result
    const revision = this.revision
    const schedule = (at: number) => {
      if (revision === this.revision) this.wake.set(kind, Math.min(this.wake.get(kind) ?? Infinity, at))
    }
    this.wake.set(kind, Infinity)
    const queryFailures = this.queryAttempts.get(kind) ?? 0
    let channels: AnimeChannel[]
    try {
      channels = await this.enabledChannels(kind)
      this.queryAttempts.delete(kind)
    } catch (error) {
      result.failed++
      const attempt = queryFailures
      const minutes = RETRY_MINUTES[Math.min(attempt, RETRY_MINUTES.length - 1)]
      this.logger.warn('[push] %s查询推送目标失败，%d 分钟后重试', DIGEST_LABELS[kind], minutes, error)
      this.queryAttempts.set(kind, attempt + 1)
      // 查询故障不应让尚未到点的其他群整天停发。
      schedule(now + minutes * 60000)
      return result
    }
    if (!channels.length) {
      this.logger.debug('[push] %s 无启用的推送目标', DIGEST_LABELS[kind])
      return result
    }

    const key = digestKey(kind, date)

    const warming = new Set<number>()
    for (const channel of channels) {
      const id = kind + channelKey(channel)
      if (this.handled.has(id)) continue
      const settings = effective(this.config, preferences(channel))
      if (JSON.parse(channel.skipDates || '{}')[kind] === date) continue
      const retry = this.retries.get(id)
      const at = Math.max(retry?.at ?? 0, dueAt(kind, date, settings, this.config.timeZone))
      if (at > now) {
        const warm = this.warmCovers
        if (!warm || retry || !Number.isFinite(at)) {
          schedule(at)
        } else if (at - now > 60000) {
          schedule(at - 60000)
        } else {
          schedule(at)
          // 同一时刻的全量推送只预热一次。订阅模式按群筛选，预热失败不影响正式发送。
          const only = settings.mode === 'subscribed'
          if (only || !warming.has(at)) {
            if (!only) warming.add(at)
            void this.digest.build(kind, channel.platform, channel.channelId, now, only)
              .then(warm)
              .catch(error => this.logger.debug('[push] 封面预热失败: %s', error))
          }
        }
        continue
      }
      this.handled.add(id)
      this.retries.delete(id)
      result.targets++
      let claim: number | null = null
      try {
        // 逐群构建，但除订阅标记外的部分由 `DigestService.shared()` 复用：订阅集合按
        // `platform:channelId` 算，「已订阅」气泡不能跨群复用，否则除第一个群以外都会
        // 显示第一个群的订阅标记
        const current = await this.digest.build(kind, channel.platform, channel.channelId, now, settings.mode === 'subscribed')
        if (!current.groups.length) {
          result.skipped++
          this.logger.debug('[push] %s: %s:%s 本次没有符合条件的作品，跳过', DIGEST_LABELS[kind], channel.platform, channel.channelId)
          continue
        }
        this.logger.debug('[push] 准备发送 %s 给 %s:%s', DIGEST_LABELS[kind], channel.platform, channel.channelId)
        claim = await this.guard.reserve(channel.platform, channel.channelId, kind, key)
        if (claim === null) {
          result.skipped++
          continue
        }
        await this.dispatcher.deliver(channel, current)
        await this.guard.complete(claim)
        result.sent++
      } catch (error) {
        result.failed++
        const attempt = (retry?.attempt ?? 0) + queryFailures
        const minutes = RETRY_MINUTES[attempt]
        if (minutes) {
          const at = now + minutes * 60000
          this.handled.delete(id)
          this.retries.set(id, { at, attempt: attempt + 1 })
          schedule(at)
        }
        if (claim !== null) await this.guard.release(claim)
        const retryHint = minutes ? `${minutes} 分钟后重试` : '本轮重试次数已用完'
        this.logger[minutes ? 'warn' : 'error']('[push] %s:%s 发送%s失败，%s', channel.platform, channel.channelId, DIGEST_LABELS[kind], retryHint, error)
      }
    }

    if (!result.targets) return result

    // 推送内容已经发完，评分过期的条目在后台补，不拖慢这一轮推送
    this.digest.localizer.kickScoreRefresh()

    if (result.sent === 0 && result.failed === 0) {
      this.logger.debug('[push] %s: 无内容或已推送，跳过本轮', DIGEST_LABELS[kind])
      return result
    }

    this.logger.info(
      '[push] %s 完成，目标 %d 个，成功 %d，跳过 %d，失败 %d',
      DIGEST_LABELS[kind],
      result.targets,
      result.sent,
      result.skipped,
      result.failed,
    )
    return result
  }

  private async enabledChannels(kind: DigestKind): Promise<AnimeChannel[]> {
    const field = kind === 'daily' ? 'dailyEnabled'
      : kind === 'night' ? 'nightEnabled'
        : kind === 'weekly' ? 'weeklyEnabled'
          : 'seasonEnabled'
    const rows = await this.ctx.database.get('anime_channel', { [field]: true } as never)
    // `enabled` 是后加的字段，老数据的 null 不能被当成「已关闭」；显式 false 才跳过。
    return rows.filter((row) => row.enabled !== false)
  }

  /**
   * 订阅作品的开播提醒。场次由周期规则推算，与定时列表推送面向不同时间点，也不受频道的列表
   * 开关影响：只要订阅作品的开播时刻落进提前量窗口，就提醒一次。
   */
  async pushUpdateReminders(now = Date.now()): Promise<PushResult> {
    const result: PushResult = { kind: 'sub', targets: 0, sent: 0, skipped: 0, failed: 0 }
    const lookaheadMs = this.config.schedule.updateLookaheadMinutes * 60 * 1000
    const windowEnd = now + lookaheadMs

    const rows = await this.ctx.database.get('anime_subscription', { enabled: true })
    // 按会话汇总偏好，避免每部订阅都查询一次频道表。
    const channels = rows.length ? await this.ctx.database.get('anime_channel', {}) : []
    const byKey = new Map(channels.map(row => [channelKey(row), row]))
    const channelOf = (row: typeof rows[number]) => byKey.get(channelKey(row))
    try {
      await this.changes.poll(this.config, rows, channelOf, this.digest, this.guard, this.dispatcher, this.logger, now)
    } catch (error) {
      this.logger.warn('[push] 播出变动检查失败:', error)
    }
    const subscriptions = rows.filter(row => effective(this.config, preferences(channelOf(row))).airing)
    if (!subscriptions.length) return result

    // 取数窗口按提前量放大：窗口从本地零点起算，固定取 2 天会在提前量更大时漏掉场次
    const days = Math.max(2, Math.ceil(this.config.schedule.updateLookaheadMinutes / 1440) + 1)
    const airings = (await this.digest.upcomingAirings(
      [...new Set(subscriptions.map((item) => item.tid))],
      days,
      now,
    )).filter((item) => item.atMs > now && item.atMs <= windowEnd)
    if (!airings.length) return result

    const byTid = new Map<string, DigestItem[]>()
    for (const item of airings) {
      const list = byTid.get(item.tid) ?? []
      list.push(item)
      byTid.set(item.tid, list)
    }
    const byChannel = new Map<string, { platform: string; channelId: string; items: Map<string, DigestItem[]> }>()
    for (const subscription of subscriptions) {
      const matches = byTid.get(subscription.tid)
      if (!matches) continue
      const key = channelKey(subscription)
      let bucket = byChannel.get(key)
      if (!bucket) {
        bucket = { platform: subscription.platform, channelId: subscription.channelId, items: new Map() }
        byChannel.set(key, bucket)
      }
      for (const item of matches) {
        // 同一时刻连播多话只抢占一次，消息里保留每一话。
        const key = updateKey(item.tid, item.atMs)
        const episodes = bucket.items.get(key) ?? []
        if (!episodes.some(ep => ep.episodeCount === item.episodeCount)) episodes.push(item)
        bucket.items.set(key, episodes)
      }
    }

    for (const bucket of byChannel.values()) {
      // 只订阅过、从未执行 `anime.on/off` 的群没有频道行，不能因此丢掉提醒
      result.targets++
      const claims: number[] = []
      try {
        const channel = byKey.get(channelKey(bucket))
        const fresh: DigestItem[] = []
        const sorted = [...bucket.items].sort(([, a], [, b]) => a[0].atMs - b[0].atMs)
        for (const [key, episodes] of sorted) {
          const id = await this.guard.reserve(bucket.platform, bucket.channelId, 'sub', key)
          if (id === null) continue
          claims.push(id)
          fresh.push(...episodes)
        }
        if (!fresh.length) {
          result.skipped++
          continue
        }

        // 与推送表同一套版式：首行时刻 + 集数，标题与提示各占一行
        const lines = fresh.map((item) => {
          const inMinutes = Math.max(0, Math.round((item.atMs - now) / 60000))
          const episode = item.recurring && item.episodeCount > 0
            ? getMessages(this.config.locale).episodeUnit(item.episodeCount)
            : ''
          const clock = item.date === today(this.config.timeZone, now) ? item.time : `${item.date} ${item.time}`
          const lead = episode ? `${clock} ${episode}` : clock
          return `${lead}\n  ${item.name}\n  还有约 ${inMinutes} 分钟开播`
        })
        const message = h.text([
          `即将开播 (${formatDate(now, this.config.timeZone)})`,
          ...lines,
        ].join('\n\n'))

        await this.dispatcher.send({ ...bucket, botId: channel?.botId ?? '' }, message)
        await Promise.all(claims.map(id => this.guard.complete(id)))
        result.sent++
      } catch (error) {
        result.failed++
        await Promise.all(claims.map(id => this.guard.release(id)))
        this.logger.warn('[push] 向 %s:%s 发送开播提醒失败:', bucket.platform, bucket.channelId, error)
      }
    }

    if (result.sent || result.failed) {
      this.logger.info(
        '[push] 开播提醒完成，目标 %d 个，成功 %d，跳过 %d，失败 %d',
        result.targets,
        result.sent,
        result.skipped,
        result.failed,
      )
    }
    return result
  }
}
