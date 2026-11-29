// One Vibe session (one `vibe-acp` process) driven from one Telegram chat.
import path from 'node:path';
import { Acp, type ElicitationRequest, type PermissionRequest, type SessionUpdate } from './acp.ts';
import { esc } from './telegram.ts';
import type { Keyboard } from './telegram.ts';

export type Option = { value: string; name: string; description?: string };
export type ConfigOption = { id: string; name: string; currentValue: string; options: Option[] };
export type Mode = { id: string; name: string; description?: string };
export type Usage = { used: number; size: number; cost?: number };

/** How Vibe names a tool from the `telegram` MCP server, e.g. `mcp_telegram.send_file`. */
const OWN_TOOL_PREFIX = 'mcp_telegram.';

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

/**
 * One attachment in a prompt, mapped to the ACP content blocks Vibe actually accepts:
 * `image` (vision), `resource_link` (a path the agent opens itself), `text` (embedded content).
 */
export type PromptAttachment =
  | { kind: 'image'; mimeType: string; data: string }
  | { kind: 'resource'; uri: string; name: string; mimeType?: string; size?: number }
  | { kind: 'text'; uri: string; mimeType?: string; text: string };

export type PromptInput = { text: string; attachments?: PromptAttachment[] };

/** Turn a prompt into the ACP content blocks `session/prompt` expects. */
function promptBlocks(input: PromptInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  if (input.text) blocks.push({ type: 'text', text: input.text });
  for (const a of input.attachments ?? []) {
    if (a.kind === 'image') blocks.push({ type: 'image', mimeType: a.mimeType, data: a.data });
    else if (a.kind === 'resource')
      blocks.push({
        type: 'resource_link',
        uri: a.uri,
        name: a.name,
        ...(a.mimeType ? { mimeType: a.mimeType } : {}),
        ...(a.size !== undefined ? { size: a.size } : {}),
      });
    else
      blocks.push({
        type: 'resource',
        resource: { uri: a.uri, ...(a.mimeType ? { mimeType: a.mimeType } : {}), text: a.text },
      });
  }
  return blocks;
}

/** One tool call as it is shown in the live message. */
type LiveTool = { id: string; title: string; status: string; startedAt: number; endedAt?: number };

