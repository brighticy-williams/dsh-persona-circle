// dsh-persona-circle — 让不同对话框（会话）互相通讯。
//
// 设计要点：
//  * 所有状态都是工作区之外的一份 JSON 文件（DSH_HOME/storages/persona-circle），
//    因此同一个 DSH home 下的任意进程/窗口都能看到同一份通讯录与信箱。
//  * 投递走 sessionController.prompt()：对冷会话会自动 resume，对活会话会以
//    「一条用户消息」的形式排队并唤醒对方，人类在对方对话里也能看到全过程。
//  * 本插件不 import 任何 @deepseek-ai/* 包，工具以纯对象注册，尽量降低安装期
//    间模块解析失败的风险；一切注册都容错，绝不打断宿主启动。
import { CONFIG, storageRoot } from './lib/config.js'
import { Store } from './lib/store.js'
import { ensureCard } from './lib/core.js'
import { broadcastCapabilityChanges, refreshLiveCards } from './lib/capabilities.js'
import { reconcileLooseSessions } from './lib/workspace.js'
import { installApprovals } from './lib/approval.js'
import { buildTools } from './lib/tools.js'
import { buildCircleCommand } from './lib/command.js'
import { STATUS_PATH, createStatusResource } from './lib/status.js'
import { SECTION_NAME, sectionText } from './lib/prompt.js'

export const name = 'dsh-persona-circle'

export const inject = ['tools']

function log(ctx, level, message) {
  try {
    const logger = ctx && ctx.logger
    if (logger && typeof logger[level] === 'function') logger[level](message)
  } catch {
    /* logging must never throw */
  }
}

/** Run `callback(service)` once the Cordis service `serviceName` exists. */
function whenService(ctx, serviceName, callback, label) {
  const run = (service) => {
    try {
      callback(service)
    } catch (error) {
      log(ctx, 'warn', `[${label}] ${String((error && error.message) || error)}`)
    }
  }
  try {
    const service = ctx.get(serviceName)
    if (service) {
      run(service)
      return () => {}
    }
  } catch {
    /* fall through to polling */
  }
  let attempts = 0
  const timer = setInterval(() => {
    attempts += 1
    try {
      const service = ctx.get(serviceName)
      if (service) {
        clearInterval(timer)
        run(service)
        return
      }
    } catch {
      /* keep polling */
    }
    if (attempts > 300) clearInterval(timer)
  }, 200)
  if (typeof timer.unref === 'function') timer.unref()
  return () => clearInterval(timer)
}

export function apply(ctx, config = {}) {
  const store = new Store(storageRoot(config))
  try {
    store.ensure()
  } catch (error) {
    log(ctx, 'error', `[persona-circle] 无法创建存储目录 ${store.root}: ${String((error && error.message) || error)}`)
  }

  const runtime = { ctx, store }

  /* ------------------------------------------------------------- tools */
  for (const definition of buildTools(runtime)) {
    try {
      ctx.tools.register(definition)
    } catch (error) {
      log(ctx, 'error', `[persona-circle] 注册工具 ${definition.name} 失败: ${String((error && error.message) || error)}`)
    }
  }

  /* --------------------------------------------------- system prompt */
  const stopPrompt = whenService(
    ctx,
    'systemPrompt',
    (systemPrompt) => {
      systemPrompt.section({
        name: SECTION_NAME,
        // 排在其它会话上下文之后，保证"我是谁/和谁在通讯"靠后出现
        order: 130,
        text: sectionText(store)
      })
    },
    'persona-circle/systemPrompt'
  )

  /* ------------------------------------------------ /circle for the UI */
  const stopCommand = whenService(
    ctx,
    'commands',
    (commands) => {
      commands.register(buildCircleCommand(runtime))
    },
    'persona-circle/commands'
  )

  /* ------------------------- 面板轮询的静默状态通道（只读 HTTP，不写会话事件） */
  // 药丸每 5 秒问一次待审批/未读；走 slash 命令会在对话里留下 command flowItem（4px 间距）
  // 和 command/run + command/done 日志，空闲时等于每 5 秒把对话往上顶一次。这里改由
  // webServer 暴露同源只读路由；没有 webServer（纯 TUI/无 GUI）时静默跳过，客户端轮询失败即忽略。
  let disposeStatus = null
  const stopStatus = whenService(
    ctx,
    'webServer',
    (webServer) => {
      if (!webServer || typeof webServer.register !== 'function') return
      disposeStatus = webServer.register({
        kind: 'exact',
        path: STATUS_PATH,
        auth: 'required',
        resource: createStatusResource(store)
      })
    },
    'persona-circle/status-route'
  )

  /* ---------------------------------------- 审批转发：下级 → 上级链 → 根 */
  // 抢占 approval/request 的 answerer；没有上级的会话一律交回原生弹窗。
  installApprovals({ ctx, store, log })

  /* ------------------------------------------------------- lifecycle */
  try {
    ctx.on('agent/created', ({ agent } = {}) => {
      try {
        if (!agent || !agent.id) return
        const header = (agent.session && agent.session.header) || {}
        if (header.origin === 'subagent') return
        // fire-and-forget: never slow down session creation
        void ensureCard(ctx, store, agent).catch(() => {})
      } catch {
        /* ignore */
      }
    })
  } catch (error) {
    log(ctx, 'warn', `[persona-circle] 无法监听 agent/created: ${String((error && error.message) || error)}`)
  }

  /* ------------------------------------------ keep cards/personas fresh */
  // 人设由别的插件（dsh-persona-dafeiyu）管理，它的选择随时可能被用户改；
  // 提示词段落是同步渲染的、拿不到网络，所以这里定期把名片的人设刷一遍。
  // 能力（模式/模型/目录/标签/擅长）同样在这里同步，变化时被动通知对端。
  const stopRefresh = (() => {
    let ticking = false
    const tick = async () => {
      if (ticking) return
      ticking = true
      try {
        try {
          await refreshLiveCards(ctx, store)
          await broadcastCapabilityChanges(ctx, store)
        } catch {
          /* refresh is best effort */
        }
        try {
          // 补挂没有工作区归属的会话（否则 GUI 左侧栏里看不见它们）
          await reconcileLooseSessions(ctx, store)
        } catch {
          /* reconciliation is best effort */
        }
      } finally {
        ticking = false
      }
    }
    const timer = setInterval(() => void tick(), 30000)
    if (typeof timer.unref === 'function') timer.unref()
    const warm = setTimeout(() => void tick(), 3000)
    if (typeof warm.unref === 'function') warm.unref()
    return () => {
      clearInterval(timer)
      clearTimeout(warm)
    }
  })()

  try {
    ctx.effect(() => () => {
      stopPrompt()
      stopCommand()
      stopStatus()
      try {
        if (typeof disposeStatus === 'function') disposeStatus()
      } catch {
        /* route already gone */
      }
      disposeStatus = null
      stopRefresh()
    })
  } catch {
    /* effect is a nicety; the polling timer stops itself anyway */
  }

  log(ctx, 'info', `[persona-circle] 已加载，存储目录 ${store.root}（唤醒预算 ${CONFIG.maxWakesPerWindow} 次/${Math.round(CONFIG.windowMs / 60000)} 分钟）`)
}
