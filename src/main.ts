// Entrypoint: Telegram long polling -> projects (directories) -> sessions -> one live agent.
import fs from 'node:fs';
import path from 'node:path';
import { config as app } from './config.ts';
import {
  Telegram,
  esc,
  type Keyboard,
  type ReplyKeyboard,
  type ReplyKeyboardOptions,
  type TgFileRef,
  type TgUpdate,
  type TgUpload,
} from './telegram.ts';
import { sttEnabled, transcribe } from './stt.ts';
import {
  AUTO_SEND_IGNORE,
  EMBED_MAX_BYTES,
  IMAGE_MIMES,
  MAX_IMAGE_BYTES,
  MB,
  ensureGitExclude,
  isTextish,
  mediaRefOf,
  mimeOf,
  safeName,
  sizeLabel,
  type MediaRef,
} from './media.ts';
import {
  CallbackRegistry,
  VibeSession,
  renderMarkdownish,
  type PromptAttachment,
  type PromptInput,
  type Replay,
  type SessionSummary,
} from './session.ts';
import { ProjectPool } from './pool.ts';
import { COMMANDS, needsIdle, telegramCommands } from './commands.ts';
import { StateStore } from './state.ts';

const tg = new Telegram(app.token);
const registry = new CallbackRegistry();
const state = new StateStore(app.statePath);
const ac = new AbortController();
const log = (line: string) => console.log(`[vibe-telegram] ${line}`);

// A chat bridge should survive its own bugs: log and keep serving instead of dying silently.
process.on('unhandledRejection', (e: any) => log(`unhandled rejection: ${e?.stack ?? e}`));
process.on('uncaughtException', (e: Error) => log(`uncaught exception: ${e?.stack ?? e.message}`));

/** A message update from Telegram (text messages only). */
type TgMessage = NonNullable<TgUpdate['message']>;

let chatId: number | null = null;
let current: VibeSession | null = null;
let pending: { kind: 'project-name' } | { kind: 'question'; key: string } | null = null;

/**
 * The `telegram` MCP server: gives the agent a `send_file` tool, so it can hand a file to this
 * chat itself instead of relying on `autoSendFiles` to guess what it wrote. One process per
 * session, started by Vibe with the chat and the project directory baked into its environment.
 */
function agentMcpServers(cwd: string): Record<string, unknown>[] {
  if (!app.agentSend || !chatId) return [];
  return [
    {
      name: 'telegram',
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'mcp.ts')],
      env: [
        { name: 'TELEGRAM_BOT_TOKEN', value: app.token },
        { name: 'TELEGRAM_CHAT_ID', value: String(chatId) },
        { name: 'TELEGRAM_PROJECT_ROOT', value: cwd },
        { name: 'SEND_MAX_MB', value: String(app.sendMaxMb) },
      ],
    },
  ];
}

