# dsh-persona-circle

> 中文文档：[README.zh-CN.md](./README.zh-CN.md)

**Persona Circle** (人设圈) lets the conversations (sessions) inside one DeepSeek Harness instance talk to each other. Every session gets a card — short id, nickname, persona, capabilities — and can message, befriend, delegate to, or clone other sessions.

> Status: **0.7.3 — experimental / test release.** Requires **DSH 0.3.x or 0.4.0-rc.1** (`engines.dsh: ^0.3.0-rc.2 || ^0.4.0-rc.1`). Host + Web panel work, but the API and the storage format may still change between 0.x versions.

## Why

DeepSeek Harness runs many sessions side by side: different workspaces, different personas, different agent presets. By default they are isolated — a session cannot see, address, or cooperate with its neighbours.

Persona Circle gives each session a small social layer:

* **Cards** — who am I, who are you, what can you do.
* **Two modes** — *chat* (casual, peers, replying is optional) and *work* (strict superior/subordinate chain, tasks and reports).
* **Impressions** — a few keywords per peer, used before digging into the raw message log.
* **Clones** — a session with a persona can spawn another session of the same persona.
* **Cross-workspace** — sessions in other working directories are discovered automatically.
* **A web panel** — see everyone grouped by workspace, switch relation modes, read the thread, jump into a session.

## Features

### Session cards

Each session is registered lazily and persists a card:

```json
{
  "shortId": "S01",
  "nickname": "大肥鱼",
  "persona": { "name": "大肥鱼", "description": "…", "source": "persona-plugin", "resolvedBy": "workspace" },
  "capabilities": { "preset": "standard", "cwd": "D:\\work\\demo" }
}
```

* `shortId` (`S01`, `S02`, …) is allocated once and stays stable.
* `nickname` defaults to the persona name; duplicates get `#2`, `#3`.
* `persona` is read from the **dsh-persona-dafeiyu** persona plugin (session pick → workspace pick → global), and falls back to “no persona” — *never* to the agent-preset name.
* `capabilities` records the agent preset (mode) and working directory, refreshed continuously.

### Chat mode and work mode

| | chat (default) | work |
|---|---|---|
| Hierarchy | none | superior ⇄ subordinate, required |
| Who may send `task` | — | superior only |
| Who may send `report` | — | subordinate only |
| Must reply | no (ignoring is fine) | should reply promptly |
| How to enable | default | user only (`circle_relation` / panel / `/circle mode`) |

Hierarchies are **user-owned**: agents are told not to invent or change them. A clone relationship is created with the hierarchy *dormant*, and only becomes active when the user brings it up.

Work mode has a deliberately small task flow: `circle_send kind=task` opens a record (`T1`, `T2`, …), the subordinate replies with `circle_send kind=report` (which settles it automatically), and `circle_task` lists the open work or marks it `blocked`. Open tasks are shown in the system prompt of both sides, so nobody has to remember them.

### Impressions

Up to 8 keywords per peer plus a one-line note. The system prompt tells each agent to start from the impression and only read the raw history when necessary.

### Clones

Spawning is a **switch, off by default**: an agent cannot create subordinate dialogs on its own until the user enables “允许分身” in the panel footer or runs `/circle config clone on` (`cloneEnabled` in `settings.json`). With the switch off, `circle_spawn_clone` is rejected with an explanatory message.

`circle_spawn_clone` creates a new session with the same agent preset / working directory, copies the caller's session-level persona choice, names it `nickname#2` (incrementing automatically for further clones), attaches it to the workspace, and records a dormant superior/subordinate relation. Pass `preset` to give the clone a different mode, or `model` (`"provider/model"` or `{provider, model, reasoningEffort?}`) to pin its model — it goes through the same `sessionController.selectModel` path as the composer's model switcher, so the model is validated before the session is used. By default it sends an initialization note to run the first turn so the session appears in the GUI sidebar (`wake: false` creates it without waking, leaving it hidden until its first turn).

### Cross-workspace discovery

The address book is not limited to sessions that happen to be running:

