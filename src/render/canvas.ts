import { IMAGE_THEME } from '../constants'
import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { font } from './fonts'

/** 主题别名，渲染层统一用 `theme.xxx` 取色 */
export const THEME = IMAGE_THEME

/** 圆角矩形路径 */
export function roundRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, Math.max(0, Math.min(radius, Math.min(width, height) / 2)))
}

/** 填充圆角矩形 */
export function fillRoundRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  color: string,
): void {
  ctx.fillStyle = color
  roundRect(ctx, x, y, width, height, radius)
  ctx.fill()
}

/** 描边圆角矩形 */
export function strokeRoundRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  color: string,
  lineWidth = 1,
): void {
  ctx.strokeStyle = color
  ctx.lineWidth = lineWidth
  roundRect(ctx, x, y, width, height, radius)
  ctx.stroke()
}

// 同倍率、圆角和底色共用一张小底图。保留四角，直边只沿长度拉伸，避免整张周表做模糊。
const shadowTiles = new Map<string, Canvas>()

function drawShadowCard(ctx: SKRSContext2D, x: number, y: number, width: number, height: number, radius: number, color: string) {
  const scale = ctx.getTransform().a
  const pad = 24
  const corner = Math.ceil(radius * scale) + pad
  const side = (corner + pad) * 2 + 4
  const key = [scale, radius, color].join('|')
  let tile = shadowTiles.get(key)
  if (!tile) {
    tile = createCanvas(side, side)
    const brush = tile.getContext('2d')
    brush.shadowColor = THEME.shadow
    brush.shadowBlur = 9
    brush.shadowOffsetY = 2
    fillRoundRect(brush, pad, pad, side - pad * 2, side - pad * 2, radius * scale, color)
    if (shadowTiles.size >= 16) shadowTiles.delete(shadowTiles.keys().next().value!)
    shadowTiles.set(key, tile)
  }
  // 使用整数物理像素，避免 2.5 倍等非整数倍率下拼接处露出细缝。
  const left = Math.round(x * scale)
  const top = Math.round(y * scale)
  const right = Math.round((x + width) * scale)
  const bottom = Math.round((y + height) * scale)
  const src = [0, corner + pad, side - corner - pad, side]
  const dx = [left - pad, left + corner, right - corner, right + pad]
  const dy = [top - pad, top + corner, bottom - corner, bottom + pad]
  ctx.save()
  ctx.resetTransform()
  ctx.imageSmoothingEnabled = false
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 3; i++) {
      ctx.drawImage(tile, src[i], src[j], src[i + 1] - src[i], src[j + 1] - src[j],
        dx[i], dy[j], dx[i + 1] - dx[i], dy[j + 1] - dy[j])
    }
  }
  ctx.restore()
}

/** 白色卡片：底色 + 细边框，可选一层柔和投影 */
export function drawCard(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  options: { background?: string; border?: string; shadow?: boolean } = {},
): void {
  if (options.shadow && Math.min(width, height) > 2 * radius + 50) {
    drawShadowCard(ctx, x, y, width, height, radius, options.background ?? THEME.surface)
  } else if (options.shadow) {
    ctx.save()
    ctx.shadowColor = THEME.shadow
    ctx.shadowBlur = 9
    ctx.shadowOffsetY = 2
    fillRoundRect(ctx, x, y, width, height, radius, options.background ?? THEME.surface)
    ctx.restore()
  } else {
    fillRoundRect(ctx, x, y, width, height, radius, options.background ?? THEME.surface)
  }
  if (options.border !== 'none') {
    strokeRoundRect(ctx, x + 0.5, y + 0.5, width - 1, height - 1, radius, options.border ?? THEME.cardBorder)
  }
}

/** 绘制一个胶囊标签 */
export function drawPill(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  options: { font: string; color: string; background?: string; paddingX?: number; height?: number },
): number {
  const paddingX = options.paddingX ?? 8
  // drawPill 会改 font / fillStyle / textAlign / textBaseline，不 save/restore 会让后续文字整体偏移
  ctx.save()
  ctx.font = options.font
  const width = ctx.measureText(text).width + paddingX * 2
  const height = options.height ?? 18
  if (options.background) {
    fillRoundRect(ctx, x, y, width, height, height / 2, options.background)
  }
  ctx.fillStyle = options.color
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x + paddingX, y + height / 2 + 0.5)
  ctx.restore()
  return width
}