const pool = new ProjectPool({
  bin: app.vibeBin,
  // One ports object per project: a session streams into this chat only while the chat is
  // looking at that project. Everything else is silent until it reports a summary or needs
  // an approval.
  ports: (cwd) => ({
    send: (html, keyboard) => sendEditable(chatId!, html, keyboard),
    edit: (id, html, keyboard) => tg.editMessage(chatId!, id, html, keyboard),
    editMarkup: (id, keyboard, html) => tg.editMarkup(chatId!, id, keyboard, html),
    streamIntervalMs: app.streamIntervalMs,
    mcpServers: () => agentMcpServers(cwd),
    focused: () => current?.cwd === cwd,
  }),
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
  '/stop all — cancel every turn that is still running',
  '/new — start a fresh conversation',
  '',
  '<b>Files</b>',
  'Send a photo, document or video → the agent gets it (inbox:',
  '<code>PROJECT_INBOX</code>, default <code>.telegram/inbox</code>)',
  '/send &lt;path&gt; — push a project file back to this chat',
  '/autosend on|off — files the agent writes are sent automatically',
  '',
  '<b>Background turns</b>',
  'Only the project on screen streams. Switch away and its turn keeps',
  'running silently, then reports one summary with a button to open it.',
  'Approvals still break through; questions wait until you open the project.',
  '',
  '<b>Controls</b>',
  '/model · /thinking · /mode · /agent · /plan',
  '/context · /status · /stop · /trust',
  '',
  '<b>While a turn runs</b>',
  '/status · /context · /projects · /sessions · /send · /menu are safe.',
  '/new · /model · /thinking · /mode · /plan · /agent change the session,',
  'so they wait: the bot offers stop, pindah project, or a new session.',
  '',
  '<b>Menu</b>',
  '/menu — show the buttons under the input field',
  '/menu off — hide them',
  '',
  '<i>The</i> 📊 <i>button is this session\'s context gauge — it updates itself, tap it for /status.</i>',
  '<i>Everything else is a command: use the</i> ☰ <i>button in Telegram to browse them all.</i>',
].join('\n');

// Buttons under the input field. Deliberately few — everything else is a command, reachable
// through the ☰ menu — except the context gauge, which lives on its own button and refreshes
// itself in place.
const PLACEHOLDER = 'Prompt, /command, or a button…';
const GAUGE = '📊';

/** Label of the gauge button, e.g. `📊 3% · 12k/400k`. */
function gaugeLabel(): string {
  return current?.sessionId ? `${GAUGE} ${current.usageLabel()}` : `${GAUGE} ctx —`;
}

function menuRows(): ReplyKeyboard {
  return [
    ['📁 Projects', '🗂 Sessions'],
    ['✨ New', '⏹ Stop'],
    [gaugeLabel()],
  ];
}

const BUTTON_COMMANDS = new Map<string, string>([
  ['📁 Projects', '/projects'],
  ['🗂 Sessions', '/sessions'],
  ['✨ New', '/new'],
  ['⏹ Stop', '/stop'],
]);

/** A persistent-keyboard button is just a shortcut for its command; the gauge opens /status. */
function commandForButton(text: string): string | undefined {
  if (text.startsWith(GAUGE)) return '/status';
  return BUTTON_COMMANDS.get(text);
}

const menuShown = new Set<string>();

function menuHiddenFor(cid: number): boolean {
  return state.get(cid).menuHidden === true;
}

async function main() {
  fs.mkdirSync(app.projectsRoot, { recursive: true });
  const saved = state.get(allowedChat() ?? 0);
  log(`ready · projects in ${app.projectsRoot}`);
  if (saved.cwd && fs.existsSync(saved.cwd)) {
    log(`last project for chat ${allowedChat()}: ${saved.cwd} (opened on first message)`);
  }
  await tg
    .setMyCommands(telegramCommands())
    .then(() => log(`registered ${COMMANDS.length} commands in the ☰ menu`))
    .catch((e: Error) => log(`setMyCommands failed: ${e.message}`));

  // Telegram only shows a keyboard that arrived with a message, so push it once at boot:
  // the buttons are already under the input field before you type anything.
  const bootChat = allowedChat();
  if (bootChat && !menuHiddenFor(bootChat)) {
    await showMenu(bootChat, `⚡️ <b>Vibe online</b> · projects in <code>${esc(app.projectsRoot)}</code>`);
    log(`menu pushed to chat ${bootChat}`);
  }

  // A restart in the middle of a turn leaves the chat without an answer: report it unprompted.
  if (bootChat) await reportInterruptedTurn(bootChat);

  for await (const update of tg.poll(ac.signal)) {
    try {
      if (update.callback_query) await onCallback(update.callback_query);
      // Voice notes, photos and documents carry no `text`, so every message is dispatched.
      else if (update.message) await onMessage(update.message);
    } catch (e: any) {
      log(`update failed: ${e.stack ?? e.message}`);
      if (chatId) await sendPlain(chatId, `⚠️ ${esc(e.message)}`).catch(() => {});
    }
  }
}

function allowedChat(): number | null {
  const first = app.allowedUserIds[0];
  return first ? Number(first) : null;
}

// ---------------------------------------------------------------- messages

async function onMessage(msg: TgMessage) {
  const userId = msg.from?.id;
  if (!userId || !app.allowedUserIds.includes(String(userId))) {
    await sendPlain(msg.chat.id, `Not allowed. Your Telegram user id is <code>${userId ?? 'unknown'}</code>.`);
    return;
  }
  chatId = msg.chat.id;
  // A media message carries its words in `caption`, not `text`.
  const text = (msg.text ?? msg.caption ?? '').trim();
  const media = mediaRefOf(msg);

  // First contact since this process started: make sure the button menu is there.
  // /start, /help and /menu show it themselves, so don't double up.
  const selfShowsMenu = /^\/(start|help|menu)\b/i.test(text);
  if (!menuShown.has(String(chatId)) && !menuHiddenFor(chatId) && !selfShowsMenu) {
    menuShown.add(String(chatId));
    await showMenu(chatId, `⚡️ <b>Vibe</b> · <code>${esc(path.basename(app.projectsRoot))}</code>`);
  }

  // A persistent-keyboard button is just a shortcut for its command.
  const fromButton = commandForButton(text);
  if (fromButton) {
    await onCommand(fromButton, '');
    return;
  }

  if (text.startsWith('/')) {
    const [cmd, ...rest] = text.split(/\s+/);
    await onCommand(cmd.toLowerCase().replace(/@.*$/, ''), rest.join(' ').trim());
    return;
  }

  // Stickers, joins and other empty messages have nothing to send to the agent.
  if (!text && !media) return;

  if (!current) await restoreLastProject();

  // A question with no choices is answered by the next message: route it there, not to the agent.
  const awaiting = current?.pendingTextKey;
  if (awaiting) {
    current!.clearTextKey();
    await registry.dispatch(awaiting, text);
    return;
  }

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
    await sendPlain(chatId, 'Pick a project first 👇');
    await projectMenu(0);
    return;
  }
  if (current.busy) {
    if (!current.isAlive()) return void (await dropDeadAgent(current, current.deadReason() ?? 'agent gone'));
    await sendPlain(chatId, '⏳ Still working in this project. Send /stop to cancel.' + runningHint());
    return;
  }
  if (!current.isAlive()) return void (await dropDeadAgent(current, current.deadReason() ?? 'agent gone'));
  if (!current.sessionId) {
    await sendPlain(chatId, 'No session in this project yet 👇');
    await sessionMenu(undefined, 0);
    return;
  }

  if (media) {
    log(`media ${media.kind} · ${media.mimeType} · ${sizeLabel(media.file.file_size ?? 0)}`);
    let input: PromptInput | null;
    try {
      input = await buildPromptFromMedia(media, text);
    } catch (e: any) {
      await sendPlain(chatId!, `⚠️ ${esc(e.message)}`);
      return;
    }
    if (!input) return;
    void runTurn(current, input, msg).catch((e: Error) => log(`turn crashed: ${e.stack ?? e.message}`));
    return;
  }

  void runTurn(current, text, msg).catch((e: Error) => log(`turn crashed: ${e.stack ?? e.message}`));
}

/**
 * One turn as the user sees it: the prompt gets an 👀 reaction, the chat shows "typing…" for as
 * long as the agent works, and both are cleared when the turn ends.
 */
