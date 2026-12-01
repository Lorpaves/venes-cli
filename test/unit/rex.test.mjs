import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cachedAccount, closeSession, isInstalled, isRexPane, isSessionOpen, openPanes, paste, pressKey, readScreen, runsClaude, startSession, tailnetAccountOf,
} from '../../src/rex.mjs';
import { hasTerminal, readScreen as readTerminal, resumeTerminal, sendEscape, sendText, settleCommand, terminalFrom, sendMessage } from '../../src/terminal.mjs';

const SESSION = { pane: 'block:1', rexSession: 'session:1' };

// Where the helper keeps which Rex session is its own, for every test here: never the real one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-home-'));
process.env.VENES_HOME = HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const KEPT = path.join(HOME, 'rex-session');
const keep = id => (id === undefined ? fs.rmSync(KEPT, { force: true }) : fs.writeFileSync(KEPT, `${id}\n`));
const kept = () => (fs.existsSync(KEPT) ? fs.readFileSync(KEPT, 'utf8').trim() : undefined);

// A rex command that writes down how it was called, and answers from `replies` by the words in it.
// `fail` fails as an unknown block does, and `fail:` with what follows as its error.
function fakeRex(t, replies = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-rex-'));
  const log = path.join(dir, 'calls');
  const script = path.join(dir, 'rex');
  fs.writeFileSync(script, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : undefined;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, server: process.env.REX_SERVER, scope: process.env.REX_SESSION, own: process.env.REX_BLOCK }) + '\\n');
const replies = ${JSON.stringify(replies)};
const reply = Object.entries(replies).find(([words]) => words.split(' ').every(word => args.includes(word)));
if (typeof reply?.[1] === 'string' && reply[1].startsWith('fail')) { console.error(reply[1].slice(5) || 'no such block'); process.exit(3); }
if (reply) process.stdout.write(reply[1]);
`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true });
  });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
}

test('a short terminal comes back in one call', async t => {
  const calls = fakeRex(t, { format: JSON.stringify({ content: 'the screen\n', eof: true }) });
  assert.equal(await readScreen(SESSION), 'the screen\n');
  const [{ args }] = calls();
  assert.deepEqual(args.slice(0, 7), ['--autostart=false', 'block', 'call', '-s', 'session:1', '-b', 'block:1']);
  assert.equal(args[7], 'format');
  assert.equal(calls().length, 1);
});

test('a long one is only read from the end, where the screen is', async t => {
  const calls = fakeRex(t, {
    format: JSON.stringify({ content: 'the start', id: 4, total: 1_000_000 }),
    blob_read: JSON.stringify({ data: 'the end', id: 4, total: 1_000_000, eof: true }),
  });
  assert.equal(await readScreen(SESSION), 'the end');
  const read = calls().at(-1).args;
  assert.equal(read[7], 'blob_read');
  assert.deepEqual(JSON.parse(read[8]), { id: 4, offset: 1_000_000 - 32 * 1024, max_bytes: 960 * 1024 });
});

// Rex sends less than was asked for when it's a lot to put in its reply.
test('a read that comes back short goes on from where it stopped, to the very end', async t => {
  const total = 1_000_000;
  const first = 'é'.repeat(10);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-rex-'));
  const log = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'rex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args.includes('format')) process.stdout.write(JSON.stringify({ content: 'the start', id: 4, total: ${total} }));
else {
  const { offset } = JSON.parse(args.at(-1));
  const short = offset === ${total} - 32 * 1024;
  process.stdout.write(JSON.stringify({ data: short ? ${JSON.stringify(first)} : 'the end', id: 4, total: ${total}, eof: !short }));
}
`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true });
  });
  assert.equal(await readScreen(SESSION), `${first}the end`);
  const reads = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args.includes('blob_read'));
  assert.equal(reads.length, 2);
  assert.deepEqual(JSON.parse(reads[1].at(-1)), { id: 4, offset: total - 32 * 1024 + 20, max_bytes: 960 * 1024 });
  const [format] = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(JSON.parse(format.at(-1)).format, 'text');
});

