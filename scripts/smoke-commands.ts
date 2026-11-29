// Offline smoke test for the command table: it is the single source for the ☰ menu and for the
// "needs the turn to finish" rule, so a half-classified command is a bug worth catching here.
// Run: node scripts/smoke-commands.ts
import assert from 'node:assert/strict';
import { COMMANDS, busyPolicy, needsIdle, telegramCommands } from '../src/commands.ts';

// ---------------------------------------------------------------- 1. names Telegram accepts
{
  assert.ok(COMMANDS.length >= 15, 'the menu keeps its commands');
  const names = COMMANDS.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'no duplicate command');
  for (const c of COMMANDS) {
    assert.match(c.name, /^[a-z0-9_]{1,32}$/, `bad command name: ${c.name}`);
    assert.ok(c.description.length > 0 && c.description.length <= 256, `bad description: ${c.name}`);
  }
}

// ---------------------------------------------------------------- 2. the two buckets
{
  const needsTurn = ['new', 'model', 'thinking', 'mode', 'plan', 'agent'];
  const safe = ['projects', 'sessions', 'context', 'send', 'autosend', 'status', 'stop', 'trust', 'cd', 'menu', 'help'];
  for (const name of needsTurn) assert.equal(busyPolicy(name), 'needs-idle', `${name} must wait for the turn`);
  for (const name of safe) assert.equal(busyPolicy(name), 'safe', `${name} must work during a turn`);
  assert.equal(needsTurn.length + safe.length, COMMANDS.length, 'every command has a policy');
}

// ---------------------------------------------------------------- 3. the predicate is forgiving
{
  assert.equal(needsIdle('/new'), true);
  assert.equal(needsIdle('new'), true);
  assert.equal(needsIdle('/NEW'), true);
  assert.equal(needsIdle('/model@MyVibeBot'), true);
  assert.equal(needsIdle('  /plan  '), true);
  assert.equal(needsIdle('/status'), false);
  assert.equal(needsIdle('/stop'), false);
  assert.equal(needsIdle('/nope'), false, 'an unknown command is still answered as unknown');
  assert.equal(busyPolicy('/nope'), undefined);
}

// ---------------------------------------------------------------- 4. what Telegram is given
{
  const reg = telegramCommands();
  assert.equal(reg.length, COMMANDS.length);
  assert.deepEqual(Object.keys(reg[0]!).sort(), ['command', 'description'], 'no extra fields leak into the API');
  assert.equal(reg[0]!.command, 'projects');
}

console.log('commands: names, buckets, predicate, registration: ok');
process.exit(0);
