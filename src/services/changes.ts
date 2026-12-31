import { createHash } from 'node:crypto'
import { h, type Logger } from 'koishi'
import type { Config } from '../config'
import type { AiringState, AnimeSubscription, AnimeChannel } from '../types'
import { formatClock, formatDate } from '../utils/time'
import type { DispatchGuard, Dispatcher } from './dispatch'
import type { DigestService } from './digest'
import { effective, notices, preferences } from './preferences'

type Snapshot = Pick<AiringState, 'status' | 'nextEpisode' | 'airedEpisodes' | 'cachedAt'>

export function detectChange(before: Snapshot, current: Snapshot, now: number, minutes: number) {
  if (before.status !== 'HIATUS' && before.status !== 'RELEASING' && before.status !== 'NOT_YET_RELEASED') return
  const next = current.nextEpisode
  if (current.status === 'HIATUS') {
    if (before.status === 'RELEASING' || before.status === 'NOT_YET_RELEASED') return 'hiatus'
    return
  }
  if (!next || next.atMs <= now) return
  if (before.status === 'HIATUS' && current.status === 'RELEASING') return 'resume'
  const old = before.nextEpisode
  if (old && old.episode === next.episode && next.atMs - old.atMs >= minutes * 60000
    && (current.status === 'RELEASING' || current.status === 'NOT_YET_RELEASED')) return 'delay'
}

export class ChangeMonitor {
  private previous = new Map<number, Snapshot>()

  async poll(config: Config, rows: AnimeSubscription[], channel: (row: AnimeSubscription) => AnimeChannel | undefined,
    digest: DigestService, guard: DispatchGuard, dispatcher: Dispatcher, logger: Logger, now: number) {
    const watching = rows.filter(row => {
      const p = effective(config, preferences(channel(row)))
      return p.delay || p.hiatus || p.resume
    })
    const ids = new Set(watching.map(row => row.id))
    for (const id of this.previous.keys()) if (!ids.has(id)) this.previous.delete(id)
    if (!watching.length) return
    const states = await digest.subscriptionStates([...new Set(watching.map(row => row.tid))], now)
    const moment = (ms: number) => formatDate(ms, config.timeZone) + ' ' + formatClock(ms, config.timeZone)
    for (const row of watching) {
      const state = states.get(row.tid)
      const old = this.previous.get(row.id)
      if (!state || state.status === 'UNKNOWN' || (old && state.cachedAt <= old.cachedAt)) continue
      const { status, nextEpisode, airedEpisodes, cachedAt } = state
      // 短暂缺少排期时保留上次可比较的场次，复播等到有明确时间再发。
      if (old && (status === 'RELEASING' || status === 'NOT_YET_RELEASED')
        && (!nextEpisode || nextEpisode.atMs <= now || (old.status === 'HIATUS' && status !== 'RELEASING'))) continue
      const event = old && detectChange(old, state, now, config.push.delayMinutes)
      const target = channel(row)
      if (event && effective(config, preferences(target))[event]) {
        const lines = [`番剧${notices[event]}提醒`, `《${row.title || row.tid}》`]
        if (event === 'hiatus') {
          if (airedEpisodes) lines.push(`已播至第 ${airedEpisodes} 话`)
          lines.push(nextEpisode && nextEpisode.atMs > now ? '暂停播出，下一场排期  ' + moment(nextEpisode.atMs) : '暂停播出，复播时间待定。')
        } else if (nextEpisode) {
          lines.push(`第 ${nextEpisode.episode} 话`)
          const from = event === 'delay' ? old.nextEpisode!.atMs : now
          if (event === 'delay') lines.push('原定  ' + moment(from))
          lines.push((event === 'delay' ? '调整至  ' : '复播  ') + moment(nextEpisode.atMs))
          const minutes = Math.ceil((nextEpisode.atMs - from) / 60000)
          const duration = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60]
            .map((value, i) => value ? value + ['天', '小时', '分钟'][i] : '').filter(Boolean).join(' ')
          lines.push((event === 'delay' ? '预计推迟 ' : '距离播出还有 ') + duration)
        }
        const fingerprint = JSON.stringify([row.tid, event, airedEpisodes, event === 'hiatus' ? old.nextEpisode : nextEpisode])
        const key = 'change:' + createHash('sha256').update(fingerprint).digest('hex').slice(0, 32)
        let claim: number | null = null
        try {
          claim = await guard.reserve(row.platform, row.channelId, 'sub', key)
          if (claim !== null) {
            await dispatcher.send({ platform: row.platform, channelId: row.channelId, botId: target?.botId ?? '' }, h.text(lines.join('\n')))
            await guard.complete(claim)
          }
        } catch (error) {
          if (claim !== null) await guard.release(claim)
          logger.warn('[push] 播出变动提醒失败:', error)
          continue
        }
      }
      this.previous.set(row.id, { status, nextEpisode, airedEpisodes, cachedAt })
    }
  }
}
