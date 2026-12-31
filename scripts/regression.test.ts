import { readFileSync } from 'node:fs'
import { usage } from '../src/index'
import { formatNetworkError, setupDebug } from '../src/utils'
import { commandSettings } from '../src/settings'
import { commandSubAdd, commandOn, commandStatus, type HandlerContext } from '../src/handlers'
import { BackupCommands, parseBackup } from '../src/backup'
import { preferencePatch, preferences, effective, dueAt } from '../src/services/preferences'
import { getMessages } from '../src/constants'
import { nextLine } from '../src/render/countdown'
import { detectChange } from '../src/services/changes'

import { DigestService } from '../src/services/digest'
import type { AiringState, AnimeChannel, Digest } from '../src/types'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Logger } from 'koishi'
import SQLite from '@koishijs/plugin-database-sqlite'
import { registerModels, prepareStorage } from '../src/services/storage'
import { DispatchGuard, Dispatcher } from '../src/services/dispatch'
import { Scheduler } from '../src/services/scheduler'
import { Config, normalizeConfig } from '../src/config'

const logger = new Logger('anime-test')
const config = normalizeConfig(Config({} as Config))
const minute = 60_000
const now = Date.parse('2026-01-01T08:00:00+08:00')

test('旧数据合并、唯一索引、并发抢占、过期恢复和重复启动', async () => {
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ':memory:' })
  registerModels(ctx)
  await ctx.start()
  try {
    const db = ctx.database
    const channel = { platform: 'test', channelId: 'a' }
    const sub = { ...channel, tid: 'bgm:1' }
    const record = { ...channel, digestKind: 'daily' as const, dedupeKey: 'key' }
    for (const enabled of [true, false]) {
      await db.create('anime_subscription', { ...sub, enabled })
      await db.create('anime_channel', { ...channel, enabled })
      await db.create('anime_dispatch', { ...record, dispatchedAt: now })
    }
    await prepareStorage(ctx, logger)
    await prepareStorage(ctx, logger)
    assert.deepEqual((await db.get('anime_subscription', sub)).map(r => r.enabled), [false])
    assert.deepEqual((await db.get('anime_channel', channel)).map(r => r.enabled), [false])
    assert.equal((await db.get('anime_dispatch', record)).length, 1)
    await assert.rejects(db.create('anime_channel', channel))
    await assert.rejects(db.create('anime_subscription', sub))
    const guard = new DispatchGuard(ctx, logger)
    const claim = (key: string) => guard.reserve('test', 'a', 'daily', key)
    assert.equal(await claim('key'), null)
    const results = await Promise.allSettled([claim('new'), claim('new')])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    const [row] = await db.get('anime_dispatch', { dedupeKey: 'new' })
    assert.equal(row.pending, true)
    await db.set('anime_dispatch', { id: row.id }, { dispatchedAt: Date.now() - 6 * minute })
    const id = await claim('new')
    assert.ok(id && id !== row.id)
    await guard.release(row.id)
    await guard.complete(id)
    assert.equal(await claim('new'), null)
    await guard.release(id)
    assert.equal(await claim('new'), null)
  } finally {
    await ctx.stop()
  }
})

function makeScheduler(channels: string[], send: (id: string) => Promise<void>) {
  const releases: number[] = []
  const ctx = { database: { get: async () => channels.map(channelId => ({ platform: 'test', channelId })) } }
  const digest = { build: async () => ({ groups: [{}] }), localizer: { kickScoreRefresh() {} } }
  const dispatcher = { deliver: async (channel: AnimeChannel) => send(channel.channelId) }
  const guard = {
    reserve: async () => 1,
    release: async (id: number) => { releases.push(id) },
    complete: async () => {},
    cleanup: async () => {},
  }
  const scheduler = new Scheduler(ctx as any, config, logger, digest as any, dispatcher as any, guard as any)
  return { scheduler, releases, ctx, guard, digest }
}

test('重试只针对失败频道，保留成功记录，并尊重关闭开关', async () => {
  const calls: string[] = []
  const channels = ['ok', 'offline', 'disabled']
  const { scheduler, releases } = makeScheduler(channels, async id => {
    calls.push(id)
    if (id !== 'ok' && calls.length <= 3) throw 'offline'
  })
  const push = (offset: number) => scheduler.pushKind('daily', now + offset * minute)
  assert.equal((await push(0)).failed, 2)
  assert.equal((await push(0.5)).targets, 0)
  channels.pop()
  assert.equal((await push(1)).sent, 1)
  assert.equal((await push(6)).targets, 0)
  assert.deepEqual(calls, ['ok', 'offline', 'disabled', 'offline'])
  assert.equal(releases.length, 2)
})

test('查询失败可恢复，抢占失败不释放其他任务，按 1、5、15 分钟退避后停止', async () => {
  const { scheduler, ctx, guard, releases } = makeScheduler(['a'], async () => assert.fail())
  const get = ctx.database.get
  ctx.database.get = async () => { throw 'db' }
  await scheduler.pushKind('daily', now)
  ctx.database.get = get
  guard.reserve = async () => { throw 'busy' }
  for (const offset of [1, 5, 6, 20, 21, 40]) {
    const result = await scheduler.pushKind('daily', now + offset * minute)
    assert.equal(result.failed, [1, 6, 21].includes(offset) ? 1 : 0)
  }
  assert.deepEqual(releases, [])
})