async function runTurn(session: VibeSession, input: PromptInput | string, msg: TgMessage) {
  const cid = msg.chat.id;
  const { message_id: mid } = msg;
  await tg.react(cid, mid, '👀').catch(() => {});
  void tg.sendChatAction(cid, 'typing').catch(() => {});
  // Telegram drops the "typing…" state after ~5s and whenever the bot sends or edits a message,
  // so re-arm it every 3s for as long as the turn runs — but only while its project is on
  // screen, otherwise the chat claims to be working on something you cannot see.
  const typing = setInterval(() => {
    if (current?.cwd !== session.cwd) return;
    void tg.sendChatAction(cid, 'typing').catch(() => {});
  }, 3000);
  state.patch(cid, { turnStartedAt: new Date().toISOString() });
  try {
    await session.prompt(input);
    await tg.react(cid, mid, null).catch(() => {});
  } catch (e: any) {
    log(`prompt failed: ${e.message}`);
    await tg.react(cid, mid, '😵').catch(() => {});
    if (/agent (exited|unavailable|process is not running|stdin is closed)/i.test(e.message)) {
      await dropDeadAgent(session, e.message);
    } else if (/session is already open|a turn is already running/i.test(e.message)) {
      // The session is held by another Vibe client (a terminal, for example).
      await sendPlain(
        cid,
        `🔒 ${esc(e.message)}\nThat session is busy in another Vibe client. Send /new to start a fresh one here.`,
      );
    } else {
      await sendPlain(cid, `⚠️ ${esc(e.message)}`);
    }
  } finally {
    clearInterval(typing);
    // Keep the marker while another project is still working, so a crash can still report it.
    if (!runningSessions().length) state.patch(cid, { turnStartedAt: undefined });
    // A turn that ran while another project was on screen left no trace in the chat: say what
    // happened, once, instead of streaming it. Its files stay on disk, unsent.
    const quiet = session.wasBackgrounded || current?.cwd !== session.cwd;
    const touched = session.takeTouchedFiles();
    if (quiet) {
      if (touched.length) log(`${touched.length} file(s) written in the background, not sent`);
      await postBackgroundSummary(cid, session);
    } else {
      // Files the agent wrote go out after the turn, never in the middle of the stream.
      await autoSendFiles(cid, session.cwd, touched).catch((e: Error) => log(`autosend failed: ${e.message}`));
    }
  }
}

/**
 * What the chat gets when a turn ends in a project it was not looking at: the head of the reply,
 * the gauge, and one button per project it can open. The rest is still there when it is opened.
 */
async function postBackgroundSummary(cid: number, session: VibeSession): Promise<void> {
  const name = path.basename(session.cwd);
  const text = session.answerText();
  const lines = [`📬 <b>${esc(name)}</b> · turn selesai`, ''];
  if (text) {
    const cut = text.length > 600 ? `${text.slice(0, 600)}…` : text;
    lines.push(renderMarkdownish(cut), '');
  } else {
    lines.push('<i>no text answer</i>', '');
  }
  lines.push(`<i>${esc(session.contextLine())}</i>`);
  const open = registry.add(async () => {
    await attachProject(session.cwd);
  });
  await tg
    .sendMessage(cid, lines.join('\n'), [
      [{ text: `↩ Buka ${name}`.slice(0, 60), callback_data: `cb:${open}:open` }],
    ])
    .catch((e: Error) => log(`background summary failed: ${e.message}`));
}

/** Forget a project whose agent process died, so the next message starts a fresh one. */
async function dropDeadAgent(session: VibeSession, reason: string): Promise<void> {
  const cid = chatId!;
  const dead = session;
  if (current === dead) current = null;
  await pool.stop(dead.cwd).catch(() => undefined);
  const saved = state.get(cid);
  if (saved.sessionId) state.patch(cid, { cwd: dead.cwd, sessionId: saved.sessionId });
  log(`dropped dead agent in ${dead.cwd}: ${reason}`);
  await tg
    .sendMessage(
      cid,
      `💀 <b>Agent process died</b>\n<i>${esc(reason)}</i>\nI dropped it. Send your message again and I will restart it in <b>${esc(
        path.basename(dead.cwd),
      )}</b>.`,
    )
    .catch(() => undefined);
}

async function restoreLastProject(): Promise<void> {
  const id = chatId!;
  const saved = state.get(id);
  if (!saved.cwd || !fs.existsSync(saved.cwd)) return;
  const session = await pool.open(saved.cwd);
  current = session;
  await adoptProjectState(session);
  log(`restored ${saved.cwd}${session.sessionId ? ` / ${session.sessionId}` : ''}`);
}

/**
 * Re-attach a chat to a project that may still be running a turn: keep streaming it if it is
 * live, resume the session it was on otherwise, and release the question it was holding.
 */
async function adoptProjectState(session: VibeSession): Promise<void> {
  if (session.busy) {
    session.resumeStreaming();
    await session.flushHeldQuestion();
    return;
  }
  if (!session.sessionId) {
    const saved = state.get(chatId!);
    // `sessionId` alone is what older state files carry: it belongs to `cwd`.
    const remembered = saved.sessions?.[session.cwd] ?? (saved.cwd === session.cwd ? saved.sessionId : undefined);
    if (remembered) await session.resume(remembered).catch((e: Error) => log(`could not resume ${remembered}: ${e.message}`));
  }
}

/** Remember which session a project is on, so switching back lands in the same conversation. */
function rememberSession(cid: number, session: VibeSession): void {
  state.patch(cid, { cwd: session.cwd, sessionId: session.sessionId ?? undefined });
}

// ---------------------------------------------------------------- media

