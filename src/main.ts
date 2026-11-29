// Entrypoint: Telegram long polling -> projects (directories) -> sessions -> one live agent.
import fs from 'node:fs';
import path from 'node:path';
import { config as app } from './config.ts';
import { Telegram, esc, type Keyboard } from './telegram.ts';
import { CallbackRegistry, VibeSession, type Replay, type SessionSummary } from './session.ts';
import { ProjectPool } from './pool.ts';
import { StateStore } from './state.ts';

const tg = new Telegram(app.token);
const registry = new CallbackRegistry();
const state = new StateStore(app.statePath);
const ac = new AbortController();
const log = (line: string) => console.log(`[vibe-telegram] ${line}`);

let chatId: number | null = null;
let current: VibeSession | null = null;
let pending: { kind: 'project-name' } | { kind: 'question'; key: string } | null = null;

const pool = new ProjectPool({
  bin: app.vibeBin,
  ports: {
    send: (html, keyboard) => tg.sendMessage(chatId!, html, keyboard),
    edit: (id, html, keyboard) => tg.editMessage(chatId!, id, html, keyboard),
    editMarkup: (id, keyboard, html) => tg.editMarkup(chatId!, id, keyboard, html),
    streamIntervalMs: app.streamIntervalMs,
  },
  registry,
  log,
  maxProjects: app.maxProjects,
  idleTimeoutMin: app.idleTimeoutMin,
});

const HELP = [
  '<b>Vibe from Telegram</b>',
  'Send text → prompt. Projects are folders inside',
  `<code>${esc(app.projectsRoot)}</code>`,
  '',
  '<b>Projects</b>',
  '/projects — pick or create a project folder',
  '/cd &lt;path&gt; — same, by path',
  '',
  '<b>Sessions</b>',
  '/sessions — saved conversations of this project',
  '/sessions all — across every project',
  '/new — start a fresh conversation',
  '',
  '<b>Controls</b>',
  '/model · /thinking · /mode · /plan',
  '/context · /status · /stop · /trust',
].join('\n');

async function main() {
  fs.mkdirSync(app.projectsRoot, { recursive: true });
  const saved = state.get(allowedChat() ?? 0);
  log(`ready · projects in ${app.projectsRoot}`);
  if (saved.cwd && fs.existsSync(saved.cwd)) {
    log(`last project for chat ${allowedChat()}: ${saved.cwd} (opened on first message)`);
  }

  for await (const update of tg.poll(ac.signal)) {
    try {
      if (update.callback_query) await onCallback(update.callback_query);
      else if (update.message?.text) await onMessage(update.message);
    } catch (e: any) {
      log(`update failed: ${e.stack ?? e.message}`);
      if (chatId) await tg.sendMessage(chatId, `⚠️ ${esc(e.message)}`).catch(() => {});
    }
  }
}

function allowedChat(): number | null {
  const first = app.allowedUserIds[0];
  return first ? Number(first) : null;
}

// ---------------------------------------------------------------- messages

async function onMessage(msg: NonNullable<import('./telegram.ts').TgUpdate['message']>) {
  const userId = msg.from?.id;
  if (!userId || !app.allowedUserIds.includes(String(userId))) {
    await tg.sendMessage(msg.chat.id, `Not allowed. Your Telegram user id is <code>${userId ?? 'unknown'}</code>.`);
    return;
  }
  chatId = msg.chat.id;
  const text = msg.text!.trim();

  if (text.startsWith('/')) {
    const [cmd, ...rest] = text.split(/\s+/);
    await onCommand(cmd.toLowerCase().replace(/@.*$/, ''), rest.join(' ').trim());
    return;
  }

  if (!current) await restoreLastProject();

  if (pending?.kind === 'question') {
    const key = pending.key;
    pending = null;
    await registry.dispatch(key, text);
    return;
  }
  if (pending?.kind === 'project-name') {
    pending = null;
    await createProject(text);
    return;
  }

  if (!current) {
    await tg.sendMessage(chatId, 'No project open. Use /projects first.');
    return;
  }
  if (current.busy) {
    await tg.sendMessage(chatId, '⏳ Still working. Send /stop to cancel.');
    return;
  }
  if (!current.sessionId) {
    await tg.sendMessage(chatId, 'No session in this project yet. Use /sessions → 🆕 New.');
    return;
  }

  void current.prompt(text).catch(async (e: Error) => {
    log(`prompt failed: ${e.message}`);
    await tg.sendMessage(chatId!, `⚠️ ${esc(e.message)}`);
  });
}

