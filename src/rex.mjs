// A session in Rex needs no tmux. Its hooks say which block it's in, and the rex command does the
// typing and reading through the server's API.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { helperPaths } from './paths.mjs';
import { HelperError } from './sessions.mjs';

const exec = promisify(execFile);
const COMMAND_TIMEOUT_MS = 5000;
const OUTPUT_BYTES = 8 * 1024 * 1024;
// A terminal can hold 64 MiB of scrollback, and only the end of it is the screen.
const SCREEN_BYTES = 32 * 1024;
// A read can come back with less than it asked for, which is more reads to the end.
const SCREEN_READS = 16;
// The most Rex gives in one reply. It measures a reply as the JSON it sends, where an escape sequence
// or a line's end takes more room than in the text, so asking for just what's left gets less than that
// each time, and the last few characters never come.
const BLOB_READ_BYTES = 960 * 1024;
const KEYS = {
  Enter: 'enter', Escape: 'escape', Up: 'up', Down: 'down', Left: 'left', Right: 'right', 'M-p': 'alt+p', Tab: 'tab', BTab: 'shift+tab',
  Space: 'space', BSpace: 'backspace', 'C-k': 'ctrl+k', 'C-u': 'ctrl+u', 'C-c': 'ctrl+c', 'C-d': 'ctrl+d', 'C-z': 'ctrl+z', 'C-l': 'ctrl+l',
};
const PROGRAM_NAME = 'claude';
// Sessions the helper starts share this one, a window each, because Rex keeps a session in its
// sidebar after its last window closes.
const SESSION_LABEL = 'Venes';

// Where the app keeps the command, which a helper started over SSH has no PATH to.
export const INSTALL_FOLDER = path.join(os.homedir(), 'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS');

export function isInstalled() {
  const name = process.platform === 'win32' ? 'rex.exe' : 'rex';
  return (process.env.PATH ?? '').split(path.delimiter).some(dir => fs.existsSync(path.join(dir, name)));
}

// For a helper under test, which must never reach this Mac's own server: the one server it may use,
// named on every command, and never started by one. Left to REX_SERVER, the command quietly uses
// this Mac's server whenever it can't reach the one it was given.
const onlyServer = () => (process.env.VENES_REX_SERVER ? ['-S', process.env.VENES_REX_SERVER, '--autostart=false'] : []);

// The terminal the helper itself was started from, which a session's hook started it in: every command
// names the block and session it's for instead. Left in place, REX_SESSION has Rex look for a block only
// in that session (0.1.0-preview.18), which is wherever the helper happened to start.
const OWN_TERMINAL = new Set(['REX_SESSION', 'REX_BLOCK']);

async function rex({ rexServer } = {}, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !OWN_TERMINAL.has(key)));
  if (rexServer) env.REX_SERVER = rexServer;
  const child = exec('rex', [...onlyServer(), ...args], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: OUTPUT_BYTES, env });
  if (input !== undefined) child.child.stdin.end(input);
  const { stdout } = await child;
  return stdout;
}

// A block's id says it's Rex's. A session in one is told of by its hook, with the block, and with its
// session where Rex told the terminal that (REX_SESSION): from 0.1.0-preview.23 it tells only the block.
const BLOCK_PREFIX = 'block:';
export const isRexPane = session => Boolean(session?.rexSession) || String(session?.pane ?? '').startsWith(BLOCK_PREFIX);

// The session a block is in, which a command about the block names, and pasting into it can't do without:
// the one a hook said, or else the one Rex says when asked by the block's id, kept from then on. A command
// that fails forgets it, so that a block moved to another session is asked about again.
const KEPT_BLOCKS = 500;
const blockSessions = new Map();

async function sessionOf(target) {
  if (target.rexSession) return target.rexSession;
  const kept = blockSessions.get(target.pane);
  if (kept) return kept;
  const { session_id: found } = JSON.parse(await rex(target, ['--autostart=false', 'block', 'inspect', target.pane, '--json']));
  if (typeof found !== 'string' || !found) throw new Error(`Rex didn't say which session ${target.pane} is in.`);
  if (blockSessions.size >= KEPT_BLOCKS) blockSessions.delete(blockSessions.keys().next().value);
  blockSessions.set(target.pane, found);
  return found;
}