/** 只给作品标题加一层细描边，沿用已有字形和字宽。 */
export function drawTitle(ctx: SKRSContext2D, text: string, x: number, y: number): void {
  ctx.save()
  ctx.strokeStyle = ctx.fillStyle
  ctx.lineJoin = 'round'
  ctx.lineWidth = 0.3
  ctx.strokeText(text, x, y)
  ctx.fillText(text, x, y)
  ctx.restore()
}

const digitWidths = new WeakMap<SKRSContext2D, Map<string, number>>()

/** 保留用户字体，按相同的数字格绘制时刻。返回实际占宽。 */
export function drawClock(ctx: SKRSContext2D, text: string, x: number, y: number): number {
  const widths = digitWidths.get(ctx) ?? new Map<string, number>()
  if (!widths.has(ctx.font)) {
    widths.set(ctx.font, Math.max(...Array.from('0123456789', char => ctx.measureText(char).width)))
    digitWidths.set(ctx, widths)
  }
  const digit = widths.get(ctx.font)!
  const chars = Array.from(text)
  const cells = chars.map(char => /\d/.test(char) ? digit : ctx.measureText(char).width)
  const width = cells.reduce((sum, size) => sum + size, 0)
  const align = ctx.textAlign
  let left = align === 'right' ? x - width : align === 'center' ? x - width / 2 : x
  ctx.textAlign = 'center'
  chars.forEach((char, i) => {
    ctx.fillText(char, left + cells[i] / 2, y)
    left += cells[i]
  })
  ctx.textAlign = align
  return width
}

/** 按像素宽度截断文本，超出补省略号（二分查找，O(log n) 次测量） */
export function fitText(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (!text) return ''
  if (maxWidth <= 0) return ''
  if (ctx.measureText(text).width <= maxWidth) return text

  let low = 0
  const chars = Array.from(text)
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (ctx.measureText(`${chars.slice(0, mid).join('')}…`).width <= maxWidth) low = mid
    else high = mid - 1
  }
  return low > 0 ? `${chars.slice(0, low).join('')}…` : ''
}

