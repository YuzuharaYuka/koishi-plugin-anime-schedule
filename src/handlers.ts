import { foldTitle } from './utils/fold'
import { commitBatch, parseId, resolveBatch } from './services/batch'
import { kinds, effective, preferences, timeLines, noticeLines } from './services/preferences'
import { modeLine } from './settings'
import type { Scheduler } from './services/scheduler'
import { Context, h, Logger, Session } from 'koishi'
import { DIGEST_LABELS, RESPONSES, getMessages } from './constants'
import type { Config } from './config'
import type { Digest, DigestItem, DigestKind } from './types'
import type { DigestService } from './services/digest'
import { INFO_FETCH_CONCURRENCY, type InfoService, type SubjectInfo } from './services/info'
import { sendTextDigest } from './services/dispatch'
import { toRenderPayload, type Renderer } from './render/image'
import { renderInfoText, renderSearchText } from './render/text'
import { addDays, getDayStartMs, getLocalWeekday, getSeasonStartMonth, today } from './utils/time'
import { clamp, formatNetworkError, mapLimit, truncate } from './utils'

const KIND_ALIASES: Record<string, DigestKind> = {
  daily: 'daily',
  每日: 'daily',
  today: 'daily',
  night: 'night',
  深夜: 'night',
  今晚: 'night',
  late: 'night',
  weekly: 'weekly',
  每周: 'weekly',
  本周: 'weekly',
  week: 'weekly',
  season: 'season',
  季度: 'season',
  本季: 'season',
}

/** 指令层依赖集合 */
export interface HandlerContext {
  scheduler: Scheduler
  ctx: Context
  config: Config
  logger: Logger
  digest: DigestService
  renderer: Renderer
  /** 单部作品详情（`anime.info`），与推送路径无关，只服务交互查询 */
  info: InfoService
}

/** 订阅表里的 tid 形如 `bgm:<Bangumi 条目 ID>` */
const BGM_TID = /^bgm:(\d+)$/

/** 用户直接给出的 Bangumi 条目 ID */
const BGM_ID = /^\d+$/

type SearchPick = Pick<DigestItem, 'tid' | 'bgmId'>

/** 一次检索的结果，供 `anime.sub <序号>` 复用 */
const searchCache = new Map<string, { at: number; items: SearchPick[] }>()
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000
const SEARCH_CACHE_MAX = 500

function cacheKey(session: Session): string {
  return `${platformOf(session)}:${channelOf(session)}:${session.userId}`
}

function readSearchCache(session: Session): SearchPick[] {
  const key = cacheKey(session)
  const cached = searchCache.get(key)
  if (!cached) return []
  if (Date.now() - cached.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key)
    return []
  }
  return cached.items
}

function writeSearchCache(session: Session, items: SearchPick[]): void {
  searchCache.set(cacheKey(session), { at: Date.now(), items })
  if (searchCache.size > SEARCH_CACHE_MAX) {
    const oldest = [...searchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 200)
    for (const [key] of oldest) searchCache.delete(key)
  }
}

/** `Event.channelId` 与 `platform` 在类型上是可选的，这里统一收口 */
function channelOf(session: Session): string {
  return session.channelId || session.userId || ''
}

/** 私聊没有 guildId；数据库字段必填，用空串表示 */
function guildOf(session: Session): string {
  return session.guildId ?? ''
}

/**
 * 把索引层面向日志的来源词翻成用户能读的短句：正常情况是"随插件内置"，
 * 出现磁盘缓存或 CDN 镜像才值得看一眼。
 */
function describeIndexSource(source: string): string {
  switch (source) {
    case '本地依赖包': return '随插件内置 (bangumi-data)'
    case '磁盘缓存': return '本地磁盘缓存 (bangumi-data)'
    case 'CDN 镜像': return '已从远程更新 (bangumi-data)'
    default: return source || '未知'
  }
}

function platformOf(session: Session): string {
  return session.platform ?? ''
}

// #region 推送内容指令

/** 构建一次推送内容并回复当前会话 */
async function replyDigest(deps: HandlerContext, session: Session, digest: Digest): Promise<void> {
  const { config, renderer, logger } = deps

  // 内容已经拿到手，评分过期的条目趁出图这段时间在后台补，不占用这次指令的等待
  deps.digest.localizer.kickScoreRefresh()

  if (!digest.groups.length) {
    await session.send([digest.header, digest.summary].filter(Boolean).join('\n'))
    return
  }

  if (config.output.format === 'image') {
    try {
      const buffer = await renderer.render(toRenderPayload(digest, getMessages(config.locale)))
      await session.send(h.image(buffer, 'image/jpeg'))
      return
    } catch (error) {
      logger.warn('[command] 出图失败，改用文本发送:', error)
    }
  }

  const content = await sendTextDigest(session.bot, session.guildId ?? '', config, digest)
  await session.send(content)
}

