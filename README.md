# vibe-telegram

Minimal Telegram client for **Mistral Vibe**, over the official **ACP** protocol (`vibe-acp`).

Send a prompt from your phone; the agent runs on your own machine, in your own repo, with your
own Vibe sign-in. No ports opened, no public URL, no API keys copied: the bot talks to
Telegram's Bot API (long polling) and to `vibe-acp` over stdio.

## Features (the deliberate minimum)

| Feature | How |
|---|---|
| Prompt from phone | any text message → `session/prompt` |
| Live streaming | assistant text + tool-call lines in one message, edited as it runs |
| **Approve tools** | `session/request_permission` → inline buttons (allow once / this folder / always / deny / cancel) |
| Answer agent questions | ACP elicitation → inline buttons, or free text as the next message |
| **Switch model** | `/model` |
| **Switch approval mode** | `/mode` (ask · accept-edits · smart-approve · auto-approve) |
| **Switch reasoning** | `/thinking` |
| **Plan mode** | `/plan` — swaps to the read-only agent profile (`plan-readonly`) |
| **Context gauge** | `/context`, plus a footer under every answer: `ctx 12k/400k (3%) · mode · model · thinking` |
| New conversation / cancel | `/new`, `/stop` |

Not implemented on purpose: file attachments, voice, session browsing, revert/fork, scheduled
tasks, multi-user. Add them only when the minimal version feels limiting.

## Requirements

- Node.js ≥ 22.6 (runs the `.ts` files directly; no build step). Tested on Node 26.
- `vibe` installed and signed in, so `vibe-acp` is on `PATH`.
- A Telegram bot token from [@BotFather](https://t.me/BotFather) and your numeric user id.

## Setup

```bash
git clone <this repo> ~/src/vibe-telegram && cd ~/src/vibe-telegram
cp .env.example .env      # then edit it: token, your user id, workdir
set -a; . ./.env; set +a  # or use your shell/systemd EnvironmentFile
npm start
```

Leave `TELEGRAM_ALLOWED_USER_ID` empty and the bot refuses everyone but still tells each
sender their numeric id — that is how you find yours.

### Run it 24/7

```bash
# ~/.config/systemd/user/vibe-telegram.service
[Unit]
Description=Vibe Telegram bridge
After=network-online.target

[Service]
WorkingDirectory=%h/src/vibe-telegram
EnvironmentFile=%h/src/vibe-telegram/.env
ExecStart=/usr/bin/env node src/main.ts
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

`systemctl --user enable --now vibe-telegram` (then `loginctl enable-linger $USER` so it
survives logout).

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
- `src/telegram.ts` — Bot API (send/edit/answer/callback), no dependencies.
- `src/config.ts` — environment configuration.

## Verifying it

```bash
npm run typecheck                 # tsc --noEmit
node scripts/probe.ts ~/porto     # handshake: prints real session/new + configOptions
node scripts/smoke.ts ~/porto     # one real turn, no Telegram (small token cost)
node scripts/smoke-permission.ts ~/porto   # approval path, presses the button itself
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

1. `/sessions` + resume via `session/list` and `session/load`.
2. Queued prompts while a turn runs (Vibe steers them into the running turn).
3. Photo/text-file attachments (`promptCapabilities.image` is already advertised).
4. `/models`-style paging once the model list grows.
5. Voice: transcribe on the bot side, then send text (Vibe's own dictation is app-server only).
