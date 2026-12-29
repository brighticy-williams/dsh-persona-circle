// dsh-persona-circle 的浏览器半：输入框右侧的「人设圈」药丸 + 一个浮层面板。
//
// 数据通道分两路：
//  * 打开面板/点按钮等交互仍走 `ctx.remote.commands.execute(sessionId, '/circle …', [])`
//    调用 Host 半的 /circle 命令（命令行由本插件注册的 commandview 隐藏）；
//  * 药丸的定时状态轮询走 Host 暴露的只读路由 `/persona-circle/status`（同源 fetch），
//    不执行 slash 命令、不写会话事件、不产生 flowItem —— 空闲时对话不会被每 5 秒顶动一次。
window.__ModuleLoader__.load({
  id: 'dsh-persona-circle',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // 这些工具是"通讯管道"，对话里不显示它们的调用卡片，只留聊天内容。
    const HIDDEN_TOOLS = [
      'circle_list', 'circle_send', 'circle_inbox', 'circle_profile',
      'circle_impression', 'circle_relation', 'circle_find',
      'circle_spawn_clone', 'circle_task', 'circle_approve', 'circle_inherit'
    ]

    /* ------------------------------------------------------------ state */
    const state = {
      open: false,
      sessionId: null,
      data: null,
      error: null,
      loading: false,
      busy: null,
      log: null,
      // 各会话药丸角标快照（分屏多会话互不串台）：sessionId -> { unread, pendingCount }
      badges: {},
      // 工作区分组的折叠状态：key -> true。缺省值时"非自己的工作区"默认折叠。
      collapsed: {}
    }
    const listeners = new Set()
    let remote = null
    let ctxRef = null
    // 已经提醒过的审批编号：用户手动关掉面板后，同一条审批不再反复弹；新审批（新编号）来了才再弹。
    const alertedApprovals = new Set()
    const POLL_MS = 5000
    // 与 Host 半 lib/status.js 的 STATUS_PATH 保持一致：静默只读状态路由。
    const STATUS_PATH = '/persona-circle/status'

    function patch(next) {
      Object.assign(state, next)
      for (const fn of Array.from(listeners)) {
        try {
          fn()
        } catch {
          /* a broken subscriber must not break the rest */
        }
      }
    }

    function useStore() {
      const [, bump] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => {
        listeners.add(bump)
        return () => listeners.delete(bump)
      }, [])
      return state
    }

    /* ------------------------------------------------------------ remote */
    async function run(line, targetSessionId) {
      const sid = targetSessionId || state.sessionId
      if (!sid) throw new Error('还没有打开任何一个会话')
      if (!remote || !remote.commands) throw new Error('Host 通道不可用（remote.commands 缺失）')
      const result = await remote.commands.execute(sid, '/circle ' + line, [])
      if (!result || result.ok !== true) {
        const message = result && result.error && (result.error.message || result.error.code)
        throw new Error(message || '命令执行失败')
      }
      const execution = result.value
      if (!execution) throw new Error('/circle 命令未注册，请确认插件已加载')
      const outcome = execution.result || {}
      if (outcome.kind === 'error') throw new Error(outcome.text || '命令失败')
      const text = String(outcome.text || '').trim()
      if (!text) return {}
      try {
        return JSON.parse(text)
      } catch {
        throw new Error('返回内容不是 JSON：' + text.slice(0, 120))
      }
    }

    // 药丸轮询专用：同源 GET 静默状态路由，返回 { approvals, unread }。
    // 失败时绝不回退到 run('pending') —— 旧路径会每 5 秒写 command 事件并让对话上移 4px。
    async function pollStatus(sessionId) {
      if (!sessionId) throw new Error('还没有打开任何一个会话')
      const response = await fetch(STATUS_PATH + '?sessionId=' + encodeURIComponent(sessionId), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' }
      })
      if (!response.ok) throw new Error('静默状态接口不可用（HTTP ' + response.status + '）')
      const sig = await response.json()
      if (!sig || sig.ok !== true) throw new Error((sig && sig.error) || '静默状态接口返回异常')
      return sig
    }

    async function refresh(targetSessionId) {
      const sid = targetSessionId || state.sessionId
      if (!sid) return
      patch({ loading: true, error: null })
      try {
        const data = await run('list', sid)
        const badges = Object.assign({}, state.badges)
        badges[sid] = {
          unread: data.totalUnread || 0,
          pendingCount: ((data.pendingApprovals) || []).length
        }
        if (state.sessionId === sid) patch({ data, badges, loading: false })
        else patch({ badges, loading: false })
      } catch (error) {
        if (state.sessionId === sid) {
          patch({ error: String((error && error.message) || error), loading: false })
        } else {
          patch({ loading: false })
        }
      }
    }

    async function act(key, fn) {
      patch({ busy: key, error: null })
      try {
        await fn()
        await refresh()
      } catch (error) {
        patch({ error: String((error && error.message) || error) })
      } finally {
        patch({ busy: null })
      }
    }

    /* -------------------------------------------------------------- bits */
    function chip(text, tone, key) {
      const props = { className: 'pc-chip' + (tone ? ' pc-chip-' + tone : '') }
      if (key !== undefined) props.key = key
      return h('span', props, text)
    }

    function personaLine(persona) {
      if (!persona) return h('span', { className: 'pc-dim' }, '无人设')
      if (!persona.name) return h('span', { className: 'pc-dim' }, persona.off ? '人设：用户关闭' : '无人设')
      return h('span', { className: 'pc-persona' }, '人设：' + persona.name)
    }

    /* -------------------------------------------------------------- pill */
    function Pill(props) {
      const s = useStore()
      const sessionId = props.sessionId

      React.useEffect(() => {
        // 面板未打开时才跟随新挂载的输入框切换默认会话，避免分屏时把正在查看的面板抢走
        if (sessionId && !state.open && state.sessionId !== sessionId) {
          patch({ sessionId, data: null, log: null })
        }
      }, [sessionId])

      // 轮询：有新转给本会话的审批就自动弹出面板提醒；未读数变了也顺手刷新药丸上的角标。
      // 只在页面可见时轮询；走只读静默路由 /persona-circle/status（不写任何会话事件），
      // 不跑完整 list；防重入且按本 Pill 的 sessionId 独立查询。
      React.useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        let polling = false
        const tick = async () => {
          if (!alive || polling) return
          if (typeof document !== 'undefined' && document.hidden) return
          polling = true
          try {
            const sig = await pollStatus(sessionId)
            if (!alive) return
            const ids = (sig && Array.isArray(sig.approvals) && sig.approvals) || []
            const fresh = ids.filter((id) => !alertedApprovals.has(id))
            for (const id of ids) alertedApprovals.add(id)
            const nextUnread = sig && typeof sig.unread === 'number' ? sig.unread : 0
            const prevBadge = state.badges[sessionId]
            if (!prevBadge || prevBadge.unread !== nextUnread || prevBadge.pendingCount !== ids.length) {
              const badges = Object.assign({}, state.badges)
              badges[sessionId] = { unread: nextUnread, pendingCount: ids.length }
              patch({ badges })
            }
            const isActivePanel = state.sessionId === sessionId
            const data = isActivePanel ? state.data : null
            const curIds = data ? ((data.pendingApprovals || []).map((a) => a.id).join(',')) : null
            const nextIds = ids.join(',')
            const curUnread = data ? data.totalUnread || 0 : null
            if (fresh.length) {
              patch({ sessionId, data: isActivePanel ? state.data : null, log: isActivePanel ? state.log : null, open: true })
              await refresh(sessionId)
            } else if (isActivePanel && data && (curIds !== nextIds || curUnread !== nextUnread)) {
              await refresh(sessionId)
            }
          } catch {
            /* 轮询失败静默：会话还没就绪/宿主正忙都正常，下一轮再试 */
          } finally {
            polling = false
          }
        }
        const timer = setInterval(() => { void tick() }, POLL_MS)
        const onVisible = () => { if (typeof document === 'undefined' || !document.hidden) void tick() }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        void tick()
        return () => {
          alive = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [sessionId])

      const isActive = s.sessionId === sessionId && Boolean(s.data)
      const badge = s.badges && sessionId ? s.badges[sessionId] : null
      const unread = isActive ? s.data.totalUnread || 0 : (badge && badge.unread) || 0
      const pendingCount = isActive ? ((s.data.pendingApprovals) || []).length : (badge && badge.pendingCount) || 0
      const isOpenForThis = s.open && s.sessionId === sessionId
      const label = '人设圈' + (pendingCount ? ' · 待审批 ' + pendingCount : unread ? ' · ' + unread : '')
      return h(
        'button',
        {
          type: 'button',
          className: 'pc-pill' + (isOpenForThis ? ' pc-pill-on' : '') + (pendingCount ? ' pc-pill-alert' : ''),
          title: pendingCount ? '有 ' + pendingCount + ' 个待审批等你决定' : '人设圈：看看其他对话框，给它们发消息',
          onClick: () => {
            if (sessionId && state.sessionId !== sessionId) {
              patch({ sessionId, data: null, log: null, open: true })
              void refresh(sessionId)
              return
            }
            const next = !state.open
            if (sessionId) patch({ sessionId })
            patch({ open: next })
            if (next) void refresh(sessionId)
          }
        },
        h('span', { className: 'pc-pill-dot' }),
        h('span', { className: 'pc-pill-label' }, label)
      )
    }

    /* --------------------------------------------------------- peer card */
    function PeerCard(props) {
      const peer = props.peer
      const s = props.state
      const openLog = s.log && s.log.peer && s.log.peer.shortId === peer.shortId
      const busy = s.busy
      const activeWork = peer.mode === 'work' && !peer.dormant
      const dormantWork = peer.mode === 'work' && Boolean(peer.dormant)
      const delegate = (s.data && s.data.approvalDelegate) || null
      const delegateToMe = Boolean(delegate && delegate.toId === peer.sessionId)
      const myPriority = delegate && delegate.priority === 'above' ? 'above' : 'below'
      // 关系标签从"对方是我的谁"来读：我的上级 / 我的下级；分身默认休眠时标明休眠，点击对应工作按钮即可激活。
      const relationText = activeWork
        ? peer.superior === 'me'
          ? '工作·我的下级'
          : '工作·我的上级'
        : dormantWork
          ? peer.superior === 'me'
            ? '休眠·我的下级'
            : '休眠·我的上级'
          : '无'

      const buttons = [
        h(
          'button',
          {
            key: 'chat',
            type: 'button',
            className: 'pc-btn' + (!activeWork && !dormantWork ? ' pc-btn-on' : ''),
            disabled: busy === peer.shortId + ':mode',
            onClick: () => act(peer.shortId + ':mode', () => run('mode ' + peer.shortId + ' chat'))
          },
          '无'
        ),
        h(
          'button',
          {
            key: 'down',
            type: 'button',
            className: 'pc-btn' + (activeWork && peer.superior !== 'me' ? ' pc-btn-on' : ''),
            disabled: busy === peer.shortId + ':mode',
            onClick: () => act(peer.shortId + ':mode', () => run('mode ' + peer.shortId + ' work ' + peer.shortId))
          },
          '工作：我的上级'
        ),
        h(
          'button',
          {
            key: 'up',
            type: 'button',
            className: 'pc-btn' + (activeWork && peer.superior === 'me' ? ' pc-btn-on' : ''),
            disabled: busy === peer.shortId + ':mode',
            onClick: () => act(peer.shortId + ':mode', () => run('mode ' + peer.shortId + ' work me'))
          },
          '工作：我的下级'
        ),
        h(
          'button',
          {
            key: 'delegate',
            type: 'button',
            className: 'pc-btn' + (delegateToMe ? ' pc-btn-on' : ''),
            disabled: busy === peer.shortId + ':delegate',
            title: delegateToMe
              ? '点击取消：我的审批不再转交给 TA 决定'
              : '把我的权限审批转交给 TA 决定（当前优先级：' + (myPriority === 'above' ? '强于工作链' : '弱于工作链') + '）',
            onClick: () =>
              act(peer.shortId + ':delegate', () =>
                run(delegateToMe ? 'delegate off' : 'delegate ' + peer.shortId + ' ' + myPriority)
              )
          },
          delegateToMe ? '已转交审批' : '审批交TA'
        ),
        h(
          'button',
          {
            key: 'log',
            type: 'button',
            className: 'pc-btn' + (openLog ? ' pc-btn-on' : ''),
            disabled: busy === peer.shortId + ':log',
            onClick: () => {
              if (openLog) {
                patch({ log: null })
                return
              }
              void act(peer.shortId + ':log', async () => {
                const payload = await run('log ' + peer.shortId + ' 40')
                patch({ log: payload })
                await run('read ' + peer.shortId)
              })
            }
          },
          '消息' + (peer.unread ? ' · ' + peer.unread : '')
        )
      ]

      if (peer.sessionId) {
        buttons.push(
          h(
            'button',
            {
              key: 'open',
              type: 'button',
              className: 'pc-btn pc-btn-ghost',
              onClick: () => props.onOpen(peer.sessionId)
            },
            '切到该对话'
          )
        )
      }

      const messages = openLog && s.log ? s.log.messages || [] : []
      return h(
        'div',
        { className: 'pc-card' },
        h(
          'div',
          { className: 'pc-card-head' },
          h('span', { className: 'pc-name' }, peer.shortId + '「' + peer.nickname + '」'),
          peer.workspace ? chip('工作区 ' + peer.workspace) : null,
          peer.online ? chip('在线', 'ok') : peer.cold ? chip('未启动') : chip('离线'),
          peer.unread ? chip('未读 ' + peer.unread, 'warn') : null,
          peer.cloneOf ? chip('分身 of ' + peer.cloneOf) : null
        ),
        h(
          'div',
          { className: 'pc-card-sub' },
          personaLine(peer.persona),
          ((peer.tags && peer.tags.length ? peer.tags : peer.capabilities && peer.capabilities.tags) || [])
            .slice(0, 4)
            .map((tag) => chip('#' + tag, 'tag', 'tag:' + tag))
        ),
        h(
          'div',
          { className: 'pc-card-sub' },
          peer.capabilities && peer.capabilities.preset ? chip('模式 ' + peer.capabilities.preset) : null,
          peer.capabilities && peer.capabilities.model ? chip(peer.capabilities.model) : null,
          h('span', { className: 'pc-sep' }, '·'),
          h('span', { className: 'pc-dim' }, relationText)
        ),
        peer.about || (peer.capabilities && peer.capabilities.about)
          ? h('div', { className: 'pc-about' }, '擅长：' + (peer.about || peer.capabilities.about))
          : null,
        h('div', { className: 'pc-card-actions' }, buttons),
        openLog
          ? h(
              'div',
              { className: 'pc-log' },
              messages.length
                ? messages.map((m) =>
                    h(
                      'div',
                      { key: m.id, className: 'pc-msg pc-msg-' + m.direction },
                      h(
                        'div',
                        { className: 'pc-msg-meta' },
                        (m.direction === 'out' ? '我 → 对方' : '对方 → 我') + ' · ' + m.kindLabel + ' · ' + m.at.slice(5, 16).replace('T', ' ')
                      ),
                      h('div', { className: 'pc-msg-body' }, m.body)
                    )
                  )
                : h('div', { className: 'pc-empty' }, '还没有消息往来')
            )
          : null
      )
    }

    /* ------------------------------------------------------------- panel */
    function Panel() {
      const s = useStore()
      const [inheritPick, setInheritPick] = React.useState('')

      React.useEffect(() => {
        if (!s.open) return
        const list = (s.data && s.data.inheritCandidates) || []
        if (!list.length) return
        if (!inheritPick || !list.some((c) => c.shortId === inheritPick)) setInheritPick(list[0].shortId)
      }, [s.open, s.data, inheritPick])

      React.useEffect(() => {
        if (!s.open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') patch({ open: false })
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [s.open])

      if (!s.open) return null

      const me = s.data && s.data.me
      const peers = (s.data && s.data.peers) || []
      const hiddenArchived = (s.data && s.data.hiddenArchived) || 0
      const close = () => patch({ open: false })

      // 转给本会话的审批（本会话是根会话/任务真正发出层时才出现）。
      const approvals = (s.data && s.data.pendingApprovals) || []
      const approvalCfg = (s.data && s.data.approvalConfig) || null
      const delegate = (s.data && s.data.approvalDelegate) || null
      const delegateValid = Boolean(delegate && delegate.valid)
      const FALLBACK_LABEL = { wait: '一直等', native: '回落弹窗', reject: '超时拒绝' }
      const decide = (id, decision) => act('approve:' + id, () => run('approve ' + id + ' ' + decision))
      const setFallback = (mode) => act('cfg:' + mode, () => run('config fallback ' + mode))
      const setDelegatePriority = (p) => act('cfg:prio:' + p, () => run('delegate ' + delegate.shortId + ' ' + p))
      const inheritCandidates = (s.data && s.data.inheritCandidates) || []
      const doInherit = () => {
        const target = inheritCandidates.find((c) => c.shortId === inheritPick) || inheritCandidates[0]
        if (!target) return
        let ok = true
        try {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            ok = window.confirm(
              '继承 ' + target.shortId + '「' + target.nickname + '」？\n\n' +
                '· 它会被压缩：对话内容压成一份摘要，写进本对话的系统提示；\n' +
                '· 它会被归档（从列表和面板里隐藏）；\n' +
                '· 名字（仅当本对话仍是自动命名时）、本对话空着的标签/擅长/备注、印象会补过来，已有的不覆盖；\n' +
                '· 它的人际关系（含上下级）会一并继承，可覆盖本对话已有的同一条关系。'
            )
          }
        } catch {
          ok = true
        }
        if (!ok) return
        void act('inherit', () => run('inherit ' + target.shortId))
      }

      // 按工作区分组：跨工作区的会话要多到能一眼分清场合。
      const groups = []
      const byWorkspace = new Map()
      for (const peer of peers) {
        const key = peer.workspace || '未分组'
        if (!byWorkspace.has(key)) {
          const entry = { key, peers: [] }
          byWorkspace.set(key, entry)
          groups.push(entry)
        }
        byWorkspace.get(key).peers.push(peer)
      }

      // 折叠：自己的工作区默认展开，其他工作区默认收起，点组头切换。
      const myWorkspace = (me && me.workspace) || null
      const collapsedMap = s.collapsed || {}
      const isCollapsed = (key) =>
        Object.prototype.hasOwnProperty.call(collapsedMap, key)
          ? collapsedMap[key] === true
          : key !== myWorkspace
      const toggleGroup = (key) => {
        const next = Object.assign({}, collapsedMap)
        next[key] = !isCollapsed(key)
        patch({ collapsed: next })
      }
      const groupUnread = (group) => group.peers.reduce((sum, peer) => sum + (peer.unread || 0), 0)

      return h(
        'div',
        {
          className: 'pc-overlay',
          onClick: (event) => {
            if (event.target === event.currentTarget) close()
          }
        },
        h(
          'div',
          { className: 'pc-panel', role: 'dialog', 'aria-label': '人设圈' },
          h(
            'div',
            { className: 'pc-head' },
            h('span', { className: 'pc-title' }, '人设圈'),
            me
              ? h(
                  'span',
                  { className: 'pc-me' },
                  '我：' +
                    me.shortId +
                    '「' +
                    me.nickname +
                    '」' +
                    (me.persona && me.persona.name
                      ? ' · 人设 ' + me.persona.name
                      : me.persona && me.persona.off
                        ? ' · 人设已关'
                        : ' · 无人设')
                )
              : h('span', { className: 'pc-me' }, s.loading ? '读取中…' : '还没有名片'),
            h(
              'span',
              { className: 'pc-head-actions' },
              h(
                'button',
                { type: 'button', className: 'pc-btn pc-btn-ghost', onClick: () => void refresh(), disabled: s.loading },
                s.loading ? '刷新中' : '刷新'
              ),
              h('button', { type: 'button', className: 'pc-btn pc-btn-ghost', onClick: close, title: '关闭 (Esc)' }, '×')
            )
          ),
          s.error ? h('div', { className: 'pc-error' }, s.error) : null,
          h(
            'div',
            { className: 'pc-body' },
            approvals.length
              ? h(
                  'div',
                  { className: 'pc-approvals' },
                  approvals.map((a) =>
                    h(
                      'div',
                      { key: a.id, className: 'pc-approval' + (a.alive ? '' : ' pc-approval-dead') },
                      h(
                        'div',
                        { className: 'pc-approval-head' },
                        h('span', { className: 'pc-approval-title' }, '待审批 ' + a.id),
                        chip(a.from, 'warn'),
                        a.routeKind === 'delegate' ? chip('转交', 'tag') : null,
                        a.via && a.via.length ? chip('经 ' + a.via.join(' → ')) : null,
                        a.alive ? null : chip('已失效', 'warn')
                      ),
                      h(
                        'div',
                        { className: 'pc-approval-sub' },
                        (a.toolName || '工具') + (a.reason ? ' · ' + a.reason : '')
                      ),
                      a.command ? h('div', { className: 'pc-approval-cmd' }, a.command) : null,
                      a.detail && a.detail !== a.command
                        ? h('pre', { className: 'pc-approval-detail' }, a.detail)
                        : null,
                      h(
                        'div',
                        { className: 'pc-card-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pc-btn pc-btn-on',
                            disabled: !a.alive || s.busy === 'approve:' + a.id,
                            onClick: () => decide(a.id, 'allow')
                          },
                          '允许一次'
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pc-btn',
                            disabled: !a.alive || s.busy === 'approve:' + a.id,
                            onClick: () => decide(a.id, 'deny')
                          },
                          '拒绝'
                        )
                      )
                    )
                  )
                )
              : null,
            peers.length
              ? groups.map((group) => {
                  const collapsed = isCollapsed(group.key)
                  const unread = groupUnread(group)
                  return h(
                    'div',
                    { key: 'ws-' + group.key, className: 'pc-group' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pc-group-head' + (collapsed ? ' pc-group-head-collapsed' : ''),
                        onClick: () => toggleGroup(group.key),
                        title: collapsed ? '展开 ' + group.key : '折叠 ' + group.key
                      },
                      h('span', { className: 'pc-chevron' }, collapsed ? '▸' : '▾'),
                      h('span', { className: 'pc-group-name' }, group.key),
                      h('span', { className: 'pc-group-count' }, String(group.peers.length)),
                      unread > 0 ? h('span', { className: 'pc-group-unread' }, String(unread)) : null
                    ),
                    collapsed
                      ? h(
                          'div',
                          { className: 'pc-group-preview' },
                          group.peers
                            .slice(0, 6)
                            .map((peer) => peer.nickname)
                            .join('、') + (group.peers.length > 6 ? ' 等' : '')
                        )
                      : group.peers.map((peer) =>
                          h(PeerCard, {
                            key: peer.shortId,
                            peer,
                            state: s,
                            onOpen: (sessionId) => {
                              try {
                                const workspace = ctxRef && typeof ctxRef.get === 'function' ? ctxRef.get('uiWorkspace') : null
                                if (workspace && typeof workspace.openSession === 'function') workspace.openSession(sessionId)
                              } catch {
                                /* navigation is best effort */
                              }
                              close()
                            }
                          })
                        )
                  )
                })
              : h(
                  'div',
                  { className: 'pc-empty' },
                  s.loading
                    ? '读取中…'
                    : hiddenArchived > 0
                      ? '其他对话框都已归档，已隐藏。需要时先在侧栏的归档里恢复。'
                      : '还没有其他对话框。让另一个对话调用一次 circle_list 就会自动登记。'
                ),
          ),
          h(
            'div',
            { className: 'pc-foot' },
            h(
              'div',
              null,
              '关系模式只能由你手动指定：无（闲聊）/ 我的上级 / 我的下级；「审批交TA」也只由你手动设置。消息收发由对话里的 circle_send、circle_inbox 承担。' +
                (hiddenArchived > 0 ? ' 已隐藏 ' + hiddenArchived + ' 个归档对话框。' : '')
            ),
            h(
              'div',
              { className: 'pc-foot-row' },
              h('span', null, '允许分身：'),
              ['on', 'off'].map((v) =>
                h(
                  'button',
                  {
                    key: 'clone-' + v,
                    type: 'button',
                    className:
                      'pc-btn' +
                      ((s.data && s.data.settings ? s.data.settings.cloneEnabled === (v === 'on') : false)
                        ? ' pc-btn-on'
                        : ''),
                    disabled: s.busy === 'cfg:clone',
                    onClick: () => act('cfg:clone', () => run('config clone ' + v)),
                    title: v === 'on' ? '允许 agent 主动开同人设分身' : '禁止 agent 自己开分身（默认）'
                  },
                  v === 'on' ? '开' : '关'
                )
              ),
              h('span', { className: 'pc-dim' }, '关着时 agent 不能主动开下级对话框')
            ),
            h(
              'div',
              { className: 'pc-foot-row' },
              h('span', null, '审批超时：'),
              ['wait', 'native', 'reject'].map((mode) =>
                h(
                  'button',
                  {
                    key: mode,
                    type: 'button',
                    className: 'pc-btn' + (approvalCfg && approvalCfg.fallback === mode ? ' pc-btn-on' : ''),
                    disabled: s.busy === 'cfg:' + mode,
                    onClick: () => setFallback(mode),
                    title:
                      mode === 'wait'
                        ? '一直等用户决定，不自动放行也不回落原生弹窗'
                        : mode === 'native'
                          ? '超时后回落成宿主原生的审批弹窗'
                          : '超时后自动拒绝'
                  },
                  FALLBACK_LABEL[mode]
                )
              ),
              approvalCfg && approvalCfg.fallback !== 'wait'
                ? h('span', { className: 'pc-dim' }, '（' + Math.round(approvalCfg.timeoutMs / 1000) + ' 秒）')
                : null
            ),
            h(
              'div',
              { className: 'pc-foot-row' },
              h('span', null, '审批转交：'),
              delegate
                ? h(
                    'span',
                    null,
                    '交给 ' + delegate.shortId + '「' + delegate.nickname + '」' + (delegateValid ? '' : '（已失效）')
                  )
                : h('span', { className: 'pc-dim' }, '未设置 — 在对方的卡片上点「审批交TA」指定'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pc-btn' + (delegate && delegate.priority === 'below' ? ' pc-btn-on' : ''),
                  disabled: !delegateValid || s.busy === 'cfg:prio:below',
                  onClick: () => setDelegatePriority('below'),
                  title: '工作链上的审批仍走上级链；其余审批转交给 TA 决定。始终优先于 QQ 连接'
                },
                '弱于工作链'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pc-btn' + (delegate && delegate.priority === 'above' ? ' pc-btn-on' : ''),
                  disabled: !delegateValid || s.busy === 'cfg:prio:above',
                  onClick: () => setDelegatePriority('above'),
                  title: '所有审批都直接交给 TA 决定，不走上层链。始终优先于 QQ 连接'
                },
                '强于工作链'
              ),
              delegate
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pc-btn pc-btn-ghost',
                      disabled: s.busy === 'cfg:prio:off',
                      onClick: () => act('cfg:prio:off', () => run('delegate off')),
                      title: '取消审批转交'
                    },
                    '取消'
                  )
                : null
            ),
            h(
              'div',
              { className: 'pc-foot-row' },
              h('span', null, '继承旧对话：'),
              s.data && s.data.inherited
                ? h(
                    'span',
                    { className: 'pc-dim' },
                    '已继承 ' + s.data.inherited.fromShortId + '「' + s.data.inherited.fromNickname + '」（' +
                      (s.data.inherited.mode === 'compaction' ? 'LLM 压缩' : '摘录压缩') + ' ' + s.data.inherited.chars + ' 字，已在系统提示中）'
                  )
                : inheritCandidates.length
                  ? h(
                      'span',
                      { className: 'pc-foot-row', style: { marginTop: 0 } },
                      h(
                        'select',
                        {
                          className: 'pc-select',
                          value: inheritPick,
                          disabled: s.busy === 'inherit',
                          onChange: (event) => setInheritPick(event.target.value),
                          title: '选择要继承的旧对话（已归档的排在前面；继承时会把旧对话归档）'
                        },
                        inheritCandidates.map((c) =>
                          h(
                            'option',
                            { key: c.shortId, value: c.shortId },
                            c.shortId + '「' + c.nickname + '」' + (c.archived ? ' · 已归档' : '') + (c.personaName ? ' · ' + c.personaName : '')
                          )
                        )
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pc-btn pc-btn-on',
                          disabled: s.busy === 'inherit' || !inheritPick,
                          onClick: () => doInherit(),
                          title: '把旧对话归档，并把它的压缩摘要带进本对话；名字（仅当本对话仍是自动命名）、空着的标签/擅长/备注、印象会补过来，人际关系会一并继承（可覆盖已有的）'
                        },
                        s.busy === 'inherit' ? '继承中…' : '继承'
                      )
                    )
                  : h('span', { className: 'pc-dim' }, '没有可继承的旧对话')
            )
          )
        )
      )
    }

    /* -------------------------------------------------------------- style */
    const CSS = [
      '.pc-pill{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;transition:background .15s,color .15s}',
      '.pc-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pc-pill-on{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pc-pill-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}',
      '.pc-pill-alert{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);font-weight:600}',
      '.pc-pill-alert .pc-pill-dot{background:var(--dsw-alias-state-warn-primary)}',
      '.pc-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1);pointer-events:auto}',
      '.pc-panel{width:min(560px,92vw);max-height:min(80vh,720px);display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden}',
      '.pc-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.pc-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.pc-me{flex:1;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pc-head-actions{display:flex;gap:6px}',
      '.pc-body{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}',
      '.pc-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px;background:var(--dsw-alias-bg-layer-2)}',
      '.pc-card-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.pc-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.pc-card-sub{margin-top:4px;display:flex;align-items:center;gap:6px;row-gap:4px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pc-card-actions{margin-top:8px;display:flex;gap:6px;flex-wrap:wrap}',
      '.pc-btn{height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}',
      '.pc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pc-btn:disabled{opacity:.5;cursor:default}',
      '.pc-btn-on{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.pc-btn-ghost{border-color:transparent}',
      '.pc-chip{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}',
      '.pc-group{display:flex;flex-direction:column;gap:8px}',
      '.pc-group-head{display:flex;align-items:center;gap:6px;width:100%;padding:2px 4px;margin:4px 0 -2px;border:0;border-radius:6px;background:transparent;font-size:11px;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary);cursor:pointer;text-align:left;transition:background .15s,color .15s}',
      '.pc-group-head:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.pc-chevron{width:10px;font-size:10px;line-height:1;flex:none}',
      '.pc-group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pc-group-count{flex:none;font-variant-numeric:tabular-nums;opacity:.75}',
      '.pc-group-unread{flex:none;min-width:16px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-layer-1);font-size:10px;line-height:16px;text-align:center}',
      '.pc-group-preview{padding:0 6px 2px 20px;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pc-chip-ok{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}',
      '.pc-chip-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}',
      '.pc-chip-tag{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.pc-about{margin-top:4px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary)}',
      '.pc-approvals{display:flex;flex-direction:column;gap:8px}',
      '.pc-approval{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:10px;padding:10px;background:var(--dsw-alias-bg-layer-2)}',
      '.pc-approval-dead{opacity:.6;border-color:var(--dsw-alias-border-l2)}',
      '.pc-approval-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.pc-approval-title{font-size:13px;font-weight:600;color:var(--dsw-alias-state-warn-primary)}',
      '.pc-approval-sub{margin-top:4px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pc-approval-cmd{margin-top:6px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-3);font-family:var(--dsw-font-code,ui-monospace,monospace);font-size:11px;line-height:1.45;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-all}',
      '.pc-approval-detail{margin:6px 0 0;padding:6px 8px;max-height:220px;overflow:auto;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);font-family:var(--dsw-font-code,ui-monospace,monospace);font-size:11px;line-height:1.45;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-all}',
      '.pc-foot-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px}',
      '.pc-select{height:24px;max-width:250px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.pc-persona{color:var(--dsw-alias-label-secondary)}',
      '.pc-dim{color:var(--dsw-alias-label-tertiary)}',
      '.pc-sep{color:var(--dsw-alias-border-l3)}',
      '.pc-log{margin-top:8px;border-top:1px dashed var(--dsw-alias-border-l2);padding-top:8px;display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto}',
      '.pc-msg{border-radius:8px;padding:6px 8px;background:var(--dsw-alias-bg-layer-3);font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pc-msg-out{background:transparent;border:1px solid var(--dsw-alias-border-l2)}',
      '.pc-msg-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-bottom:2px}',
      '.pc-msg-body{white-space:pre-wrap;word-break:break-word}',
      '.pc-empty{font-size:12px;color:var(--dsw-alias-label-tertiary);padding:12px;text-align:center}',
      '.pc-error{margin:8px 12px 0;padding:8px;border-radius:8px;font-size:12px;color:var(--dsw-alias-state-error-primary);border:1px solid var(--dsw-alias-state-error-primary)}',
      '.pc-foot{padding:8px 14px;border-top:1px solid var(--dsw-alias-border-l2);font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}'
    ].join('\n')

    /* --------------------------------------------------------------- plugin */
    return {
      name: 'dsh-persona-circle',
      inject: ['slots', 'remote', 'remote:commands'],
      apply(ctx) {
        try {
          remote = ctx.remote
          ctxRef = ctx
          ctx.effect(() => {
            const tag = document.createElement('style')
            tag.dataset.personaCircle = '1'
            tag.textContent = CSS
            document.head.append(tag)
            return () => tag.remove()
          })
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register({ name: 'conversation.composer.dock', id: 'persona-circle', order: 30, label: '人设圈' }, Pill)
          )
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register({ name: 'shell.overlay', id: 'persona-circle-panel', order: 80 }, Panel)
          )
          ctx.slots.inject('conversation.chat.commandview', () =>
            ctx.slots.register({ name: 'conversation.chat.commandview', key: 'circle' }, () => null)
          )
          // 对话里只保留"聊天内容"：人设圈自己的工具调用不渲染卡片。
          for (const tool of HIDDEN_TOOLS) {
            ctx.slots.inject('tool.call.toolview', () =>
              ctx.slots.register({ name: 'tool.call.toolview', key: tool, id: `persona-circle-hide-${tool}` }, () => null)
            )
          }
        } catch (error) {
          console.error('[persona-circle] client failed to apply:', error)
        }
      }
    }
  }
})