export type SessionPorts = {
  send(html: string, keyboard?: Keyboard): Promise<number>;
  edit(messageId: number, html: string, keyboard?: Keyboard): Promise<void>;
  editMarkup(messageId: number, keyboard?: Keyboard, html?: string): Promise<void>;
  streamIntervalMs: number;
  /** MCP servers to give the session, e.g. the bot's own `send_file` tool. */
  mcpServers?: (cwd: string) => Record<string, unknown>[];
  /**
   * True while the chat is looking at this project. Only one project is on screen; a turn that
   * runs in another one streams nowhere and reports back with a summary when it is done.
   */
  focused?: () => boolean;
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
  private tools: LiveTool[] = [];
  private toolIndex = new Map<string, number>();
  private toolTitles = new Map<string, string>();
  /** Progress bubble (plan marker + tool calls): edited in place for as long as the turn runs. */
  private activityId: number | null = null;
  /** Answer bubble: the reply itself always lands in its own message. */
  private answerId: number | null = null;
  private lastFlush = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Telegram rate-limited us: no write attempts before this timestamp. */
  private sendBlockedUntil = 0;
  private flushFails = 0;
  /** Ticks once a second while a tool call is running, so its counter visibly moves. */
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** Files the agent created or moved during this turn, in the order they appeared. */
  private touchedFiles = new Map<string, number>();
  private replaying = false;
  private replayBuffer: Replay | null = null;
  /** True while the turn runs in the background: nothing is streamed into the chat. */
  private muted = false;
  /** True once this turn spent time in the background, so main.ts knows to post a summary. */
  wasBackgrounded = false;
  /** A question the agent asked while the project was not on screen, posted when it is opened. */
  private heldQuestion: { show: () => Promise<void> } | null = null;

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

  /** Paths written by the agent in this turn; taking them clears the list. */
  takeTouchedFiles(): string[] {
    const files = [...this.touchedFiles.keys()];
    this.touchedFiles.clear();
    return files;
  }

  /** True while the agent process behind this session can still take requests. */
  isAlive(): boolean {
    return this.acp?.alive === true;
  }

  /** Why the agent died, when it did. */
  deadReason(): string | null {
    return this.acp?.status ?? null;
  }

  /** MCP servers this session gets; the bot supplies the `telegram` one (its `send_file` tool). */
  private mcpServers(): Record<string, unknown>[] {
    return this.ports.mcpServers?.(this.cwd) ?? [];
  }

  async newSession(): Promise<void> {
    if (this.sessionId && this.acp.opened.has(this.sessionId)) {
      await this.acp.closeSession(this.sessionId).catch(() => undefined);
    }
    const res = await this.acp.newSession(this.cwd, this.mcpServers());
    this.sessionId = res.sessionId as string;
    // Usage belongs to one session; a fresh one starts with an empty context.
    this.usage = { used: 0, size: 0 };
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
    this.usage = { used: 0, size: 0 };
    try {
      this.sessionId = sessionId;
      const res = await this.acp.loadSession(this.cwd, sessionId, this.mcpServers());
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

  async prompt(input: PromptInput | string): Promise<'done' | 'busy'> {
    if (this.busy || !this.sessionId) return 'busy';
    const promptInput: PromptInput = typeof input === 'string' ? { text: input } : input;
    if (!promptInput.text && !promptInput.attachments?.length) return 'busy';
    this.busy = true;
    this.draft = '';
    this.tools = [];
    this.toolIndex.clear();
    this.toolTitles.clear();
    this.touchedFiles.clear();
    this.activityId = null;
    this.answerId = null;
    this.wasBackgrounded = false;
    this.heldQuestion = null;
    // A new turn starts wherever the chat looks; the first flush re-establishes the state.
    this.muted = false;
    try {
      await this.acp.prompt(this.sessionId, promptBlocks(promptInput));
      // Nothing is running any more: freeze the counters before the final render.
      const now = Date.now();
      for (const t of this.tools) t.endedAt ??= now;
      await this.flush(true);
      await this.footer();
      return 'done';
    } finally {
      this.busy = false;
      this.cancelInteraction();
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
      if (this.ticker) clearInterval(this.ticker);
      this.ticker = null;
      this.activityId = null;
      this.answerId = null;
    }
  }

  /** True while this project is the one the chat shows. */
  isFocused(): boolean {
    return this.ports.focused?.() ?? true;
  }

  /** The reply so far, plain text, used for the summary of a background turn. */
  answerText(): string {
    return this.draft.trim();
  }

  /** The tool that is running right now, for the one-line status of a background project. */
  runningTool(): string | null {
    const running = this.tools.filter((t) => t.endedAt === undefined);
    if (!running.length) return null;
    const t = running[running.length - 1]!;
    const secs = Math.round((Date.now() - t.startedAt) / 1000);
    return `${t.title} · ${secs}s`;
  }

  /**
   * The chat moved to another project: freeze what is on screen and stop streaming. The turn
   * keeps running; main.ts posts a summary when it ends.
   */
  async goBackground(): Promise<void> {
    if (this.muted || !this.busy) return;
    this.muted = true;
    this.wasBackgrounded = true;
    await this.pauseBubbles();
  }

  /** The chat came back: stream again into the same bubbles, no duplicate messages. */
  resumeStreaming(): void {
    if (!this.busy || !this.muted) return;
    this.muted = false;
    this.lastFlush = 0;
    this.scheduleFlush(0);
  }

  /** Post the question the agent asked while this project was off screen. */
  async flushHeldQuestion(): Promise<void> {
    const held = this.heldQuestion;
    if (!held) return;
    this.heldQuestion = null;
    await held.show();
  }

  /** True when a question is waiting for this project to be opened. */
  hasHeldQuestion(): boolean {
    return this.heldQuestion !== null;
  }

  stop(): void {
    // Answer whatever is on screen first: an open question keeps the agent waiting, so a cancel
    // alone would leave the turn busy forever.
    this.cancelInteraction();
    if (this.sessionId) this.acp.cancel(this.sessionId);
  }

  /**
   * Cancel, then make sure the turn actually ends. If the agent does not let go within
   * `waitMs`, the process is killed — a wedged turn must never need a manual bot restart.
   * Returns false when the agent had to be killed.
   */
  async forceStop(waitMs = 6000): Promise<boolean> {
    this.stop();
    const deadline = Date.now() + waitMs;
    while (this.busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    if (!this.busy) return true;
    this.log(`turn in ${this.cwd} did not stop after cancel; killing the agent`);
    await this.killAndWait();
    this.busy = false;
    return false;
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
      // vibe-acp sometimes ignores SIGTERM; escalating keeps a restart from stalling for the
      // whole systemd timeout.
      if (!this.acp.alive) return;
      this.acp.forceKill();
      await this.acp.waitForExit(1500);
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
        const title = String(u.title ?? this.toolTitles.get(id) ?? u.kind ?? 'tool');
        if (u.title) this.toolTitles.set(id, title);
        const status = String(u.status ?? '');
        const kind = String(u.kind ?? '');
        const finished = status === 'completed' || status === 'failed';
        const at = this.toolIndex.get(id);
        if (at !== undefined) {
          const tool = this.tools[at]!;
          tool.title = title;
          tool.status = status;
          if (finished) tool.endedAt ??= Date.now();
          else tool.endedAt = undefined;
        } else {
          this.toolIndex.set(id, this.tools.length);
          this.tools.push({
            id,
            title,
            status,
            startedAt: Date.now(),
            endedAt: finished ? Date.now() : undefined,
          });
        }
        // `locations` names the files the agent actually touched: the basis for auto-send.
        if (finished && (kind === 'edit' || kind === 'move')) {
          for (const loc of (u.locations ?? []) as { path?: string }[]) {
            if (loc?.path) this.touchedFiles.set(String(loc.path), Date.now());
          }
        }
        if (this.tools.length > 8) {
          this.tools.shift();
          const shifted: [string, number][] = [...this.toolIndex].map(([k, v]) => [k, v - 1] as [string, number]).filter(([, v]) => v >= 0);
          this.toolIndex = new Map(shifted);
        }
        // A running tool gets a one-second ticker, so its counter visibly moves.
        if (this.hasRunningTool()) this.ensureTicker();
        this.scheduleFlush(this.hasRunningTool() ? 1000 : undefined);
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

  private scheduleFlush(intervalMs = this.ports.streamIntervalMs) {
    const wait = Math.max(0, intervalMs - (Date.now() - this.lastFlush));
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush(false);
    }, wait);
  }

  /** Start the once-a-second redraw that keeps a running tool's counter moving. */
  private ensureTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      if (this.busy && this.hasRunningTool()) this.scheduleFlush(1000);
    }, 1000);
  }

  private hasRunningTool(): boolean {
    return this.tools.some((t) => t.endedAt === undefined);
  }

  private async flush(final: boolean) {
    // The chat is looking at another project: a background turn streams nothing. The first time
    // it happens the bubbles are frozen with a note, so they never look like live output.
    if (this.muted || !this.isFocused()) {
      if (!this.muted) await this.goBackground();
      return;
    }
    // Telegram asked us to wait: stay quiet until it says so, instead of hammering it and
    // extending its own rate limit forever.
    if (Date.now() < this.sendBlockedUntil) return;
    this.lastFlush = Date.now();
    const activity = await this.write('activity', this.renderActivity());
    // Rate limited by the first write: do not burn the second one on the same wall.
    if (Date.now() < this.sendBlockedUntil) return;
    const answer = await this.write('answer', this.renderAnswer());
    if (activity && answer) this.flushFails = 0;
  }

  /** One last edit marking the bubbles as frozen, before the turn goes quiet. */
  private async pauseBubbles(): Promise<void> {
    const note = '<i>⏸ pindah ke background — ringkasan menyusul</i>';
    const activity = this.renderActivity();
    const answer = this.renderAnswer();
    if (activity && this.activityId !== null) {
      await this.ports.edit(this.activityId, `${activity}\n\n${note}`).catch(() => {});
    }
    if (answer && this.answerId !== null) {
      await this.ports.edit(this.answerId, `${answer}\n\n<i>──────────</i>\n${note}`).catch(() => {});
    }
  }

  /**
   * Write one of the two bubbles of a turn. The progress bubble is reused (it is a running log),
   * the answer bubble is opened once and then streamed into — so a reply is never smuggled into
   * the message that was already there.
   */
  private async write(kind: 'activity' | 'answer', html: string): Promise<boolean> {
    if (!html) return true;
    try {
      const id = kind === 'activity' ? this.activityId : this.answerId;
      if (id === null) {
        const sent = await this.ports.send(html);
        if (kind === 'activity') this.activityId = sent;
        else this.answerId = sent;
      } else {
        await this.ports.edit(id, html);
      }
      return true;
    } catch (e: any) {
      const wait = Number(e?.retryAfter ?? 0);
      if (wait > 0) {
        this.sendBlockedUntil = Date.now() + (wait + 1) * 1000;
        this.flushFails = 0;
        this.log(`live messages paused for ${wait}s (rate limited)`);
        return false;
      }
      this.log(`flush failed: ${e.message}`);
      // Keep the ids when they exist: the messages are still there, and re-sending would post a
      // second copy of the same turn on every retry. A failed first send leaves them null anyway.
      this.flushFails += 1;
      if (this.flushFails >= 3) {
        this.sendBlockedUntil = Date.now() + Math.min(30_000, 1000 * 2 ** this.flushFails);
        this.flushFails = 0;
        this.log('live messages paused (repeated failures)');
      }
      return false;
    }
  }

  /** What the agent is doing: plan marker and tool calls. Reused, never the answer. */
  private renderActivity(): string {
    const parts: string[] = [];
    if (this.isPlan()) parts.push('📐 <i>plan mode · read-only</i>');
    const tools = this.renderTools();
    if (tools) parts.push(tools);
    return parts.join('\n\n');
  }

  /** The reply itself, in its own bubble. */
  private renderAnswer(): string {
    return this.draft.trim() ? renderMarkdownish(this.draft) : '';
  }

  private render(): string {
    return [this.renderActivity(), this.renderAnswer()].filter(Boolean).join('\n\n');
  }

  /**
   * Tool calls live in their own quoted block, so they never blur into the answer, and a running
   * one carries a counter that ticks every second.
   */
  private renderTools(): string {
    if (!this.tools.length) return '';
    const now = Date.now();
    const lines = this.tools.map((t) => {
      const icon = t.status === 'completed' ? '✓' : t.status === 'failed' ? '✗' : '▸';
      const secs = Math.round(((t.endedAt ?? now) - t.startedAt) / 1000);
      const time = secs >= 1 ? ` · ${secs}s` : '';
      const title = t.title.length > 56 ? `${t.title.slice(0, 56)}…` : t.title;
      return `${icon} ${esc(title)}${time}`;
    });
    return `<b>⚙️ Tools</b>\n<blockquote>${lines.join('\n')}</blockquote>`;
  }

  private async footer() {
    if (this.muted || !this.isFocused()) return;
    const ctx = this.contextLine();
    if (!ctx) return;
    const answer = this.renderAnswer();
    const activity = this.renderActivity();
    const id = this.answerId ?? this.activityId;
    const body = answer || activity;
    if (id === null || !body) return;
    // A rule above the gauge keeps the numbers from reading as part of the answer.
    await this.ports.edit(id, `${body}\n\n<i>──────────</i>\n<i>${esc(ctx)}</i>`).catch(() => {});
  }

  contextLine(): string {
    const { used, size, cost } = this.usage;
    const pct = size ? Math.round((used / size) * 100) : 0;
    const money = cost ? ` · $${cost.toFixed(4)}` : '';
    return `ctx ${kilo(used)}/${kilo(size)} (${pct}%)${money} · ${this.value('mode') || this.modes.current} · ${this.value('model')} · thinking ${this.value('thinking')}${this.isPlan() ? ' · plan' : ''}`;
  }

  /** The same gauge, compact enough for a persistent keyboard button: `3% · 12k/400k`. */
  usageLabel(): string {
    const { used, size } = this.usage;
    if (!size) return 'ctx —';
    return `${Math.round((used / size) * 100)}% · ${kilo(used)}/${kilo(size)}`;
  }

  private async onPermission(req: PermissionRequest): Promise<Record<string, any>> {
    const id = String(req.toolCall?.toolCallId ?? '');
    const title = req.toolCall?.title ?? this.toolTitles.get(id) ?? req.toolCall?.kind ?? 'tool call';
    // The bot's own `send_file` tool asks for nothing: it can only post a file from inside the
    // project into this very chat, and a button on every attachment is pure friction.
    const own = req.options.find((o) => o.kind === 'allow_once');
    if (own && title.startsWith(OWN_TOOL_PREFIX)) return { outcome: { outcome: 'selected', optionId: own.optionId } };
    const input = req.toolCall?.rawInput ? previewJson(req.toolCall.rawInput) : '';
    // Always name the project: with several turns live, the button must say which one it unblocks.
    const project = `<i>· ${esc(path.basename(this.cwd))}</i>`;
    const lines = [`🔐 <b>Approval needed</b> ${project}`, `<b>${esc(title)}</b>`];
    if (input) lines.push(`<pre>${esc(input)}</pre>`);

    const messageId = await this.ports.send(lines.join('\n'));
    return new Promise((resolve) => {
      let settled = false;
      const finish = async (result: Record<string, any>, note: string) => {
        if (settled) return;
        settled = true;
        this.cancelPending = null;
        await this.ports.editMarkup(messageId, undefined, `<b>${esc(title)}</b>\n<i>${esc(note)}</i>`).catch(() => {});
        resolve(result);
      };
      // /stop must be able to break this prompt, otherwise the turn can never end.
      this.cancelPending = () => void finish({ outcome: { outcome: 'cancelled' } }, 'cancelled');

      const keyboard: Keyboard = chunk(
        req.options.map((o) => {
          const key = this.registry.add(async () => {
            await finish({ outcome: { outcome: 'selected', optionId: o.optionId } }, o.name);
          });
          return { text: label(o.kind, o.name), callback_data: `cb:${key}:selected` };
        }),
        2,
      );
      // A cancel button, so a stuck prompt can never block the session.
      const cancelKey = this.registry.add(async () => {
        await finish({ outcome: { outcome: 'cancelled' } }, 'cancelled');
      });
      keyboard.push([{ text: '✖ Cancel', callback_data: `cb:${cancelKey}:cancel` }]);
      void this.ports.editMarkup(messageId, keyboard);
    });
  }

  /**
   * One question at a time. Vibe can send several questions in one request; dumping every
   * option on screen at once made the chat unreadable (and let a wrong answer slip into the
   * wrong question), so each answer advances to the next question.
   */
  private async onElicitation(req: ElicitationRequest): Promise<Record<string, any>> {
    // Vibe sends `{ message, mode: { sessionId, toolCallId, requestedSchema } }`.
    const scope = (req as any).mode ?? req;
    const schema = scope.requestedSchema ?? (req as any).requestedSchema ?? {};
    const props: Record<string, any> = schema.properties ?? {};
    const keys = Object.keys(props);
    if (!keys.length) return { action: 'accept', content: {} };

    const answers: Record<string, any> = {};
    const selected: Record<string, Set<string>> = {};

    return new Promise<Record<string, any>>((resolve) => {
      let index = 0;
      let settled = false;
      /**
       * Message of the question on screen. One bubble per question, and the next question opens
       * a new one: editing a single bubble in place made it look like nothing was happening.
       */
      let stepId: number | null = null;

      /** Close the bubble of the question on screen, keeping what was answered in it. */
      const closeStep = async (mark: string) => {
        if (stepId === null) return;
        const id = stepId;
        stepId = null;
        const body = `${questionText(props, keys, index)}\n\n${mark}`;
        await this.ports.editMarkup(id, [], body).catch(() => {});
      };

      const settle = async (result: Record<string, any>, mark?: string) => {
        if (settled) return;
        settled = true;
        this.cancelPending = null;
        this.pendingTextKey = null;
        this.heldQuestion = null;
        if (mark) await closeStep(mark);
        resolve(result);
      };
      // /stop, or a dropped agent, must not leave this promise open forever.
      this.cancelPending = () => void settle({ action: 'cancel' }, '✖ <i>cancelled</i>');

      const advance = async (mark: string) => {
        if (settled) return;
        await closeStep(mark);
        if (index < keys.length - 1) {
          index += 1;
          await render();
          return;
        }
        await settle({ action: 'accept', content: answers });
      };

      const render = async () => {
        if (settled) return;
        // Asked while another project is on screen: hold it, main.ts posts it as soon as this
        // project is opened. Unlike an approval, a question has no countdown on the user's side.
        if (!this.isFocused()) {
          this.pendingTextKey = null;
          this.heldQuestion = { show: render };
          return;
        }
        this.heldQuestion = null;
        // Only the question on screen may own the next free-text message.
        this.pendingTextKey = null;
        const key = keys[index]!;
        const p = props[key] ?? {};
        const isMulti = p.type === 'array';
        const options = questionOptions(p);
        const rows: Keyboard = [];

        for (const opt of options.slice(0, 16)) {
          const picked = isMulti ? selected[key]?.has(opt.value) === true : answers[key] === opt.value;
          const pressed = this.registry.add(async () => {
            if (settled) return;
            if (isMulti) {
              const set = (selected[key] ??= new Set());
              set.has(opt.value) ? set.delete(opt.value) : set.add(opt.value);
              await render();
              return;
            }
            // A chip supersedes a pending "answer it myself": the next message is not an answer.
            this.pendingTextKey = null;
            answers[key] = opt.value;
            await advance(`✓ <b>${esc(opt.label)}</b>`);
          }, isMulti);
          rows.push([{ text: `${picked ? '● ' : ''}${opt.label}`.slice(0, 60), callback_data: `cb:${pressed}:go` }]);
        }

        if (isMulti) {
          const done = this.registry.add(async () => {
            if (settled) return;
            this.pendingTextKey = null;
            const picked = [...(selected[key] ?? [])];
            answers[key] = picked;
            const labels = picked.map((v) => options.find((o) => o.value === v)?.label ?? v);
            await advance(picked.length ? `✓ <b>${esc(labels.join(', '))}</b>` : '✓ <i>none</i>');
          });
          rows.push([{ text: '✅ Done with this question', callback_data: `cb:${done}:go` }]);
        }

        if (options.length) {
          // The offered chips are a shortcut, not a cage: the answer the agent needs is often
          // none of them, and the only way to give it is to type it.
          const custom = this.registry.add(async () => {
            if (settled) return;
            this.pendingTextKey = this.registry.add(async (arg: string) => {
              if (settled) return;
              const value = arg.trim();
              if (!value) return;
              answers[key] = isMulti ? value.split(',').map((s) => s.trim()).filter(Boolean) : value;
              await advance(`✓ <b>${esc(value)}</b>`);
            });
            const title = p.title || key;
            await this.ports.send(
              [
                `✏️ <i>Type your answer for</i> <b>${esc(title)}</b>`,
                isMulti
                  ? '<i>Separate several with commas. It replaces what you picked.</i>'
                  : '<i>The next message goes to this question, not to the agent.</i>',
              ].join('\n'),
            );
          });
          rows.push([{ text: '✏️ Answer it myself', callback_data: `cb:${custom}:custom` }]);
        }

        if (!options.length) {
          // No choices offered: the answer is a free-text message.
          this.pendingTextKey = this.registry.add(async (arg: string) => {
            if (settled) return;
            answers[key] = isMulti ? arg.split(',').map((s) => s.trim()).filter(Boolean) : arg;
            await advance(`✓ <b>${esc(arg)}</b>`);
          });
          const skip = this.registry.add(async () => {
            if (settled) return;
            answers[key] = isMulti ? [] : '';
            await advance('⏭ <i>skipped</i>');
          });
          rows.push([
            { text: isMulti ? '✅ Skip' : '⏭ Skip', callback_data: `cb:${skip}:skip` },
            {
              text: '✖ Cancel',
              callback_data: `cb:${this.registry.add(async () => void settle({ action: 'cancel' }, '✖ <i>cancelled</i>'))}:cancel`,
            },
          ]);
        }

        const hints: string[] = [];
        if (isMulti) hints.push('<i>Pick any, then ✅ Done with this question.</i>');
        if (!options.length) hints.push('<i>Answer with the next message.</i>');
        const html = [questionText(props, keys, index), ...hints].join('\n\n');

        if (stepId === null) {
          // A new bubble for every question, so the asked/answered history stays readable.
          const id = await this.ports.send(html).catch(() => null);
          if (id === null) return;
          stepId = id;
          await this.ports.editMarkup(id, rows).catch(() => {});
          return;
        }
        // Same question (multi-select toggle): update it in place.
        await this.ports.editMarkup(stepId, rows, html).catch(() => {});
      };

      void render();
    });
  }

  /** Set while a free-text question is open; main.ts routes the next message here. */
  pendingTextKey: string | null = null;

  /** Clear the free-text question after main.ts delivered the answer. */
  clearTextKey() {
    this.pendingTextKey = null;
  }

  /** Settles the question or approval that is currently on screen, when one is open. */
  private cancelPending: (() => void) | null = null;

  /** Answer an open question/approval with "cancelled", so its promise never stays open. */
  cancelInteraction(): void {
    this.cancelPending?.();
    this.cancelPending = null;
    this.pendingTextKey = null;
    this.heldQuestion = null;
  }
}