/** `<project>/.telegram/inbox`, created on demand and kept out of the project's git status. */
function inboxFor(project: string): string {
  const dir = path.resolve(project, app.projectInbox);
  if (!insideRoot(dir)) throw new Error(`PROJECT_INBOX points outside PROJECTS_ROOT: ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    ensureGitExclude(project, app.projectInbox);
  } catch (e: any) {
    log(`could not update .git/info/exclude: ${e.message}`);
  }
  return dir;
}

function saveToInbox(project: string, name: string, bytes: Uint8Array): string {
  const dir = inboxFor(project);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = path.join(dir, `${stamp}-${name}`);
  fs.writeFileSync(target, bytes);
  return target;
}

async function downloadMedia(media: MediaRef): Promise<Uint8Array> {
  const limit = app.maxDownloadMb * MB;
  if (media.file.file_size && media.file.file_size > limit) {
    throw new Error(`${media.name} is ${sizeLabel(media.file.file_size)}; bots can only download up to ${app.maxDownloadMb} MB.`);
  }
  const info = await tg.getFile(media.file.file_id);
  if (!info.file_path) throw new Error('Telegram did not return a file path.');
  const bytes = await tg.downloadFile(info.file_path);
  if (bytes.length > limit) throw new Error(`${media.name} is ${sizeLabel(bytes.length)}, over the ${app.maxDownloadMb} MB limit.`);
  return bytes;
}

/** Build the prompt for a media message: image block, embedded text, or a workspace link. */
async function buildPromptFromMedia(media: MediaRef, caption: string): Promise<PromptInput | null> {
  const cid = chatId!;
  const project = current!.cwd;

  if (media.kind === 'voice' || media.kind === 'audio') return voicePrompt(media, caption);

  const bytes = await downloadMedia(media);
  const ext = IMAGE_MIMES.get(media.mimeType);
  const name = safeName(media.name, ext ? `.${ext}` : '');
  const abs = saveToInbox(project, name, bytes);
  const rel = path.relative(project, abs);
  const attachments: PromptAttachment[] = [];
  let how: string;

  if (media.kind === 'image') {
    if (!IMAGE_MIMES.has(media.mimeType)) {
      throw new Error(`Images must be png, jpeg, gif or webp — this one is ${media.mimeType}.`);
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(`Vibe accepts at most 10 MB per image; this one is ${sizeLabel(bytes.length)}.`);
    }
    attachments.push({ kind: 'image', mimeType: media.mimeType, data: Buffer.from(bytes).toString('base64') });
    how = 'sent to the model as an image';
  } else if (isTextish(media.mimeType, name) && bytes.length <= EMBED_MAX_BYTES) {
    attachments.push({ kind: 'text', uri: `file://${abs}`, mimeType: media.mimeType, text: Buffer.from(bytes).toString('utf8') });
    how = 'embedded in the prompt';
  } else {
    attachments.push({ kind: 'resource', uri: `file://${abs}`, name, mimeType: media.mimeType, size: bytes.length });
    how = 'linked — open it in the workspace';
  }

  await sendPlain(cid, `📎 <code>${esc(rel)}</code> · ${sizeLabel(bytes.length)} · ${esc(how)}`);
  const body = [caption, `[attached: ${rel}]`].filter(Boolean).join('\n\n');
  return { text: body, attachments };
}

/** Voice note (or audio file) → transcript → prompt. Transcription happens on the bot side. */
async function voicePrompt(media: MediaRef, caption: string): Promise<PromptInput | null> {
  const cid = chatId!;
  const project = current!.cwd;
  const stt = {
    apiKey: app.mistralApiKey,
    model: app.sttModel,
    language: app.sttLanguage,
    ffmpegBin: app.ffmpegBin,
  };
  if (!sttEnabled(stt)) {
    await sendPlain(cid, '🎙 Voice notes are off: set <code>MISTRAL_API_KEY</code> in <code>.env</code> and restart.');
    return null;
  }
  if (media.file.duration && media.file.duration > app.sttMaxSec) {
    await sendPlain(cid, `🎙 Too long: ${media.file.duration}s (limit ${app.sttMaxSec}s).`);
    return null;
  }

  const bytes = await downloadMedia(media);
  let text: string;
  try {
    text = await transcribe(bytes, media.kind === 'voice' ? 'voice.oga' : safeName(media.name), stt);
  } catch (e: any) {
    await sendPlain(cid, `🎙 ${esc(e.message)}`);
    return null;
  }
  if (!text) {
    await sendPlain(cid, '🎙 Nothing was heard in that recording.');
    return null;
  }

  // Music or an audio file also stays on disk; a voice note only becomes text.
  const extra: string[] = [];
  if (media.kind === 'audio') {
    const abs = saveToInbox(project, safeName(media.name, '.m4a'), bytes);
    extra.push(`[attached: ${path.relative(project, abs)}]`);
  }
  await sendPlain(cid, `🎙 ${esc(text)}`);
  if (!app.sttAutoPrompt) return null;
  return { text: [caption, text, ...extra].filter(Boolean).join('\n\n') };
}

/** Upload one local file: images as photos, everything else as a document. */
async function sendLocalFile(cid: number, project: string, abs: string): Promise<boolean> {
  const bytes = new Uint8Array(fs.readFileSync(abs));
  const name = path.basename(abs);
  const mimeType = mimeOf(name);
  const caption = `📎 <code>${esc(path.relative(project, abs))}</code> · ${sizeLabel(bytes.length)}`;
  const photo = IMAGE_MIMES.has(mimeType);
  await tg.sendChatAction(cid, photo ? 'upload_photo' : 'upload_document').catch(() => {});
  const upload: TgUpload = { name, bytes, mimeType };
  if (photo) await tg.sendPhoto(cid, upload, caption);
  else await tg.sendDocument(cid, upload, caption);
  return true;
}