const closing = /^[，。？！、；：）》」』】…,.!?;:)\]]/u
const opening = /[（《「『【(\[]$/u
const titleToken = /第\s*[零〇一二三四五六七八九十百\d]+\s*[季期部篇]|Season\s+\d+|[A-Za-z]+(?:['’-][A-Za-z]+)*/gi

/** 在当前行放得下的范围内回退，优先保证标点、单词和季度名称完整。 */
function breakLine(text: string, end: number, balance: boolean): number {
  const tokens = [...text.matchAll(titleToken)].filter(m => m.index < end)
  const chars = Array.from(text.slice(0, end))
  while (chars.length) {
    const rest = text.slice(end).trimStart()
    const inside = tokens.some(m => m.index < end && end < m.index + m[0].length)
    if (!inside && !closing.test(rest) && !opening.test(chars.join('').trimEnd())
      && (!balance || Array.from(rest.slice(0, 6)).length > 2)) return end
    end -= chars.pop()!.length
  }
  return 0
}

/** 首行为订阅标记让位，末行确实放不下时才截断。 */
export function wrapText(
  ctx: SKRSContext2D, text: string, width: number, maxLines: number, firstWidth = width, balance = false,
): string[] {
  let rest = text.trim().replace(/[\r\n]+/g, ' ')
  const lines: string[] = []
  while (rest && lines.length < maxLines) {
    const limit = lines.length ? width : firstWidth
    if (ctx.measureText(rest).width <= limit) {
      lines.push(rest)
      break
    }
    if (lines.length === maxLines - 1) {
      const clipped = fitText(ctx, rest, limit)
      if (!clipped) break
      const end = breakLine(rest, clipped.length - 1, false)
      lines.push(end ? rest.slice(0, end).trimEnd() + '…' : clipped)
      break
    }
    let line = ''
    for (const char of rest) {
      if (ctx.measureText(line + char).width > limit) break
      line += char
    }
    if (!line) break
    const end = breakLine(rest, line.length, balance) || line.length
    lines.push(rest.slice(0, end).trimEnd())
    rest = rest.slice(end).trimStart()
  }
  return lines
}

/** 简介按自然段排版，全文共用行数上限。 */
export function wrapSummary(ctx: SKRSContext2D, text: string, width: number, maxLines: number): string[] {
  const lines: string[] = []
  const paragraphs = text.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean)
  for (const paragraph of paragraphs) {
    const rows = wrapText(ctx, paragraph, width, maxLines + 1 - lines.length, width, true)
    lines.push(...rows)
    if (lines.length > maxLines) {
      lines.length = maxLines
      const last = lines[maxLines - 1] + '…'
      lines[maxLines - 1] = fitText(ctx, last, width)
      break
    }
  }
  return lines
}

/** 判断一个字符是否属于中日韩文字，用于挑选首字占位块的字体大小 */
export function isCjk(value: string): boolean {
  return /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(value)
}

/** 取作品名首字，作为没有封面时的占位符号 */
export function initialOf(name: string): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return '?'
  // 跳过书名号与引号，直接取第一个有意义的字符
  const meaningful = trimmed.replace(/^[《「『【(\[]+/, '')
  return Array.from(meaningful || trimmed)[0]
}

/** 无封面时的占位块：浅色底 + 首字，比直接留白整齐 */
export function drawCoverPlaceholder(
  ctx: SKRSContext2D,
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  radius = 6,
): void {
  fillRoundRect(ctx, x, y, width, height, radius, THEME.badge)
  strokeRoundRect(ctx, x + 0.5, y + 0.5, width - 1, height - 1, radius, THEME.coverBorder)
  const initial = initialOf(name)
  const size = Math.round(Math.min(width, height) * (isCjk(initial) ? 0.46 : 0.54))
  ctx.fillStyle = THEME.accent
  ctx.font = font(Math.max(12, size), true)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(initial.toUpperCase(), x + width / 2, y + height / 2 + 1)
  ctx.textAlign = 'left'
}

/**
 * 按原始比例把封面完整装进给定区域（contain）：等比缩放后居中，空出的部分留浅色底。
 * 缩略图比例与原图不一致，用 cover 裁切会切掉标题或人脸。返回实际绘制的尺寸。
 */
export function drawContainImage(
  ctx: SKRSContext2D,
  image: { width: number; height: number },
  x: number,
  y: number,
  width: number,
  height: number,
  options: { radius?: number; background?: string; border?: boolean; shadow?: boolean } = {},
): void {
  const radius = options.radius ?? 6
  // 投影画在底衬上（而不是裁切后的图片上），否则圆角外的阴影会被裁掉
  if (options.shadow) {
    ctx.save()
    ctx.shadowColor = THEME.coverShadow
    ctx.shadowBlur = 8
    ctx.shadowOffsetY = 2
    fillRoundRect(ctx, x, y, width, height, radius, options.background ?? THEME.badge)
    ctx.restore()
  } else {
    fillRoundRect(ctx, x, y, width, height, radius, options.background ?? THEME.badge)
  }
  if (!image.width || !image.height) return

  const scale = Math.min(width / image.width, height / image.height)
  const drawWidth = Math.max(1, Math.floor(image.width * scale))
  const drawHeight = Math.max(1, Math.floor(image.height * scale))
  const offsetX = x + Math.floor((width - drawWidth) / 2)
  const offsetY = y + Math.floor((height - drawHeight) / 2)

  ctx.save()
  roundRect(ctx, x, y, width, height, radius)
  ctx.clip()
  // 封面源图常有 2000~4000px，而这里只画到几十像素，压缩比可达 40 倍。
  // 插值的 `imageSmoothingQuality` 默认是 `'low'`，在这种比例的密集画面上会明显锯齿，
  // 必须显式提到 `'high'`（`imageSmoothingEnabled` 默认已为 true）。
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image as never, offsetX, offsetY, drawWidth, drawHeight)
  ctx.restore()
  if (options.border !== false) {
    strokeRoundRect(ctx, x + 0.5, y + 0.5, width - 1, height - 1, radius, THEME.coverBorder)
  }
}
