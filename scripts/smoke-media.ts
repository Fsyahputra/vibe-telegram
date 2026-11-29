// Offline tests for the media rules: no agent, no model, no Telegram.
// Run: node scripts/smoke-media.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_SEND_IGNORE,
  IMAGE_MIMES,
  ensureGitExclude,
  inboxExcludeEntry,
  isTextish,
  mediaRefOf,
  mimeOf,
  safeName,
  sizeLabel,
} from '../src/media.ts';

const msg = (extra: Record<string, unknown>) =>
  ({ message_id: 7, chat: { id: 1 }, from: { id: 1 }, ...extra }) as any;

// --- which file a message carries ------------------------------------------------
assert.equal(mediaRefOf(msg({ text: 'just words' })), null, 'a text message carries no media');

const photo = mediaRefOf(msg({ photo: [{ file_id: 'small', width: 90 }, { file_id: 'big', width: 1280 }] }));
assert.equal(photo?.file.file_id, 'big', 'the largest photo is the one downloaded');
assert.equal(photo?.mimeType, 'image/jpeg');
assert.equal(photo?.kind, 'image');
assert.equal(photo?.name, 'photo-7.jpg');

const pngDoc = mediaRefOf(msg({ document: { file_id: 'd1', file_name: 'shot.png', mime_type: 'image/png' } }));
assert.equal(pngDoc?.kind, 'image', 'a document holding a supported image goes through vision');
assert.equal(pngDoc?.name, 'shot.png');

const pdf = mediaRefOf(msg({ document: { file_id: 'd2', file_name: 'report.pdf', mime_type: 'application/pdf' } }));
assert.equal(pdf?.kind, 'file', 'a pdf is a plain file, not an image');

const voice = mediaRefOf(msg({ voice: { file_id: 'v1', duration: 3 } }));
assert.equal(voice?.kind, 'voice');
assert.equal(voice?.mimeType, 'audio/ogg', 'voice notes have no mime in Telegram: default to ogg');
assert.equal(voice?.name, 'voice.oga');

assert.equal(IMAGE_MIMES.has('image/svg+xml'), false, 'svg is not in Vibe’s image whitelist');

// --- naming ----------------------------------------------------------------------
assert.equal(safeName('../../etc/passwd'), 'passwd', 'traversal is stripped to a basename');
assert.equal(safeName('/tmp/a/b/report final (1).pdf'), 'report_final_1_.pdf', 'spaces and parens are neutralised');
assert.equal(safeName('.env'), 'env', 'a leading dot cannot produce a hidden file');
assert.equal(safeName('screenshot', '.jpg'), 'screenshot.jpg', 'an extension is added when missing');
assert.equal(safeName(''), 'file');

// --- classification --------------------------------------------------------------
assert.equal(isTextish('text/plain', 'a'), true);
assert.equal(isTextish('application/json', 'a'), true);
assert.equal(isTextish('application/octet-stream', 'main.ts'), true, 'extension carries the decision');
assert.equal(isTextish('application/pdf', 'a.pdf'), false);
assert.equal(isTextish('application/octet-stream', 'photo.jpg'), false);
assert.equal(isTextish('application/octet-stream', 'archive.zip'), false);

assert.equal(mimeOf('a.PNG'), 'image/png', 'extension match is case-insensitive');
assert.equal(mimeOf('a.unknown'), 'application/octet-stream');

assert.equal(sizeLabel(512), '512 B');
assert.equal(sizeLabel(2048), '2 kB');
assert.equal(sizeLabel(3 * 1024 * 1024), '3.0 MB');

// --- inbox exclusion -------------------------------------------------------------
assert.equal(inboxExcludeEntry('.telegram/inbox'), '/.telegram/');
assert.equal(inboxExcludeEntry('.media'), '/.media/');
assert.equal(inboxExcludeEntry('../elsewhere/inbox'), null, 'an inbox outside the project cannot be excluded');

// --- auto-send filters -----------------------------------------------------------
const ignored = (p: string) => AUTO_SEND_IGNORE.some((re) => re.test(p));
assert.equal(ignored('/p/node_modules/x/index.js'), true);
assert.equal(ignored('/p/.git/COMMIT_EDITMSG'), true);
assert.equal(ignored('/p/.telegram/inbox/1-photo.jpg'), true);
assert.equal(ignored('/p/Cargo.lock'), true);
assert.equal(ignored('/p/src/index.ts'), false, 'normal source files are sent');

// --- writing the exclusion into a real (temporary) repo ---------------------------
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-git-'));
fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '# local excludes\n');

assert.equal(ensureGitExclude(repo, '.telegram/inbox'), '/.telegram/', 'first call writes the entry');
const exclude = path.join(repo, '.git', 'info', 'exclude');
assert.match(fs.readFileSync(exclude, 'utf8'), /# local excludes\n\/\.telegram\/\n/, 'existing content is kept');
assert.equal(ensureGitExclude(repo, '.telegram/inbox'), null, 'second call is a no-op');
assert.equal(fs.readFileSync(exclude, 'utf8').match(/\/\.telegram\//g)?.length, 1, 'the entry appears exactly once');

const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-nogit-'));
assert.equal(ensureGitExclude(notRepo, '.telegram/inbox'), null, 'a plain folder has no git exclude to touch');
assert.equal(fs.existsSync(path.join(notRepo, '.git')), false, 'and nothing is created');

console.log('smoke-media: all assertions passed');