/** After a turn: send the files the agent wrote, bounded and filtered. */
async function autoSendFiles(cid: number, project: string, files: string[]): Promise<void> {
  if (!app.autoSend || !files.length) return;
  if (state.get(cid).autoSend === false) return;
  const inbox = path.resolve(project, app.projectInbox);
  let sent = 0;
  for (const file of files) {
    if (sent >= app.autoSendMax) {
      log(`autosend capped at ${app.autoSendMax} files for this turn`);
      break;
    }
    if (!file.startsWith(`${project}${path.sep}`) || !insideRoot(file)) continue;
    if (file.startsWith(`${inbox}${path.sep}`)) continue;
    if (AUTO_SEND_IGNORE.some((re) => re.test(file))) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > app.autoSendMaxMb * MB) continue;
    try {
      if (await sendLocalFile(cid, project, file)) sent += 1;
    } catch (e: any) {
      log(`could not send ${file}: ${e.message}`);
    }
  }
}

/** `/send <path>`: resolve inside the project, refuse anything outside the root. */
async function sendPath(cid: number, arg: string): Promise<void> {
  if (!current) return void (await sendPlain(cid, 'No project open. Use /projects first.'));
  const raw = arg.trim();
  if (!raw) return void (await sendPlain(cid, 'Usage: <code>/send &lt;path&gt;</code>'));
  const abs = path.resolve(current.cwd, raw);
  if (!insideRoot(abs)) {
    return void (await sendPlain(cid, `Refused: <code>${esc(abs)}</code> is outside\n<code>${esc(app.projectsRoot)}</code>`));
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return void (await sendPlain(cid, `Not found: <code>${esc(abs)}</code>`));
  }
  if (!stat.isFile()) return void (await sendPlain(cid, `<code>${esc(abs)}</code> is not a file.`));
  if (stat.size > app.sendMaxMb * MB) {
    return void (await sendPlain(cid, `Too big: ${sizeLabel(stat.size)} (limit ${app.sendMaxMb} MB).`));
  }
  try {
    await sendLocalFile(cid, current.cwd, abs);
  } catch (e: any) {
    await sendPlain(cid, `⚠️ ${esc(e.message)}`);
  }
}

// ---------------------------------------------------------------- commands

/**
 * Every finished message carries the persistent keyboard. Telegram attaches a reply keyboard to a
 * message, and deleting that message takes the keyboard with it — which is why sending a throwaway
 * `·` and deleting it made the buttons flicker. Riding on real messages keeps them there.
 */
function sendPlain(cid: number, html: string, keyboard?: Keyboard): Promise<number> {
  const reply = replyKeyboardFor(cid);
  // The keyboard arrived with this message, so the chat has one: no need to push it again.
  if (reply) menuShown.add(String(cid));
  return tg.sendMessage(cid, html, keyboard, reply);
}

/**
 * A message the bot will edit afterwards — a live bubble, an approval, a question, a notice.
 * Telegram refuses to edit a message that carried a reply keyboard ("message can't be edited"),
 * so these are the one kind of message that must go out bare.
 */
function sendEditable(cid: number, html: string, keyboard?: Keyboard): Promise<number> {
  return tg.sendMessage(cid, html, keyboard);
}

/** The keyboard to attach, or nothing while the menu is hidden for this chat. */
function replyKeyboardFor(cid: number): (ReplyKeyboardOptions & { rows: ReplyKeyboard }) | undefined {
  if (menuHiddenFor(cid)) return undefined;
  return { rows: menuRows(), placeholder: PLACEHOLDER };
}

async function showMenu(cid: number, html: string): Promise<void> {
  menuShown.add(String(cid));
  if (menuHiddenFor(cid)) state.patch(cid, { menuHidden: false });
  await sendPlain(cid, html).catch((e: Error) => log(`menu failed: ${e.message}`));
}

async function hideMenu(cid: number): Promise<void> {
  state.patch(cid, { menuHidden: true });
  menuShown.delete(String(cid));
  await tg.hideReplyKeyboard(cid, '⌨️ Menu hidden. /menu brings it back.').catch(() => undefined);
}

/**
 * A session command arrived while the agent is still working. There is one turn at a time, so the
 * choice is explicit: stop that turn, go somewhere else, or start a fresh session there.
 */
async function busyGuard(cid: number, cmd: string, arg: string): Promise<void> {
  const session = current!;
  const name = path.basename(session.cwd);
  const running = session.runningTool();

  const stopThenRun = registry.add(async () => {
    if (!(await stopForCommand(cid, session))) return;
    await onCommand(cmd, arg);
  });
  const moveOn = registry.add(async () => projectMenu(0));
  const freshSession = registry.add(async () => {
    if (!(await stopForCommand(cid, session))) return;
    current = session;
    await newSessionHere();
  });

  await sendPlain(
    cid,
    [
      `⏳ <b>${esc(name)}</b> masih mengerjakan turn${running ? ` · <i>${esc(running)}</i>` : ''}`,
      `<code>${esc(cmd)}</code> mengubah sesi, jadi tidak bisa dipakai sekarang.`,
      '',
      '<i>Pilih jalan keluarnya:</i>',
    ].join('\n'),
    [
      [{ text: '⏹ Stop, lalu jalankan', callback_data: `cb:${stopThenRun}:stop` }],
      [{ text: '📁 Pindah project', callback_data: `cb:${moveOn}:open` }],
      [{ text: '✨ New session di sini', callback_data: `cb:${freshSession}:new` }],
    ],
  );
}