test('keys go by Rex\'s names', async t => {
  const calls = fakeRex(t);
  for (const key of ['Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'M-p', 's']) await pressKey(SESSION, key);
  assert.deepEqual(calls().map(({ args }) => args.at(-1)), ['enter', 'escape', 'up', 'down', 'left', 'right', 'alt+p', 's']);
  assert.deepEqual(calls()[0].args.slice(1, 6), ['send-key', '-s', 'session:1', '-b', 'block:1']);
});

test('text is a paste, sent on stdin, so that no length or character gets in its way', async t => {
  const calls = fakeRex(t);
  const text = '- line one\n"line two" $HOME; `x`';
  await paste(SESSION, text);
  const [{ args, input }] = calls();
  assert.deepEqual(args, ['--autostart=false', 'api', 'call', 'block.event', '-']);
  assert.deepEqual(JSON.parse(input), { session_id: 'session:1', block_id: 'block:1', event: { type: 'paste', payload: { text } } });
});

test('a block on another server is reached there', async t => {
  const calls = fakeRex(t);
  await pressKey({ ...SESSION, rexServer: 'unix:///other.sock' }, 'Enter');
  assert.equal(calls()[0].server, 'unix:///other.sock');
});

// Which is what keeps a helper under test off this Mac's own server: REX_SERVER alone doesn't.
test('a helper given its one server names it on every command, and starts none', async t => {
  const calls = fakeRex(t);
  process.env.VENES_REX_SERVER = 'unix:///only.sock';
  t.after(() => { delete process.env.VENES_REX_SERVER; });
  await pressKey({ ...SESSION, rexServer: 'unix:///other.sock' }, 'Enter');
  assert.deepEqual(calls()[0].args.slice(0, 3), ['-S', 'unix:///only.sock', '--autostart=false']);
});

const listing = sessions => JSON.stringify({ sessions });
const ran = JSON.stringify({ window_id: 'window:1', block_ids: ['block:9'] });

test('a session starts in a window of its own, with its folder and variables and no shell in the way', async t => {
  const calls = fakeRex(t, { ls: listing([{ session_id: 'session:7', label: 'Venes' }]), run: ran });
  const target = await startSession({ name: 'venes-1', cwd: '/w', command: ['claude', '--resume', 'id', '--', 'a "quoted" message'], env: { PATH: '/bin', A: 'b' } });
  assert.deepEqual(target, { pane: 'block:9', rexSession: 'session:7' });
  assert.deepEqual(calls().at(-1).args, ['run', '-s', 'session:7', '--label', 'venes-1', '--focus=false', '--json', '--cwd', '/w', '--shell=none', '--', 'env', 'PATH=/bin', 'A=b', 'claude', '--resume', 'id', '--', 'a "quoted" message']);
});

test('the first one makes the session they share, with nothing in it', async t => {
  const calls = fakeRex(t, { ls: listing([{ session_id: 'session:1', label: 'mine' }]), 'session.create': JSON.stringify({ session_id: 'session:8' }), run: ran });
  const target = await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} });
  assert.equal(target.rexSession, 'session:8');
  const create = calls().find(({ args }) => args.includes('session.create'));
  assert.deepEqual(JSON.parse(create.args.at(-1)), { label: 'Venes' });
});

test('the helper knows its session by id, and names it back after something renamed it', async t => {
  keep('session:7');
  const calls = fakeRex(t, { ls: listing([{ session_id: 'session:2', label: 'Venes' }, { session_id: 'session:7', label: 'fix-login' }]), run: ran });
  const target = await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} });
  assert.equal(target.rexSession, 'session:7');
  assert.ok(calls().some(({ args }) => args.join(' ') === 'session rename session:7 Venes'));
  assert.ok(!calls().some(({ args }) => args.includes('session.create')));
  assert.equal(kept(), 'session:7');
});

test('with nothing kept, the session called Venes is the helper\'s, and is kept from then on', async t => {
  keep(undefined);
  const calls = fakeRex(t, { ls: listing([{ session_id: 'session:1', label: 'mine' }, { session_id: 'session:3', label: 'Venes' }]), run: ran });
  assert.equal((await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} })).rexSession, 'session:3');
  assert.equal(kept(), 'session:3');
  assert.ok(!calls().some(({ args }) => args.includes('rename')), 'its name is right already');
});

