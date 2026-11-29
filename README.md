# vibe-telegram

Minimal Telegram client for **Mistral Vibe**, over the official **ACP** protocol (`vibe-acp`).

Send a prompt from your phone; the agent runs on your own machine, in your own repo, with your
own Vibe sign-in. No ports opened, no public URL, no API keys copied: the bot talks to
Telegram's Bot API (long polling) and to `vibe-acp` over stdio.

## Projects and sessions

A **project** is a directory inside `PROJECTS_ROOT` (default `~/vibe-project`); nothing outside it
can be selected. A **session** is a saved conversation belonging to one project.

| Command | Effect |
|---|---|
| `/projects` | list project folders, page through them, `🆕 New project` (creates the folder) |
| `/cd <path>` | same, by path (must be inside the root) |
| `/sessions` | saved conversations of the current project, newest first |
| `/sessions all` | the same across every project inside the root |
| `/new` | fresh conversation in the current project |
| `/trust` | re-open the trust prompt for a folder Vibe does not trust yet |
| `/menu` · `/menu off` | show or hide the persistent button keyboard |
| `/send <path>` | push a project file to this chat (images go as photos, rest as documents) |
| `/autosend on\|off` | whether the files the agent writes are sent automatically |

## Interface

Two ways in, same commands behind both:

- **Persistent keyboard** under the input field — deliberately only the five things worth a tap:
  `📁 Projects · 🗂 Sessions · ✨ New · ⏹ Stop`, plus a single gauge row `📊 3% · 12k/400k`. The gauge
  is the session's context; tapping it opens `/status`, where the numbers are always current.
  Telegram ties a reply keyboard to the message that carried it: delete that message and the
  keyboard goes, and the message itself can never be edited again. So the bot sends no throwaway
  refresh message — the keyboard rides on the ordinary messages it sends, and the live bubbles and
  approvals go out bare so they stay editable. The label is therefore as fresh as the last ordinary
  message; `/status` always has the exact numbers. `/menu off` hides the whole thing, remembered
  across restarts.
- **☰ command menu** — all 15 commands with descriptions, registered through `setMyCommands` at
  startup, so `/` autocompletes.

Dead ends are menus now: sending a prompt with no project open lists projects, and with no session
open lists sessions, instead of answering "no project open".

Switching to a project that has no live process shows its sessions first, with `🆕 New session` at
the top — you are never dropped into a 200-message context by accident. Opening a saved session
replays its whole history internally and posts only a short recap (last `RESUME_TAIL` messages).

Each project keeps its own agent process (model, mode, thinking are per process). `MAX_PROJECTS`
caps how many stay live; `IDLE_TIMEOUT_MIN` stops the rest. A running turn is never evicted to
make room: only idle projects are.

### One screen, many turns

Several projects can work at the same time; only the one you are looking at writes into the chat.

- **Only the focused project streams.** Its tool lines and answer bubbles are the only live
  output. The `📊` gauge and `typing…` belong to it too.
- **Switching away silences the turn, it does not stop it.** The old bubbles are frozen with
  `⏸ pindah ke background — ringkasan menyusul`, and the agent keeps working.
- **Coming back resumes the stream.** Opening a project whose turn is still running prints one
  status line (the running tool and its timer) and continues in the same bubbles — no duplicate
  messages.
- **A finished background turn reports once.** One message: project name, the head of the answer,
  the gauge, and a `↩ Buka <project>` button. The full reply is in the session when you open it.
- **Only blocking questions break through.** Approvals always arrive, tagged `· <project>`,
  because the turn is stuck until you press. Agent questions are held and posted the moment you
  open that project.
- **Files from a background turn are not sent.** They stay on disk; `/send` or opening the
  project is the way to get them.
- **`/stop` knows about turns you cannot see.** `/stop` cancels the focused one, `/stop <project>`
  a named one, `/stop all` everything; `/status` lists what is still running. `⏳` in
  `/projects` marks a project working in the background.
- **Each project remembers its own session**, so switching back lands in the same conversation
  instead of a menu.

## Features (the deliberate minimum)

