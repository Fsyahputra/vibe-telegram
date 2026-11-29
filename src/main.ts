// Entrypoint: Telegram long polling -> one Vibe session over ACP.
import { config as app } from './config.ts';
import { Telegram, esc, type Keyboard } from './telegram.ts';
import { CallbackRegistry, VibeSession, type ConfigOption } from './session.ts';

const tg = new Telegram(app.token);
const registry = new CallbackRegistry();
const ac = new AbortController();

function log(line: string) {
  console.log(`[vibe-telegram] ${line}`);
}

const session = new VibeSession(
  app.vibeBin,
  app.cwd,
  {
    send: (html, keyboard) => tg.sendMessage(chatId!, html, keyboard),
    edit: (id, html, keyboard) => tg.editMessage(chatId!, id, html, keyboard),
    editMarkup: (id, keyboard, html) => tg.editMarkup(chatId!, id, keyboard, html),
    streamIntervalMs: app.streamIntervalMs,
  },
  registry,
  log,
);

let chatId: number | null = null;

const HELP = [
  '<b>Vibe from Telegram</b>',
  'Send any text → it becomes a prompt for the agent.',
  '',
  '/model — switch model',
  '/thinking — reasoning level',
  '/mode — approval policy (ask · accept-edits · smart · auto)',
  '/plan — toggle plan mode (read-only agent)',
  '/context — context window usage',
  '/status — current session state',
  '/new — start a fresh conversation',
  '/stop — cancel the running turn',
].join('\n');

async function main() {
  await session.connect();
  if (app.startMode) await session.setMode(app.startMode).catch((e) => log(`startMode: ${e.message}`));
  if (app.startModel) await session.setConfig('model', app.startModel).catch((e) => log(`startModel: ${e.message}`));
  if (app.startThinking) await session.setConfig('thinking', app.startThinking).catch((e) => log(`startThinking: ${e.message}`));
  log(`ready · ${app.cwd} · model ${session.value('model')} · mode ${session.value('mode')} · thinking ${session.value('thinking')}`);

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
    await onCommand(cmd.toLowerCase().replace(/@.*$/, ''), rest.join(' '));
    return;
  }

  // A free-text answer to an open question wins over a new prompt.
  if (session.pendingTextKey) {
    const key = session.pendingTextKey;
    session.clearTextKey();
    await registry.dispatch(key, text);
    return;
  }

  if (session.busy) {
    await tg.sendMessage(chatId, '⏳ Still working. Send /stop to cancel.');
    return;
  }

  void session
    .prompt(text)
    .catch(async (e: Error) => {
      log(`prompt failed: ${e.message}`);
      await tg.sendMessage(chatId!, `⚠️ ${esc(e.message)}`);
    });
}

async function onCommand(cmd: string, arg: string) {
  const cid = chatId!;
  switch (cmd) {
    case '/start':
    case '/help':
      await tg.sendMessage(cid, HELP);
      return;

    case '/new': {
      if (session.busy) return void (await tg.sendMessage(cid, '⏳ Wait for the current turn to finish, or /stop.'));
      await session.newSession();
      await tg.sendMessage(cid, '🆕 New conversation.\n<i>' + esc(session.contextLine()) + '</i>');
      return;
    }

    case '/stop':
      session.stop();
      await tg.sendMessage(cid, '🛑 Cancel requested.');
      return;

    case '/status':
      await tg.sendMessage(
        cid,
        [
          `<b>${esc(app.cwd)}</b>`,
          `session ${esc(session.sessionId ?? '—')}`,
          `model ${esc(session.value('model'))} · thinking ${esc(session.value('thinking'))}`,
          `mode ${esc(session.value('mode') || session.modes.current)} · agent ${esc(session.value('agent'))}`,
          `<i>${esc(session.contextLine())}</i>`,
        ].join('\n'),
      );
      return;

    case '/context':
      await tg.sendMessage(cid, `<i>${esc(session.contextLine())}</i>`);
      return;

    case '/model':
      return void (await configMenu(cid, 'model', 'Model'));
    case '/thinking':
      return void (await configMenu(cid, 'thinking', 'Thinking'));
    case '/mode':
      return void (await configMenu(cid, 'mode', 'Approval mode'));
    case '/agent':
      return void (await configMenu(cid, 'agent', 'Agent'));

    case '/plan': {
      const want = arg === 'on' ? true : arg === 'off' ? false : !session.isPlan();
      await session.setPlan(want);
      await tg.sendMessage(cid, want ? '📐 Plan mode ON (read-only agent).' : '🛠 Plan mode OFF (default agent).');
      return;
    }

    default:
      await tg.sendMessage(cid, `Unknown command <code>${esc(cmd)}</code>. /help`);
  }
}

async function configMenu(cid: number, configId: string, title: string) {
  const option: ConfigOption | undefined = session.configs.get(configId as any);
  if (!option) {
    await tg.sendMessage(cid, `No <code>${esc(configId)}</code> option in this session.`);
    return;
  }
  const rows: Keyboard = [];
  option.options.slice(0, 24).forEach((opt, index) => {
    const key = registry.add(async () => {
      await session.setConfig(configId, opt.value);
      await tg.sendMessage(cid, `${title}: <b>${esc(opt.name)}</b>`);
    });
    const mark = opt.value === option.currentValue ? '● ' : '';
    rows.push([{ text: `${mark}${opt.name}`.slice(0, 60), callback_data: `cb:${key}:pick:${index}` }]);
  });
  await tg.sendMessage(cid, `<b>${title}</b> — current: <code>${esc(option.currentValue)}</code>`, rows);
}

async function onCallback(cb: NonNullable<import('./telegram.ts').TgUpdate['callback_query']>) {
  const userId = cb.from.id;
  if (!app.allowedUserIds.includes(String(userId))) {
    await tg.answerCallback(cb.id, 'Not allowed');
    return;
  }
  chatId = cb.message?.chat.id ?? chatId;
  const data = cb.data ?? '';
  const [prefix, key, ...rest] = data.split(':');
  if (prefix !== 'cb' || !key) {
    await tg.answerCallback(cb.id, 'Stale button');
    return;
  }
  const handled = await registry.dispatch(key, rest[0] ?? '-');
  await tg.answerCallback(cb.id, handled ? 'ok' : 'Expired');
}

process.on('SIGINT', () => {
  ac.abort();
  session.stop();
  process.exit(0);
});

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
