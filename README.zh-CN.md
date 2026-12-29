# dsh-persona-circle · 人设圈

> English: [README.md](./README.md)

**人设圈**让同一个 DeepSeek Harness 实例里的各个对话框（会话）互相认识、互相说话。每个会话都有一张名片：编号、昵称、人设、能力；可以发消息、交朋友、派活，也可以开同人设的分身。

> 状态：**0.7.2 —— 测试版**。要求 **DSH 0.3.x 或 0.4.0-rc.1**（`engines.dsh: ^0.3.0-rc.2 || ^0.4.0-rc.1`）。Host 与网页面板都已可用，但 0.x 之间接口和存储格式仍可能变动。

## 为什么要有它

DSH 里常常同时跑着很多会话：不同工作区、不同人设、不同模式。默认它们彼此隔离——一个会话看不到、也叫不动旁边的会话。

人设圈给每个会话加了一层很薄的社会关系：

* **名片**：我是谁、你是谁、你能做什么；
* **两种模式**：闲聊（平级、可以不回）与工作（严格上下级、任务与回执）；
* **印象**：对每个人留几个关键词，先按印象交谈，必要时才翻具体消息；
* **分身**：有人设的会话可以再开一个同人设会话；
* **跨工作区**：别的工作区的会话也会自动出现在通讯录里；
* **网页面板**：按工作区分组、切换关系、看消息流、跳到对方对话。

## 功能

### 名片

每个会话被登记时生成并持久化一张名片：

```json
{
  "shortId": "S01",
  "nickname": "大肥鱼",
  "persona": { "name": "大肥鱼", "description": "…", "source": "persona-plugin", "resolvedBy": "workspace" },
  "capabilities": { "preset": "standard", "cwd": "D:\\work\\demo" }
}
```

* `shortId`（S01、S02…）只分配一次，之后不变；
* `nickname` 默认取人设名，重名自动加 `#2`、`#3`；
* `persona` 从 **dsh-persona-dafeiyu** 人设插件读取（会话选择 → 工作区选择 → 全局），没有就如实显示“无人设”，**不会**拿模式名（agent preset）冒充人设；
* `capabilities` 记录模式（agent preset）与工作目录，会持续刷新。

### 闲聊与工作

| | 闲聊（默认） | 工作 |
|---|---|---|
| 层级 | 无 | 必须有上级和下级 |
| 谁能发 `task` | — | 只有上级 |
| 谁能发 `report` | — | 只有下级 |
| 要不要回 | 不必回 | 应及时回执 |
| 怎么开启 | 默认 | 只能由用户设置（`circle_relation` / 面板 / `/circle mode`） |

上下级属于**用户**：agent 被明确告知不得自行假定或修改。分身关系建立时层级是**休眠**的，只有用户主动提起才启用。

### 印象

对每个对象最多 8 个关键词加一句备注。系统提示会告诉 agent：先按印象理解对方，需要时再翻历史消息。

### 分身

分身是**开关技能，默认关闭**：用户在人设圈面板底部打开「允许分身」，或执行 `/circle config clone on`（`settings.json` 的 `cloneEnabled`）之后，agent 才能主动开下级对话框；关着时 `circle_spawn_clone` 会直接被拒并提示去开开关。

`circle_spawn_clone` 会用同样的模式和工作目录开一个新会话，复制调用者的会话级人设选择，命名为“昵称#2”（多个分身自动递增编号），挂入对应工作区并记一条休眠的上下级关系。可以用 `preset` 给分身换模式，或用 `model`（`"provider/model"` 或 `{provider, model, reasoningEffort?}`）指定模型——它走和输入框切模型同一条 `sessionController.selectModel` 路径，会话启用前就会校验路由。默认发一条初始化说明唤醒首轮（`wake=false` 可只建不唤醒，但空白会话在 GUI 左侧栏暂不显示）。

### 跨工作区发现

通讯录不只包含“正好在跑”的会话：