| Feature | How |
|---|---|
| Prompt from phone | any text message → `session/prompt` |
| Live streaming | assistant text + tool-call lines in one message, edited as it runs |
| Answer formatting | markdown is rendered into Telegram HTML: code fences and tables as `<pre>` (Telegram has no tables, so a table becomes a monospace grid, width-budgeted for a phone), inline `` `code` ``, `**bold**`, `*italic*`, `~~strike~~`, `[links](url)` (http/https/tg/mailto only), `## headings`, `- bullets` and `- [x]` checkboxes, `> quotes`, `---` rules. Used for answers, background summaries and session recaps |
| **Voice in** | a voice note is decoded with `ffmpeg`, transcribed by Voxtral (`/v1/audio/transcriptions`), echoed as `🎙 …` and run as a normal prompt (≤ `STT_MAX_SEC`, default 300s) |
| **Images in** | send a photo or an image document → it reaches the model as an `image` block (png/jpeg/gif/webp, ≤ 10 MB, ≤ 8 per message) |
| **Files in** | any document/video is saved to `<project>/.telegram/inbox/` (ignored through `.git/info/exclude`); text files ≤ 128 kB are embedded in the prompt, everything else is linked by path |
| **Files out** | `send_file` — a real MCP tool the agent calls itself (`src/mcp.ts`, injected through `mcpServers`, `AGENT_SEND`) — plus `/send <path>` and auto-send of the files it wrote (`AUTO_SEND`, max 3 files/20 MB per turn, deduped, never the inbox or `.git`) |
| **Waiting states** | your message gets an 👀 reaction, the chat header shows `typing…`, and every running tool carries a seconds counter (`▸ run tests · 12s`) so a slow call never looks hung |
| **Approve tools** | `session/request_permission` → inline buttons (allow once / this folder / always / deny / cancel) |
| Answer agent questions | ACP elicitation → inline buttons, and `✏️ Answer it myself` on every question (typed answer, one at a time; multi-select takes comma-separated values) |
| **Switch model** | `/model` |
| **Switch approval mode** | `/mode` (ask · accept-edits · smart-approve · auto-approve) |
| **Switch reasoning** | `/thinking` |
| **Plan mode** | `/plan` — swaps to the read-only agent profile (`plan-readonly`) |
| **Context gauge** | on the `📊` button, self-updating; `/context` and the footer of every answer print the same numbers |
| New conversation / cancel | `/new`, `/stop` · `/stop all` · `/stop <project>` |
| Commands that need an idle session | `/new`, `/model`, `/thinking`, `/mode`, `/plan`, `/agent` refuse to run under a live turn and offer ⏹ stop / 📁 pindah project / ✨ new session instead. The other commands (`/status`, `/context`, `/projects`, `/sessions`, `/send`, `/menu`, `/stop`, `/trust`, `/cd`, `/autosend`) work at any time — one table in `src/commands.ts` decides, and it also feeds the ☰ menu |
| Projects | `/projects`, `/cd` — folders inside `PROJECTS_ROOT` only |
| Sessions | `/sessions [all]`, resume with recap |

Voice transcription needs `MISTRAL_API_KEY` in `.env`; without it the bot says so instead of
failing silently. The design notes live in [`PLAN-media.md`](PLAN-media.md).

`send_file` is handed to the session as an MCP server (`mcpServers` in `session/new`), so Vibe
lists it as `mcp_telegram.send_file` and the agent calls it without being asked: the tool can
only read inside the project directory and only posts into the chat its session belongs to, and
the bot approves that one tool itself instead of sending you a button. `AGENT_SEND=0` drops the
tool entirely.

Not implemented on purpose: TTS, video frames, session browsing, revert/fork, scheduled tasks,
multi-user. Add them only when the minimal version feels limiting.

## Requirements

