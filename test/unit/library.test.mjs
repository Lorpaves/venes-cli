import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dropParentSession, restoreSessions } from '../../src/daemon.mjs';
import { writeRegistry } from '../../src/registry.mjs';
import { SessionStore } from '../../src/sessions.mjs';
import { Library, joinedStatus, libraryPage, mergedPage, planName, readAccountLimits, readCapabilities, readModelLimits, readRunning } from '../../src/library.mjs';

const WORKER = fileURLToPath(new URL('../../src/library-worker.mjs', import.meta.url));
const ID = '11111111-2222-4333-8444-555555555555';

const stored = (id, fields = {}) => ({ sessionId: id, summary: `about ${id}`, cwd: '/w', lastModified: 2000, createdAt: 1000, ...fields });

test('what claude agents prints becomes sessions with the helper\'s statuses', () => {
  const output = JSON.stringify([
    { sessionId: 'a', name: 'one', cwd: '/a', startedAt: 1, status: 'busy', pid: 9, kind: 'interactive' },
    { sessionId: 'b', name: 'two', cwd: '/b', startedAt: 2, status: 'waiting', waitingFor: 'permission prompt' },
    { sessionId: 'c', cwd: '/c', startedAt: 3, status: 'idle' },
  ]);
  assert.deepEqual(readRunning(output), [
    { id: 'a', title: 'one', cwd: '/a', startedAt: 1, pid: 9, kind: 'interactive', status: 'running' },
    { id: 'b', title: 'two', cwd: '/b', startedAt: 2, pid: undefined, kind: undefined, status: 'waiting' },
    { id: 'c', title: undefined, cwd: '/c', startedAt: 3, pid: undefined, kind: undefined, status: 'idle' },
  ]);
});

test('the helper\'s own runs of Claude Code, which it lists as running too, are left out', () => {
  const output = JSON.stringify([
    { sessionId: 'mine', name: 'lorpaves-2b', cwd: '/Users/lorpaves', startedAt: 1, status: 'idle', pid: 7, kind: 'interactive' },
    { sessionId: 'theirs', name: 'venes-client', cwd: '/w', startedAt: 2, status: 'busy', pid: 9, kind: 'interactive' },
  ]);
  assert.deepEqual(readRunning(output, new Set(['mine'])).map(session => session.id), ['theirs']);
});

test('a background session with no process goes by its state', () => {
  const output = JSON.stringify([
    { sessionId: 'a', state: 'working' }, { sessionId: 'b', state: 'blocked' }, { sessionId: 'c', state: 'done' }, { sessionId: 'd', state: 'failed' },
  ]);
  assert.deepEqual(readRunning(output).map(session => session.status), ['running', 'waiting', 'idle', 'idle']);
});

test('an entry with no session id can\'t be opened, so it\'s left out', () => {
  assert.deepEqual(readRunning(JSON.stringify([{ kind: 'background', state: 'working', id: '7c5dcf5d' }])), []);
});

test('a stored session shows what claude agents says about it', () => {
  const page = libraryPage([stored('a'), stored('b')], [{ id: 'b', status: 'running' }], { limit: 50, offset: 0 });
  assert.deepEqual(page.items.map(item => [item.id, item.status]), [['a', null], ['b', 'running']]);
  assert.deepEqual(page.items[0], { id: 'a', title: 'about a', cwd: '/w', lastActiveAt: 2000, startedAt: 1000, status: null });
});

test('what runs but isn\'t on the page goes first, on the first page only', () => {
  const running = [{ id: 'new', title: 'new-3f', cwd: '/n', startedAt: 5, status: 'idle' }];
  const first = libraryPage([stored('a')], running, { limit: 50, offset: 0 });
  assert.deepEqual(first.items.map(item => item.id), ['new', 'a']);
  assert.equal(first.items[0].lastActiveAt, 5);
  assert.deepEqual(libraryPage([stored('a')], running, { limit: 50, offset: 50 }).items.map(item => item.id), ['a']);
});

test('a full page says there may be more, and where it goes on', () => {
  assert.deepEqual(
    (({ offset, hasMore }) => ({ offset, hasMore }))(libraryPage([stored('a'), stored('b')], [], { limit: 2, offset: 4 })),
    { offset: 6, hasMore: true },
  );
  assert.equal(libraryPage([stored('a')], [], { limit: 2, offset: 0 }).hasMore, false);
  assert.equal(libraryPage([], [], { limit: 2, offset: 0 }).hasMore, false);
});

function configDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-library-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const project = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(project, { recursive: true });
  const records = [
    { type: 'user', timestamp: '2026-11-06T10:00:00.000Z', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', timestamp: '2026-11-06T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
  ];
  fs.writeFileSync(path.join(project, `${ID}.jsonl`), records.map(record => JSON.stringify(record)).join('\n'));
  return dir;
}

const read = (dir, request) => JSON.parse(execFileSync(process.execPath, [WORKER, JSON.stringify(request)], {
  encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
}));

test('a stored session is read from wherever its project keeps it', t => {
  const reply = read(configDir(t), { op: 'history', sessionId: ID, limit: 10 });
  assert.deepEqual(reply.items.map(item => [item.role, item.text]), [['user', 'hello'], ['assistant', 'hi']]);
  assert.equal(reply.hasMore, false);
});

test('a page of a stored session stops where it was asked to', t => {
  const dir = configDir(t);
  const next = { type: 'user', timestamp: '2026-11-06T10:00:02.000Z', message: { role: 'user', content: 'again' } };
  fs.appendFileSync(path.join(dir, 'projects', '-Users-me-app', `${ID}.jsonl`), `\n${JSON.stringify(next)}`);
  const reply = read(dir, { op: 'history', sessionId: ID, limit: 1 });
  assert.deepEqual(reply.items.map(item => item.text), ['again']);
  assert.deepEqual([reply.before, reply.hasMore], [2, true]);
});

test('an image of a stored session comes from its transcript', t => {
  const dir = configDir(t);
  const file = path.join(dir, 'projects', '-Users-me-app', `${ID}.jsonl`);
  const image = { type: 'image', source: { media_type: 'image/png', data: 'QUJD' } };
  const before = fs.statSync(file).size + 1;
  fs.appendFileSync(file, `\n${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'look' }, image] } })}`);
  assert.deepEqual(read(dir, { op: 'image', sessionId: ID, id: `${before}:0` }), { mediaType: 'image/png', data: 'QUJD' });
  assert.deepEqual(read(dir, { op: 'image', sessionId: ID, id: `${before}:1` }), {}, 'nothing there');
});

test('a session that isn\'t stored is reported as unknown', t => {
  const reply = read(configDir(t), { op: 'history', sessionId: '99999999-2222-4333-8444-555555555555' });
  assert.equal(reply.error.code, 'unknown_session');
});

test('an id can\'t reach outside the projects folder', t => {
  const dir = configDir(t);
  fs.writeFileSync(path.join(dir, 'secret.jsonl'), '{"type":"user","message":{"content":"secret"}}');
  for (const sessionId of ['../../secret', '../secret', '/etc/passwd', `${ID}/../${ID}`]) {
    assert.equal(read(dir, { op: 'history', sessionId }).error.code, 'unknown_session', sessionId);
  }
});

test('deleting a session that isn\'t stored says so, without touching the SDK', t => {
  const reply = read(configDir(t), { op: 'delete', sdk: '/nowhere/sdk.mjs', sessionId: '99999999-2222-4333-8444-555555555555' });
  assert.equal(reply.error.code, 'unknown_session');
});

test('an id can\'t delete anything outside the projects folder', t => {
  const dir = configDir(t);
  fs.writeFileSync(path.join(dir, 'secret.jsonl'), '{}');
  for (const sessionId of ['../../secret', '../secret', '/etc/passwd', `${ID}/../${ID}`, '*', '']) {
    assert.equal(read(dir, { op: 'delete', sdk: '/nowhere/sdk.mjs', sessionId }).error.code, 'unknown_session', sessionId);
  }
  assert.ok(fs.existsSync(path.join(dir, 'secret.jsonl')));
});

test('a stored session is deleted through the SDK', t => {
  const dir = configDir(t);
  const sdk = path.join(dir, 'sdk.mjs');
  fs.writeFileSync(sdk, `import fs from 'node:fs';
export async function deleteSession(id) { fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/deleted', id); }`);
  assert.deepEqual(read(dir, { op: 'delete', sdk, sessionId: ID }), {});
  assert.equal(fs.readFileSync(path.join(dir, 'deleted'), 'utf8'), ID);
});

