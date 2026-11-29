// Offline smoke test for the multi-project rules: only the project on screen streams, a turn
// that goes to the background freezes its bubbles and reports `wasBackgrounded`, coming back
// resumes the same bubbles instead of posting a second copy, a question asked off screen is
// held until the project is opened, and a running turn is never evicted for the process limit.
// Run: node scripts/smoke-background.ts
import assert from 'node:assert/strict';
import { CallbackRegistry, VibeSession } from '../src/session.ts';
import { ProjectPool } from '../src/pool.ts';

const plain = (html: string) => html.replace(/<[^>]+>/g, '');

let sends = 0;
let edits = 0;
const sent: string[] = [];
const edited: string[] = [];
let focused = true;

const session = new VibeSession(
  'vibe-acp',
  process.cwd(),
  {
    send: async (html) => {
      sends += 1;
      sent.push(plain(html));
      return sends;
    },
    edit: async (_id, html) => {
      edits += 1;
      edited.push(plain(html));
    },
    editMarkup: async () => {},
    streamIntervalMs: 0,
    focused: () => focused,
  },
  new CallbackRegistry(),
  () => {},
);

const s = session as any;
s.busy = true;

// ---------------------------------------------------------------- 1. background turn is silent
focused = false;
s.tools.push({ id: 't1', title: 'Run tests', status: 'running', startedAt: Date.now() });
await s.flush(false);
s.draft = 'All green.';
await s.flush(false);
assert.equal(sends, 0, 'nothing is posted while another project is on screen');
assert.equal(edits, 0, 'and nothing is edited either');
assert.equal(session.wasBackgrounded, true, 'the turn is marked as backgrounded');

// ---------------------------------------------------------------- 2. freezing, then resuming
focused = true;
s.muted = false; // the chat switched back: main.ts calls resumeStreaming()
await s.flush(false);
assert.equal(sends, 2, 'the turn opens its bubbles once it is on screen again');
assert.match(sent[0]!, /Run tests/, 'progress bubble');
assert.match(sent[1]!, /All green/, 'answer bubble');

focused = false;
await s.goBackground();
assert.equal(edits, 2, 'both bubbles are frozen with a note');
assert.match(edited[0]!, /background/, 'the note marks the turn as backgrounded');
assert.match(edited[1]!, /background/);

const beforeSends = sends;
session.resumeStreaming();
await new Promise((r) => setTimeout(r, 20));
assert.equal(sends, beforeSends, 'resuming edits the existing bubbles, it does not post a second copy');

// ---------------------------------------------------------------- 3. a question off screen waits
focused = false;
const asked = session['onElicitation']({
  message: 'pick',
  mode: { requestedSchema: { properties: { target: { title: 'Target', enum: ['api', 'web'] } } } },
} as any);
await new Promise((r) => setTimeout(r, 20));
assert.equal(session.hasHeldQuestion(), true, 'the question is held while the project is off screen');
assert.equal(sends, beforeSends, 'and nothing was posted');

focused = true;
await session.flushHeldQuestion();
assert.equal(session.hasHeldQuestion(), false, 'opening the project posts it');
assert.equal(sends, beforeSends + 1, 'exactly one bubble for the question');
session.cancelInteraction();
assert.equal((await asked).action, 'cancel', 'a cancel still settles the held question');

console.log('1-3) background turn, resume, held question: ok');

// ---------------------------------------------------------------- 4. the limit never kills a turn
const pool = new ProjectPool({
  bin: 'vibe-acp',
  ports: () => ({
    send: async () => 1,
    edit: async () => undefined,
    editMarkup: async () => undefined,
    streamIntervalMs: 0,
  }),
  registry: new CallbackRegistry(),
  log: () => {},
  maxProjects: 2,
  idleTimeoutMin: 60,
});

const killed: string[] = [];
const fake = (cwd: string, busy: boolean, usedAt: number) => ({
  session: {
    busy,
    kill: () => {},
    killAndWait: async () => {
      killed.push(cwd);
    },
  } as any,
  usedAt,
});

const entries = (pool as any).entries as Map<string, any>;
entries.set('/p/a', fake('/p/a', true, 1)); // oldest, but running
entries.set('/p/b', fake('/p/b', false, 2));
entries.set('/p/c', fake('/p/c', false, 3));
await (pool as any).enforceLimit('/p/c');
assert.deepEqual(killed, ['/p/b'], 'the idle project goes, never the running one');
assert.equal(entries.size, 2, 'the limit is actually enforced');

// An idle oldest project is evicted even when it is also the one being kept out of the count.
killed.length = 0;
entries.clear();
entries.set('/p/a', fake('/p/a', false, 1));
entries.set('/p/b', fake('/p/b', false, 2));
entries.set('/p/c', fake('/p/c', false, 3));
await (pool as any).enforceLimit('/p/a');
assert.deepEqual(killed, ['/p/b'], 'keeping the oldest project does not stall the eviction');

pool.shutdown();
console.log('4) eviction: ok');
process.exit(0);
