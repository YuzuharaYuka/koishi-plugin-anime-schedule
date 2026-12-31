import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { HttpClient } from '../services/network'
import type { Context, Logger } from 'koishi'
import { IMAGE_LIST_TWO_COLUMN_AT, IMAGE_LAYOUT, IMAGE_MAX_CARDS, getMessages } from '../constants'
import type { Messages } from '../constants'
import type { Config } from '../config'
import type { Digest, DigestGroup, DigestItem, RenderPayload } from '../types'
import { font, FONT_SIZE, registerFonts } from './fonts'
import { CoverStore } from './covers'
import { formatClock, formatMoment, getTimeZoneOffsetMs, parseClock } from '../utils/time'
import type { SubjectInfo } from '../services/info'
import { createHash } from 'node:crypto'
import { airingLabel, nextLine } from './countdown'
import { renderInfoCard } from './info'
import {
  drawCard,
  drawClock,
  drawTitle,
  drawContainImage,
  drawCoverPlaceholder,
  drawPill,
  fillRoundRect,
  fitText,
  wrapText,
  THEME,
} from './canvas'


/** 「现在」分界线占用的高度，与 drawNowMarker 保持一致 */
const NOW_MARKER_HEIGHT = 26

/**
 * encode 之后立刻释放画布的原生表面。
 *
 * 画布是 JS 对象，像素缓冲在 Skia 里；仅仅让它变成垃圾并不会马上归还内存，进程会一直占着
 * 那个高水位。周表在 3 倍超采样下是 5040×10920，一块就是 220MB——实测不释放时常驻 870MB，
 * 释放后 415MB，且反复出图不再增长。给 `width` 赋值会重建表面，置成 1×1 即等价于归还。
 */
function releaseSurface(canvas: Canvas): void {
  canvas.width = 1
  canvas.height = 1
}

/**
 * 把一次构建结果转成渲染输入。
 *
 * 推送（`index.ts`）、指令（`handlers.ts`）与基准脚本都走这里，避免同一组字段写三遍——
 * 之前基准脚本就因为漏了 `now` 直接抛 `RangeError`，而 `as never` 让类型检查也发现不了。
 */
export function toRenderPayload(digest: Digest, messages: Messages): RenderPayload {
  return {
    kind: digest.kind,
    // 用构建时刻而非渲染时刻：「现在」分界线与列表内容自洽，同一份数据反复出图不漂移
    now: digest.generatedAt,
    header: digest.header,
    summary: digest.summary,
    groups: digest.groups,
    seasonLabel: digest.seasonLabel,
    rangeLabel: digest.rangeLabel ?? '',
    footer: messages.footer,
  }
}

/**
 * 风格化图片渲染器。四种版面共用页眉（标题 + 副标题 + 统计 + 时区）与页脚（数据来源），
 * 卡片文字顺序与配色统一为「标题 → 时间 → `ID:xxx` → 评分」。
 * 封面统一按 `1 : 1.4` 等比完整显示，文字块的竖直位置只由版式常量决定，故同一版面基线一致。
 */
export class Renderer {
  private readonly covers: CoverStore
  private ready = false
  private readonly images = new Map<string, Buffer>()
  private readonly pending = new Map<string, Promise<Buffer>>()
  private cacheMinute = -1
  private imageBytes = 0