test('a failure comes back as an error, not a crash', t => {
  const reply = read(configDir(t), { op: 'list', sdk: '/nowhere/sdk.mjs', limit: 1, offset: 0 });
  assert.ok(reply.error.message);
});

test('a session that isn\'t running has ended, whatever its transcript says', () => {
  assert.equal(joinedStatus(undefined, [{ role: 'assistant' }]), 'ended');
});

test('a busy process whose turn is over is only running a background shell', () => {
  assert.equal(joinedStatus({ status: 'running' }, [{ role: 'assistant' }, { role: 'turn_end' }]), 'idle');
});

test('a turn that was interrupted is over too', () => {
  assert.equal(joinedStatus({ status: 'running' }, [{ role: 'user' }, { role: 'system', kind: 'interrupted' }]), 'idle');
});

test('a busy process in the middle of a turn is running', () => {
  for (const role of ['user', 'assistant', 'thinking', 'tool']) {
    assert.equal(joinedStatus({ status: 'running' }, [{ role: 'turn_end' }, { role }]), 'running', role);
  }
  assert.equal(joinedStatus({ status: 'running' }, []), 'running');
});

test('a session waiting on someone stays that way, and an idle one stays idle', () => {
  assert.equal(joinedStatus({ status: 'waiting' }, [{ role: 'turn_end' }]), 'waiting');
  assert.equal(joinedStatus({ status: 'idle' }, [{ role: 'assistant' }]), 'idle');
});

test('a client gets each command and model in the shape it reads', () => {
  const reply = readCapabilities({
    commands: [{ name: 'model', description: 'Switch', argumentHint: '<model>' }, { name: 'review', description: 'Look', builtin: true }],
    models: [{ value: 'opus', displayName: 'Opus', description: 'Big', resolvedModel: 'claude-opus', supportedEffortLevels: ['low', 'high'], price: 1 }],
  });
  assert.deepEqual(reply, {
    commands: [{ name: 'model', description: 'Switch', argumentHint: '<model>' }, { name: 'review', description: 'Look', argumentHint: '' }],
    models: [{ value: 'opus', displayName: 'Opus', description: 'Big', resolvedModel: 'claude-opus', effortLevels: ['low', 'high'] }],
  });
});

test('Claude Code\'s own plumbing stays out of the menu', () => {
  const { commands } = readCapabilities({ commands: [{ name: '__remote-workflow' }, { name: 'compact' }] });
  assert.deepEqual(commands.map(command => command.name), ['compact']);
});

test('a model with no effort setting has no levels', () => {
  assert.deepEqual(readCapabilities({ models: [{ value: 'haiku' }] }).models[0].effortLevels, []);
});

test('an empty answer is an empty menu', () => {
  assert.deepEqual(readCapabilities({}), { commands: [], models: [] });
});

// An SDK that writes down how it was called, and holds the event loop open as the real one can.
const FAKE_SDK = `
import fs from 'node:fs';
export function query({ options }) {
  fs.appendFileSync(process.env.FAKE_SDK_LOG, JSON.stringify(options) + '\\n');
  setInterval(() => {}, 1000);
  if (process.env.FAKE_SDK_FAILS) throw Object.assign(new Error('no'), { code: 'nope' });
  return {
    initializationResult: async () => ({
      commands: [{ name: 'model' }], models: [{ value: 'opus', supportedEffortLevels: ['low'] }],
      // The account, with the name of its plan where the test gave one.
      account: process.env.FAKE_SDK_PLAN ? { subscriptionType: process.env.FAKE_SDK_PLAN } : {},
    }),
    // What /usage is told, as the test set it, on an SDK that has the call for it.
    ...(process.env.FAKE_SDK_USAGE && {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async opts => {
        fs.appendFileSync(process.env.FAKE_SDK_LOG, JSON.stringify({ asked: opts }) + '\\n');
        return JSON.parse(process.env.FAKE_SDK_USAGE);
      },
    }),
    close() { fs.appendFileSync(process.env.FAKE_SDK_LOG, '"closed"\\n'); },
  };
}`;

