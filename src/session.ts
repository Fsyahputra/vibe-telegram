// One Vibe session (one `vibe-acp` process) driven from one Telegram chat.
import { Acp, type ElicitationRequest, type PermissionRequest, type SessionUpdate } from './acp.ts';
import { esc } from './telegram.ts';
import type { Keyboard } from './telegram.ts';

export type Option = { value: string; name: string; description?: string };
export type ConfigOption = { id: string; name: string; currentValue: string; options: Option[] };
export type Mode = { id: string; name: string; description?: string };
export type Usage = { used: number; size: number; cost?: number };

export type CallbackHandler = (arg: string) => void | Promise<void>;

/** Shared registry so inline buttons stay tiny in callback_data. */
export class CallbackRegistry {
  private items = new Map<string, { handler: CallbackHandler; repeat: boolean }>();
  private seq = 1;
  /** `repeat` keeps the button alive for repeated presses (multi-select toggles). */
  add(handler: CallbackHandler, repeat = false): string {
    const key = String(this.seq++);
    this.items.set(key, { handler, repeat });
    return key;
  }
  async dispatch(key: string, arg: string): Promise<boolean> {
    const entry = this.items.get(key);
    if (!entry) return false;
    if (!entry.repeat) this.items.delete(key);
    await entry.handler(arg);
    return true;
  }
}

export type ReplayMessage = { role: 'user' | 'agent'; text: string };
export type Replay = { title?: string; messages: ReplayMessage[] };
export type SessionSummary = { sessionId: string; cwd: string; title?: string; updatedAt?: string };

export type SessionPorts = {
  send(html: string, keyboard?: Keyboard): Promise<number>;
  edit(messageId: number, html: string, keyboard?: Keyboard): Promise<void>;
  editMarkup(messageId: number, keyboard?: Keyboard, html?: string): Promise<void>;
  streamIntervalMs: number;
};

export class VibeSession {
  private acp!: Acp;
  sessionId: string | null = null;
  configs = new Map<string, ConfigOption>();
  modes: { current: string; available: Mode[] } = { current: '', available: [] };
  usage: Usage = { used: 0, size: 0 };
  busy = false;
  /** `trusted`, `untrusted`, … as reported by Vibe for this workspace. */
  trust: string | null = null;
  /** Vibe's `workspace_trust.details`: set only when a trust decision can be made. */
  trustDetails: unknown = null;

  private draft = '';
  private tools: string[] = [];
  private toolIndex = new Map<string, number>();
  private toolTitles = new Map<string, string>();
  private liveId: number | null = null;
  private lastFlush = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private replaying = false;
  private replayBuffer: Replay | null = null;

  private bin: string;
  cwd: string;
  private ports: SessionPorts;
  private registry: CallbackRegistry;
  private log: (line: string) => void;

  constructor(
    bin: string,
    cwd: string,
    ports: SessionPorts,
    registry: CallbackRegistry,
    log: (line: string) => void,
  ) {
    this.bin = bin;
    this.cwd = cwd;
    this.ports = ports;
    this.registry = registry;
    this.log = log;
  }

  async connect(): Promise<void> {
    this.acp = new Acp(this.cwd, this.bin, {
      onUpdate: (u) => this.onUpdate(u),
      onPermission: (req) => this.onPermission(req),
      onElicitation: (req) => this.onElicitation(req),
      onLog: this.log,
    });
    await this.acp.initialize();
  }

  async newSession(): Promise<void> {
    if (this.sessionId && this.acp.opened.has(this.sessionId)) {
      await this.acp.closeSession(this.sessionId).catch(() => undefined);
    }
    const res = await this.acp.newSession(this.cwd);
    this.sessionId = res.sessionId as string;
    this.applyConfigOptions(res.configOptions ?? []);
    if (res.modes) {
      this.modes = {
        current: res.modes.currentModeId,
        available: (res.modes.availableModes ?? []).map((m: any) => ({ id: m.id, name: m.name, description: m.description })),
      };
    }
    this.setTrust(res._meta?.workspace_trust);
    this.log(`session ${this.sessionId} ready in ${this.cwd} (trust: ${this.trust ?? 'unknown'})`);
  }

  private applyConfigOptions(options: any[]) {
    for (const o of options) {
      if (o.type === 'select') this.configs.set(o.id, { id: o.id, name: o.name, currentValue: o.currentValue, options: o.options ?? [] });
    }
  }