* `sessionQuery.listSessions()` is scanned (15 s TTL), so sessions from other workspaces show up as **cold cards**.
* Sending to a cold session wakes it: `sessionController.prompt()` resumes it on demand.
* Cards are grouped by workspace in the panel, with your own workspace expanded and the rest collapsed by default.

### Dialog threads (anti-spam that still allows a dialog)

Wakes are the expensive part, so they are governed by a per-pair thread — but **the hop limit belongs to casual chat only**:

* **Casual chat** (a `chat` message between a non-work pair) allows up to **30 hops** (`maxDialogHops`). After that both sides get a “paused” hint — messages still land in the inbox, but do not wake the peer. After a **10-minute cooldown** the next message opens a *new* thread with a fresh counter. **30 minutes** of silence also ends the thread.
* **Work mode has no round limit**: in an active (non-dormant) superior/subordinate relation, conversations do not count hops and never enter the chat cooldown, so the peer keeps being woken no matter how many rounds it takes. Non-chat messages (`task`, `report`, `approval`, `notice`, …) do not consume casual-chat hops either.
* The wake budget is **20 wakes / 10 minutes** per session (shared by all modes as an anti-flood guard); the 5-second per-pair gap only applies to the first hop of a casual-chat thread, so neither casual nor work conversations are throttled mid-sentence.
* Changing the relation mode clears that pair's old casual-chat thread, so the next conversation starts from a clean round.

### Task flow and approvals

Work mode gets a task list and an approval channel:

* `circle_send kind=task` opens a numbered task (`T<n>`); the receiver settles it with `kind=report` (auto-closes), or with `circle_task action=done|block`. Open tasks are injected into both system prompts, and `/circle log` prints the history.
* **Tasks can be split.** When you re-delegate a task you received, pass `parentTaskId` (your task number). Once every child task is settled, the plugin automatically sends a summary report up to your superior in your name, closes the parent task, and keeps rolling upward. Until then you only get passive progress notices — no manual reporting after splitting.
* **Approvals follow the chain of command — but only for dispatched work.** When a subordinate session hits a permission prompt *while working on a task its superior dispatched* (the turn started from a `kind=task` message), the `approval/request` event is intercepted: the request is walked up the superior chain to the **root** session (the one with no superior), written into its inbox as `kind=approval` with the task number, tool, reason and command, and the original request is held until the root decides. Intermediate sessions only get a “forwarded” notice. A root session that is itself a subordinate passes the decision back down the chain.
* A permission prompt raised by the **user's own conversation** in that dialog (no dispatched task behind the current turn) is not forwarded at all — it stays in that session as the host's native approval dialog, and the root session never sees it. Set `approvalTaskTurnsOnly: false` in `settings.json` (or `/circle config`) to forward every prompt regardless of origin.
* The root decides with the panel buttons (“允许一次” / “拒绝”) or `/circle approve A1 allow|deny` (also available to the agent as `circle_approve`). Non-root sessions cannot decide.
* **Fallback** when nobody answers within 5 minutes is configurable from the panel: *wait* (block until someone decides — default), *native* (fall back to the normal approval dialog), *reject* (deny on timeout). `/circle config fallback …` does the same from the agent side, and `/circle config timeout <seconds>` tunes the wait.
* **Approval delegation (set by the user only)**: click “审批交TA” on a peer's card to hand your permission prompts to that session. Two priorities, switched from the “审批转交” row at the bottom of the panel: *below the work chain* (default — task-turn approvals still walk up the superior chain; every other prompt, e.g. from your own chat turns, goes to the delegate) and *above the work chain* (every prompt goes straight to the delegate, skipping the chain). Delegation applies to every turn and **always wins over the QQ channel** — even when your dialog is bound to QQ, the prompt goes to the delegated session rather than to QQ. If that decision-maker session is itself bound to QQ (and qqbot's approval channel is online), the request is delivered through qqbot's native approval card — tap ✅/❌ on the phone; if qqbot cannot take it, it falls back to the circle approval letter. Command form: `/circle delegate <S02|off> [below|above]`. Archived or unknown targets are treated as unset; delegation does not cascade.
* **Tracing** (debugging only, off by default): `/circle config trace on` makes the handler append every early-exit decision to `approval-debug.log` in the card directory; `/circle config trace off` stops it.