function fakeSdk(t, { hasClaude = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-sdk-'));
  const entry = path.join(dir, 'sdk', '0.3.319', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, FAKE_SDK);
  const log = path.join(dir, 'log');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  if (hasClaude) fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const { PATH } = process.env;
  Object.assign(process.env, { PATH: bin, FAKE_SDK_LOG: log });
  t.after(() => {
    process.env.PATH = PATH;
    delete process.env.FAKE_SDK_LOG;
    delete process.env.FAKE_SDK_FAILS;
    delete process.env.FAKE_SDK_USAGE;
    delete process.env.FAKE_SDK_PLAN;
    fs.rmSync(dir, { recursive: true });
  });
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  return { library: new Library({ sdkDir: path.join(dir, 'sdk') }), dir, entry, bin, opened: () => lines().filter(line => line !== 'closed' && !line.asked), lines };
}

test('capabilities come from a session that runs no hooks and leaves nothing behind', async t => {
  const { library, dir, bin, opened, lines } = fakeSdk(t);
  const reply = await library.capabilities(dir);
  assert.deepEqual(reply, { commands: [{ name: 'model', description: undefined, argumentHint: '' }], models: [{ value: 'opus', displayName: undefined, description: undefined, resolvedModel: undefined, effortLevels: ['low'] }] });
  const [options] = opened();
  assert.equal(options.cwd, dir);
  assert.equal(options.pathToClaudeCodeExecutable, path.join(bin, 'claude'));
  assert.equal(options.persistSession, false);
  assert.equal(options.settings.disableAllHooks, true);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, ['user', 'project', 'local']);
  assert.equal(lines().at(-1), 'closed');
});