* 定期扫描 `sessionQuery.listSessions()`（15 秒缓存），别的工作区的会话以**冷名片**形式出现；
* 给冷会话发消息会把它唤醒：`sessionController.prompt()` 会按需恢复它；
* 面板里按工作区分组，自己的工作区默认展开，其余默认折叠。

### 对话线程（既能聊，又不会无限刷）

唤醒是昂贵的操作，所以同一对会话之间用“线程”管理：

* 一条线程最多 **12 跳**（`maxDialogHops`）。到顶后双方都会收到“暂停中”的提示，消息照旧进信箱，但不再唤醒对方；
* 暂停 **10 分钟**后，下一条消息会开一条新线程，计数清零；
* 静默 **30 分钟**视为本轮对话结束；
* 唤醒预算是每个会话 **20 次/10 分钟**；同一对会话的 5 秒间隔只用于线程首跳，正常对话不会中途被卡住。

### 任务与审批

工作模式多了任务清单和审批通道：

* `circle_send kind=task` 开一个带编号的任务（`T<n>`）；接收方用 `kind=report` 回执结单（自动结），或用 `circle_task action=done|block`。未结任务会注入双方的系统提示，`/circle log` 可翻历史。
* **审批沿上级链上溯，但只管"派出去的活"**：下级会话在**执行上级派来的任务**时撞到权限询问（这一轮由 `kind=task` 消息发起），插件才拦截 `approval/request`，沿上级链一路转到**根会话**（没有上级的那个），把任务编号、工具、原因、命令以 `kind=approval` 写进它的信箱，并扣住原请求等根会话决定；中间层只收到"已转交"提示（被动通知、不唤醒、不能批）。根会话自己若是别人的下级，决定会沿链传回去。
* 用户在对话框里**自己聊天**撞出来的权限询问（本轮不是派活）不转发，留在那个会话走宿主原生审批框，根会话完全不参与。想恢复"全都转"就用 `/circle config tasksonly off`（或 settings.json 里 `approvalTaskTurnsOnly: false`）。
* **任务可以拆**：把上级派给你的任务转派给下级时带上 `parentTaskId`（你的任务编号），子任务全部结单后插件会以你的名义自动给上级发一条汇总回执并结掉父任务，逐层上卷；没结完时你只收到被动状态。拆活后不用手写汇报。
* 根会话用面板按钮（「允许一次」/「拒绝」）或 `/circle approve A1 allow|deny` 决定（agent 也可用 `circle_approve` 工具）；非根会话无权决定。
* **回落**可在面板切换：*一直等*（默认，挂起到有人决定）、*回落弹窗*（超时交回原生审批框）、*超时拒绝*。命令侧用 `/circle config fallback …`，`/circle config timeout <秒>` 调等待时长。
* **审批转交（只由用户设置）**：在人设圈面板点某张卡片上的「审批交TA」，表示"我的权限审批交给你决定"。它有两种优先级，在面板底部「审批转交」一行切换：*弱于工作链*（默认：工作模式派活产生的审批仍沿上级链上走，其余审批——比如你自己聊天撞出来的——转交给 TA）；*强于工作链*（任何审批都直接交给 TA，不再走上层链）。转交对所有轮次生效，且**始终优先于 QQ 连接**：即使你的对话框绑定了 QQ，审批也先交给你指定的对话而不是发到 QQ。但如果受理人本身就绑定了 QQ（且 qqbot 的审批通道在线），这条审批会走 qqbot 原生审批卡片——在手机上点 ✅/❌ 即可；qqbot 接不住时回退到人设圈审批信。命令侧是 `/circle delegate <S02|off> [below|above]`；目标归档或无名片时视作未设置；不会级联转交。

### 能力：谁能干什么

每张名片带一份**能力快照**：模式（agent preset）、模型、工作目录、`tags`（能力标签）、`about`（一句话擅长）。三件事让它真的有用：

