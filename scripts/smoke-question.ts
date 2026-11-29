// Offline smoke test for the question (elicitation) path: no agent, no model call.
// Checks that several questions are asked one at a time, that each question gets its own bubble
// with its own buttons, that multi-select works, that a free-text question owns the next message,
// and that /stop settles an open question.
// Run: node scripts/smoke-question.ts
import assert from 'node:assert/strict';
import { CallbackRegistry, VibeSession } from '../src/session.ts';

const plain = (html: string) => html.replace(/<[^>]+>/g, '');

type Button = { text: string; callback_data: string };
type Bubble = { id: number; text: string; buttons: Button[] };

const bubbles: Bubble[] = [];
let nextId = 1;
const bubble = (id: number) => {
  const b = bubbles.find((m) => m.id === id);
  assert.ok(b, `bubble ${id} exists`);
  return b!;
};

const registry = new CallbackRegistry();
const session = new VibeSession(
  'vibe-acp',
  process.cwd(),
  {
    send: async (html) => {
      const id = nextId++;
      bubbles.push({ id, text: plain(html), buttons: [] });
      return id;
    },
    edit: async (id, html) => {
      bubble(id).text = plain(html);
    },
    editMarkup: async (id, keyboard, html) => {
      const b = bubble(id);
      if (html !== undefined) b.text = plain(html);
      b.buttons = keyboard?.flat() ?? [];
    },
    streamIntervalMs: 0,
  },
  registry,
  () => {},
);

/** Drive the private handler the way the ACP layer does. */
const elicit = (schema: unknown) =>
  (session as any).onElicitation({ mode: { requestedSchema: schema } }) as Promise<Record<string, any>>;

const last = () => bubbles.at(-1)!;
const labels = () => last().buttons.map((b) => b.text).join(' | ');

const tap = async (text: string) => {
  const button = last().buttons.find((b) => b.text.includes(text));
  assert.ok(button, `button "${text}" on the newest bubble (have: ${labels()})`);
  const [, key, arg] = button!.callback_data.split(':');
  last().buttons = [];
  await registry.dispatch(key!, arg ?? 'go');
};

const reset = () => {
  bubbles.length = 0;
};

// ---------------------------------------------------------------- 1. three questions, one at a time
{
  reset();
  const threeQuestions = {
    properties: {
      q1: { type: 'string', title: 'Which database?', oneOf: [
        { const: 'postgres', title: 'PostgreSQL' },
        { const: 'sqlite', title: 'SQLite' },
      ] },
      q2: { type: 'string', title: 'Which deploy target?', oneOf: [
        { const: 'fly', title: 'Fly.io' },
        { const: 'vps', title: 'VPS' },
      ] },
      q3: { type: 'string', title: 'Run migrations now?', oneOf: [
        { const: 'yes', title: 'Yes' },
        { const: 'no', title: 'No' },
      ] },
    },
  };

  const answer = elicit(threeQuestions);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(bubbles.length, 1, 'first question opens a bubble');
  assert.match(last().text, /Which database/, 'first question is shown');
  assert.match(last().text, /1\/3/, 'progress is shown');
  assert.doesNotMatch(last().text, /deploy target|migrations/, 'later questions are not shown yet');
  assert.match(labels(), /^PostgreSQL \| SQLite/, 'only q1 options are on screen');
  assert.match(labels(), /Answer it myself/, 'and a way out of the options');

  await tap('SQLite'); // q1
  assert.equal(bubbles.length, 2, 'q2 arrives as a new bubble, not an edit of q1');
  assert.equal(bubbles[0]!.buttons.length, 0, 'q1 bubble has no buttons left');
  assert.match(bubbles[0]!.text, /✓ SQLite/, 'q1 bubble keeps the answer it got');
  assert.match(last().text, /Which deploy target/, 'q2 is the new bubble');
  assert.match(last().text, /2\/3/);
  assert.doesNotMatch(last().text, /migrations/, 'q3 still hidden');
  assert.match(labels(), /^Fly\.io \| VPS/, 'only q2 options are on screen');

  await tap('Fly.io'); // q2
  assert.equal(bubbles.length, 3);
  assert.match(last().text, /Run migrations/);
  assert.match(last().text, /3\/3/);

  await tap('Yes'); // q3
  const result = await answer;
  assert.deepEqual(result, { action: 'accept', content: { q1: 'sqlite', q2: 'fly', q3: 'yes' } });
  assert.equal(bubbles.length, 3, 'no extra bubble after the last answer');
  assert.equal(last().buttons.length, 0, 'keyboard is cleared once every question is answered');
  assert.match(last().text, /✓ Yes/);
  console.log('ok: three questions, one bubble each, answered in order');
}

