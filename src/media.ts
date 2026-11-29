// Pure media helpers: which file a message carries, how to name and classify it.
// No I/O and no Telegram here, so the rules can be tested on their own.
import fs from 'node:fs';
import path from 'node:path';
import type { TgFileRef, TgUpdate } from './telegram.ts';

export const MB = 1024 * 1024;

/** Image types Vibe accepts in a prompt; any other image type is refused by the agent. */
export const IMAGE_MIMES = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

/** Extensions treated as text, so their content can be embedded in the prompt. */
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'yaml', 'yml', 'csv', 'tsv', 'toml', 'ini', 'conf', 'cfg',
  'env', 'log', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h',
  'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'html', 'css', 'scss', 'xml', 'svg', 'vue',
  'svelte', 'lua', 'pl', 'ex', 'exs', 'swift', 'gradle', 'diff', 'patch',
]);

/** Extension → mime, for files we send back out. */
const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', json: 'application/json', md: 'text/markdown', txt: 'text/plain',
  csv: 'text/csv', log: 'text/plain', zip: 'application/zip', tar: 'application/x-tar',
  gz: 'application/gzip', mp4: 'video/mp4', mp3: 'audio/mpeg', oga: 'audio/ogg', ogg: 'audio/ogg',
  wav: 'audio/wav',
};

/** Paths never auto-sent: repositories, dependencies, the inbox itself, lock files. */
export const AUTO_SEND_IGNORE = [/\/\.git\//, /\/node_modules\//, /\/\.telegram\//, /\.lock$/];

/** Text files up to this size travel inside the prompt instead of as a link. */
export const EMBED_MAX_BYTES = 128 * 1024;

/** Vibe's own cap for one image in a prompt. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type MediaKind = 'image' | 'voice' | 'audio' | 'video' | 'file';
export type MediaRef = { file: TgFileRef; mimeType: string; name: string; kind: MediaKind };

/** Which media a message carries, if any. Telegram sends photos in several sizes. */
export function mediaRefOf(msg: NonNullable<TgUpdate['message']>): MediaRef | null {
  if (msg.voice) {
    return { file: msg.voice, mimeType: msg.voice.mime_type ?? 'audio/ogg', name: 'voice.oga', kind: 'voice' };
  }
  if (msg.audio) {
    return {
      file: msg.audio,
      mimeType: msg.audio.mime_type ?? 'audio/mpeg',
      name: msg.audio.file_name ?? 'audio',
      kind: 'audio',
    };
  }
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1]!;
    return { file: largest, mimeType: 'image/jpeg', name: `photo-${msg.message_id}.jpg`, kind: 'image' };
  }
  if (msg.video) {
    return {
      file: msg.video,
      mimeType: msg.video.mime_type ?? 'video/mp4',
      name: msg.video.file_name ?? `video-${msg.message_id}.mp4`,
      kind: 'video',
    };
  }
  if (msg.document) {
    const d = msg.document;
    const mimeType = d.mime_type ?? 'application/octet-stream';
    const name = d.file_name ?? `file-${msg.message_id}`;
    return { file: d, mimeType, name, kind: IMAGE_MIMES.has(mimeType) ? 'image' : 'file' };
  }
  return null;
}

export function sizeLabel(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} kB`;
  return `${bytes} B`;
}

export function mimeOf(name: string): string {
  return EXT_MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

/** Basename without surprises: no traversal, no leading dots, no spaces or control characters. */
export function safeName(raw: string, fallbackExt = ''): string {
  const base = path.basename(raw).replace(/[^\w.\-]+/g, '_').replace(/^[._]+/, '');
  const name = base || 'file';
  return name.includes('.') || !fallbackExt ? name : `${name}${fallbackExt}`;
}

export function isTextish(mimeType: string, name: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  if (/^application\/(json|xml|yaml|x-yaml|javascript|typescript|toml|x-sh)/.test(mimeType)) return true;
  return TEXT_EXT.has(path.extname(name).slice(1).toLowerCase());
}

/**
 * Keep the inbox out of a project's git status by writing to `.git/info/exclude`: local,
 * untracked, and it never rewrites a `.gitignore` the user owns. Returns the line it wrote,
 * or null when there is nothing to do.
 */
export function ensureGitExclude(project: string, projectInbox: string): string | null {
  const gitDir = path.join(project, '.git');
  if (!fs.existsSync(gitDir)) return null;
  const entry = inboxExcludeEntry(path.relative(project, path.resolve(project, projectInbox)));
  if (!entry) return null;
  const file = path.join(gitDir, 'info', 'exclude');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.split('\n').some((line) => line.trim() === entry)) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${current && !current.endsWith('\n') ? `${current}\n` : current}${entry}\n`);
  return entry;
}

/**
 * The line to add to a project's `.git/info/exclude` for the inbox, e.g. `/.telegram/`.
 * Takes the inbox path *relative to the project*; a path that escapes the project has no
 * meaningful repo-relative pattern, so it returns null.
 */
export function inboxExcludeEntry(relFromProject: string): string | null {
  const parts = relFromProject.split(/[\\/]/).filter((part) => part && part !== '.');
  if (!parts.length || parts[0] === '..') return null;
  return `/${parts[0]}/`;
}