### Capabilities: who can do what

Every card carries a **capability snapshot**: mode (agent preset), model, working directory, `tags` (skill labels) and `about` (one line on what it is good at). Three things make it useful:

* **Visible** — `circle_list` returns every peer's `tags` / `about` / mode / model; the panel shows tag chips and “擅长：…” right on the card.
* **Findable** — `circle_find({ need: "drawing" })` scores peers by tags > about > note > persona > mode > workspace and returns the best matches (id, liveness, relationship). No scrolling through the address book.
* **Propagated** — the host re-snapshots live sessions every 30 seconds; when mode/model/cwd/tags/about change, every other session gets a **passive** `profile-update` notice (inbox only, no wake) and work relationships get a capability summary in the system prompt. A restart does not replay notices (the baseline lives on the card).

Update your own capabilities with `circle_profile action=update` (`about`, `tags`) or `action=refresh` (re-collect enabled preset rows and model).

### Web panel

A “人设圈 · N” pill sits in the composer dock (N = unread). It opens an overlay panel:

* peers grouped by workspace, collapsible, unread badges;
* persona + mode + relationship chips per card;
* buttons to pick the relation from your side: none (chat) / “my superior” / “my subordinate”;
* expandable message log, “mark read”, “jump to that conversation”.

The panel talks to the host through a session command (`/circle …`), so it needs no private RPC channel.

## Install

From npm (requires DSH 0.3.x or 0.4.0-rc.1):

```
plugin_manager action=install_bundle target=dsh-persona-circle
```

or with the CLI:

```
dsh plugin --profile <profile> add dsh-persona-circle
```

From a local checkout:

```
# in the DSH shell / agent
plugin_manager action=install_bundle target=<absolute path to this folder>
```

or with the CLI:

```
dsh plugin --profile <profile> add ./dsh-persona-circle
```

The bundle declares itself in `cordis.patch.yml`:

```yaml
- insert:
    - id: persona-circle
      name: 'dsh-persona-circle'
```

After changing host-side files, reload the plugin (disable + enable) so the new code is picked up. Client-side files are loaded by the web client; refresh the page if the panel does not appear.

### Requirements