/** Stop the turn for a queued command. Returns false when the agent had to be killed. */
async function stopForCommand(cid: number, session: VibeSession): Promise<boolean> {
  const name = path.basename(session.cwd);
  await sendPlain(cid, `🛑 Menghentikan turn di <b>${esc(name)}</b>…`);
  const graceful = await session.forceStop();
  if (graceful) return true;
  if (session.isAlive()) await dropDeadAgent(session, 'turn ignored the cancel');
  else if (current === session) current = null;
  await sendPlain(cid, `💀 Turn di <b>${esc(name)}</b> tidak mau berhenti, agentnya saya matikan. Kirim ulang perintahnya.`);
  return false;
}

async function onCommand(cmd: string, arg: string) {
  const cid = chatId!;
  if (!current) await restoreLastProject();

  // A command that changes the session cannot run under a live turn: offer the way out instead of
  // failing deep inside ACP with "a turn is already running".
  if (current?.busy && needsIdle(cmd)) return void (await busyGuard(cid, cmd, arg));

  switch (cmd) {
    case '/start':
    case '/help':
      if (menuHiddenFor(cid)) return void (await sendPlain(cid, HELP));
      return void (await showMenu(cid, HELP));

    case '/menu':
      if (arg === 'off' || arg === 'hide') return void (await hideMenu(cid));
      return void (
        await showMenu(
          cid,
          current
            ? `<b>${esc(path.basename(current.cwd))}</b>\n<i>${esc(current.contextLine())}</i>`
            : `No project open yet — <b>📁 Projects</b> to start.`,
        )
      );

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

    case '/stop': {
      // `/stop all` and `/stop <project>` exist because a turn you cannot see is still a turn.
      if (arg === 'all') return void (await stopTurns(cid, runningSessions()));
      const named = arg ? runningSessions().filter((s) => path.basename(s.cwd) === arg) : [];
      if (arg && !named.length) return void (await sendPlain(cid, `🛑 Nothing running in <b>${esc(arg)}</b>.`));
      if (!arg) {
        if (!current) return void (await sendPlain(cid, '🛑 Nothing is running.' + runningHint()));
        if (!current.isAlive()) return void (await dropDeadAgent(current, current.deadReason() ?? 'agent gone'));
      }
      const targets = named.length ? named : current?.busy ? [current] : [];
      if (!targets.length) {
        current?.stop();
        return void (await sendPlain(cid, '🛑 Nothing is running.' + runningHint()));
      }
      return void (await stopTurns(cid, targets));
    }

    case '/status':
      return void (await sendPlain(cid, statusText()));

    case '/send':
      return void (await sendPath(cid, arg));

    case '/autosend': {
      const wanted = arg === 'on' ? true : arg === 'off' ? false : (state.get(cid).autoSend ?? app.autoSend);
      if (arg === 'on' || arg === 'off') state.patch(cid, { autoSend: arg === 'on' });
      return void (await sendPlain(cid, `Auto-send files: <b>${wanted ? 'on' : 'off'}</b>`));
    }

    case '/context':
      return void (await sendPlain(cid, `<i>${esc(current?.contextLine() ?? 'no session')}</i>`));

    case '/model':
      return void (await configMenu('model', 'Model'));
    case '/thinking':
      return void (await configMenu('thinking', 'Thinking'));
    case '/mode':
      return void (await configMenu('mode', 'Approval mode'));
    case '/agent':
      return void (await configMenu('agent', 'Agent'));

    case '/plan': {
      if (!current?.sessionId) return void (await sendPlain(cid, 'No session open.'));
      const want = arg === 'on' ? true : arg === 'off' ? false : !current.isPlan();
      await current.setPlan(want);
      return void (await sendPlain(cid, want ? '📐 Plan mode ON (read-only).' : '🛠 Plan mode OFF.'));
    }

    case '/trust':
      if (!current) return void (await sendPlain(cid, 'No project open.'));
      return void (await trustPrompt(current));

    default:
      await sendPlain(cid, `Unknown command <code>${esc(cmd)}</code>. /help`);
  }
}

function statusText(): string {
  if (!current) return 'No project open. /projects' + runningHint();
  const running = runningSessions();
  const others = running.filter((s) => s !== current);
  return [
    `<b>${esc(current.cwd)}</b>${current.busy ? ' · ⏳ turn running' : ''}`,
    `trust ${esc(current.trust ?? 'unknown')}`,
    `session ${esc(current.sessionId ?? '—')}`,
    `model ${esc(current.value('model'))} · thinking ${esc(current.value('thinking'))}`,
    `mode ${esc(current.value('mode') || current.modes.current)} · agent ${esc(current.value('agent'))}`,
    `<i>${esc(current.contextLine())}</i>`,
    ...(others.length ? ['', `<b>Background</b>${others.map(busyLine).join('')}`] : []),
  ].join('\n');
}

/** `\n⏳ name · tool · 12s` for a project whose turn is running in the background. */
function busyLine(s: VibeSession): string {
  const tool = s.runningTool();
  return `\n⏳ <b>${esc(path.basename(s.cwd))}</b>${tool ? ` · <i>${esc(tool)}</i>` : ''}`;
}

/** Every live project with a turn still running, focused or not. */
function runningSessions(): VibeSession[] {
  return pool
    .list()
    .map((cwd) => pool.get(cwd))
    .filter((s): s is VibeSession => !!s && s.busy);
}

/** One line naming the turns you cannot see, so /stop does not look like it did nothing. */
function runningHint(): string {
  const others = runningSessions().filter((s) => s !== current);
  if (!others.length) return '';
  return `\nElsewhere: ${others.map((s) => `<b>${esc(path.basename(s.cwd))}</b>`).join(', ')} — /stop all`;
}

