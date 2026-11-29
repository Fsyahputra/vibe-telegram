// Pool of live agent processes, one per project directory.
// `vibe-acp` takes no arguments: its working directory *is* the project, so switching
// project means a different process. Idle ones are stopped; the session id survives.
import { VibeSession, type CallbackRegistry, type SessionPorts } from './session.ts';

type Entry = { session: VibeSession; usedAt: number };

export class ProjectPool {
  private entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | null = null;

  private ports: (cwd: string) => SessionPorts;
  private registry: CallbackRegistry;
  private log: (line: string) => void;
  private bin: string;
  private maxProjects: number;
  private idleMs: number;

  constructor(opts: {
    bin: string;
    ports: (cwd: string) => SessionPorts;
    registry: CallbackRegistry;
    log: (line: string) => void;
    maxProjects: number;
    idleTimeoutMin: number;
  }) {
    this.bin = opts.bin;
    this.ports = opts.ports;
    this.registry = opts.registry;
    this.log = opts.log;
    this.maxProjects = Math.max(1, opts.maxProjects);
    this.idleMs = Math.max(1, opts.idleTimeoutMin) * 60_000;
    this.timer = setInterval(() => void this.sweep(), 60_000);
    this.timer.unref?.();
  }

  has(cwd: string): boolean {
    return this.entries.has(cwd);
  }

  get(cwd: string): VibeSession | undefined {
    return this.entries.get(cwd)?.session;
  }

  /** Attach to the project's process, starting one if needed. */
  async open(cwd: string): Promise<VibeSession> {
    const existing = this.entries.get(cwd);
    if (existing?.session.isAlive()) {
      existing.usedAt = Date.now();
      return existing.session;
    }
    // The agent died (crash, OOM, killed): drop it and build a fresh process that carries on
    // with the same saved session instead of leaving the chat wedged.
    const previousId = existing?.session.sessionId ?? null;
    if (existing) {
      this.log(`agent for ${cwd} is gone (${existing.session.deadReason()}); restarting it`);
      this.entries.delete(cwd);
    }
    const session = new VibeSession(this.bin, cwd, this.ports(cwd), this.registry, this.log);
    await session.connect();
    this.entries.set(cwd, { session, usedAt: Date.now() });
    if (previousId) {
      await session
        .resume(previousId)
        .catch((e: Error) => this.log(`could not resume ${previousId}: ${e.message}`));
    }
    await this.enforceLimit(cwd);
    return session;
  }

  /** Any live connection, used for `session/list` without starting a new project. */
  any(): VibeSession | undefined {
    return [...this.entries.values()]
      .filter((e) => e.session.isAlive())
      .sort((a, b) => b.usedAt - a.usedAt)[0]?.session;
  }

  /** A throwaway connection, for listing sessions when no project is open. */
  async temporary(cwd: string): Promise<VibeSession> {
    const session = new VibeSession(this.bin, cwd, this.ports(cwd), this.registry, this.log);
    await session.connect();
    return session;
  }

  async stop(cwd: string): Promise<void> {
    const entry = this.entries.get(cwd);
    if (!entry) return;
    await entry.session.killAndWait();
    this.entries.delete(cwd);
    this.log(`stopped project ${cwd}`);
  }

  list(): string[] {
    return [...this.entries.keys()];
  }

  /** Stop every project and wait for the children to be gone (used on SIGTERM). */
  async stopAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    const entries = [...this.entries.entries()];
    this.entries.clear();
    await Promise.all(entries.map(([, entry]) => entry.session.killAndWait().catch(() => undefined)));
  }

  shutdown(): void {
    if (this.timer) clearInterval(this.timer);
    for (const [cwd, entry] of [...this.entries.entries()]) {
      entry.session.kill();
      this.entries.delete(cwd);
    }
  }

  private async enforceLimit(keep: string) {
    // Only idle projects are candidates: a turn that is still running must never be killed for
    // the sake of a limit. Picking the victim afresh each round is what keeps the count honest —
    // skipping the oldest entry used to end the loop without evicting anything.
    while (this.entries.size > this.maxProjects) {
      const victim = [...this.entries.entries()]
        .filter(([cwd, entry]) => cwd !== keep && !entry.session.busy)
        .sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
      if (!victim) return;
      const [cwd, entry] = victim;
      await entry.session.killAndWait();
      this.entries.delete(cwd);
      this.log(`evicted project ${cwd} (limit ${this.maxProjects})`);
    }
  }

  private async sweep() {
    const now = Date.now();
    for (const [cwd, entry] of [...this.entries.entries()]) {
      if (entry.session.busy) continue;
      if (now - entry.usedAt < this.idleMs) continue;
      await entry.session.killAndWait();
      this.entries.delete(cwd);
      this.log(`stopped idle project ${cwd}`);
    }
  }
}
