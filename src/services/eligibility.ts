import type { Logger } from 'koishi'
import type { Config } from '../config'
import type { AirCandidate, BangumiDataIndex, IndexEntry } from '../data/bangumi-data'
import type { AiringState, LocalizeCacheEntry } from '../types'
import { errorMessage } from '../utils'
import type { AiringStatusService } from './airing'
import type { Localizer } from './localizer'
import type { VerdictCache } from './verdicts'

/** 本地排期判定向前、向后检查的天数 */
const FOLLOWING_WINDOW_DAYS = 14

/** 单次构建最多按标题搜多少条 AniList 补 ID。现在按批请求，限制的是作品数而不是请求数；
 *  只限单次构建，更硬的总额度由 `AiringStatusService` 按进程控制。 */
const TITLE_SEARCH_LIMIT = 8

/**
 * 一次构建里同一类逐条日志最多打几条。
 *
 * 「剔除 / 不采信某部作品的逐集档期」这类明细一部一行，周表一次构建能有上百行，
 * 会把构建结果那几行挤掉；超过上限后只留一行汇总，需要时再看汇总里的数量。
 */
const PER_ITEM_LOG_LIMIT = 8

/** 有上限的逐条日志：前 `PER_ITEM_LOG_LIMIT` 条照常输出，其余只计数 */
function boundedLog(logger: Logger): { log: (message: string, ...args: unknown[]) => void; omitted: () => number } {
  let used = 0
  let skipped = 0
  return {
    log(message: string, ...args: unknown[]) {
      if (used < PER_ITEM_LOG_LIMIT) {
        used++
        logger.debug(message, ...args)
      } else skipped++
    },
    omitted: () => skipped,
  }
}

/** 采信逐集档期末集日期前，允许它与「第 total 集」推算位置相差的周期数。
 *  预播与停播周偏 1~2 个周期，而跨季乱序会差十几个周期，故取 2。 */
const FINAL_EPISODE_TOLERANCE_PERIODS = 2

/** 只有日期没有时刻时，保留日本当地终映日的全部场次。 */
function endOfJstDay(date: string): number {
  return Date.parse(date + 'T23:59:59.999+09:00')
}

/** 采信 AniList 状态前，允许它的首播日期与我们的排期相差的天数。
 *  用于挡下「`aniList` ID 指向别的季度」的记录，否则会把在播番误杀。 */
const ANILIST_ANCHOR_TOLERANCE_DAYS = 92

/** 判定「上游开播日期写错」的阈值（天）：新一季被挂到旧条目上时，逐集首集与我们的开播
 *  日期会相差数年，而同季校验只会「不采信」并放行。取 180 天覆盖正常跨季与延后开播。 */
const STALE_SEASON_GAP_DAYS = 180

/** 逐集档期跨度相对最小跨度（`(total - 1) × 周期`）允许多出的天数，即停播周的额度；
 *  超出说明逐集列表与当前排期不是同一季。 */
const FINAL_EPISODE_SPAN_SLACK_DAYS = 30

export class EligibilityService {
  constructor(
    private index: BangumiDataIndex,
    private config: Config,
    private logger: Logger,
    private localizer: Localizer,
    private verdicts: VerdictCache,
    private airing?: AiringStatusService,
  ) {}

  /** 更新表和订阅提醒使用相同的判定顺序，先筛本地数据，再按需请求逐集档期。 */
  async evaluate(candidates: AirCandidate[], fromMs: number, now: number) {
    const cached = this.dropCachedVerdicts(candidates)
    const local = this.dropLocallyFinished(cached, fromMs, this.followingKeys(fromMs))
    const states = await this.airingStatesOf(local, now)
    const survived = this.dropFinishedByAniList(local, fromMs, states)
    const dates = await this.subjectsForEpisodeDates(survived, states)
    const kept = this.dropFinishedByEpisodeDates(survived, fromMs, dates, states)
    const reason = !candidates.length ? '本地周期在今日没有有效场次'
      : !cached.length ? '已命中完结或档期错配缓存'
      : !local.length ? '本地索引判定已结束或无近期排期'
      : !survived.length ? 'AniList 判定已完结'
      : !kept.length ? 'Bangumi 逐集档期已结束或与本季不符'
      : ''
    return { kept, states, reason }
  }

