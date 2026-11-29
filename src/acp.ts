// Minimal ACP (Agent Client Protocol) client for `vibe-acp`.
// JSON-RPC 2.0, one JSON object per line, agent side speaks stdio.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type Json = Record<string, any>;
export type SessionUpdate = Json & { sessionUpdate: string };

export type PermissionRequest = {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; kind?: string; status?: string; rawInput?: any; content?: any[] };
  options: { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }[];
};

export type ElicitationRequest = Json;

export type AcpHandlers = {
  onUpdate: (update: SessionUpdate) => void;
  /** Resolve with `{ outcome: { outcome: 'selected', optionId } }` or `{ outcome: { outcome: 'cancelled' } }`. */
  onPermission: (req: PermissionRequest) => Promise<Json>;
  /** Resolve with `{ action: 'accept', content }`, `{ action: 'decline' }` or `{ action: 'cancel' }`. */
  onElicitation: (req: ElicitationRequest) => Promise<Json>;
  onLog?: (line: string) => void;
};

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export class Acp {
  private proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** Session ids this process currently has open (Vibe refuses a second open of the same id). */
  readonly opened = new Set<string>();
  /** Set once the child is gone, so later calls fail fast instead of waiting forever. */
  private exitInfo: string | null = null;

  private handlers: AcpHandlers;

  constructor(cwd: string, bin: string, handlers: AcpHandlers) {
    this.handlers = handlers;
    this.proc = spawn(bin, [], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d: string) => {
      for (const line of d.split('\n')) if (line.trim()) this.log(`agent: ${line.trim()}`);
    });
    // A dead agent must never surface as an uncaught 'error' event, and must never leave a
    // request pending: both used to freeze the bot until it was restarted by hand.
    this.proc.stdin.on('error', (e: Error) => this.log(`agent stdin error: ${e.message}`));
    this.proc.on('error', (e: Error) => {
      this.exitInfo ??= `agent unavailable: ${e.message}`;
      this.log(this.exitInfo);
      this.failPending(this.exitInfo);
    });
    this.proc.on('exit', (code, signal) => {
      this.exitInfo = `agent exited (code=${code} signal=${signal})`;
      this.log(this.exitInfo);
      this.failPending(this.exitInfo);
    });
  }

  /** False once the child is gone: the session behind it has to be rebuilt. */
  get alive(): boolean {
    return this.exitInfo === null;
  }

  /** Reject everything still in flight, so no caller awaits a response that cannot come. */
  private failPending(reason: string) {
    for (const [, p] of this.pending) p.reject(new Error(reason));
    this.pending.clear();
  }

  private log(line: string) {
    this.handlers.onLog?.(line);
  }

  private send(msg: Json) {
    if (!this.alive || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) {
      throw new Error(this.exitInfo ?? 'agent stdin is closed');
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  private trySend(msg: Json) {
    try {
      this.send(msg);
    } catch (e: any) {
      this.log(`could not answer the agent: ${e.message}`);
    }
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string) {
    let msg: Json;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log(`non-json from agent: ${line.slice(0, 200)}`);
      return;
    }

    // Request from the agent (we are the client).
    if (msg.id !== undefined && msg.method) {
      this.respond(msg.method, msg.id, msg.params ?? {});
      return;
    }
    // Response to one of our requests.
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!p) return;
      msg.error ? p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error))) : p.resolve(msg.result);
      return;
    }
    // Notification.
    if (msg.method === 'session/update') {
      const update = msg.params?.update as SessionUpdate | undefined;
      if (update) this.handlers.onUpdate(update);
      return;
    }
    this.log(`notification ${msg.method}`);
  }

  private respond(method: string, id: number, params: Json) {
    const reply = (result: Json) => this.trySend({ jsonrpc: '2.0', id, result });
    const fail = (message: string) => this.trySend({ jsonrpc: '2.0', id, error: { code: -32601, message } });

    if (method === 'session/request_permission') {
      this.handlers
        .onPermission(params as PermissionRequest)
        .then(reply)
        .catch((e) => {
          this.log(`permission handler failed: ${e.message}`);
          reply({ outcome: { outcome: 'cancelled' } });
        });
      return;
    }
    if (method === 'elicitation/create') {
      this.handlers
        .onElicitation(params)
        .then(reply)
        .catch((e) => {
          this.log(`elicitation handler failed: ${e.message}`);
          reply({ action: 'decline' });
        });
      return;
    }
    if (method === 'fs/read_text_file' || method === 'fs/write_text_file' || method.startsWith('terminal/')) {
      // We advertise no fs/terminal capabilities; refuse rather than hang.
      fail(`${method} is not supported by this client`);
      return;
    }
    fail(`unknown client method ${method}`);
  }

  request<T = any>(method: string, params: Json): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      if (!this.alive) {
        reject(new Error(this.exitInfo ?? 'agent process is not running'));
        return;
      }
      this.pending.set(id, { resolve, reject });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  notify(method: string, params: Json) {
    try {
      this.send({ jsonrpc: '2.0', method, params });
    } catch (e: any) {
      this.log(`dropped ${method}: ${e.message}`);
    }
  }

  async initialize() {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'vibe-telegram', version: '0.1.0' },
    });
  }

  /** `mcpServers` are ACP stdio/http entries; Vibe turns them into tools for the session. */
  async newSession(cwd: string, mcpServers: Json[] = []) {
    const res = await this.request('session/new', { cwd, mcpServers });
    if (res?.sessionId) this.opened.add(String(res.sessionId));
    return res;
  }

  async loadSession(cwd: string, sessionId: string, mcpServers: Json[] = []) {
    const res = await this.request('session/load', { cwd, sessionId, mcpServers });
    this.opened.add(sessionId);
    return res;
  }

  async closeSession(sessionId: string) {
    this.opened.delete(sessionId);
    return this.request('session/close', { sessionId });
  }

  async listSessions(cwd?: string) {
    return this.request('session/list', cwd ? { cwd } : {});
  }

  async deleteSession(sessionId: string) {
    return this.request('session/delete', { sessionId });
  }

  async setTitle(sessionId: string, title: string) {
    return this.request('session/set_title', { sessionId, title });
  }

  /** Vibe's own ACP extensions, e.g. `trust/status`, `trust/decision`.
   * On the wire they are `_<name>` (the router strips the leading underscore). */
  async ext<T = any>(method: string, params: Json): Promise<T> {
    return this.request<T>(`_${method}`, params);
  }

  async setConfigOption(sessionId: string, configId: string, value: string) {
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  async setMode(sessionId: string, modeId: string) {
    return this.request('session/set_mode', { sessionId, modeId });
  }

  /** Content is a list of ACP blocks: `text`, `image`, `resource_link`, `resource`. */
  async prompt(sessionId: string, content: Record<string, unknown>[]) {
    return this.request('session/prompt', { sessionId, prompt: content });
  }

  cancel(sessionId: string) {
    this.notify('session/cancel', { sessionId });
  }

  /** Exit status, or null while the child is alive. */
  get status(): string | null {
    return this.exitInfo;
  }

  kill() {
    this.proc.kill('SIGTERM');
  }

  /** Last resort: the agent ignored SIGTERM, so it must not hold the cgroup hostage. */
  forceKill() {
    try {
      if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }

  /** Resolve once the agent process is gone, so its session leases are released. */
  waitForExit(timeoutMs = 3000): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), timeoutMs);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