async function stopTurns(cid: number, targets: VibeSession[]): Promise<void> {
  if (!targets.length) return void (await sendPlain(cid, '🛑 Nothing is running.'));
  await sendPlain(cid, `🛑 Cancelling ${targets.map((s) => `<b>${esc(path.basename(s.cwd))}</b>`).join(', ')}…`);
  const results = await Promise.all(targets.map(async (s) => ({ s, graceful: await s.forceStop() })));
  const stopped = results.filter((r) => r.graceful).map((r) => path.basename(r.s.cwd));
  const stuck = results.filter((r) => !r.graceful);
  const lines: string[] = [];
  if (stopped.length) lines.push(`🛑 Cancelled: ${stopped.map((n) => `<b>${esc(n)}</b>`).join(', ')}`);
  for (const r of stuck) {
    if (r.s.isAlive()) await dropDeadAgent(r.s, 'turn ignored the cancel');
  }
  if (stuck.length) {
    lines.push(`💀 Killed after ignoring the cancel: ${stuck.map((r) => `<b>${esc(path.basename(r.s.cwd))}</b>`).join(', ')}`);
  }
  await sendPlain(cid, lines.join('\n'));
}

// ---------------------------------------------------------------- projects

async function projectMenu(page: number) {
  const cid = chatId!;
  const dirs = listProjects();
  if (!dirs.length) {
    const key = registry.add(async () => {
      pending = { kind: 'project-name' };
      await sendPlain(cid, 'Name for the new project? (letters, digits, dot, dash, underscore)');
    });
    await sendPlain(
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
    const full = path.join(app.projectsRoot, dir);
    // ● the project on screen, ⏳ a project still working somewhere else.
    const mark = current?.cwd === full ? '● ' : pool.get(full)?.busy ? '⏳ ' : '📁 ';
    return [{ text: `${mark}${dir}${isGit(dir) ? ' ·git' : ''}`.slice(0, 60), callback_data: `cb:${key}:open` }];
  });

  const newKey = registry.add(async () => {
    pending = { kind: 'project-name' };
    await sendPlain(cid, 'Name for the new project? (letters, digits, dot, dash, underscore)');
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

  await sendPlain(cid, `<b>Projects</b>\n<code>${esc(app.projectsRoot)}</code>`, rows);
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
    await sendPlain(cid, 'Invalid name. Use letters, digits, dot, dash or underscore (max 64).');
    return;
  }
  const cwd = path.join(app.projectsRoot, name);
  if (fs.existsSync(cwd)) {
    await sendPlain(cid, `Already exists: <code>${esc(cwd)}</code>`);
    return;
  }
  fs.mkdirSync(cwd, { recursive: true });
  await sendPlain(cid, `📁 Created <code>${esc(cwd)}</code>`);
  await attachProject(cwd, { newSession: true });
}

async function attachPath(arg: string) {
  const cid = chatId!;
  const raw = arg.startsWith('~') ? path.join(process.env.HOME ?? '', arg.slice(1)) : arg;
  const resolved = path.resolve(app.projectsRoot, raw);
  if (!insideRoot(resolved)) {
    await sendPlain(cid, `Refused: <code>${esc(resolved)}</code> is outside\n<code>${esc(app.projectsRoot)}</code>`);
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    await sendPlain(cid, `Not a directory: <code>${esc(resolved)}</code>`);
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
  const previous = current;
  const session = await pool.open(cwd);
  current = session;
  state.patch(cid, { cwd });
  // The project being left keeps working, silently: freeze its bubbles, keep the turn alive.
  if (previous && previous !== session) await previous.goBackground();
  log(`project ${cwd}`);

  if (opts.newSession) return void (await newSessionHere());
  // A turn may already be running here: re-attach to it instead of asking which session.
  if (session.busy) {
    await adoptProjectState(session);
    const running = session.runningTool();
    await sendPlain(
      cid,
      `⏳ <b>${esc(path.basename(cwd))}</b> masih jalan${running ? ` · <i>${esc(running)}</i>` : ''}` +
        '\nStreame dilanjutkan dari sini.',
    );
    return;
  }
  await adoptProjectState(session);
  if (session.sessionId && !opts.ask) {
    rememberSession(cid, session);
    await sendPlain(cid, `Project <b>${esc(path.basename(cwd))}</b> · session <code>${esc(session.sessionId)}</code>`);
    await session.flushHeldQuestion();
    return void (await trustPrompt(session));
  }
  if (session.sessionId) {
    // Already had a live session in this project: offer it as the default.
    rememberSession(cid, session);
    await sendPlain(cid, `Project <b>${esc(path.basename(cwd))}</b> is already open.`, [
      [
        {
          text: '↩ Continue current session',
          callback_data: `cb:${registry.add(async () => {
            await sendPlain(cid, 'Continuing.');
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
    await sendPlain(cid, 'No project open. Use /projects first.');
    return;
  }

  // A session running a turn cannot answer `session/list` cleanly: ask through a throwaway
  // process instead, so browsing never disturbs a turn that is still working.
  let temporary: VibeSession | null = null;
  let lister = current;
  if (!lister || lister.busy) {
    temporary = await pool.temporary(scope ?? app.projectsRoot);
    lister = temporary;
  }
  let sessions: SessionSummary[] = [];
  try {
    sessions = await lister.listSessions(scope);
    // Never show sessions from directories the bot cannot open.
    if (scope === undefined) sessions = sessions.filter((s) => insideRoot(s.cwd));
  } catch (e: any) {
    await sendPlain(cid, `⚠️ could not list sessions: ${esc(e.message)}`);
    return;
  } finally {
    temporary?.kill();
  }

  sessions.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  const perPage = 8;
  const pages = Math.max(1, Math.ceil(sessions.length / perPage));
  const slice = sessions.slice(page * perPage, page * perPage + perPage);

  const rows: Keyboard = [];
  const newKey = registry.add(async () => {
    // The new session belongs to the project the menu was built for, not to whatever is on
    // screen right now.
    if (scope && current?.cwd !== scope) return void (await attachProject(scope, { newSession: true }));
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
  await sendPlain(cid, `${header}${sessions.length ? ` · ${sessions.length}` : ' · none yet'}`, rows);
}

async function openSession(s: SessionSummary) {
  const cid = chatId!;
  const cwd = s.cwd || current?.cwd;
  if (!cwd) return void (await sendPlain(cid, 'This session has no directory.'));

  const notice = await sendEditable(cid, `⏳ restoring <i>${esc(s.title ?? s.sessionId)}</i>…`);
  const previous = current;
  const session = current?.cwd === cwd ? current : await pool.open(cwd);
  // A turn is running in this project: go back to it rather than yanking the session away.
  if (session.busy) {
    current = session;
    state.patch(cid, { cwd });
    if (previous && previous !== session) await previous.goBackground();
    await tg.editMarkup(cid, notice, undefined, `<i>a turn is still running</i>`);
    await adoptProjectState(session);
    return;
  }
  const resumed = await session.resume(s.sessionId);
  current = session;
  if (previous && previous !== session) await previous.goBackground();
  state.patch(cid, { cwd, sessionId: s.sessionId });
  await tg.editMarkup(cid, notice, undefined, `<i>restored</i>`);
  await postRecap(resumed, s);
  await trustPrompt(session);
}

async function postRecap(replay: Replay, info: SessionSummary) {
  const cid = chatId!;
  const messages = replay.messages.filter((m) => m.text.trim());
  if (!messages.length) {
    await sendPlain(cid, `↩ Switched to <b>${esc(replay.title ?? info.title ?? 'session')}</b> (already open in this process).`);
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
    return `${who} ${renderMarkdownish(text)}`;
  });
  await sendPlain(cid, [...head, '', ...body].join('\n'));
}

async function newSessionHere() {
  const cid = chatId!;
  if (!current) return void (await sendPlain(cid, 'No project open. Use /projects first.'));
  await current.newSession();
  if (app.startModel) await current.setConfig('model', app.startModel).catch(() => undefined);
  if (app.startThinking) await current.setConfig('thinking', app.startThinking).catch(() => undefined);
  if (app.startMode) await current.setMode(app.startMode).catch(() => undefined);
  rememberSession(cid, current);
  await sendPlain(cid, `🆕 New session in <b>${esc(path.basename(current.cwd))}</b>\n<i>${esc(current.contextLine())}</i>`);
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
        await sendPlain(cid, `Trust: <b>${esc(status ?? 'unknown')}</b>`);
      } catch (e: any) {
        await sendPlain(cid, `⚠️ ${esc(e.message)}`);
      }
    });
    rows.push([{ text: labels[decision]!, callback_data: `cb:${key}:${decision}` }]);
  }
  await sendPlain(
    cid,
    `⚠️ <b>Untrusted folder</b>\n<code>${esc(session.cwd)}</code>\nVibe will not load this folder's project config (AGENTS.md, .vibe/) until you trust it.`,
    rows,
  );
}

// ---------------------------------------------------------------- config menus

async function configMenu(configId: string, title: string) {
  const cid = chatId!;
  if (!current?.sessionId) return void (await sendPlain(cid, 'No session open.'));
  const option = current.configs.get(configId);
  if (!option) return void (await sendPlain(cid, `No <code>${esc(configId)}</code> option.`));

  const rows: Keyboard = option.options.slice(0, 24).map((opt) => {
    const key = registry.add(async () => {
      await current!.setConfig(configId, opt.value);
      await sendPlain(cid, `${title}: <b>${esc(opt.name)}</b>`);
    });
    const mark = opt.value === option.currentValue ? '● ' : '';
    return [{ text: `${mark}${opt.name}`.slice(0, 60), callback_data: `cb:${key}:pick` }];
  });
  await sendPlain(cid, `<b>${title}</b> — current <code>${esc(option.currentValue)}</code>`, rows);
}

// ---------------------------------------------------------------- callbacks

async function onCallback(cb: NonNullable<TgUpdate['callback_query']>) {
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

/**
 * If the process died while a turn was running, say so as soon as it is back: the user should
 * never have to prompt first to learn that their request was cut off.
 */
async function reportInterruptedTurn(cid: number): Promise<void> {
  const saved = state.get(cid);
  if (!saved.turnStartedAt) return;
  const when = ago(saved.turnStartedAt);
  const project = saved.cwd ? ` in <b>${esc(path.basename(saved.cwd))}</b>` : '';
  state.patch(cid, { turnStartedAt: undefined });
  log(`turn interrupted by a restart (started ${when}); notifying chat ${cid}`);
  await tg
    .sendMessage(
      cid,
      [
        '⚠️ <b>Turn sebelumnya terputus</b>',
        `Bot restart saat turn masih jalan${project} — mulai ${esc(when)}.`,
        'Sesi tetap tersimpan, tapi jawabannya tidak pernah selesai. Kirim ulang pesanmu kalau mau dilanjutkan.',
      ].join('\n'),
    )
    .catch(() => undefined);
}

/** Stop the poller and every agent process, so no session lease is left behind. */
async function shutdown(signal: string) {
  log(`${signal} received, stopping`);
  ac.abort();
  current?.stop();
  // Wait for the agents: exiting at once leaves vibe-acp behind and systemd has to SIGKILL the
  // cgroup after its timeout.
  await pool.stopAll().catch(() => undefined);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