  /**
   * 「接下来 14 天内排得上场次」的作品键集合，用于判断作品是否仍在连载：判据只看 `endMs`
   * （`schedule()` 把周期当无限重复规则用，「有场次」不足以说明在播；改用「首播在 400 天内」
   * 这类判据会误杀长期番）。
   *
   * **缓存必须按窗口起点 `fromMs` 索引，不能按日期**：`fromMs` 因调用方而异（日表当天 0 点、
   * 周表今天 0 点、调度器传 `Date.now()`），按日期缓存会让先跑的调用方决定后面所有调用方的
   * 窗口（`-o -1` 跑过之后周表会漏掉前一天的场次）。
   */
  private cachedEntries?: readonly IndexEntry[]
  private readonly followingCache = new Map<number, Set<string>>()
  /** 上限只是防止 `-o -7..7` 这类连续查询把缓存撑大 */
  private static readonly FOLLOWING_CACHE_MAX = 32

  private followingKeys(fromMs = Date.now()): Set<string> {
    if (this.cachedEntries !== this.index.all) {
      this.followingCache.clear()
      this.cachedEntries = this.index.all
    }
    const cached = this.followingCache.get(fromMs)
    if (cached) return cached

    const since = fromMs - FOLLOWING_WINDOW_DAYS * 86400000
    const until = fromMs + FOLLOWING_WINDOW_DAYS * 86400000
    const keys = new Set<string>()

    // 逐条算出「窗口内的第一次场次」，不展开成场次列表：28 天窗口若走 `index.schedule()`，
    // 会先生成三万多条候选再排序，而这里只关心「有没有」，一次除法就够
    for (const entry of this.index.all) {
      const base = entry.broadcastMs
      if (base === null) continue

      // ① 没有最终回的条目（长期番）。它们可能不在窗口内开播、扫场次扫不到，改看下一話时刻。
      //    这里**不能**反过来对「有最终回」的条目用 `nextAirMs`——它不看 `endMs`，
      //    对早已完结的条目会算出荒谬的未来时刻。
      if (entry.endMs === null && this.nextAirMs(entry, fromMs) < until) {
        keys.add(entry.key)
        continue
      }

      // ② 一次性放送：只有 `base` 那一刻算数
      if (!entry.recurring) {
        if (base >= since && base < until && (entry.endMs === null || base <= entry.endMs)) keys.add(entry.key)
        continue
      }

      const period = (entry.periodDays ?? 7) * 86400000
      if (!Number.isFinite(period) || period <= 0) continue
      const step = since > base ? Math.ceil((since - base) / period) : 0
      const atMs = base + step * period
      if (atMs >= until) continue
      // 窗口内第一次场次就越过最终回时，之后每一次也都越过，不必再展开
      if (entry.endMs !== null && atMs > entry.endMs) continue
      keys.add(entry.key)
    }

    // 超出上限时丢掉最早插入的那一项（Map 保持插入顺序）
    if (this.followingCache.size >= EligibilityService.FOLLOWING_CACHE_MAX) {
      const oldest = this.followingCache.keys().next().value
      if (oldest !== undefined) this.followingCache.delete(oldest)
    }
    this.followingCache.set(fromMs, keys)
    this.logger.debug(
      '[digest] 近期开播且后续 %d 天内仍有排期的作品: %d 部（窗口起点 %s）',
      FOLLOWING_WINDOW_DAYS,
      keys.size,
      new Date(fromMs).toISOString(),
    )
    return keys
  }

