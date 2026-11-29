// Voice → text against the real Voxtral endpoint. Speech is synthesised locally with
// ffmpeg's flite filter, so the test needs no recording and no fixture file.
// Run: node scripts/smoke-stt.ts        (skips politely when MISTRAL_API_KEY is unset)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sttEnabled, transcribe } from '../src/stt.ts';

const env = Object.fromEntries(
  fs
    .readFileSync(new URL('../.env', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.includes('=') && !line.trim().startsWith('#'))
    .map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]),
);

const cfg = { apiKey: env.MISTRAL_API_KEY, model: env.STT_MODEL ?? 'voxtral-mini-latest', ffmpegBin: 'ffmpeg' };
if (!sttEnabled(cfg)) {
  console.log('smoke-stt: skipped, MISTRAL_API_KEY is not set');
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-stt-smoke-'));
const sentence = 'the quick brown fox jumps over the lazy dog testing voice transcription';
const wav = path.join(dir, 'speech.wav');
const oga = path.join(dir, 'speech.oga');

execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `flite=text='${sentence}':voice=slt`, '-ar', '16000', '-ac', '1', wav]);
// Telegram voice notes arrive as OGG/Opus: same bytes path as production.
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-c:a', 'libopus', '-b:a', '32k', oga]);

for (const [label, file] of [['wav', wav], ['ogg/opus', oga]] as const) {
  const started = Date.now();
  const text = await transcribe(new Uint8Array(fs.readFileSync(file)), file, cfg).catch((e: Error) => `ERROR: ${e.message}`);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`${label}: "${text}" (${elapsed}s)`);
  assert.match(text, /quick brown fox/i, `${label}: the transcript keeps the spoken words`);
  assert.match(text, /transcription/i, `${label}: the transcript reaches the end of the sentence`);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('smoke-stt: all assertions passed');
