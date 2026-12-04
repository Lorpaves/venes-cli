import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dropGone, isMissing, keepsNothing, startDroppingGone } from '../../src/gone.mjs';
import { SessionStore } from '../../src/sessions.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-gone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore();
  const events = [];
  store.on('event', event => events.push(event));
  const transcript = id => path.join(dir, `${id}.jsonl`);
  const hook = (id, hook_event_name, fields = {}) => store.handleHook({
    session_id: id, cwd: '/w', permission_mode: 'default', transcript_path: transcript(id), hook_event_name, ...fields,
  });
  // A session as Claude Code leaves one that something was said in, and one nothing was.
  const said = id => { hook(id, 'SessionStart'); fs.writeFileSync(transcript(id), '{}\n'); hook(id, 'SessionEnd', { reason: 'other' }); };
  const silent = id => { hook(id, 'SessionStart'); hook(id, 'SessionEnd', { reason: 'other' }); };
  const deleted = () => events.filter(event => event.kind === 'session.deleted').map(event => event.sessionId);
  const later = Date.now() + 60_000;
  return { dir, store, events, transcript, hook, said, silent, deleted, later };
}

test('a file is missing only when it\'s known not to be there', t => {
  const { dir } = setup(t);
  const file = path.join(dir, 'here');
  fs.writeFileSync(file, '');
  assert.deepEqual([isMissing(file), isMissing(path.join(dir, 'gone')), isMissing(path.join(dir, 'no-folder', 'gone'))], [false, true, true]);
  // Under something that isn't a folder it can't be looked at, which doesn't say it has gone.
  assert.equal(isMissing(path.join(file, 'under-a-file')), false);
});

test('a session closed before anything was said in it leaves the list, and one with something said stays', t => {
  const { store, said, silent, deleted, later } = setup(t);
  said('kept');
  silent('empty');
  assert.deepEqual(dropGone(store, [], { now: later }), ['empty']);
  assert.deepEqual([store.sessions().map(s => [s.id, s.status]), deleted()], [[['kept', 'ended']], ['empty']]);
  // And nothing more goes the next time.
  assert.deepEqual(dropGone(store, [], { now: later }), []);
});

test('a session whose transcript is deleted once it\'s over leaves the list at the next look', t => {
  const { store, transcript, said, deleted, later } = setup(t);
  said('a');
  assert.deepEqual(dropGone(store, [], { now: later }), []);
  fs.rmSync(transcript('a'));
  assert.deepEqual(dropGone(store, [], { now: later }), ['a']);
  assert.deepEqual([store.find('a'), deleted()], [undefined, ['a']]);
});

test('a session still going stays, with no transcript yet, and so does one only just over', t => {
  const { store, hook, silent, later } = setup(t);
  hook('open', 'SessionStart');
  silent('just-over');
  // Just over: whatever keeps it may still be writing it down.
  assert.deepEqual(dropGone(store, []), []);
  assert.deepEqual(dropGone(store, [], { now: later }), ['just-over']);
  assert.equal(store.get('open').status, 'idle');
});

test('a session that was never told where its transcript is stays', t => {
  const { store, later } = setup(t);
  // As one a message was to open again, which didn't open.
  store.abandon(store.reopen('stored', { cwd: '/w' }));
  assert.equal(store.get('stored').status, 'ended');
  assert.deepEqual(dropGone(store, [], { now: later }), []);
});

test('another agent\'s session is its agent\'s to say, and one whose agent doesn\'t say stays', t => {
  const { store, deleted, later } = setup(t);
  for (const [id, agent] of [['g1', 'antigravity'], ['g2', 'antigravity'], ['c1', 'codex'], ['x1', 'unheard-of']]) {
    store.adopt(id, { agent, cwd: '/w' });
    store.report(id, 'session.ended', { reason: 'closed' });
  }
  const asked = [];
  const antigravity = { name: 'antigravity', keepsNothing: session => { asked.push(session.id); return session.id === 'g1'; } };
  const codex = { name: 'codex' };
  assert.equal(keepsNothing(store.get('g1'), [codex, antigravity]), true);
  assert.equal(keepsNothing(store.get('c1'), [codex, antigravity]), false);
  asked.length = 0;
  // An agent this computer hasn't got is left out of the list of them.
  assert.deepEqual(dropGone(store, [codex, undefined, antigravity], { now: later }), ['g1']);
  assert.deepEqual([asked.sort(), deleted(), store.sessions().map(s => s.id).sort()], [['g1', 'g2'], ['g1'], ['c1', 'g2', 'x1']]);
});

test('the sessions that are over are looked at every so often, until told to stop', async t => {
  const { store, silent, deleted } = setup(t);
  silent('a');
  const stop = startDroppingGone(store, [], { every: 5, settleMs: 0 });
  t.after(stop);
  for (let tries = 0; tries < 200 && !deleted().length; tries++) await delay(5);
  assert.deepEqual(deleted(), ['a']);
  stop();
  silent('b');
  await delay(30);
  assert.deepEqual([deleted(), store.get('b').status], [['a'], 'ended']);
});