  /**
   * 闸门 0：上次构建已经得出「这部已完结 / 这条记录不可信」的结论，直接复用，不再请求
   * AniList，也不再为它取 Bangumi 逐集档期。只影响按播出时刻列作品的表，本季表不走这里。
   */
  private dropCachedVerdicts(candidates: AirCandidate[]): AirCandidate[] {
    let dropped = 0
    const kept = candidates.filter((candidate) => {
      if (!this.verdicts.shouldDrop(candidate.entry, candidate.atMs)) return true
      dropped++
      return false
    })
    if (dropped > 0) this.logger.debug('[digest] 按判定缓存剔除 %d 场', dropped)
    return kept
  }

  /**
   * 闸门 1：只看本地索引就能判定「已播完」，**不产生任何请求**。依据是 bangumi-data 的 `end`
   * 与「近期开播且后续仍有排期」（当季条目 `end` 几乎为空，靠这条兜住）。
   */
  private dropLocallyFinished(
    candidates: AirCandidate[],
    now: number,
    followingKeys?: Set<string>,
  ): AirCandidate[] {
    let concluded = 0
    const kept = candidates.filter((candidate) => {
      if (!this.isConcluded(candidate.entry, now, followingKeys)) return true
      concluded++
      return false
    })
    if (concluded > 0) this.logger.debug('[digest] 剔除已播完的作品 %d 部（本地依据）', concluded)
    return kept
  }

  /**
   * 闸门 2：AniList 的完结判定。采信前必须先确认这条记录**和我们算的是同一季**（少数条目的
   * `aniList` ID 指向别季），不同季或取不到时一律保留。AniList 是权威值：周期规则算的是播出
   * 周数，同日连播两话时周数与话数永远对不上。
   */
  private dropFinishedByAniList(
    candidates: AirCandidate[],
    now: number,
    airing?: Map<number, AiringState>,
  ): AirCandidate[] {
    if (!airing?.size) return candidates
    let dropped = 0
    const kept = candidates.filter((candidate) => {
      const state = candidate.entry.aniListId === null ? undefined : airing.get(candidate.entry.aniListId)
      // 同一个 AniList ID 可能被多个季度共用，只跳过错配的条目。
      if (state && !this.isSameAniListSeason(state, candidate.entry.broadcastMs)) {
        this.verdicts.record(candidate.entry, 'anilist-mismatch')
        return true
      }
      // 以「这一场的播出时刻」为准。无法判定（终映日异常）时一律保留：
      // 表格里多留一部只是不好看，误删一部会让用户以为没更新。
      const finished = this.aniListFinished(state, candidate.entry.broadcastMs, now, candidate.atMs, true)
      if (finished !== true) return true
      this.verdicts.record(candidate.entry, 'anilist-finished', {
        // 下一场只要晚于末集时刻就必定也已播完，不必再请求 AniList
        dropAfterMs: this.aniListDropAfterMs(state, candidate.atMs),
      })
      this.logger.debug(
        '[digest] 剔除 %s：AniList 状态 %s，已播 %s / %s 集，终映 %s',
        candidate.entry.title,
        state?.status ?? '?',
        state?.airedEpisodes ?? '?',
        state?.episodes ?? '?',
        state?.endDate ?? '?',
      )
      dropped++
      return false
    })
    if (dropped > 0) this.logger.debug('[digest] 剔除已播完的作品 %d 部（AniList）', dropped)
    return kept
  }

