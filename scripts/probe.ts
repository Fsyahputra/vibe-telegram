// Handshake probe: verifies vibe-acp speaks what the bot expects.
// Prints the real wire shapes of initialize, session/new and set_config_option.
// Run: node scripts/probe.ts [cwd]
import { spawn } from 'node:child_process';

const cwd = process.argv[2] ?? process.cwd();
const proc = spawn('vibe-acp', [], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
let nextId = 1;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
const log = (...a: any[]) => console.error('[probe]', ...a);

function send(msg: any) {
  proc.stdin.write(JSON.stringify(msg) + '\n');
}
function request(method: string, params: any) {
  const id = nextId++;
  return new Promise<any>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

proc.stdout.setEncoding('utf8');
proc.stdout.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      log('non-json line:', line.slice(0, 200));
      continue;
    }
    if (msg.id !== undefined && msg.method) {
      log('incoming request:', msg.method);
      // Answer everything defensively so the handshake never hangs.
      if (msg.method === 'session/request_permission') {
        send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
      } else if (msg.method === 'elicitation/create') {
        send({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline' } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported' } });
      }
    } else if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p?.reject(new Error(JSON.stringify(msg.error))) : p?.resolve(msg.result);
    } else if (msg.method) {
      if (msg.method !== 'session/update') log('notification:', msg.method);
      else {
        const u = msg.params?.update ?? {};
        if (u.sessionUpdate !== 'agent_message_chunk') log('update:', u.sessionUpdate, JSON.stringify(u).slice(0, 160));
      }
    }
  }
});
proc.stderr.setEncoding('utf8');
proc.stderr.on('data', (d: string) => {
  const s = d.trim();
  if (s) log('agent stderr:', s.slice(0, 300));
});

async function main() {
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'vibe-telegram-probe', version: '0.0.1' },
  });
  console.log('### initialize result\n' + JSON.stringify(init, null, 1));

  const session = await request('session/new', { cwd, mcpServers: [] });
  console.log('### session/new result\n' + JSON.stringify(session, null, 1));

  const sid = session.sessionId;
  for (const [configId, value] of [
    ['thinking', 'low'],
    ['mode', 'accept-edits'],
  ] as const) {
    try {
      const r = await request('session/set_config_option', { sessionId: sid, configId, value });
      console.log(`### set_config_option ${configId}=${value} -> ok\n` + JSON.stringify(r).slice(0, 600));
    } catch (e: any) {
      console.log(`### set_config_option ${configId}=${value} -> FAILED: ${e.message}`);
    }
  }
  try {
    const list = await request('session/list', { cwd });
    console.log('### session/list result (first 400 chars)\n' + JSON.stringify(list).slice(0, 400));
  } catch (e: any) {
    console.log('### session/list FAILED: ' + e.message);
  }
  proc.kill();
  process.exit(0);
}

main().catch(async (e) => {
  console.error('probe failed:', e.message);
  proc.kill();
  process.exit(1);
});