test('图片渲染失败走文本，空广播结果视为失败', async () => {
  const sent: unknown[] = []
  const ctx = { bots: [], broadcast: async (_scope: string[], content: unknown) => { sent.push(content); return [] } }
  const dispatcher = new Dispatcher(ctx as any, config, logger, async () => { throw 'render' })
  const digest = { kind: 'daily', groups: [], header: '每日', summary: '测试' } as unknown as Digest
  await assert.rejects(dispatcher.deliver({ channelId: 'a', platform: 'test' } as AnimeChannel, digest), /广播/)
  assert.match(String(sent[0]), /每日/)
})

function fixture(state?: Partial<AiringState>, shifted = false, dateOnly = false) {
  const atMs = now + 10 * minute
  const entry = {
    key: 'bgm:1', title: '样例', bangumiId: 1, aniListId: 10, endMs: null,
    beginDateOnly: dateOnly ? '2026-01-01' : undefined, broadcastSource: 'top',
    beginMs: dateOnly ? Date.parse('2026-01-01') : atMs, broadcastMs: shifted ? atMs + 86400000 : atMs, recurring: true, periodDays: 7,
  }
  const index = {
    ensure: async () => {}, all: [entry], bySubjectId: () => entry,
    season: () => [entry], seasonWindow: () => ({ startMs: now, endMs: now + 90 * 86400000 }),
    schedule: () => shifted ? [] : [{ entry, episode: 1, atMs }],
  }
  const airing = {
    async resolve() { return (await this.resolveWithTitleSearch()).states },
    async resolveWithTitleSearch() {
      if (!state) throw new Error('offline')
      return { titleIds: [], states: new Map([[10, {
        status: 'RELEASING', episodes: null, airedEpisodes: null, lastAiredMs: null,
        nextEpisode: null, schedule: [], ...state,
      }]]) }
    },
  }
  const service = new DigestService({ baseDir: '.' } as Context, config, logger, index as any, {} as any, airing as any)
  service.localizer.ensure = service.verdicts.ensure = async () => {}
  service.localizer.localizeByIds = async () => new Map()
  service.verdicts.record = () => {}
  return service
}

test('改档、多集连播、停播与复播，保留真实时刻', async () => {
  const first = { episode: 1, atMs: now + 12 * minute }
  const second = { episode: 2, atMs: now + 24 * minute }
  const query = (state?: Partial<AiringState>, shifted = false) =>
    fixture(state, shifted).upcomingAirings(['bgm:1'], 1, now)
  const items = await query({ schedule: [first], nextEpisode: second }, true)
  assert.deepEqual(items.map(item => item.atMs), [first.atMs, second.atMs])
  assert.equal((await query({ status: 'HIATUS' })).length, 0)
  assert.equal((await query({ status: 'HIATUS', nextEpisode: first })).length, 1)
  assert.equal((await query({ status: 'CANCELLED' })).length, 0)
  assert.equal((await query({ nextEpisode: { ...first, atMs: now + 86400000 } })).length, 0)
  assert.equal((await query(undefined, true)).length, 0)
  assert.equal((await query())[0].atMs, now + 10 * minute)
  assert.equal((await query({ startDate: '2020-01-01', schedule: [second] }))[0].episodeCount, 1)
})

test('终映日保留当晚场次，共享排期不泄漏订阅标记', async () => {
  const service = fixture({ status: 'FINISHED', endDate: '2026-01-01' })
  const [a, b] = await Promise.all([service.buildDaily(0, new Set(['bgm:1']), now), service.buildDaily(0, new Set(), now)])
  assert.equal(a.groups[0].items[0].subscribed, true)
  assert.equal(b.groups[0].items[0].subscribed, false)
  const old = fixture({ status: 'FINISHED', endDate: '2025-12-31' })
  assert.equal((await old.buildDaily(0, new Set(), now)).groups.length, 0)
})

test('旧表增加 pending 字段后仍识别历史成功记录', async () => {
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ':memory:' })
  ctx.model.extend('anime_dispatch', {
    id: 'unsigned', platform: 'string', channelId: 'string', digestKind: 'string',
    dedupeKey: 'string', dispatchedAt: 'unsigned',
  }, { autoInc: true })
  await ctx.start()
  try {
    await ctx.database.create('anime_dispatch', {
      platform: 'test', channelId: 'a', digestKind: 'daily', dedupeKey: 'old', dispatchedAt: now,
    })
    registerModels(ctx)
    await prepareStorage(ctx, logger)
    const [old] = await ctx.database.get('anime_dispatch', {})
    assert.equal(old.dispatchedAt, now)
    assert.equal(old.pending, false)
    assert.equal(await new DispatchGuard(ctx, logger).reserve('test', 'a', 'daily', 'old'), null)
  } finally {
    await ctx.stop()
  }
})

test('诊断显示实际日表结果与停播原因', async () => {
  assert.match(await fixture({ status: 'HIATUS' }).diagnoseDaily(1, now), /未进入今日表，停播/)
  assert.match(await fixture().diagnoseDaily(1, now), /已进入今日表 08:10/)
})