/** `❓ Question 2/3` header for the question on screen, with its title and description. */
function questionText(props: Record<string, any>, keys: string[], index: number): string {
  const key = keys[index]!;
  const p = props[key] ?? {};
  const title = p.title || key;
  const lines = [`❓ <b>${esc(title)}</b>${keys.length > 1 ? ` <i>(${index + 1}/${keys.length})</i>` : ''}`];
  if (p.description && p.description !== p.title) lines.push(esc(String(p.description)));
  return lines.join('\n');
}

/** The choices a question offers, from any of the shapes an elicitation schema may use. */
function questionOptions(p: Record<string, any>): { value: string; label: string }[] {
  const raw: any[] = p.oneOf ?? p.items?.anyOf ?? p.items?.oneOf ?? [];
  const fromSchema = raw.map((o: any, i: number) => ({
    value: String(o.const ?? o.enum?.[0] ?? i),
    label: String(o.title ?? o.const ?? o.enum?.[0] ?? i),
  }));
  if (fromSchema.length) return fromSchema;
  if (Array.isArray(p.enum)) return p.enum.map((v: any) => ({ value: String(v), label: String(v) }));
  return [];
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
/**
 * Escapes text and renders the small markdown subset Vibe writes. Telegram's HTML parse mode has
 * no tables, no bold-from-`**`, no headings: everything has to arrive as tags, and a table has to
 * become an aligned monospace block.
 */
export function renderMarkdownish(text: string): string {
  const segments = text.split('```');
  return segments
    .map((seg, i) => {
      if (i % 2 === 1) {
        const body = seg.replace(/^[a-zA-Z0-9-]*\n/, '');
        return `<pre>${esc(body)}</pre>`;
      }
      return renderProse(seg);
    })
    .join('');
}

/** Line by line, so a table or a quote can become one block instead of a wall of raw markdown. */
function renderProse(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const table = readTable(lines, i);
    if (table) {
      out.push(renderTable(table.rows));
      i = table.end - 1;
      continue;
    }
    // Consecutive `>` lines are one quote, not one quote per line.
    if (/^\s*>/.test(lines[i]!)) {
      const quote: string[] = [];
      let j = i;
      for (; j < lines.length && /^\s*>/.test(lines[j]!); j++) {
        quote.push(lines[j]!.replace(/^\s*>\s?/, ''));
      }
      out.push(`<blockquote>${quote.map(renderLine).join('\n')}</blockquote>`);
      i = j - 1;
      continue;
    }
    out.push(renderLine(lines[i]!));
  }
  return out.join('\n');
}

