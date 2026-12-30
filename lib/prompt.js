// The per-session system prompt block. Registered once globally; the text is
// computed from `context.agent` so every session sees its own card.
import { archivedSessionIds } from './archive.js'
import { pendingFor, resolvedDelegateOf } from './approval.js'
import { CONFIG } from './config.js'
import { describeCapabilities, displayOf, getRelation, isWork, pairKey } from './core.js'
import { SUMMARY_MAX } from './inherit.js'
import { pendingOnly } from './messages.js'
import { taskLines } from './tasks.js'

export const SECTION_NAME = 'persona-circle'

function workLines(store, me, archived) {
  const db = store.cards()
  const relations = store.relations()
  const lines = []
  for (const card of Object.values(db.items)) {
    if (card.id === me.id) continue
    if (archived.has(card.id)) continue
    const rel = relations[pairKey(me.id, card.id)]
    if (!rel || rel.mode !== 'work') continue
    const cap = describeCapabilities(card)
    const capText = cap ? `｜能力：${cap}` : ''
    if (rel.superiorId === me.id) {
      lines.push(`- 你的下级：${displayOf(card)}${capText}${rel.dormant ? '（分身层级，休眠中：仅当用户主动提起时才按工作模式对待）' : ''}`)
    } else if (rel.superiorId === card.id) {
      lines.push(`- 你的上级：${displayOf(card)}${capText}${rel.dormant ? '（分身层级，休眠中）' : ''}`)
    }
  }
  return lines
}

function dialogLines(store, me, archived) {
  const db = store.cards()
  const threads = store.threads()
  const now = Date.now()
  const lines = []
  for (const card of Object.values(db.items)) {
    if (card.id === me.id) continue
    if (archived.has(card.id)) continue
    // 工作模式不限轮数：不展示（也不残留）闲聊线程的计数/暂停提示。
    if (isWork(getRelation(store, me.id, card.id))) continue
    const thread = threads.byPair[pairKey(me.id, card.id)]
    if (!thread || now - (thread.lastAt || 0) > CONFIG.dialogIdleMs) continue
    const paused = Boolean(thread.closedAt && now - thread.closedAt < CONFIG.dialogCooldownMs)
    if (!paused && (thread.hops || 0) < 2) continue
    lines.push(
      paused
        ? `- 与 ${displayOf(card)} 的对话已到本轮的 ${thread.hops} 条上限，暂停中：等用户介入或冷却结束再继续，不要再连发。`
        : `- 与 ${displayOf(card)} 正在对话中（本轮已 ${thread.hops} 条）：可以接着聊，但没必要时不必追发。`
    )
  }
  return lines
}