test('季度首日与跨年调度', async () => {
  const { scheduler } = makeScheduler([], async () => {})
  const due = (date: string) => scheduler['dueKinds'](Date.parse(date + 'T08:00:00+08:00'))
  assert.ok(!due('2025-12-31').includes('season'))
  assert.ok(due('2026-01-01').includes('season'))
  assert.ok(!due('2026-01-02').includes('season'))
  assert.ok(due('2026-04-01').includes('season'))
})

test('同一作品多场开播按时刻去重，发送失败释放整组，下次轮询可补发', async () => {
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ':memory:' })
  registerModels(ctx)
  await ctx.start()
  try {
    await prepareStorage(ctx, logger)
    const digest = fixture({ schedule: [1, 2, 3].map(episode => ({
      episode, atMs: now + (episode === 3 ? 20 : 10) * minute,
    })) })
    digest.getChannel = async () => null
    await ctx.database.create('anime_subscription', {
      platform: 'test', channelId: 'a', tid: 'bgm:1', enabled: true,
    })
    const sent: string[] = []
    const dispatcher = {
      async send(_: unknown, message: unknown) {
        sent.push(String(message))
        if (sent.length === 1) throw 'offline'
      },
    }
    const scheduler = new Scheduler(ctx, config, logger, digest, dispatcher as Dispatcher, new DispatchGuard(ctx, logger))
    assert.equal((await scheduler.pushUpdateReminders(now)).failed, 1)
    assert.equal((await ctx.database.get('anime_dispatch', {})).length, 0)
    assert.equal((await scheduler.pushUpdateReminders(now + minute)).sent, 1)
    assert.equal((await scheduler.pushUpdateReminders(now + 2 * minute)).skipped, 1)
    assert.equal(sent.length, 2)
    assert.match(sent[1], /第 1 话[\s\S]*第 2 话[\s\S]*第 3 话/)
    assert.equal((await ctx.database.get('anime_dispatch', { pending: false })).length, 2)
  } finally {
    await ctx.stop()
  }
})

test('跨季长期番不中断，周表保留最早场次，提醒保留全部场次', async () => {
  const schedule = [51, 52].map(episode => ({ episode, atMs: now + episode * minute }))
  const service = fixture({ schedule, startDate: '2025-01-16' })
  const entry = service.index.bySubjectId(1)!
  entry.broadcastMs = now - 350 * 86400000
  const weekly = await service.buildWeekly(new Set(), now)
  assert.deepEqual(weekly.groups.flatMap(g => g.items.map(i => i.episodeCount)), [51])
  const upcoming = await service.upcomingAirings(['bgm:1'], 2, now)
  assert.deepEqual(upcoming.map(i => i.episodeCount), [51, 52])
})

async function withGroup(run: (deps: HandlerContext, session: any) => Promise<void>) {
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ':memory:' })
  registerModels(ctx)
  await ctx.start()
  try {
    await prepareStorage(ctx, logger)
    const entries = ['第一部', '第二部', 'Example Show', '同名', '同名'].map((title, i) => ({
      title, bangumiId: i + 10, zhHans: title, beginMs: now + i * 365 * 86400000,
    }))
    const index = {
      ensure: async () => {}, bySubjectId: (id: number) => entries.find(item => item.bangumiId === id),
      search: (name: string) => entries.filter(item => item.title.includes(name)),
    }
    const localConfig = normalizeConfig(Config({} as Config))
    const digest = new DigestService(ctx, localConfig, logger, index as any, {} as any)
    const deps = { ctx, digest, logger, config: localConfig, scheduler: { invalidate() {} } } as HandlerContext
    const session = { channelId: 'g', guildId: 'g', userId: 'a', platform: 'test', selfId: 'bot', event: { member: { roles: ['admin'] } } }
    await run(deps, session)
  } finally {
    await ctx.stop()
  }
}

test('群设置继承、权限、重置和推送状态，写入不覆盖原有开关', () => withGroup(async (deps, session) => {
  const member = { ...session, event: {} }
  assert.match(await commandSettings(deps, member, 'mode', '订阅'), /管理员/)
  assert.match(await commandSettings(deps, session, 'time', '每日 25:30'), /用法/)
  assert.match(await commandSettings(deps, session, 'time', '每周 周日 18:00'), /开启推送 每周/)
  let row = await deps.digest.getChannel('test', 'g')
  assert.equal(preferences(row).weeklyDay, 0)
  assert.ok(!row?.dailyEnabled)
  await commandOn(deps, session, 'daily')
  await commandSettings(deps, session, 'mode', '订阅')
  await commandSettings(deps, session, 'notify', '延期 开启')
  row = await deps.digest.getChannel('test', 'g')
  assert.equal(row?.dailyEnabled, true)
  assert.equal(preferences(row).weeklyTime, '18:00')
  assert.equal(preferences(row).delay, true)
  assert.match(String(await commandStatus(deps, member)), /周日 18:00[\s\S]*仅已订阅/)
  const reset = await commandSettings(deps, session, 'time', '全部 默认')
  assert.match(reset, /周一 08:00/)
  assert.equal(preferences(await deps.digest.getChannel('test', 'g')).mode, 'subscribed')
  assert.equal(dueAt('weekly', '2026-01-04', effective(config, { weeklyDay: 0 }), config.timeZone), now + 3 * 86400000)
  assert.match(preferencePatch(config, null, { dailyTime: '07:30' }, now).skipDates, /2026-01-01/)
}))