- Node.js ≥ 22.6 (runs the `.ts` files directly; no build step). Tested on Node 26.
- `vibe` installed and signed in, so `vibe-acp` is on `PATH`.
- A Telegram bot token from [@BotFather](https://t.me/BotFather) and your numeric user id.

## Setup

```bash
git clone <this repo> ~/vibe-project/vibe-telegram && cd ~/vibe-project/vibe-telegram
cp .env.example .env      # then edit it: token, your user id, workdir
set -a; . ./.env; set +a  # or use your shell/systemd EnvironmentFile
npm start
```

Leave `TELEGRAM_ALLOWED_USER_ID` empty and the bot refuses everyone but still tells each
sender their numeric id — that is how you find yours.

### Run it 24/7 with systemd (user service)

The unit lives in the repo, [`deploy/vibe-telegram.service`](deploy/vibe-telegram.service):

```bash
install -m 644 deploy/vibe-telegram.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now vibe-telegram
loginctl enable-linger "$USER"      # keep it running after logout
```

It sets an explicit `PATH` (both `node` and `vibe-acp` live in `~/.local/bin`, which a user
service does not inherit), loads `.env` through `EnvironmentFile`, restarts on any exit, and
sends `SIGTERM` — which the bot handles by stopping the poller and killing its agent children, so
no session lease is left behind.

```bash
systemctl --user status vibe-telegram        # state, pid, recent log
journalctl --user-unit vibe-telegram -f       # follow the log
systemctl --user restart vibe-telegram       # reload after a code change
```

No systemd? `npm run start:forever` does the same loop in a shell, appending to
`~/.local/state/vibe-telegram/bot.log` so a crash is still readable after the restart. Run only
one of the two: two pollers fight over `getUpdates`.

## Security model

- **One allowlist.** Only `TELEGRAM_ALLOWED_USER_ID` can talk to the bot; every other message
  and button press is refused and logged.
- **The bot is a shell.** It starts `vibe-acp` with your OS permissions in `VIBE_WORKDIR`.
  Anyone who controls the bot token controls that shell. Keep the token in `.env` (git-ignored)
  and never in the repo.
- **Approvals are real.** With mode `ask`, every non-allowlisted tool call becomes a button you
  must press. `auto-approve` means no button at all — use it only on a machine you would not
  mind losing.
- **No credentials copied.** The bot never reads `~/.vibe/.env`; `vibe-acp` inherits the user's
  existing sign-in.

## How it works

```
Telegram ──long poll──▶ src/main.ts ──▶ src/session.ts ──JSON-RPC/stdio──▶ vibe-acp ──▶ your repo
                          │                   │
                          └─ commands/menus    └─ session/update, request_permission, elicitation
```

- `src/acp.ts` — JSON-RPC 2.0 client, one JSON object per line, agent→client requests answered
  asynchronously so a permission prompt never blocks the reader loop.
- `src/session.ts` — one Vibe session, turn buffering and throttled message edits.
- `src/telegram.ts` — Bot API (send/edit/answer/callback/download/upload), no dependencies.
- `src/media.ts` — which file a message carries, naming, classification, auto-send filters.
- `src/mcp.ts` — the `telegram` MCP server: one `send_file` tool, stdio JSON-RPC, spawned by Vibe.
- `src/stt.ts` — voice notes → text through Voxtral, `ffmpeg` for decoding.
- `src/config.ts` — environment configuration.

## Verifying it

```bash
npm run typecheck                 # tsc --noEmit
node scripts/probe.ts ~/porto     # handshake: prints real session/new + configOptions
node scripts/smoke.ts ~/porto     # one real turn, no Telegram (small token cost)
node scripts/smoke-permission.ts ~/porto   # approval path, presses the button itself
node scripts/smoke-projects.ts    # pool reuse, session listing, resume/lease, trust
node scripts/smoke-media.ts       # media rules: file picking, naming, classification (offline)
node scripts/smoke-stt.ts         # voice → text against Voxtral (speech synthesised with ffmpeg)
node scripts/smoke-attach.ts      # image + embedded resource blocks against a real agent (1 call)
node scripts/smoke-question.ts    # multi-question wizard, multi-select, free text, cancel (offline)
node scripts/smoke-flush.ts       # 429 backoff, no duplicate live message (offline)
node scripts/smoke-background.ts  # background turns, resume, held question, eviction (offline)
node scripts/smoke-format.ts      # answer formatting: tables, inline code, bold, headings (offline)
node scripts/smoke-commands.ts    # command table: names, busy policy, registration (offline)
```

## ACP surface Vibe actually offers (verified against `vibe-acp` 3.1.5)

`initialize` → `agentCapabilities`: `loadSession`, `promptCapabilities.image`,
`sessionCapabilities.list/fork/close`.
`session/new` → `sessionId`, `modes` (the four approval policies), `configOptions`
with ids **`mode`**, **`agent`**, **`model`**, **`thinking`**, plus `_meta.workspace_trust`.
`session/set_config_option`, `session/set_mode`, `session/prompt`, `session/cancel`,
`session/list` (titles + cwd), `session/fork`, `session/close`.
Agent→client: `session/update` (incl. `usage_update.used/.size`), `session/request_permission`,
`elicitation/create`.

## Roadmap (when it starts to hurt)

1. Queued prompts while a turn runs (Vibe steers them into the running turn).
2. Rename / delete / fork from `/sessions` (`session/set_title`, `session/delete`, `session/fork`).
3. Photo/text-file attachments (`promptCapabilities.image` is already advertised).
4. `/model` paging once the model list grows.
5. Voice: transcribe on the bot side, then send text (Vibe's own dictation is app-server only).

## Gotchas found in practice

- **A dead agent no longer wedges the bot.** When `vibe-acp` exits (crash, OOM, killed), every
  ACP call fails fast and the project is dropped, so your next message starts a fresh process and
  resumes the same session. Before, requests waited forever and the bot looked dead until it was
  restarted by hand.
- **A session has a lease.** Loading one that another `vibe-acp` process (or a terminal CLI) holds
  fails with `Session is already open`. The bot reports it instead of pretending; close the other
  client first. Stopping a process is awaited (`killAndWait`) so the lease is released before reuse.
- **Trust is only offered where it means something.** Vibe exposes decisions (`trust_cwd`,
  `trust_repo`, `decline`) only for folders that carry project config (`AGENTS.md`, `.vibe/`).
  A plain folder has nothing to trust, so the bot stays quiet.
- **`session/load` replays everything.** Never render the replay as chat; collect it into the recap.
- **Voice is transcribed on the bot side.** `promptCapabilities.audio` is `false`, so the agent never
  receives audio; it receives the transcript. Telegram voice notes are OGG/Opus and are converted to
  16 kHz mono wav before upload.