test('a kept session that has gone is replaced: by one called Venes, or else by a new one', async t => {
  keep('session:9');
  fakeRex(t, { ls: listing([{ session_id: 'session:4', label: 'Venes' }]), run: ran });
  assert.equal((await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} })).rexSession, 'session:4');
  assert.equal(kept(), 'session:4');
});

test('a new session is kept', async t => {
  keep('session:9');
  fakeRex(t, { ls: listing([]), 'session.create': JSON.stringify({ session_id: 'session:5' }), run: ran });
  assert.equal((await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} })).rexSession, 'session:5');
  assert.equal(kept(), 'session:5');
});

test('a name that can\'t be put back doesn\'t stop the session from starting', async t => {
  keep('session:7');
  fakeRex(t, { ls: listing([{ session_id: 'session:7', label: 'renamed' }]), rename: 'fail', run: ran });
  assert.equal((await startSession({ name: 'venes-1', cwd: '/w', command: ['claude'], env: {} })).rexSession, 'session:7');
});

test('a session that came with no terminal is a failure to resume', async t => {
  fakeRex(t, { ls: listing([{ session_id: 'session:7', label: 'Venes' }]), run: JSON.stringify({ window_id: 'window:1' }) });
  await assert.rejects(startSession({ name: 'n', cwd: '/w', command: ['claude'], env: {} }), { code: 'resume_failed' });
});

test('it\'s open while its block is, because Rex keeps a session after its last window closes', async t => {
  fakeRex(t, { block: JSON.stringify({ blocks: [{ block_id: 'block:1' }] }) });
  assert.equal(await isSessionOpen('venes-1', SESSION), true);
  assert.equal(await isSessionOpen('venes-1', { ...SESSION, pane: 'block:2' }), false);
});

test('with no session left to look in, it has closed', async t => {
  fakeRex(t, { block: 'fail' });
  assert.equal(await isSessionOpen('venes-1', SESSION), false);
});

test('a block is there while the server lists it, in whichever session', async t => {
  const calls = fakeRex(t, { ls: 'block:1\nblock:9\n' });
  assert.deepEqual([...(await openPanes(SESSION))], ['block:1', 'block:9']);
  assert.deepEqual(calls()[0].args, ['--autostart=false', 'block', 'ls', '-A', '-q', '--short=false']);
  const asked = new Map();
  assert.equal(await hasTerminal(SESSION, asked), true);
  assert.equal(await hasTerminal({ ...SESSION, rexSession: 'session:2', pane: 'block:9' }, asked), true, 'one moved to another session is still there');
  assert.equal(await hasTerminal({ ...SESSION, pane: 'block:2' }, asked), false);
  assert.equal(calls().length, 2, 'the server is asked once for the three');
});

test('a server with no blocks has none of them', async t => {
  fakeRex(t, { ls: '' });
  assert.deepEqual([...(await openPanes(SESSION))], []);
  assert.equal(await hasTerminal(SESSION), false);
});

test('with Rex not running its blocks have gone, and a Rex that can\'t be asked says nothing of them', async t => {
  fakeRex(t, { ls: 'fail:Error: no Rex server is running at /tmp/rex.sock, and autostart is disabled' });
  assert.deepEqual([...(await openPanes(SESSION))], []);
  assert.equal(await hasTerminal(SESSION), false);
});

test('a Rex too old to list every block says nothing of them', async t => {
  fakeRex(t, { ls: "fail:Error: unknown shorthand flag: 'A' in -A" });
  assert.equal(await openPanes(SESSION), undefined);
  assert.equal(await hasTerminal(SESSION), undefined);
});

test('a block from before a restart is only kept if Claude is still in it', async t => {
  fakeRex(t, { process: JSON.stringify({ foreground: { pid: 7, name: 'claude' } }) });
  assert.equal(await runsClaude(SESSION), true);
});

test('a shell in the block, or no block at all, means it has gone', async t => {
  fakeRex(t, { process: JSON.stringify({ foreground: { pid: 7, name: 'zsh' } }) });
  assert.equal(await runsClaude(SESSION), false);
});