/** 取当前频道已订阅的作品：指令层直接调 `buildDaily()` 等入口默认不带订阅集合，这里统一补上 */
function subscribedOf(deps: HandlerContext, session: Session): Promise<Set<string>> {
  return deps.digest.subscribedKeys(platformOf(session), channelOf(session))
}

/** 手动查看当日更新表，`offset` 为相对今天的日期偏移 */
export async function commandToday(deps: HandlerContext, session: Session, offset = 0, only = false): Promise<void> {
  await withProgress(deps, session, 'anime.today', async () => {
    const subscribed = await subscribedOf(deps, session)
    await replyDigest(deps, session, await deps.digest.buildDaily(offset, subscribed, Date.now(), only))
  })
}

/** 手动查看今晚深夜档 */
export async function commandNight(deps: HandlerContext, session: Session, only = false): Promise<void> {
  await withProgress(deps, session, 'anime.night', async () => {
    const subscribed = await subscribedOf(deps, session)
    await replyDigest(deps, session, await deps.digest.buildNight(subscribed, Date.now(), only))
  })
}

/** 手动查看本周更新表 */
export async function commandWeekly(deps: HandlerContext, session: Session, only = false): Promise<void> {
  await withProgress(deps, session, 'anime.week', async () => {
    const subscribed = await subscribedOf(deps, session)
    await replyDigest(deps, session, await deps.digest.buildWeekly(subscribed, Date.now(), only))
  })
}

/**
 * 手动查看新番表：不带参数看当季，带参数可查往季或下一季。允许往后看——
 * bangumi-data 通常已收录下一季的部分作品（先行公布的首播时间）。
 */
export async function commandSeason(
  deps: HandlerContext,
  session: Session,
  target?: string,
  offsetOption?: number,
  only = false,
): Promise<string | h | void> {
  const { digest } = deps
  // 相对偏移必须用 `-o` 传：`anime.season -1` 里的 `-1` 会被 CLI 当成选项，位置参数收不到
  const parsed = parseSeasonTarget(target, digest.timeZone)
  if (parsed.error) {
    deps.logger.debug('[command] anime.season 参数无法识别')
    return parsed.error
  }
  // `-o` 走 Koishi 的 number 域，`1.5` 也能进来；季度偏移必须是整数，否则会算出「2.5 月新番」
  const offset = offsetOption === undefined ? parsed.offset : Math.trunc(offsetOption)
  if (offset !== undefined && (offset > SEASON_FUTURE_LIMIT || offset < -40)) {
    deps.logger.debug('[command] anime.season 偏移越界: %d', offset)
    return offset > 0
      ? `最多往后查 ${SEASON_FUTURE_LIMIT} 季——更远的季度还没公布。`
      : '可查询的季度范围最多往前 40 季（约 10 年）。'
  }
  await withProgress(deps, session, 'anime.season', async () => {
    const subscribed = await subscribedOf(deps, session)
    await replyDigest(deps, session, await digest.buildSeason(offset ?? 0, subscribed, Date.now(), only))
  })
}

/** 允许往后查询的季度数：再往后多为空白 */
const SEASON_FUTURE_LIMIT = 2

/** 季度参数的解析结果 */
interface SeasonTarget {
  offset?: number
  error?: string | h
}

const SEASON_WORDS: Record<string, number> = { 冬: 1, 春: 4, 夏: 7, 秋: 10 }

/**
 * 解析季度参数：`2025-04` / `2025/4` / `2025年4月` / `25春` 等年月写法，
 * 或纯数字偏移（`-1` 上一季、`0` 当季、`+1` 下一季）。不传时返回当季。
 */