// `work` with the session the block is in.
async function onBlock(target, work) {
  const session = await sessionOf(target);
  try {
    return await work(session);
  } catch (error) {
    blockSessions.delete(target.pane);
    throw error;
  }
}

async function callBlock(session, method, args) {
  return JSON.parse(await onBlock(session, id => rex(session, ['--autostart=false', 'block', 'call', '-s', id, '-b', session.pane, method, JSON.stringify(args)])));
}

async function readFormatted(session, format) {
  const start = await callBlock(session, 'format', { format, trim: true, max_bytes: SCREEN_BYTES });
  if (start.id === undefined) return start.content;
  let offset = Math.max(0, start.total - SCREEN_BYTES);
  let screen = '';
  for (let reads = 0; reads < SCREEN_READS && offset < start.total; reads++) {
    const { data = '', eof } = await callBlock(session, 'blob_read', { id: start.id, offset, max_bytes: BLOB_READ_BYTES });
    screen += data;
    // A read that starts in the middle of a character has a replacement character, of three bytes,
    // for each byte of it that was left.
    const broken = reads === 0 ? /^\uFFFD*/.exec(data)[0].length : 0;
    offset += Buffer.byteLength(data) - 2 * broken;
    if (eof || !data) break;
  }
  return screen;
}

export const readScreen = session => readFormatted(session, 'text');
// With the escape sequences that colour it.
export const readStyledScreen = session => readFormatted(session, 'vt');

export async function pressKey(session, key) {
  await onBlock(session, id => rex(session, ['--autostart=false', 'send-key', '-s', id, '-b', session.pane, KEYS[key] ?? key]));
}

// On stdin, because a message can be longer than an argument can. Rex takes a paste only with the
// session the block is in.
export async function paste(session, text) {
  await onBlock(session, id => {
    const event = { session_id: id, block_id: session.pane, event: { type: 'paste', payload: { text } } };
    return rex(session, ['--autostart=false', 'api', 'call', 'block.event', '-'], JSON.stringify(event));
  });
}

// Where a phone can reach this server, if Tailscale is on in it.
export async function tailnetAddress() {
  try {
    return JSON.parse(await rex({}, ['--autostart=false', 'server', 'tailscale', 'pair', '--json'])).url;
  } catch {
    return undefined;
  }
}

// The Tailscale account Rex is signed in with, which is the one a phone has to use: Rex only lets
// in the account it's signed in as.
export const tailnetAccountOf = whoami => whoami?.tailscale?.account?.login_name || undefined;

export async function tailnetAccount() {
  try {
    return tailnetAccountOf(JSON.parse(await rex({}, ['--autostart=false', 'whoami', '--json'])));
  } catch {
    return undefined;
  }
}

// Asked of Rex at most once a minute, since a client pings far more often than that.
const ACCOUNT_REFRESH_MS = 60_000;

// The account, as it was when last asked, with a fresh ask in the background when that's old.
export function cachedAccount({ fetch = tailnetAccount, refreshMs = ACCOUNT_REFRESH_MS, now = Date.now } = {}) {
  let account;
  let fetchedAt = -Infinity;
  let fetching;
  const refresh = () => {
    // One that couldn't be asked is asked again after the same while.
    fetching ??= fetch()
      .then(found => { account = found; }, () => {})
      .finally(() => { fetchedAt = now(); fetching = undefined; });
    return fetching;
  };
  return {
    get current() {
      if (now() - fetchedAt > refreshMs) refresh();
      return account;
    },
    refresh,
  };
}

function keptSession() {
  try { return fs.readFileSync(helperPaths().rexSession, 'utf8').trim(); } catch { return undefined; }
}