test('a block that has gone is no error here', async t => {
  fakeRex(t, { process: 'fail' });
  assert.equal(await runsClaude(SESSION), false);
});

test('Rex is installed if its command is on the PATH', async t => {
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = '/nowhere';
  assert.equal(isInstalled(), false);
  fakeRex(t);
  assert.equal(isInstalled(), true);
});

test('a hook from a Rex terminal says which block it\'s in', () => {
  const headers = { 'x-venes-rex-block': 'block:1', 'x-venes-rex-session': 'session:1', 'x-venes-rex-server': 'unix:///s' };
  assert.deepEqual(terminalFrom(headers), { pane: 'block:1', rexSession: 'session:1', rexServer: 'unix:///s' });
});

test('tmux inside Rex is tmux\'s, because that\'s the pane keys have to reach', () => {
  const headers = { 'x-venes-pane': '%3', 'x-venes-tmux': '/tmp/s,1,2', 'x-venes-rex-block': 'block:1', 'x-venes-rex-session': 'session:1' };
  assert.deepEqual(terminalFrom(headers), { pane: '%3', socket: '/tmp/s' });
});

test('a hook from neither has no terminal', () => {
  assert.deepEqual(terminalFrom({}), {});
});

// Rex 0.1.0-preview.23 tells a terminal its block and no longer its session (REX_SESSION), so a hook from one
// names only the block. Taken for tmux's, every message to such a session failed where there's no tmux, as on
// the user's work Mac (2026-12-01): 「为啥我移动端那台work的mac，claude code会话 移动端发不出去 一只显示failed」.
const inspected = session => JSON.stringify({ session_id: session, block: { block_id: 'block:x' } });

test('a hook from a Rex terminal that says no session gives a block and no session, and the block is Rex\'s', () => {
  const headers = { 'x-venes-rex-block': 'block:1', 'x-venes-rex-session': '', 'x-venes-rex-server': 'unix:///s' };
  assert.deepEqual(terminalFrom(headers), { pane: 'block:1', rexSession: undefined, rexServer: 'unix:///s' });
  assert.deepEqual([isRexPane({ pane: 'block:1' }), isRexPane(SESSION), isRexPane({ pane: '%3' }), isRexPane({ pane: 'console:4' }), isRexPane({})], [true, true, false, false, false]);
});

test('a block named without its session is read in Rex, in the session Rex says it\'s in, asked once', async t => {
  const calls = fakeRex(t, { inspect: inspected('session:3'), format: JSON.stringify({ content: 'the screen\n', eof: true }) });
  assert.equal(await readTerminal({ pane: 'block:3', rexServer: 'unix:///s' }), 'the screen\n');
  assert.equal(await readScreen({ pane: 'block:3', rexServer: 'unix:///s' }), 'the screen\n');
  const args = calls().map(call => call.args);
  assert.deepEqual(args[0], ['--autostart=false', 'block', 'inspect', 'block:3', '--json']);
  assert.deepEqual(args.slice(1).map(call => call.slice(0, 7)), Array.from({ length: 2 }, () => ['--autostart=false', 'block', 'call', '-s', 'session:3', '-b', 'block:3']));
  assert.ok(calls().every(call => call.server === 'unix:///s'));
});

test('a message to such a block is pasted with that session, and Enter pressed there', async t => {
  const calls = fakeRex(t, { inspect: inspected('session:4'), format: plain });
  await sendText({ pane: 'block:4' }, 'hello', () => undefined);
  const pasted = calls().find(({ args }) => args.includes('block.event'));
  assert.deepEqual(JSON.parse(pasted.input), { session_id: 'session:4', block_id: 'block:4', event: { type: 'paste', payload: { text: 'hello' } } });
  assert.deepEqual(calls().find(({ args }) => args.at(-1) === 'enter').args.slice(1, 6), ['send-key', '-s', 'session:4', '-b', 'block:4']);
  assert.equal(calls().filter(({ args }) => args.includes('inspect')).length, 1);
});

