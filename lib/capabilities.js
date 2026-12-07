// Capability awareness: keep every live card's capability snapshot fresh and,
// when a session's capabilities actually change (模式/模型/工作区/标签/擅长),
// push a passive notice to the peers that care — so "我学会了画图" reaches the
// address book without anyone polling.
import { capSnapshot, diffCapabilities, displayOf, ensureCard, newMessageId } from './core.js'
import { deliver, pushInbox } from './deliver.js'

/** Refresh cards of every live agent (skips subagents). Best effort. */
export async function refreshLiveCards(ctx, store) {
  let count = 0
  try {
    const agents = ctx.get('agents')
    if (!agents || typeof agents.list !== 'function') return 0
    for (const agent of agents.list()) {
      const header = (agent.session && agent.session.header) || {}
      if (header.origin === 'subagent') continue
      try {
        await ensureCard(ctx, store, agent)
        count += 1
      } catch {
        /* one bad session must not stop the sweep */
      }
    }
  } catch {
    /* best effort */
  }
  return count
}

/**
 * Compare each card's capability snapshot with what peers last saw and notify
 * on differences. The snapshot is stored on the card, so a fresh process knows
 * exactly where it left off (no notification storm on restart).
 */
export async function broadcastCapabilityChanges(ctx, store, options = {}) {
  const maxPeers = Number(options.maxPeers) > 0 ? Number(options.maxPeers) : 20
  const db = store.cards()
  const notices = []
  let dirty = false

  for (const card of Object.values(db.items || {})) {
    if (!card || card.id == null) continue
    if (card.cold === true) continue // 冷会话没有活的能力快照
    const next = capSnapshot(card)
    const prev = card.capabilities && card.capabilities.snapshot
    if (!prev) {
      // 第一次见到这张名片：只记基线，不打扰任何人。
      card.capabilities = { ...(card.capabilities || {}), snapshot: next }
      dirty = true
      continue
    }
    if (JSON.stringify(prev) === JSON.stringify(next)) continue

    card.capabilities = { ...(card.capabilities || {}), snapshot: next }
    card.updatedAt = Date.now()
    dirty = true

    const diff = diffCapabilities(prev, next)
    if (!diff.length) continue

    let peers = 0
    for (const peer of Object.values(db.items || {})) {
      if (!peer || peer.id === card.id) continue
      if (peers >= maxPeers) break
      const msg = {
        id: newMessageId(),
        from: card.id,
        to: peer.id,
        kind: 'profile-update',
        body: `${displayOf(card)} 更新了自己的能力：\n- ${diff.join('\n- ')}`,
        createdAt: Date.now(),
        readAt: null
      }
      pushInbox(store, peer.id, msg)
      notices.push({ card, msg })
      peers += 1
    }
  }

  if (dirty) store.saveCards(db)
  for (const { card, msg } of notices) {
    try {
      await deliver({ ctx, store }, card, msg, { wake: false })
    } catch {
      /* notice delivery is best effort */
    }
  }
  return { notified: notices.length }
}
