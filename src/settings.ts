import type { Session } from 'koishi'
import type { HandlerContext } from './handlers'
import { digestKey } from './services/dispatch'
import {
  scope, channelPatch, canManage, days, denied, effective, kinds, labels, nextTime,
  noticeKeys, noticeLines, notices, preferences, preferencePatch, timeLines, type Preferences,
} from './services/preferences'
import { parseClock, today } from './utils/time'

export function modeLine(deps: HandlerContext, p: Preferences) {
  return `推送范围  ${effective(deps.config, p).mode === 'all' ? '全部番剧' : '仅已订阅番剧'}（${p.mode ? '自定义' : '默认'}）`
}

export async function commandSettings(deps: HandlerContext, session: Session<'authority'>, action: 'time' | 'mode' | 'notify', input = '') {
  const { ctx, digest, config } = deps
  const { platform, channelId } = scope(session)
  if (!channelId) return '无法识别当前会话。'
  const raw = input.trim().toLowerCase()
  if (raw && !canManage(session)) return denied
  const row = await digest.getChannel(platform, channelId)
  const p = preferences(row)
  const persist = async () => {
    await ctx.database.upsert('anime_channel', [{
      ...channelPatch(session), ...preferencePatch(config, row, p),
    }], ['platform', 'channelId'])
    deps.scheduler.invalidate()
  }
  if (action === 'mode') {
    if (raw) {
      if (['全部', 'all'].includes(raw)) p.mode = 'all'
      else if (['订阅', 'subscribed'].includes(raw)) p.mode = 'subscribed'
      else if (['默认', 'default'].includes(raw)) delete p.mode
      else return '用法：番剧推送模式 全部 / 订阅 / 默认'
      await persist()
    }
    const count = (await digest.listSubscriptions(platform, channelId)).length
    return [modeLine(deps, p), `当前订阅  ${count} 部`, ...(
      effective(config, p).mode === 'subscribed' && !count ? ['暂无订阅，暂不推送。发送「番剧订阅 作品名」添加。'] : []
    )].join('\n')
  }
  const parts = raw.split(/\s+/)
  if (action === 'notify') {
    if (raw) {
      const value = parts.pop()!
      const selected = noticeKeys.filter(key => !parts.length || parts[0] === key || parts[0] === notices[key] || parts[0] === '全部')
      if (parts.length > 1 || !selected.length || !['开启', '关闭', '默认', 'on', 'off', 'default'].includes(value)) {
        return '用法：番剧提醒 [开播 / 延期 / 停播 / 复播] 开启 / 关闭 / 默认'
      }
      for (const key of selected) {
        if (value === '默认' || value === 'default') delete p[key]
        else p[key] = value === '开启' || value === 'on'
      }
      await persist()
    }
    return ['订阅提醒', ...noticeLines(config, p), `当前订阅  ${(await digest.listSubscriptions(platform, channelId)).length} 部`].join('\n')
  }
  const usage = '用法示例\n番剧推送时间 每日 09:30\n番剧推送时间 每周 周日 18:00\n番剧推送时间 全部 默认'
  if (!raw) return [`推送时间（${config.timeZone}）`, ...timeLines(config, row)].join('\n')
  const name = parts.shift()
  const kind = kinds.find(key => name === key || name === labels[key])
  const value = parts.pop()
  if (!value) return usage
  if (['默认', 'default'].includes(value) && !parts.length) {
    if (!kind && name !== '全部' && name !== 'all') return usage
    for (const key of kind ? [kind] : kinds) {
      delete p[`${key}Time`]
      if (key === 'weekly') delete p.weeklyDay
    }
  } else {
    const clock = parseClock(value.replace('：', ':'))
    if (!kind || !clock || parts.length > (kind === 'weekly' ? 1 : 0)) return usage
    if (parts.length) {
      const day = days.indexOf(parts[0].replace('星期', '周').replace('天', '日'))
      if (day < 0) return usage
      p.weeklyDay = day
    }
    p[`${kind}Time`] = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`
  }
  await persist()
  const saved = await digest.getChannel(platform, channelId)
  const lines = timeLines(config, saved)
  if (!kind) return lines.join('\n')
  const line = lines[kinds.indexOf(kind)]
  if (!config.push[`${kind}Enabled`]) return line + '\n时间已保存，请在控制台开启对应的推送总开关。'
  if (!saved?.[`${kind}Enabled`]) return line + `\n发送「开启推送 ${labels[kind]}」启用。`
  const sent = await ctx.database.get('anime_dispatch', {
    platform, channelId, pending: false, dedupeKey: digestKey(kind, today(config.timeZone)),
  })
  return line + '\n下次推送  ' + nextTime(config, p, kind, !!sent.length) + '（' + config.timeZone + '）'
}
