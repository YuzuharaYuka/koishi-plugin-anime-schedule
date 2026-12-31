import { ChannelStore } from './channel'
import { SubscriptionStore } from './subscription'
import { EligibilityService } from './eligibility'
import { ScheduleService, type AiringsOptions } from './schedule'
import type { Context, Logger } from 'koishi'
import type { Config } from '../config'
import type {
  AnimeChannel,
  Digest,
  DigestGroup,
  DigestItem,
  DigestKind,
  LocalizeCacheEntry,
} from '../types'
import {
  BUILD_CACHE_MAX_ENTRIES,
  BUILD_CACHE_TTL_MS,
  DAILY_OFFSET_MAX,
  DAILY_OFFSET_MIN,
  LATE_NIGHT_END_HOUR,
  MIN_SCORE_VOTES,
  getMessages,
} from '../constants'
import type { AiringState } from '../types'
import type { AiringStatusService } from './airing'
import { Localizer } from './localizer'
import { VerdictCache } from './verdicts'
import type { HttpClient } from './network'
import { BangumiDataIndex, type AirCandidate, type IndexEntry } from '../data/bangumi-data'
import {
  SEASON_NAMES,
  addDays,
  formatClock,
  formatDate,
  formatDayLabel,
  getDayStartMs,
  getLocalWeekday,
  getSeasonStartMonth,
  parseClock,
  resolveNightWindow,
  today,
} from '../utils/time'
import { clamp } from '../utils'

/** 订阅表的 tid 形如 `bgm:<Bangumi 条目 ID>` */
const BGM_TID_RE = /^bgm:(\d+)$/

/** 用户也可以直接给纯数字的 Bangumi 条目 ID */
const BGM_ID_RE = /^(\d+)$/

/** 未提供订阅集合时的空集合，避免每处都新建 */
const EMPTY_SETS = new Set<string>()

/** 索引场次对外暴露的 tid；没有 Bangumi 条目 ID 的条目无法订阅 */
function defaultTidOf(entry: IndexEntry): string | null {
  return entry.bangumiId === null ? null : `bgm:${entry.bangumiId}`
}

/**
 * 把共享构建结果里的「已订阅」标记换成调用方频道的集合。
 *
 * 共享结果按空集合构建，因此条目上的标记全是 `false`，这里只需给命中的条目翻一个布尔值，
 * 不必重排、重算摘要——那些都只跟条目内容有关。
 */
function withSubscribed(digest: Digest, subscribed: Set<string>): Digest {
  if (!subscribed.size || !digest.groups.length) return digest
  const groups = digest.groups.map((group) => ({
    ...group,
    items: group.items.map((item) => (subscribed.has(item.tid) ? { ...item, subscribed: true } : item)),
  }))
  return { ...digest, groups }
}

/** 组合排期、收录判定与展示数据，为指令和推送构建更新表。 */
export class DigestService {
  readonly localizer: Localizer
  /** 「不采信 / 已剔除」的持久化判定，避免每次构建重复请求与判断 */
  readonly verdicts: VerdictCache
  /** 已构建结果的短缓存，见 `shared()` */
  private readonly recentBuilds = new Map<string, { at: number; digest: Digest }>()
  /** 同一份内容正被构建时，后来的调用直接等它，不重复构建 */
  private readonly pendingBuilds = new Map<string, Promise<Digest>>()

  private readonly channels: ChannelStore
  private readonly subscriptions: SubscriptionStore
  private readonly eligibility: EligibilityService
  private readonly schedule: ScheduleService

  constructor(
    ctx: Context,
    private config: Config,
    private logger: Logger,
    readonly index: BangumiDataIndex,
    http: HttpClient,
    /** AniList 播出状态查询；未注入时退化为「按 Bangumi 逐集档期判断」 */
    airing?: AiringStatusService,
  ) {
    this.localizer = new Localizer(ctx, config, logger, http)
    this.verdicts = new VerdictCache(ctx, logger)
    this.channels = new ChannelStore(ctx)
    this.subscriptions = new SubscriptionStore(ctx)
    this.eligibility = new EligibilityService(index, config, logger, this.localizer, this.verdicts, airing)
    this.schedule = new ScheduleService(index, logger, this.eligibility)
  }

  get timeZone(): string {
    return this.config.timeZone
  }

  private get messages() {
    return getMessages(this.config.locale)
  }

  /** 等索引与本地化缓存就绪 */
  private async prepare(): Promise<void> {
    await Promise.all([this.index.ensure(), this.localizer.ensure(), this.verdicts.ensure()])
  }

  /**
   * 可选闸门：剔除「超长期连载番」。判据只有**展示话数 ≥ 阈值**，因此不依赖网络。
   * **必须在条目构建之后调用**（`applyAiringSchedule` 会按作品去重，话数可能不同）。
   * 阈值 `range.longRunningThreshold`，**默认 0 表示不过滤**。
   */
  private dropLongRunning(items: DigestItem[]): DigestItem[] {
    const threshold = this.config.range.longRunningThreshold
    if (!threshold || threshold <= 0) return items

    const kept: DigestItem[] = []
    const dropped: string[] = []
    for (const item of items) {
      if (item.episodeCount >= threshold) {
        if (dropped.length < 12) dropped.push(`${item.name}(第${item.episodeCount}话)`)
        continue
      }
      kept.push(item)
    }
    if (dropped.length) {
      this.logger.debug(
        '[digest] 剔除超长期连载番 %d 部（第 %d 话以上）: %s',
        items.length - kept.length,
        threshold,
        dropped.join('、'),
      )
    }
    return kept
  }