* A DeepSeek Harness build with bundle plugins + the Web client (`dsh.bundle.patch`, `dsh.client.platform = web`).
* Optional but recommended: [`dsh-persona-dafeiyu`](https://github.com/) for real personas. Without it the circle still works, sessions simply have no persona name.

## Tools

| Tool | What it does |
|---|---|
| `circle_list` | Cards of every session: id, nickname, persona, capabilities (`tags` / `about` / mode / model), online/cold, relation, unread. |
| `circle_find` | Find “who can do X” by `need` (tags, about, note, persona, mode, workspace, weighted). |
| `circle_send` | Send `chat` / `task` / `report` / `notice` to a peer; wakes it (subject to threads/budget). `task` returns a task id; `report` with `taskId` settles it. |
| `circle_task` | `list` your open tasks (received / waiting for a report), `done` / `block` them with a note. |
| `circle_inbox` | Read your mailbox, optionally unread-only, mark read, filter by sender. |
| `circle_profile` | Read / update your own card (nickname, persona, `about`, `tags`, note) and notify peers; `refresh` re-collects the capability snapshot. |
| `circle_impression` | Set / get impression keywords about a peer. |
| `circle_relation` | List / set relation mode with a peer (setting hierarchy is user-level). |
| `circle_spawn_clone` | Create a same-persona clone session, linked with a dormant hierarchy. |
| `circle_approve` | Decide a forwarded subordinate approval from the root session (`allow` / `deny`). |

Slash command: `/circle list | log <peer> [n] | mode <peer> <chat|work> [me|<peer>] | read <peer> | approve <id> <allow|deny> | config …` — also the panel’s backend.

## Storage

Everything lives under `$DSH_HOME/storages/persona-circle/` (override with `storageDir` in the plugin config):

| File | Content |
|---|---|
| `cards.json` | Session cards + `next`. |
| `relations.json` | `mode`, `superiorId`, `origin`, `dormant` per pair. |
| `impressions.json` | Keywords and notes. |
| `threads.json` | Dialog threads (`hops`, `closedAt`, …). |
| `tasks.json` | Work-mode tasks (`open` / `done` / `blocked`). |
| `approvals.json` | Relayed approval records. |
| `approval-delegates.json` | User-set approval delegation: `{ items: { [sessionId]: { toId, priority } } }`. |
| `settings.json` | Approval forwarding and fallback settings. |
| `inbox/<sessionId>.json` | Per-session mailbox (capped at 200 messages). |

Writes are atomic (`tmp` + rename); multiple processes can share the same directory reasonably safely.

## Tuning

Behaviour switches live in `settings.json` (written by the panel or `/circle config …`):

| Key | Default | Meaning |
|---|---|---|
| `cloneEnabled` | `false` | let agents spawn subordinate dialogs (`/circle config clone on`) |
| `approvalForward` | `true` | forward on-chain approvals to the root session |
| `approvalTaskTurnsOnly` | `true` | only forward approvals raised while working on a dispatched task |
| `approvalFallback` | `"wait"` | `wait` / `native` / `reject` when the root does not answer |
| `approvalTimeoutMs` | 5 min | how long the fallback waits |
| `approvalTrace` | `false` | append approval handler decisions to `approval-debug.log` |

`lib/config.js`:

| Key | Default | Meaning |
|---|---|---|
| `maxDialogHops` | `30` | max hops per **casual-chat** thread (work mode is unlimited) |
| `dialogCooldownMs` | 10 min | pause after a casual-chat thread hits the hop limit |
| `dialogIdleMs` | 30 min | casual-chat silence that ends a thread |
| `maxWakesPerWindow` | `20` | wake budget per session |
| `windowMs` | 10 min | budget window |
| `minPairIntervalMs` | 5 s | gap between two wakes of the same pair |
| `inboxCap` | `200` | messages kept per mailbox |
| `maxBodyChars` / `maxSendChars` | `6000` / `12000` | message body limits |

## Notes & limitations

* Sessions started by subagents (`origin: "subagent"`) are excluded from the circle.
* Persona bridging requires the Web host (it reads the persona plugin’s loopback HTTP bridge and caches results for 8 s).
* The panel is a client plugin slot contribution; it has no routing of its own.
* Reloading host code requires toggling the plugin — client code does not need it.

## License

MIT — see [LICENSE](./LICENSE).

## Changelog

* **0.7.3** — **The turn limit is now for casual chat only.** Work mode (an active superior/subordinate relation) no longer counts hops or hits the dialog cooldown — unlimited turns; non-chat messages such as task, report, approval, notice and capability updates do not consume casual-chat hops either. The casual-chat thread limit is raised from 12 to **30 hops** (`maxDialogHops`); hitting it still pauses the pair for 10 minutes, and 30 minutes of silence ends the thread. Dormant clone hierarchies remain casual chat and stay limited. Switching a relation clears that pair's old chat thread so a stale pause count is never carried into the new relation. System prompt and both READMEs updated. The per-session wake budget (at most 20 wakes per 10 minutes) and the busy check still apply to every mode.

* **0.7.2** — DSH **0.4.0-rc.1** support and a batch of robustness/quietness improvements. `engines.dsh` is now `^0.3.0-rc.2 || ^0.4.0-rc.1`, and the browser half injects the colon-qualified Cordis service key `remote:commands` required by the newer host. **Silent status polling:** the composer pill no longer runs `/circle pending` every 5 s; the host exposes a read-only, auth-protected same-origin route `GET /persona-circle/status?sessionId=…` (`lib/status.js`, `auth: 'required'`), so polling writes no session events and creates no flow item — an idle dialog no longer shifts upward every 5 seconds (opening the panel and pressing buttons still use `/circle …` commands). **Per-session pills:** badges (unread / pending approvals), auto-popup and refresh are tracked per `sessionId`, so split-view dialogs no longer steal each other's badges or open panel, and a mounted panel is not reset when another composer attaches. **Bounded stores:** `threads.json` keeps 500 dialog threads, settled tasks keep 500 entries (open tasks and their families are always kept), and decided/expired approvals keep 300 entries (pending approvals are always kept); new config keys `threadsCap`, `tasksCap`, `approvalsCap`. **Delivery & shared parsing:** a message that ends up inbox-only because the peer is busy or a wake limit was hit no longer consumes a dialog hop or corrupts thread state, passive capability notices are marked `skipped: 'passive'`, and the new shared `lib/messages.js` (`contentText` / `isHostInjectedText` / `sessionEventsOf`) gives delivery, approval turn detection, inheritance and prompt the same filter for host-injected reminders. **Inheritance & approvals:** inheriting a dialog now also carries over approval delegation (the new dialog takes the old one's own delegation if it has none; other sessions' delegations pointing at the old dialog are re-pointed to the new one, and the old entry is removed), and `circle_inherit` is listed in the built-in `chat-circle` preset allow-list and hidden in the transcript like the other circle tools. **Fixes:** `/circle config` returns the full settings view instead of a partial approval-only `settings` object that made the clone/trace toggles jump back in the panel; subagent sessions are rejected consistently by every tool; the periodic tick is non-reentrant and re-attaches loose sessions with no workspace to a workspace on each round; `circle_list` now reports live/online accurately and sorts ids naturally (S1…S10).
* **0.7.1** — inherit an old dialog: from the panel footer (or `/circle inherit <shortId>` / the `circle_inherit` tool) the current dialog can take over an older one — the old dialog is archived and hidden, its content is compressed into a summary (host compaction first, deterministic per-turn excerpt fallback) and injected into this dialog's system prompt as its own memories. **Nothing already present in the new dialog is overwritten**: a manually chosen name, existing tags/about/note and existing impressions stay; only empty fields are filled (the nickname is inherited only when it was auto-generated). **Relationships are overwritten**: every chat/work relation involving the old dialog is re-pointed to the new one (it takes the old dialog's place as superior or subordinate), replacing the new dialog's relation with the same peer while unrelated relations stay. An old dialog can be inherited only once. On inheritance the archived dialog's card is renamed to “原名（已归档）” so the original nickname is released and the new dialog can adopt it later; also fixes a host crash caused by calling the host's async `state` API synchronously during inheritance.
* **0.7.0** — ships a built-in **chat + persona circle** preset (id `chat-circle`, Loader row `preset-chat-circle`): as light as the built-in `chat` preset (web search / fetch only — no local file or shell tools) plus the circle `circle_*` tools. It installs with the bundle, can be picked for a new dialog, and can be pointed to by the QQ bot (`im-qqbot` `preset`) — the bot's default `chat` preset did not allow any circle tools, so they showed up as unknown tools there.
* **0.6.0** — first npm release (`dsh-persona-circle`); declares `engines.dsh: ^0.3.0-rc.2`, so it installs only on DSH 0.3.x. Ships the 0.5.13 approval-forwarding fix for DSH 0.3.0-rc.2 and the 0.5.14 pending-approval auto-popup reminder.
* **0.6.2** — QQ native approval for delegation: when the decision-maker of a forwarded or delegated approval is a QQ-bound session (mapped in qqbot's `~/.dsh-qqbot/model-prefs.json`) and qqbot's approval channel is online, the request is handed to qqbot's own approval card (tap ✅/❌ on the phone); if the QQ channel cannot take it, it falls back to the circle approval letter.
* **0.6.1** — Approval delegation: the user can hand a dialog's approvals to another dialog (“审批交TA” on the card, priority and cancel in the panel's “审批转交” row). Whether delegation outranks the work chain is set by that priority, and it always outranks the QQ bot's approval channel; only the user can set it, and it never cascades.
* **0.5.14** — pending-approval reminder: the Web client polls a tiny `/circle pending` signal (every 5 s, only while the page is visible); when a new approval is forwarded to the current dialog the Persona Circle panel **pops open by itself** and the composer pill turns amber (“人设圈 · 待审批 N”). Closing the panel does not re-open it for the same approval; only a new approval id alerts again. Unread counts on the pill now refresh live as well.
* **0.5.13** — approval forwarding works again on DSH 0.3.0-rc.2: the new host appends `<system-reminder>` entries as `user/message` events right after the task letter, which made the "is this a delegated work turn?" check look at a reminder instead of the task and hand the approval back to the native popup on the subordinate. The check now skips host-injected reminder messages and reads the last real user message.
* **0.5.12** — cloning is now an opt-in switch: `cloneEnabled` defaults to **off**, so an agent can no longer spawn subordinate dialogs unless the user turns on “允许分身” in the panel (or `/circle config clone on`); the refusal message says where to flip it. Approval tracing is also a switch (`/circle config trace on|off`, default off) instead of always writing `approval-debug.log`. The peer card meta line was redesigned into two rows (persona and tag chips on the first row; mode, model and relation on the second) and the panel is wider, so long model ids and tag lists no longer squeeze.
* **0.5.11** — the approval card now shows **what exactly is being approved**: the host's approval event only carries the tool name and a callId, so the plugin looks the call up and puts the command text (pwsh/bash), the file path and the first lines of what is being written/edited into both the relayed letter and the panel card, so the user can see the line of code before allowing.
* **0.5.10** — approvals only escalate for dispatched work: a permission prompt raised by the user's own conversation in a subordinate dialog is no longer forwarded to the root session (it stays as the host's native dialog); only turns started from a `kind=task` message follow the chain, and the relayed request now carries the task number. `/circle config tasksonly on|off` switches it back.
* **0.5.9** — Spawned clones show up by default: a brand-new session is *blank*, and the GUI sidebar only lists sessions that have run at least one turn, so circle_spawn_clone now sends the clone an initialization note and lets it run one turn (wake:false opts out, but then it stays hidden). The relation picker now reads from your side — none / my superior / my subordinate — and the card no longer appends the dormant parenthetical, since dormancy never changes what you can do.
* **0.5.8** — Spawned clones are attached to a workspace so they show up in the left sidebar: `circle_spawn_clone` calls `attachSession` on the cwd workspace, and a 30s tick re-attaches live sessions with no workspace. Sessions created through the API only live in the host store, so the GUI never listed them.