/** One line of prose: heading, rule, bullet, or plain text with inline formatting. */
function renderLine(line: string): string {
  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  if (heading) return `<b>${renderInline(heading[1]!)}</b>`;
  if (/^\s*([-*_])\1{2,}\s*$/.test(line)) return '<i>──────────</i>';
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) {
    const depth = Math.min(2, Math.floor(bullet[1]!.length / 2));
    const ind = '  '.repeat(depth);
    const box = /^\[([ xX])\]\s+(.*)$/.exec(bullet[2]!);
    if (box) return `${ind}${box[1] === ' ' ? '☐' : '☑'} ${renderInline(box[2]!)}`;
    return `${ind}${['•', '◦', '▪'][depth]} ${renderInline(bullet[2]!)}`;
  }
  return renderInline(line);
}

/** Escaped prose, then the inline markers Telegram only shows as tags. */
function renderInline(text: string): string {
  return inlineOnEscaped(esc(text));
}

function inlineOnEscaped(html: string): string {
  let out = html.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|tg:\/\/[^)\s]+|mailto:[^)\s]+)\)/g,
    (_m, label: string, url: string) =>
      `<a href="${url.replace(/"/g, '&quot;')}">${inlineOnEscaped(label)}</a>`,
  );
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  out = out.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  out = out.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  // Single markers stay text when they sit inside a word or around a space, so `snake_case` and
  // `2 * 3` do not come out italic.
  out = out.replace(/(?<![\w*])\*([^*\s][^*\n]*)\*(?![\w*])/g, '<i>$1</i>');
  out = out.replace(/(?<![\w_])_([^_\s][^_\n]*)_(?![\w_])/g, '<i>$1</i>');
  return out;
}

