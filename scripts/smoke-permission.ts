// Smoke test for the approval path: mode=ask, a tool call needs a permission,
// the "button" is pressed programmatically. Costs a small model call.
// Run: node scripts/smoke-permission.ts [cwd]
import { CallbackRegistry, VibeSession } from '../src/session.ts';

const cwd = process.argv[2] ?? process.cwd();
const registry = new CallbackRegistry();
const plain = (html: string) => html.replace(/<[^>]+>/g, '');
let pressed = 0;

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
      if (html) console.log('\n=== EDIT TEXT ===\n' + plain(html));
      if (!keyboard?.length) return;
      const buttons = keyboard.flat();
      console.log('\n=== BUTTONS === ' + buttons.map((b) => b.text).join(' | '));
      const allow = buttons.find((b) => b.text.startsWith('✅')) ?? buttons[0];
      if (!allow || pressed > 0) return;
      pressed++;
      const [, key, arg] = allow.callback_data.split(':');
      setTimeout(() => {
        console.log(`\n>>> pressing "${allow.text}"`);
        void registry.dispatch(key!, arg ?? 'selected');
      }, 300);
    },
    streamIntervalMs: 400,
  },
  registry,
  (line) => console.error('[log] ' + line),
);

await session.connect();
await session.setMode('ask');
await session.setConfig('thinking', 'off');
console.log('mode:', session.value('mode'));

const result = await session.prompt('Use the bash tool to run: mkdir -p /tmp/vt-approval-probe. Then report its stdout in one short line.');
console.log('\nprompt result:', result);
console.log('context line:', session.contextLine());
process.exit(0);