function parseSeasonTarget(raw: string | undefined, timeZone: string): SeasonTarget {
  const text = (raw ?? '').trim()
  if (!text) return {}

  // 纯数字：相对当前季度的偏移
  if (/^[+-]?\d+$/.test(text)) return { offset: Number(text) }

  // 年 + 季名，例如 25春 / 2025夏
  const named = /^(\d{2,4})\s*([冬春夏秋])$/.exec(text)
  if (named) {
    const year = normalizeYear(Number(named[1]))
    if (year === null) return { error: h.text(`无法识别年份: ${named[1]}`) }
    return { offset: seasonOffsetOf(year, SEASON_WORDS[named[2]], timeZone) }
  }

  // 年 + 月，例如 2025-04 / 2025/4 / 2025年4月
  const dated = /^(\d{2,4})\s*[-/年.]\s*(\d{1,2})\s*月?$/.exec(text)
  if (dated) {
    const year = normalizeYear(Number(dated[1]))
    if (year === null) return { error: `无法识别年份: ${dated[1]}` }
    const month = Number(dated[2])
    if (month < 1 || month > 12) return { error: `月份 ${month} 不合法，应为 1-12。` }
    return { offset: seasonOffsetOf(year, getSeasonStartMonth(month), timeZone) }
  }

  return { error: h.text(`无法识别季度“${text}”。请发送「本季新番 2026-07」或「本季新番 26夏」。`) }
}

/** `25` → `2025`（两位年份按 2000 年后解释） */
function normalizeYear(value: number): number | null {
  if (value >= 1000) return value
  if (value >= 70 && value <= 99) return 1900 + value
  if (value >= 0 && value <= 69) return 2000 + value
  return null
}

/** 目标季度相对当前季度的偏移 */
function seasonOffsetOf(year: number, startMonth: number, timeZone: string): number {
  const date = today(timeZone)
  const currentYear = Number(date.slice(0, 4))
  const currentStart = getSeasonStartMonth(Number(date.slice(5, 7)))
  const current = currentYear * 4 + (currentStart - 1) / 3
  const target = year * 4 + (startMonth - 1) / 3
  return target - current
}

/** 手动触发一次与定时推送完全一致的内容 */
export async function commandPush(deps: HandlerContext, session: Session, kindText: string): Promise<string | h | void> {
  const kind = KIND_ALIASES[(kindText ?? '').trim().toLowerCase()]
  if (!kind) return RESPONSES.invalidDigest(kindText ?? '')
  await withProgress(deps, session, 'anime.push', async () => {
    const channel = await deps.digest.getChannel(platformOf(session), channelOf(session))
    const only = effective(deps.config, preferences(channel)).mode === 'subscribed'
    await replyDigest(deps, session, await deps.digest.build(kind, platformOf(session), channelOf(session), Date.now(), only))
  })
}

/** 检索作品并缓存结果，便于随后订阅 */
export async function commandSearch(
  deps: HandlerContext,
  session: Session,
  keyword: string,
  options: { limit?: number } = {},
): Promise<string | h | void> {
  const { digest } = deps
  const query = (keyword ?? '').trim()
  if (!query) return '请输入要搜索的关键词。'
  const limit = clamp(options.limit ?? 10, 1, 50)

  await session.send(h('quote', { id: session.messageId }) + h.escape(`正在搜索“${query}”…`))

  try {
    // 索引层是本地数据，检索不产生任何网络请求
    const items = await digest.search(query, limit)
    if (!items.length) {
      deps.logger.debug('[command] anime.search 无结果')
      return RESPONSES.emptySearch(query)
    }
    writeSearchCache(session, items)
    deps.logger.debug('[command] anime.search 完成: %d 条', items.length)

    // 仅输出文本列表（含评分与档期）：十余条结果逐条出详情卡会刷屏且难以分辨，
    // 查看详情用 `anime.info <序号>` 或直接点 ID
    return h.text(renderSearchText(items, query, deps.config))
  } catch (error) {
    deps.logger.warn('[command] 搜索失败:', error)
    return `搜索失败。${formatNetworkError(error)}`
  }
}

/**
 * 番剧详情。按目标类型分两条路径：
 *
 * - **唯一一部**：`anime.info 253104`（Bangumi 条目 ID）或 `anime.info 3`（上次搜索结果序号），出单张详情卡。
 * - **关键词**：`anime.info 芙莉莲`，命中各部各出一张卡，多张时走合并转发。
 *   上限由 `output.infoKeywordLimit` 控制，`0` 表示不限制。
 */
