// Configuration. Everything comes from the environment (or a .env loaded by the shell).
// Nothing here ever reads ~/.vibe/.env — the bot inherits the Vibe sign-in of the user it runs as.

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

export const config = {
  /** Bot token from @BotFather. Required. */
  token: required('TELEGRAM_BOT_TOKEN'),
  /** Comma-separated numeric Telegram user IDs allowed to use the bot. Required. */
  allowedUserIds: required('TELEGRAM_ALLOWED_USER_ID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  /** Directory the Vibe session runs in. */
  cwd: optional('VIBE_WORKDIR') ?? process.cwd(),
  /** The ACP agent binary. */
  vibeBin: optional('VIBE_BIN') ?? 'vibe-acp',
  /** Optional startup overrides, applied once to a fresh session. */
  startModel: optional('VIBE_MODEL'),
  startMode: optional('VIBE_MODE'),
  startThinking: optional('VIBE_THINKING'),
  /** The agent profile used for plan mode. */
  planAgent: optional('VIBE_PLAN_AGENT') ?? 'plan-readonly',
  /** How often the live message is edited while a turn streams, in ms. */
  streamIntervalMs: Number(optional('STREAM_INTERVAL_MS') ?? 1500),
};