async function restoreLastProject(): Promise<void> {
  const id = chatId!;
  const saved = state.get(id);
  if (!saved.cwd || !fs.existsSync(saved.cwd)) return;
  const session = await pool.open(saved.cwd);
  if (saved.sessionId) {
    await session.resume(saved.sessionId).catch(() => undefined);
  }
  current = session;
  log(`restored ${saved.cwd}${saved.sessionId ? ` / ${saved.sessionId}` : ''}`);
}

// ---------------------------------------------------------------- commands

async function onCommand(cmd: string, arg: string) {
  const cid = chatId!;
  if (!current) await restoreLastProject();

  switch (cmd) {
    case '/start':
    case '/help':
      return void (await tg.sendMessage(cid, HELP));

    case '/projects':
      return void (await projectMenu(0));
    case '/project':
    case '/cd':
      return void (arg ? await attachPath(arg) : await projectMenu(0));

    case '/sessions':
      return void (await sessionMenu(arg === 'all' ? null : undefined, 0));
    case '/session':
      return void (await sessionMenu(arg === 'all' ? null : undefined, 0));

    case '/new':
      return void (await newSessionHere());

    case '/stop':
      current?.stop();
      return void (await tg.sendMessage(cid, '🛑 Cancel requested.'));

    case '/status':
      return void (await tg.sendMessage(cid, statusText()));

    case '/context':
      return void (await tg.sendMessage(cid, `<i>${esc(current?.contextLine() ?? 'no session')}</i>`));

    case '/model':
      return void (await configMenu('model', 'Model'));
    case '/thinking':
      return void (await configMenu('thinking', 'Thinking'));
    case '/mode':
      return void (await configMenu('mode', 'Approval mode'));
    case '/agent':
      return void (await configMenu('agent', 'Agent'));

    case '/plan': {
      if (!current?.sessionId) return void (await tg.sendMessage(cid, 'No session open.'));
      const want = arg === 'on' ? true : arg === 'off' ? false : !current.isPlan();
      await current.setPlan(want);
      return void (await tg.sendMessage(cid, want ? '📐 Plan mode ON (read-only).' : '🛠 Plan mode OFF.'));
    }

    case '/trust':
      if (!current) return void (await tg.sendMessage(cid, 'No project open.'));
      return void (await trustPrompt(current));

    default:
      await tg.sendMessage(cid, `Unknown command <code>${esc(cmd)}</code>. /help`);
  }
}

function statusText(): string {
  if (!current) return 'No project open. /projects';
  return [
    `<b>${esc(current.cwd)}</b>`,
    `trust ${esc(current.trust ?? 'unknown')}`,
    `session ${esc(current.sessionId ?? '—')}`,
    `model ${esc(current.value('model'))} · thinking ${esc(current.value('thinking'))}`,
    `mode ${esc(current.value('mode') || current.modes.current)} · agent ${esc(current.value('agent'))}`,
    `<i>${esc(current.contextLine())}</i>`,
  ].join('\n');
}

// ---------------------------------------------------------------- projects