test('不同群在各自的时间推送，较早的自定义时间不被全局时刻阻塞', async () => {
  const calls: string[] = []
  const { scheduler, ctx } = makeScheduler([], async id => { calls.push(id) })
  ctx.database.get = async () => ['07:00', '08:00', '09:30'].map(channelId => ({
    platform: 'test', channelId, preferences: JSON.stringify({ dailyTime: channelId }),
  }))
  for (const offset of [-90, -60, 0, 45, 90, 120]) {
    await scheduler.pushKind('daily', now + offset * minute)
    assert.equal(calls.length, offset < -60 ? 0 : offset < 0 ? 1 : offset < 90 ? 2 : 3)
  }
  assert.deepEqual(calls, ['07:00', '08:00', '09:30'])
})

test('订阅模式筛选排期，普通查询继续返回全部', async () => {
  const service = fixture()
  for (const ids of [new Set<string>(), new Set(['bgm:9'])]) {
    assert.equal((await service.buildDaily(0, ids, now, true)).groups.length, 0)
  }
  assert.equal((await service.buildDaily(0, new Set(['bgm:1']), now, true)).groups[0].items[0].subscribed, true)
  assert.equal((await service.buildDaily(0, new Set(), now)).groups[0].items[0].subscribed, false)
})

test('批量订阅、空格标题、重名候选与明确 ID，配额不足时保持原数据', () => withGroup(async (deps, session) => {
  const add = async (input: string) => String(await commandSubAdd(deps, session, input))
  assert.match(await add('10 11，bgm:10,Example Show,999'), /新增 3 部[\s\S]*重复 1 项，无效 1 项/)
  assert.match(await add('同名'), /多个匹配/)
  assert.equal((await deps.digest.listSubscriptions('test', 'g')).length, 3)
  assert.match(await add('2'), /已订阅《同名》/)
  assert.ok((await deps.digest.subscribedKeys('test', 'g')).has('bgm:14'))
  deps.config.range.maxPerChannel = 4
  assert.match(await add('bgm:13'), /超出订阅上限/)
  assert.equal((await deps.digest.listSubscriptions('test', 'g')).length, 4)
}))

test('完整备份、预览和确认按群和发起人隔离，覆盖拒绝无效条目及过期快照', () => withGroup(async (deps, session) => {
  const backup = new BackupCommands(deps)
  await commandSubAdd(deps, session, '10,11')
  await commandOn(deps, session, 'daily')
  await commandSettings(deps, session, 'mode', '订阅')
  const raw = String(await backup.export(session, { full: true, text: true }))
  assert.doesNotMatch(raw, /channelId|botId|guildId/)
  const target = { ...session, channelId: 'b' }
  const keys = () => deps.digest.subscribedKeys('test', 'b')
  await backup.import(target, raw, { preview: true })
  assert.equal((await keys()).size, 0)
  await backup.import(target, '12', {})
  assert.match(String(await backup.import(target, '10,999', { replace: true })), /无法导入/)
  const preview = () => backup.import(target, raw, { settings: true, replace: true })
  await preview()
  assert.match(String(await backup.confirm(session)), /没有待确认/)
  assert.match(String(await backup.confirm({ ...target, userId: 'other' })), /没有待确认/)
  await commandSubAdd(deps, target, '13')
  assert.match(String(await backup.confirm(target)), /已有变化/)
  await preview()
  assert.match(String(await backup.confirm(target)), /恢复群设置/)
  assert.deepEqual(await keys(), new Set(['bgm:10', 'bgm:11']))
  const row = await deps.digest.getChannel('test', 'b')
  assert.equal(row?.dailyEnabled, true)
  assert.equal(preferences(row).mode, 'subscribed')
  assert.match(String(await backup.import(target, '12', {})), /恢复 1 部/)
  assert.throws(() => parseBackup('{"version":1,"subscriptions":[],"settings":{"dailyTime":"26:00"}}', true))
}))

test('播出变动阈值、跨话、停复播及倒计时边界', () => {
  const before = { status: 'RELEASING' as const, cachedAt: now, airedEpisodes: 1, nextEpisode: { episode: 2, atMs: now + minute } }
  const next = (delta: number, episode = 2) => ({ ...before, nextEpisode: { episode, atMs: now + delta * minute } })
  assert.equal(detectChange(before, next(60), now, 60), undefined)
  assert.equal(detectChange(before, next(61), now, 60), 'delay')
  assert.equal(detectChange(before, next(61, 3), now, 60), undefined)
  const paused = { ...before, status: 'HIATUS' as const, nextEpisode: null }
  assert.equal(detectChange(before, paused, now, 60), 'hiatus')
  assert.equal(detectChange(paused, before, now, 60), 'resume')
  const line = (n: number) => nextLine({ ...next(n), status: 'airing' } as any, getMessages(config.locale), now)
  assert.match(line(1501), /1天 1小时 1分钟/)
  assert.match(line(0.5), /即将播出/)
  assert.match(line(-1), /待定/)
})

