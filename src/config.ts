// Configuration. Everything comes from the environment (or a .env loaded by the shell).
// Nothing here ever reads ~/.vibe/.env — the bot inherits the Vibe sign-in of the user it runs as.
import os from 'node:os';
import path from 'node:path';

function optional(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

function required(name: string): string {
  const v = optional(name);
  if (!v) {
    console.error(`[config] missing required environment variable ${name}`);
    process.exit(1);
  }
  return v;
}

export function expandHome(p: string): string {
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function num(name: string, fallback: number): number {
  const v = optional(name);
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

const home = os.homedir();

export const config = {
  /** Bot token from @BotFather. Required. */
  token: required('TELEGRAM_BOT_TOKEN'),
  /** Comma-separated numeric Telegram user IDs allowed to use the bot. Required. */
  allowedUserIds: required('TELEGRAM_ALLOWED_USER_ID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  /**
   * The only directory the bot will ever work in. Every project is a direct
   * subdirectory of it, and nothing outside it can be selected.
   */
  projectsRoot: path.resolve(expandHome(optional('PROJECTS_ROOT') ?? '~/vibe-project')),

  /** The ACP agent binary. */
  vibeBin: optional('VIBE_BIN') ?? 'vibe-acp',
  /** Optional startup overrides for a fresh session. */
  startModel: optional('VIBE_MODEL'),
  startMode: optional('VIBE_MODE'),
  startThinking: optional('VIBE_THINKING'),
  /** The agent profile used for plan mode. */
  planAgent: optional('VIBE_PLAN_AGENT') ?? 'plan-readonly',

  /** Live agent processes kept at once; least recently used is stopped. */
  maxProjects: num('MAX_PROJECTS', 3),
  /** Stop an idle agent process after this long (minutes). */
  idleTimeoutMin: num('IDLE_TIMEOUT_MIN', 30),
  /** Chat messages restored when opening a saved session. */
  resumeTail: num('RESUME_TAIL', 6),
  /** How often the live message is edited while a turn streams, in ms. */
  streamIntervalMs: num('STREAM_INTERVAL_MS', 1500),
  /** How often the context gauge on the persistent button is refreshed (seconds). */
  menuRefreshSec: num('MENU_REFRESH_SEC', 60),
  /** Where a project keeps files received from Telegram, relative to the project. */
  projectInbox: optional('PROJECT_INBOX') ?? '.telegram/inbox',
  /** Telegram itself refuses bot downloads above 20 MB. */
  maxDownloadMb: num('MAX_DOWNLOAD_MB', 20),
  /** Cap for `/send` uploads (the Bot API allows 50 MB). */
  sendMaxMb: num('SEND_MAX_MB', 50),
  /** Give the agent a `send_file` tool so it can hand files to this chat itself. */
  agentSend: optional('AGENT_SEND') !== '0',
  /** Send files the agent wrote during a turn. `/autosend off` disables it per chat. */
  autoSend: optional('AUTO_SEND') !== '0',
  autoSendMax: num('AUTO_SEND_MAX', 3),
  autoSendMaxMb: num('AUTO_SEND_MAX_MB', 20),
  /** Voxtral transcription (voice notes). Without a key the feature stays off. */
  mistralApiKey: optional('MISTRAL_API_KEY'),
  sttModel: optional('STT_MODEL') ?? 'voxtral-mini-latest',
  sttLanguage: optional('STT_LANGUAGE'),
  sttMaxSec: num('STT_MAX_SEC', 300),
  sttAutoPrompt: optional('STT_AUTO_PROMPT') !== '0',
  /** Binary used to convert Telegram's OGG/Opus before transcription. */
  ffmpegBin: optional('FFMPEG_BIN') ?? 'ffmpeg',
  /** Where chat state is persisted. */
  statePath: path.resolve(expandHome(optional('STATE_FILE') ?? path.join(home, '.config', 'vibe-telegram', 'state.json'))),
};