export async function commandInfo(
  deps: HandlerContext,
  session: Session,
  target: string,
): Promise<string | h | void> {
  const raw = (target ?? '').trim()
  if (!raw) return '发送「番剧详情 作品名」，也可使用 ID 或搜索序号。'

  // ── 唯一一部：条目 ID / 搜索结果序号 ──
  const id = resolveInfoId(deps, session, raw)
  if (id !== null) return sendInfoDetail(deps, session, id)
  deps.logger.debug('[command] anime.info 按关键词查询')

  // ── 关键词：命中几部就出几张卡，0 表示不限制 ──
  const keyword = raw.replace(/^bgm:/i, '')
  let found: DigestItem[]
  try {
    found = await deps.digest.search(keyword, deps.config.output.infoKeywordLimit)
  } catch (error) {
    deps.logger.warn('[command] 详情检索失败:', error)
    return `查询失败。${formatNetworkError(error)}`
  }
  if (!found.length) return RESPONSES.emptySearch(keyword)
  deps.logger.debug('[command] anime.info 关键词命中: %d 部', found.length)

  const picks = found
    .map((item) => ({ bgmId: item.bgmId, aniListId: item.aniListId }))
    .filter((pick): pick is { bgmId: number; aniListId: number | null } => pick.bgmId !== null)
  if (!picks.length) return RESPONSES.notFound

  try {
    const subscribed = await subscribedIds(deps, session)
    // 先用索引里的 AniList ID 一次问完状态（按 id_in 批量，而不是逐部搜标题）
    await deps.info.prefetchAniListStates(
      picks.map((pick) => pick.aniListId).filter((id): id is number => id !== null),
    )
    // 逐部取详情：串行时 20 部要 20 多秒，故按 INFO_FETCH_CONCURRENCY 并发。
    // 结果保持输入顺序，详情卡顺序才与检索相关度一致。
    const nodes = await mapLimit(picks, INFO_FETCH_CONCURRENCY, async ({ bgmId, aniListId }) => {
      const detail = await deps.info.fetch(bgmId, subscribed.has(`bgm:${bgmId}`), aniListId)
      return detail ? renderInfoNode(deps, detail) : null
    })
    const details = nodes.filter((node): node is h => node !== null)
    if (!details.length) return RESPONSES.notFound

    // 单条直接发；多条走合并转发，每条为一个完整详情卡
    if (details.length === 1) return details[0]

    // 与推送同一判据：配置开启**且**适配器声明支持，否则合并转发会被平台拒绝
    const canForward = deps.config.output.useForward && session.bot?.supports('message.forward')
    if (!canForward) {
      // 不能平铺多张卡，只发首张并提示其余数量
      await session.send(details[0])
      return h.text(`另有 ${details.length - 1} 部，发送「番剧搜索 ${keyword}」查看全部，或用「番剧详情 ID」单独查看。`)
    }
    return h('figure', [...details])
  } catch (error) {
    deps.logger.warn('[command] 查询作品详情失败:', error)
    return `查询失败。${formatNetworkError(error)}`
  }
}

/**
 * 解析出唯一的 Bangumi 条目 ID；非唯一目标返回 `null`，交给关键词检索。
 *
 * 纯数字优先按搜索结果序号解释，序号越界或无搜索结果时才作为条目 ID，与 `anime.sub` 规则一致。
 */
function resolveInfoId(deps: HandlerContext, session: Session, raw: string): number | null {
  const tid = BGM_TID.exec(raw)
  if (tid) return Number(tid[1])
  if (!BGM_ID.test(raw)) return null

  const picked = readSearchCache(session)[Number(raw) - 1]
  if (picked?.bgmId != null) return picked.bgmId
  return Number(raw)
}

/** 查询并发送单部作品的详情卡 */
async function sendInfoDetail(deps: HandlerContext, session: Session, bgmId: number): Promise<string | h> {
  await session.send(h('quote', { id: session.messageId }) + `正在查询番剧详情（ID ${bgmId}）…`)
  try {
    const subscribed = await isSubscribed(deps, session, `bgm:${bgmId}`)
    const detail = await deps.info.fetch(bgmId, subscribed, deps.digest.index.bySubjectId(bgmId)?.aniListId)
    if (!detail) return RESPONSES.notFound
    deps.logger.debug('[command] anime.info ID 命中: %d', bgmId)
    return (await renderInfoNode(deps, detail)) ?? h.text(renderInfoText(detail, deps.config))
  } catch (error) {
    deps.logger.warn('[command] 查询作品详情失败:', error)
    return `查询失败。${formatNetworkError(error)}`
  }
}

