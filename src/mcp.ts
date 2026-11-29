// `send_file` as a real MCP tool, so the agent hands a file to this chat itself instead of
// waiting for the bot to notice what it wrote.
//
// The bot starts this server through `mcpServers` in `session/new` (see `session.ts`), one
// process per session, so the chat it may post to and the directory it may read are fixed in
// the environment it inherits. Nothing here talks to the bot: it calls the Bot API directly.
//
// Protocol: MCP over stdio, one JSON-RPC 2.0 object per line.
import fs from 'node:fs';
import path from 'node:path';
import { Telegram } from './telegram.ts';
import { IMAGE_MIMES, MB, mimeOf, sizeLabel } from './media.ts';

type Json = Record<string, any>;

const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
const chatId = Number(process.env.TELEGRAM_CHAT_ID ?? '');
const root = path.resolve(process.env.TELEGRAM_PROJECT_ROOT ?? process.cwd());
const maxMb = Number(process.env.SEND_MAX_MB ?? '50') || 50;
const protocolVersion = process.env.MCP_PROTOCOL_VERSION ?? '2025-06-18';

const tg = new Telegram(token);

const TOOLS = [
  {
    name: 'send_file',
    description:
      'Send a file from the project to the Telegram chat the user is writing from. Use it whenever ' +
      'the answer is a document (PDF, archive, report) or an image the user should receive. Images ' +
      'go as photos, everything else as a document. The path must be inside the project directory. ' +
      'The file appears in the chat immediately; do not also print its contents.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File to send: relative to the project directory, or an absolute path inside it.',
        },
        caption: {
          type: 'string',
          description: 'Optional caption shown under the file. Telegram HTML is allowed (<b>, <i>, <code>).',
        },
        as_document: {
          type: 'boolean',
          description: 'Send an image as a document instead of a photo, keeping the original bytes.',
        },
      },
      required: ['path'],
    },
  },
];

function write(msg: Json) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const ok = (id: Json['id'], result: Json) => write({ jsonrpc: '2.0', id, result });
const rpcError = (id: Json['id'], code: number, message: string) =>
  write({ jsonrpc: '2.0', id, error: { code, message } });

/** A tool failure the model should read: reported as content with `isError`, not as a crash. */
const toolError = (id: Json['id'], message: string) =>
  ok(id, { content: [{ type: 'text', text: message }], isError: true });
const toolOk = (id: Json['id'], message: string) => ok(id, { content: [{ type: 'text', text: message }] });

function insideRoot(abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolve(raw: string): string {
  return path.resolve(root, raw.replace(/^~(?=\/|$)/, root));
}

async function sendFile(id: Json['id'], args: Json) {
  if (!token) return toolError(id, 'Sending files is off: the bot has no TELEGRAM_BOT_TOKEN.');
  if (!Number.isFinite(chatId) || chatId === 0) return toolError(id, 'Sending files is off: no chat is bound to this session.');

  const raw = String(args.path ?? '').trim();
  if (!raw) return toolError(id, '`path` is required.');

  const abs = resolve(raw);
  if (!insideRoot(abs)) return toolError(id, `Refused: ${abs} is outside the project directory ${root}.`);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return toolError(id, `Not found: ${abs}`);
  }
  if (!stat.isFile()) return toolError(id, `Not a file: ${abs}`);
  if (stat.size === 0) return toolError(id, `Empty file, nothing to send: ${abs}`);
  if (stat.size > maxMb * MB) return toolError(id, `Too big: ${sizeLabel(stat.size)} (limit ${maxMb} MB).`);

  const name = path.basename(abs) || 'file';
  const mimeType = mimeOf(name);
  const bytes = new Uint8Array(fs.readFileSync(abs));
  const upload = { name, bytes, mimeType };
  const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;

  try {
    const photo = IMAGE_MIMES.has(mimeType) && args.as_document !== true;
    if (photo) await tg.sendPhoto(chatId, upload, caption);
    else await tg.sendDocument(chatId, upload, caption);
  } catch (e: any) {
    return toolError(id, `Telegram refused the upload: ${e.message}`);
  }
  const rel = path.relative(root, abs);
  return toolOk(id, `Sent ${rel} (${sizeLabel(stat.size)}) to the chat.`);
}

async function callTool(id: Json['id'], params: Json) {
  const name = String(params?.name ?? '');
  const args = (params?.arguments ?? {}) as Json;
  if (name !== 'send_file') return rpcError(id, -32602, `unknown tool ${name}`);
  await sendFile(id, args);
}

/** Uploads in flight: stdin closing must not cut an answer off mid-send. */
const inFlight = new Set<Promise<unknown>>();

function track(work: Promise<unknown>) {
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
}

function handle(msg: Json) {
  const { id, method, params } = msg;
  // Notifications carry no id and expect no answer.
  if (id === undefined || id === null) return;

  switch (method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: params?.protocolVersion ?? protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'telegram', version: '0.1.0' },
        instructions:
          'Use send_file to deliver a finished file to the user in Telegram; it is the only way ' +
          'a file reaches them.',
      });
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: TOOLS });
    case 'tools/call':
      track(callTool(id, params ?? {}).catch((e: Error) => toolError(id, `send_file failed: ${e.message}`)));
      return undefined;
    case 'resources/list':
      return ok(id, { resources: [] });
    case 'prompts/list':
      return ok(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `method not supported: ${method}`);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let cut: number;
  while ((cut = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    if (!line) continue;
    let msg: Json;
    try {
      msg = JSON.parse(line);
    } catch {
      rpcError(null, -32700, 'invalid JSON');
      continue;
    }
    handle(msg);
  }
});
process.stdin.on('end', async () => {
  // Let an upload finish and answer, then leave: a dropped answer looks like a broken tool.
  while (inFlight.size) await Promise.allSettled([...inFlight]);
  process.exit(0);
});
