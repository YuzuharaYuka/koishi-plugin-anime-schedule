import { commandSettings } from './settings'
import { BackupCommands } from './backup'
import { registerModels, prepareStorage } from './services/storage'
import { Context, Logger } from 'koishi'
import { Config as ConfigSchema, normalizeConfig, type Config } from './config'
import { PLUGIN_NAME, getMessages } from './constants'
import type { Digest } from './types'
import { BangumiDataIndex } from './data/bangumi-data'
import { AiringStatusService } from './services/airing'
import { HttpClient } from './services/network'
import { DigestService } from './services/digest'
import { Dispatcher, DispatchGuard } from './services/dispatch'
import { Scheduler } from './services/scheduler'
import { Renderer, toRenderPayload } from './render/image'
import {
  commandNext,
  commandInfo,
  commandNight,
  commandOff,
  commandOn,
  commandPush,
  commandSearch,
  commandSeason,
  commandSubAdd,
  commandSubClear,
  commandSubList,
  commandSubRemove,
  commandStatus,
  commandToday,
  commandWeekly,
  type HandlerContext,
} from './handlers'
import { InfoService } from './services/info'
import { clamp, errorMessage, setupDebug } from './utils'
import { getTimeZoneOffsetMs, resolveTimeZone, today } from './utils/time'

/** 把时区偏移写成 `+8` / `-3` 这样的短文本，用于日志与图片页眉 */
function formatOffset(timeZone: string): string {
  const hours = getTimeZoneOffsetMs(Date.now(), timeZone) / 3600000
  return hours >= 0 ? `+${hours}` : `${hours}`
}

export const name = PLUGIN_NAME
export const inject = { required: ['database', 'http'] }
export { ConfigSchema as Config }

export const usage = `
群聊和私聊分别保存订阅与推送设置。发送 \`今日新番\` 查更新，发送 \`开启推送 每日\` 开启日表推送。

| 英文指令 | 中文别名 | 用法 |
| :--- | :--- | :--- |
| \`anime\` | 番剧 | 查看指令帮助（需启用 help） |
| \`anime.today\` | 今日新番 | 今日更新，\`-o 1\` 看明天 |
| \`anime.night\` | 深夜新番 | 今晚至次日清晨 |
| \`anime.week\` | 本周新番 | 今天起 7 天的排期 |
| \`anime.season\` | 本季新番 | 默认当季，可指定季度，如 \`26夏\` |
| \`anime.search\` | 番剧搜索 | 按标题搜索，如 \`番剧搜索 芙莉莲\` |
| \`anime.info\` | 番剧详情 | 按标题、ID 或搜索序号查看详情 |
| \`anime.sub\` | 番剧订阅 | 多个标题用逗号分隔，多个 ID 用空格分隔 |
| \`anime.list\` | 订阅列表 | 查看订阅和序号 |
| \`anime.next\` | 追番计划 | 查看订阅排期，默认 7 天 |
| \`anime.remove\` | 退订 | 按 ID 或列表序号退订 |
| \`anime.clear\` | 清空订阅 | 清空当前会话的订阅 |
| \`anime.on\` | 开启推送 | 可指定类型，默认开启全部 |
| \`anime.off\` | 关闭推送 | 可指定类型，默认关闭全部 |
| \`anime.time\` | 番剧推送时间 | 查看或修改时间，如 \`每日 09:30\` |
| \`anime.mode\` | 番剧推送模式 | 全部 / 订阅 / 默认 |
| \`anime.notify\` | 番剧提醒 | 查看或修改提醒，如 \`延期 开启\` |
| \`anime.push\` | 立即推送 | 指定类型，手动发送一次 |
| \`anime.status\` | 番剧状态 | 查看生效设置和今日记录 |
| \`anime.export\` | 番剧导出 | 导出订阅清单或 JSON 备份 |
| \`anime.import\` | 番剧导入 | 导入 ID 清单或 JSON 备份 |
| \`anime.confirm\` | 确认导入 | 在 60 秒内确认替换订阅或恢复设置 |
| \`anime.guide\` | 番剧帮助 | 查看常用指令示例 |
| \`anime.debug\` | 无 | 按 ID 诊断今日排期（权限等级 3） |

日表、深夜档、周表和季表加 \`-s\` 只看订阅。推送类型可填每日、深夜、每周或季度。

群内修改时间、模式、提醒及导入导出需群主、管理员或 Koishi 权限等级 3 及以上。
`