test('a block whose command failed is asked about again, as it may be in another session now', async t => {
  const calls = fakeRex(t, { inspect: inspected('session:5'), 'send-key': 'fail' });
  await assert.rejects(pressKey({ pane: 'block:5' }, 'Enter'));
  await assert.rejects(pressKey({ pane: 'block:5' }, 'Enter'));
  assert.equal(calls().filter(({ args }) => args.includes('inspect')).length, 2);
});

test('a block Rex can\'t find is no session to type into, and nothing is pressed', async t => {
  const calls = fakeRex(t, { inspect: 'fail:Error: block target "block:6" not found' });
  await assert.rejects(pressKey({ pane: 'block:6' }, 'Enter'), /not found/);
  await assert.rejects(paste({ pane: 'block:6' }, 'hi'), /not found/);
  assert.deepEqual(calls().map(({ args }) => args[2]), ['inspect', 'inspect']);
  assert.equal(await runsClaude({ pane: 'block:6' }), false);
  assert.equal(await isSessionOpen('venes-1', { pane: 'block:6' }), false);
});

test('a block named without its session is open while that session lists it', async t => {
  fakeRex(t, { inspect: inspected('session:7'), 'block ls': JSON.stringify({ blocks: [{ block_id: 'block:7' }] }) });
  assert.equal(await isSessionOpen('venes-1', { pane: 'block:7' }), true);
});

// Rex refuses `block close -b`, the way it was asked before, so a session's window stayed open (0.1.0-preview.18 and .23).
test('a block is closed as `block close` takes it, by itself, in its session', async t => {
  const calls = fakeRex(t, { inspect: inspected('session:8') });
  await closeSession('venes-1', SESSION);
  assert.deepEqual(calls().at(-1).args, ['--autostart=false', 'block', 'close', '-s', 'session:1', 'block:1']);
  await closeSession('venes-1', { pane: 'block:8' });
  assert.deepEqual(calls().at(-1).args, ['--autostart=false', 'block', 'close', '-s', 'session:8', 'block:8']);
});

