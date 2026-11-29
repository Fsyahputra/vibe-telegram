// Verifies the project/session plumbing without Telegram: pool reuse, session listing,
// resume-with-recap, leases across processes, and the trust extension.
// Creates throwaway projects under /tmp. Costs two small model calls.
// Run: node scripts/smoke-projects.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CallbackRegistry, VibeSession } from '../src/session.ts';
import { ProjectPool } from '../src/pool.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-telegram-projects-'));
const projectA = path.join(root, 'alpha');
const projectB = path.join(root, 'beta');
fs.mkdirSync(projectA);
fs.mkdirSync(projectB);
console.log('projects root:', root);

const ports = {
  send: async () => 1,
  edit: async () => undefined,
  editMarkup: async () => undefined,
  streamIntervalMs: 200,
};
const quiet = () => undefined;

const pool = new ProjectPool({
  bin: process.env.VIBE_BIN ?? 'vibe-acp',
  ports: () => ports,
  registry: new CallbackRegistry(),
  log: quiet,
  maxProjects: 2,
  idleTimeoutMin: 30,
});

// 1. one process per directory, reused
const a1 = await pool.open(projectA);
const a2 = await pool.open(projectA);
const b = await pool.open(projectB);
console.log('1) reused:', a1 === a2, '| live projects:', pool.list().length);

// 2. a session, a turn, and the listing the /sessions menu is built from
await a1.newSession();
const sid = a1.sessionId!;
await a1.prompt('Reply with exactly: alpha-ok');
const listed = await a1.listSessions(projectA);
const all = await b.listSessions();
console.log('2) session', sid.slice(0, 8), '| listed:', listed.length, '| title:', JSON.stringify(listed[0]?.title));
console.log('2) all sessions:', all.length, '| dirs:', [...new Set(all.map((s) => path.basename(s.cwd)))].join(','));
console.log('2) ctx:', a1.contextLine());

// 3. switching sessions inside one process (this is what tapping a row does)
await a1.newSession();
await a1.prompt('Reply with exactly: second-ok');
const switched = await a1.resume(sid);
console.log('3) same-process switch, switched session id:', a1.sessionId === sid, '| replay messages:', switched.messages.length);

// 4. a fresh process resumes the saved session, but only once the old one released its lease
const probe = new VibeSession(process.env.VIBE_BIN ?? 'vibe-acp', projectA, ports, new CallbackRegistry(), quiet);
await probe.connect();
let busy = '';
try {
  await probe.resume(sid);
} catch (e: any) {
  busy = e.message;
}
await probe.killAndWait();
console.log('4) while another process holds it →', busy || 'unexpectedly loaded');

await pool.stop(projectA);
const cold = new VibeSession(process.env.VIBE_BIN ?? 'vibe-acp', projectA, ports, new CallbackRegistry(), quiet);
await cold.connect();
const replay = await cold.resume(sid);
console.log('4) after release → title:', replay.title ?? '(none)', '| messages:', replay.messages.length);
console.log('4) tail:', replay.messages.slice(-2).map((m) => `${m.role}:${m.text.trim().slice(0, 30)}`).join(' | '));
console.log('4) trust of a /tmp project:', cold.trust);

// 5. trust extension, on a folder that actually carries project config
const trustDir = path.join(root, 'gamma');
fs.mkdirSync(trustDir);
fs.writeFileSync(path.join(trustDir, 'AGENTS.md'), '# test project\n');
const t = new VibeSession(process.env.VIBE_BIN ?? 'vibe-acp', trustDir, ports, new CallbackRegistry(), quiet);
await t.connect();
await t.newSession();
console.log('5) trust:', t.trust, '| decisions:', t.trustDecisions().join(',') || '(none)');
if (t.trustDecisions().includes('trust_cwd')) console.log('5) decideTrust(cwd) →', await t.decideTrust('trust_cwd'));
await t.killAndWait();

cold.kill();
pool.shutdown();
console.log('done');
process.exit(0);