/** 出图，失败时退回文本；两者都不可用时返回 `null` */
async function renderInfoNode(deps: HandlerContext, detail: SubjectInfo): Promise<h | null> {
  if (!detail.nextEpisode && detail.bgmId && (detail.status === 'airing' || detail.status === 'upcoming')) {
    const entry = deps.digest.index.bySubjectId(detail.bgmId)
    if (entry?.recurring && entry.broadcastMs && entry.periodDays && entry.periodDays > 0) {
      const period = entry.periodDays * 86400000
      const step = Math.max(0, Math.ceil((Date.now() - entry.broadcastMs) / period))
      const atMs = entry.broadcastMs + step * period
      if ((!entry.endMs || atMs <= entry.endMs) && (!detail.totalEpisodes || step < detail.totalEpisodes)
        && (detail.airedEpisodes === step || (step === 0 && detail.status === 'upcoming'))) {
        detail.nextEpisode = { label: deps.info.formatMoment(atMs), atMs, episode: step + 1, estimated: true }
      }
    }
  }
  if (deps.config.output.format !== 'image') return h.text(renderInfoText(detail, deps.config))
  try {
    const buffer = await deps.renderer.renderInfo(detail)
    return h.image(buffer, 'image/jpeg')
  } catch (error) {
    // 与推送表同样兜底：出图失败退回文本
    deps.logger.warn('[command] 详情出图失败，改用文本:', error)
    return h.text(renderInfoText(detail, deps.config))
  }
}

/** 本会话已订阅的 tid 集合，用于在详情卡上标「已订阅」 */
async function subscribedIds(deps: HandlerContext, session: Session): Promise<Set<string>> {
  const rows = await deps.digest.listSubscriptions(platformOf(session), channelOf(session))
  return new Set(rows.map((row) => row.tid))
}

/** 该作品是否已被本会话订阅 */
async function isSubscribed(deps: HandlerContext, session: Session, tid: string): Promise<boolean> {
  const rows = await deps.digest.listSubscriptions(platformOf(session), channelOf(session))
  return rows.some((row) => row.tid === tid)
}

// #endregion

// #region 订阅管理

/**
 * 查看本会话订阅列表。每条的「状态」按优先级取：今日有播出 → 时刻与集数；
 * 否则下一次播出的日期；已播完 → 明确写出（调度器会自动移除）；都取不到 → 暂无排期。
 */
export async function commandSubList(deps: HandlerContext, session: Session): Promise<string | h | void> {
  const { config, digest } = deps
  try {
    const rows = await digest.listSubscriptions(platformOf(session), channelOf(session))
    if (!rows.length) return RESPONSES.noSubscription
    deps.logger.debug('[command] anime.list: %d 部订阅', rows.length)

    const messages = getMessages(config.locale)
    const date = today(digest.timeZone)

    // 一次问 31 天，够覆盖「下次播出」；同时按条目 ID 重新解析名字（订阅时记的会过时）
    const tids = rows.map((row) => row.tid)
    const upcoming = await digest.upcomingAirings(tids, 31)
    // `upcomingAirings` 会滤掉已播完的作品，故单独查询一次用于标注「已播完」
    const finished = new Set(await digest.finishedSubscriptionTids(tids))
    const names = await digest.resolveSubscriptionNames(tids)
    const nextOf = new Map<string, DigestItem>()
    const todayOf = new Map<string, DigestItem>()
    for (const item of upcoming) {
      if (!nextOf.has(item.tid)) nextOf.set(item.tid, item)
      if (item.date === date && !todayOf.has(item.tid)) todayOf.set(item.tid, item)
    }

    const lines = rows.map((row, index) => {
      const name = names.get(row.tid) ?? row.tid
      const id = /^bgm:(\d+)$/.exec(row.tid)?.[1] ?? row.tid
      const todayItem = todayOf.get(row.tid)
      const nextItem = todayItem ?? nextOf.get(row.tid)
      let status: string
      if (todayItem) {
        status = `今日 ${todayItem.time} · ${messages.episodeUnit(todayItem.episodeCount)}`
      } else if (nextItem) {
        status = `下次 ${nextItem.date} ${nextItem.time} · ${messages.episodeUnit(nextItem.episodeCount)}`
      } else if (finished.has(row.tid)) {
        status = '已播完，稍后自动移除'
      } else {
        status = '暂无排期'
      }
      return `${index + 1}. ${truncate(name, 50)}  ID:${id}\n    ${status}`
    })
    return h.text([`订阅列表  共 ${rows.length} 部`, ...lines].join('\n'))
  } catch (error) {
    deps.logger.warn('[command] 读取订阅列表失败:', error)
    return RESPONSES.databaseFailed
  }
}