  // #region 条目构建

  /**
   * 把一条场次变成可渲染条目。译名回退链：bangumi-data 简中 → 繁中 → 日文原名。
   *
   * @param aniList 该条目的 AniList 状态；给了就用它的封面（见 `AiringState.coverUrl`）
   */
  private toItem(
    candidate: AirCandidate,
    subject: LocalizeCacheEntry | undefined,
    subscribed: Set<string> = EMPTY_SETS,
    aniList?: AiringState,
  ): DigestItem {
    const { output } = this.config
    const entry = candidate.entry
    const original = entry.title
    const localized = this.localizer.enabled ? (entry.zhHans || entry.zhHant || '') : ''
    const style = this.config.localize.titleStyle
    const hasOriginal = Boolean(localized) && localized !== original
    /**
     * 日文原名（仅 `both`）。
     *
     * 不拼进 `name`：拼接后的 `中文 (原名)` 会被折行规则视为一个整体，
     * 长标题折成两行后原名占掉半行、还和中文同样醒目。拆成独立字段后，图片版面
     * 可以用浅灰小字跟在标题后，纯文本版面没有字号/颜色，再由它自己拼。
     */
    const titleOriginal = style === 'both' && hasOriginal ? original : ''
    const name = !localized || style === 'original'
      ? original
      : style === 'localized' ? localized : localized

    // 样本太少时评分没有参考价值：新番刚开播可能只有一两个人投票，那个数字会随样本增加
    // 剧烈变化。留空优于给出误导性的数字。
    const votes = subject?.ratingTotal ?? 0
    const scoreValue = this.localizer.enabled && output.showScore
      && typeof subject?.score === 'number' && subject.score > 0
      && votes >= MIN_SCORE_VOTES
      ? subject.score
      : null
    const scheduled = aniList?.nextEpisode?.episode === candidate.episode
      ? aniList.nextEpisode : aniList?.schedule.find(ep => ep.episode === candidate.episode)
    const explicit = scheduled?.atMs === candidate.atMs
      || (entry.broadcastSource !== 'none' && entry.broadcastMs === candidate.atMs && candidate.episode === 1)
    const time = formatClock(candidate.atMs, this.timeZone)
    const date = formatDate(candidate.atMs, this.timeZone)
    const firstDate = entry.beginMs !== null ? formatDate(entry.beginMs, this.timeZone) : ''

    return {
      tid: entry.bangumiId !== null ? `bgm:${entry.bangumiId}` : entry.key,
      bgmId: entry.bangumiId,
      aniListId: entry.aniListId,
      date,
      time,
      timeStatus: explicit ? undefined : entry.beginDateOnly && !entry.recurring ? 'pending' : 'estimated',
      atMs: candidate.atMs,
      episodeCount: candidate.episode,
      episode: this.messages.episodeShort(candidate.episode),
      // 一次性放送（剧场版等）没有「第几话」的概念，渲染层据此隐藏集数
      recurring: entry.recurring,
      name,
      titleOriginal,
      // 封面优先用 AniList：它的图床在国内一般可直连，而 Bangumi 的 lain.bgm.tv 需要代理。
      // 取不到时回退 Bangumi。
      coverUrl: aniList?.coverUrl || (entry.bangumiId !== null ? (subject?.coverUrl ?? '') : ''),
      scoreValue,
      // 两位小数：`score` 由 `rating.count` 算出的算术平均得来，比 Bangumi 自己给的一位小数
      // 更有区分度；四舍五入到一位后与网站显示一致
      score: scoreValue !== null ? scoreValue.toFixed(2) : '',
      firstYear: firstDate ? Number(firstDate.slice(0, 4)) : null,
      firstMonth: firstDate ? Number(firstDate.slice(5, 7)) : null,
      subscribed: entry.bangumiId !== null && subscribed.has(`bgm:${entry.bangumiId}`),
      airLabel: `${this.describeDate(candidate.atMs)} ${time}`.trim(),
      type: entry.type,
      endMs: entry.endMs,
    }
  }

  /** 按 Bangumi 条目 ID 批量取详情，再逐条组装。 */
  private async buildItems(
    candidates: AirCandidate[],
    subscribed?: Set<string>,
    airing?: Map<number, AiringState>,
  ): Promise<DigestItem[]> {
    const resolved = await this.eligibility.subjectsOf(candidates)
    return candidates.map((candidate) => this.toItem(
      candidate,
      candidate.entry.bangumiId !== null ? resolved.get(candidate.entry.bangumiId) : undefined,
      subscribed,
      this.airingStateOf(candidate.entry, airing),
    ))
  }

  /** 取该条目的 AniList 状态（没有 aniListId 或没查到时为 undefined） */
  private airingStateOf(entry: IndexEntry, airing?: Map<number, AiringState>): AiringState | undefined {
    if (!airing?.size || entry.aniListId === null) return undefined
    const state = airing.get(entry.aniListId)
    return state && this.eligibility.isSameAniListSeason(state, entry.broadcastMs) ? state : undefined
  }

  /**
   * 取某个频道已订阅的 tid 集合（订阅是频道级的），用于标「已订阅」气泡。`build()` 内部会调；
   * 指令层手动查看时也要自己调一次，否则手动触发的图片里看不到气泡。
   */
  async subscribedKeys(platform: string, channelId: string): Promise<Set<string>> {
    const rows = await this.listSubscriptions(platform, channelId)
    return new Set(rows.map((row) => row.tid))
  }

