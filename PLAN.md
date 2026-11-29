# PLAN — projects & sessions

Status: **built** (see README; verified by `scripts/smoke-projects.ts`). Decisions taken: - projects root is a dedicated `~/vibe-project`; the bot never sees anything outside it
- switching to a cold project asks first (`/sessions` with `🆕 New` on top)
- reopening a session shows the last 6 messages (and `RESUME_TAIL` changes that)
- commands are `/projects` and `/sessions`

Everything below is grounded in what `vibe-acp` 3.1.5 actually exposes (verified by reading its ACP
handlers and by probing the live binary).

## 1. Vocabulary, fixed first

| Idea | What it really is in Vibe | Consequence for the bot |
|---|---|---|
| **Project** | a directory. `vibe-acp` takes no arguments; its working directory *is* the project. | Switching project = starting an agent process in another directory. |
| **Session** | a saved conversation, bound to one `cwd`, listed by `session/list`, restorable by `session/load`. | `/session` browses saved conversations of the current directory. |
| **Live session** | a `vibe-acp` child process with one active ACP session id. | One active session per chat; there is no "attach" to a terminal you already have open (separate process, separate session). |

## 2. Process model

One `vibe-acp` process per **directory**, not per session:

```
┌ bot process ────────────────────────────────┐
│  chat state: { cwd, sessionId }             │
│                                             │
│  pool: cwd ─▶ Acp (vibe-acp child)          │
│    ~/porto        ─▶ process A (session X)  │
│    ~/src/foo      ─▶ process B (session Y)  │
└─────────────────────────────────────────────┘
```

- Switching back to a recently used directory reuses its process (instant, keeps model/mode).
- Idle processes are killed after `IDLE_TIMEOUT_MIN` (default 30) to bound memory; the session id
  is kept, so returning re-`session/load`s it.
- Cap: at most `MAX_PROJECTS` (default 3) live processes, least-recently-used evicted.

## 3. `/project` — pick a directory

Commands: `/project`, `/project <path>`, `/cd <path>` (alias).

The menu has three sources, in this order:

1. **Recent** — last 5 directories used by this chat, from `state.json`. One tap.
2. **Roots** — `VIBE_ROOTS` (default `~/src`, plus the current `VIBE_WORKDIR`), browsed one level
   at a time with `📁 up` / `📁 refresh` / tap-to-enter. No free-text filesystem explorer.
3. **Explicit** — `/cd ~/src/foo` or `/project /abs/path`.

Rules:

- A path must be inside one of `VIBE_ROOTS` (after `realpath`). Anything else: refused with the
  reason. This is the point of using roots instead of a generic browser: the bot is a shell.
- Must exist and be a directory.
- **Trust**: after `session/new`, the response carries `_meta.workspace_trust.status`. If it is not
  `trusted`, the bot says so and offers a `🔓 Trust this folder` button, which calls the ACP
  extension `trust/decision` (requires the session id, which is why the button lives on that
  message). Declining keeps the session working but without the folder's project config.
- A directory with a `.git` is labelled `git:<branch>`; a directory with `AGENTS.md` gets `·AGENTS`.
- Switching directory: if the target already has a live process, re-attach and show its current
  session; otherwise ask what to open (see §5).

## 4. `/session` — browse saved conversations

`session/list` (Vibe accepts `cwd`; omitting it lists **every** directory):

- `/session` → sessions of the **current** directory, newest first, 8 per page.
  Row: `● title` (● = currently open) + `updatedAt` as relative time (`2h ago`).
  Buttons: tap row → open, `‹ ›` pages, `🆕 New here`, `🌐 All projects`, `✖ Close`.
- `/session all` → same list across all directories; each row prefixed with the project's folder
  name. Tapping one switches project first, then opens it.

Opening = `session/load { sessionId, cwd, mcpServers: [] }`:

- The agent replays the **entire** history as `session/update` notifications. The bot must not
  spam the chat with it: it collects the replay, then posts a short recap — the last N messages
  (N = `RESUME_TAIL`, default 6) as one collapsed block: `user →` / `agent →` lines, truncated —
  plus a footer `resumed · 42 messages · model · mode`.
- Model/mode/thinking come back from the loaded session's own `configOptions`.
- While the replay is running the chat shows `⏳ restoring <title>…` and input is refused.

Other session actions (phase 2, one-line additions once the above works):

| Action | ACP call |
|---|---|
| rename | `session/set_title` |
| delete | `session/delete` (with a confirm button) |
| fork current | `session/fork` (branch off, original untouched) |
| close without deleting | `session/close` |

## 5. The one subtle interaction: directory switch vs open mode

When you move to a directory that has no live process, there are two reasonable behaviours, and
they feel very different:

- **A. Continue automatically** — open the most recent session in that directory. Fast, matches
  "resume where I left off", but you may land in a 200-message context you did not want to pay for.
- **B. Ask** — show `/session` for that directory first, with `🆕 New` at the top. One extra tap,
  no surprise costs.

Recommendation: **B**, with A as a setting (`PROJECT_OPEN_MODE=last|ask`), because context is money.

## 6. State

`~/.config/vibe-telegram/state.json`:

```json
{
  "chats": {
    "123456789": { "cwd": "/home/fadhil/porto", "sessionId": "…", "recent": ["/home/fadhil/porto", "/home/fadhil/vibe-project/vibe-telegram"] }
  }
}
```

Written on every switch, read at startup. Survives bot restarts; a session id whose directory no
longer exists is dropped with a warning (Vibe hides sessions from gone folders too).

## 7. Work breakdown

| Step | Content | Test |
|---|---|---|
| 1 | `ProjectPool` (spawn/kill/reuse per cwd, LRU + idle) | two dirs, switch back and forth, processes reused |
| 2 | `/project` menu: recents + roots browser + `/cd` | refuse `/etc`, accept `~/src/x` |
| 3 | trust status + `trust/decision` button | untrusted dir shows the button, status flips |
| 4 | `/session` list (per dir + `all`), pagination | titles and times match `session/list` JSON |
| 5 | open via `session/load` + recap rendering | reopen a smoke session, recap shows real tail |
| 6 | state.json persistence | restart bot, chat still in the same project |
| 7 | phase 2: rename/delete/fork | buttons call the right method |

Effort is concentrated in 1 and 5; the menus are mechanical once the pool exists.

## 8. What stays out

- No attach to a terminal session that is already running (different process, not supported by Vibe).
- No file browsing outside `VIBE_ROOTS`.
- No multi-user: one allowlisted chat id leases the whole pool.