* **0.5.7** — `circle_spawn_clone` can pin the clone's model: pass `model` as `"provider/model"` or `{provider, model, reasoningEffort?}`; the route is validated (unknown provider/model fails before a session is left behind) and `circle_list` shows the clone's model. No commit yet.
* **0.5.6** — split tasks auto-roll up: circle_send kind=task takes parentTaskId, child tasks show progress (子任务 1/3) in circle_task and the system prompt, and when every child settles the plugin auto-reports a summary to the superior and closes the parent task, climbing the chain. No commit yet.
* **0.5.5** — approvals that climb past an intermediate session now leave it a passive `notice` in its inbox (no wake), so the middle of the chain knows where the request went; the root still decides.
* **0.5.4** — approvals follow the chain of command: a subordinate's permission prompt is forwarded up to the root session (inbox + panel buttons + `/circle approve`, agent tool `circle_approve`), intermediate sessions only get a notice, and the unanswered fallback (wait / native / reject) is switchable in the panel; also ships the 0.5.3 work flow (`circle_task`, numbered tasks, report settles).
* **0.5.3** — a minimal work flow: `circle_send kind=task` opens a numbered task (`T<n>`), `kind=report` settles it automatically, and the new `circle_task` tool lists / closes (`done`, `block`) tasks; open tasks are injected into both sides’ system prompt.
* **0.5.2** — archived dialogs are hidden from `circle_list`, the panel and the system prompt; sending to an archived session now fails with a clear "archived, cannot wake" message.
* **0.5.1** — capability awareness: `about` / `tags` + capability snapshot on cards; new `circle_find`; capability changes are broadcast passively to peers within ~30 s; system prompt shows capability summaries for work relationships; README license set to MIT.
* **0.5.0** — first public release: cards, chat/work modes, impressions, clones, cross-workspace discovery, dialog threads, Web panel.
