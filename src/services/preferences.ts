import type { Session } from 'koishi'
import type { AnimeChannel } from '../types'
import type { Config } from '../config'
import { addDays, getSeasonStartMonth, parseClock, resolveClockMs, today } from '../utils/time'

export const kinds = ['daily', 'night', 'weekly', 'season'] as const
export type Kind = typeof kinds[number]
export const labels = { daily: '每日', night: '深夜', weekly: '每周', season: '季度' }
export const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export const notices = { airing: '开播', delay: '延期', hiatus: '停播', resume: '复播' }
export type Notice = keyof typeof notices
export const noticeKeys = Object.keys(notices) as Notice[]
export type Preferences = Partial<Record<`${Kind}Time`, string> & Record<Notice, boolean> & {
  weeklyDay: number
  mode: 'all' | 'subscribed'
}>

export function canManage(session: Session<'authority'>): boolean {
  if (session.isDirect || (session.user?.authority ?? 0) >= 3) return true
  const roles = session.event.member?.roles ?? []
  const role = (session as Session & { onebot?: { sender?: { role?: string } } }).onebot?.sender?.role
  return [...roles, role].some(value => value === 'owner' || value === 'admin' || value === 'administrator')
}

export const denied = '仅群主、群管理员或 Koishi 权限等级 3 及以上的用户可执行此操作。'

export function validatePreferences(input: unknown): Preferences {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置格式错误')
  for (const [key, value] of Object.entries(input)) {
    const valid = key === 'mode' ? value === 'all' || value === 'subscribed'
      : key === 'weeklyDay' ? typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6
      : noticeKeys.includes(key as Notice) ? typeof value === 'boolean'
      : kinds.some(k => key === k + 'Time') && typeof value === 'string' && !!parseClock(value)
    if (!valid) throw new Error('设置字段无效')
  }
  return input
}

export function preferences(row?: AnimeChannel | null): Preferences {
  return row?.preferences ? validatePreferences(JSON.parse(row.preferences)) : {}
}

export function effective(config: Config, p: Preferences) {
  const { schedule, push } = config
  return {
    dailyTime: schedule.dailyTime, nightTime: schedule.nightTime, weeklyTime: schedule.weeklyTime,
    seasonTime: schedule.seasonTime, weeklyDay: schedule.weeklyWeekday, mode: push.mode,
    delay: push.changeReminderEnabled, hiatus: push.changeReminderEnabled, resume: push.changeReminderEnabled,
    ...p, airing: push.updateReminderEnabled && (p.airing ?? true),
  }
}

export function dueAt(kind: Kind, date: string, settings: ReturnType<typeof effective>, zone: string): number {
  if (kind === 'weekly' && new Date(date).getUTCDay() !== settings.weeklyDay) return Infinity
  if (kind === 'season') {
    const [, month, day] = date.split('-').map(Number)
    if (day !== 1 || month !== getSeasonStartMonth(month)) return Infinity
  }
  return resolveClockMs(date, parseClock(settings[`${kind}Time`])!, zone)
}

export function timeLines(config: Config, row?: AnimeChannel | null, sent = new Set<string>()) {
  const p = preferences(row)
  const settings = effective(config, p)
  return kinds.map(kind => {
    const day = kind === 'weekly' ? days[settings.weeklyDay] + ' ' : kind === 'season' ? '首日 ' : ''
    const custom = p[`${kind}Time`] || (kind === 'weekly' && p.weeklyDay !== undefined)
    const state = !config.push[`${kind}Enabled`] ? '全局关闭' : !row?.[`${kind}Enabled`] || row.enabled === false ? '已关闭' : '已开启'
    return `${labels[kind]}  ${day}${settings[`${kind}Time`]}  ${state}（${custom ? '自定义' : '默认'}）${sent.has(kind) ? ' 今日已发' : ''}`
  })
}

export function noticeLines(config: Config, p: Preferences) {
  const settings = effective(config, p)
  return [
    ...noticeKeys.map(key => `${notices[key]}  ${key === 'airing' && !config.push.updateReminderEnabled ? '全局关闭' : settings[key] ? '已开启' : '已关闭'}（${p[key] === undefined ? '默认' : '自定义'}）`),
    `开播提前 ${config.schedule.updateLookaheadMinutes} 分钟，延期阈值 ${config.push.delayMinutes} 分钟`,
  ]
}

export function preferencePatch(config: Config, row: AnimeChannel | null, next: Preferences, now = Date.now()) {
  const date = today(config.timeZone, now)
  const skip = JSON.parse(row?.skipDates || '{}')
  const before = effective(config, preferences(row))
  const after = effective(config, next)
  for (const kind of kinds) {
    const at = dueAt(kind, date, after, config.timeZone)
    if (at !== dueAt(kind, date, before, config.timeZone)) {
      if (at < now) skip[kind] = date
      else delete skip[kind]
    }
  }
  return { preferences: JSON.stringify(next), skipDates: JSON.stringify(skip) }
}

export function nextTime(config: Config, p: Preferences, kind: Kind, sent: boolean, now = Date.now()) {
  const zone = config.timeZone
  const settings = effective(config, p)
  let date = today(zone, now)
  for (let i = 0; i <= 93; i++, date = addDays(date, 1, zone)) {
    const at = dueAt(kind, date, settings, zone)
    if (Number.isFinite(at) && at > now && (i || !sent)) return date + ' ' + settings[`${kind}Time`]
  }
  return '待定'
}

export function scope(session: Session) {
  return { platform: session.platform ?? '', channelId: session.channelId || session.userId || '' }
}

export function channelPatch(session: Session) {
  return { ...scope(session), guildId: session.guildId ?? '', botId: session.selfId, enabled: true }
}