// ---------------------------------------------------------------- 2. multi-select
{
  reset();
  const multi = {
    properties: {
      features: { type: 'array', title: 'Features', items: { anyOf: [
        { const: 'auth', title: 'Auth' },
        { const: 'billing', title: 'Billing' },
      ] } },
    },
  };
  const answer = elicit(multi);
  await new Promise((r) => setTimeout(r, 10));
  await tap('Auth');
  assert.equal(bubbles.length, 1, 'toggling stays in the same bubble');
  assert.match(last().buttons.find((b) => b.text.includes('Auth'))!.text, /● Auth/, 'toggle is marked');
  await tap('Billing');
  await tap('Done with this question');
  assert.deepEqual(await answer, { action: 'accept', content: { features: ['auth', 'billing'] } });
  assert.equal(bubbles.length, 1);
  assert.match(last().text, /✓ Auth, Billing/);
  console.log('ok: multi-select toggles in place and completes');
}

// ---------------------------------------------------------------- 3. free text question
{
  reset();
  const free = { properties: { project: { type: 'string', title: 'Project name?' } } };
  const answer = elicit(free);
  await new Promise((r) => setTimeout(r, 10));
  assert.match(last().text, /Project name/);
  assert.match(last().text, /Answer with the next message/);
  const key = session.pendingTextKey;
  assert.ok(key, 'the open question owns the next message');
  await registry.dispatch(key!, 'vibe-telegram');
  assert.deepEqual(await answer, { action: 'accept', content: { project: 'vibe-telegram' } });
  assert.equal(session.pendingTextKey, null, 'free-text slot is released');
  assert.match(last().text, /✓ vibe-telegram/, 'the answered bubble keeps the reply');
  console.log('ok: free-text answer advances to the end');
}

// ---------------------------------------------------------------- 4. typed answer to a question with options
{
  reset();
  const answer = elicit({ properties: { q1: { title: 'Which runtime?', enum: ['node', 'deno'] } } });
  await new Promise((r) => setTimeout(r, 10));
  await tap('Answer it myself');
  assert.match(last().text, /Type your answer for Which runtime/, 'the bot asks for the text');
  assert.ok(session.pendingTextKey, 'the next message belongs to this question');
  const key = session.pendingTextKey!;
  await registry.dispatch(key, 'bun');
  assert.deepEqual(await answer, { action: 'accept', content: { q1: 'bun' } });
  assert.equal(session.pendingTextKey, null, 'the free-text slot is released');
  assert.match(bubbles[0]!.text, /✓ bun/, 'the question bubble keeps the typed answer');
  console.log('ok: a question with options accepts a typed answer');
}

// ---------------------------------------------------------------- 5. /stop settles an open question
{
  reset();
  const answer = elicit({ properties: { q1: { title: 'Pick', enum: ['a', 'b'] } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(labels(), /^a \| b/, 'enum options are offered');
  session.cancelInteraction();
  assert.deepEqual(await answer, { action: 'cancel' }, 'cancel settles the promise instead of hanging');
  assert.equal(last().buttons.length, 0, 'the open bubble stops accepting answers');
  assert.match(last().text, /cancelled/);
  console.log('ok: cancelInteraction never leaves a question open');
}

// ---------------------------------------------------------------- 6. empty schema
{
  reset();
  assert.deepEqual(await elicit({ properties: {} }), { action: 'accept', content: {} });
  assert.equal(bubbles.length, 0, 'no questions means no bubble');
  console.log('ok: no questions means no prompt');
}

console.log('\nall question checks passed');
process.exit(0);