async function projectMenu(page: number) {
  const cid = chatId!;
  const dirs = listProjects();
  if (!dirs.length) {
    const key = registry.add(async () => {
      pending = { kind: 'project-name' };
      await tg.sendMessage(cid, 'Name for the new project? (letters, digits, dot, dash, underscore)');
    });
    await tg.sendMessage(
      cid,
      `No projects yet in\n<code>${esc(app.projectsRoot)}</code>`,
      [[{ text: '🆕 New project', callback_data: `cb:${key}:new` }]],
    );
    return;
  }

  const perPage = 8;
  const pages = Math.ceil(dirs.length / perPage);
  const slice = dirs.slice(page * perPage, page * perPage + perPage);
  const rows: Keyboard = slice.map((dir) => {
    const key = registry.add(async () => {
      await attachProject(path.join(app.projectsRoot, dir), { ask: true });
    });
    const mark = current?.cwd === path.join(app.projectsRoot, dir) ? '● ' : '📁 ';
    return [{ text: `${mark}${dir}${isGit(dir) ? ' ·git' : ''}`.slice(0, 60), callback_data: `cb:${key}:open` }];
  });

  const newKey = registry.add(async () => {
    pending = { kind: 'project-name' };
    await tg.sendMessage(cid, 'Name for the new project? (letters, digits, dot, dash, underscore)');
  });
  rows.push([{ text: '🆕 New project', callback_data: `cb:${newKey}:new` }]);

  if (pages > 1) {
    const nav: { text: string; callback_data: string }[] = [];
    if (page > 0) {
      const k = registry.add(async () => projectMenu(page - 1));
      nav.push({ text: '‹', callback_data: `cb:${k}:nav` });
    }
    nav.push({ text: `${page + 1}/${pages}`, callback_data: `cb:${registry.add(async () => projectMenu(page))}:noop` });
    if (page < pages - 1) {
      const k = registry.add(async () => projectMenu(page + 1));
      nav.push({ text: '›', callback_data: `cb:${k}:nav` });
    }
    rows.push(nav);
  }

  await tg.sendMessage(cid, `<b>Projects</b>\n<code>${esc(app.projectsRoot)}</code>`, rows);
}

