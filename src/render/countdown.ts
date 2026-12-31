import type { Messages } from '../constants'
import type { SubjectInfo } from '../services/info'
import type { DigestItem } from '../types'

/** 仅在展示时添加提示，保留原始时刻供排序、跨日换算和排期判断。 */
export function airingLabel(item: DigestItem, messages: Messages, label = item.time): string {
  if (item.timeStatus === 'pending') {
    const date = label.replace(/\d{1,2}:\d{2}/, '').trim()
    return [date, messages.pendingTime].filter(Boolean).join(' ')
  }
  return item.timeStatus === 'estimated' ? messages.estimated + label : label
}

export function nextLine(info: SubjectInfo, messages: Messages, now = Date.now()): string {
  const ja = messages.locale === 'ja-JP'
  const en = messages.locale === 'en-US'
  if (info.status === 'finished' || info.status === 'cancelled') return ''
  if (info.status === 'hiatus') return en ? 'Return date pending' : ja ? '再開時期未定' : '复播时间待定'
  const next = info.nextEpisode
  if (!next || next.atMs <= now) return en ? 'Next airing pending' : ja ? '次回放送未定' : '下一话播出时间待定'
  const minutes = Math.floor((next.atMs - now) / 60000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor(minutes / 60) % 24
  const units = en ? ['d', 'h', 'm'] : ja ? ['日', '時間', '分'] : ['天', '小时', '分钟']
  const duration = [days, hours, minutes % 60].map((n, i) => n ? n + units[i] : '').filter(Boolean).join(' ')
  const premiere = next.episode === 1
  const label = premiere ? (en ? 'Premiere' : ja ? '初回' : '首播') : messages.infoNext
  const eta = !duration ? (en ? 'Starting soon' : ja ? 'まもなく放送' : '即将播出')
    : en ? 'In ' + duration : ja ? 'あと ' + duration : '还有 ' + duration
  const estimate = next.estimated ? (en ? 'Estimated ' : ja ? '予定 ' : '预计') : ''
  return `${estimate}${label}  ${messages.episodeUnit(next.episode)}  ${next.label}  ${eta}`
}