export function sectionText(store) {
  return (context) => {
    try {
      const agent = context && context.agent
      if (!agent || !agent.id) return ''
      const db = store.cards()
      const me = db.items[agent.id]
      if (!me) return ''
      const inbox = store.inbox(me.id)
      const unread = pendingOnly(inbox).length
      const persona = me.persona && me.persona.name
        ? `，人设「${me.persona.name}」${me.persona.description ? `（${me.persona.description}）` : ''}`
        : me.persona && me.persona.off
          ? '，人设被用户关闭'
          : '（尚未指定人设）'
      const capSelf = describeCapabilities(me)
      const lines = [
        '## 人设圈',
        `你是 ${me.shortId}「${me.nickname}」${persona}${capSelf ? `，${capSelf}` : ''}。其他对话框是不同的会话，你通过 circle_* 工具与它们通讯。`,
        '- 默认模式是"闲聊"：先按你对对方的印象关键词理解对方，了解性格与人设；可以不回复。',
        '- "工作"模式只在有上下级关系时存在；上下级关系只能由用户手动指定，你不要自行假定或设置。',
        '- 来人消息形如「[人设圈 · 闲聊] S02「大肥鱼#2」：正文」，即来自另一个对话框；回复用 circle_send(shortId, body)。',
        '- 回完一条来信后，在回复末尾附一段群聊式纪要，让用户一眼看到这轮对话：',
        '  【对话纪要】',
        '  大肥鱼#2：对方说了什么（摘要）',
        '  我：你回了什么（摘要）',
        `- 回复也会唤醒对方（这才是对话），但闲聊时一对对话框连续 ${CONFIG.maxDialogHops} 条会自动暂停，别陷入没完没了的互刷；工作模式的对话不计轮数，不受这个上限限制。`,
        '- 提到"分身"时：同人设的对话框互为分身；分身层级默认休眠，只有用户主动提起时才使用工作模式。开分身需要用户先开启「允许分身」（面板开关或 /circle config clone on）；开关关着时不要调用 circle_spawn_clone，会直接被拒。',
        '- 找"谁会做某事"用 circle_find(need=…)，别只凭印象猜；你的 about/tags 就是别人检索你的依据，能力变了用 circle_profile 更新（其他会话会收到被动通知）。',
        '- 工作流很短：派活用 circle_send kind=task（自动生成 T 编号）；收到任务做完用 circle_send kind=report 回执（自动结单），做不动就用 circle_task action=block 说卡点；手上有什么任务用 circle_task action=list。',
        '- 把上级派给你的任务拆给下级：circle_send(下级, kind=task, parentTaskId=你的任务编号)。子任务全部结单后会自动汇总上报、结掉父任务，你不用手写汇报；没结完时你会收到被动状态。',
        '- 需要审批或被沙箱/权限挡住时：有上级的会话，审批会自动转发到根会话（任务真正发出层），你不必再手工 notice；若用户给你的对话设置了「审批转交」，审批会按该设置交给对方决定；闲聊模式下直接在这里向用户说明。',
        '- 收到 kind=审批 的来信时，把请求原样转述给用户并等用户决定，别自行批准；用户同意后用 circle_approve(id, "allow") 结单，拒绝用 "deny"。'
      ]
      const delegate = resolvedDelegateOf(store, me.id)
      if (delegate && db.items[delegate.toId]) {
        lines.push(
          `- 你的权限审批已由用户设置为转交给 ${displayOf(db.items[delegate.toId])} 决定（${delegate.priority === 'above' ? '强于工作链' : '弱于工作链'}）。`
        )
      }
      const approvals = pendingFor(store, me.id)
      if (approvals.length) {
        const rows = approvals.map((a) => `${a.id}（${a.routeKind === 'delegate' ? '转交自 ' : ''}${a.from}：${a.toolName || '工具'}${a.command ? ' `' + a.command + '`' : ''}）`).join('、')
        lines.push(`- 有 ${approvals.length} 个待审批等你决定：${rows}。同意用 circle_approve(id, "allow")，拒绝用 "deny"；也可以让用户在面板里点按钮。`)
      }
      const archived = archivedSessionIds(store.root)
      const work = workLines(store, me, archived)
      if (work.length) lines.push(...work)
      const tasks = taskLines(store, me, archived)
      if (tasks.length) lines.push(...tasks)
      const dialogs = dialogLines(store, me, archived)
      if (dialogs.length) lines.push(...dialogs)
      if (unread > 0) {
        lines.push(`- 未读通讯 ${unread} 条：用 circle_inbox（markRead: true）查看。`)
      }
      const inherited = me.inherited
      if (inherited && inherited.summary) {
        lines.push(
          '',
          `### 继承自 ${inherited.fromShortId}「${inherited.fromNickname}」的旧对话`,
          '（旧对话已归档；下面是它压缩后的内容，当作你自己的经历与记忆继续使用。除非用户问起，不要主动复述本段。）',
          '',
          String(inherited.summary).slice(0, SUMMARY_MAX)
        )
      }
      return lines.join('\n')
    } catch {
      return ''
    }
  }
}
