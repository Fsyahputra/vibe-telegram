// Chat state: which project a chat is in, which session it had open, recent projects.
// Small JSON file, written synchronously on every change (it is tiny and rarely written).
import fs from 'node:fs';
import path from 'node:path';

export type ChatState = {
  cwd?: string;
  sessionId?: string;
  recent: string[];
  /** The session each project was last on, so switching back is instant instead of a menu. */
  sessions?: Record<string, string>;
  /** True once the user ran /menu off, so a restart does not bring it back. */
  menuHidden?: boolean;
  /** `/autosend off` sets this to false; unset means "use the config default". */
  autoSend?: boolean;
  /** ISO timestamp of the turn currently running; survives a crash so the restart can be reported. */
  turnStartedAt?: string;
};

type File = { chats: Record<string, ChatState> };

export class StateStore {
  private data: File = { chats: {} };
  private path: string;

  constructor(file: string) {
    this.path = file;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as File;
      if (parsed && typeof parsed === 'object' && parsed.chats) this.data = parsed;
    } catch {
      /* first run */
    }
  }

  get(chatId: number): ChatState {
    return this.data.chats[String(chatId)] ?? { recent: [] };
  }

  patch(chatId: number, patch: Partial<ChatState>): ChatState {
    const key = String(chatId);
    const current = this.data.chats[key] ?? { recent: [] };
    const next: ChatState = { ...current, ...patch };
    if (patch.cwd) {
      next.recent = [patch.cwd, ...(current.recent ?? []).filter((p) => p !== patch.cwd)].slice(0, 5);
    }
    if (patch.sessionId) {
      next.sessions = { ...(current.sessions ?? {}), ...(next.cwd ? { [next.cwd]: patch.sessionId } : {}) };
    }
    this.data.chats[key] = next;
    this.save();
    return next;
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.path), { recursive: true });
      fs.writeFileSync(this.path, JSON.stringify(this.data, null, 2) + '\n');
    } catch (e: any) {
      console.error(`[state] save failed: ${e.message}`);
    }
  }
}