// The helper is started from a session's hook, in that session's terminal, and Rex 0.1.0-preview.18 looks for a
// block only in REX_SESSION's session when that's set: a block in any other was never found.
test('the terminal the helper was started from is no scope for what it asks of Rex', async t => {
  const calls = fakeRex(t, { inspect: inspected('session:9'), process: JSON.stringify({ foreground: { name: 'claude' } }) });
  const { REX_SESSION, REX_BLOCK } = process.env;
  process.env.REX_SESSION = 'session:mine';
  process.env.REX_BLOCK = 'block:mine';
  t.after(() => {
    for (const [key, value] of Object.entries({ REX_SESSION, REX_BLOCK })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await pressKey(SESSION, 'Enter');
  assert.equal(await runsClaude({ pane: 'block:9' }), true);
  await paste({ pane: 'block:9' }, 'hi');
  assert.deepEqual(calls().map(({ scope, own }) => [scope, own]), Array.from({ length: 4 }, () => [undefined, undefined]));
});

test('a stopped session goes back in Rex where there\'s Rex, and tmux elsewhere', async t => {
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = '/nowhere';
  assert.equal(resumeTerminal({}).startSession.name, resumeTerminal({ VENES_TERMINAL: 'tmux' }).startSession.name);
  const tmuxStart = resumeTerminal({}).startSession;
  fakeRex(t);
  assert.notEqual(resumeTerminal({}).startSession, tmuxStart);
  assert.equal(resumeTerminal({ VENES_TERMINAL: 'tmux' }).startSession, tmuxStart);
  process.env.PATH = '/nowhere';
  assert.notEqual(resumeTerminal({ VENES_TERMINAL: 'rex' }).startSession, tmuxStart);
});

const plain = JSON.stringify({ content: '❯ \n  ⏸ manual mode on\n' });
const FAST = { limit: 60, check: 5, requestSettle: 5, pageSettle: 5 };

test('a message to a session in Rex goes the same way as one in tmux: checked, pasted, then Enter', async t => {
  const calls = fakeRex(t, { format: plain });
  await sendText(SESSION, 'hello', () => undefined);
  // The second look is at what's in its box, which here is nothing.
  assert.deepEqual(calls().map(({ args }) => args.at(-1) === 'enter' ? 'enter' : args.includes('block.event') ? 'paste' : 'read'), ['read', 'read', 'paste', 'read', 'enter']);
});

test('a box in Rex with something typed in it is emptied before the message, and one that won\'t empty stops it', async t => {
  const edge = '─'.repeat(40);
  const calls = fakeRex(t, { format: JSON.stringify({ content: `${edge}\n❯\u00a0left at the Mac\n${edge}\n  ⏸ manual mode on\n` }) });
  await assert.rejects(sendMessage(SESSION, { text: 'hello' }, () => undefined, { boxSettle: 1 }), { code: 'box_not_empty' });
  const keys = calls().filter(({ args }) => args.includes('send-key')).map(({ args }) => args.at(-1));
  assert.deepEqual([[...new Set(keys)], keys.slice(0, 7), calls().some(({ args }) => args.includes('block.event')), keys.includes('enter')],
    [['ctrl+k', 'ctrl+u'], ['ctrl+k', 'ctrl+k', 'ctrl+k', 'ctrl+k', 'ctrl+k', 'ctrl+k', 'ctrl+u'], false, false]);
});

test('a dialog on a Rex screen stops the message', async t => {
  const calls = fakeRex(t, { format: JSON.stringify({ content: ' Do you want to proceed?\n ❯ 1. Yes\n Esc to cancel\n' }) });
  await assert.rejects(sendText(SESSION, 'hello', () => undefined), { code: 'dialog_open' });
  assert.ok(!calls().some(({ args }) => args.includes('block.event')));
});

test('a page opened in Rex is closed the same way', async t => {
  const calls = fakeRex(t, { format: JSON.stringify({ content: 'Plan usage\nEsc to cancel\n' }) });
  await assert.rejects(settleCommand(SESSION, () => undefined, FAST), { code: 'terminal_only' });
  assert.ok(calls().some(({ args }) => args.at(-1) === 'escape'));
});

test('Esc reaches a session in Rex', async t => {
  const calls = fakeRex(t);
  await sendEscape(SESSION);
  assert.equal(calls()[0].args.at(-1), 'escape');
});

test('the account a phone has to use is the one Rex is signed in with', () => {
  assert.equal(tailnetAccountOf({ tailscale: { state: 'running', account: { login_name: 'me@example.com' } } }), 'me@example.com');
  assert.equal(tailnetAccountOf({ tailscale: { state: 'off' } }), undefined);
  assert.equal(tailnetAccountOf({}), undefined);
  assert.equal(tailnetAccountOf(undefined), undefined);
});

test('the account is asked of Rex at most once a minute, and what it was serves meanwhile', async () => {
  let clock = 0;
  let asked = 0;
  let answer = 'me@example.com';
  const account = cachedAccount({ fetch: async () => { asked++; return answer; }, refreshMs: 60_000, now: () => clock });
  await account.refresh();
  assert.equal(account.current, 'me@example.com');
  clock = 59_000;
  assert.equal(account.current, 'me@example.com');
  assert.equal(asked, 1);
  answer = 'other@example.com';
  clock = 61_000;
  assert.equal(account.current, 'me@example.com', 'the old one, while it asks again');
  await account.refresh();
  assert.equal(account.current, 'other@example.com');
  assert.equal(asked, 2, 'one ask, however often it was wanted meanwhile');
});

test('an account Rex couldn\'t be asked for is none, and is asked for again a minute later', async () => {
  let clock = 0;
  let fail = true;
  const account = cachedAccount({ fetch: async () => { if (fail) throw new Error('no rex'); return 'me@example.com'; }, refreshMs: 60_000, now: () => clock });
  await account.refresh();
  assert.equal(account.current, undefined);
  fail = false;
  clock = 30_000;
  assert.equal(account.current, undefined, 'not asked again within the minute');
  clock = 61_000;
  assert.equal(account.current, undefined, 'the old one, while it asks again');
  await account.refresh();
  assert.equal(account.current, 'me@example.com');
});
