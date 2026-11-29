// End-to-end check that vibe-acp accepts the content blocks this bot now sends:
// a text block, an image block (vision) and an embedded text resource.
// Costs one small model call.
// Run: node scripts/smoke-attach.ts [dir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Acp } from '../src/acp.ts';

const dir = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-attach-'));
fs.mkdirSync(dir, { recursive: true });

// A 64x64 red square, made with ffmpeg so the test needs no image library.
const png = path.join(dir, 'red.png');
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', png]);
const image = fs.readFileSync(png).toString('base64');

const secret = `The magic word is XYLOPHONE-${Date.now() % 1000}.`;
const blocks = [
  { type: 'text', text: 'Answer on one line, two items: (1) the dominant colour of the attached image, (2) the magic word in the attached file.' },
  { type: 'image', mimeType: 'image/png', data: image },
  { type: 'resource', resource: { uri: 'file:///tmp/secret.txt', mimeType: 'text/plain', text: secret } },
];

let answer = '';
const acp = new Acp(dir, process.env.VIBE_BIN ?? 'vibe-acp', {
  onUpdate: (u) => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') answer += String(u.content.text ?? '');
  },
  onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  onElicitation: async () => ({ action: 'decline' }),
  onLog: (line) => {
    if (/error|invalid|unsupported/i.test(line)) console.error('[log]', line);
  },
});

await acp.initialize();
const session = await acp.newSession(dir);
console.log('session:', session.sessionId, '| cwd:', dir);

try {
  const res = await acp.prompt(session.sessionId, blocks);
  console.log('stop reason:', res?.stopReason ?? '(none)');
  console.log('answer:', answer.trim());

  const lowered = answer.toLowerCase();
  const word = /XYLOPHONE-\d+/.exec(answer)?.[0] ?? null;
  const okColour = lowered.includes('red');
  const okResource = word !== null || lowered.includes('xylophone');
  console.log(`image block accepted: ${okColour ? 'yes (saw "red")' : 'NO'}`);
  console.log(`resource block accepted: ${okResource ? 'yes (saw the magic word)' : 'NO'}`);
  if (!okColour || !okResource) process.exitCode = 1;
} finally {
  acp.kill();
}
