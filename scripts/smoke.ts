// End-to-end smoke test without Telegram: drives VibeSession directly and prints
// what the chat would show. Costs one small model call.
// Run: node scripts/smoke.ts [cwd]
import { CallbackRegistry, VibeSession } from '../src/session.ts';

const cwd = process.argv[2] ?? process.cwd();
const plain = (html: string) => html.replace(/<[^>]+>/g, '');

const session = new VibeSession(
  process.env.VIBE_BIN ?? 'vibe-acp',
  cwd,
  {
    send: async (html) => {
      console.log('\n=== SEND ===\n' + plain(html));
      return 1;
    },
    edit: async (_id, html) => {
      console.log('\n=== EDIT ===\n' + plain(html));
    },
    editMarkup: async (_id, keyboard, html) => {
      const buttons = keyboard?.flat().map((b) => b.text).join(' | ') ?? '(none)';
      console.log(`\n=== BUTTONS === ${buttons}${html ? '\n' + plain(html) : ''}`);
    },
    streamIntervalMs: 400,
  },
  new CallbackRegistry(),
  (line) => console.error('[log] ' + line),
);

await session.connect();
console.log('session:', session.sessionId);
console.log('config options:', [...session.configs.keys()]);
console.log('modes:', session.modes.available.map((m) => m.id).join(', '), '| current', session.modes.current);

await session.setMode('accept-edits');
await session.setConfig('thinking', 'off');
console.log('after switch → mode', session.value('mode'), 'thinking', session.value('thinking'));
await session.setPlan(true);
console.log('plan on → agent', session.value('agent'), 'isPlan', session.isPlan());
await session.setPlan(false);
console.log('plan off → agent', session.value('agent'), 'isPlan', session.isPlan());

const result = await session.prompt('Reply with exactly one word: pong');
console.log('\nprompt result:', result);
console.log('context line:', session.contextLine());
process.exit(0);