  /** Open a saved session, swallowing the history replay into a compact transcript. */
  async resume(sessionId: string): Promise<Replay> {
    if (this.acp.opened.has(sessionId)) {
      // Already open in this process: switching is free, and Vibe refuses a second open.
      this.sessionId = sessionId;
      return { messages: [] };
    }
    if (this.sessionId && this.acp.opened.has(this.sessionId)) {
      // Free the previous session in this process before loading another.
      await this.acp.closeSession(this.sessionId).catch(() => undefined);
    }
    this.replayBuffer = { messages: [] };
    this.replaying = true;
    try {
      this.sessionId = sessionId;
      const res = await this.acp.loadSession(this.cwd, sessionId);
      if (res?.configOptions) this.applyConfigOptions(res.configOptions);
      if (res?.modes) {
        this.modes = {
          current: res.modes.currentModeId,
          available: (res.modes.availableModes ?? []).map((m: any) => ({ id: m.id, name: m.name, description: m.description })),
        };
      }
      this.setTrust(res?._meta?.workspace_trust);
      return this.replayBuffer;
    } finally {
      this.replaying = false;
      this.replayBuffer = null;
    }
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    const res = await this.acp.listSessions(cwd);
    return (res?.sessions ?? []).map((s: any) => ({
      sessionId: s.sessionId,
      cwd: s.cwd ?? '',
      title: s.title ?? undefined,
      updatedAt: s.updatedAt ?? undefined,
    }));
  }

  private setTrust(meta: any) {
    if (!meta) return;
    if (meta.status) this.trust = String(meta.status);
    this.trustDetails = meta.details ?? null;
  }

  /** The decisions Vibe advertises for this folder, e.g. ["trust_cwd","decline"]. */
  trustDecisions(): string[] {
    const d = this.trustDetails as { availableDecisions?: unknown } | null;
    const list = Array.isArray(d?.availableDecisions) ? (d!.availableDecisions as unknown[]) : [];
    return list.map(String);
  }

  /** True when Vibe actually offers a trust decision for this folder. */
  canDecideTrust(): boolean {
    return this.trust !== 'trusted' && this.trustDetails != null;
  }

  /** Ask Vibe to remember a trust decision for this workspace (persistent write). */
  async decideTrust(decision: string): Promise<string | null> {
    const res = await this.acp.ext('trust/decision', {
      sessionId: this.sessionId,
      cwd: this.cwd,
      decision,
    });
    this.trust = res?.trust_status ?? this.trust;
    this.trustDetails = res?.details ?? null;
    return this.trust;
  }

  /** Current value of a config option, e.g. "model", "thinking", "agent". */
  value(id: string): string {
    return this.configs.get(id)?.currentValue ?? '';
  }