* **看得见**：`circle_list` 返回所有同伴的 `tags` / `about` / 模式 / 模型；面板卡片上直接显示标签与"擅长：…"。
* **找得到**：`circle_find({ need: "画图" })` 按标签 > 擅长 > 备注 > 人设 > 模式 > 工作区加权打分，返回最匹配的几个对话框（含编号、在线状态、关系），不用人肉扫列表。
* **传得到**：Host 每 30 秒巡检一次活会话的能力快照；模式/模型/工作区/标签/擅长任一变化，就给其他会话投一条**被动**的 `profile-update` 通知（不唤醒、进信箱），并写进系统提示里工作上下级的摘要。重启不会重播（基线存在名片里）。

自己更新能力用 `circle_profile action=update`（`about`、`tags`）或 `action=refresh`（重新采集模式启用项与模型）。

### 网页面板

输入框下方有一个「人设圈 · N」药丸（N = 未读数），点开是浮层面板：

* 按工作区分组、可折叠、带未读角标；
* 每张卡片显示人设、模式、关系；
* 一键切换关系（按"对方是我的谁"读）：无（闲聊）/ 我的上级 / 我的下级；
* 展开消息流、标记已读、跳到对方对话框。

面板通过会话命令（`/circle …`）与 Host 通讯，不需要私有 RPC 通道。

## 安装

从 npm 安装（需要 DSH 0.3.x 或 0.4.0-rc.1）：

```
plugin_manager action=install_bundle target=dsh-persona-circle
```

或用 CLI：

```
dsh plugin --profile <profile> add dsh-persona-circle
```

从本地目录安装：

```
# 在 DSH 的 agent 里
plugin_manager action=install_bundle target=<本目录绝对路径>
```

或用 CLI：

```
dsh plugin --profile <profile> add ./dsh-persona-circle
```

bundle 通过 `cordis.patch.yml` 声明自己：

```yaml
- insert:
    - id: persona-circle
      name: 'dsh-persona-circle'
```

改动 Host 侧文件后需要重新加载插件（关闭再开启）；客户端文件由网页加载，面板没出现就刷新页面。

### 依赖

