// Offline smoke test for answer formatting: Telegram's HTML parse mode has no tables, no
// `**bold**`, no headings — so the renderer has to produce them itself.
// Run: node scripts/smoke-format.ts
import assert from 'node:assert/strict';
import { CallbackRegistry, VibeSession } from '../src/session.ts';
import { clamp } from '../src/telegram.ts';

const session = new VibeSession(
  'vibe-acp',
  process.cwd(),
  {
    send: async () => 1,
    edit: async () => {},
    editMarkup: async () => {},
    streamIntervalMs: 0,
  },
  new CallbackRegistry(),
  () => {},
);

const render = (draft: string): string => {
  const s = session as any;
  s.draft = draft;
  return s.renderAnswer();
};

// ---------------------------------------------------------------- 1. a markdown table
{
  const html = render(
    ['| File | Size |', '|---|---:|', '| a.ts | 12 |', '| longer-name.ts | 345 |'].join('\n'),
  );
  assert.match(html, /^<pre>/, 'a table becomes one monospace block');
  assert.doesNotMatch(html, /\|---|\|\s*---/, 'the separator row is not shown as text');
  const lines = html.replace(/<\/?pre>/g, '').split('\n');
  assert.equal(lines.length, 4, 'header, rule, and two rows');
  assert.match(lines[1]!, /─┼─/, 'a rule separates header from body');
  // Padding is applied per column, so the second column starts at the same offset everywhere
  // (trailing spaces are trimmed, hence the lengths differ).
  const offsets = new Set(lines.filter((l) => !l.includes('┼')).map((l) => l.indexOf('│')));
  assert.equal(offsets.size, 1, `columns line up (got offsets ${[...offsets].join(',')})`);
  assert.match(lines[0]!, /File\s+│\s+Size/);
  assert.match(lines[2]!, /a\.ts\s+│\s+12/);
}

// ---------------------------------------------------------------- 2. a wide table fits a phone
{
  const html = render(
    [
      '| File | What changed in it | Risk |',
      '|---|---|---|',
      '| src/main.ts | focus switches between projects | low |',
      '| src/session.ts | streaming gate and table rendering | low |',
    ].join('\n'),
  );
  const rule = html.replace(/<\/?pre>/g, '').split('\n')[1]!;
  assert.ok(rule.length <= 44, `the block fits a phone screen (got ${rule.length} chars)`);
  assert.match(html, /…/, 'long cells are shortened rather than wrapped');
}

// ---------------------------------------------------------------- 3. ragged rows are padded
{
  const html = render(['| A | B | C |', '|:-|-|-|', '| 1 |  | 3 |'].join('\n'));
  const lines = html.replace(/<\/?pre>/g, '').split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[2]!, /^1\s+│\s+│\s+3$/, 'an empty cell keeps its column');
}

// ---------------------------------------------------------------- 4. inline code and bold
{
  const html = render('Use **--prod** with `npm ci` and <b>not</b> this.');
  assert.match(html, /<b>--prod<\/b>/);
  assert.match(html, /<code>npm ci<\/code>/);
  assert.match(html, /&lt;b&gt;not&lt;\/b&gt;/, 'raw HTML in an answer stays text');
}

// ---------------------------------------------------------------- 5. headings
{
  assert.equal(render('## Ringkasan'), '<b>Ringkasan</b>');
  assert.equal(render('# Title\nbody'), '<b>Title</b>\nbody');
  assert.equal(render('#no-space'), '#no-space', 'a hash without a space is not a heading');
}

// ---------------------------------------------------------------- 6. fences keep their text
{
  const html = render(['```ts', 'const x = **1**;', '```'].join('\n'));
  assert.match(html, /^<pre>const x = \*\*1\*\*;\n?<\/pre>$/, 'code is not reformatted inside a fence');
}

// ---------------------------------------------------------------- 7. a pipe is not always a table
{
  assert.equal(render('a | b'), 'a | b', 'one pipe row is prose');
  assert.equal(render('| a | b |'), '| a | b |', 'a row without a separator stays text');
}

// ---------------------------------------------------------------- 8. table inside a longer answer
{
  const html = render(['Before.', '', '| k | v |', '|---|---|', '| 1 | 2 |', '', 'After.'].join('\n'));
  assert.match(html, /^Before\.\n\n<pre>/);
  assert.match(html, /<\/pre>\n\nAfter\.$/);
}

// ---------------------------------------------------------------- 9. links
{
  assert.equal(render('[docs](https://example.com/a?b=1)'), '<a href="https://example.com/a?b=1">docs</a>');
  assert.equal(
    render('[bad](javascript:alert(1))'),
    '[bad](javascript:alert(1))',
    'only http, https, tg and mailto become links',
  );
}

// ---------------------------------------------------------------- 10. italics
{
  assert.equal(render('ini *miring* ya'), 'ini <i>miring</i> ya');
  assert.equal(render('ini _miring_ ya'), 'ini <i>miring</i> ya');
  assert.equal(render('snake_case_name'), 'snake_case_name', 'underscores inside a word stay text');
  assert.equal(render('2 * 3 * 4'), '2 * 3 * 4', 'spaced asterisks are multiplication, not italics');
  assert.equal(render('**tebal**'), '<b>tebal</b>', 'bold is not eaten by the italic rule');
}

// ---------------------------------------------------------------- 11. strikethrough
{
  assert.equal(render('~~lama~~ baru'), '<s>lama</s> baru');
}

// ---------------------------------------------------------------- 12. bullets and checkboxes
{
  assert.equal(render('- satu'), '• satu');
  assert.equal(render('  - dua'), '  ◦ dua', 'a nested bullet is indented and marked');
  assert.equal(render('- [x] selesai'), '☑ selesai');
  assert.equal(render('- [ ] belum'), '☐ belum');
  assert.equal(render('- **tebal** item'), '• <b>tebal</b> item');
}

// ---------------------------------------------------------------- 13. quotes
{
  assert.equal(render('> catatan'), '<blockquote>catatan</blockquote>');
  assert.equal(render('> satu\n> dua'), '<blockquote>satu\ndua</blockquote>', 'consecutive lines are one quote');
  assert.equal(render('> **tebal**'), '<blockquote><b>tebal</b></blockquote>');
}

// ---------------------------------------------------------------- 14. rules
{
  assert.equal(render('---'), '<i>──────────</i>');
  assert.equal(render('sebelum\n---\nsesudah'), 'sebelum\n<i>──────────</i>\nsesudah');
}

// ---------------------------------------------------------------- 15. truncation keeps the markup valid
{
  const long = `${'<b>a</b>'.repeat(700)}`;
  const cut = clamp(long);
  assert.ok(cut.length <= 4000, 'the message stays under the Telegram limit');
  assert.match(cut, /…truncated/);
  assert.equal((cut.match(/<b>/g) ?? []).length, (cut.match(/<\/b>/g) ?? []).length, 'no tag is left open');
  assert.doesNotMatch(cut.replace(/<[^>]+>/g, ''), /&[a-z]*$/, 'no entity is cut in half');
}

console.log('formatter: tables, inline code, bold, headings, links, italics, bullets, quotes, clamp: ok');
process.exit(0);