test('变动提醒按群开关隔离，基准静默，离线重试，排期缺失不误报，复播只发一次', () => withGroup(async (deps, session) => {
  await commandSubAdd(deps, session, '10')
  await commandSubAdd(deps, { ...session, channelId: 'other' }, '10')
  await commandSettings(deps, session, 'notify', '开启')
  deps.config.push.updateReminderEnabled = false
  let state = { status: 'RELEASING', nextEpisode: { episode: 3, atMs: now + minute }, cachedAt: now, airedEpisodes: 2 } as AiringState
  deps.digest.subscriptionStates = async tids => {
    assert.deepEqual(tids, ['bgm:10'])
    return new Map([['bgm:10', state]])
  }
  let fail = true
  const sent: string[] = []
  const dispatcher = {
    async send(target: AnimeChannel, message: unknown) {
      if (fail) throw new Error('offline')
      sent.push(target.channelId + ' ' + String(message))
    },
  }
  const scheduler = new Scheduler(deps.ctx, deps.config, logger, deps.digest, dispatcher as Dispatcher, new DispatchGuard(deps.ctx, logger))
  const poll = () => scheduler.pushUpdateReminders(now)
  await poll()
  state = { ...state, cachedAt: now + 1, nextEpisode: { episode: 3, atMs: now + 121 * minute } }
  await poll()
  assert.equal(sent.length, 0)
  fail = false
  await poll()
  await poll()
  state = { ...state, cachedAt: now + 2, nextEpisode: null }
  await poll()
  assert.equal(sent.length, 1)
  state = { ...state, status: 'HIATUS', cachedAt: now + 3 }
  await poll()
  state = { ...state, status: 'RELEASING', cachedAt: now + 4 }
  await poll()
  assert.equal(sent.length, 2)
  state = { ...state, nextEpisode: { episode: 3, atMs: now + 1440 * minute }, cachedAt: now + 5 }
  await poll()
  await poll()
  assert.deepEqual(sent.map(text => text.split('\n')[0]), ['g 番剧延期提醒', 'g 番剧停播提醒', 'g 番剧复播提醒'])
  assert.equal((await deps.ctx.database.get('anime_dispatch', { pending: false })).length, 3)
}))

test('JSON 文件往返，普通导入忽略设置，确认超时不写入', () => withGroup(async (deps, session) => {
  const backup = new BackupCommands(deps)
  await commandSubAdd(deps, session, '10 11')
  const elements: any[] = []
  await backup.export({ ...session, send: async (file: unknown) => { elements.push(file); return ['id'] } }, { full: true })
  assert.equal(elements[0].type, 'file')
  const target = { ...session, channelId: 'file', quote: { elements } }
  await backup.import(target, '', {})
  assert.deepEqual(await deps.digest.subscribedKeys('test', 'file'), new Set(['bgm:10', 'bgm:11']))
  assert.equal(await deps.digest.getChannel('test', 'file'), null)
  await backup.import(target, '12', { replace: true })
  for (const pending of backup['pending'].values()) pending.expires = 0
  assert.match(String(await backup.confirm(target)), /超时/)
  assert.deepEqual(await deps.digest.subscribedKeys('test', 'file'), new Set(['bgm:10', 'bgm:11']))
}))

test('四类订阅表先过滤再截断，订阅模式不污染共享结果', async () => {
  const service = fixture()
  const original = await service.buildDaily(0, new Set(), now)
  const item = original.groups[0].items[0]
  service['config'] = { ...config, range: { ...config.range, maxItems: 1 } }
  for (const kind of ['daily', 'night', 'weekly', 'season'] as const) {
    const create = async () => ({ ...original, kind, groups: [{ label: 'a', items: [item, { ...item, tid: 'bgm:2' }] }] })
    const query = (only: boolean) => service['shared'](kind, kind, create, new Set(['bgm:2']), only, now)
    assert.equal((await query(false)).groups[0].items[0].tid, 'bgm:1')
    assert.equal((await query(true)).groups[0].items[0].tid, 'bgm:2')
    assert.equal((await query(false)).groups[0].items[0].subscribed, false)
  }
})

test('详情文字和图片均可生成带有下一话倒计时的内容', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { renderInfoCard } = await import('../src/render/info')
  const { renderInfoText } = await import('../src/render/text')
  const info = {
    name: '测试', bgmId: 10, status: 'airing', type: 'TV', airLabel: '', original: '', score: null,
    scoreCount: null, totalEpisodes: 12, airedEpisodes: 5, tags: [], episodeDates: [], summary: '简介',
    nextEpisode: { episode: 6, atMs: Date.now() + 3 * 3600000, label: '明天 00:00' },
  } as any
  const messages = getMessages(config.locale)
  assert.match(renderInfoText(info, config), /下一话.*第 6 话.*还有/)
  const card = renderInfoCard({ info, cover: null, messages, footer: '测试' })
  const canvas = createCanvas(card.width, card.height)
  const ctx = canvas.getContext('2d')
  const drawn: { text: string; x: number; y: number }[] = []
  const fill = ctx.fillText.bind(ctx)
  ctx.fillText = (text, x, y) => {
    drawn.push({ text, x, y })
    fill(text, x, y)
  }
  card.draw(ctx)
  const inline = drawn.find(row => row.text.includes('下一话'))!
  assert.match(inline.text, /第 6 话.*还有/)
  const left = drawn.find(row => row.text === 'ID:10')!.x
  assert.ok(inline.x > left)
  info.nextEpisode.label = '长时间说明'.repeat(24)
  drawn.length = 0
  const wide = renderInfoCard({ info, cover: null, messages, footer: '测试' })
  wide.draw(ctx)
  const below = drawn.find(row => row.text.includes('下一话'))!
  assert.equal(below.x, left)
  assert.ok(below.y > inline.y)
  assert.ok((await canvas.encode('jpeg')).length > 1000)
  info.status = 'finished'
  assert.doesNotMatch(renderInfoText(info, config), /下一话/)
  drawn.length = 0
  renderInfoCard({ info, cover: null, messages, footer: '测试' }).draw(ctx)
  assert.ok(!drawn.some(row => row.text.includes('下一话')))
})