export async function commandSubAdd(deps: HandlerContext, session: Session, target: string): Promise<string | h> {
  const raw = target.trim()
  if (!raw) return '用法示例\n番剧订阅 葬送的芙莉莲\n番剧订阅 400602 425909\n多个标题用逗号分隔。'
  // 仅纯代码列表按空白切分，保留英文标题内的空格和季数。
  const parts = (raw.match(/《[^》]+》|[^,，、;；\n《]+/g) ?? []).map(s => s.trim()).filter(Boolean).flatMap(part => {
    const words = part.split(/\s+/)
    return words.every(word => parseId(word)) ? words : [part]
  })
  if (!parts.length || parts.length > 100) return '每次可订阅 1 至 100 部作品。'
  const ids: string[] = []
  const choices: SearchPick[] = []
  const notes: string[] = []
  try {
    await deps.digest.index.ensure()
    for (const part of parts) {
      if (/^(?:bgm:|id[:：]|\d+$)/i.test(part)) {
        const pick = parts.length === 1 && BGM_ID.test(part) && readSearchCache(session)[Number(part) - 1]
        ids.push(pick ? pick.tid : part)
        continue
      }
      const query = part.replace(/^《(.+)》$/, '$1')
      const folded = foldTitle(query)
      const matches = deps.digest.index.search(query, 0).filter(item => item.bangumiId !== null)
      const named = matches.map(item => ({ item, names: [item.title, item.zhHans, item.zhHant, item.en].filter(Boolean) }))
      const exact = named.filter(({ names }) => names.includes(query))
      const normalized = named.filter(({ names }) => names.some(name => foldTitle(name) === folded))
      const best = exact.length ? exact : normalized.length ? normalized : named
      const found = [...new Map(best.map(({ item }) => [item.bangumiId, item])).values()]
      if (found.length === 1) ids.push(String(found[0].bangumiId))
      else if (!found.length) notes.push('未找到  ' + truncate(part, 50))
      else {
        notes.push('有多个匹配  ' + truncate(part, 50))
        for (const item of found.slice(0, Math.min(5, 15 - choices.length))) {
          choices.push({ tid: 'bgm:' + item.bangumiId, bgmId: item.bangumiId })
          const year = item.beginMs ? new Date(item.beginMs).getUTCFullYear() : ''
          notes.push(`${choices.length}. ${truncate(item.zhHans || item.title, 44)}  ${year}  ID:${item.bangumiId}`)
        }
      }
    }
    if (choices.length) {
      if (choices.length >= 15) notes.push('候选较多，可用「番剧搜索 标题」缩小范围。')
      writeSearchCache(session, choices)
      notes.push('10 分钟内发送「番剧订阅 序号」选择，例如「番剧订阅 1」。')
    }
    if (ids.length) {
      const batch = resolveBatch(deps, ids)
      notes.unshift(await commitBatch(deps, session, batch, undefined, true))
    }
    return h.text(notes.join('\n'))
  } catch (error) {
    deps.logger.warn('[command] 订阅失败:', error)
    return RESPONSES.subscribeFailed
  }
}

/**
 * 取消订阅。参数可以是订阅列表序号、Bangumi 条目 ID，或 `bgm:253104` 形式的 tid。
 *
 * 纯数字**先按序号、再按条目 ID** 解释：序号在范围内就取该行，否则当作条目 ID。
 * 与 `anime.info` / `anime.sub` 同一套规则。
 */
export async function commandSubRemove(deps: HandlerContext, session: Session, target: string): Promise<string | h | void> {
  const { digest } = deps
  const raw = (target ?? '').trim()
  if (!raw) return '请提供要取消订阅的作品 ID 或订阅列表中的序号。'

  try {
    const rows = await digest.listSubscriptions(platformOf(session), channelOf(session))
    if (!rows.length) return RESPONSES.noSubscription

    // 订阅记录里的 tid 是 `bgm:<id>`，裸 ID 必须先补齐前缀才能比对
    const explicit = BGM_TID.test(raw) ? raw : null
    const numeric = BGM_ID.test(raw) ? Number(raw) : null
    const picked = explicit
      ? rows.find((row) => row.tid === explicit)
      : numeric === null
        ? rows.find((row) => row.tid === raw)
        : rows[numeric - 1] ?? rows.find((row) => row.tid === `bgm:${numeric}`)
    if (!picked) return RESPONSES.invalidIndex(raw)

    await digest.removeSubscriptions(platformOf(session), channelOf(session), [picked.tid])
    deps.logger.debug('[command] anime.remove 完成: %s', picked.tid)
    return h.text(`已取消订阅《${picked.title || picked.tid}》。`)
  } catch (error) {
    deps.logger.warn('[command] 取消订阅失败:', error)
    return RESPONSES.databaseFailed
  }
}

