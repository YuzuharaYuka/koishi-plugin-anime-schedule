import type { Logger } from 'koishi'
import type { AirCandidate, BangumiDataIndex, IndexEntry } from '../data/bangumi-data'
import type { AiringState, ScheduledEpisode } from '../types'
import type { EligibilityService } from './eligibility'

/** 季表匹配 AniList 首播时刻的容差（天）；超出说明那条记录讲的是别的季度，回退索引层时刻。
 *  取 45 天：季表窗口有 10 天提前量，季末提前放送与延期开播都可能偏出两周。 */
const SEASON_AIR_MATCH_DAYS = 45

/** 一次排期查询的取用方式 */
export interface AiringsOptions {
  /** 查询区间（UTC 毫秒，两端包含） */
  fromMs: number
  toMs: number
  /** 是否套用「还在播」过滤，默认开启 */
  activeOnly?: boolean
  /** 每部作品只保留最早的一场 */
  onePerTitle?: boolean
  /** 参考时刻（默认取 `fromMs`），用于判断是否已播完 */
  now?: number
  /** 逐场次的预筛条件，在去重之前生效 */
  filter?: (candidate: AirCandidate) => boolean
}

export class ScheduleService {
  constructor(
    private index: BangumiDataIndex,
    private logger: Logger,
    private eligibility: EligibilityService,
  ) {}

  /**
   * 把索引里的周期规则展开成区间内的播出场次。所有表的唯一数据入口。
   * `filter` 在**去重之前、逐场次**调用，用于把大范围查询先收敛到小集合。
   */
  airingsIn(options: AiringsOptions): AirCandidate[] {
    const { fromMs, toMs } = options
    const activeOnly = options.activeOnly !== false

    let candidates = this.index.schedule(fromMs, toMs)
    if (options.filter) {
      const before = candidates.length
      const filter = options.filter
      candidates = candidates.filter((candidate) => filter(candidate))
      if (before !== candidates.length) {
        this.logger.debug('[digest] 按条件预筛: %d 场 → %d 场', before, candidates.length)
      }
    }
    if (activeOnly) {
      // 第一道：丢掉「已过最终回」的场次。不可省——`index.schedule()` 把放送周期当**无限重复的
      // 规则**用、不看 `endMs`，一部 1995 年的番在任意窗口里都能推算出一场，不做这道筛就会先造出
      // 上万个注定被丢弃的候选。`endMs` 取自 bangumi-data 的 `end`（最终回实际播出时刻），判断是
      // 精确的、不需要额外余量；`endMs` 为空（长期番、当季新番）的条目整条保留，交给后面几道闸门。
      const before = candidates.length
      candidates = candidates.filter((candidate) => (
        candidate.entry.endMs === null || candidate.atMs <= candidate.entry.endMs
      ))
      this.logger.debug('[digest] 按最终回预筛: %d 场 → %d 场', before, candidates.length)
    }
    return this.finalizeCandidates(candidates, options)
  }

  /** 时间窗截断 + 每部只留最早一场 + 按时刻排序 */
  private finalizeCandidates(candidates: AirCandidate[], options: AiringsOptions): AirCandidate[] {
    let result = candidates.filter((candidate) => candidate.atMs >= options.fromMs && candidate.atMs <= options.toMs)
    if (options.onePerTitle) {
      const firstByTitle = new Map<string, AirCandidate>()
      for (const candidate of result) {
        const current = firstByTitle.get(candidate.entry.key)
        if (!current || candidate.atMs < current.atMs) firstByTitle.set(candidate.entry.key, candidate)
      }
      result = [...firstByTitle.values()]
    }
    return result.sort((a, b) => a.atMs - b.atMs)
  }