test('图片标题末行恰好放下时不省略，首行避开订阅标记', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { wrapText, fitText } = await import('../src/render/canvas')
  const ctx = createCanvas(100, 100).getContext('2d')
  ctx.font = '16px sans-serif'
  const width = ctx.measureText('1234').width + 0.1
  assert.deepEqual(wrapText(ctx, '12345678', width, 2), ['1234', '5678'])
  assert.deepEqual(wrapText(ctx, '123456', width, 2, ctx.measureText('12').width + 0.1), ['12', '3456'])
  assert.match(wrapText(ctx, '123456789', width, 2)[1], /…$/)
  const short = fitText(ctx, '𠮷𠮷𠮷𠮷𠮷', ctx.measureText('𠮷…').width + 0.1)
  assert.doesNotMatch(short, /[\uD800-\uDFFF]/u)
})

test('周表和季表列表模式完整保留日期分组，奇数组末尾不跨日拼行', async () => {
  const { Renderer } = await import('../src/render/image')
  const { IMAGE_MAX_CARDS } = await import('../src/constants')
  const renderer = new Renderer({ baseDir: process.cwd() } as Context, config, logger, {} as never)
  const item = (await fixture().buildDaily(0, new Set(), now)).groups[0].items[0]
  const groups = [
    { date: '2026-09-29', label: '第一天', items: [item] },
    { label: '第二天', items: Array(IMAGE_MAX_CARDS).fill(item) },
  ]
  assert.match(renderer['dayHeadline'](groups[0]), /周二/)
  renderer['loadCovers'] = async () => new Map()
  renderer['createSurface'] = () => ({ canvas: {}, ctx: {}, scale: 1 } as never)
  renderer['drawHeader'] = renderer['drawFooter'] = () => {}
  for (const kind of ['weekly', 'season'] as const) {
    const headers: string[] = []
    let count = 0
    renderer['drawSectionHeader'] = (_, label) => { headers.push(label) }
    renderer['drawListCard'] = () => { count++ }
    await renderer['drawList']({ kind, groups } as any)
    assert.deepEqual(headers, ['第一天', '第二天'])
    assert.equal(count, IMAGE_MAX_CARDS + 1)
  }
})

test('排版保留季度名、英文单词和简介分段，避免行首标点与孤字', async () => {
  const { wrapText, wrapSummary } = await import('../src/render/canvas')
  const ctx = { measureText: (text: string) => ({ width: Array.from(text).length }) } as any
  assert.deepEqual(wrapText(ctx, '某部作品第三季', 6, 2), ['某部作品', '第三季'])
  assert.deepEqual(wrapText(ctx, '名字 Season 2', 8, 2), ['名字', 'Season 2'])
  assert.deepEqual(wrapText(ctx, '作品 Hello', 6, 2), ['作品', 'Hello'])
  assert.deepEqual(wrapText(ctx, '甲乙丙丁，戊', 4, 2), ['甲乙丙', '丁，戊'])
  assert.deepEqual(wrapSummary(ctx, '第一段\n\n第二段', 12, 4), ['第一段', '第二段'])
  assert.deepEqual(wrapSummary(ctx, '一二三四五六七', 6, 4), ['一二三四', '五六七'])
  assert.deepEqual(wrapSummary(ctx, '甲\n乙\n丙', 8, 2), ['甲', '乙…'])
})

test('临播提示只在开播前一小时内显示，时刻数字等宽，图片评分一位小数', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { drawClock } = await import('../src/render/canvas')
  const { Renderer } = await import('../src/render/image')
  const renderer = new Renderer({ baseDir: process.cwd() } as Context, config, logger, {} as never)
  const ctx = createCanvas(800, 120).getContext('2d')
  assert.equal(drawClock(ctx, '11:11', 0, 20), drawClock(ctx, '20:58', 0, 20))
  const item = { ...(await fixture().buildDaily(0, new Set(), now)).groups[0].items[0], score: '7.26' }
  const texts: string[] = []
  ctx.fillText = text => { texts.push(text) }
  for (const minutes of [-5, 0, 20, 60]) {
    texts.length = 0
    renderer['drawTimelineEntry'](ctx, { ...item, atMs: now + minutes * minute }, null, 98, 0, false, now)
    assert.deepEqual(texts.filter(t => t.includes('还有')), minutes === 20 ? ['还有 20 分钟'] : [])
    assert.ok(texts.includes('7.3'))
  }
})