const logger = new Logger(PLUGIN_NAME)

export function apply(ctx: Context, rawConfig: Config) {
  const config = normalizeConfig({
    ...rawConfig,
    timeZone: resolveTimeZone(rawConfig.timeZone, 'Asia/Shanghai' as const),
  })

  registerModels(ctx)

  // 调试日志开关：打开后把 logger 级别提到 debug，各服务的 logger.debug 才会输出
  const restoreDebug = setupDebug(config.advanced.debug, logger)
  const range = rawConfig.schedule?.nightRange
  if (Array.isArray(range) && range.join() !== config.schedule.nightRange.join()) {
    logger.warn('[config] 深夜档应从下午或晚上开始，到次日上午结束。已使用默认范围 21:00–06:00')
  }

  // 出网客户端：Bangumi 接口与图床在国内无法直连，代理在这里统一生效
  const http = new HttpClient(ctx, logger, config.advanced.retries, config.advanced.requestTimeout * 1000)
  // bangumi-data 索引层：作品清单、中文译名、Bangumi 条目 ID 与周期时刻都来自这里
  const index = new BangumiDataIndex(ctx, logger, http)
  // AniList 播出状态：判断「这部番是否还在播」的权威依据
  const airing = new AiringStatusService(ctx, logger, http)
  const digest = new DigestService(ctx, config, logger, index, http, airing)
  const renderer = new Renderer(ctx, config, logger, http)
  const guard = new DispatchGuard(ctx, logger)
  // 单部作品详情：只服务 `anime.info` 的交互查询，不参与推送
  const infos = new InfoService(ctx, logger, http, digest.localizer, config.timeZone, getMessages(config.locale))

  // 立刻开始载入并与插件启动并行：指令与推送在构建前会 await 它，不会出现「索引还没好」的空窗
  const indexReady = index.ensure()
  const localizeReady = digest.localizer.load()
  const verdictReady = digest.verdicts.load()
  const airingReady = airing.ensure()
  // 免去「未处理的 Promise 拒绝」告警，真实错误在 ready 与构建路径里各自上报
  Promise.all([indexReady, localizeReady, verdictReady, airingReady]).catch(() => undefined)

  const dispatcher = new Dispatcher(
    ctx,
    config,
    logger,
    (payload: Digest) => renderer.render(toRenderPayload(payload, getMessages(config.locale))),
  )

  const warm = config.output.format === 'image' && config.output.showCover
    ? (payload: Digest) => renderer.warmCovers(payload) : undefined
  const scheduler = new Scheduler(ctx, config, logger, digest, dispatcher, guard, warm)
  let maintaining = false
  let lastCleanup = ''
  async function maintain() {
    if (maintaining) return
    maintaining = true
    try {
      // 正常写盘由各缓存自行防抖。定时保存只补偿此前写盘失败的脏数据。
      await Promise.all([digest.localizer.save(), digest.verdicts.save()])
      const date = today(config.timeZone)
      if (date !== lastCleanup) {
        await guard.cleanup()
        await digest.pruneFinishedSubscriptions()
        lastCleanup = date
      }
    } catch (error) {
      logger.warn('[lifecycle] 定期维护失败: %s', errorMessage(error))
    } finally {
      maintaining = false
    }
  }

  const deps: HandlerContext = { ctx, config, logger, digest, renderer, scheduler, info: infos }

  ctx.on('ready', async () => {
    try {
      await prepareStorage(ctx, logger)
      registerCommands(ctx, deps)
      renderer.init()
      await Promise.all([localizeReady, indexReady, verdictReady])

      ctx.setInterval(() => void maintain(), 10 * 60_000)

      const refreshHours = config.advanced.dataRefreshHours
      if (refreshHours > 0) {
        const refresh = () => {
          void index.refresh(refreshHours * 3600_000).catch((error) => {
            logger.warn('[index] bangumi-data 刷新失败:', error)
          })
        }
        // 启动后先检查一次；之后按配置间隔刷新，不阻塞指令与推送
        refresh()
        ctx.setInterval(refresh, refreshHours * 3600_000)
      }

      // 即使默认关闭播出变动提醒，个别群仍可独立启用。
      scheduler.start()

      logger.info(
        '[lifecycle] %s 已启用，时区 %s（UTC%s），输出 %s，本地化 %s，索引 %s',
        name,
        config.timeZone,
        formatOffset(config.timeZone),
        config.output.format === 'image' ? '图片' : '文本',
        config.localize.enabled ? '开' : '关',
        index.ready ? `${index.size} 部 (${index.source})` : '不可用',
      )
    } catch (error) {
      logger.error('[lifecycle] 插件初始化失败，指令或定时推送可能不可用', error)
    }
  })

  ctx.on('dispose', async () => {
    restoreDebug()
    scheduler.stop()
    await Promise.all([
      digest.localizer.save().catch((error) => {
        logger.debug('[lifecycle] 保存本地化缓存失败: %s', errorMessage(error))
      }),
      digest.verdicts.save().catch((error) => {
        logger.debug('[lifecycle] 保存判定缓存失败: %s', errorMessage(error))
      }),
      airing.save().catch((error) => {
        logger.debug('[lifecycle] 保存 AniList ID 映射失败: %s', errorMessage(error))
      }),
    ])
  })
}

