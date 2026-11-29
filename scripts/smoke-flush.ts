// Offline smoke test for live-message writes: progress (tool calls) goes to one reused bubble, the
// answer always lands in its own bubble, a 429 pauses writes instead of retrying in a loop, and a
// failed edit never posts a second copy of the same turn.
// Run: node scripts/smoke-flush.ts
import assert from 'node:assert/strict';
import { CallbackRegistry, VibeSession } from '../src/session.ts';
import { TelegramError } from '../src/telegram.ts';

const plain = (html: string) => html.replace(/<[^>]+>/g, '');

let sends = 0;
let edits = 0;
let sendFails = 0;
let editFails = 0;
let plainFail = false;
const sent: string[] = [];
const edited: string[] = [];

const session = new VibeSession(
  'vibe-acp',
  process.cwd(),
  {
    send: async (html) => {
      sends += 1;
      if (sendFails-- > 0) {
        throw plainFail
          ? new Error('sendMessage: Bad Request: message is too long')
          : new TelegramError('sendMessage: Too Many Requests: retry after 120', 120);
      }
      sent.push(plain(html));
      return sends;
    },
    edit: async (_id, html) => {
      edits += 1;
      if (editFails-- > 0) throw new TelegramError('editMessageText: Too Many Requests: retry after 30', 30);
      edited.push(plain(html));
    },
    editMarkup: async () => {},
    streamIntervalMs: 0,
  },
  new CallbackRegistry(),
  (line) => console.log('[log]', line),
);

const s = session as any;
s.busy = true;

// ---------------------------------------------------------------- 1. one bubble per role
s.tools.push({ id: 't1', title: 'Read ref.ts', status: 'running', startedAt: Date.now() });
await s.flush(false);
assert.equal(sends, 1, 'the progress bubble is opened first');
assert.match(sent[0]!, /Tools/, 'it carries the tool call');

s.draft = 'Here is the fix.';
await s.flush(false);
assert.equal(sends, 2, 'the answer arrives as a new bubble, not inside the progress one');
assert.match(sent[1]!, /Here is the fix/);
assert.doesNotMatch(sent[1]!, /Tools/, 'the answer bubble holds only the answer');

// Later tool updates keep editing the progress bubble; the answer keeps its own.
s.tools[0]!.status = 'completed';
await s.flush(false);
assert.equal(sends, 2, 'no new bubble for a progress update');
assert.ok(edited.some((t) => /✓ Read ref\.ts/.test(t)), 'the progress bubble shows the finished tool');

// ---------------------------------------------------------------- 2. a 429 pauses writes
sendFails = 100;
s.answerId = null; // pretend the answer bubble has to be opened again
await s.flush(false);
assert.equal(sends, 3, 'one attempt when the rate limit hits');
assert.ok(s.sendBlockedUntil > Date.now(), 'the block window comes from retry_after');
for (let i = 0; i < 5; i++) await s.flush(false);
assert.equal(sends, 3, 'no retry storm while blocked');

// ---------------------------------------------------------------- 3. a failed edit keeps the bubble
s.sendBlockedUntil = 0;
s.answerId = 2;
sendFails = 0;
editFails = 1;
const editsBefore = edits;
await s.flush(false);
s.sendBlockedUntil = 0;
await s.flush(false);
assert.equal(edits, editsBefore + 3, 'edits resume after the block, one per bubble per flush');
assert.equal(s.answerId, 2, 'the answer bubble id survives a failed edit');

// ---------------------------------------------------------------- 4. hard failures are capped
s.sendBlockedUntil = 0;
s.answerId = null;
sendFails = 100;
plainFail = true;
const before = sends;
for (let i = 0; i < 10; i++) await s.flush(false);
assert.equal(sends - before, 3, `hard failures stop after 3 attempts (got ${sends - before})`);

console.log('ok: separate bubbles for progress and answer, with backoff and no duplicates');
process.exit(0);
