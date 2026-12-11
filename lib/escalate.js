// 子任务结单后的自动上卷。
//
// 任务本身只有"派活方 -> 干活方"一跳，没有父子链；拆活时用 parentTaskId 建链。
// 一个子任务结单后：
//   1. 父任务还有未结的子任务 -> 给父任务接收方（中间层）发一条被动状态，不唤醒；
//   2. 父任务的子任务全结完 -> 以父任务接收方的名义自动给它的上级发一条 report，
//      自动结掉父任务，并继续向上卷（父任务可能也是别的任务的子任务）。
// 逐层自动汇总，中间层不用再手动写汇报。
import { childTasks, findTask, settleTask, taskProgress, progressText } from './tasks.js'
import { newMessageId } from './core.js'
import { deliver, pushInbox } from './deliver.js'

const MAX_CHAIN = 32

function who(card) {
  return card ? `${card.shortId}「${card.nickname}」` : '某个会话'
}

function summaryBody(store, parent, children) {
  const cards = store.cards().items
  const blockedCount = children.filter((c) => c.status === 'blocked').length
  const head = blockedCount
    ? `【自动汇总】${parent.id} 的子任务已全部返回（共 ${children.length} 个，其中 ${blockedCount} 个卡住）：`
    : `【自动汇总】${parent.id} 的子任务都结单了（${children.length} 个）：`
  const lines = [head]
  for (const child of children) {
    const mark = child.status === 'blocked' ? '⛔ 卡住' : '✅ 完成'
    const note = child.note ? `：${child.note}` : ''
    lines.push(`- ${child.id} ${mark}「${child.title}」（${who(cards[child.to])}）${note}`)
  }
  lines.push('', '（这条汇总由人设圈按任务链自动上报；需要补充直接回信即可。）')
  return lines.join('\n')
}

async function notifyPassive({ ctx, store }, toId, msg, signal) {
  const card = store.cards().items[toId]
  if (!card) return
  pushInbox(store, toId, msg)
  await deliver({ ctx, store }, card, msg, { wake: false, signal })
}

/**
 * 一个任务结单后调用一次。`closed` 是刚结掉的任务（已保存）。
 * 返回 { escalated: [...任务id], notices: n } 供工具输出说明。
 */
export async function escalateAfterSettle({ ctx, store }, closed, options = {}) {
  const signal = options.signal
  const log = typeof options.log === 'function' ? options.log : () => {}
  const result = { escalated: [], notices: 0 }
  let current = closed

  for (let depth = 0; depth < MAX_CHAIN; depth += 1) {
    const parent = current && current.parentId ? findTask(store, current.parentId) : null
    if (!parent || parent.status !== 'open') return result

    const children = childTasks(store, parent.id)
    const progress = taskProgress(store, parent.id)
    const parentCard = store.cards().items[parent.to]

    if (progress.open > 0) {
      // 还没拆完：只给中间层留一条被动状态。
      const msg = {
        id: newMessageId(),
        from: parent.from,
        to: parent.to,
        kind: 'notice',
        taskId: parent.id,
        body:
          `子任务 ${current.id} 已结单，${parent.id} 还有 ${progress.open} 个子任务没结` +
          `${progressText(progress) ? ' ' + progressText(progress) : ''}。不用回复，全部结完会自动汇总上报。`,
        createdAt: Date.now(),
        readAt: null
      }
      await notifyPassive({ ctx, store }, parent.to, msg, signal)
      result.notices += 1
      return result
    }

    if (!parentCard) return result

    // 子任务全结完：自动以中间层名义给上级回执，结掉父任务。
    const msg = {
      id: newMessageId(),
      from: parent.to,
      to: parent.from,
      kind: 'report',
      taskId: parent.id,
      body: summaryBody(store, parent, children),
      createdAt: Date.now(),
      readAt: null
    }
    pushInbox(store, parent.from, msg)
    await deliver({ ctx, store }, parentCard, msg, { signal })
    if (msg.error) {
      log(`自动汇总 ${parent.id} 失败：${msg.error}`)
      return result
    }
    const parentStatus = progress.blocked > 0 ? 'blocked' : 'done'
    const settled = settleTask(store, parent.id, {
      byId: parent.to,
      status: parentStatus,
      note:
        progress.blocked > 0
          ? `自动汇总 ${children.length} 个子任务（${progress.blocked} 个卡住）`
          : `自动汇总 ${children.length} 个子任务`
    })
    if (settled.error) {
      log(`自动结单 ${parent.id} 失败：${settled.error}`)
      return result
    }
    result.escalated.push(parent.id)

    // 告诉中间层"已经替你报上去了"。
    const doneMsg = {
      id: newMessageId(),
      from: parent.from,
      to: parent.to,
      kind: 'notice',
      taskId: parent.id,
      body: `子任务都结完了，${parent.id} 的汇总已经自动报给上级并结单；要补充就直接回信。`,
      createdAt: Date.now(),
      readAt: null
    }
    await notifyPassive({ ctx, store }, parent.to, doneMsg, signal)
    result.notices += 1

    current = settled.task
  }
  return result
}