  /**
   * 用同季 AniList 逐话时刻替换推算场次。
   */
  applyAiringSchedule(
    candidates: AirCandidate[],
    states: Map<number, AiringState>,
    options: AiringsOptions,
  ): AirCandidate[] {
    if (!states.size) return this.finalizeCandidates(candidates, options)

    // 按条目归类：有可用的 AniList 逐話時刻的走 AniList，其余保留推算结果
    const fromAniList = new Map<string, { entry: IndexEntry; schedule: ScheduledEpisode[] }>()
    /** 被 AniList 明确否定、连推算结果也不该保留的作品键 */
    const suppressed = new Set<string>()
    /**
     * AniList 已经明确给出时刻的话数。
     *
     * 逐話表没覆盖本窗口时仍要记录：它可能刚好包含「本窗口内的这一话更晚播出」的场次。
     * 例如 00:00 场在深夜档窗口内、AniList 说同一话 16:00 才播，深夜档不能按 00:00 再记一次。
     */
    const knownEpisodes = new Map<string, Map<number, number>>()
    const predicted: AirCandidate[] = []
    let stale = 0
    for (const candidate of candidates) {
      const key = candidate.entry.key
      if (candidate.entry.aniListId === null || knownEpisodes.has(key) || suppressed.has(key)) continue
      const state = states.get(candidate.entry.aniListId)
      if (!state || !this.eligibility.isSameAniListSeason(state, candidate.entry.broadcastMs)) continue

      // 停播期间只保留明确排定的场次，取消的作品不再按周期生成。
      if (state.status === 'CANCELLED') {
        suppressed.add(key)
        continue
      }
      const known = new Map<number, number>()
      for (const episode of state.schedule) known.set(episode.episode, episode.atMs)
      if (state.nextEpisode) known.set(state.nextEpisode.episode, state.nextEpisode.atMs)
      knownEpisodes.set(key, known)

      // ⓪ **首播时刻以 AniList 为准**：AniList 说第 1 话在窗口之后，本窗口内就一场都没有，连推算结果也要丢掉。
      //
      // 只在 `nextEpisode.episode === 1` 时启用：这时 AniList 说的是「这部还没开播，首播在某时刻」，
      // 断言可靠。**绝不推广到 episode > 1**——长期番的 AniList 排期常常滞后几个月，拿「下一话之前
      // 没有场次」去否决它们，会把在播番整季清空。
      if (state.nextEpisode?.episode === 1 && state.nextEpisode.atMs > options.toMs) {
        suppressed.add(key)
        this.logger.debug(
          '[digest] 舍弃 %s 的推算场次：AniList 的首播 %s 在本窗口之后',
          candidate.entry.title,
          new Date(state.nextEpisode.atMs).toISOString().slice(0, 16),
        )
        continue
      }

      // 逐话表可能只含历史，下一话可能已经改档。按话数合并，同一话优先用最新时刻。
      const confirmed = [...known].map(([episode, atMs]) => ({ episode, atMs }))
      let schedule: ScheduledEpisode[] | null = null
      if (this.coversWindow(confirmed, options)) {
        schedule = confirmed
      } else if (state.status === 'HIATUS') {
        suppressed.add(key)
        continue
      } else if (state.nextEpisode) {
        schedule = this.extendFromNext(state.nextEpisode, candidate.entry, options)
        if (schedule) {
          this.logger.debug(
            '[digest] %s 的逐话表未覆盖窗口，改用 nextAiringEpisode 外推（ep%d @ %s）',
            candidate.entry.title,
            state.nextEpisode.episode,
            new Date(state.nextEpisode.atMs).toISOString().slice(0, 16),
          )
        }
      }
      if (!schedule?.length) {
        stale++
        const last = state.schedule[state.schedule.length - 1]
        this.logger.debug(
          '[digest] %s 的 AniList 排期未覆盖 %s ~ %s（逐话表最新 %s），改用推算（已给出时刻的话数除外）',
          candidate.entry.title,
          new Date(options.fromMs).toISOString().slice(0, 10),
          new Date(options.toMs).toISOString().slice(0, 10),
          last ? new Date(last.atMs).toISOString().slice(0, 10) : '无',
        )
        continue
      }
      fromAniList.set(key, { entry: candidate.entry, schedule })
    }
    if (stale > 0) {
      this.logger.debug('[digest] %d 部作品的 AniList 排期未覆盖本窗口，改用周期推算', stale)
    }

    const replaced: AirCandidate[] = []
    const now = options.now ?? options.fromMs
    for (const { entry, schedule } of fromAniList.values()) {
      for (const item of schedule) {
        // 上一話仍保留（当天已播的也要显示），更早的丢掉
        if (item.atMs < now - 86400000) continue
        replaced.push({ entry, episode: item.episode, atMs: item.atMs })
      }
    }
    for (const candidate of candidates) {
      if (fromAniList.has(candidate.entry.key)) continue
      // 停播、取消和首播未到的作品不保留推算结果。
      if (suppressed.has(candidate.entry.key)) continue
      const knownAt = knownEpisodes.get(candidate.entry.key)?.get(candidate.episode)
      if (knownAt !== undefined && Math.abs(knownAt - candidate.atMs) > 60000) {
        this.logger.debug(
          '[digest] 舍弃 %s 第 %d 话的推算场次：AniList 给出的时刻是 %s',
          candidate.entry.title,
          candidate.episode,
          new Date(knownAt).toISOString().slice(0, 16),
        )
        continue
      }
      predicted.push(candidate)
    }

    const merged = this.finalizeCandidates([...replaced, ...predicted], options)
    if (fromAniList.size) {
      this.logger.debug('[digest] 采用 AniList 逐话时刻: %d 部 → %d 场（推算共 %d 场）', fromAniList.size, replaced.length, candidates.length)
    }
    if (suppressed.size) {
      this.logger.debug('[digest] 因停播、取消或首播未到而舍弃推算场次: %d 部', suppressed.size)
    }
    return merged
  }