test('季表订阅前后评分与暂无评分位置固定，日期保留首播时刻，来源含 AniList', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { Renderer } = await import('../src/render/image')
  const renderer = new Renderer({ baseDir: process.cwd() } as Context, config, logger, {} as never)
  const ctx = createCanvas(144, 292).getContext('2d')
  const base = (await fixture().buildDaily(0, new Set(), now)).groups[0].items[0]
  const missingTime = { ...base, time: '', airLabel: '10/3周六', atMs: 0 }
  assert.equal(renderer['premiereLabel'](missingTime), '10/3周六')
  assert.match(renderer['premiereLabel']({ ...missingTime, atMs: now }), /^10\/3周六 \d{2}:\d{2}$/)
  assert.equal(renderer['premiereLabel']({ ...missingTime, atMs: now, airLabel: '10/3周六 9:30' }), '10/3周六 9:30')
  const records: { text: string; x: number; y: number; align: string }[] = []
  ctx.fillText = (text, x, y) => { records.push({ text, x, y, align: ctx.textAlign }) }
  const messages = getMessages(config.locale)
  for (const score of ['6.3', '']) {
    for (const subscribed of [true, false]) {
      records.length = 0
      const item = { ...base, subscribed, score, scoreValue: null, time: '21:30', airLabel: '10/3周六' }
      assert.equal(renderer['premiereLabel'](item), '10/3周六 21:30')
      renderer['drawSeasonCard'](ctx, item, null, 0, 0, 144, 292)
      const rating = records.find(row => row.text === (score || messages.unrated))!
      assert.equal(rating.align, 'center')
      assert.equal(rating.x, 72)
      assert.equal(rating.y, 276)
      const badge = records.find(row => row.text === messages.subscribedBadge)
      assert.equal(!!badge, subscribed)
      if (badge) assert.ok(badge.x > 72 && badge.y > 160 && badge.y < 185)
    }
  }
  for (const locale of ['zh-CN', 'ja-JP', 'en-US'] as const) {
    assert.match(getMessages(locale).footer, /AniList/)
    assert.match(getMessages(locale).infoSource, /AniList/)
  }
})

test('季表区分首话排期、推测时刻和仅有日期的条目，保留真实零点', async () => {
  const { airingLabel } = await import('../src/render/countdown')
  const messages = getMessages(config.locale)
  const first = async (service: DigestService) => (await service.buildSeason(0, new Set(), now)).groups[0].items[0]
  const estimated = await first(fixture(undefined, true))
  assert.equal(airingLabel(estimated, messages), '预计 08:10')
  const pending = await first(fixture(undefined, true, true))
  assert.equal(airingLabel(pending, messages, pending.airLabel), '1/1周四 时间待定')
  const midnight = await first(fixture({ nextEpisode: { episode: 1, atMs: now + 16 * 3600000 } }, true))
  assert.equal(airingLabel(midnight, messages), '00:00')
  assert.equal(airingLabel(await first(fixture()), messages), '08:10')
  assert.equal(airingLabel(await first(fixture(undefined, false, true)), messages), '08:10')
})

test('默认倍率和压缩质量，成品并发合并、跨群隔离、跨分钟失效及失败重试', async t => {
  const { Renderer, toRenderPayload } = await import('../src/render/image')
  assert.equal(config.render.supersample, 2.5)
  assert.equal(config.render.jpegQuality, 85)
  const renderer = new Renderer({ baseDir: '.' } as Context, config, logger, {} as never)
  const service = fixture()
  const payload = toRenderPayload(await service.buildDaily(0, new Set(), now), getMessages(config.locale))
  assert.equal((await service.buildDaily(0, new Set(), now + minute)).generatedAt, now + minute)
  let time = now
  t.mock.method(Date, 'now', () => time)
  let draws = 0
  renderer['encode'] = async () => Buffer.from(String(++draws))
  const [a, b] = await Promise.all([renderer.render(payload), renderer.render(payload)])
  assert.equal(a, b)
  assert.equal(await renderer.render(payload), a)
  const item = payload.groups[0].items[0]
  item.subscribed = true
  assert.notEqual(await renderer.render(payload), a)
  assert.equal(draws, 2)
  time += minute
  await renderer.render(payload)
  assert.equal(draws, 3)
  const retry = { ...payload, header: '重试' }
  renderer['encode'] = async () => { throw new Error('编码失败') }
  await assert.rejects(renderer.render(retry), /编码失败/)
  renderer['encode'] = async () => Buffer.from('ok')
  assert.equal(String(await renderer.render(retry)), 'ok')
})