  async setConfig(id: string, value: string): Promise<void> {
    if (!this.sessionId) return;
    const res = await this.acp.setConfigOption(this.sessionId, id, value);
    if (res?.configOptions) this.applyConfigOptions(res.configOptions);
    else {
      const opt = this.configs.get(id);
      if (opt) opt.currentValue = value;
    }
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.sessionId) return;
    await this.acp.setMode(this.sessionId, modeId);
    this.modes.current = modeId;
    const opt = this.configs.get('mode');
    if (opt) opt.currentValue = modeId;
  }

  async setPlan(on: boolean): Promise<void> {
    const agent = this.configs.get('agent');
    if (!agent) return;
    const planValue = agent.options.find((o) => /plan/i.test(o.value))?.value;
    const defaultValue = agent.options.find((o) => o.value === 'default')?.value ?? agent.options[0]?.value;
    const target = on ? planValue : defaultValue;
    if (target) await this.setConfig('agent', target);
  }

  isPlan(): boolean {
    return /plan/i.test(this.value('agent'));
  }

  async prompt(text: string): Promise<'done' | 'busy'> {
    if (this.busy || !this.sessionId) return 'busy';
    this.busy = true;
    this.draft = '';
    this.tools = [];
    this.toolIndex.clear();
    this.toolTitles.clear();
    this.liveId = null;
    try {
      await this.acp.prompt(this.sessionId, text);
      await this.flush(true);
      await this.footer();
      return 'done';
    } finally {
      this.busy = false;
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.liveId = null;
    }
  }

  stop(): void {
    if (this.sessionId) this.acp.cancel(this.sessionId);
  }

  /** Terminate the agent process; the saved session id stays valid on disk. */
  kill(): void {
    try {
      this.acp.kill();
    } catch {
      /* already gone */
    }
  }

  /** Terminate and wait, so the process releases its session leases before we reuse them. */
  async killAndWait(): Promise<void> {
    try {
      this.acp.kill();
      await this.acp.waitForExit();
    } catch {
      /* already gone */
    }
  }

  private onUpdate(u: SessionUpdate) {
    if (this.replaying && this.replayBuffer) {
      if (u.sessionUpdate === 'session_info_update') {
        this.replayBuffer.title = u.title ?? this.replayBuffer.title;
        return;
      }
      if (u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') {
        const text = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
        const role = u.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent';
        if (!text) return;
        const last = this.replayBuffer.messages.at(-1);
        if (last && last.role === role) last.text += text;
        else this.replayBuffer.messages.push({ role, text });
        return;
      }
      return;
    }
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const c = u.content;
        if (c?.type === 'text' && c.text) this.draft += c.text;
        this.scheduleFlush();
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '');
        const title = u.title ?? this.toolTitles.get(id) ?? u.kind ?? 'tool';
        if (u.title) this.toolTitles.set(id, String(u.title));
        const status = u.status ?? '';
        const icon = status === 'completed' ? '✓' : status === 'failed' ? '✗' : '▸';
        const line = `${icon} ${title}`;
        const at = this.toolIndex.get(id);
        if (at !== undefined) this.tools[at] = line;
        else {
          this.toolIndex.set(id, this.tools.length);
          this.tools.push(line);
        }
        if (this.tools.length > 8) {
          this.tools.shift();
          const shifted: [string, number][] = [...this.toolIndex].map(([k, v]) => [k, v - 1] as [string, number]).filter(([, v]) => v >= 0);
          this.toolIndex = new Map(shifted);
        }
        this.scheduleFlush();
        break;
      }
      case 'usage_update': {
        this.usage = { used: Number(u.used ?? 0), size: Number(u.size ?? 0), cost: u.cost?.amount ?? undefined };
        break;
      }
      case 'config_option_update': {
        this.applyConfigOptions(u.configOptions ?? []);
        break;
      }
      case 'current_mode_update': {
        this.modes.current = u.currentModeId;
        break;
      }
      default:
        break;
    }
  }

  private scheduleFlush() {
    const now = Date.now();
    const wait = Math.max(0, this.ports.streamIntervalMs - (now - this.lastFlush));
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush(false);
    }, wait);
  }

  private async flush(final: boolean) {
    this.lastFlush = Date.now();
    const html = this.render();
    if (!html) return;
    try {
      if (this.liveId === null) {
        this.liveId = await this.ports.send(html);
      } else {
        await this.ports.edit(this.liveId, html);
      }
    } catch (e: any) {
      this.log(`flush failed: ${e.message}`);
      if (!final) this.liveId = null;
    }
  }

  private render(): string {
    const parts: string[] = [];
    if (this.isPlan()) parts.push('<i>plan mode · read-only</i>');
    if (this.tools.length) parts.push('<i>' + this.tools.map(esc).join('\n') + '</i>');
    if (this.draft.trim()) parts.push(renderMarkdownish(this.draft));
    return parts.join('\n\n');
  }

  private async footer() {
    if (!this.liveId) return;
    const ctx = this.contextLine();
    if (!ctx) return;
    const body = this.render();
    await this.ports.edit(this.liveId, `${body}\n\n<i>${ctx}</i>`).catch(() => {});
  }

  contextLine(): string {
    const { used, size, cost } = this.usage;
    const pct = size ? Math.round((used / size) * 100) : 0;
    const money = cost ? ` · $${cost.toFixed(4)}` : '';
    return `ctx ${kilo(used)}/${kilo(size)} (${pct}%)${money} · ${this.value('mode') || this.modes.current} · ${this.value('model')} · thinking ${this.value('thinking')}${this.isPlan() ? ' · plan' : ''}`;
  }

  private async onPermission(req: PermissionRequest): Promise<Record<string, any>> {
    const id = String(req.toolCall?.toolCallId ?? '');
    const title = req.toolCall?.title ?? this.toolTitles.get(id) ?? req.toolCall?.kind ?? 'tool call';
    const input = req.toolCall?.rawInput ? previewJson(req.toolCall.rawInput) : '';
    const lines = [`🔐 <b>Approval needed</b>`, `<b>${esc(title)}</b>`];
    if (input) lines.push(`<pre>${esc(input)}</pre>`);

    const messageId = await this.ports.send(lines.join('\n'));
    return new Promise((resolve) => {
      const keyboard: Keyboard = chunk(
        req.options.map((o) => {
          const key = this.registry.add(async (arg) => {
            if (arg === 'selected') resolve({ outcome: { outcome: 'selected', optionId: o.optionId } });
            if (arg === 'cancel') resolve({ outcome: { outcome: 'cancelled' } });
            await this.ports.editMarkup(messageId, undefined, `<b>${esc(title)}</b>\n<i>${esc(o.name)}</i>`);
          });
          return { text: label(o.kind, o.name), callback_data: `cb:${key}:selected` };
        }),
        2,
      );
      // A cancel button, so a stuck prompt can never block the session.
      const cancelKey = this.registry.add(async (arg) => {
        if (arg === 'cancel') resolve({ outcome: { outcome: 'cancelled' } });
        await this.ports.editMarkup(messageId, undefined, `<b>${esc(title)}</b>\n<i>cancelled</i>`);
      });
      keyboard.push([{ text: '✖ Cancel', callback_data: `cb:${cancelKey}:cancel` }]);
      void this.ports.editMarkup(messageId, keyboard);
    });
  }

  private async onElicitation(req: ElicitationRequest): Promise<Record<string, any>> {
    // Vibe sends `{ message, mode: { sessionId, toolCallId, requestedSchema } }`.
    const scope = (req as any).mode ?? req;
    const schema = scope.requestedSchema ?? (req as any).requestedSchema ?? {};
    const props: Record<string, any> = schema.properties ?? {};
    const keys = Object.keys(props);

    const answer: Record<string, any> = {};
    const selected: Record<string, Set<string>> = {};

    const header = ['❓ <b>Question</b>'];
    for (const key of keys) {
      const p = props[key] ?? {};
      header.push(`\n<b>${esc(p.title || key)}</b>`);
      if (p.description && p.description !== p.title) header.push(esc(String(p.description)));
    }

    let resolveAnswer!: (v: Record<string, any>) => void;
    const done = new Promise<Record<string, any>>((r) => (resolveAnswer = r));
    let messageId = await this.ports.send(header.join('\n'));

    const complete = async () => {
      if (!keys.every((k) => answer[k] !== undefined)) return;
      await this.ports.editMarkup(messageId, []);
      resolveAnswer({ action: 'accept', content: answer });
    };

    const rows: Keyboard = [];
    for (const key of keys) {
      const p = props[key] ?? {};
      const isMulti = p.type === 'array';
      const options: { value: string; label: string }[] = (p.oneOf ?? p.items?.anyOf ?? []).map(
        (o: any, i: number) => ({ value: o.const ?? String(i), label: o.title ?? o.const ?? String(i) }),
      );

      for (const opt of options.slice(0, 16)) {
        const pressed = this.registry.add(async () => {
          if (isMulti) {
            const set = (selected[key] ??= new Set());
            set.has(opt.value) ? set.delete(opt.value) : set.add(opt.value);
            await this.ports.editMarkup(messageId, rows, statusLine(keys, selected));
            return;
          }
          answer[key] = opt.value;
          await this.ports.editMarkup(messageId, keys.length === 1 ? [] : rows, statusLine(keys, selected, answer));
          await complete();
        }, isMulti);
        rows.push([{ text: opt.label.slice(0, 60), callback_data: `cb:${pressed}:go` }]);
      }

      if (isMulti || options.length === 0) {
        const accept = this.registry.add(async () => {
          if (isMulti) answer[key] = [...(selected[key] ?? [])];
          await this.ports.editMarkup(messageId, keys.length === 1 ? [] : rows, statusLine(keys, selected, answer));
          await complete();
        });
        rows.push([{ text: isMulti ? '✅ Done' : '✍️ Answer in the next message', callback_data: `cb:${accept}:go` }]);
      }
      if (options.length === 0) this.pendingTextKey = this.registry.add(async (arg) => {
        answer[key] = arg;
        await this.ports.editMarkup(messageId, keys.length === 1 ? [] : rows, statusLine(keys, selected, answer));
        await complete();
      });
    }

    void this.ports.editMarkup(messageId, rows);
    return done;
  }

  /** Set while a free-text question is open; main.ts routes the next text here. */
  pendingTextKey: string | null = null;

  /** Clear the free-text question after main.ts delivered the answer. */
  clearTextKey() {
    this.pendingTextKey = null;
  }
}

function statusLine(
  keys: string[],
  selected: Record<string, Set<string>>,
  answer: Record<string, any> = {},
): string {
  return keys
    .map((k) => {
      const a = answer[k] ?? (selected[k] ? [...selected[k]].join(', ') : '');
      return a ? `✓ ${esc(String(a))}` : `… ${esc(k)}`;
    })
    .join('\n');
}

function label(kind: string, name: string): string {
  const icon = kind.startsWith('allow') ? '✅' : '🚫';
  return `${icon} ${name}`.slice(0, 60);
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function kilo(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
}

function previewJson(value: unknown): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  } catch {
    text = String(value);
  }
  return text.length > 900 ? text.slice(0, 900) + '…' : text;
}

/** Escapes text and turns ``` fences into <pre> blocks. No other markdown. */
function renderMarkdownish(text: string): string {
  const segments = text.split('```');
  return segments
    .map((seg, i) => {
      if (i % 2 === 1) {
        const body = seg.replace(/^[a-zA-Z0-9-]*\n/, '');
        return `<pre>${esc(body)}</pre>`;
      }
      return esc(seg);
    })
    .join('');
}