  /**
   * 根据 AniList 状态判断「已经播完」。出表闸门（`dropFinishedByAniList`）与订阅清理
   * （`isEntryFinished`）共用这一份，避免两处判据各写一遍而漂移。
   *
   * 返回 `null` 表示**无法判定**：记录指的不是这一季、或字段不足以判断。退化方式交给调用方
   * ——出表闸门保留，订阅清理退回本地 `end`。
   *
   * @param fromMs 以哪个时刻为准：出表闸门用该场的播出时刻，订阅清理用当前时刻。
   */
  private aniListFinished(
    state: AiringState | undefined,
    base: number | null,
    now: number,
    fromMs: number,
    seasonChecked = false,
  ): boolean | null {
    if (!state || (!seasonChecked && !this.isSameAniListSeason(state, base))) return null
    // 还在连载或还没开播，一律不算完结
    if (state.status === 'RELEASING' || state.status === 'NOT_YET_RELEASED' || state.status === 'HIATUS') return false
    // 还有没播的一话，说明没完结
    if (state.nextEpisode && state.nextEpisode.atMs > now) return false

    // 话数已知：只有「话数已够」且「最终话时刻确实过去了」才算完结。只看话数会在最终话当天
    // 就提前判完结（AniList 把当天的集也算作已播）。
    if (state.episodes !== null && state.airedEpisodes !== null) {
      return state.airedEpisodes >= state.episodes
        && state.lastAiredMs !== null
        && state.lastAiredMs < now
        && state.lastAiredMs < fromMs
    }

    // 话数未知时退回终映日。终映日缺失或格式异常时不敢判完结，交回调用方。
    if (state.endDate) {
      const endMs = endOfJstDay(state.endDate)
      if (!Number.isFinite(endMs)) return null
      return fromMs > endMs
    }

    return null
  }

  /** 已确认完结时，下一场从哪个时刻之后可以直接剔除（用于判定缓存） */
  private aniListDropAfterMs(state: AiringState | undefined, fallback: number): number {
    if (state?.lastAiredMs !== null && state?.lastAiredMs !== undefined) return state.lastAiredMs
    if (state?.endDate) {
      const endMs = endOfJstDay(state.endDate)
      if (Number.isFinite(endMs)) return endMs
    }
    // 字段不全时退回本次场次：至少之后的场次不会再重复请求
    return fallback
  }

  /**
   * 完结判定和逐话时刻都要排除其他季度的记录。
   */
  isSameAniListSeason(state: AiringState, base: number | null): boolean {
    // 没有首播日期时无法校验，采信 AniList 的状态（该字段可靠性高）
    if (!state.startDate) return true
    if (base === null) return true
    const startMs = Date.parse(`${state.startDate}T00:00:00Z`)
    if (!Number.isFinite(startMs)) return true
    // 首播日期相差超过 `ANILIST_ANCHOR_TOLERANCE_DAYS` 天，说明这条记录是别的季度
    const gapDays = Math.abs(base - startMs) / 86400000
    if (gapDays > ANILIST_ANCHOR_TOLERANCE_DAYS) {
      this.logger.debug(
        '[digest] 不采信 %s 的 AniList 状态：该记录首播 %s，与我们算的首播相差 %d 天',
        state.aniListId,
        state.startDate,
        Math.round(gapDays),
      )
      return false
    }
    return true
  }

  /**
   * 按 AniList 条目 ID 批量取播出状态，并给没有 `aniList` ID 的条目按标题补一个 ID。
   * 标题搜索与已知 ID 的状态查询合并成一次 GraphQL 请求；单次最多补 `TITLE_SEARCH_LIMIT` 部。
   */
  private async airingStatesOf(candidates: AirCandidate[], now: number): Promise<Map<number, AiringState>> {
    if (!this.airing) return new Map()

    // 需要补 ID 的条目：按播出时刻升序，先处理近期要播的
    const missing = new Map<string, { entry: IndexEntry; atMs: number }>()
    for (const candidate of candidates) {
      const entry = candidate.entry
      if (entry.aniListId !== null) continue
      const current = missing.get(entry.key)
      if (!current || candidate.atMs < current.atMs) missing.set(entry.key, { entry, atMs: candidate.atMs })
    }
    const pending = [...missing.values()].sort((a, b) => a.atMs - b.atMs).slice(0, TITLE_SEARCH_LIMIT)

    const ids = new Set<number>()
    let cachedSkipped = 0
    for (const candidate of candidates) {
      const { entry } = candidate
      if (entry.aniListId === null) continue
      // 上次已确认这条 AniList 记录指向别季：不再请求，闸门 3 会改用 Bangumi 逐集档期
      if (this.verdicts.shouldSkipAniList(entry)) {
        cachedSkipped++
        continue
      }
      ids.add(entry.aniListId)
    }
    if (cachedSkipped > 0) this.logger.debug('[digest] 按判定缓存跳过 %d 个 AniList 状态请求', cachedSkipped)
    if (!ids.size && !pending.length) return new Map()

    try {
      const { states, titleIds } = await this.airing.resolveWithTitleSearch(
        [...ids],
        pending.map(({ entry }) => ({
          title: entry.title,
          beginMs: entry.beginMs,
          broadcastMs: entry.broadcastMs,
        })),
        this.config.localize.airingTtlHours / 24,
        now,
      )

      const resolved: number[] = []
      pending.forEach(({ entry }, index) => {
        const id = titleIds[index]
        if (id === null) return
        entry.aniListId = id
        resolved.push(id)
      })
      if (resolved.length) this.logger.debug('[digest] 按标题补上 %d 个 AniList ID', resolved.length)
      if (missing.size > pending.length) {
        this.logger.debug('[digest] 还有 %d 部缺 AniList ID 的条目未处理，留待后续构建', missing.size - pending.length)
      }
      return states
    } catch (error) {
      this.logger.debug('[digest] AniList 状态查询失败，本次按逐集档期判定: %s', errorMessage(error))
      return new Map()
    }
  }