type Table = { rows: string[][]; end: number };

/** A table is a pipe row followed by a `|---|:--:|` separator. */
function readTable(lines: string[], start: number): Table | null {
  if (start + 1 >= lines.length) return null;
  const head = lines[start]!;
  const sep = lines[start + 1]!;
  if (!head.includes('|') || !sep.includes('-')) return null;
  if (!/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(sep)) return null;

  const rows: string[][] = [tableCells(head)];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || !line.includes('|')) break;
    rows.push(tableCells(line));
  }
  return { rows, end: i };
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * A table as Telegram can show it: monospace, columns padded to the widest cell. Width is budgeted
 * so the block still fits a phone screen — columns shrink and long cells lose their tail rather
 * than the whole grid turning into wrapped noise.
 */
function renderTable(rows: string[][]): string {
  const MAX_WIDTH = 44;
  const MIN_COLUMN = 8;
  const [head = [], ...body] = rows;
  const cols = Math.max(head.length, ...body.map((r) => r.length));
  const width = new Array<number>(cols).fill(0);
  for (const row of [head, ...body]) {
    for (let c = 0; c < cols; c++) width[c] = Math.max(width[c]!, Math.min(24, (row[c] ?? '').length));
  }
  const total = () => width.reduce((sum, w) => sum + w, 0) + 3 * (cols - 1);
  while (total() > MAX_WIDTH) {
    const widest = width.indexOf(Math.max(...width));
    if (width[widest]! <= MIN_COLUMN) break;
    width[widest] = width[widest]! - 1;
  }
  const pad = (value: string, w: number) => (value.length > w ? `${value.slice(0, w - 1)}…` : value.padEnd(w));
  const row = (cells: string[]) => cells.map((v, c) => pad(v ?? '', width[c]!)).join(' │ ').trimEnd();
  const rule = width.map((w) => '─'.repeat(w)).join('─┼─');
  return `<pre>${esc([row(head), rule, ...body.map(row)].join('\n'))}</pre>`;
}
