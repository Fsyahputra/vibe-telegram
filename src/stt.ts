// Voice → text via Mistral Voxtral. Transcription happens here, on the bot side, because
// vibe-acp advertises `audio=false`: the agent only ever sees the resulting text.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ENDPOINT = 'https://api.mistral.ai/v1/audio/transcriptions';

export type SttConfig = {
  apiKey?: string;
  /** Voxtral model name, e.g. `voxtral-mini-latest`. */
  model: string;
  /** Optional ISO language hint, e.g. `id`. */
  language?: string;
  ffmpegBin: string;
};

/** True when the bot is able to transcribe at all. */
export function sttEnabled(cfg: SttConfig): boolean {
  return Boolean(cfg.apiKey);
}

/**
 * Transcribe one recording. Telegram delivers OGG/Opus, so it is converted to 16 kHz mono wav
 * first: that is what the endpoint expects and it keeps the upload small.
 */
export async function transcribe(audio: Uint8Array, filename: string, cfg: SttConfig): Promise<string> {
  if (!cfg.apiKey) throw new Error('MISTRAL_API_KEY is not set, so voice notes cannot be transcribed.');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-stt-'));
  const input = path.join(dir, path.basename(filename) || 'audio');
  const wav = path.join(dir, 'audio.wav');
  try {
    fs.writeFileSync(input, audio);
    try {
      await run(cfg.ffmpegBin, ['-y', '-loglevel', 'error', '-i', input, '-ar', '16000', '-ac', '1', '-f', 'wav', wav], {
        timeout: 120_000,
      });
    } catch (e: any) {
      throw new Error(`could not decode the recording: ${String(e.stderr ?? e.message).trim().slice(0, 200)}`);
    }

    const form = new FormData();
    form.append('model', cfg.model);
    form.append('file', new Blob([fs.readFileSync(wav)], { type: 'audio/wav' }), 'audio.wav');
    if (cfg.language) form.append('language', cfg.language);

    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      body: form,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`transcription failed (${res.status}): ${body.slice(0, 200)}`);

    const parsed = JSON.parse(body) as { text?: string };
    return (parsed.text ?? '').trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