test('each run of Claude Code the helper makes has an id of its own, and isn\'t among what\'s running', async t => {
  const { library, dir, bin, opened } = fakeSdk(t);
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits: { five_hour: { utilization: 1 } } });
  await library.capabilities(dir, 0);
  await library.modelLimits(0);
  const ids = opened().map(options => options.sessionId);
  assert.equal(ids.length, 2);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(ids[0], ids[1]);
  // What claude agents says while they run: both of them, and a session of the reader's.
  const agents = path.join(dir, 'agents.json');
  fs.writeFileSync(agents, JSON.stringify([
    ...ids.map((sessionId, pid) => ({ sessionId, name: 'lorpaves-2b', cwd: os.homedir(), startedAt: 1, status: 'idle', pid, kind: 'interactive' })),
    { sessionId: ID, name: 'venes-client', cwd: dir, startedAt: 2, status: 'busy', pid: 9, kind: 'interactive' },
  ]));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n/bin/cat ${JSON.stringify(agents)}\n`, { mode: 0o755 });
  assert.deepEqual((await library.running()).map(session => session.id), [ID]);
});

test('capabilities are read once for a while, then again', async t => {
  const { library, dir, opened } = fakeSdk(t);
  await library.capabilities(dir, 0);
  await library.capabilities(dir, 299_999);
  assert.equal(opened().length, 1);
  await library.capabilities(dir, 300_000);
  assert.equal(opened().length, 2);
});

test('pages opening together share one read', async t => {
  const { library, dir, opened } = fakeSdk(t);
  await Promise.all([library.capabilities(dir, 0), library.capabilities(dir, 1), library.capabilities(dir, 2)]);
  assert.equal(opened().length, 1);
});

test('each folder has its own, since skills can be a project\'s', async t => {
  const { library, dir, bin, opened } = fakeSdk(t);
  await library.capabilities(dir, 0);
  await library.capabilities(bin, 0);
  assert.deepEqual(opened().map(options => options.cwd), [dir, bin]);
});

test('a folder that has gone falls back to home', async t => {
  const { library, opened } = fakeSdk(t);
  await library.capabilities('/no/such/folder');
  assert.equal(opened()[0].cwd, os.homedir());
});

test('a failure isn\'t kept, so the next page tries again', async t => {
  const { library, dir, opened } = fakeSdk(t);
  process.env.FAKE_SDK_FAILS = '1';
  await assert.rejects(library.capabilities(dir, 0), { code: 'nope' });
  delete process.env.FAKE_SDK_FAILS;
  assert.equal((await library.capabilities(dir, 1)).models.length, 1);
  assert.equal(opened().length, 2);
});

test('a week\'s limits for one model are read from what /usage is told', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const limits = {
    five_hour: { utilization: 24, resets_at: '2026-11-14T18:19:59.992712+00:00' }, seven_day: { utilization: 55, resets_at: '2026-11-19T06:59:59+00:00' },
    model_scoped: [
      { display_name: 'Fable', utilization: 67.26, resets_at: '2026-11-19T06:59:59.992916+00:00' },
      { display_name: 'Opus', utilization: 12, resets_at: null }, { display_name: 'Old', utilization: 90, resets_at: '2026-11-14T11:59:59Z' },
      { display_name: 'Unknown', utilization: null, resets_at: '2026-11-19T06:59:59Z' }, { display_name: '', utilization: 5 }, { utilization: 5 }, null, 'Fable',
    ],
  };
  assert.deepEqual(readModelLimits(limits, now), [
    { name: 'Fable', percent: 67.3, resetsAt: Math.floor(Date.parse('2026-11-19T06:59:59.992916+00:00') / 1000) }, { name: 'Opus', percent: 12 },
    { name: 'Old', percent: 0 },
  ]);
  for (const none of [undefined, null, {}, { model_scoped: [] }, { model_scoped: 'Fable' }, { model_scoped: null }, 'limits']) assert.deepEqual(readModelLimits(none, now), []);
});

test('the account\'s per-model limits come from a session that runs no hooks, once for a while', async t => {
  const { library, bin, opened, lines } = fakeSdk(t);
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits_available: true, rate_limits: { model_scoped: [{ display_name: 'Fable', utilization: 67, resets_at: null }] } });
  assert.deepEqual(await library.modelLimits(0), [{ name: 'Fable', percent: 67 }]);
  const [options] = opened();
  assert.deepEqual([options.cwd, options.pathToClaudeCodeExecutable, options.persistSession, options.settings.disableAllHooks, options.strictMcpConfig], [os.homedir(), path.join(bin, 'claude'), false, true, true]);
  // Only the limits are asked for, without the look through this Mac's transcripts that /usage also makes.
  assert.deepEqual(lines().find(line => line.asked), { asked: { skipBehaviors: true } });
  assert.equal(lines().at(-1), 'closed');
  await Promise.all([library.modelLimits(1), library.modelLimits(179_999)]);
  assert.equal(opened().length, 1);
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits_available: false, rate_limits: null });
  assert.deepEqual(await library.modelLimits(180_000), []);
  assert.equal(opened().length, 2);
});

test('all the account\'s limits are read the same way, for a list of what\'s used', async t => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const said = {
    five_hour: { utilization: 24, resets_at: '2026-11-14T18:19:59.992712+00:00' }, seven_day: { utilization: 55.55, resets_at: null },
    model_scoped: [{ display_name: 'Fable', utilization: 67.26, resets_at: '2026-11-19T06:59:59Z' }, { display_name: 'Old', utilization: 90, resets_at: '2026-11-14T11:59:59Z' }],
  };
  assert.deepEqual(readAccountLimits(said, now), [
    { window: 'fiveHour', percent: 24, resetsAt: Math.floor(Date.parse('2026-11-14T18:19:59.992712+00:00') / 1000) }, { window: 'sevenDay', percent: 55.6 },
    { name: 'Fable', window: 'sevenDay', percent: 67.3, resetsAt: Math.floor(Date.parse('2026-11-19T06:59:59Z') / 1000) }, { name: 'Old', window: 'sevenDay', percent: 0 },
  ]);
  assert.deepEqual(readAccountLimits({ five_hour: { utilization: 3, resets_at: '2026-11-14T11:00:00Z' }, seven_day: { utilization: null } }, now), [{ window: 'fiveHour', percent: 0 }]);
  for (const none of [undefined, null, {}, 'limits']) assert.deepEqual(readAccountLimits(none, now), []);

  // From the same read as the status sheet's, which one asking soon after shares.
  const { library, opened } = fakeSdk(t);
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits_available: true, rate_limits: said });
  const found = await library.accountLimits(now);
  assert.deepEqual([found.limits.length, found.limits[0].percent, found.updatedAt], [4, 24, Math.floor(now / 1000)]);
  assert.deepEqual(await library.modelLimits(now + 1000), [{ name: 'Fable', percent: 67.3, resetsAt: Math.floor(Date.parse('2026-11-19T06:59:59Z') / 1000) }, { name: 'Old', percent: 0 }]);
  assert.equal(opened().length, 1);
  // An account with none has nothing to say.
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits_available: false, rate_limits: null });
  assert.equal(await library.accountLimits(now + 200_000), undefined);
});

test('the plan an account is on comes with its limits, by the name Claude Code gives it', async t => {
  assert.deepEqual(['Claude Ultra', ' claude max ', 'Pro', 'Claude', '', undefined, 7].map(planName), ['Ultra', 'max', 'Pro', 'Claude', undefined, undefined, undefined]);
  const { library } = fakeSdk(t);
  assert.equal(library.plan, undefined);
  process.env.FAKE_SDK_PLAN = 'Claude Ultra';
  process.env.FAKE_SDK_USAGE = JSON.stringify({ subscription_type: 'max', rate_limits: { five_hour: { utilization: 1 } } });
  assert.equal((await library.accountLimits(0)).plan, 'Ultra');
  assert.equal(library.plan, 'Ultra');
  // With no name for it, the kind of subscription /usage is told.
  delete process.env.FAKE_SDK_PLAN;
  assert.equal((await library.accountLimits(200_000)).plan, 'max');
  // A read that says neither leaves it as it was last said.
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits: { five_hour: { utilization: 2 } } });
  const later = await library.accountLimits(400_000);
  assert.deepEqual([later.plan, later.limits[0].percent], ['max', 2]);
});

test('with an SDK that has no such call, or that fails, there are none, and it isn\'t asked again at once', async t => {
  const { library, opened } = fakeSdk(t);
  assert.deepEqual(await library.modelLimits(0), []);
  process.env.FAKE_SDK_FAILS = '1';
  assert.deepEqual(await library.modelLimits(200_000), []);
  delete process.env.FAKE_SDK_FAILS;
  process.env.FAKE_SDK_USAGE = JSON.stringify({ rate_limits: { model_scoped: [{ display_name: 'Fable', utilization: 1 }] } });
  assert.deepEqual(await library.modelLimits(200_001), []);
  assert.equal(opened().length, 2);
  assert.deepEqual(await library.modelLimits(400_000), [{ name: 'Fable', percent: 1 }]);
});

test('with no Claude Code on this Mac there are no limits to read', async t => {
  const { library, opened } = fakeSdk(t, { hasClaude: false });
  assert.deepEqual(await library.modelLimits(0), []);
  assert.equal(opened().length, 0);
});

test('with no Claude Code to ask, it says so', async t => {
  const { library, dir } = fakeSdk(t, { hasClaude: false });
  await assert.rejects(library.capabilities(dir), { code: 'no_claude' });
});

test('what the session that started the helper left behind goes, and the user\'s own settings stay', () => {
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_PID: '9', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1', PATH: '/bin' };
  dropParentSession(env);
  assert.deepEqual(env, { CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1', PATH: '/bin' });
});

test('an SDK install going on ends with the helper, and writes nothing after', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-sdk-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // Takes its time, then writes into the folder it installs to, as npm would.
  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/sh',
    'prefix=""',
    'while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix="$2"; shift; done',
    'sleep 1',
    'mkdir -p "$prefix/node_modules" && touch "$prefix/node_modules/written"',
    '',
  ].join('\n'), { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  t.after(() => { process.env.PATH = PATH; fs.rmSync(dir, { recursive: true, force: true }); });
  const sdkDir = path.join(dir, 'sdk');
  const library = new Library({ sdkDir });
  const preparing = library.prepare();
  await new Promise(resolve => { setTimeout(resolve, 200); });
  const started = Date.now();
  await library.stop();
  assert.ok(Date.now() - started < 900, 'without waiting for the install to finish');
  await assert.rejects(preparing, { code: 'sdk_unavailable' });
  await new Promise(resolve => { setTimeout(resolve, 1500); });
  assert.deepEqual(fs.readdirSync(sdkDir), [], 'nothing written after');
});

test('after a restart an Antigravity session is kept while its terminal still runs Antigravity, and Claude Code\'s while theirs runs Claude', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionsFile = path.join(dir, 'sessions.json');
  const modes = ['default', 'acceptEdits', 'auto', 'plan'];
  writeRegistry(sessionsFile, [
    { id: 'agy-up', cwd: '/w', pane: 'block:1', rexSession: 'session:1', agent: 'antigravity', permissionModes: modes, permissionMode: 'auto', model: 'gemini-4-hydrogen', effort: 'xhigh', transcriptPath: '/nowhere/t.jsonl' },
    { id: 'agy-quit', cwd: '/w', pane: 'block:2', rexSession: 'session:1', agent: 'antigravity', permissionModes: modes },
    { id: 'agy-gone', cwd: '/w', pane: '%7', tmuxSocket: path.join(dir, 'no-tmux.sock'), agent: 'antigravity', permissionModes: modes },
    { id: 'claude-gone', cwd: '/w', pane: '%8', tmuxSocket: path.join(dir, 'no-tmux.sock') },
  ]);
  const asked = [];
  const terminal = { foreground: async where => { asked.push(where.pane); if (where.pane === '%7') throw new Error('no such pane'); return where.pane === 'block:1' ? 'antigravity' : 'zsh'; } };
  const store = new SessionStore();
  await restoreSessions(store, { sessionsFile }, terminal);
  assert.deepEqual(store.sessions().map(view => [view.id, view.agent, view.permissionMode, view.permissionModes, view.model, view.pane]),
    [['agy-up', 'antigravity', 'auto', modes, 'gemini-4-hydrogen', 'block:1']]);
  // Only Antigravity's are asked this way.
  assert.deepEqual(asked.sort(), ['%7', 'block:1', 'block:2']);
});

test('after a restart a Claude Code session in a Rex block is kept while Claude runs there, with its session or without', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venes-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A rex that knows two blocks, each with Claude in it, in session:1.
  fs.writeFileSync(path.join(dir, 'rex'), `#!${process.execPath}