function registerCommands(ctx: Context, deps: HandlerContext) {
  ctx.on('command/before-execute', ({ command, session }) => {
    if (command?.name === 'anime' || command?.name.startsWith('anime.')) {
      logger.debug('[command] %s  平台 %s', command.name, session?.platform)
    }
  })

  // 主指令不注册 action，由 Koishi 的帮助插件展示可用子指令。
  const cmd = ctx.command('anime', '番剧排期与订阅提醒')
    .alias('番剧', '新番')
    .usage('发送「今日新番」查看今日更新，发送「番剧帮助」查看常用示例。')

  cmd.subcommand('.today', '获取今日番剧更新表')
    .alias('今日新番', '今日番剧', '每日新番')
    .option('offset', '-o <value:number> 日期偏移，-1 为前一天、1 为后一天 (范围 -7 到 7)')
    .option('subscribed', '-s 仅显示本会话订阅的作品')
    .usage('按配置的时区计算「今日」，返回当日所有符合条件的播出。')
    .example('anime.today')
    .example('anime.today -o -1   # 查看前一天的更新表')
    .action(async ({ session, options }) => {
      if (!session) return
      await commandToday(deps, session, clamp(options?.offset ?? 0, -7, 7), options?.subscribed)
    })

  cmd.subcommand('.night', '获取今晚深夜档')
    .alias('深夜新番', '今晚新番', '深夜档')
    .option('subscribed', '-s 仅显示本会话订阅的作品')
    .usage('返回今晚深夜档范围内的场次，范围可在控制台调整；凌晨场次按实际播出时刻展示。')
    .example('anime.night')
    .action(async ({ session, options }) => {
      if (!session) return
      await commandNight(deps, session, options?.subscribed)
    })

  cmd.subcommand('.week', '获取本周番剧更新表')
    .alias('本周新番', '本周番剧', '一周新番')
    .option('subscribed', '-s 仅显示本会话订阅的作品')
    .usage('返回今天起 7 天内按日期分组的播出计划。')
    .example('anime.week')
    .action(async ({ session, options }) => {
      if (!session) return
      await commandWeekly(deps, session, options?.subscribed)
    })

  cmd.subcommand('.season [target:string]', '获取新番表（可指定季度）')
    .alias('本季新番', '本季番剧', '新番表')
    .option('offset', '-o <value:number> 相对偏移，-1 为上一季、1 为下一季')
    .option('subscribed', '-s 仅显示本会话订阅的作品')
    .usage('列出该季首播的 TV / WEB 动画。不带参数看当季；可指定季度 `2026-07`、`2026年7月`、'
      + '`26夏`，或用 `-o` 查相对偏移（-1 上一季、1 下一季）。')
    .example('anime.season')
    .example('anime.season 2026-07   # 2026 年 7 月新番')
    .example('anime.season 26夏      # 同样查 2026 年 7 月')
    .example('anime.season -o -1     # 上一季')
    .example('anime.season -o 1      # 下一季')
    .action(async ({ session, options }, target) => {
      if (!session) return
      // 必须 return：参数非法时 `commandSeason` 只返回错误文案而自己不发送，
      // 吞掉返回值就会表现成「机器人没反应」
      return commandSeason(deps, session, target, options?.offset, options?.subscribed)
    })

  cmd.subcommand('.search <keyword:text>', '搜索番剧作品')
    .alias('番剧搜索', '搜索新番', '番剧查找')
    .option('limit', '-l <value:number> 返回的结果数量 (1-50，默认 10)')
    .usage('先在本地 bangumi-data 索引里按标题检索（含中文译名）。结果中的序号或 ID 可直接用于 `anime.sub`。')
    .example('anime.search 転生したら剣でした')
    .example('anime.search 無職転生 -l 5')
    .action(async ({ session, options }, keyword) => {
      if (!session) return
      return commandSearch(deps, session, keyword ?? '', { limit: options?.limit })
    })

  cmd.subcommand('.debug <id:string>', '诊断今日排期', { authority: 3 })
    .action(async (_, id) => {
      if (!id || !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return '请输入有效的 Bangumi 条目 ID。'
      try {
        return await deps.digest.diagnoseDaily(Number(id))
      } catch (error) {
        logger.warn('[command] 排期诊断失败: %s', errorMessage(error))
        return '排期诊断失败，请查看插件日志。'
      }
    })

  cmd.subcommand('.info <target:string>', '查看番剧详情')
    .alias('番剧详情', '番剧信息', '详情')
    .usage('用 ID 或搜索序号查看单部详情。按标题搜索时，多部结果合并转发，数量上限见 output.infoKeywordLimit。')
    .example('anime.info 400602      # 按条目 ID 查，出单部详情')
    .example('anime.info 3           # 搜索结果第 3 条')
    .example('anime.info 芙莉莲       # 按关键词查，可返回多部作品')
    .action(async ({ session }, target) => {
      if (!session) return
      return commandInfo(deps, session, target ?? '')
    })

  cmd.subcommand('.sub <target:text>', '按标题、条目 ID 或搜索序号订阅番剧')
    .alias('番剧订阅', '订阅番剧', '订阅添加', '添加订阅')
    .usage('多个 ID 用空格或逗号分隔，多个标题用逗号分隔。单个数字优先匹配最近的搜索序号，bgm:ID 强制按 ID 订阅。')
    .example('番剧订阅 葬送的芙莉莲')
    .example('anime.sub 400602 425909')
    .example('anime.sub 400602   # 按 Bangumi 条目 ID 订阅')
    .example('anime.sub 1        # 订阅搜索结果中的第 1 项')
    .action(async ({ session }, target) => {
      if (!session) return
      return commandSubAdd(deps, session, target ?? '')
    })

  cmd.subcommand('.remove <target:string>', '取消订阅')
    .alias('取消订阅', '订阅取消', '退订')
    .usage('参数是 Bangumi 条目 ID，也可以是 `anime.list` 中的序号。')
    .example('anime.remove 400602')
    .example('anime.remove 1')
    .action(async ({ session }, target) => {
      if (!session) return
      return commandSubRemove(deps, session, target ?? '')
    })

  cmd.subcommand('.clear', '清空本会话的全部订阅')
    .alias('清空订阅', '订阅清空')
    .example('anime.clear')
    .action(async ({ session }) => {
      if (!session) return
      return commandSubClear(deps, session)
    })

  cmd.subcommand('.list', '查看本会话订阅的番剧')
    .alias('订阅列表', '番剧订阅列表', '追番列表')
    .example('anime.list')
    .action(async ({ session }) => {
      if (!session) return
      return commandSubList(deps, session)
    })

  cmd.subcommand('.next [days:number]', '查看订阅作品未来若干天的播出计划')
    .alias('追番计划', '订阅计划')
    .usage('天数取值范围 1-31，默认为 7。')
    .example('anime.next')
    .example('anime.next 14')
    .action(async ({ session }, days) => {
      if (!session) return
      return commandNext(deps, session, days ? String(days) : undefined)
    })

  cmd.subcommand('.on [kind:string]', '开启本会话的定时推送')
    .alias('开启推送', '开启新番推送')
    .usage('不填类型时同时开启每日、深夜档、本周与本季四种推送；类型支持 `daily` `night` `weekly` `season`。')
    .example('anime.on')
    .example('anime.on daily')
    .action(async ({ session }, kind) => {
      if (!session) return
      return commandOn(deps, session, kind)
    })

  cmd.subcommand('.off [kind:string]', '关闭本会话的定时推送')
    .alias('关闭推送', '关闭新番推送')
    .usage('不填类型时同时关闭四种推送；关闭后订阅作品的开播提醒仍然有效。')
    .example('anime.off weekly')
    .action(async ({ session }, kind) => {
      if (!session) return
      return commandOff(deps, session, kind)
    })

  for (const [action, alias] of [
    ['time', '番剧推送时间'], ['mode', '番剧推送模式'], ['notify', '番剧提醒'],
  ] as const) {
    cmd.subcommand(`.${action} [args:text]`, alias)
      .alias(alias)
      .userFields(['authority'])
      .action(({ session }, args) => session && commandSettings(deps, session, action, args))
  }

  const backup = new BackupCommands(deps)
  cmd.subcommand('.export', '导出当前会话的订阅')
    .alias('番剧导出')
    .userFields(['authority'])
    .option('json', '--json 导出 JSON 文件')
    .option('full', '--full 包含推送设置')
    .option('text', '--text 将 JSON 作为文本发送')
    .action(({ session, options }) => session && backup.export(session, options ?? {}))

  cmd.subcommand('.import [data:text]', '从 ID 清单或 JSON 导入订阅')
    .alias('番剧导入')
    .userFields(['authority'])
    .option('preview', '--preview 预览导入结果')
    .option('replace', '--replace 覆盖原订阅，需要确认')
    .option('settings', '--settings 恢复备份中的推送设置，需要确认')
    .usage('选项写在数据前，也可引用 JSON 附件。')
    .action(({ session, options }, data) => session && backup.import(session, data ?? '', options ?? {}))

  cmd.subcommand('.confirm', '确认当前会话的导入')
    .alias('确认导入')
    .userFields(['authority'])
    .action(({ session }) => session && backup.confirm(session))

  cmd.subcommand('.guide', '番剧指令速查')
    .alias('番剧帮助')
    .action(() => [
      '查询',
      '今日新番 / 深夜新番 / 本周新番 / 本季新番',
      '本周新番 -s  只看订阅',
      '番剧搜索 芙莉莲 / 番剧详情 1',
      '',
      '订阅',
      '番剧订阅 葬送的芙莉莲',
      '番剧订阅 400602 425909',
      '订阅列表 / 退订 1 / 追番计划',
      '番剧导出 / 番剧导入 400602,425909',
      '',
      '推送与提醒',
      '番剧状态 / 开启推送 每日 / 关闭推送 每日',
      '番剧推送时间 每周 周日 18:00',
      '番剧推送模式 订阅',
      '番剧提醒 延期 开启',
    ].join('\n'))

  cmd.subcommand('.status', '查看本会话的推送状态')
    .alias('推送状态', '新番状态', '番剧状态')
    .option('verbose', '-v 显示数据来源、渲染及刷新配置')
    .example('anime.status')
    .action(async ({ session, options }) => {
      if (!session) return
      return commandStatus(deps, session, options?.verbose)
    })

  cmd.subcommand('.push <kind:string>', '手动触发一次定时推送的内容')
    .alias('立即推送', '手动推送')
    .usage('类型支持 `daily` `night` `weekly` `season`，内容与定时推送完全一致。')
    .example('anime.push season')
    .action(async ({ session }, kind) => {
      if (!session) return
      return commandPush(deps, session, kind ?? '')
    })
}