// Not knowing it next time costs one more session, which is no reason to stop this one.
function keepSession(id) {
  try { fs.writeFileSync(helperPaths().rexSession, `${id}\n`, { mode: 0o600 }); } catch { /* found by its label instead */ }
}

// The helper's session goes by its id, because its label changes: Rex can ask every Claude Code it
// starts to name the session it's in after its task. The label is put back, so it's still the one
// to look for, which is how a client finds it, and how the first helper to use it did.
async function ownSession() {
  const { sessions } = JSON.parse(await rex({}, ['session', 'ls', '--json']));
  const kept = keptSession();
  const own = sessions.find(session => kept && session.session_id === kept)
    ?? sessions.find(session => session.label === SESSION_LABEL);
  if (!own) {
    const created = JSON.parse(await rex({}, ['api', 'call', 'session.create', JSON.stringify({ label: SESSION_LABEL })])).session_id;
    keepSession(created);
    return created;
  }
  if (own.session_id !== kept) keepSession(own.session_id);
  if (own.label !== SESSION_LABEL) await rex({}, ['session', 'rename', own.session_id, SESSION_LABEL]).catch(() => {});
  return own.session_id;
}

// Runs a command in a window of its own, and returns its block. The window closes with it.
export async function startSession({ name, cwd, command, env }) {
  const variables = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  const rexSession = await ownSession();
  const output = await rex({}, ['run', '-s', rexSession, '--label', name, '--focus=false', '--json', '--cwd', cwd, '--shell=none', '--', 'env', ...variables, ...command]);
  const pane = JSON.parse(output).block_ids?.[0];
  if (!pane) throw new HelperError('resume_failed', 'Rex didn\'t start a terminal for this session.');
  return { pane, rexSession };
}

// Closes the block of a window started with `startSession`, and whatever still runs in it. `block close`
// takes the block as it is, and refuses one given with `-b` (0.1.0-preview.18 and .23).
export async function closeSession(_, target) {
  await onBlock(target, id => rex(target, ['--autostart=false', 'block', 'close', '-s', id, target.pane]));
}

export async function isSessionOpen(_, target) {
  try {
    const session = await sessionOf(target);
    const { blocks } = JSON.parse(await rex(target, ['--autostart=false', 'block', 'ls', '-s', session, '--json']));
    return blocks.some(block => block.block_id === target.pane);
  } catch {
    blockSessions.delete(target.pane);
    return false; // the session has gone, or Rex has
  }
}

// Every block the server has now, by id, in whichever session: a block can be moved to another. None
// when Rex isn't running, which takes its blocks with it, and nothing when it couldn't be asked, as by a
// Rex too old to list them all.
export async function openPanes(target) {
  try {
    return new Set((await rex(target, ['--autostart=false', 'block', 'ls', '-A', '-q', '--short=false'])).split('\n').map(id => id.trim()).filter(Boolean));
  } catch (error) {
    return /no Rex server is running/.test(`${error.stderr ?? ''}${error.message}`) ? new Set() : undefined;
  }
}

// The block of a window started with `startSession`, by the label it was given, or nothing when it has
// gone. Only the helper's own session is looked in, and none is made to look in.
export async function findSession(name) {
  const rexSession = keptSession();
  if (!rexSession) return undefined;
  try {
    const { blocks } = JSON.parse(await rex({}, ['--autostart=false', 'block', 'ls', '-s', rexSession, '--json']));
    const found = blocks.find(block => block.label === name);
    return found ? { pane: found.block_id, rexSession } : undefined;
  } catch {
    return undefined;
  }
}

// The process of the program a block is running now.
export async function processOf(session) {
  const { foreground } = await callBlock(session, 'process', {});
  return { name: foreground?.name, pid: foreground?.pid };
}

// The program a block is running now, by its name.
export const foreground = async session => (await callBlock(session, 'process', {})).foreground?.name;

// Whether a block from before a restart still has Claude in it.
export async function runsClaude(session) {
  try {
    return (await callBlock(session, 'process', {})).foreground?.name === PROGRAM_NAME;
  } catch {
    return false; // the block, or Rex itself, has gone
  }
}
