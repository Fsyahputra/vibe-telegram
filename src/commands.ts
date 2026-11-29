// The bot's commands, in one place: the ☰ menu is registered from here, and so is the rule about
// which commands may run while a turn is working.
//
// A command that only reads (status, context, menus) is safe. A command that changes the session
// itself is not: ACP has one turn at a time, so `/new` would pull the session out from under the
// agent and `/model` would change the identity of a conversation that is mid-answer. Those are
// refused with a way out (stop the turn, switch project, or start a fresh session).

export type BusyPolicy = 'safe' | 'needs-idle';

export type CommandSpec = {
  /** Without the slash: this is what Telegram's command menu wants. */
  name: string;
  description: string;
  busy: BusyPolicy;
};

export const COMMANDS: CommandSpec[] = [
  { name: 'projects', description: 'Pick a project folder (or create one)', busy: 'safe' },
  { name: 'sessions', description: 'Saved conversations of this project', busy: 'safe' },
  { name: 'new', description: 'Start a fresh conversation', busy: 'needs-idle' },
  { name: 'model', description: 'Switch model', busy: 'needs-idle' },
  { name: 'thinking', description: 'Switch reasoning effort', busy: 'needs-idle' },
  { name: 'mode', description: 'Switch approval mode', busy: 'needs-idle' },
  { name: 'plan', description: 'Toggle read-only plan mode', busy: 'needs-idle' },
  { name: 'agent', description: 'Switch agent profile', busy: 'needs-idle' },
  { name: 'context', description: 'Context gauge for this session', busy: 'safe' },
  { name: 'send', description: 'Send a file from the project to this chat', busy: 'safe' },
  { name: 'autosend', description: 'Auto-send files the agent writes (on/off)', busy: 'safe' },
  { name: 'status', description: 'Project, session, model, mode', busy: 'safe' },
  { name: 'stop', description: 'Cancel a running turn (all, or a project name)', busy: 'safe' },
  { name: 'trust', description: 'Re-open the folder trust prompt', busy: 'safe' },
  { name: 'cd', description: 'Open a project by path', busy: 'safe' },
  { name: 'menu', description: 'Show or hide the button menu', busy: 'safe' },
  { name: 'help', description: 'How this bot works', busy: 'safe' },
];

const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));

/** What Telegram's `setMyCommands` takes. */
export function telegramCommands(): { command: string; description: string }[] {
  return COMMANDS.map(({ name, description }) => ({ command: name, description }));
}

/**
 * True when the command must wait for the running turn to finish. Unknown commands return false:
 * they are answered with "unknown command" either way, and blocking them would hide that.
 */
export function needsIdle(command: string): boolean {
  const name = command.trim().replace(/^\//, '').replace(/@.*$/, '').toLowerCase();
  return BY_NAME.get(name)?.busy === 'needs-idle';
}

/** The policy of a known command, for tests and for `/help`. */
export function busyPolicy(command: string): BusyPolicy | undefined {
  return BY_NAME.get(command.trim().replace(/^\//, '').replace(/@.*$/, '').toLowerCase())?.busy;
}