  /**
   * 闸门 3：Bangumi 逐集档期的末話日期，**只为闸门 1、2 的幸存者执行**。闸门 2 一旦确认
   * 「同一季」并表态就不再插手：逐集档期经常属于上一季度，其「上游数据不一致」检查会误杀在播作品。
   */
  private dropFinishedByEpisodeDates(
    candidates: AirCandidate[],
    now: number,
    subjects?: Map<number, LocalizeCacheEntry>,
    airing?: Map<number, AiringState>,
  ): AirCandidate[] {
    if (!subjects?.size) return candidates
    let dropped = 0
    let skipped = 0
    let cached = 0
    // 这一段的明细一部一行，用有上限的记录器兜住
    const detail = boundedLog(this.logger)
    const kept = candidates.filter((candidate) => {
      const id = candidate.entry.bangumiId
      const base = candidate.entry.broadcastMs

      // 上次已确认逐集档期与开播日期对不上：不再判断，直接按本地排期保留
      if (this.verdicts.shouldSkipEpisodeDates(candidate.entry)) {
        cached++
        return true
      }

      // AniList 已经对这部作品表态（同一季）→ 由它说了算，逐集档期不得推翻
      const state = candidate.entry.aniListId === null ? undefined : airing?.get(candidate.entry.aniListId)
      if (state && this.isSameAniListSeason(state, base)) {
        skipped++
        return true
      }

      const entry = id === null ? undefined : subjects!.get(id)
      const total = entry?.totalEpisodes ?? 0
      const stated = entry?.lastAirMs ?? null
      if (stated === null || total <= 0 || base === null) return true
      // 上游数据错配校验：`begin` 与逐集档期的首集相差数年时，这个条目的开播日期是错的
      // （新一季被挂到了几年前已完结的同一部作品上）。
      const apiFirst = entry?.firstAirMs ?? null
      if (apiFirst !== null && Math.abs(base - apiFirst) > STALE_SEASON_GAP_DAYS * 86400000) {
        detail.log('[digest] 剔除 %s: 开播日期 %s 与逐集档期首集 %s 相差 %d 天，上游数据不一致',
          candidate.entry.title, new Date(base).toISOString().slice(0, 10), new Date(apiFirst).toISOString().slice(0, 10), Math.round((base - apiFirst) / 86400000))
        this.verdicts.record(candidate.entry, 'episode-mismatch')
        dropped++
        return false
      }

      // 同季校验：末集必须落在「第 total 集」推算位置附近，逐集列表才算覆盖了这一季。
      // 跨度检查兜住「长期番按季拆分、共用一个 Bangumi ID」的情况。
      const periodDays = candidate.entry.periodDays ?? 7
      const period = periodDays * 86400000
      const lastLabel = new Date(stated).toISOString().slice(0, 10)
      const expectedLast = base + (total - 1) * period
      const offsetPeriods = (stated - expectedLast) / period
      if (Math.abs(offsetPeriods) > FINAL_EPISODE_TOLERANCE_PERIODS) {
        detail.log('[digest] 不采信 %s 的逐集档期: 第 %d 集推算 %s，档期给出 %s（差 %s 个周期）', candidate.entry.title, total, new Date(expectedLast).toISOString().slice(0, 10), lastLabel, offsetPeriods.toFixed(1))
        this.verdicts.markEpisodeUntrusted(candidate.entry)
        return true
      }
      const spanDays = (stated - base) / 86400000
      if (spanDays > (total - 1) * periodDays + FINAL_EPISODE_SPAN_SLACK_DAYS) {
        detail.log('[digest] 不采信 %s 的逐集档期: 跨度 %d 天超出 %d 集的最小跨度', candidate.entry.title, Math.round(spanDays), total)
        this.verdicts.markEpisodeUntrusted(candidate.entry)
        return true
      }

      // 判据：**这一场的 JST 日期已越过末集一天以上**。
      //
      // 必须按「日」比较：`lastAirMs` 是末集那一天的 0 点，而场次带有具体时刻，直接相减会把
      // 同一天深夜的场次误判为「已过」。
      const candidateDay = Math.floor((candidate.atMs + 9 * 3600000) / 86400000)
      const lastDay = Math.floor(stated / 86400000)
      if (candidateDay <= lastDay) return true
      this.verdicts.record(candidate.entry, 'episode-finished', { dropAfterDay: lastDay })
      detail.log('[digest] 剔除 %s: 末集 %s，本场已在其后 %d 天', candidate.entry.title, lastLabel, candidateDay - lastDay)
      dropped++
      return false
    })
    const omitted = detail.omitted()
    if (omitted > 0) this.logger.debug('[digest] 另有 %d 条逐集档期明细未展开（同上）', omitted)
    if (dropped > 0) this.logger.debug('[digest] 剔除已播完的作品 %d 部（Bangumi 逐集档期）', dropped)
    if (skipped > 0) this.logger.debug('[digest] %d 部由 AniList 判定，逐集档期未参与', skipped)
    if (cached > 0) this.logger.debug('[digest] %d 部按判定缓存跳过逐集档期判断', cached)
    return kept
  }