/** 清空本会话的全部订阅 */
export async function commandSubClear(deps: HandlerContext, session: Session): Promise<string | void> {
  const { digest } = deps
  try {
    const count = await digest.clearSubscriptions(platformOf(session), channelOf(session))
    if (!count) return RESPONSES.noSubscription
    deps.logger.debug('[command] anime.clear: %d 部', count)
    return `已清空本会话的 ${count} 部订阅。`
  } catch (error) {
    deps.logger.warn('[command] 清空订阅失败:', error)
    return RESPONSES.databaseFailed
  }
}

/** 查询订阅作品未来若干天的播出计划 */
export async function commandNext(deps: HandlerContext, session: Session, daysText?: string): Promise<string | h | void> {
  const { config, digest } = deps
  const parsed = Number.parseInt(daysText ?? '7', 10)
  const days = clamp(Number.isFinite(parsed) ? parsed : 7, 1, 31)
  try {
    const rows = await digest.listSubscriptions(platformOf(session), channelOf(session))
    if (!rows.length) return RESPONSES.noSubscription

    const now = Date.now()
    const airings = (await digest.upcomingAirings(rows.map((row) => row.tid), days, now)).filter(item => item.atMs > now)
    if (!airings.length) return `已订阅的作品在未来 ${days} 天内暂无排期。`
    deps.logger.debug('[command] anime.next: %d 天 / %d 场', days, airings.length)

    const messages = getMessages(config.locale)
    const lines: string[] = []
    let currentDate = ''
    for (const item of airings) {
      if (item.date !== currentDate) {
        currentDate = item.date
        const weekday = messages.weekdayNames[getLocalWeekday(getDayStartMs(item.date, digest.timeZone), digest.timeZone)] ?? ''
        // 分组标题前留一个空行，与推送表的分组样式一致
        lines.push(`${lines.length ? '\n' : ''}【${item.date} ${weekday}】`.trimEnd())
      }
      const episode = item.recurring && item.episodeCount > 0 ? messages.episodeUnit(item.episodeCount) : ''
      lines.push(`${episode ? `${item.time} ${episode}` : item.time}\n  ${truncate(item.name, 60)}`)
    }

    return h.text([`追番计划  未来 ${days} 天`, ...lines].join('\n'))
  } catch (error) {
    deps.logger.warn('[command] 查询订阅计划失败:', error)
    return `查询失败。${formatNetworkError(error)}`
  }
}

// #endregion

// #region 推送开关

export function commandOn(deps: HandlerContext, session: Session, kindText?: string): Promise<string | h | void> {
  return togglePush(deps, session, kindText, true)
}

export function commandOff(deps: HandlerContext, session: Session, kindText?: string): Promise<string | h | void> {
  return togglePush(deps, session, kindText, false)
}

async function togglePush(
  deps: HandlerContext,
  session: Session,
  kindText: string | undefined,
  enabled: boolean,
): Promise<string | h | void> {
  const { ctx, config, digest } = deps
  const channelId = channelOf(session)
  if (!channelId) return RESPONSES.needSession
  const guildId = guildOf(session)

  const raw = (kindText ?? '').trim().toLowerCase()
  const kind = raw ? KIND_ALIASES[raw] : null
  if (raw && !kind) return RESPONSES.invalidKind(kindText ?? '')

  try {
    // 首次为本会话建记录时，四种推送一律先关：`anime.on weekly` 只该开本周表，
    // 若默认给 `true`，新会话里执行一次 `anime.off weekly` 反而会静默打开另外三种
    const existing = await digest.getChannel(platformOf(session), channelId)
    if (!existing) {
      await digest.ensureChannel({
        platform: platformOf(session),
        channelId,
        guildId,
        botId: session.selfId,
        dailyEnabled: false,
        nightEnabled: false,
        weeklyEnabled: false,
        seasonEnabled: false,
        enabled: true,
      })
    } else if (existing.botId !== session.selfId || existing.guildId !== guildId) {
      // 机器人换号或频道迁移后，开播提醒要能找到当前机器人；顺手刷新归属信息
      await ctx.database.set('anime_channel', {
        platform: platformOf(session),
        channelId,
      }, { botId: session.selfId, guildId })
    }
    await digest.setKinds(
      platformOf(session),
      channelId,
      kind === 'daily' ? { dailyEnabled: enabled }
        : kind === 'night' ? { nightEnabled: enabled }
          : kind === 'weekly' ? { weeklyEnabled: enabled }
            : kind === 'season' ? { seasonEnabled: enabled }
              : { dailyEnabled: enabled, nightEnabled: enabled, weeklyEnabled: enabled, seasonEnabled: enabled },
    )

    deps.scheduler.invalidate()
    const scope = kind ? DIGEST_LABELS[kind] : '全部定时推送'
    deps.logger.debug('[command] anime.on/off: %s %s', scope, enabled ? '开' : '关')
    if (!enabled) return `已关闭${scope}。订阅提醒不受影响。`
    const lines = timeLines(config, await digest.getChannel(platformOf(session), channelId))
    const selected = kinds.filter(key => !kind || key === kind)
    const blocked = selected.some(key => !config.push[`${key}Enabled`])
    return [
      `${blocked ? '已保存推送设置' : '已开启' + scope}（${config.timeZone}）`,
      ...selected.map(key => lines[kinds.indexOf(key)]),
      ...(blocked ? ['全局关闭的项目需在控制台开启总开关。'] : []),
    ].join('\n')
  } catch (error) {
    deps.logger.warn('[command] 更新推送开关失败:', error)
    return RESPONSES.databaseFailed
  }
}