function listProjects(): string[] {
  try {
    return fs
      .readdirSync(app.projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function isGit(name: string): boolean {
  return fs.existsSync(path.join(app.projectsRoot, name, '.git'));
}

async function createProject(rawName: string) {
  const cid = chatId!;
  const name = rawName.trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
    await tg.sendMessage(cid, 'Invalid name. Use letters, digits, dot, dash or underscore (max 64).');
    return;
  }
  const cwd = path.join(app.projectsRoot, name);
  if (fs.existsSync(cwd)) {
    await tg.sendMessage(cid, `Already exists: <code>${esc(cwd)}</code>`);
    return;
  }
  fs.mkdirSync(cwd, { recursive: true });
  await tg.sendMessage(cid, `📁 Created <code>${esc(cwd)}</code>`);
  await attachProject(cwd, { newSession: true });
}

async function attachPath(arg: string) {
  const cid = chatId!;
  const raw = arg.startsWith('~') ? path.join(process.env.HOME ?? '', arg.slice(1)) : arg;
  const resolved = path.resolve(app.projectsRoot, raw);
  if (!insideRoot(resolved)) {
    await tg.sendMessage(cid, `Refused: <code>${esc(resolved)}</code> is outside\n<code>${esc(app.projectsRoot)}</code>`);
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    await tg.sendMessage(cid, `Not a directory: <code>${esc(resolved)}</code>`);
    return;
  }
  await attachProject(resolved, { ask: true });
}

function insideRoot(p: string): boolean {
  const root = app.projectsRoot.endsWith(path.sep) ? app.projectsRoot : app.projectsRoot + path.sep;
  return p === app.projectsRoot || p.startsWith(root);
}

async function attachProject(cwd: string, opts: { ask?: boolean; newSession?: boolean } = {}) {
  const cid = chatId!;
  const session = await pool.open(cwd);
  current = session;
  state.patch(cid, { cwd, sessionId: undefined });
  log(`project ${cwd}`);

  if (opts.newSession) return void (await newSessionHere());
  if (session.sessionId && !opts.ask) {
    await tg.sendMessage(cid, `Project <b>${esc(path.basename(cwd))}</b> · session <code>${esc(session.sessionId)}</code>`);
    return void (await trustPrompt(session));
  }
  if (session.sessionId) {
    // Already had a live session in this project: offer it as the default.
    await tg.sendMessage(cid, `Project <b>${esc(path.basename(cwd))}</b> is already open.`, [
      [
        {
          text: '↩ Continue current session',
          callback_data: `cb:${registry.add(async () => {
            await tg.sendMessage(cid, 'Continuing.');
          })}:keep`,
        },
      ],
    ]);
    return void (await sessionMenu(cwd, 0));
  }
  await sessionMenu(cwd, 0);
}

// ---------------------------------------------------------------- sessions

async function sessionMenu(cwd: string | null | undefined, page: number) {
  const cid = chatId!;
  const scope = cwd === null ? undefined : (cwd ?? current?.cwd);
  if (scope === undefined && !current) {
    await tg.sendMessage(cid, 'No project open. Use /projects first.');
    return;
  }

  const lister = current ?? (await pool.temporary(scope ?? app.projectsRoot));
  let sessions: SessionSummary[] = [];
  try {
    sessions = await lister.listSessions(scope);
    // Never show sessions from directories the bot cannot open.
    if (scope === undefined) sessions = sessions.filter((s) => insideRoot(s.cwd));
  } catch (e: any) {
    await tg.sendMessage(cid, `⚠️ could not list sessions: ${esc(e.message)}`);
    return;
  } finally {
    if (!current) lister.kill();
  }

  sessions.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  const perPage = 8;
  const pages = Math.max(1, Math.ceil(sessions.length / perPage));
  const slice = sessions.slice(page * perPage, page * perPage + perPage);

  const rows: Keyboard = [];
  const newKey = registry.add(async () => {
    if (!current) current = await pool.open(scope!);
    await newSessionHere();
  });
  rows.push([{ text: '🆕 New session', callback_data: `cb:${newKey}:new` }]);

  for (const s of slice) {
    const key = registry.add(async () => openSession(s));
    const active = current?.sessionId === s.sessionId ? '● ' : '';
    const label = `${active}${s.title || '(untitled)'}`.slice(0, 52);
    const when = s.updatedAt ? ` · ${ago(s.updatedAt)}` : '';
    rows.push([{ text: `${label}${when}`.slice(0, 60), callback_data: `cb:${key}:open` }]);
  }

  if (pages > 1) {
    const nav: { text: string; callback_data: string }[] = [];
    if (page > 0) nav.push({ text: '‹', callback_data: `cb:${registry.add(async () => sessionMenu(cwd, page - 1))}:nav` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: `cb:${registry.add(async () => sessionMenu(cwd, page))}:noop` });
    if (page < pages - 1)
      nav.push({ text: '›', callback_data: `cb:${registry.add(async () => sessionMenu(cwd, page + 1))}:nav` });
    rows.push(nav);
  }

  const header = scope ? `Sessions in <b>${esc(path.basename(scope))}</b>` : 'Sessions in <b>all projects</b>';
  await tg.sendMessage(cid, `${header}${sessions.length ? ` · ${sessions.length}` : ' · none yet'}`, rows);
}

async function openSession(s: SessionSummary) {
  const cid = chatId!;
  const cwd = s.cwd || current?.cwd;
  if (!cwd) return void (await tg.sendMessage(cid, 'This session has no directory.'));

  const notice = await tg.sendMessage(cid, `⏳ restoring <i>${esc(s.title ?? s.sessionId)}</i>…`);
  const session = current?.cwd === cwd ? current : await pool.open(cwd);
  const resumed = await session.resume(s.sessionId);
  current = session;
  state.patch(cid, { cwd, sessionId: s.sessionId });
  await tg.editMarkup(cid, notice, undefined, `<i>restored</i>`);
  await postRecap(resumed, s);
  await trustPrompt(session);
}

async function postRecap(replay: Replay, info: SessionSummary) {
  const cid = chatId!;
  const messages = replay.messages.filter((m) => m.text.trim());
  if (!messages.length) {
    await tg.sendMessage(cid, `↩ Switched to <b>${esc(replay.title ?? info.title ?? 'session')}</b> (already open in this process).`);
    return;
  }
  const tail = messages.slice(-app.resumeTail);
  const head = [
    `📜 <b>${esc(replay.title ?? info.title ?? 'session')}</b>`,
    `<i>${messages.length} messages · ${esc(info.updatedAt ? ago(info.updatedAt) : 'now')} · ${esc(
      current?.value('model') ?? '',
    )} · ${esc(current?.value('mode') ?? '')}</i>`,
  ];
  const body = tail.map((m) => {
    const who = m.role === 'user' ? '🧑' : '🤖';
    const text = m.text.length > 400 ? m.text.slice(0, 400) + '…' : m.text;
    return `${who} ${esc(text)}`;
  });
  await tg.sendMessage(cid, [...head, '', ...body].join('\n'));
}

async function newSessionHere() {
  const cid = chatId!;
  if (!current) return void (await tg.sendMessage(cid, 'No project open. Use /projects first.'));
  await current.newSession();
  if (app.startModel) await current.setConfig('model', app.startModel).catch(() => undefined);
  if (app.startThinking) await current.setConfig('thinking', app.startThinking).catch(() => undefined);
  if (app.startMode) await current.setMode(app.startMode).catch(() => undefined);
  state.patch(cid, { cwd: current.cwd, sessionId: current.sessionId ?? undefined });
  await tg.sendMessage(cid, `🆕 New session in <b>${esc(path.basename(current.cwd))}</b>\n<i>${esc(current.contextLine())}</i>`);
  await trustPrompt(current);
}

// ---------------------------------------------------------------- trust

async function trustPrompt(session: VibeSession) {
  // Vibe only offers a decision for folders that actually carry project config.
  if (!session.canDecideTrust()) return;
  const cid = chatId!;
  const rows: Keyboard = [];
  const labels: Record<string, string> = {
    trust_cwd: '🔓 Trust this folder',
    trust_repo: '🔓 Trust the git repo',
    decline: '✖ Leave untrusted',
  };
  const decisions = session.trustDecisions().filter((d) => labels[d]);
  for (const decision of decisions) {
    const key = registry.add(async () => {
      try {
        const status = await session.decideTrust(decision);
        await tg.sendMessage(cid, `Trust: <b>${esc(status ?? 'unknown')}</b>`);
      } catch (e: any) {
        await tg.sendMessage(cid, `⚠️ ${esc(e.message)}`);
      }
    });
    rows.push([{ text: labels[decision]!, callback_data: `cb:${key}:${decision}` }]);
  }
  await tg.sendMessage(
    cid,
    `⚠️ <b>Untrusted folder</b>\n<code>${esc(session.cwd)}</code>\nVibe will not load this folder's project config (AGENTS.md, .vibe/) until you trust it.`,
    rows,
  );
}

// ---------------------------------------------------------------- config menus

async function configMenu(configId: string, title: string) {
  const cid = chatId!;
  if (!current?.sessionId) return void (await tg.sendMessage(cid, 'No session open.'));
  const option = current.configs.get(configId);
  if (!option) return void (await tg.sendMessage(cid, `No <code>${esc(configId)}</code> option.`));

  const rows: Keyboard = option.options.slice(0, 24).map((opt) => {
    const key = registry.add(async () => {
      await current!.setConfig(configId, opt.value);
      await tg.sendMessage(cid, `${title}: <b>${esc(opt.name)}</b>`);
    });
    const mark = opt.value === option.currentValue ? '● ' : '';
    return [{ text: `${mark}${opt.name}`.slice(0, 60), callback_data: `cb:${key}:pick` }];
  });
  await tg.sendMessage(cid, `<b>${title}</b> — current <code>${esc(option.currentValue)}</code>`, rows);
}

// ---------------------------------------------------------------- callbacks

async function onCallback(cb: NonNullable<import('./telegram.ts').TgUpdate['callback_query']>) {
  if (!app.allowedUserIds.includes(String(cb.from.id))) {
    await tg.answerCallback(cb.id, 'Not allowed');
    return;
  }
  chatId = cb.message?.chat.id ?? chatId;
  const [prefix, key, ...rest] = (cb.data ?? '').split(':');
  if (prefix !== 'cb' || !key) return void (await tg.answerCallback(cb.id, 'Stale button'));
  const handled = await registry.dispatch(key, rest[0] ?? '-');
  await tg.answerCallback(cb.id, handled ? 'ok' : 'Expired');
}

// ---------------------------------------------------------------- helpers

function ago(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '?';
  const diff = Date.now() - then;
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

process.on('SIGINT', () => {
  ac.abort();
  current?.stop();
  pool.shutdown();
  process.exit(0);
});

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