  /**
   * 作品是否已经播完（**只看本地索引，不产生请求**）。依据是 bangumi-data 的 `end` 与
   * 「近期开播且后续仍有排期」；两者都判断不出来时依次交给 AniList 与逐集档期。
   */
  private isConcluded(entry: IndexEntry, now: number, followingKeys?: Set<string>): boolean {
    // `end` 必须排在「还有排期」之前：周期规则无限重复，最终回之后照样能推算出场次，
    // 只看「有排期」会被这些余波骗过去
    if (entry.endMs !== null) return this.hasEnded(entry, now)
    return !followingKeys?.has(entry.key)
  }

  /** 作品是否已经越过 bangumi-data 给出的最终回（留一个周期的余量） */
  hasEnded(entry: IndexEntry, now: number): boolean {
    if (entry.endMs === null) return false
    return entry.endMs + (entry.periodDays ?? 7) * 86400000 < now
  }

  /**
   * 按 Bangumi 条目 ID 批量取展示详情（标题、封面、评分）。
   *
   * 默认不取逐集档期：展示层用不到它，闸门 3 需要时显式传 `true`。这样 AniList 已定论的
   * 作品就不必为展示多付一次 `/v0/episodes` 请求。
   */
  async subjectsOf(
    candidates: AirCandidate[],
    wantEpisodeTimes = false,
  ): Promise<Map<number, LocalizeCacheEntry>> {
    const ids = candidates
      .map((candidate) => candidate.entry.bangumiId)
      .filter((id): id is number => id !== null)
    return this.localizer.localizeByIds(ids, wantEpisodeTimes)
  }

