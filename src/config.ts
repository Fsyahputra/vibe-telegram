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
  /** Where chat state is persisted. */
  statePath: path.resolve(expandHome(optional('STATE_FILE') ?? path.join(home, '.config', 'vibe-telegram', 'state.json'))),
};
