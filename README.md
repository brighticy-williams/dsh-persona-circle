# dsh-persona-circle

> 中文文档：[README.zh-CN.md](./README.zh-CN.md)

**Persona Circle** (人设圈) lets the conversations (sessions) inside one DeepSeek Harness instance talk to each other. Every session gets a card — short id, nickname, persona, capabilities — and can message, befriend, delegate to, or clone other sessions.

> Status: **0.5.2 — experimental / test release.** Host + Web panel work, but the API and the storage format may still change between 0.x versions.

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

### Impressions

Up to 8 keywords per peer plus a one-line note. The system prompt tells each agent to start from the impression and only read the raw history when necessary.

### Clones

`circle_spawn_clone` creates a new session with the same agent preset / working directory, copies the caller's session-level persona choice, names it `nickname#2`, and records a dormant superior/subordinate relation. It is **not woken up** — opening that conversation costs nothing, and it already sees its own card in its system prompt.

### Cross-workspace discovery

The address book is not limited to sessions that happen to be running:

* `sessionQuery.listSessions()` is scanned (15 s TTL), so sessions from other workspaces show up as **cold cards**.
* Sending to a cold session wakes it: `sessionController.prompt()` resumes it on demand.
* Cards are grouped by workspace in the panel, with your own workspace expanded and the rest collapsed by default.

### Dialog threads (anti-spam that still allows a dialog)

Wakes are the expensive part, so they are governed by a per-pair thread:

* A thread allows up to **12 hops** (`maxDialogHops`). After that both sides get a “paused” hint — messages still land in the inbox, but do not wake the peer.
* After a **10-minute cooldown** the next message opens a *new* thread with a fresh counter.
* **30 minutes** of silence also ends the thread.
* The wake budget is **20 wakes / 10 minutes** per session; the 5-second per-pair gap only applies to the first hop of a thread, so a real conversation is never throttled mid-sentence.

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
* buttons to switch chat / “I am superior” / “I am subordinate”;
* expandable message log, “mark read”, “jump to that conversation”.

The panel talks to the host through a session command (`/circle …`), so it needs no private RPC channel.

## Install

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
| `circle_send` | Send `chat` / `task` / `report` / `notice` to a peer; wakes it (subject to threads/budget). |
| `circle_inbox` | Read your mailbox, optionally unread-only, mark read, filter by sender. |
| `circle_profile` | Read / update your own card (nickname, persona, `about`, `tags`, note) and notify peers; `refresh` re-collects the capability snapshot. |
| `circle_impression` | Set / get impression keywords about a peer. |
| `circle_relation` | List / set relation mode with a peer (setting hierarchy is user-level). |
| `circle_spawn_clone` | Create a same-persona clone session, linked with a dormant hierarchy. |

Slash command: `/circle list | log <peer> [n] | mode <peer> <chat|work> [me|<peer>] | read <peer>` — also the panel’s backend.

## Storage

Everything lives under `$DSH_HOME/storages/persona-circle/` (override with `storageDir` in the plugin config):

| File | Content |
|---|---|
| `cards.json` | Session cards + `nextShortId`. |
| `relations.json` | `mode`, `superiorId`, `origin`, `dormant` per pair. |
| `impressions.json` | Keywords and notes. |
| `threads.json` | Dialog threads (`hops`, `closedAt`, …). |
| `wakes.json` | Wake budget timestamps. |
| `inbox/<sessionId>.json` | Per-session mailbox (capped at 200 messages). |

Writes are atomic (`tmp` + rename); multiple processes can share the same directory reasonably safely.

## Tuning

`lib/config.js`:

| Key | Default | Meaning |
|---|---|---|
| `maxDialogHops` | `12` | messages per dialog thread before pausing |
| `dialogCooldownMs` | 10 min | pause after the hop limit |
| `dialogIdleMs` | 30 min | silence that ends a thread |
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

* **0.5.2** — archived dialogs are hidden from `circle_list`, the panel and the system prompt; sending to an archived session now fails with a clear "archived, cannot wake" message.
* **0.5.1** — capability awareness: `about` / `tags` + capability snapshot on cards; new `circle_find`; capability changes are broadcast passively to peers within ~30 s; system prompt shows capability summaries for work relationships; README license set to MIT.
* **0.5.0** — first public release: cards, chat/work modes, impressions, clones, cross-workspace discovery, dialog threads, Web panel.