  /** 按播出日分组，并补上表头所需的日期与星期 */
  private toDayGroup(date: string, label: string, items: DigestItem[]): DigestGroup {
    const startMs = getDayStartMs(date, this.timeZone)
    return {
      label,
      date,
      weekday: getLocalWeekday(startMs, this.timeZone),
      isToday: date === today(this.timeZone),
      items: [...items].sort(this.compareByClock),
    }
  }

  /**
   * 按**各自的实际播出日**分组。分组日期必须来自条目自己：本季表的场次横跨几十天，
   * 统一贴上「第一条的日期」会让周历排版把它们全塞进同一列。
   */
  private groupByDay(items: DigestItem[]): DigestGroup[] {
    const byDay = new Map<string, DigestItem[]>()
    for (const item of items) {
      const list = byDay.get(item.date)
      if (list) list.push(item)
      else byDay.set(item.date, [item])
    }
    return [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, list]) => this.toDayGroup(date, this.describeDate(getDayStartMs(date, this.timeZone)), list))
  }

  /** 按自然时刻排序（00:00 → 23:59） */
  private compareByClock = (a: DigestItem, b: DigestItem): number => (
    a.time.localeCompare(b.time) || a.tid.localeCompare(b.tid)
  )

  // #endregion

  // #region 对外构建入口

  /**
   * 所有「按播出时刻列作品」的表共用的唯一管线（取场次 → 补 AniList ID → 取详情 →
   * 换用 AniList 逐話時刻 → 剔除已播完 → 组装条目）。
   *
   * @param buildWindow 调用方给出窗口与可选预筛；预筛在**去重与判定之前**生效（订阅表靠它按 tid 收窄）
   * @param groupOverride 覆盖默认分组（订阅表要把「今天」与「次日凌晨」分成两组）
   */
  private async buildAirings(
    kind: DigestKind,
    subscribed: Set<string>,
    now: number,
    buildWindow: (now: number) => AiringsOptions,
    groupOverride?: (items: DigestItem[]) => DigestGroup[],
  ): Promise<Digest> {
    await this.prepare()
    const options = buildWindow(now)
    const window = this.windowMeta(kind, now, options.fromMs)

    const predicted = this.schedule.airingsIn(options)
    const { kept, states } = await this.eligibility.evaluate(predicted, options.fromMs, now)
    const scheduled = this.schedule.applyAiringSchedule(kept, states, options)
    const built = await this.buildItems(scheduled, subscribed, states)
    // 可选：剔除超长期番（默认关闭，见 `content.longRunningThreshold`）。
    //
    // 必须在**条目构建之后**做：`applyAiringSchedule` 内部会按作品去重，去重前后的「第几话」
    // 可能不是同一个值。判据要落在**最终展示的话数**上，否则会出现「明明显示第 53 话却按
    // 第 49 话判定」这种错位。
    const items = this.dropLongRunning(built)

    return this.finish(
      kind,
      this.headerOf(kind, window),
      '',
      groupOverride ? groupOverride(items) : this.groupOf(kind, window, items),
      kind === 'sub' ? this.messages.noAiringSub(subscribed.size) : this.emptyTextOf(kind),
      now,
    )
  }

  /**
   * 窗口的补充信息：只有「分组」与「表头」需要，且必须与 `AiringsOptions` 用同一个 `now`
   * 算出来。标题里已经带了日期，副标题因此留空。
   */
  private windowMeta(kind: DigestKind, now: number, fromMs: number): {
    /** 单日表与订阅表的日期，深夜档是「今晚」那一天 */
    date: string
    fromMs: number
    /** 深夜档：次日 0 点，用于把凌晨场次分到第二组 */
    tomorrowStartMs: number
    /** 周表：七天里最后一天的 23:59:59.999 */
    lastDayEndMs: number
  } {
    const date = today(this.timeZone, now)
    if (kind === 'night') {
      const tomorrowStartMs = getDayStartMs(addDays(date, 1, this.timeZone), this.timeZone)
      return { date, fromMs, tomorrowStartMs, lastDayEndMs: 0 }
    }
    if (kind === 'weekly') {
      return {
        date,
        fromMs,
        tomorrowStartMs: 0,
        lastDayEndMs: getDayStartMs(addDays(date, 7, this.timeZone), this.timeZone) - 86400000,
      }
    }
    // 日表与订阅表：`fromMs` 就是那一天 0 点，直接反推日期
    return { date: formatDate(fromMs, this.timeZone), fromMs, tomorrowStartMs: 0, lastDayEndMs: 0 }
  }

  /** 每种表的表头 */
  private headerOf(kind: DigestKind, window: { fromMs: number; lastDayEndMs: number }): string {
    if (kind === 'night') {
      return this.messages.nightHeader(
        this.describeDate(window.fromMs),
        this.config.schedule.nightRange[0],
        this.config.schedule.nightRange[1],
      )
    }
    if (kind === 'weekly') {
      return this.messages.weeklyHeader(
        this.describeDate(window.fromMs),
        this.describeDate(window.lastDayEndMs),
      )
    }
    return this.messages.dailyHeader(this.describeDate(window.fromMs))
  }

  /** 每种表的分组方式 */
  private groupOf(
    kind: DigestKind,
    window: { date: string; fromMs: number; tomorrowStartMs: number },
    items: DigestItem[],
  ): DigestGroup[] {
    // 一场都没有时不给分组：否则会得到「一个空分组」，`finish` 的判空失效，
    // 空的一天会被当成正常内容推送出去（应当走 `emptyDaily` 那类文案）
    if (!items.length) return []
    if (kind === 'night') {
      const evening = items.filter((item) => item.atMs < window.tomorrowStartMs)
      const dawn = items.filter((item) => item.atMs >= window.tomorrowStartMs)
      const groups: DigestGroup[] = []
      if (evening.length) {
        groups.push(this.toDayGroup(
          window.date,
          this.messages.tonightGroup(
            this.describeDate(window.fromMs),
            this.config.schedule.nightRange[0],
          ),
          evening,
        ))
      }
      if (dawn.length) {
        const tomorrow = addDays(window.date, 1, this.timeZone)
        groups.push(this.toDayGroup(
          tomorrow,
          this.messages.tomorrowDawnGroup(this.describeDate(window.tomorrowStartMs)),
          dawn,
        ))
      }
      return groups
    }
    if (kind === 'weekly') return this.groupByDay(items)
    return [this.toDayGroup(window.date, this.messages.daytimeGroup, items)]
  }

  private emptyTextOf(kind: DigestKind): string {
    if (kind === 'night') return this.messages.emptyNight
    if (kind === 'weekly') return this.messages.emptyWeekly
    return this.messages.emptyDaily
  }

  /**
   * 取共享构建结果，再把本频道的订阅标记补上。
   *
   * @param key 只由「内容口径」决定：表种、偏移、以及 `now` 落在哪一天/哪一季。同一个键在
   *   `BUILD_CACHE_TTL_MS` 内只构建一次。
   */
  private async shared(
    kind: DigestKind, key: string, create: () => Promise<Digest>, subscribed: Set<string>, only: boolean, now: number,
  ): Promise<Digest> {
    if (only && !subscribed.size) {
      return this.finish(kind, this.messages.subHeader(0), '', [], this.messages.emptySub, now)
    }
    // 共享缓存保留完整分组，按群筛选和重新统计之后再应用 maxItems。
    const present = (digest: Digest) => {
      let view = digest
      if (only) {
        const groups = digest.groups.map(group => ({
          ...group, items: group.items.filter(item => subscribed.has(item.tid)),
        })).filter(group => group.items.length)
        const filtered = this.finish(kind, digest.header, this.messages.subscribedBadge + ' ', groups,
          this.messages.emptyFiltered, digest.generatedAt, digest.seasonLabel)
        view = { ...filtered, rangeLabel: digest.rangeLabel }
      }
      return { ...withSubscribed(this.limitDigest(view), subscribed), generatedAt: now }
    }
    const hit = this.recentBuilds.get(key)
    if (hit && Date.now() - hit.at < BUILD_CACHE_TTL_MS) return present(hit.digest)

    let pending = this.pendingBuilds.get(key)
    if (!pending) {
      pending = create()
        .then((digest) => {
          this.rememberBuild(key, digest)
          return digest
        })
        .finally(() => this.pendingBuilds.delete(key))
      this.pendingBuilds.set(key, pending)
    }
    return present(await pending)
  }

  private rememberBuild(key: string, digest: Digest): void {
    // 先删后加：同一个键再构建一次时把它挪到队尾，淘汰的永远是最久没用过的那份
    this.recentBuilds.delete(key)
    this.recentBuilds.set(key, { at: Date.now(), digest })
    for (const oldest of this.recentBuilds.keys()) {
      if (this.recentBuilds.size <= BUILD_CACHE_MAX_ENTRIES) break
      this.recentBuilds.delete(oldest)
    }
  }

  /**
   * 每日更新表，`offset` 为相对今天的日期偏移（-1 表示前一天）。
   *
   * 传入 `subscribed` 时，已订阅的作品会在条目上带「已订阅」标记。
   */
  async buildDaily(
    offset = this.config.schedule.dailyOffsetDays,
    subscribed: Set<string> = EMPTY_SETS,
    now = Date.now(),
    only = false,
  ): Promise<Digest> {
    // 与配置项 `.min()/.max()` 共用同一对边界，避免「配置页能填、这里又被夹一次」
    const days = clamp(offset, DAILY_OFFSET_MIN, DAILY_OFFSET_MAX)
    const key = `daily|${days}|${today(this.timeZone, now)}`
    const create = () => this.buildAirings('daily', EMPTY_SETS, now, (at) => {
      const startMs = getDayStartMs(addDays(today(this.timeZone, at), days, this.timeZone), this.timeZone)
      return { fromMs: startMs, toMs: startMs + 86400000 - 1, now: startMs }
    })
    return this.shared('daily', key, create, subscribed, only, now)
  }

  /**
   * 深夜档更新表：覆盖「今晚开始」到「次日结束」的一段。凌晨场次按实际播出时刻
   * 展示，因此熬夜追更时一眼就能看到现在之后还有什么可看。
   */
  async buildNight(subscribed: Set<string> = EMPTY_SETS, now = Date.now(), only = false): Promise<Digest> {
    const range = this.config.schedule.nightRange
    const key = `night|${today(this.timeZone, now)}|${range[0]}-${range[1]}`
    const create = () => this.buildAirings('night', EMPTY_SETS, now, (at) => {
      const date = today(this.timeZone, at)
      const window = resolveNightWindow(date, range, this.timeZone)
      return {
        fromMs: window.fromMs,
        toMs: window.toMs,
        onePerTitle: true,
        now: window.fromMs,
      }
    })
    return this.shared('night', key, create, subscribed, only, now)
  }

  /** 本周更新表，覆盖今天起七天，每部作品只占一条 */
  async buildWeekly(subscribed: Set<string> = EMPTY_SETS, now = Date.now(), only = false): Promise<Digest> {
    const key = `weekly|${today(this.timeZone, now)}`
    const create = () => this.buildAirings('weekly', EMPTY_SETS, now, (at) => {
      const start = today(this.timeZone, at)
      const startMs = getDayStartMs(start, this.timeZone)
      // 七天整：到「第 8 天 0 点」为止
      const endMs = getDayStartMs(addDays(start, 7, this.timeZone), this.timeZone)
      return { fromMs: startMs, toMs: endMs - 1, onePerTitle: true, now: startMs }
    })
    return this.shared('weekly', key, create, subscribed, only, now)
  }

  /**
   * 本季（或指定季度）的新番概览：收录该季首播的全部 TV / WEB 动画，不剔除已播完的作品，
   * 卡片给的是首播时间（收录窗口见 `BangumiDataIndex.seasonWindow`）。
   *
   * @param seasonOffset 相对当前季度的偏移：0 当季、-1 上一季
   */
  async buildSeason(seasonOffset = 0, subscribed: Set<string> = EMPTY_SETS, now = Date.now(), only = false): Promise<Digest> {
    await this.prepare()
    const { year, startMonth } = this.resolveSeason(seasonOffset, now)
    // 同一季的内容与「今天」无关，键里不必带日期
    const key = `season|${year}|${startMonth}`
    return this.shared('season', key, () => this.buildSeasonOf(year, startMonth, EMPTY_SETS, now), subscribed, only, now)
  }

  /** 由「相对当前季度的偏移」算出目标季度 */
  private resolveSeason(offset: number, now: number): { year: number; startMonth: number } {
    const date = today(this.timeZone, now)
    const currentYear = Number(date.slice(0, 4))
    const currentStart = getSeasonStartMonth(Number(date.slice(5, 7)))
    // 季度以 3 个月为一步，起点月份固定为 1 / 4 / 7 / 10
    const index = (currentYear * 4 + (currentStart - 1) / 3) + offset
    return { year: Math.floor(index / 4), startMonth: ((index % 4) + 4) % 4 * 3 + 1 }
  }

  /** 构建某个具体季度的新番概览 */
  private async buildSeasonOf(year: number, startMonth: number, subscribed: Set<string>, now: number): Promise<Digest> {
    const seasonName = SEASON_NAMES[startMonth] ?? ''
    const label = this.messages.seasonLabel(year, startMonth)
    const header = this.messages.seasonHeader(label)
    const prefix = seasonName ? `${seasonName}番 ` : ''
    // 副标题写清收录窗口：季末提前放送的作品也算进这一季
    const window = this.index.seasonWindow(year, startMonth)
    const rangeLabel = this.messages.rangeLabel(
      this.describeDate(window.startMs),
      this.describeDate(window.endMs - 86400000),
    )

    const premieres = this.index.season(year, startMonth)
    if (!premieres.length) {
      return { ...this.finish('season', header, prefix, [], this.messages.emptySeason, now, label), rangeLabel }
    }

    // 季表只展示「首播那一场」，不判断完结，因此不必取逐集档期（省掉每部一个请求）
    const subjects = await this.localizer.localizeByIds(
      premieres.map((entry) => entry.bangumiId).filter((id): id is number => id !== null),
      false,
    )
    // 首播时刻同样以 AniList 为准，取不到才回退索引层
    const states = await this.eligibility.resolveAiringStates(premieres, now)

    // 每条定位到首播那一场：集数恒为第 1 集
    const rows = premieres.map((entry) => {
      // 季表按「开播批次」归档，优先用 begin 而不是每周放送时刻；后者对分割放送/续作
      // 常指向另一季，会把 2015/2019 的排期当成 2020 春的首播
      const expected = entry.beginMs ?? entry.broadcastMs ?? 0
      // 仅有日期时，可以用同一天的明确放送时刻，不能借用其他季度的周期起点。
      const sameDay = entry.beginDateOnly && entry.broadcastMs !== null && entry.broadcastSource !== 'none'
        && formatDate(entry.broadcastMs, this.timeZone) === entry.beginDateOnly
      const premiere = this.schedule.seasonPremiereMs(entry, expected, states, window)
        ?? (sameDay ? entry.broadcastMs : null)
      const at = premiere ?? expected
      const candidate: AirCandidate = { entry, atMs: at, episode: 1 }
      const subject = entry.bangumiId !== null ? subjects.get(entry.bangumiId) : undefined
      const item = this.toItem(candidate, subject, subscribed, this.airingStateOf(entry, states))
      if (premiere !== null) item.timeStatus = undefined
      else if (entry.beginDateOnly) {
        item.timeStatus = 'pending'
        item.date = entry.beginDateOnly
        item.airLabel = this.describeDate(getDayStartMs(item.date, this.timeZone))
        item.time = ''
      }
      return { at, item }
    })
    rows.sort((a, b) => (a.at - b.at) || a.item.name.localeCompare(b.item.name))

    const items = rows.map((row) => row.item)
    this.logger.debug(
      '[digest] 季表 %d 年 %d 月: 该季首播 %d 部，封面 %d 张，评分 %d 个',
      year,
      startMonth,
      items.length,
      items.filter((item) => item.coverUrl).length,
      items.filter((item) => item.scoreValue !== null).length,
    )

    return {
      ...this.finish('season', header, prefix, this.groupByDay(items), this.messages.emptySeason, now, label),
      rangeLabel,
    }
  }

  /** 单群订阅更新表：今天播出的订阅作品 */
  async buildSubscription(platform: string, channelId: string, now = Date.now()): Promise<Digest> {
    await this.prepare()
    const subscriptions = await this.listSubscriptions(platform, channelId)
    // 一封订阅都没有时连索引都不用碰，直接给出引导文案
    if (!subscriptions.length) {
      return {
        kind: 'sub',
        header: this.messages.subHeader(0),
        summary: this.messages.emptySub,
        groups: [],
        seasonLabel: '',
        generatedAt: now,
      }
    }

    const wanted = new Set(subscriptions.map((item) => item.tid))
    const select = (candidate: AirCandidate) => wanted.has(defaultTidOf(candidate.entry) ?? candidate.entry.key)
    const digest = await this.buildAirings('sub', wanted, now, (at) => {
      const startMs = getDayStartMs(today(this.timeZone, at), this.timeZone)
      return {
        fromMs: startMs,
        toMs: startMs + 86400000 - 1,
        now: startMs,
        // 先按 tid 收窄再判断是否播完，避免为无关作品请求详情
        filter: select,
      }
    }, (items) => this.splitOvernight(items, now))

    this.logger.debug('[digest] 订阅表 %s/%s: %d 条订阅 → 今日 %d 部',
      platform, channelId, subscriptions.length,
      digest.groups.reduce((sum, group) => sum + group.items.length, 0))
    return this.limitDigest({ ...digest, header: this.messages.subHeader(subscriptions.length) })
  }

  /** 把「今天」与「次日凌晨」分开，凌晨那组的标题改用更好读的「次日凌晨」 */
  private splitOvernight(items: DigestItem[], now: number): DigestGroup[] {
    const date = today(this.timeZone, now)
    return this.groupByDay(items).map((group) => {
      const day = group.date
      if (!day || day === date) return group
      return { ...group, label: this.messages.tomorrowDawnGroup(this.describeDate(getDayStartMs(day, this.timeZone))) }
    })
  }

  /** 逐步检查单部作品，并以实际日表确认展示结果（含数量上限和共享缓存）。 */
  async diagnoseDaily(id: number, now = Date.now()): Promise<string> {
    await this.prepare()
    const entry = this.index.bySubjectId(id)
    if (!entry) return '本地索引中没有该 Bangumi 条目。'
    const fromMs = getDayStartMs(today(this.timeZone, now), this.timeZone)
    const options = { fromMs, toMs: fromMs + 86400000 - 1, filter: (item: AirCandidate) => item.entry.key === entry.key }
    const predicted = this.schedule.airingsIn(options)
    const { kept, states, reason } = await this.eligibility.evaluate(predicted, fromMs, now)
    const state = this.airingStateOf(entry, states)
    const scheduled = this.schedule.applyAiringSchedule(kept, states, options)
    const daily = await this.buildDaily(0, EMPTY_SETS, now)
    const shown = daily.groups.flatMap(group => group.items).filter(item => item.tid === `bgm:${id}`)
    const moment = (ms: number) => `${formatDate(ms, this.timeZone)} ${formatClock(ms, this.timeZone)}`
    const source = scheduled.map(item => {
      const confirmed = state && [...state.schedule, state.nextEpisode].some(ep =>
        ep?.episode === item.episode && ep.atMs === item.atMs)
      return `${moment(item.atMs)}（${confirmed ? 'AniList 确认' : '周期推算'}）`
    })
    const exclusion = reason || (!scheduled.length ? '停播、取消或已知档期不在今日'
      : '请检查长期番过滤、展示上限或日表缓存')
    return [
      entry.zhHans || entry.title,
      `Bangumi ID ${id} · AniList ID ${entry.aniListId ?? '未知'}`,
      `本地下一场推算（${this.timeZone}） ${entry.broadcastMs === null ? '无' : moment(this.eligibility.nextAirMs(entry, fromMs))}`,
      `AniList 状态 ${state?.status ?? '未查询或无同季数据'}`,
      `AniList 下一话 ${state?.nextEpisode ? moment(state.nextEpisode.atMs) : '未知'}`,
      `今日排期 ${source.join('、') || '无'}`,
      shown.length ? `已进入今日表 ${shown.map(item => item.time).join('、')}` : `未进入今日表，${exclusion}`,
    ].join('\n')
  }

  async subscriptionStates(tids: string[], now: number) {
    await this.prepare()
    const entries = new Map<string, IndexEntry>()
    for (const tid of tids) {
      const match = BGM_TID_RE.exec(tid)
      const entry = match && this.index.bySubjectId(Number(match[1]))
      if (entry) entries.set(tid, entry)
    }
    const states = await this.eligibility.resolveAiringStates([...entries.values()], now)
    const result = new Map<string, AiringState>()
    for (const [tid, entry] of entries) {
      const state = this.airingStateOf(entry, states)
      if (state) result.set(tid, state)
    }
    return result
  }

  /** 订阅计划保留窗口内所有场次，提醒与追番计划再按当前时间筛选。 */
  async upcomingAirings(tids: string[], days: number, now = Date.now()): Promise<DigestItem[]> {
    await this.prepare()
    const wanted = new Set(tids)
    if (!wanted.size) return []

    const startMs = getDayStartMs(today(this.timeZone, now), this.timeZone)
    const endMs = startMs + days * 86400000
    const candidates = this.schedule.airingsIn({
      fromMs: startMs,
      toMs: endMs - 1,
      filter: candidate => wanted.has(defaultTidOf(candidate.entry) ?? candidate.entry.key),
    })
    // 改档后原周期可能落在窗口外。用下一次本地场次查询 AniList，最终只展示窗口内的结果。
    const present = new Set(candidates.map(item => item.entry.key))
    for (const tid of wanted) {
      const id = BGM_TID_RE.exec(tid)
      const entry = id && this.index.bySubjectId(Number(id[1]))
      if (!entry || entry.aniListId === null || present.has(entry.key) || this.eligibility.hasEnded(entry, startMs)) continue
      const atMs = this.eligibility.nextAirMs(entry, startMs)
      if (entry.broadcastMs === null || (entry.endMs !== null && atMs > entry.endMs)) continue
      candidates.push({ entry, episode: this.schedule.episodeAt(entry, atMs), atMs })
    }

    const { kept, states } = await this.eligibility.evaluate(candidates, startMs, now)
    const scheduled = this.schedule.applyAiringSchedule(kept, states, { fromMs: startMs, toMs: endMs - 1, now })
    const items = await this.buildItems(scheduled, wanted, states)
    this.logger.debug('[digest] 订阅排期: %d 条订阅 → 未来 %d 天内 %d 场', tids.length, days, items.length)
    return items.sort((a, b) => a.atMs - b.atMs)
  }

  /**
   * 按类型构建，供调度器与指令共用。
   *
   * 除订阅排期外都走 `shared()`：同一份内容在窗口内只构建一次，逐群推送与重复指令只多付
   * 一次注入「已订阅」标记的工夫。
   */
  async build(kind: DigestKind, platform: string, channelId: string, now = Date.now(), only = false): Promise<Digest> {
    const subscribed = await this.subscribedKeys(platform, channelId)
    if (kind === 'daily') return this.buildDaily(this.config.schedule.dailyOffsetDays, subscribed, now, only)
    if (kind === 'night') return this.buildNight(subscribed, now, only)
    if (kind === 'weekly') return this.buildWeekly(subscribed, now, only)
    if (kind === 'season') return this.buildSeason(0, subscribed, now, only)
    return this.buildSubscription(platform, channelId, now)
  }

  // #endregion

  // #region 摘要与截断

  /**
   * 按完整分组计算统计行，输出前再截断。`now` 必须由调用方传入而**不能取
   * `Date.now()`**：时间轴的分界线与条目时刻都由它推算，换成真实时间会落在不对应的一天上。
   */
  private finish(
    kind: DigestKind,
    header: string,
    summaryPrefix: string,
    groups: DigestGroup[],
    emptyText: string,
    now: number,
    seasonLabel = '',
  ): Digest {
    if (!groups.length) {
      this.logger.debug('[digest] %s 无内容: %s', kind, emptyText)
      return { kind, header, summary: emptyText, groups: [], seasonLabel, generatedAt: now }
    }
    const items = groups.flatMap((group) => group.items)
    // 深夜档按配置的结束时刻统计；其他表仍以 06:00 为界
    const nightEnd = kind === 'night' ? parseClock(this.config.schedule.nightRange[1]) : null
    const cutoff = nightEnd ? nightEnd.hour * 60 + nightEnd.minute : LATE_NIGHT_END_HOUR * 60
    const lateNight = items.filter((item) => {
      const minutes = Number(item.time.slice(0, 2)) * 60 + Number(item.time.slice(3))
      return minutes < cutoff
    }).length
    const base = `${summaryPrefix}${this.messages.summaryOf(items.length, lateNight)}`
    return { kind, header, summary: base, groups, seasonLabel, generatedAt: now }
  }

  private limitDigest(digest: Digest): Digest {
    const { groups, truncated } = this.applyLimit(digest.groups)
    return truncated ? { ...digest, groups, summary: digest.summary + '，' + truncated } : digest
  }

  /**
   * 超出上限时截断，并给出剩余数量的提示。按「轮转」而不是「填满一组再下一组」分配额度：
   * 否则本周表前几天的列会用光全部额度，后面的日期整列消失。
   */
  private applyLimit(groups: DigestGroup[]): { groups: DigestGroup[]; truncated: string } {
    const max = this.config.range.maxItems
    const total = groups.reduce((sum, group) => sum + group.items.length, 0)
    // 0 表示不限制
    if (max <= 0 || total <= max) return { groups, truncated: '' }

    // 额度允许为 0：`maxItems` 小于分组数时先每组给 0，再由下面的轮转把额度发给排在前面的组，
    // 这样总数才真的不超过上限（此前用 `Math.max(1, …)`，上限被分组数撑破）
    const budget = Math.floor(max / groups.length)
    const taken = groups.map((group) => Math.min(group.items.length, budget))
    let used = taken.reduce((sum, value) => sum + value, 0)
    while (used < max) {
      let progressed = false
      for (let index = 0; index < groups.length && used < max; index++) {
        if (taken[index] >= groups[index].items.length) continue
        taken[index]++
        used++
        progressed = true
      }
      if (!progressed) break
    }

    // 一条都没分到的分组直接去掉，避免留下只有标题的空列
    const limited = groups
      .map((group, index) => ({ ...group, items: group.items.slice(0, taken[index]) }))
      .filter((group) => group.items.length > 0)
    return { groups: limited, truncated: this.messages.truncated(used, total) }
  }

  /** 展示用日期文案，例如 `9月24日周四`，写法随 `locale` 变化 */
  private describeDate(ms: number): string {
    return formatDayLabel(ms, this.timeZone, this.config.locale)
  }

  // #endregion

  // #region 频道与订阅读写

  getChannel(platform: string, channelId: string) {
    return this.channels.getChannel(platform, channelId)
  }

  ensureChannel(channel: Omit<AnimeChannel, 'id'>) {
    return this.channels.ensureChannel(channel)
  }

  setKinds(...args: Parameters<ChannelStore['setKinds']>) {
    return this.channels.setKinds(...args)
  }

  listSubscriptions(platform: string, channelId: string) {
    return this.subscriptions.listSubscriptions(platform, channelId)
  }

  addSubscription(platform: string, channelId: string, tid: string, title: string) {
    return this.subscriptions.addSubscription(platform, channelId, tid, title)
  }

  removeSubscriptions(platform: string, channelId: string, tids: string[]) {
    return this.subscriptions.removeSubscriptions(platform, channelId, tids)
  }

  clearSubscriptions(platform: string, channelId: string) {
    return this.subscriptions.clearSubscriptions(platform, channelId)
  }

  /**
   * 取出这批订阅里已经播完的 tid，供 `anime.list` 标注「已播完」与自动清理共用；
   * 判定见 `isEntryFinished`。
   */
  async finishedSubscriptionTids(tids: string[], now = Date.now()): Promise<string[]> {
    if (!tids.length) return []
    await this.prepare()
    const entries = new Map<string, IndexEntry>()
    for (const tid of tids) {
      const matched = BGM_TID_RE.exec(tid)
      if (!matched) continue
      const entry = this.index.bySubjectId(Number(matched[1]))
      if (entry) entries.set(tid, entry)
    }
    if (!entries.size) return []

    // 判定缓存已确认完结的作品不再请求 AniList；其余仍按状态与本地 end 判断
    const graceNow = now - 86400000
    const pending = [...entries.values()].filter((entry) => !this.verdicts.shouldDrop(entry, graceNow))
    const states = await this.eligibility.resolveAiringStates(pending, now)
    return [...entries]
      .filter(([, entry]) => this.verdicts.shouldDrop(entry, graceNow) || this.eligibility.isEntryFinished(entry, states, now))
      .map(([tid]) => tid)
  }

  /** 由定期维护调用，只停用已完结作品，保留历史订阅。 */
  async pruneFinishedSubscriptions(now = Date.now()): Promise<number> {
    return this.subscriptions.disableFinished(tids => this.finishedSubscriptionTids(tids, now))
  }

  // #endregion

  // #region 检索

  /**
   * 按关键词检索作品；本地索引，不产生网络请求。
   *
   * @param limit 返回条数上限，`<= 0` 表示不限制
   */
  async search(keyword: string, limit = 10): Promise<DigestItem[]> {
    await this.prepare()
    const entries = this.index.search(keyword, limit)
    if (!entries.length) return []
    // 检索结果只展示名称 / 封面 / 评分 / 档期，不判断完结，因此不取逐集档期
    const subjects = await this.localizer.localizeByIds(
      entries.map((entry) => entry.bangumiId).filter((id): id is number => id !== null),
      false,
    )
    const now = Date.now()
    return entries.map((entry) => {
      const at = this.eligibility.nextAirMs(entry, now)
      const candidate: AirCandidate = { entry, atMs: at, episode: this.schedule.episodeAt(entry, at) }
      return this.toItem(candidate, entry.bangumiId !== null ? subjects.get(entry.bangumiId) : undefined)
    })
  }

  /** 按条目 ID 批量解析作品名；订阅列表一次取完，避免逐条串行请求 */
  async resolveSubscriptionNames(tids: string[]): Promise<Map<string, string | null>> {
    await this.prepare()
    const result = new Map<string, string | null>()
    const entries = new Map<string, IndexEntry>()
    const idByTid = new Map<string, number>()
    for (const tid of new Set(tids)) {
      const matched = BGM_TID_RE.exec(tid) ?? BGM_ID_RE.exec(tid)
      if (!matched) {
        result.set(tid, null)
        continue
      }
      const id = Number(matched[1])
      const entry = this.index.bySubjectId(id)
      if (!entry) {
        result.set(tid, null)
        continue
      }
      entries.set(tid, entry)
      idByTid.set(tid, id)
    }
    const subjects = await this.localizer.localizeByIds([...new Set(idByTid.values())], false)
    for (const [tid, entry] of entries) {
      result.set(tid, this.toItem(
        { entry, atMs: this.eligibility.nextAirMs(entry, Date.now()), episode: 1 },
        subjects.get(idByTid.get(tid)!),
      ).name)
    }
    return result
  }

  /** 按条目 ID 解析作品名；同时接受 `253104` 与 `bgm:253104` 两种写法 */
  async resolveSubscriptionName(tid: string): Promise<string | null> {
    return (await this.resolveSubscriptionNames([tid])).get(tid) ?? null
  }

  // #endregion
}