const args = process.argv.slice(2);
const block = args.find(arg => /^block:[12]$/.test(arg));
if (!block) { console.error('block target not found'); process.exit(3); }
if (args.includes('inspect')) process.stdout.write(JSON.stringify({ session_id: 'session:1' }));
else process.stdout.write(JSON.stringify({ foreground: { pid: 7, name: 'claude' } }));
`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const sessionsFile = path.join(dir, 'sessions.json');
  writeRegistry(sessionsFile, [
    { id: 'with-session', cwd: '/w', pane: 'block:1', rexSession: 'session:1' },
    // As Rex 0.1.0-preview.23 leaves one: the hook said its block and no session.
    { id: 'block-only', cwd: '/w', pane: 'block:2', rexServer: 'unix:///s' },
    { id: 'block-gone', cwd: '/w', pane: 'block:3' },
  ]);
  const store = new SessionStore();
  await restoreSessions(store, { sessionsFile }, {});
  assert.deepEqual(store.sessions().map(view => view.id).sort(), ['block-only', 'with-session']);
});

test('every agent\'s stored sessions come as one list, the newest first, a page at a time', () => {
  const item = (id, lastActiveAt, more = {}) => ({ id, lastActiveAt, status: null, ...more });
  const claude = { items: [item('c9', 900), item('c7', 700), item('c5', 500), item('c1', 100)], hasMore: false };
  const others = [item('x8', 800, { agent: 'codex' }), item('x2', 200, { agent: 'codex' }), item('t6', 600, { agent: 'terminal' })];
  const ids = page => page.items.map(found => found.id);
  const first = mergedPage(claude, others, { limit: 3, offset: 0 });
  assert.deepEqual([ids(first), first.offset, first.hasMore], [['c9', 'x8', 'c7'], 3, true]);
  const second = mergedPage(claude, others, { limit: 3, offset: first.offset });
  assert.deepEqual([ids(second), second.offset, second.hasMore], [['t6', 'c5', 'x2'], 6, true]);
  const third = mergedPage(claude, others, { limit: 3, offset: second.offset });
  assert.deepEqual([ids(third), third.offset, third.hasMore], [['c1'], 7, false]);
  assert.deepEqual(ids(mergedPage(claude, others, { limit: 3, offset: 7 })), []);
});

test('what\'s going on now comes before the rest, and Claude Code having more says there\'s more', () => {
  const claude = { items: [{ id: 'new', lastActiveAt: 900, status: null }, { id: 'live', lastActiveAt: 100, status: 'running' }], hasMore: true };
  const others = [{ id: 'waiting', lastActiveAt: 50, status: 'waiting', agent: 'codex' }, { id: 'undated', status: null, agent: 'terminal' }];
  const page = mergedPage(claude, others, { limit: 10, offset: 0 });
  assert.deepEqual(page.items.map(found => found.id), ['live', 'waiting', 'new', 'undated']);
  assert.equal(page.hasMore, true);
  assert.equal(mergedPage({ ...claude, hasMore: false }, others, { limit: 10, offset: 0 }).hasMore, false);
});