  /**
   * 一份排期是否覆盖了本次要展示的窗口。判据是「窗口内至少有一場」而不是「有未来話数」：
   * 一部当天播出、今天之后没有场次的作品恰恰**应该**被采纳。窗口截断由 `finalizeCandidates` 负责。
   */
  private coversWindow(schedule: ScheduledEpisode[], options: AiringsOptions): boolean {
    return schedule.some((item) => item.atMs >= options.fromMs && item.atMs <= options.toMs)
  }

  /**
   * 把 `nextAiringEpisode` 外推成覆盖窗口的排期：以它为锚点、按本条周期向后铺到越过窗口末尾。
   * 只用锚点、不掺历史场次（可能是上一季的，会算出错误的集数）。返回 `null` 表示结果落在窗口外。
   */
  private extendFromNext(
    next: ScheduledEpisode,
    entry: IndexEntry,
    options: AiringsOptions,
  ): ScheduledEpisode[] | null {
    const periodDays = entry.periodDays
    // 没有周期可依（一次性放送）时无法外推，只能用锚点本身
    if (periodDays === null || periodDays <= 0) {
      return next.atMs >= options.fromMs && next.atMs <= options.toMs ? [next] : null
    }
    // 锚点已经越过窗口末尾 → 本窗口内没有任何场次
    if (next.atMs > options.toMs) return null

    const period = periodDays * 86400000
    const out: ScheduledEpisode[] = []
    // 锚点落在窗口之前时，先补到窗口内（例如窗口是下周，而下一話在本周）
    let step = next.atMs < options.fromMs ? Math.ceil((options.fromMs - next.atMs) / period) : 0
    for (; step < 64; step++) {
      const atMs = next.atMs + step * period
      if (atMs > options.toMs) break
      if (atMs >= options.fromMs) out.push({ episode: next.episode + step, atMs })
    }
    return out.length ? out : null
  }

  /** 某个时刻对应第几集（首次播出为第 1 集；一次性放送固定为第 1 集） */
  episodeAt(entry: IndexEntry, atMs: number): number {
    const base = entry.broadcastMs
    if (base === null || !entry.recurring) return 1
    const period = (entry.periodDays ?? 7) * 86400000
    if (period <= 0) return 1
    return Math.max(1, Math.round((atMs - base) / period) + 1)
  }

  /**
   * 季表首播时刻：只认 AniList 的**第 1 集**，且必须落在本季窗口内。
   *
   * 旧实现取「离 fallback 最近的一集」，续作/分割放送的 AniList 记录里可能命中另一季
   * 的第 12 集，导致 2020 春表里出现 2015、2019 或 1 月/12 月的日期；也不能用
   * `broadcastMs` 当 fallback，它表示每周放送槽位，不等同于本季首播。
   */
  seasonPremiereMs(
    entry: IndexEntry,
    fallback: number,
    states: Map<number, AiringState>,
    window: { startMs: number; endMs: number },
  ): number | null {
    const state = entry.aniListId === null ? undefined : states.get(entry.aniListId)
    const premiere = state?.nextEpisode?.episode === 1
      ? state.nextEpisode : state?.schedule.find(episode => episode.episode === 1)
    if (!premiere || !Number.isFinite(premiere.atMs)) return null
    if (premiere.atMs < window.startMs || premiere.atMs >= window.endMs) return null
    if (Math.abs(premiere.atMs - fallback) > SEASON_AIR_MATCH_DAYS * 86400000) return null
    return premiere.atMs
  }
}