  /**
   * 只为「闸门 3 真的要判」的作品取详情：闸门 3 一开头就跳过 AniList 已确认同季的条目，
   * 那部分详情取来也用不上。条件必须与 `dropFinishedByEpisodeDates` 里的短路保持一致，
   * 否则会出现「这里不取、那里要用」的空判定。
   */
  private async subjectsForEpisodeDates(
    candidates: AirCandidate[],
    airing?: Map<number, AiringState>,
  ): Promise<Map<number, LocalizeCacheEntry>> {
    const wanted = candidates.filter((candidate) => {
      // 上次已判定逐集档期不可信 → 闸门 3 不参与，详情不必为此取
      if (this.verdicts.shouldSkipEpisodeDates(candidate.entry)) return false
      const state = candidate.entry.aniListId === null ? undefined : airing?.get(candidate.entry.aniListId)
      // AniList 已表态（同一季）→ 闸门 3 不参与，详情不必取
      return !(state && this.isSameAniListSeason(state, candidate.entry.broadcastMs))
    })
    if (wanted.length === candidates.length) return this.subjectsOf(candidates, true)
    const subjects = await this.subjectsOf(wanted, true)
    this.logger.debug(
      '[digest] 闸门 3：%d 部幸存者中只有 %d 部需要 Bangumi 逐集档期（其余由 AniList 定论）',
      candidates.length,
      wanted.length,
    )
    return subjects
  }

  /**
   * 推算某部作品在 `fromMs` 之后的下一场播出。一次性放送没有周期可递推，直接返回它自己的
   * 首播时刻（即使已经过去），否则会返回 `fromMs` 这个假时刻。
   */
  nextAirMs(entry: IndexEntry, fromMs: number): number {
    const base = entry.broadcastMs
    if (base === null) return fromMs
    if (!entry.recurring) return base
    const period = (entry.periodDays ?? 7) * 86400000
    if (period <= 0) return base
    if (base >= fromMs) return base
    const steps = Math.ceil((fromMs - base) / period)
    return base + steps * period
  }

  /** 批量取这批条目对应的 AniList 状态；取不到时返回空表（调用方会退回本地依据） */
  async resolveAiringStates(entries: IndexEntry[], now: number): Promise<Map<number, AiringState>> {
    if (!this.airing) return new Map()
    const ids = new Set<number>()
    for (const entry of entries) {
      if (entry.aniListId === null) continue
      if (this.verdicts.shouldSkipAniList(entry)) continue
      ids.add(entry.aniListId)
    }
    if (!ids.size) return new Map()
    try {
      return await this.airing.resolve([...ids], this.config.localize.airingTtlHours / 24, now)
    } catch (error) {
      this.logger.debug('[digest] 取 AniList 状态失败，改用本地依据: %s', errorMessage(error))
      return new Map()
    }
  }

  /**
   * 这部作品是否已经播完。判据与出表闸门共用 `aniListFinished`，只在退化方式上不同：
   * 无法判定时退回本地 `end`（含一个周期的余量）。
   *
   * 比出表闸门多留一天（`fromMs = now - 86400000`）：AniList 在最终话当天就置 `FINISHED`，
   * 而那一话要到晚上才播，当天就停用订阅会让用户以为漏了最后一集。
   */
  isEntryFinished(
    entry: IndexEntry,
    states: Map<number, AiringState>,
    now: number,
  ): boolean {
    // 判定缓存已经把「已完结」定论过：不必再请求 AniList；沿用现有的一天宽限
    if (this.verdicts.shouldDrop(entry, now - 86400000)) return true
    const state = entry.aniListId === null ? undefined : states.get(entry.aniListId)
    const finished = this.aniListFinished(state, entry.broadcastMs, now, now - 86400000)
    if (finished !== null) return finished
    // AniList 没有该条目、或记录指的不是这一季时，退回本地 `end`（含一个周期的余量）
    return this.hasEnded(entry, now)
  }
}