  /** 只复用同一分钟内完全相同的画面，按字节限制成品总量。失败的任务可立即重试。 */
  private cached(input: unknown, draw: () => Promise<Buffer>): Promise<Buffer> {
    const minute = Math.floor(Date.now() / 60000)
    if (minute !== this.cacheMinute) {
      this.images.clear()
      this.imageBytes = 0
      this.cacheMinute = minute
    }
    const { locale, timeZone, output, render, schedule } = this.config
    const key = createHash('sha256').update(JSON.stringify([
      minute, locale, timeZone, output, render, schedule.nightRange, input,
    ])).digest('hex')
    const hit = this.images.get(key)
    if (hit) {
      this.logger.debug('[render] 复用缓存图片，%d KB', Math.ceil(hit.length / 1024))
      return Promise.resolve(hit)
    }
    const running = this.pending.get(key)
    if (running) return running
    const task = draw().then(buffer => {
      const limit = 32 * 1024 * 1024
      if (minute !== this.cacheMinute || buffer.length > limit) return buffer
      for (const [id, old] of this.images) {
        if (this.imageBytes + buffer.length <= limit) break
        this.images.delete(id)
        this.imageBytes -= old.length
      }
      this.images.set(key, buffer)
      this.imageBytes += buffer.length
      return buffer
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }
  /**
   * 超采样倍数。画布按「逻辑尺寸 × 该值」建立并在上下文上等比 `scale`，各版面坐标
   * 无需改动；文字按更高像素密度栅格化，缩回目标尺寸后笔画更锐利。
   */
  private readonly scale: number

  constructor(
    ctx: Context,
    private config: Config,
    private logger: Logger,
    /** 出网客户端（含代理），用于下载封面 */
    http: HttpClient,
  ) {
    this.scale = Math.max(1, config.render.supersample)
    this.covers = new CoverStore(ctx, logger, config.render.coverConcurrency, config.render.coverCacheDays, http, config.render.coverMaxEdge)
  }

  /** 注册中文字体并清理过期的封面缓存，进程内只执行一次 */
  init(): void {
    if (this.ready) return
    this.ready = true
    registerFonts(this.config.render.fontFamily, this.logger)
    void this.covers.prune()
  }

  private get messages() {
    return getMessages(this.config.locale)
  }

  render(payload: RenderPayload, reuse = true): Promise<Buffer> {
    const draw = () => this.encode(payload.kind, () => this.draw(payload))
    if (!reuse) return draw()
    // 时间轴上的分界线、临播提示可能在同一分钟内变化。其余排版不依赖请求的毫秒数。
    const timeline = this.config.output.layout !== 'list' && payload.kind !== 'weekly' && payload.kind !== 'season'
    const now = timeline ? [
      Math.floor(payload.now / 60000),
      payload.groups.map(group => group.items.map(item => {
        const delta = item.atMs - payload.now
        return delta <= 0 ? -1 : delta >= 3600000 ? 0 : Math.ceil(delta / 60000)
      })),
    ] : undefined
    return this.cached({ ...payload, now }, draw)
  }

  renderInfo(info: SubjectInfo): Promise<Buffer> {
    return this.cached(['info', info, nextLine(info, this.messages)], () => this.encode('info', async () => {
      const covers = await this.covers.load([info], 1)
      const card = renderInfoCard({
        info,
        messages: this.messages,
        cover: covers.get(info.coverUrl) ?? null,
        footer: this.messages.generatedAt(formatMoment(Date.now(), this.config.timeZone, this.messages.weekdayNames)),
      })
      const { canvas, ctx } = this.createSurface(card.width, card.height)
      card.draw(ctx)
      return canvas
    }))
  }

  private async encode(kind: string, draw: () => Promise<Canvas>): Promise<Buffer> {
    this.init()
    const started = Date.now()
    const canvas = await draw()
    try {
      const drawn = Date.now()
      const encoded = await canvas.encode('jpeg', this.config.render.jpegQuality)
      this.logger.debug('[render] %s 加载及绘制 %dms，编码 %dms，%dx%d，%d bytes',
        kind, drawn - started, Date.now() - drawn, canvas.width, canvas.height, encoded.length)
      return encoded
    } finally {
      releaseSurface(canvas)
    }
  }

  private async draw(payload: RenderPayload): Promise<Canvas> {
    if (payload.kind === 'season' && this.config.output.layout !== 'list') return this.drawSeason(payload)
    if (this.config.output.layout === 'list') return this.drawList(payload)
    if (payload.kind === 'weekly') return this.drawWeekGrid(payload)
    return this.drawTimeline(payload)
  }

  // #region 通用绘制

  /**
   * 空白画布：统一底色，并按超采样倍数放大物理尺寸。
   *
   * `width` / `height` 仍是逻辑尺寸，各版面照旧用逻辑坐标排版，由 `ctx.scale` 映射到实际像素。
   */
  private createSurface(width: number, height: number): { canvas: Canvas; ctx: SKRSContext2D; scale: number } {
    // 不设像素上限：清晰度完全由超采样倍率决定，倍率由用户按机器内存自行权衡
    const scale = this.scale
    const canvas = createCanvas(Math.round(width * scale), Math.round(height * scale))
    const ctx = canvas.getContext('2d')
    if (scale !== 1) ctx.scale(scale, scale)
    ctx.fillStyle = THEME.background
    ctx.fillRect(0, 0, width, height)
    return { canvas, ctx, scale }
  }

  /** 评分文本，未开启评分展示时为空 */
  private scoreText(item: DigestItem): string {
    if (!this.config.output.showScore || !item.score) return ''
    const value = item.scoreValue ?? Number(item.score)
    return Number.isFinite(value) && value > 0 ? value.toFixed(1) : ''
  }

  /** `ID:400602`，与 `anime.sub <ID>` 的参数写法一致 */
  private idText(item: DigestItem): string {
    return item.bgmId === null ? '' : `ID:${item.bgmId}`
  }

  /**
   * 条目的「已订阅」气泡，各版面共用。调用方给的是**气泡右边缘**，气泡向左展开，
   * 不会盖住右侧的 ID 或标题；`y` 为气泡底边。
   */
  private drawSubscribedBadge(
    ctx: SKRSContext2D,
    item: DigestItem,
    right: number,
    y: number,
    cardWidth: number,
  ): void {
    if (!item.subscribed) return
    const size = cardWidth < 200 ? FONT_SIZE.badge : FONT_SIZE.badge + 1
    const height = size + 10
    const paddingX = 7
    const top = y - height
    ctx.font = font(size, true)
    const width = ctx.measureText(this.messages.subscribedBadge).width + paddingX * 2
    drawPill(ctx, this.messages.subscribedBadge, right - width, top, {
      font: font(size, true),
      color: THEME.badgeText,
      background: THEME.accentSoft,
      height,
      paddingX,
    })
  }

  /** 按实际显示尺寸解码，详情仍使用配置允许的最大边长。 */
  private async loadCovers(items: DigestItem[], kind?: Digest['kind'], budgetMs?: number): Promise<Map<string, Canvas | null>> {
    if (!this.config.output.showCover) return new Map()
    const L = IMAGE_LAYOUT
    let height: number = L.mediaHeight
    if (this.config.output.layout !== 'list') {
      if (kind === 'weekly') height = L.weekMediaHeight
      if (kind === 'season') {
        const width = Math.floor((L.seasonWidth - 2 * L.padding - (L.seasonColumns - 1) * L.seasonColumnGap) / L.seasonColumns)
        height = Math.round((width - 2 * L.seasonPadding) / L.seasonCoverRatio)
      }
    }
    return this.covers.load(items, this.config.render.coverLimit, height * this.scale, budgetMs)
  }

  async warmCovers(digest: Digest): Promise<void> {
    const groups = digest.groups.filter(group => group.items.length)
    const ordered = digest.kind === 'weekly' && this.config.output.layout !== 'list' ? this.coverDrawOrder(groups) : null
    await this.loadCovers(ordered ?? groups.flatMap(group => group.items), digest.kind, 45000)
  }

  /** 没有条目时的兜底：只画页眉与一行空提示，避免出现 NaN 高度的画布 */
  private drawEmpty(payload: RenderPayload): Canvas {
    const L = IMAGE_LAYOUT
    const width = this.canvasWidth(payload)
    const height = L.headerHeight + 140 + L.footerHeight
    const { canvas, ctx } = this.createSurface(width, height)
    this.drawHeader(ctx, payload, width)
    ctx.font = font(FONT_SIZE.cardTime)
    ctx.fillStyle = THEME.muted
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitText(ctx, payload.summary || this.messages.emptyDaily, width - L.padding * 2), L.padding, L.headerHeight + 40)
    this.drawFooter(ctx, payload, width, height)
    return canvas
  }

  /** 选画布宽度：各版面在常量里各有固定宽度，保证同一版面每次出图尺寸一致 */
  private canvasWidth(payload: RenderPayload): number {
    const L = IMAGE_LAYOUT
    // 列表排版优先：它的画布宽度只由版式决定，与表种无关（weekly + list 也走 900）
    if (this.config.output.layout === 'list') return L.listWidth
    if (payload.kind === 'weekly') return L.weekWidth
    if (payload.kind === 'season') return L.seasonWidth
    return L.timelineWidth
  }

  // #endregion

  // #region 单日时间轴

  /**
   * 单日时间轴：左侧一条竖直轨道，右侧行卡片按播出时刻自上而下排列。
   * 深夜档覆盖「今晚 + 次日凌晨」，凌晨场次用 24 小时制续写（次日 01:00 记作 25:00）。
   */
  private async drawTimeline(payload: RenderPayload): Promise<Canvas> {
    const L = IMAGE_LAYOUT
    const night = payload.kind === 'night'
    const groups = payload.groups.filter((group) => group.items.length > 0)
    const all = groups.flatMap((group) => group.items)
    if (!all.length) return this.drawEmpty(payload)

    const covers = await this.loadCovers(all)
    const width = L.timelineWidth
    // 只有一组时不画日期节点
    const showDayHeader = groups.length > 1
    const spineX = L.padding + L.timelineLabelWidth

    // 先排出各元素的中线：主轴连线、圆点与「现在」标记都以它定位，必须算完再画
    type Element =
      | { kind: 'day'; group: DigestGroup; centre: number }
      | { kind: 'item'; item: DigestItem; centre: number }
      | { kind: 'now'; centre: number }

    const elements: Element[] = []
    const dayGap = showDayHeader ? L.timelineDayHeaderHeight : 0
    const separatorGap = L.rowGap
    let cursor = L.headerHeight + L.rowGap
    let nowPlaced = false

    for (const group of groups) {
      if (showDayHeader) {
        elements.push({ kind: 'day', group, centre: cursor + L.timelineDayHeaderHeight / 2 })
        cursor += dayGap
      }
      for (const item of group.items) {
        // 「现在」插在第一条未播出的条目之前
        if (!nowPlaced && item.atMs > payload.now) {
          nowPlaced = true
          elements.push({ kind: 'now', centre: cursor + NOW_MARKER_HEIGHT / 2 })
          cursor += NOW_MARKER_HEIGHT + separatorGap
        }
        elements.push({ kind: 'item', item, centre: cursor + L.rowHeight / 2 })
        cursor += L.rowHeight + L.rowGap
      }
    }
    // 全部已播时「现在」落在末尾，与末条留出间距
    if (!nowPlaced) {
      cursor += separatorGap
      elements.push({ kind: 'now', centre: cursor + NOW_MARKER_HEIGHT / 2 })
      cursor += NOW_MARKER_HEIGHT
    }

    const height = cursor + L.footerHeight
    const { canvas, ctx } = this.createSurface(width, height)
    this.drawHeader(ctx, payload, width)

    // 主轴：首尾元素中心之间连续绘制，中途不断开
    const centres = elements.map((element) => element.centre)
    const first = centres[0] ?? 0
    const last = centres[centres.length - 1] ?? first
    ctx.strokeStyle = L.timelineLine
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(spineX, first)
    ctx.lineTo(spineX, last)
    ctx.stroke()

    // 主轴之上绘制各元素（圆点覆盖主轴）
    for (const element of elements) {
      if (element.kind === 'day') {
        this.drawTimelineDayHeader(ctx, element.group, spineX, element.centre, width - L.padding - spineX)
      } else if (element.kind === 'now') {
        this.drawNowMarker(ctx, payload.now, spineX, element.centre, width)
      } else {
        this.drawTimelineEntry(
          ctx, element.item, covers.get(element.item.coverUrl) ?? null,
          spineX, element.centre - L.rowHeight / 2, night, payload.now,
        )
      }
    }

    this.drawFooter(ctx, payload, width, height)
    return canvas
  }

  /**
   * 时间轴上的「现在」分界线。
   *
   * 圆点位于主轴（`x = spineX`），虚线由圆点右侧引至内容区右缘（即卡片右缘）。
   * 时刻无底框，右对齐于主轴左侧，与各条目时刻同列同右边界。
   */
  private drawNowMarker(
    ctx: SKRSContext2D,
    now: number,
    spineX: number,
    centreY: number,
    width: number,
  ): void {
    const L = IMAGE_LAYOUT

    // 圆点带白色描边，覆盖主轴后仍可辨识为同一轴上的节点
    ctx.beginPath()
    ctx.arc(spineX, centreY, L.timelineDot + 1, 0, Math.PI * 2)
    ctx.fillStyle = THEME.accent
    ctx.fill()
    ctx.lineWidth = 2.5
    ctx.strokeStyle = THEME.surface
    ctx.stroke()

    // 虚线：圆点右侧至内容区右缘（即卡片右缘）
    ctx.save()
    ctx.setLineDash([4, 4])
    ctx.lineWidth = 1.5
    ctx.strokeStyle = THEME.accent
    ctx.beginPath()
    ctx.moveTo(spineX + 12, centreY)
    ctx.lineTo(width - L.padding, centreY)
    ctx.stroke()
    ctx.restore()

    // 时刻：与条目时刻同右边界（贴主轴左侧），不加底框
    ctx.font = font(FONT_SIZE.cardTime, true)
    ctx.fillStyle = THEME.accent
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    const label = this.messages.nowLabel(formatClock(now, this.config.timeZone))
    const right = spineX - L.timelineTimeGap
    ctx.fillText(label, right, centreY, right - 8)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
  }

  /** 时间轴日期节点：圆点 + 日期 + 条目数。`centreY` 由调用方给定，保证落在主轴上 */
  private drawTimelineDayHeader(
    ctx: SKRSContext2D,
    group: DigestGroup,
    spineX: number,
    centreY: number,
    width: number,
  ): void {
    const L = IMAGE_LAYOUT

    ctx.beginPath()
    ctx.arc(spineX, centreY, L.timelineDot + 2, 0, Math.PI * 2)
    ctx.fillStyle = THEME.accent
    ctx.fill()
    ctx.lineWidth = 2.5
    ctx.strokeStyle = THEME.surface
    ctx.stroke()

    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = font(FONT_SIZE.dayHeader, true)
    ctx.fillStyle = THEME.title
    ctx.fillText(fitText(ctx, group.label, width - 90), spineX + L.mediaGap + 6, centreY)

    ctx.font = font(FONT_SIZE.cardMeta)
    ctx.fillStyle = THEME.muted
    ctx.textAlign = 'right'
    ctx.fillText(`${group.items.length}${this.messages.countUnit}`, spineX + width, centreY)
    ctx.textAlign = 'left'
  }

  /** 已过预定时间的条目仅弱化时刻和圆点。 */
  private drawTimelineEntry(
    ctx: SKRSContext2D,
    item: DigestItem,
    cover: Canvas | null,
    spineX: number,
    y: number,
    night: boolean,
    now: number,
  ): void {
    const L = IMAGE_LAYOUT
    const centreY = y + L.rowHeight / 2
    const cardLeft = spineX + L.timelineTimeGap + L.timelineCardGap
    const cardWidth = L.rowCardWidth

    drawCard(ctx, cardLeft, y, cardWidth, L.rowHeight, L.rowRadius, { shadow: true })

    // 时刻：贴在轨道左侧右对齐，与卡片中线对齐
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    ctx.font = font(FONT_SIZE.cardTime, true)
    const until = item.atMs - now
    ctx.fillStyle = until <= 0 ? THEME.pastTime : THEME.accent
    drawClock(ctx, airingLabel(item, this.messages, this.displayTime(item, night)), spineX - L.timelineTimeGap, centreY)

    ctx.beginPath()
    ctx.arc(spineX, centreY, L.timelineDot, 0, Math.PI * 2)
    ctx.fill()

    const inner = cardWidth - L.rowPadding * 2
    const mediaHeight = L.mediaHeight
    const mediaWidth = Math.round(mediaHeight * L.seasonCoverRatio)
    const coverTop = y + (L.rowHeight - mediaHeight) / 2

    if (this.config.output.showCover) {
      if (cover) drawContainImage(ctx, cover, cardLeft + L.rowPadding, coverTop, mediaWidth, mediaHeight, { radius: L.mediaRadius })
      else drawCoverPlaceholder(ctx, item.name, cardLeft + L.rowPadding, coverTop, mediaWidth, mediaHeight, L.mediaRadius)
    }

    const textX = this.config.output.showCover ? cardLeft + L.rowPadding + mediaWidth + L.mediaGap : cardLeft + L.rowPadding
    const textRight = cardLeft + L.rowPadding + inner
    this.drawRowCardText(ctx, item, textX, y + L.rowPadding, textRight - textX, '', until)
  }

  /**
   * 行卡片的标题与元信息。时间轴与列表排版共用。
   *
   * 短标题与元信息整体垂直居中，双语标题各占一行。
   */
  private drawRowCardText(
    ctx: SKRSContext2D,
    item: DigestItem,
    left: number,
    top: number,
    width: number,
    time = '',
    until = 0,
  ): void {
    const L = IMAGE_LAYOUT
    const titleRight = left + width
    const badgeWidth = item.subscribed ? this.measure(ctx, this.messages.subscribedBadge, FONT_SIZE.badge, true) + 14 : 0
    // 标记与标题首行对齐，第二行可用完整宽度
    const firstLineWidth = width - badgeWidth - (badgeWidth ? 8 : 0)
    const dual = Boolean(item.titleOriginal)

    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'

    // ── 标题 ──
    // 字体必须先设：`wrapText` 用当前 `ctx.font` 量宽度，否则会按上一段残留的字号折行
    ctx.font = font(FONT_SIZE.cardTitle, true)
    const titleLines = wrapText(ctx, item.name, width, dual ? 1 : L.cardTitleLines, firstLineWidth)
    const titleBlockHeight = (dual ? 2 : titleLines.length) * L.cardTitleLineHeight
    const blockHeight = titleBlockHeight + L.cardLineGap + 18
    top += Math.floor((L.rowHeight - 2 * L.rowPadding - blockHeight) / 2)
    ctx.fillStyle = THEME.title
    titleLines.forEach((line, index) => {
      drawTitle(ctx, line, left, top + index * L.cardTitleLineHeight)
    })

    if (item.subscribed) {
      drawPill(ctx, this.messages.subscribedBadge, titleRight - badgeWidth, top + 1, {
        font: font(FONT_SIZE.badge, true),
        color: THEME.badgeText,
        background: THEME.accentSoft,
        height: 20,
        paddingX: 7,
      })
    }

    // 双语时原名独占第二行，不与中文标题共用横向空间
    if (dual) {
      ctx.font = font(FONT_SIZE.cardMeta)
      ctx.fillStyle = THEME.muted
      ctx.fillText(fitText(ctx, item.titleOriginal, width), left, top + L.cardTitleLineHeight + 3)
    }

    // 元信息行：集数 → ID → 评分，依次排开，不加底框
    const metaTop = top + titleBlockHeight + L.cardLineGap
    const metaCentre = metaTop + 9
    let cursor = left
    let metaRight = titleRight
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'

    if (item.timeStatus !== 'pending' && until > 0 && until < 3600000) {
      ctx.font = font(FONT_SIZE.cardMeta, true)
      ctx.fillStyle = THEME.accent
      ctx.textAlign = 'right'
      const label = this.messages.startsIn(Math.ceil(until / 60000))
      ctx.fillText(label, titleRight, metaCentre)
      metaRight -= ctx.measureText(label).width + 8
      ctx.textAlign = 'left'
    }
    if (time) {
      ctx.font = font(FONT_SIZE.cardMeta, true)
      ctx.fillStyle = THEME.accent
      cursor += drawClock(ctx, fitText(ctx, time, width), left, metaCentre) + 8
    }
    const episode = this.episodeText(item)
    if (episode) {
      ctx.font = font(FONT_SIZE.cardMeta, true)
      ctx.fillStyle = THEME.accent
      const label = fitText(ctx, episode, metaRight - cursor)
      ctx.fillText(label, cursor, metaCentre)
      cursor += ctx.measureText(label).width + 8
    }
    const id = this.idText(item)
    if (id) {
      ctx.font = font(FONT_SIZE.cardMeta)
      ctx.fillStyle = THEME.muted
      const text = fitText(ctx, id, Math.max(0, metaRight - cursor))
      ctx.fillText(text, cursor, metaCentre)
      cursor += ctx.measureText(text).width + 8
    }
    const score = this.scoreText(item)
    if (score) {
      ctx.font = font(FONT_SIZE.cardMeta, true)
      ctx.fillStyle = THEME.score
      ctx.fillText(fitText(ctx, score, metaRight - cursor), cursor, metaCentre)
    }

    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
  }


  /** 量一段文字的像素宽度（用于给右侧元素让位） */
  private measure(ctx: SKRSContext2D, text: string, size: number, bold = false): number {
    const previous = ctx.font
    ctx.font = font(size, bold)
    const width = ctx.measureText(text).width
    ctx.font = previous
    return width
  }


  /**
   * 集数文本（`第 5 话`）。首播（第 1 话）也照常显示——新番开播是读者最关心的信息之一。
   * 只有两类不显示：一次性放送（`recurring === false`，没有「第几话」的概念）与集数未知（`episodeCount <= 0`）。
   */
  private episodeText(item: DigestItem): string {
    if (!item.recurring) return ''
    if (!item.episodeCount || item.episodeCount <= 0) return ''
    return this.messages.episodeUnit(item.episodeCount)
  }

  /** 时间轴上显示的时刻：深夜档把次日凌晨写成 24 小时制续写 */
  private displayTime(item: DigestItem, night: boolean): string {
    if (!night) return item.time
    const end = parseClock(this.config.schedule.nightRange[1]) ?? { hour: 6, minute: 0 }
    const endMinutes = end.hour * 60 + end.minute
    const hour = Number(item.time.slice(0, 2))
    const minutes = hour * 60 + Number(item.time.slice(3))
    if (minutes >= endMinutes) return item.time
    return `${String(hour + 24).padStart(2, '0')}:${item.time.slice(3)}`
  }

  // #endregion

  // #region 七日周历

  /** 七日周历：一张卡里并排七天，列间用竖直分隔线，一屏看完一周 */
  private async drawWeekGrid(payload: RenderPayload): Promise<Canvas> {
    const L = IMAGE_LAYOUT
    const groups = payload.groups.filter((group) => group.items.length > 0)
    const covers = await this.loadCovers(this.coverDrawOrder(groups) ?? groups.flatMap((group) => group.items), 'weekly')

    const columns = Math.max(1, groups.length)
    const width = L.weekWidth
    const contentWidth = width - L.padding * 2 - L.weekCardPadding * 2
    const columnWidth = Math.floor((contentWidth - L.weekColumnGap * (columns - 1)) / columns)
    const rows = Math.max(...groups.map((group) => group.items.length), 1)
    const cardTop = L.headerHeight
    const cardHeight = L.weekHeaderHeight + rows * L.weekRowHeight + (rows - 1) * L.weekRowGap + L.weekCardPadding
    const height = cardTop + cardHeight + L.footerHeight

    const { canvas, ctx } = this.createSurface(width, height)
    this.drawHeader(ctx, payload, width)
    drawCard(ctx, L.padding, cardTop, width - L.padding * 2, cardHeight, 18, { shadow: true })

    const left = L.padding + L.weekCardPadding
    groups.forEach((group, index) => {
      const x = left + index * (columnWidth + L.weekColumnGap)
      this.drawWeekDay(ctx, group, x, cardTop, columnWidth, covers)
      if (index > 0) {
        const dividerX = x - L.weekColumnGap / 2
        ctx.strokeStyle = THEME.divider
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(dividerX, cardTop + 18)
        ctx.lineTo(dividerX, cardTop + cardHeight - 18)
        ctx.stroke()
      }
    })

    this.drawFooter(ctx, payload, width, height)
    return canvas
  }

  /** 周历表的一个日期列：列头（日期 + 星期 + 条目数）与下面的条目 */
  private drawWeekDay(
    ctx: SKRSContext2D,
    group: DigestGroup,
    x: number,
    top: number,
    width: number,
    covers: Map<string, Canvas | null>,
  ): void {
    const L = IMAGE_LAYOUT
    const today = !!group.isToday
    const headerY = top + 27

    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = font(FONT_SIZE.cardTime, true)
    ctx.fillStyle = today ? THEME.accent : THEME.title
    const headline = this.dayHeadline(group)
    ctx.fillText(fitText(ctx, headline, width - 40), x, headerY)

    ctx.font = font(FONT_SIZE.itemMeta)
    ctx.fillStyle = THEME.muted
    ctx.textAlign = 'right'
    ctx.fillText(`${group.items.length}${this.messages.countUnit}`, x + width - 4, headerY)
    ctx.textAlign = 'left'

    ctx.strokeStyle = today ? THEME.accent : THEME.divider
    ctx.lineWidth = today ? 2 : 1
    ctx.beginPath()
    ctx.moveTo(x, headerY + 20)
    ctx.lineTo(x + width - 4, headerY + 20)
    ctx.stroke()

    const startY = top + L.weekHeaderHeight
    group.items.forEach((item, index) => {
      this.drawWeekEntry(
        ctx,
        item,
        covers.get(item.coverUrl) ?? null,
        x,
        startY + index * (L.weekRowHeight + L.weekRowGap),
        width,
      )
    })
  }

  /**
   * 周历表条目：底色块 + 小封面 + 三行文字。每格只有约 200px 宽（并排七天），因此
   * 文字行占满整行宽度不做右侧预留，第一行是时刻 +「已订阅」气泡，末行是 `ID:xxx`，且不显示评分。
   */
  private drawWeekEntry(
    ctx: SKRSContext2D,
    item: DigestItem,
    cover: Canvas | null,
    x: number,
    y: number,
    width: number,
  ): void {
    const L = IMAGE_LAYOUT
    const centreY = y + L.weekRowHeight / 2

    fillRoundRect(ctx, x, y, width, L.weekRowHeight, 10, THEME.background)

    const showCover = this.config.output.showCover
    const mediaHeight = L.weekMediaHeight
    const mediaWidth = Math.round(mediaHeight * L.seasonCoverRatio)
    const mediaX = x + 8
    if (showCover) {
      const mediaY = centreY - mediaHeight / 2
      if (cover) drawContainImage(ctx, cover, mediaX, mediaY, mediaWidth, mediaHeight, { radius: L.mediaRadius })
      else drawCoverPlaceholder(ctx, item.name, mediaX, mediaY, mediaWidth, mediaHeight, L.mediaRadius)
    }

    const textX = showCover ? mediaX + mediaWidth + 8 : x + 10
    const maxWidth = Math.max(30, x + width - 8 - textX)

    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'

    // 第一行：时刻与集数
    let cursor = textX
    ctx.font = font(FONT_SIZE.weekTime, true)
    ctx.fillStyle = THEME.accent
    const clockWidth = drawClock(ctx, airingLabel(item, this.messages), cursor, y + 18)
    const episode = this.episodeText(item)
    if (episode) {
      cursor += clockWidth + 8
      ctx.font = font(FONT_SIZE.weekTime)
      ctx.fillText(fitText(ctx, episode, Math.max(20, x + width - 8 - cursor)), cursor, y + 18)
    }
    // 第二行起：标题（最多两行）
    ctx.font = font(FONT_SIZE.weekTitle, true)
    ctx.fillStyle = THEME.title
    const lines = wrapText(ctx, item.name, maxWidth, L.weekTitleLines)
    let titleY = y + L.weekRowHeight / 2 - (lines.length - 1) * L.weekTitleLineHeight / 2
    for (let index = 0; index < L.weekTitleLines; index++) {
      if (lines[index]) drawTitle(ctx, lines[index], textX, titleY)
      titleY += L.weekTitleLineHeight
    }

    // 末行：条目 ID
    const id = this.idText(item)
    if (id) {
      ctx.font = font(FONT_SIZE.itemMeta)
      ctx.fillStyle = THEME.muted
      const reserved = item.subscribed
        ? this.measure(ctx, this.messages.subscribedBadge, FONT_SIZE.badge + (width < 200 ? 0 : 1), true) + 20
        : 0
      const available = maxWidth - reserved
      const idWidth = ctx.measureText(id).width
      if (idWidth > available) ctx.font = font(Math.max(9, Math.floor(FONT_SIZE.itemMeta * available / idWidth)))
      ctx.fillText(fitText(ctx, id, available), textX, y + L.weekRowHeight - 18)
    }

    // 气泡最后画，贴在**右下角**：顶部那条「时刻 + 集数」的窄行挤不下（会把集数挤掉），
    // 右下角既不挡文字，也不与封面争空间
    this.drawSubscribedBadge(ctx, item, x + width - 8, y + L.weekRowHeight - 8, width)
  }

  // #endregion

  // #region 卡片列表

  /** 卡片列表：逐条铺开的长图，条目多时折成两栏 */
  private async drawList(payload: RenderPayload): Promise<Canvas> {
    const L = IMAGE_LAYOUT
    const width = this.canvasWidth(payload)
    const total = payload.groups.reduce((sum, group) => sum + group.items.length, 0)
    const columns = total > IMAGE_LIST_TWO_COLUMN_AT ? 2 : 1
    const rows: { header: string; entries: DigestItem[] }[] = []
    let remaining = payload.kind === 'weekly' || payload.kind === 'season' ? total : IMAGE_MAX_CARDS
    // 每个日期独立起行，避免奇数条目的末行挤掉下一组标题。
    for (const group of payload.groups) {
      const items = group.items.slice(0, remaining)
      remaining -= items.length
      for (let i = 0; i < items.length; i += columns) {
        rows.push({ header: i === 0 ? group.label : '', entries: items.slice(i, i + columns) })
      }
    }
    const covers = await this.loadCovers(rows.flatMap(row => row.entries))

    const height = L.headerHeight
      + rows.reduce((sum, row) => sum + (row.header ? L.sectionHeaderHeight : 0) + L.rowHeight + L.cardGap, 0)
      + L.footerHeight
      + L.rowGap

    const { canvas, ctx } = this.createSurface(width, height)
    this.drawHeader(ctx, payload, width)

    const cardWidth = Math.floor((width - L.padding * 2 - L.cardColumnGap * (columns - 1)) / columns)
    let y = L.headerHeight + L.rowGap
    for (const row of rows) {
      if (row.header) {
        this.drawSectionHeader(ctx, row.header, y, width)
        y += L.sectionHeaderHeight
      }
      row.entries.forEach((item, index) => {
        const x = L.padding + index * (cardWidth + L.cardColumnGap)
        const time = payload.kind === 'season' ? this.premiereLabel(item) : airingLabel(item, this.messages)
        this.drawListCard(ctx, item, covers.get(item.coverUrl) ?? null, x, y, cardWidth, time)
      })
      y += L.rowHeight + L.cardGap
    }

    this.drawFooter(ctx, payload, width, height)
    return canvas
  }

  /** 列表排版的分组标题：左对齐标题 + 一条延伸到右边的细线 */
  private drawSectionHeader(ctx: SKRSContext2D, label: string, y: number, width: number): void {
    const L = IMAGE_LAYOUT
    const baseline = y + L.sectionHeaderHeight / 2 + 2
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = font(FONT_SIZE.sectionTitle, true)
    ctx.fillStyle = THEME.title
    const text = fitText(ctx, label, width - L.padding * 4)
    ctx.fillText(text, L.padding, baseline)

    ctx.strokeStyle = THEME.divider
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(L.padding + ctx.measureText(text).width + 12, baseline)
    ctx.lineTo(width - L.padding, baseline)
    ctx.stroke()
  }

  /** 列表卡片：与时间轴条目共用同一套两行排版 */
  private drawListCard(
    ctx: SKRSContext2D,
    item: DigestItem,
    cover: Canvas | null,
    x: number,
    y: number,
    width: number,
    time: string,
  ): void {
    const L = IMAGE_LAYOUT
    drawCard(ctx, x, y, width, L.rowHeight, L.rowRadius, { shadow: true })

    const inner = width - L.rowPadding * 2
    const mediaHeight = L.mediaHeight
    const mediaWidth = Math.round(mediaHeight * L.seasonCoverRatio)
    const coverTop = y + (L.rowHeight - mediaHeight) / 2

    if (this.config.output.showCover) {
      if (cover) drawContainImage(ctx, cover, x + L.rowPadding, coverTop, mediaWidth, mediaHeight, { radius: L.mediaRadius })
      else drawCoverPlaceholder(ctx, item.name, x + L.rowPadding, coverTop, mediaWidth, mediaHeight, L.mediaRadius)
    }

    const textX = this.config.output.showCover ? x + L.rowPadding + mediaWidth + L.mediaGap : x + L.rowPadding
    const textRight = x + L.rowPadding + inner
    this.drawRowCardText(ctx, item, textX, y + L.rowPadding, textRight - textX, time)
  }

  // #endregion

  // #region 本季封面网格

  /**
   * 本季封面网格：每行 10 部。卡片高度固定，标题固定占两行、评分与首播都放在固定位置，
   * 因此整片网格横向与纵向都对齐。
   */
  private async drawSeason(payload: RenderPayload): Promise<Canvas> {
    const L = IMAGE_LAYOUT
    const items = payload.groups.flatMap((group) => group.items)
    const covers = await this.loadCovers(items, 'season')

    const columns = L.seasonColumns
    const width = L.seasonWidth
    const cardWidth = Math.floor(
      (width - L.padding * 2 - L.seasonColumnGap * (columns - 1)) / columns,
    )
    const rows = Math.ceil(items.length / columns)
    const cardHeight = L.seasonCardHeight
    const gridHeight = rows > 0 ? rows * cardHeight + (rows - 1) * L.seasonRowGap : 0
    const height = L.headerHeight + gridHeight + L.footerHeight + L.rowGap

    const { canvas, ctx } = this.createSurface(width, height)
    this.drawHeader(ctx, payload, width)

    items.forEach((item, index) => {
      const column = index % columns
      const row = Math.floor(index / columns)
      const x = L.padding + column * (cardWidth + L.seasonColumnGap)
      const y = L.headerHeight + row * (cardHeight + L.seasonRowGap)
      this.drawSeasonCard(ctx, item, covers.get(item.coverUrl) ?? null, x, y, cardWidth, cardHeight)
    })

    this.drawFooter(ctx, payload, width, height)
    return canvas
  }

  /** 日期和时刻分开兜底，避免日期过长时把首播时刻截掉。 */
  private premiereLabel(item: DigestItem): string {
    const label = item.airLabel?.trim() || this.formatDateLabel(item.date)
    if (item.timeStatus === 'pending' || /\d{1,2}:\d{2}/.test(label)) return airingLabel(item, this.messages, label)
    const time = item.time?.trim() || (Number.isFinite(item.atMs) && item.atMs > 0
      ? formatClock(item.atMs, this.config.timeZone) : '')
    return airingLabel(item, this.messages, [label, time].filter(Boolean).join(' '))
  }

  private drawSeasonCard(
    ctx: SKRSContext2D,
    item: DigestItem,
    cover: Canvas | null,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void {
    const L = IMAGE_LAYOUT
    drawCard(ctx, x, y, width, height, L.rowRadius, { shadow: true })

    const inner = L.seasonPadding
    const coverWidth = width - inner * 2
    const coverHeight = Math.round(coverWidth / L.seasonCoverRatio)
    // 封面在卡片内水平居中，标题与评分再与封面中线对齐
    const centreX = x + width / 2
    const coverX = centreX - coverWidth / 2
    const coverY = y + inner
    if (cover) {
      // 等比完整显示，不裁切原图
      drawContainImage(ctx, cover, coverX, coverY, coverWidth, coverHeight, { radius: 6 })
    } else {
      drawCoverPlaceholder(ctx, item.name, coverX, coverY, coverWidth, coverHeight, 6)
    }

    this.drawSubscribedBadge(ctx, item, coverX + coverWidth - 5, coverY + coverHeight - 5, width)

    const textWidth = coverWidth
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    // 标题固定两行占位，长短标题的后续行因此落在同一基线上
    ctx.font = font(FONT_SIZE.gridTitle, true)
    ctx.fillStyle = THEME.title
    const lines = wrapText(ctx, item.name, textWidth, L.seasonTitleLines)
    const titleTop = coverY + coverHeight + 5
    const offset = (L.seasonTitleLines - lines.length) * L.seasonTitleLineHeight / 2
    lines.forEach((line, index) => {
      drawTitle(ctx, line, centreX, titleTop + offset + (index + 0.5) * L.seasonTitleLineHeight)
    })
    let cursor = titleTop + L.seasonTitleLines * L.seasonTitleLineHeight + 2

    // 首播时间：概览里读者最关心「什么时候开播」，用强调色
    const premiere = this.premiereLabel(item)
    if (premiere) {
      ctx.font = font(FONT_SIZE.gridMeta)
      ctx.fillStyle = THEME.accent
      const compact = [this.formatDateLabel(item.date), premiere.match(/\d{1,2}:\d{2}/)?.[0]].filter(Boolean).join(' ')
      const label = ctx.measureText(premiere).width > textWidth && compact
        ? airingLabel(item, this.messages, compact) : premiere
      drawClock(ctx, label, centreX, cursor + L.gridMetaLineHeight / 2)
    }
    cursor += L.gridMetaLineHeight

    // Bangumi 条目 ID：与 `anime.sub <ID>` 的参数写法一致
    const id = this.idText(item)
    if (id) {
      ctx.font = font(FONT_SIZE.gridMeta)
      ctx.fillStyle = THEME.muted
      ctx.fillText(id, centreX, cursor + L.gridMetaLineHeight / 2)
    }
    cursor += L.gridMetaLineHeight

    // 评分始终居中。订阅标记已放在封面内，不参与文字排版。
    const score = this.scoreText(item)
    const baseline = cursor + L.gridMetaLineHeight / 2
    const showScore = this.config.output.showScore
    if (showScore) {
      ctx.textAlign = 'center'
      ctx.fillStyle = score ? THEME.score : THEME.muted
      ctx.font = font(score ? FONT_SIZE.gridMeta + 1 : FONT_SIZE.gridMeta, !!score)
      ctx.fillText(score || this.messages.unrated, centreX, baseline)
    }
    ctx.textAlign = 'left'
  }

  // #endregion

  // #region 页眉与页脚

  /**
   * 页眉：所有版面共用。左侧强调条 + 标题 + 副标题，右上角是统计行与时区，底部一条分隔线。
   * 窄版面（单日时间轴与列表）右上角放不下两行，就把统计行挪到副标题后面、时区单独占第三行。
   * **数据来源只在页脚出现一次**，这里只写时区。
   */
  private drawHeader(ctx: SKRSContext2D, payload: RenderPayload, width: number): void {
    const L = IMAGE_LAYOUT
    const left = L.padding
    const top = 22
    const narrow = width < 1200
    const textLeft = left + 20

    fillRoundRect(ctx, left, top + 2, 6, 34, 3, THEME.accent)

    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = THEME.title
    ctx.font = font(FONT_SIZE.title, true)
    const titleWidth = width - textLeft - L.padding - (narrow ? 0 : 544)
    ctx.fillText(fitText(ctx, payload.header, titleWidth), textLeft, top + 19)

    // 标题本身通常已经带了日期，副标题只在季表这类需要补充区间的版面才出现
    const subtitle = payload.rangeLabel || payload.seasonLabel || ''
    ctx.fillStyle = THEME.body
    ctx.font = font(FONT_SIZE.subtitle)
    const subtitleWidth = narrow ? width - textLeft - L.padding : 640
    if (subtitle) ctx.fillText(fitText(ctx, subtitle, subtitleWidth), textLeft, top + 48)

    const notice = this.timeZoneNotice()
    if (narrow) {
      ctx.fillStyle = THEME.muted
      ctx.font = font(FONT_SIZE.itemMeta)
      const line = payload.summary ? `${payload.summary} · ${notice}` : notice
      ctx.fillText(fitText(ctx, line, width - textLeft - L.padding), textLeft, top + (subtitle ? 74 : 55))
    } else {
      ctx.textAlign = 'right'
      ctx.fillStyle = THEME.body
      ctx.font = font(FONT_SIZE.subtitle)
      ctx.fillText(fitText(ctx, payload.summary, 520), width - left, top + 18)
      ctx.fillStyle = THEME.muted
      ctx.font = font(FONT_SIZE.itemMeta)
      ctx.fillText(fitText(ctx, notice, 520), width - left, top + 44)
      ctx.textAlign = 'left'
    }

    ctx.strokeStyle = THEME.divider
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(left, L.headerHeight - 10)
    ctx.lineTo(width - left, L.headerHeight - 10)
    ctx.stroke()
  }

  private drawFooter(ctx: SKRSContext2D, payload: RenderPayload, width: number, height: number): void {
    const L = IMAGE_LAYOUT
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = THEME.muted
    ctx.font = font(FONT_SIZE.footer)
    const y = height - L.footerHeight / 2 - 4
    const stamp = this.messages.generatedAt(formatMoment(Date.now(), this.config.timeZone, this.messages.weekdayNames))
    const available = width - L.padding * 2 - ctx.measureText(stamp).width - 16
    ctx.fillText(fitText(ctx, payload.footer, available), L.padding, y)
    ctx.textAlign = 'right'
    ctx.fillText(stamp, width - L.padding, y)
  }

  /**
   * 页眉右上角的一行小字：标明时刻所用的时区。bangumi-data 的周期时刻是 UTC，
   * 写明时区可避免读者把时刻误读成日本时间；数据来源由页脚统一给出，这里不再重复。
   */
  private timeZoneNotice(): string {
    const hours = getTimeZoneOffsetMs(Date.now(), this.config.timeZone) / 3600000
    const offset = hours >= 0 ? `+${hours}` : `${hours}`
    return `时刻为 ${this.config.timeZone} (UTC${offset})`
  }

  /**
   * 周历表要按列分配封面额度：设了 `coverLimit` 时若直接按顺序截断，前两天的额度就会用光、
   * 后面几天的封面整片缺失，因此按列均分。返回 `null` 表示**不限制**。
   */
  private coverDrawOrder(groups: DigestGroup[]): DigestItem[] | null {
    if (!this.config.output.showCover) return []
    const limit = this.config.render.coverLimit
    const all = groups.flatMap((group) => group.items).filter((item) => !!item.coverUrl)
    if (limit <= 0) return null
    if (groups.length <= 1) return all
    const perColumn = Math.max(1, Math.floor(limit / groups.length))
    const ordered: DigestItem[] = []
    for (const group of groups) {
      ordered.push(...group.items.filter((item) => !!item.coverUrl).slice(0, perColumn))
    }
    return ordered
  }

  /** 周历表列头的日期，例如 `9/23 周三` */
  private dayHeadline(group: DigestGroup): string {
    const date = group.date ? this.formatDateLabel(group.date) : ''
    const day = group.weekday ?? new Date(group.date ?? '').getUTCDay()
    const weekday = this.messages.weekdayNames[day] ?? ''
    return [date, weekday].filter(Boolean).join(' ') || group.label
  }

  /** 把 `YYYY-MM-DD` 格式化为 `M/D` */
  private formatDateLabel(date: string | undefined): string {
    if (!date) return ''
    const parts = date.split('-')
    if (parts.length < 3) return ''
    return `${Number(parts[1])}/${Number(parts[2])}`
  }

  // #endregion
}