test('封面按需缩放、失败冷却和批次超时，慢请求不篡改已返回的结果', async () => {
  const { CoverStore } = await import('../src/render/covers')
  const { createCanvas } = await import('@napi-rs/canvas')
  const bytes = await createCanvas(80, 120).encode('jpeg', 90)
  let calls = 0
  let finish!: (value: Buffer) => void
  const slow = new Promise<Buffer>(resolve => { finish = resolve })
  const http = { get: async (url: string) => {
    calls++
    if (url.endsWith('slow')) return slow
    return url.endsWith('bad') ? null : bytes
  } }
  const store = new CoverStore({ baseDir: '.' } as Context, logger, 2, 0, http as never, 120)
  const request = (name: string) => ({ coverUrl: 'https://example.invalid/' + name })
  const good = request('good')
  const small = await store.load([good, good], 0, 40)
  assert.equal(small.get(good.coverUrl)?.height, 40)
  assert.equal((await store.load([good], 0, 100)).get(good.coverUrl)?.height, 100)
  await store.load([good], 0, 30)
  assert.equal(calls, 2)
  for (let i = 0; i < 2; i++) await store.load([request('bad')], 0)
  assert.equal(calls, 3)
  const late = request('slow')
  const result = await store.load([good, late], 0, 40, 20)
  assert.ok(result.get(good.coverUrl))
  assert.equal(result.get(late.coverUrl), null)
  finish(bytes)
  assert.ok((await store.load([late], 0, 40)).get(late.coverUrl))
  assert.equal(result.get(late.coverUrl), null)
  assert.equal(calls, 4)
  const same = request('shared')
  const [, larger] = await Promise.all([store.load([same], 0, 40), store.load([same], 0, 120)])
  assert.equal(larger.get(same.coverUrl)?.height, 120)
  assert.equal(calls, 5)
})

test('同一时刻的全量推送只预热一次，预热失败不阻塞正式发送', async () => {
  const { scheduler } = makeScheduler(['a', 'b'], async () => {})
  let warms = 0
  scheduler['warmCovers'] = async () => { warms++; throw new Error('offline') }
  assert.equal((await scheduler.pushKind('daily', now - 2 * minute)).targets, 0)
  assert.equal(warms, 0)
  assert.equal((await scheduler.pushKind('daily', now - minute)).targets, 0)
  assert.equal(warms, 1)
  assert.equal((await scheduler.pushKind('daily', now)).sent, 2)
})

test('控制台每条指令展示一个别名，README 保留全部别名和配置键', () => {
  const readme = readFileSync('readme.md', 'utf8')
  const source = readFileSync('src/index.ts', 'utf8')
  const rows = (text: string) => text.split(/\r?\n/).filter(line => line.startsWith('| `anime'))
  // 官方 help 插件自动接管没有 action 的主指令。
  assert.doesNotMatch(source, /\bcmd\.action\s*\(/)
  const commands = rows(readme)
  const consoleRows = rows(usage)
  assert.equal(usage.match(/^\| 英文指令/gm)?.length, 1)
  const registered = new Map<string, string[]>()
  for (const [, name, aliases] of source.matchAll(/(?:ctx\.command|cmd\.subcommand)\('(anime|\.\w+)[^\n]*(?:\n\s*\.alias\(([^)]+)\))?/g)) {
    registered.set(name === 'anime' ? name : 'anime' + name, Array.from((aliases ?? '').matchAll(/'([^']+)'/g), m => m[1]))
  }
  for (const [, name, alias] of source.matchAll(/\['(\w+)', '(番剧[^']+)'\]/g)) {
    registered.set('anime.' + name, [alias])
  }
  assert.equal(commands.length, registered.size)
  assert.equal(consoleRows.length, registered.size)
  const shown = new Set<string>()
  for (const line of consoleRows) {
    const [, spec, alias] = line.split('|')
    const name = spec.trim().split('`')[1]
    const aliases = registered.get(name)
    assert.ok(aliases, name)
    assert.ok(aliases.length ? aliases.includes(alias.trim()) : alias.trim() === '无', name)
    shown.add(name)
  }
  assert.equal(shown.size, registered.size)
  for (const line of commands) {
    const [, spec, names] = line.split('|')
    const name = spec.trim().split('`')[1].split(' ')[0]
    assert.deepEqual(registered.get(name), names.trim() === '无' ? [] : names.trim().split(' / '), name)
    registered.delete(name)
  }
  for (const [group, value] of Object.entries(Config({}))) {
    const keys = typeof value === 'object' ? Object.keys(value).map(key => group + '.' + key) : [group]
    for (const key of keys) assert.ok(readme.includes('| `' + key + '` |'), key)
  }
})

test('全局关闭时保存会话设置，但不提示推送已开启', () => withGroup(async (deps, session) => {
  deps.config.push.dailyEnabled = false
  const reply = String(await commandOn(deps, session, '每日'))
  assert.match(reply, /全局关闭/)
  assert.doesNotMatch(reply, /已开启/)
  assert.match(await commandSettings(deps, session, 'time', '每日 09:30'), /09:30.*全局关闭[\s\S]*控制台/)
  assert.equal((await deps.digest.getChannel('test', 'g'))?.dailyEnabled, true)
}))

test('群聊网络错误保留原因分类，隐藏底层异常', () => {
  assert.match(formatNetworkError(new Error('ETIMEDOUT timeout')), /超时/)
  assert.doesNotMatch(formatNetworkError(new Error('internal details')), /internal details/)
})

test('关闭调试时恢复原日志级别，保留手动调整', () => {
  const log = new Logger('anime-debug-test')
  log.level = 2
  const restore = setupDebug(true, log)
  assert.equal(log.level, 3)
  restore()
  assert.equal(log.level, 2)
  const dispose = setupDebug(true, log)
  log.level = 1
  dispose()
  assert.equal(log.level, 1)
})