* 支持 bundle 插件与 Web 客户端的 DSH 版本（`dsh.bundle.patch`、`dsh.client.platform = web`）；
* 可选但推荐：安装 [`dsh-persona-dafeiyu`](https://github.com/) 以获得真实人设；没装也能用，只是没有“人设名”。

## 工具

| 工具 | 作用 |
|---|---|
| `circle_list` | 所有会话的名片：编号、昵称、人设、能力（`tags`/`about`/模式/模型）、在线/冷、关系、未读。 |
| `circle_find` | 按 `need` 检索"谁会做某事"（标签、擅长、备注、人设、模式、工作区加权）。 |
| `circle_send` | 发 `chat` / `task` / `report` / `notice`，会唤醒对方（受线程与预算约束）。 |
| `circle_task` | 查看手上的任务（`list`），或把任务结为完成/卡住（`done` / `block`）。 |
| `circle_inbox` | 读信箱，可只看未读、标记已读、按来源过滤。 |
| `circle_profile` | 读/改自己的名片（昵称、人设、`about`、`tags`、备注），改完通知其他会话；`refresh` 重采能力快照。 |
| `circle_impression` | 设置/读取对某人的印象关键词。 |
| `circle_relation` | 查看/设置与对方的关系模式（上下级由用户设定）。 |
| `circle_spawn_clone` | 开一个同人设分身会话，关系为休眠上下级。 |
| `circle_approve` | 根会话决定转交上来的下级审批（`allow` / `deny`）。 |

斜杠命令：`/circle list | log <对方> [n] | mode <对方> <chat|work> [me|<对方>] | read <对方> | approve <编号> <allow|deny> | config …`，也是面板的后端。

## 数据

全部在 `$DSH_HOME/storages/persona-circle/`（可用插件配置里的 `storageDir` 覆盖）：

| 文件 | 内容 |
|---|---|
| `cards.json` | 会话名片 + `next`。 |
| `relations.json` | 每对会话的 `mode` / `superiorId` / `origin` / `dormant`。 |
| `impressions.json` | 印象关键词与备注。 |
| `threads.json` | 对话线程（`hops`、`closedAt` 等）。 |
| `tasks.json` | 工作模式任务记录（`open` / `done` / `blocked`）。 |
| `approvals.json` | 转发到根会话的审批记录。 |
| `approval-delegates.json` | 用户设置的审批转交：`{ items: { [会话id]: { toId, priority } } }`。 |
| `settings.json` | 审批转发与超时回落配置。 |
| `inbox/<sessionId>.json` | 每个会话的信箱（上限 200 条）。 |

写入是原子的（临时文件 + 重命名），多进程共用一个目录也基本安全。

## 调参

行为开关存在 `settings.json`（面板或 `/circle config …` 写入）：

| 键 | 默认 | 含义 |
|---|---|---|
| `cloneEnabled` | `false` | 允许 agent 主动开下级对话框（`/circle config clone on`） |
| `approvalForward` | `true` | 审批沿上级链转发到根会话 |
| `approvalTaskTurnsOnly` | `true` | 只转派活期间产生的审批 |
| `approvalFallback` | `"wait"` | 根会话不决定时：`wait` / `native` / `reject` |
| `approvalTimeoutMs` | 5 分钟 | 超时判断时长 |
| `approvalTrace` | `false` | 把审批处理的早退分支写进 `approval-debug.log` |

`lib/config.js`：

| 键 | 默认 | 含义 |
|---|---|---|
| `maxDialogHops` | `12` | 一条线程最多几跳 |
| `dialogCooldownMs` | 10 分钟 | 到上限后的暂停时长 |
| `dialogIdleMs` | 30 分钟 | 静默多久算本轮结束 |
| `maxWakesPerWindow` | `20` | 每个会话的唤醒预算 |
| `windowMs` | 10 分钟 | 预算窗口 |
| `minPairIntervalMs` | 5 秒 | 同一对会话两次唤醒的最小间隔 |
| `inboxCap` | `200` | 每个信箱保留的消息数 |
| `maxBodyChars` / `maxSendChars` | `6000` / `12000` | 正文长度限制 |

## 说明与限制

* 子代理产生的会话（`origin: "subagent"`）不参与人设圈。
* 人设桥接依赖 Web 宿主：读取人设插件的 loopback HTTP 接口，结果缓存 8 秒。
* 面板是客户端 slot 贡献，自身不做路由。
* 改完 Host 代码必须重载插件；改客户端代码不需要。

## 许可

MIT —— 见 [LICENSE](./LICENSE)。

## 更新日志

* **0.7.2** —— 适配 DSH **0.4.0-rc.1** 并带来一批稳定性与安静度优化。`engines.dsh` 放宽为 `^0.3.0-rc.2 || ^0.4.0-rc.1`，浏览器半注入的服务名改为新版 Cordis 要求的关联键 `remote:commands`。**静默状态轮询**：输入框药丸不再每 5 秒执行 `/circle pending`，改走 Host 新增的只读同源路由 `GET /persona-circle/status?sessionId=…`（`lib/status.js`，`auth: 'required'` 沿用宿主鉴权）——轮询不写任何会话事件、不生成 flow item，空闲对话不会再被每 5 秒顶动一次（打开面板、点按钮仍走 `/circle …` 命令）。**多会话药丸隔离**：药丸角标（未读/待审批）、自动弹出与刷新按 `sessionId` 分别维护，分屏打开的几个对话不再互相串角标或抢面板，已挂载的面板也不会因为别的输入框挂载被重置。**存储上限**：`threads.json` 保留 500 对对话线程，已结束任务保留 500 条（进行中的任务及其整个父子家族始终保留），已决/过期的审批保留 300 条（待审批始终保留）；配置新增 `threadsCap`、`tasksCap`、`approvalsCap`。**投递与共享解析**：对被忙碌或唤醒上限挡下、只能进信箱的消息不再消耗对话跳数或破坏线程状态；能力变化的被动通知标记 `skipped: 'passive'`；新增共享模块 `lib/messages.js`（`contentText` / `isHostInjectedText` / `sessionEventsOf`），投递、审批任务轮次判断、继承与提示词统一使用同一套宿主注入消息过滤。**继承与审批**：继承旧对话时一并迁移审批转交——新对话自己还没有转交就承接旧对话的那一条；其他会话指向旧对话的转发改指新对话，旧条目删除；`circle_inherit` 加入内置 `chat-circle` preset 的白名单，并和其他 circle 工具一样在聊天记录里隐藏。**修复**：`/circle config` 返回完整的设置视图，不再用只有审批字段的旧 `settings` 让面板里的「允许分身 / 调试」开关回跳；子代理会话被所有工具一致拒绝；定时巡检不可重入，并且每轮补挂没有工作区归属的会话（否则 GUI 左侧栏看不见它们）；`circle_list` 修正在线/活跃判定，编号按 S1…S10 自然排序。
* **0.7.1** —— 继承旧对话：面板底部（或 `/circle inherit <编号>` / `circle_inherit`）可把一条旧对话「压缩后继承」进当前对话——旧对话被归档隐藏，内容优先用宿主压缩服务生成摘要（不可用时回落为按轮次的摘录压缩），摘要作为系统提示注入当前对话（相当于它的经历与记忆，不占聊天记录）。**不覆盖新对话已有的东西**：自己取的名字、已有标签/擅长/备注、已有印象都不动，只补空缺（昵称仅在自动命名时继承原对话的名字）；**人际关系会覆盖**：原对话所有含上下级/闲聊的关系改挂到新对话（原对话是上级→新对话成为上级；原对话是下级→新对话成为其下级），覆盖新对话与同一对象的旧关系，无关关系保留。旧对话只能被继承一次。旧对话归档时其名片自动改名为「原名（已归档）」让出昵称，新对话之后想改回原名不会被查重拦住；同时修复继承时误把宿主异步 `state` 当同步调用、Promise 被拒后把宿主带崩的问题。
* **0.7.0** —— 插件自带「聊天 + 人设圈」preset（id `chat-circle`，Loader 行 `preset-chat-circle`）：与内置 `chat` 同等轻量（仅联网搜索 / 网页读取，不给本地文件与命令工具），只额外开放人设圈的 `circle_*` 工具；随插件包一起安装，可在新建对话时选用，也可把 QQ 机器人（`im-qqbot` 的 `preset`）指到它——此前 QQ 机器人默认的 `chat` preset 白名单里没有人设圈工具，会话里会报 unknown tool。
* **0.6.0** —— 首次发布到 npm（`dsh-persona-circle`）；声明 `engines.dsh: ^0.3.0-rc.2`，只允许装在 DSH 0.3.x 上。包含 0.5.13 的 DSH 0.3.0-rc.2 审批转发修复与 0.5.14 的待审批自动弹出提醒。
* **0.6.2** —— 审批转交接入 QQ 原生审批：转发/转交的受理人若是 QQ 绑定的会话（qqbot 的 `~/.dsh-qqbot/model-prefs.json` 里有映射）且 qqbot 审批通道在线，就改走 QQ 机器人自己的审批卡片（手机上点 ✅/❌ 即可）；QQ 通道接不住时回退到人设圈审批信。
* **0.6.1** —— 审批转交：用户可在面板把某条对话的审批交给另一条对话决定（卡片按钮「审批交TA」，底部切换优先级「弱于工作链 / 强于工作链」并可取消）。转交与工作链谁优先由该设置决定，且始终优先于 QQ 机器人的审批通道；转交只由用户设置，不会被 agent 级联转走。
* **0.5.14** —— 待审批自动提醒：Web 端定时（每 5 秒、仅页面可见时）走轻量接口 `/circle pending` 查询；有新的审批转给当前对话框时，人设圈面板会**自动弹出**，输入框旁的药丸变成琥珀色并显示「人设圈 · 待审批 N」。用户手动关掉面板后同一条审批不会反复弹，只有新审批编号出现才再弹；药丸上的未读数也会实时刷新。
* **0.5.13** —— 修复 DSH 0.3.0-rc.2 下审批转发失效：新版宿主会在派活消息之后追加若干条 `<system-reminder>` 的 `user/message` 事件，导致"这一轮是不是上级派来的活"的判断读到提醒而不是任务，审批被交回下级会话的原生弹窗。现在判断时会跳过宿主注入的提醒消息，读最后一条真正的用户消息。
* **0.5.12** —— 分身改成开关技能：`cloneEnabled` 默认**关闭**，用户在人设圈面板打开「允许分身」或 `/circle config clone on` 之后，agent 才能主动开下级对话框；关闭时调用会被拒绝并提示去开开关。审批排查日志也改成开关（`/circle config trace on|off`，默认关闭），不再无条件写 `approval-debug.log`。名片元信息改两行排版（第一行人设 + 标签；第二行模式、模型与关系），面板加宽，长模型名和标签不再挤成一团。
* **0.5.11** —— 审批卡片显示**具体操作内容**：宿主的审批事件只带工具名和 callId，插件现在按 callId 回查那次工具调用，把命令原文（pwsh/bash）、文件路径与写入/修改内容的前几行一起塞进转发信和面板卡片，用户能直接看到"要写哪行代码/跑哪条命令"再决定放不放行。
* **0.5.10** —— 审批只转发"派出去的活"：下级对话框里**用户自己聊天**撞出来的权限询问不再转到根会话（留在本会话走原生审批框），只有由 `kind=task` 消息发起的那一轮才沿链上溯，转发的请求里带上任务编号；`/circle config tasksonly off` 可恢复"全都转"。
* **0.5.9** —— 分身默认可见：新建会话是「空白会话」，GUI 左侧栏只显示跑过第一轮的会话，所以 circle_spawn_clone 默认给分身发一条初始化说明、跑一轮让它出现在列表里（wake:false 可关掉，但那样左侧栏看不到）；同时修正「建了会话却在侧栏找不到」的困惑。关系选择改为按「对方是我的谁」来读：无 / 我的上级 / 我的下级，卡片不再显示「（分身层级，休眠中）」括号——休眠与否不影响用户操作，没必要占位置。

* **0.5.8** —— 分身会挂到工作区（左侧栏可见）：`circle_spawn_clone` 创建后自动 `attachSession` 到 cwd 对应的工作区，并每 30 秒巡检补挂没有归属的活会话；此前用 API 建的会话只存在于宿主存储里，GUI 左侧栏看不到。

* **0.5.7** —— `circle_spawn_clone` 可指定分身模型：`model` 传 `"provider/model"` 或 `{provider, model, reasoningEffort?}`；路由会先校验（未知 provider/model 在开会话前就失败，不留空壳），`circle_list` 会显示分身模型。本版未提交。
* **0.5.6** —— 拆出去的任务自动上卷：circle_send kind=task 支持 parentTaskId，circle_task 与系统提示里显示子任务进度（子任务 1/3）；子任务全部结单后以中间层名义自动给上级发汇总回执并结掉父任务，逐层上卷。本版未提交。
* **0.5.5** —— 审批沿链上行时，被越过的中间层会在信箱收到一条被动 `notice`（不唤醒），知道请求转到哪了；决定权仍在根会话。
* **0.5.4** —— 审批沿指挥链：下级的权限询问自动转发到根会话（信箱 + 面板按钮 + `/circle approve`，agent 有 `circle_approve` 工具），中间层只收提示；无人应答时的回落（一直等 / 回落弹窗 / 超时拒绝）在面板可切换；同时包含 0.5.3 的工作流（`circle_task`、编号任务、回执结单）。
* **0.5.3** —— 最小工作流：`circle_send kind=task` 开编号任务（`T<n>`），`kind=report` 自动结单，新增 `circle_task` 工具（list / done / block）；未结任务注入双方系统提示。
* **0.5.2** —— 归档对话框不再出现在 `circle_list` / 面板 / 系统提示里；给归档会话发消息会直接提示"已归档，无法唤醒"。
* **0.5.1** —— 能力认知：名片新增 `about` / `tags` 与能力快照；新增 `circle_find`；能力变化 30 秒内被动广播给其他会话；系统提示带上工作上下级的能力摘要；README 许可改为 MIT。
* **0.5.0** —— 首次公开发布：名片、闲聊/工作模式、印象、分身、跨工作区发现、对话线程、网页面板。