/** 查看本会话的推送状态 */
export async function commandStatus(deps: HandlerContext, session: Session, verbose = false): Promise<string | void> {
  const { ctx, config, digest } = deps
  const channelId = channelOf(session)
  if (!channelId) return RESPONSES.needSession

  try {
    const channel = await digest.getChannel(platformOf(session), channelId)
    const subscriptions = await digest.listSubscriptions(platformOf(session), channelId)
    const date = today(digest.timeZone)
    const dayStart = getDayStartMs(date, digest.timeZone)
    const tomorrow = getDayStartMs(addDays(date, 1, digest.timeZone), digest.timeZone)
    // 只取今天的记录；以前是全量取回再在内存里过滤，推送记录攒久后会越来越慢
    const dispatches = await ctx.database.get('anime_dispatch', {
      platform: platformOf(session),
      channelId,
      pending: false,
      dispatchedAt: { $gte: dayStart, $lt: tomorrow },
    })
    const formatText = config.output.format === 'image'
      ? `图片 (${config.output.layout === 'list' ? '卡片列表' : '时间表'})`
      : `纯文本${config.output.useForward ? ' (合并转发)' : ''}`
    deps.logger.debug('[command] anime.status: %d 部订阅 / %d 条推送记录', subscriptions.length, dispatches.length)

    const diagnostics = verbose ? [
      `发送格式  ${formatText}`,
      `本地化  ${digest.localizer.enabled ? `已开启 (${config.localize.titleStyle})` : '已关闭'}`,
      // 用索引层的真实来源而非写死：`bangumi-data` 取不到时会退化为远程拉取，状态页正是用来诊断这种情况的
      `数据来源  ${describeIndexSource(digest.index.source)} (${digest.index.size} 部) / Bangumi / AniList`,
      `索引刷新  ${config.advanced.dataRefreshHours > 0 ? `每 ${config.advanced.dataRefreshHours} 小时` : '关闭'}`,
    ] : []
    return [
      `定时推送（${date}，${config.timeZone}）`,
      ...timeLines(config, channel, new Set(dispatches.map(row => row.digestKind))),
      modeLine(deps, preferences(channel)),
      `订阅番剧  ${subscriptions.length} 部${config.range.maxPerChannel > 0 ? ` (上限 ${config.range.maxPerChannel})` : ''}`,
      '',
      '订阅提醒',
      ...noticeLines(config, preferences(channel)),
      '',
      // 按记录时间统计：`sub`（开播提醒）的去重键里带的是时刻而不是日期，不能靠键判断
      `今日推送  ${dispatches.length} 条`,
      ...diagnostics,
      '发送「番剧帮助」查看指令。',
    ].join('\n')
  } catch (error) {
    deps.logger.warn('[command] 查询状态失败:', error)
    return RESPONSES.databaseFailed
  }
}

// #endregion

/** 耗时操作先回执，再给结果 */
async function withProgress(
  deps: HandlerContext,
  session: Session,
  name: string,
  task: () => Promise<void>,
): Promise<void> {
  await session.send(h('quote', { id: session.messageId }) + '正在查询番剧排期…')
  const started = Date.now()
  try {
    await task()
    deps.logger.debug('[command] %s 完成 (%dms)', name, Date.now() - started)
  } catch (error) {
    deps.logger.warn('[command] %s 失败 (%dms)', name, Date.now() - started, error)
    await session.send(`排期查询失败。${formatNetworkError(error)}`)
  }
}
