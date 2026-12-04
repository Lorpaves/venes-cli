import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionStore } from '../../src/sessions.mjs';

function setup(options) {
  const store = new SessionStore(options);
  const events = [];
  store.on('event', e => events.push(e));
  const hook = (hook_event_name, fields = {}) => store.handleHook({ session_id: 'a', cwd: '/w', permission_mode: 'default', hook_event_name, ...fields });
  return { store, events, hook, kinds: () => events.map(e => e.kind) };
}

const bash = { tool_name: 'Bash', tool_input: { command: 'touch x' } };
const closed = events => events.find(e => e.kind === 'request.closed');

test('a turn moves through running to idle', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  assert.equal(store.get('a').status, 'running');
  hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  assert.equal(store.get('a').status, 'idle');
});

test('a late text delta does not reopen a finished turn', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  hook('Stop', { last_assistant_message: 'done' });
  hook('MessageDisplay', { message_id: 'm', delta: 'done', index: 0, final: true });
  assert.equal(store.get('a').status, 'idle');
});

test('a task notification is not shown as a user message', () => {
  const { hook, kinds } = setup();
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>1</task-id>' });
  assert.ok(kinds().includes('task.notification'));
  assert.ok(!kinds().includes('message.user'));
});

test('stop reports background work still in flight', () => {
  const { store, hook, events } = setup();
  hook('Stop', { background_tasks: [{ id: 't1' }] });
  assert.equal(events.find(e => e.kind === 'turn.end').backgroundTasks, 1);
  assert.equal(store.get('a').status, 'idle');
});

test('internal subagents with no type are filtered out', () => {
  const { hook, kinds } = setup();
  hook('SubagentStop', { agent_id: 'x', agent_type: '' });
  hook('SubagentStop', { agent_id: 'y', agent_type: 'general-purpose' });
  assert.equal(kinds().filter(k => k === 'agent.stop').length, 1);
});

test('a background agent does not reopen a finished turn', () => {
  const { store, hook } = setup();
  hook('Stop', {});
  hook('PreToolUse', { ...bash, tool_use_id: 't', agent_id: 'bg' });
  assert.equal(store.get('a').status, 'idle');
});

test('a permission request pairs with its PreToolUse and waits', async () => {
  const { store, hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  assert.equal(held.request.toolUseId, 't1');
  assert.equal(store.get('a').status, 'waiting');
  store.respond(held.request.id, { decision: 'allow' });
  assert.deepEqual(await held.decision, {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  });
  assert.equal(store.get('a').status, 'running');
});

// Claude Code's own words, from its terminal.
const REJECTED = 'The user doesn\'t want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).';
const SUBAGENT_DENIED = 'Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).';

test('deny tells Claude what to do instead, as the terminal does, and the turn goes on', async () => {
  const { store, hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  store.respond(held.request.id, { decision: 'deny', message: ' use ls instead \n' });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.deepEqual(decision, { behavior: 'deny', message: `${REJECTED} To tell you how to proceed, the user said:\nuse ls instead` });
});

test('deny with nothing said stops the turn, as Esc does in the terminal', async () => {
  for (const message of [undefined, '', '  ']) {
    const { store, hook } = setup();
    hook('PreToolUse', { ...bash, tool_use_id: 't1' });
    const held = hook('PermissionRequest', bash);
    store.respond(held.request.id, { decision: 'deny', message });
    const { decision } = (await held.decision).hookSpecificOutput;
    assert.deepEqual(decision, {
      behavior: 'deny', message: `${REJECTED} STOP what you are doing and wait for the user to tell you how to proceed.`, interrupt: true,
    }, JSON.stringify(message));
  }
});

test('a subagent is told no the way the terminal tells one, and its turn goes on', async () => {
  const { store, hook } = setup();
  const told = async message => {
    const toolUseId = `t-${message}`;
    hook('PreToolUse', { ...bash, tool_use_id: toolUseId, agent_id: 'sub' });
    const held = hook('PermissionRequest', { ...bash, agent_id: 'sub' });
    store.respond(held.request.id, { decision: 'deny', message });
    hook('PostToolUseFailure', { ...bash, tool_use_id: toolUseId, agent_id: 'sub', error: 'denied' });
    return (await held.decision).hookSpecificOutput.decision;
  };
  assert.deepEqual(await told('not that file'), { behavior: 'deny', message: `${SUBAGENT_DENIED} The user said:\nnot that file` });
  assert.deepEqual(await told(undefined), {
    behavior: 'deny', message: `${SUBAGENT_DENIED} Try a different approach or report the limitation to complete your task.`,
  });
});

// The rows a permission prompt shows past Yes and before No, read off the terminal by the daemon.
test('a permission prompt\'s rows are offered once read, and a change brings them again', () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  const auto = [{ number: 2, label: 'Yes, and switch to auto mode' }];
  store.offerRows(held.request.id, auto);
  store.offerRows(held.request.id, auto);
  const updates = events.filter(e => e.kind === 'request.updated');
  assert.equal(updates.length, 1, 'the same rows again change nothing');
  assert.deepEqual(updates[0].request.options, [{ id: '2', label: 'Yes, and switch to auto mode' }]);
  assert.deepEqual(store.requestOf(held.request.id).options, [{ id: '2', label: 'Yes, and switch to auto mode' }]);
  store.offerRows(held.request.id, []);
  assert.equal(events.filter(e => e.kind === 'request.updated').length, 2);
  store.respond(held.request.id, { decision: 'allow' });
  store.offerRows(held.request.id, auto);
  assert.equal(events.filter(e => e.kind === 'request.updated').length, 2, 'a closed request has none');
});

test('only a permission prompt has rows read for it', () => {
  const { store, hook, events } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('PreToolUse', { ...plan, tool_use_id: 't1' });
  const held = hook('PermissionRequest', plan);
  store.offerRows(held.request.id, [{ number: 2, label: 'Yes, and use auto mode' }]);
  assert.ok(!events.some(e => e.kind === 'request.updated'));
});

test('a row picked on a client is pressed in the terminal, which answers Claude Code', async () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  store.offerRows(held.request.id, [{ number: 2, label: 'Yes, and switch to auto mode' }]);
  assert.throws(() => store.choose(held.request.id, '3'), { code: 'bad_option' });
  assert.throws(() => store.respond(held.request.id, { decision: 'allow', option: '2' }), { code: 'bad_option' }, 'the hook can\'t do what the row does');
  assert.deepEqual(store.choose(held.request.id, '2'), { number: 2, label: 'Yes, and switch to auto mode' });
  store.chosen(held.request.id);
  assert.equal(await held.decision, undefined, 'the hook has nothing to say');
  assert.deepEqual((({ decision, by }) => ({ decision, by }))(closed(events)), { decision: 'allow', by: 'client' });
  assert.equal(store.requestOf(held.request.id), undefined);
});

test('a row being pressed that the terminal is seen to take still counts as the client\'s', () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  store.offerRows(held.request.id, [{ number: 2, label: 'Yes, and switch to auto mode' }]);
  store.choose(held.request.id, '2');
  hook('PostToolUse', { ...bash, tool_use_id: 't1', tool_response: {} });
  assert.equal(closed(events).by, 'client');
});

test('a row that couldn\'t be pressed leaves the request as it was', () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  store.offerRows(held.request.id, [{ number: 2, label: 'Yes, and switch to auto mode' }]);
  store.choose(held.request.id, '2');
  store.notChosen(held.request.id);
  hook('PostToolUse', { ...bash, tool_use_id: 't1', tool_response: {} });
  assert.equal(closed(events).by, 'terminal');
});

test('approving a plan returns its input, because a bare allow is ignored', async () => {
  const { store, hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p', planFilePath: '/p.md' } };
  hook('PreToolUse', { ...plan, tool_use_id: 't1' });
  const held = hook('PermissionRequest', plan);
  assert.equal(held.request.kind, 'plan');
  store.respond(held.request.id, { decision: 'allow' });
  assert.deepEqual((await held.decision).hookSpecificOutput.decision.updatedInput, plan.tool_input);
});

test('an approved plan goes back to the mode the session planned from', async () => {
  const { store, hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  for (const [before, after] of [['auto', 'auto'], ['acceptEdits', 'acceptEdits'], ['default', 'default'], ['bypassPermissions', 'bypassPermissions']]) {
    hook('UserPromptSubmit', { permission_mode: before, prompt: 'go' });
    hook('UserPromptSubmit', { permission_mode: 'plan', prompt: 'plan it' });
    hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: `t-${before}` });
    const held = hook('PermissionRequest', { ...plan, permission_mode: 'plan' });
    store.respond(held.request.id, { decision: 'allow' });
    const { decision } = (await held.decision).hookSpecificOutput;
    assert.deepEqual(decision.updatedPermissions, [{ type: 'setMode', mode: after, destination: 'session' }], before);
    assert.deepEqual(decision.updatedInput, plan.tool_input);
    hook('PostToolUse', { ...plan, permission_mode: after, tool_use_id: `t-${before}`, tool_response: {} });
  }
});

test('a session seen only in plan mode leaves the mode after its plan to Claude Code', async () => {
  const store = new SessionStore();
  const hook = (hook_event_name, fields = {}) => store.handleHook({ session_id: 'p', cwd: '/w', permission_mode: 'plan', hook_event_name, ...fields });
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { prompt: 'plan it' });
  hook('PreToolUse', { ...plan, tool_use_id: 't1' });
  const held = hook('PermissionRequest', plan);
  store.respond(held.request.id, { decision: 'allow' });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.equal(decision.updatedPermissions, undefined);
  assert.deepEqual(decision.updatedInput, plan.tool_input);
});

test('a denied plan sets no mode', async () => {
  const { store, hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { permission_mode: 'plan', prompt: 'plan it' });
  hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...plan, permission_mode: 'plan' });
  store.respond(held.request.id, { decision: 'deny', message: 'split step 2' });
  const { decision } = (await held.decision).hookSpecificOutput;
  // What the terminal's "No, keep planning" tells Claude, so it plans again rather than retrying.
  assert.deepEqual(decision, { behavior: 'deny', message: `${REJECTED} To tell you how to proceed, the user said:\nsplit step 2` });
});

test('a plan offers the ways on the terminal does, by the modes the session has been in', () => {
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  const offered = modes => {
    const store = new SessionStore();
    const hook = (hook_event_name, fields = {}) => store.handleHook({ session_id: 'o', cwd: '/w', hook_event_name, ...fields });
    for (const mode of modes) hook('UserPromptSubmit', { permission_mode: mode, prompt: 'go' });
    hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
    return hook('PermissionRequest', { ...plan, permission_mode: 'plan' }).request.options;
  };
  const acceptEdits = { id: 'acceptEdits', label: 'Yes, auto-accept edits' };
  const manual = { id: 'default', label: 'Yes, manually approve edits' };
  assert.deepEqual(offered(['plan']), [acceptEdits, manual]);
  assert.deepEqual(offered(['default', 'acceptEdits', 'plan']), [acceptEdits, manual]);
  assert.deepEqual(offered(['auto', 'plan']), [{ id: 'auto', label: 'Yes, and use auto mode' }, manual]);
  const bypass = { id: 'bypassPermissions', label: 'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session' };
  assert.deepEqual(offered(['bypassPermissions', 'plan']), [bypass, manual]);
  assert.deepEqual(offered(['auto', 'bypassPermissions', 'plan']), [bypass, manual]);
});

test('a mode only a subagent ran in is not offered after a plan', () => {
  const { hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('PreToolUse', { ...bash, permission_mode: 'bypassPermissions', agent_id: 'sub', tool_use_id: 'b1' });
  hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...plan, permission_mode: 'plan' });
  assert.deepEqual(held.request.options.map(o => o.id), ['acceptEdits', 'default']);
});

test('a plan approved with one of its options switches to that mode', async () => {
  const { store, hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('UserPromptSubmit', { permission_mode: 'plan', prompt: 'plan it' });
  hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...plan, permission_mode: 'plan' });
  store.respond(held.request.id, { decision: 'allow', option: 'acceptEdits' });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.deepEqual(decision.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  assert.deepEqual(decision.updatedInput, plan.tool_input);
});

test('a plan refuses an option it does not offer, and stays open', async () => {
  const { store, hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { permission_mode: 'plan', prompt: 'plan it' });
  hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...plan, permission_mode: 'plan' });
  assert.throws(() => store.respond(held.request.id, { decision: 'allow', option: 'bypassPermissions' }), { code: 'bad_option' });
  store.respond(held.request.id, { decision: 'allow', option: 'default' });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.deepEqual(decision.updatedPermissions, [{ type: 'setMode', mode: 'default', destination: 'session' }]);
});

test('a restored session still offers the modes it was in', () => {
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  const offered = record => {
    const store = new SessionStore();
    store.restore([{ id: 'r', cwd: '/w', pane: '%1', ...record }]);
    const hook = (hook_event_name, fields = {}) => store.handleHook({ session_id: 'r', cwd: '/w', hook_event_name, ...fields });
    hook('UserPromptSubmit', { permission_mode: 'plan', prompt: 'plan it' });
    hook('PreToolUse', { ...plan, permission_mode: 'plan', tool_use_id: 't1' });
    return hook('PermissionRequest', { ...plan, permission_mode: 'plan' }).request.options.map(o => o.id);
  };
  assert.deepEqual(offered({ permissionMode: 'default', modes: ['bypassPermissions', 'default'] }), ['bypassPermissions', 'default']);
  // Saved by a helper that didn't keep them, it was at least in its last mode.
  assert.deepEqual(offered({ permissionMode: 'auto' }), ['auto', 'default']);
});

// The helper restarts on each update, which can come while a session is planning.
test('a session restored while it plans still goes back to the mode it planned from', async () => {
  const store = new SessionStore();
  store.restore([{ id: 'r', cwd: '/w', pane: '%1', permissionMode: 'plan', modes: ['bypassPermissions', 'plan'], modeBeforePlan: 'bypassPermissions' }]);
  const hook = (hook_event_name, fields = {}) => store.handleHook({ session_id: 'r', cwd: '/w', permission_mode: 'plan', hook_event_name, ...fields });
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('UserPromptSubmit', { prompt: 'submit it again' });
  hook('PreToolUse', { ...plan, tool_use_id: 't1' });
  const held = hook('PermissionRequest', plan);
  store.respond(held.request.id, { decision: 'allow' });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.deepEqual(decision.updatedPermissions, [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }]);
});

test('a question needs every answer', async () => {
  const { store, hook } = setup();
  const ask = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q1' }, { question: 'Q2' }] } };
  hook('PreToolUse', { ...ask, tool_use_id: 't1' });
  const held = hook('PermissionRequest', ask);
  assert.throws(() => store.respond(held.request.id, { decision: 'allow', answers: { Q1: 'a' } }), { code: 'missing_answers' });
  store.respond(held.request.id, { decision: 'allow', answers: { Q1: 'a', Q2: 'b' } });
  const { updatedInput } = (await held.decision).hookSpecificOutput.decision;
  assert.deepEqual(updatedInput.answers, { Q1: 'a', Q2: 'b' });
  assert.deepEqual(updatedInput.questions, ask.tool_input.questions);
});

test('a note the reader added beside an answer goes with it, for the questions asked', async () => {
  const { store, hook } = setup();
  const ask = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q1' }, { question: 'Q2' }] } };
  hook('PreToolUse', { ...ask, tool_use_id: 't1' });
  const held = hook('PermissionRequest', ask);
  store.respond(held.request.id, {
    decision: 'allow', answers: { Q1: 'a', Q2: 'b' }, annotations: { Q1: { notes: '  more  ' }, Q2: { notes: ' ' }, Q9: { notes: 'not asked' } },
  });
  const { updatedInput } = (await held.decision).hookSpecificOutput.decision;
  assert.deepEqual([updatedInput.answers, updatedInput.annotations], [{ Q1: 'a', Q2: 'b' }, { Q1: { notes: 'more' } }]);
});

test('answers with no notes send none', async () => {
  const { store, hook } = setup();
  const ask = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q1' }] } };
  hook('PreToolUse', { ...ask, tool_use_id: 't1' });
  const held = hook('PermissionRequest', ask);
  store.respond(held.request.id, { decision: 'allow', answers: { Q1: 'a' }, annotations: { Q1: {} } });
  assert.equal('annotations' in (await held.decision).hookSpecificOutput.decision.updatedInput, false);
});

test('an answer that arrives after the terminal answered is refused', async () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  hook('PostToolUse', { ...bash, tool_use_id: 't1', tool_response: {} });
  assert.deepEqual({ decision: closed(events).decision, by: closed(events).by }, { decision: 'allow', by: 'terminal' });
  assert.equal(await held.decision, undefined);
  assert.throws(() => store.respond(held.request.id, { decision: 'allow' }), { code: 'request_closed' });
});

test('a terminal rejection is found in the transcript, since no hook fires', async () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  store.handleTranscriptRecord('a', {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'rejected' }] },
  });
  store.handleTranscriptRecord('a', {
    type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
  });
  assert.deepEqual({ decision: closed(events).decision, by: closed(events).by }, { decision: 'deny', by: 'terminal' });
  assert.equal(await held.decision, undefined);
  assert.equal(store.get('a').status, 'idle');
  assert.ok(events.some(e => e.kind === 'turn.interrupted'));
});

test('an interrupt ends tools that were still running', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  store.handleTranscriptRecord('a', { type: 'user', message: { content: '[Request interrupted by user]' } });
  assert.equal(events.find(e => e.kind === 'tool.end').interrupted, true);
  assert.equal(store.get('a').status, 'idle');
});

test('a message Claude Code ran at once, while a turn seemed to be going, is that turn\'s', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'first' });
  hook('UserPromptSubmit', { prompt: 'second' });
  const from = events.length;
  store.handleTranscriptRecord('a', { type: 'user', turnPosition: { promptIndex: 1, turnIndex: 1 }, origin: { kind: 'human' }, message: { role: 'user', content: 'second' } });
  assert.deepEqual(events.slice(from).map(e => [e.kind, e.status ?? e.text]), [
    ['session.status', 'idle'], ['turn.interrupted', undefined], ['message.user', 'second'], ['session.status', 'running'],
  ]);
  hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  assert.equal(store.get('a').status, 'idle');
  assert.equal(events.filter(e => e.kind === 'message.user').length, 2, 'nothing is left to start a turn of its own');
});

test('a queued message read as its turn starts shows once', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'first' });
  hook('UserPromptSubmit', { prompt: 'second' });
  hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  const from = events.length;
  store.handleTranscriptRecord('a', { type: 'user', turnPosition: { promptIndex: 1, turnIndex: 1 }, origin: { kind: 'human' }, message: { role: 'user', content: 'second' } });
  assert.deepEqual(events.slice(from), []);
  assert.equal(store.get('a').status, 'running');
});

test('a turn stopped before Claude answered is over a moment later, though nothing is written of it', async () => {
  const { store, hook, kinds } = setup({ takenBackMs: 10 });
  hook('UserPromptSubmit', { prompt: 'go' });
  store.interruptSent('a');
  await delay(40);
  assert.equal(store.get('a').status, 'idle');
  assert.ok(kinds().includes('turn.interrupted'));
});

test('a stopped turn that has an answer waits for the transcript to say it stopped', async () => {
  const answers = [
    ({ hook }) => hook('MessageDisplay', { message_id: 'm', delta: 'Hel', index: 0 }),
    ({ store }) => store.handleTranscriptRecord('a', { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } }),
  ];
  for (const answer of answers) {
    const session = setup({ takenBackMs: 10 });
    session.hook('UserPromptSubmit', { prompt: 'go' });
    answer(session);
    session.store.interruptSent('a');
    await delay(40);
    assert.equal(session.store.get('a').status, 'running');
    assert.ok(!session.kinds().includes('turn.interrupted'));
  }
});

test('words from the turn before, still on their way, aren\'t an answer in this one', async () => {
  const { store, hook, kinds } = setup({ takenBackMs: 10 });
  hook('UserPromptSubmit', { prompt: 'first' });
  hook('Stop', { last_assistant_message: 'READY', background_tasks: [] });
  const before = new Date(Date.now() - 1000).toISOString();
  hook('UserPromptSubmit', { prompt: 'second' });
  hook('MessageDisplay', { message_id: 'm', delta: 'READY', index: 0, final: true });
  store.handleTranscriptRecord('a', { type: 'assistant', timestamp: before, message: { content: [{ type: 'text', text: 'READY' }] } });
  store.interruptSent('a');
  await delay(40);
  assert.equal(store.get('a').status, 'idle');
  assert.ok(kinds().includes('turn.interrupted'));
});

test('a message sent right after a stop is a turn of its own, and the stop ends only the turn before it', async () => {
  const { store, hook, events } = setup({ takenBackMs: 20 });
  hook('UserPromptSubmit', { prompt: 'first' });
  store.interruptSent('a');
  hook('UserPromptSubmit', { prompt: 'second' });
  store.handleTranscriptRecord('a', { type: 'user', turnPosition: { promptIndex: 1, turnIndex: 1 }, origin: { kind: 'human' }, message: { role: 'user', content: 'second' } });
  await delay(50);
  assert.equal(store.get('a').status, 'running');
  assert.equal(events.filter(e => e.kind === 'turn.interrupted').length, 1);
  assert.equal(events.filter(e => e.kind === 'message.user').at(-1).text, 'second');
});

test('a tool failure closes its tool once', () => {
  const { store, hook, kinds } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  store.handleTranscriptRecord('a', {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'exit 1' }] },
  });
  hook('PostToolUseFailure', { ...bash, tool_use_id: 't1', error: 'exit 1' });
  assert.equal(kinds().filter(k => k === 'tool.end').length, 1);
});

test('a new session in the same pane retires the old one', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'old', hook_event_name: 'UserPromptSubmit', prompt: 'x' }, { pane: '%1', socket: '/s' });
  store.handleHook({ session_id: 'new', hook_event_name: 'SessionStart' }, { pane: '%1', socket: '/s' });
  assert.equal(store.get('old').status, 'ended');
  assert.equal(store.get('new').pane, '%1');
});

test('the same pane id on another tmux server is a different pane', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'one', hook_event_name: 'SessionStart' }, { pane: '%1', socket: '/s1' });
  store.handleHook({ session_id: 'two', hook_event_name: 'SessionStart' }, { pane: '%1', socket: '/s2' });
  assert.notEqual(store.get('one').status, 'ended');
});

test('session end releases any waiting hook', async () => {
  const { hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  hook('SessionEnd', { reason: 'other' });
  assert.equal(await held.decision, undefined);
});

test('a client can catch up, and learns when events were dropped', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  const seq = store.seq;
  hook('Stop', {});
  assert.ok(store.eventsSince(seq).events.every(e => e.seq > seq));
  assert.equal(store.eventsSince(seq).gap, false);
  for (let i = 0; i < 5100; i++) hook('Notification', {});
  assert.equal(store.eventsSince(seq).gap, true);
});

test('a session is found by a unique id prefix', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'abc1', hook_event_name: 'Stop' });
  store.handleHook({ session_id: 'abc2', hook_event_name: 'Stop' });
  assert.equal(store.get('abc1').id, 'abc1');
  assert.throws(() => store.get('abc'), { code: 'ambiguous_session' });
  assert.throws(() => store.get('zzz'), { code: 'unknown_session' });
});

test('the working folder is known from the first event', () => {
  const { hook, events } = setup();
  hook('SessionStart', { source: 'startup', model: 'm' });
  assert.equal(events.find(e => e.kind === 'session.discovered').cwd, '/w');
  assert.equal(events.find(e => e.kind === 'session.started').cwd, '/w');
});

const userEvents = events => events.filter(e => e.kind === 'message.user');

test('a sent message echoes with its client id, however whitespace was changed', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.expectEcho(store.get('a'), 'c1', 'line one\nline two\n');
  hook('UserPromptSubmit', { prompt: 'line one\n  line two' });
  assert.equal(userEvents(events)[0].clientId, 'c1');
});

test('a message typed in the terminal has no client id, and leaves the wait open', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.expectEcho(store.get('a'), 'c1', 'from the phone');
  hook('UserPromptSubmit', { prompt: 'from the terminal' });
  hook('Stop', {});
  hook('UserPromptSubmit', { prompt: 'from the phone' });
  assert.deepEqual(userEvents(events).map(e => e.clientId), [undefined, 'c1']);
});

test('identical messages echo in the order they were sent', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.expectEcho(store.get('a'), 'c1', 'same');
  store.expectEcho(store.get('a'), 'c2', 'same');
  hook('UserPromptSubmit', { prompt: 'same' });
  hook('Stop', {});
  hook('UserPromptSubmit', { prompt: 'same' });
  assert.deepEqual(userEvents(events).map(e => e.clientId), ['c1', 'c2']);
});

const queue = (store, operation, content) => store.handleTranscriptRecord('a', { type: 'queue-operation', operation, content });

function working(options) {
  const context = setup(options);
  context.hook('UserPromptSubmit', { prompt: 'one' });
  context.hook('PreToolUse', { tool_use_id: 't', ...bash });
  return { ...context, session: context.store.get('a'), sent: () => userEvents(context.events).slice(1).map(e => e.text) };
}

test('a message typed during a turn joins the conversation when Claude reads it, not when it\'s typed', () => {
  const { store, hook, events, session, sent } = working();
  store.expectEcho(session, 'c1', 'more');
  hook('UserPromptSubmit', { prompt: 'more' });
  queue(store, 'enqueue', 'more');
  assert.deepEqual(sent(), []);
  hook('PostToolUse', { tool_use_id: 't', ...bash, tool_response: {} });
  queue(store, 'remove', 'more');
  assert.deepEqual(sent(), ['more']);
  assert.equal(userEvents(events).at(-1).clientId, 'c1');
  assert.ok(events.findIndex(e => e.kind === 'tool.end') < events.findIndex(e => e.text === 'more'), 'it comes after what Claude was doing');
  assert.equal(session.status, 'running');
});

test('a goal set during a turn echoes in Claude Code\'s words, with the send it came from', () => {
  const { store, hook, events, session, sent } = working();
  store.expectEcho(session, 'c1', '/goal  make the tests\npass ');
  hook('UserPromptSubmit', { prompt: 'Goal set: make the tests\npass' });
  queue(store, 'enqueue', 'Goal set: make the tests\npass');
  assert.deepEqual(store.queuedFor(session).map(q => q.clientId), ['c1'], 'it waits as the send it is');
  queue(store, 'remove', 'Goal set: make the tests\npass');
  assert.deepEqual(sent(), ['Goal set: make the tests\npass']);
  assert.equal(userEvents(events).at(-1).clientId, 'c1');
});

test('a goal echoes in either words between turns, and nothing else echoes as a goal', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.expectEcho(store.get('a'), 'c1', 'ship it');
  store.expectEcho(store.get('a'), 'c2', '/goal ship it');
  store.expectEcho(store.get('a'), 'c3', '/goal ship it again');
  hook('UserPromptSubmit', { prompt: 'Goal set: ship it' });
  hook('Stop', {});
  hook('UserPromptSubmit', { prompt: '/goal ship it again' });
  hook('Stop', {});
  hook('UserPromptSubmit', { prompt: 'ship it' });
  assert.deepEqual(userEvents(events).map(e => e.clientId), ['c2', 'c3', 'c1']);
});

test('the list shows a queued message as the last prompt only once it\'s read', () => {
  const { store, hook, session } = working();
  hook('UserPromptSubmit', { prompt: 'more' });
  assert.equal(session.lastPrompt, 'one');
  queue(store, 'remove', 'more');
  assert.equal(session.lastPrompt, 'more');
});

test('queued messages join in the order Claude reads them', () => {
  const { store, hook, sent } = working();
  hook('UserPromptSubmit', { prompt: 'a' });
  hook('UserPromptSubmit', { prompt: 'b' });
  queue(store, 'remove', 'b');
  queue(store, 'remove', 'a');
  assert.deepEqual(sent(), ['b', 'a']);
});

test('a record that says nothing of the text reads the oldest', () => {
  const { store, hook, sent } = working();
  hook('UserPromptSubmit', { prompt: 'a' });
  hook('UserPromptSubmit', { prompt: 'b' });
  queue(store, 'dequeue');
  assert.deepEqual(sent(), ['a']);
  queue(store, 'remove', '[Pasted text #1 +3 lines]');
  assert.deepEqual(sent(), ['a', 'b']);
});

test('a finished task leaving the queue isn\'t a message being read', () => {
  const { store, hook, sent } = working();
  hook('UserPromptSubmit', { prompt: 'a' });
  queue(store, 'remove', '<task-notification>\n<task-id>1</task-id>');
  assert.deepEqual(sent(), []);
});

test('nothing queued, nothing to read', () => {
  const { store, sent } = working();
  queue(store, 'dequeue');
  queue(store, 'remove', 'a');
  assert.deepEqual(sent(), []);
});

test('what\'s queued when a turn ends starts the next one, one at a time', () => {
  const { store, hook, events, session, sent } = working();
  hook('UserPromptSubmit', { prompt: 'a' });
  hook('UserPromptSubmit', { prompt: 'b' });
  hook('Stop', {});
  assert.deepEqual(sent(), ['a']);
  assert.ok(events.findIndex(e => e.kind === 'turn.end') < events.findIndex(e => e.text === 'a'));
  assert.equal(session.status, 'running', 'nothing else will say it\'s at work');
  queue(store, 'dequeue');
  assert.deepEqual(sent(), ['a', 'b'], 'the record that it was read changes nothing for the one already out');
  hook('Stop', {});
  assert.equal(session.status, 'idle');
});

test('a turn with nothing queued ends as usual', () => {
  const { hook, session, sent } = working();
  hook('Stop', {});
  assert.deepEqual(sent(), []);
  assert.equal(session.status, 'idle');
});

test('an interrupted turn hands on what\'s queued', () => {
  const { store, hook, sent, session } = working();
  hook('UserPromptSubmit', { prompt: 'a' });
  store.handleTranscriptRecord('a', { type: 'user', message: { content: '[Request interrupted by user]' } });
  assert.deepEqual(sent(), ['a']);
  assert.equal(session.status, 'running');
});

test('a message taken back at the terminal never joins, and its send hears why', () => {
  const { store, hook, events, session, sent } = working();
  store.expectEcho(session, 'c1', 'mine');
  hook('UserPromptSubmit', { prompt: 'mine' });
  hook('UserPromptSubmit', { prompt: 'typed there' });
  queue(store, 'popAll', 'mine');
  hook('Stop', {});
  assert.deepEqual(sent(), []);
  const failures = events.filter(e => e.kind === 'send.failed');
  assert.deepEqual(failures.map(e => [e.clientId, e.code]), [['c1', 'taken_back']], 'one typed at the terminal has no send to tell');
  assert.equal(session.status, 'idle');
});

test('a session that ends takes what\'s queued with it', () => {
  const { store, hook, events, session, sent } = working();
  store.expectEcho(session, 'c1', 'mine');
  hook('UserPromptSubmit', { prompt: 'mine' });
  hook('SessionEnd', { reason: 'other' });
  assert.deepEqual(sent(), []);
  assert.equal(events.find(e => e.kind === 'send.failed').code, 'session_ended');
});

const codeOutput = '<event kind="repl-eval" at="2026-11-17T15:15:45.225Z" eval="3" ms="201" status="settled">\n<result>done</result>\n</event>';

test('in Code Mode what the code prints isn\'t a user message, and after a turn it starts another', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'run it' });
  hook('UserPromptSubmit', { source: 'poll_event', prompt: codeOutput });
  hook('Stop', {});
  assert.equal(store.get('a').status, 'idle');
  hook('UserPromptSubmit', { source: 'poll_event', prompt: codeOutput });
  assert.deepEqual(userEvents(events).map(e => e.text), ['run it']);
  assert.equal(store.get('a').status, 'running');
  assert.equal(store.get('a').lastPrompt, 'run it');
});

test('what the code prints is known by its envelope when the hook doesn\'t say where it came from', () => {
  const { hook, events } = setup();
  hook('UserPromptSubmit', { prompt: codeOutput });
  assert.deepEqual(userEvents(events), []);
});

test('what the code prints leaves a permission request waiting', () => {
  const { store, hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  hook('UserPromptSubmit', { source: 'poll_event', prompt: codeOutput });
  assert.equal(store.get('a').status, 'waiting');
  store.respond(held.request.id, { decision: 'allow' });
});

test('Poll taking the code\'s output doesn\'t read a message typed meanwhile', () => {
  const { store, hook, sent } = working();
  hook('UserPromptSubmit', { prompt: 'more' });
  queue(store, 'enqueue', 'more');
  hook('UserPromptSubmit', { source: 'poll_event', prompt: codeOutput });
  queue(store, 'enqueue', codeOutput.replace('<event ', '<event nonce="n1" '));
  queue(store, 'dequeue');
  assert.deepEqual(sent(), []);
  queue(store, 'remove', 'more');
  assert.deepEqual(sent(), ['more']);
});

test('the code\'s output taken in beside a tool\'s result doesn\'t read a typed message either', () => {
  const { store, hook, sent } = working();
  hook('UserPromptSubmit', { prompt: 'more' });
  queue(store, 'enqueue', codeOutput);
  queue(store, 'remove', codeOutput);
  assert.deepEqual(sent(), []);
  queue(store, 'dequeue');
  assert.deepEqual(sent(), ['more'], 'with no output waiting, a record that names nothing reads the message');
});

test('what has to wait depends on the lane', () => {
  const { store, hook, session } = working();
  assert.equal(store.mustHold(session, 'later'), true, 'a running turn');
  assert.equal(store.mustHold(session, 'next'), false);
  assert.equal(store.mustHold(session, undefined), false);
  hook('PermissionRequest', bash);
  assert.equal(store.mustHold(session, 'next'), true, 'Enter would answer the request');
});

test('nothing overtakes what\'s held', () => {
  const { store, session } = working();
  store.hold(session, { clientId: 'c1', text: 'first', lane: 'later' });
  assert.equal(store.mustHold(session, 'next'), true);
});

test('held for a request, a message goes as soon as it\'s answered, while the turn runs', async () => {
  const { store, hook, session } = working();
  hook('PermissionRequest', bash);
  store.hold(session, { clientId: 'c1', text: 'more', lane: 'next' });
  assert.equal(store.nextHeld(session), undefined);
  const [request] = store.pendingFor(session);
  store.respond(request.id, { decision: 'allow' });
  assert.equal(session.status, 'running');
  assert.equal(store.nextHeld(session).text, 'more');
});

test('held for the end of the turn, a message stays until then', () => {
  const { store, hook, session } = working();
  store.hold(session, { clientId: 'c1', text: 'more', lane: 'later' });
  assert.equal(store.nextHeld(session), undefined);
  hook('Stop', {});
  assert.equal(store.nextHeld(session).text, 'more');
});

test('a tool\'s image stays out of its event, and the rest of its response doesn\'t', () => {
  const { hook, events } = setup();
  hook('PreToolUse', { tool_use_id: 't', tool_name: 'Read', tool_input: {} });
  hook('PostToolUse', {
    tool_use_id: 't', tool_name: 'Read', tool_input: {},
    tool_response: { type: 'image', file: { base64: 'QUJD', type: 'image/png', dimensions: { originalWidth: 10 } } },
  });
  const { response } = events.find(e => e.kind === 'tool.end');
  assert.equal(response.type, 'image');
  assert.equal(response.file.base64, undefined);
  assert.deepEqual(response.file.dimensions, { originalWidth: 10 });
});

test('so does one in the shape a server\'s tool uses', () => {
  const { hook, events } = setup();
  hook('PreToolUse', { tool_use_id: 't', tool_name: 'mcp', tool_input: {} });
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } };
  hook('PostToolUse', { tool_use_id: 't', tool_name: 'mcp', tool_input: {}, tool_response: [image, { type: 'text', text: 'words' }] });
  const { response } = events.find(e => e.kind === 'tool.end');
  assert.equal(response[0].source.data, undefined);
  assert.equal(response[0].source.media_type, 'image/png');
  assert.deepEqual(response[1], { type: 'text', text: 'words' });
});

test('a picture in the shape Code Mode hands one over in has no bytes either, and a long result is cut', () => {
  const { hook, events } = setup();
  hook('PreToolUse', { tool_use_id: 't', tool_name: 'REPL', tool_input: { code: 'x'.repeat(100000) } });
  hook('PostToolUse', {
    tool_use_id: 't', tool_name: 'REPL', tool_input: {},
    tool_response: {
      result: 'y'.repeat(100000), images: [{ base64: 'QUJD', mediaType: 'image/png' }],
      media: [[{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }]],
    },
  });
  const started = events.find(e => e.kind === 'tool.start');
  const { response } = events.find(e => e.kind === 'tool.end');
  assert.ok(started.input.code.length < 40000 && started.input.code.endsWith('\u2026'));
  assert.ok(response.result.length < 40000 && response.result.endsWith('\u2026'));
  assert.deepEqual(response.images, [{ mediaType: 'image/png' }]);
  assert.deepEqual(response.media, [[{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }]]);
});

test('what one session has told since a point is its own events after it, or nothing certain once some have gone', () => {
  const store = new SessionStore();
  const hook = (id, name, fields = {}) => store.handleHook({ session_id: id, cwd: '/w', permission_mode: 'default', hook_event_name: name, ...fields });
  hook('a', 'UserPromptSubmit', { prompt: 'one' });
  const mark = store.seq;
  hook('b', 'UserPromptSubmit', { prompt: 'other' });
  hook('a', 'Stop', { last_assistant_message: 'done', background_tasks: [] });
  const told = store.eventsOf(store.find('a'), mark);
  assert.ok(told.length > 0 && told.every(e => e.sessionId === 'a' && e.seq > mark));
  assert.ok(told.some(e => e.kind === 'turn.end'));
  assert.deepEqual(store.eventsOf(store.find('a'), store.seq), []);
  // Turn after turn in the other session, until the log has let the first ones go.
  hook('b', 'Stop', { last_assistant_message: 'ok', background_tasks: [] });
  for (let index = 0; index < 3000; index += 1) {
    hook('b', 'UserPromptSubmit', { prompt: `more ${index}` });
    hook('b', 'Stop', { last_assistant_message: 'ok', background_tasks: [] });
  }
  assert.equal(store.eventsOf(store.find('a'), mark), undefined, 'the log no longer goes back that far');
});

test('a turn that ended a moment ago is given time to reach the transcript, and one that ended before is not', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'go' });
  const session = store.find('a');
  assert.equal(store.settlesIn(session), 0, 'no turn has ended');
  hook('Stop', { last_assistant_message: 'done', background_tasks: [] });
  const ended = events.findLast(e => e.kind === 'turn.end').at;
  assert.equal(store.settlesIn(session, ended + 500), 1500);
  assert.equal(store.settlesIn(session, ended + 2000), 0);
  assert.equal(store.settlesIn(session, ended + 60000), 0);
});

test('any other response comes through as it was', () => {
  const { hook, events } = setup();
  hook('PreToolUse', { tool_use_id: 't', ...bash });
  hook('PostToolUse', { tool_use_id: 't', ...bash, tool_response: { stdout: 'ok' } });
  assert.deepEqual(events.find(e => e.kind === 'tool.end').response, { stdout: 'ok' });
});

test('images from the transcript go out as events', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  const image = { type: 'image', source: { media_type: 'image/png', data: 'QUJD' } };
  store.handleTranscriptRecord('a', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [image] }] } });
  store.handleTranscriptRecord('a', { type: 'user', message: { content: [{ type: 'text', text: 'look' }, image] } });
  const tool = events.find(e => e.kind === 'tool.images');
  assert.equal(tool.toolUseId, 't');
  assert.equal(tool.images[0].mediaType, 'image/png');
  assert.equal(events.find(e => e.kind === 'message.images').images[0].bytes, 3);
  assert.ok(!JSON.stringify(events).includes('QUJD'));
});

test('a send that failed no longer claims a later message', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.expectEcho(store.get('a'), 'c1', 'same');
  store.forgetEcho(store.get('a'), 'c1');
  hook('UserPromptSubmit', { prompt: 'same' });
  assert.equal(userEvents(events)[0].clientId, undefined);
});

test('echoes that never come do not pile up', () => {
  const { store, hook } = setup();
  hook('Stop', {});
  for (let i = 0; i < 100; i++) store.expectEcho(store.get('a'), `c${i}`, '/help');
  assert.equal(store.get('a').echoes.length, 32);
});

test('a held message can be cancelled once, and only by its id', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  const s = store.get('a');
  store.hold(s, { clientId: 'c1', text: 'one' });
  store.hold(s, { clientId: 'c2', text: 'two' });
  assert.equal(store.cancelHeld(s, 'nope'), false);
  assert.equal(store.cancelHeld(s, 'c1'), true);
  assert.equal(store.cancelHeld(s, 'c1'), false);
  store.hold(s, { clientId: 'c3', text: 'three', attachments: [{ uploadId: 'u' }] });
  assert.deepEqual(store.takeHeld(s, 'c3'), { clientId: 'c3', text: 'three', attachments: [{ uploadId: 'u' }] }, 'it comes back with its files');
  assert.equal(store.takeHeld(s, 'c3'), undefined);
  hook('Stop', {});
  assert.equal(store.nextHeld(s).clientId, 'c2');
  assert.equal(store.nextHeld(s), undefined);
});

function holding(...texts) {
  const context = setup();
  context.hook('UserPromptSubmit', { prompt: 'hi' });
  const s = context.store.get('a');
  texts.forEach((text, i) => context.store.hold(s, { clientId: `c${i}`, text }));
  return { ...context, s, next: at => context.store.nextHeld(s, at)?.text };
}

test('a held message waits for the turn, and for an open request', () => {
  const { store, hook, s, next } = holding('one');
  assert.equal(next(), undefined, 'a turn is running');
  hook('PreToolUse', { ...bash, tool_use_id: 't1', agent_id: 'bg' });
  const held = hook('PermissionRequest', bash);
  assert.equal(next(), undefined, 'a request is open');
  store.respond(held.request.id, { decision: 'deny' });
  hook('Stop', {});
  assert.equal(store.nextHeld(s).text, 'one');
});

test('a message behind a local command goes out, though nothing changed the status', () => {
  const { hook, next } = holding('/context', 'after');
  hook('Stop', {});
  assert.equal(next(1_000_000), '/context');
  assert.equal(next(1_001_000), undefined, 'the first gets time to show whether it started a turn');
  assert.equal(next(1_002_500), 'after');
});

test('a message behind a prompt waits for the turn the prompt started', () => {
  const { hook, next } = holding('one', 'two');
  hook('Stop', {});
  assert.equal(next(1_000_000), 'one');
  hook('UserPromptSubmit', { prompt: 'one' });
  assert.equal(next(1_002_500), undefined);
  hook('Stop', {});
  assert.equal(next(1_002_600), 'two');
});

test('a message behind a compaction waits for it to finish', () => {
  const { store, hook, s } = holding('after');
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  assert.equal(store.nextHeld(s), undefined);
  assert.equal(store.isBusy(s), true);
  assert.equal(store.isQuiet(), false);
  hook('PostCompact', { trigger: 'manual' });
  assert.equal(store.nextHeld(s), undefined, 'compact.end is still waiting for its sizes, and must go first');
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 9, postTokens: 1 } });
  assert.equal(store.nextHeld(s).text, 'after');
});

test('a message behind a compaction still goes if its sizes never come', async () => {
  const { store, hook, events } = setup({ compactWaitMs: 5 });
  hook('UserPromptSubmit', { prompt: 'hi' });
  const s = store.get('a');
  store.hold(s, { clientId: 'c', text: 'after' });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  hook('PostCompact', { trigger: 'manual' });
  await new Promise(resolve => { setTimeout(resolve, 30); });
  assert.ok(events.some(e => e.kind === 'compact.end'));
  assert.equal(store.nextHeld(s).text, 'after');
});

const localOutput = text => ({ type: 'system', subtype: 'local_command', content: `<local-command-stdout>${text}</local-command-stdout>` });

test('a /compact that fails ends, since no PostCompact will come', () => {
  const { store, hook, s, events, kinds } = holding('after');
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  store.handleTranscriptRecord('a', localOutput('Not enough messages to compact.'));
  const failed = events.find(e => e.kind === 'compact.failed');
  assert.deepEqual([failed.trigger, failed.message], ['manual', 'Not enough messages to compact.']);
  assert.ok(!kinds().includes('compact.end'));
  assert.equal(store.nextHeld(s).text, 'after');
});

test('a /compact that works is not mistaken for a failure by its output', () => {
  const { store, hook, kinds } = setup();
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 9, postTokens: 1 } });
  store.handleTranscriptRecord('a', { type: 'user', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } });
  hook('PostCompact', { trigger: 'manual' });
  assert.ok(!kinds().includes('compact.failed'));
  assert.equal(kinds().filter(k => k === 'compact.end').length, 1);
});

test('other commands\' output means nothing when no compaction is running', () => {
  const { store, hook, kinds } = setup();
  hook('Stop', {});
  store.handleTranscriptRecord('a', localOutput('Settings dialog dismissed'));
  assert.ok(!kinds().includes('compact.failed'));
});

test('a local command during an automatic compaction does not fail it', () => {
  const { store, hook, kinds } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  hook('PreCompact', { trigger: 'auto' });
  store.handleTranscriptRecord('a', localOutput('Settings dialog dismissed'));
  assert.ok(!kinds().includes('compact.failed'));
  assert.equal(store.isBusy(store.get('a')), true);
});

test('a turn that ends takes an unfinished compaction with it', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  hook('PreCompact', { trigger: 'auto' });
  hook('StopFailure', { error: 'server_error' });
  assert.equal(store.isBusy(store.get('a')), false);
});

const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const failures = events => events.filter(e => e.kind === 'compact.failed');

test('a compaction that never reports back tells clients, and holds nothing up', async () => {
  const { store, hook, events } = setup({ compactLimitMs: 5 });
  hook('UserPromptSubmit', { prompt: 'hi' });
  const s = store.get('a');
  store.hold(s, { clientId: 'c', text: 'after' });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  assert.equal(store.nextHeld(s), undefined);
  await pause(30);
  const [failed] = failures(events);
  assert.equal(failed.trigger, 'manual');
  assert.equal(failed.message, undefined, 'clients use their own words, as nothing explained it');
  assert.equal(store.nextHeld(s).text, 'after');
});

test('a compaction that finishes does not time out afterwards', async () => {
  const { store, hook, events } = setup({ compactLimitMs: 5 });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  hook('PostCompact', { trigger: 'manual' });
  hook('PreCompact', { trigger: 'manual' });
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'compact_boundary', compactMetadata: {} });
  await pause(30);
  assert.deepEqual(failures(events), []);
});

test('a compaction that fails is only reported once', async () => {
  const { store, hook, events } = setup({ compactLimitMs: 5 });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'local_command', content: '<local-command-stdout>No.</local-command-stdout>' });
  await pause(30);
  assert.deepEqual(failures(events).map(e => e.message), ['No.']);
});

test('a turn or session that ends cancels the time limit', async () => {
  for (const finish of [hook => hook('Stop', {}), hook => hook('SessionEnd', { reason: 'other' })]) {
    const { hook, events } = setup({ compactLimitMs: 5 });
    hook('UserPromptSubmit', { prompt: 'hi' });
    hook('PreCompact', { trigger: 'auto' });
    finish(hook);
    await pause(30);
    assert.deepEqual(failures(events), []);
  }
});

test('a second compaction restarts the time limit', async () => {
  const { hook, events } = setup({ compactLimitMs: 40 });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  await pause(25);
  hook('PreCompact', { trigger: 'manual' });
  await pause(25);
  assert.deepEqual(failures(events), [], 'the first one\'s timer is gone');
  await pause(30);
  assert.equal(failures(events).length, 1);
});

test('a compaction that was slower than the limit still reports its end', async () => {
  const { store, hook, kinds } = setup({ compactLimitMs: 5 });
  hook('Stop', {});
  hook('PreCompact', { trigger: 'manual' });
  await pause(20);
  hook('PostCompact', { trigger: 'manual' });
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 9, postTokens: 1 } });
  assert.deepEqual(kinds().filter(k => k.startsWith('compact.')), ['compact.start', 'compact.failed', 'compact.end']);
});

test('held messages keep a session busy, so a later one cannot overtake them', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  assert.equal(store.isBusy(store.get('a')), true);
  hook('Stop', {});
  assert.equal(store.isBusy(store.get('a')), false);
  store.hold(store.get('a'), { clientId: 'c1', text: 'one' });
  assert.equal(store.isBusy(store.get('a')), true);
});

test('a session that ends tells the client what it was still holding', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  store.hold(store.get('a'), { clientId: 'c1', text: 'one' });
  hook('SessionEnd', { reason: 'other' });
  const failed = events.find(e => e.kind === 'send.failed');
  assert.deepEqual([failed.clientId, failed.code], ['c1', 'session_ended']);
  assert.equal(store.get('a').held.length, 0);
});

test('a session replaced in its pane fails what it was holding too', () => {
  const { store, events } = setup();
  store.handleHook({ session_id: 'old', hook_event_name: 'UserPromptSubmit', prompt: 'x' }, { pane: '%1', socket: '/s' });
  store.hold(store.get('old'), { clientId: 'c1', text: 'one' });
  store.handleHook({ session_id: 'new', hook_event_name: 'SessionStart' }, { pane: '%1', socket: '/s' });
  assert.equal(events.find(e => e.kind === 'send.failed').clientId, 'c1');
});

const suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch x' }], behavior: 'allow', destination: 'localSettings' }];

test('always allow hands back the rules Claude Code suggested', async () => {
  const { store, hook, events } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...bash, permission_suggestions: suggestions });
  assert.deepEqual(events.find(e => e.kind === 'request.opened').request.permissionSuggestions, suggestions);
  store.respond(held.request.id, { decision: 'allow', always: true });
  const { decision } = (await held.decision).hookSpecificOutput;
  assert.deepEqual(decision, { behavior: 'allow', updatedPermissions: suggestions });
});

test('always allow never changes the session\'s mode or folders', async () => {
  const { store, hook, events } = setup();
  const widening = [
    { type: 'addDirectories', directories: ['/w'], destination: 'session' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  ];
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const edit = hook('PermissionRequest', { ...bash, permission_suggestions: widening });
  assert.deepEqual(events.find(e => e.kind === 'request.opened').request.permissionSuggestions, [], 'so it isn\'t offered');
  assert.throws(() => store.respond(edit.request.id, { decision: 'allow', always: true }), { code: 'nothing_to_remember' });
  store.respond(edit.request.id, { decision: 'deny' });

  hook('PreToolUse', { ...bash, tool_use_id: 't2' });
  const mixed = hook('PermissionRequest', { ...bash, permission_suggestions: [...widening, ...suggestions] });
  store.respond(mixed.request.id, { decision: 'allow', always: true });
  assert.deepEqual((await mixed.decision).hookSpecificOutput.decision.updatedPermissions, suggestions);
});

test('allowing once remembers nothing', async () => {
  const { store, hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', { ...bash, permission_suggestions: suggestions });
  store.respond(held.request.id, { decision: 'allow' });
  assert.deepEqual((await held.decision).hookSpecificOutput.decision, { behavior: 'allow' });
});

test('always allow is refused when there is no rule, and the request stays open', () => {
  const { store, hook } = setup();
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  const held = hook('PermissionRequest', bash);
  assert.throws(() => store.respond(held.request.id, { decision: 'allow', always: true }), { code: 'nothing_to_remember' });
  assert.equal(store.pendingFor(store.get('a')).length, 1);
});

test('a plan offers no remembered rule, whatever Claude Code suggested', () => {
  const { hook } = setup();
  const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: '# p' } };
  hook('PreToolUse', { ...plan, tool_use_id: 't1' });
  assert.equal(hook('PermissionRequest', { ...plan, permission_suggestions: suggestions }).request.permissionSuggestions, undefined);
});

const taskEvents = events => events.filter(e => e.kind === 'background.task').map(e => e.task);

function launchShell(hook) {
  const input = { command: 'sleep 5', description: 'Wait', run_in_background: true };
  hook('PreToolUse', { tool_name: 'Bash', tool_input: input, tool_use_id: 't1' });
  hook('PostToolUse', { tool_name: 'Bash', tool_input: input, tool_use_id: 't1', tool_response: { backgroundTaskId: 'b1' } });
}

const finishedShell = '<task-notification>\n<task-id>b1</task-id>\n<output-file>/t/b1.output</output-file>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>';

test('a background command is followed from launch to finish', () => {
  const { store, hook, events } = setup();
  launchShell(hook);
  const launched = taskEvents(events)[0];
  assert.deepEqual(
    [launched.id, launched.type, launched.status, launched.toolUseId, launched.description, launched.command],
    ['b1', 'shell', 'running', 't1', 'Wait', 'sleep 5'],
  );
  assert.equal(launched.hasOutput, false);
  hook('UserPromptSubmit', { prompt: finishedShell });
  const finished = taskEvents(events).at(-1);
  assert.deepEqual([finished.status, finished.summary, finished.hasOutput], ['completed', 'Done', true]);
  assert.ok(finished.finishedAt);
  assert.equal(finished.description, 'Wait', 'what was known at launch stays');
  const notified = events.find(e => e.kind === 'task.notification');
  assert.deepEqual([notified.taskId, notified.status], ['b1', 'completed']);
  assert.equal(store.sessions()[0].tasks[0].status, 'completed', 'a snapshot lists it');
});

test('a background agent is followed, and its result is its output', () => {
  const { store, hook, events } = setup();
  const input = { description: 'Look', subagent_type: 'Explore' };
  hook('PreToolUse', { tool_name: 'Agent', tool_input: input, tool_use_id: 't1' });
  hook('PostToolUse', {
    tool_name: 'Agent', tool_input: input, tool_use_id: 't1',
    tool_response: { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'Look', outputFile: '/t/a1.output' },
  });
  const launched = taskEvents(events)[0];
  assert.deepEqual([launched.id, launched.type, launched.agentType], ['a1', 'subagent', 'Explore']);
  assert.equal(launched.hasOutput, false, 'its output file is a raw transcript');
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<result>All good</result>\n<usage><subagent_tokens>10</subagent_tokens><tool_uses>2</tool_uses></usage>\n</task-notification>' });
  const finished = taskEvents(events).at(-1);
  assert.deepEqual([finished.tokens, finished.toolUses, finished.hasOutput], [10, 2, true]);
  assert.equal(finished.result, undefined, 'a result can be long, so it stays out of the event');
  assert.equal(store.task('a', 'a1').result, 'All good');
});

test('stop lists running tasks, and adds what only it knows', () => {
  const { hook, events } = setup();
  hook('Stop', { background_tasks: [{ id: 'w1', type: 'workflow', status: 'running', description: 'Review', name: 'review-changes' }] });
  const end = events.find(e => e.kind === 'turn.end');
  assert.equal(end.backgroundTasks, 1);
  assert.deepEqual(end.tasks.map(t => [t.id, t.type, t.name]), [['w1', 'workflow', 'review-changes']]);
});

const stopTask = (hook, input, { fails = false } = {}) => {
  hook('PreToolUse', { tool_name: 'TaskStop', tool_input: input, tool_use_id: 'stop' });
  hook(fails ? 'PostToolUseFailure' : 'PostToolUse', { tool_name: 'TaskStop', tool_input: input, tool_use_id: 'stop', tool_response: {}, error: 'no' });
};

test('a task Claude stops is over, though no notification will say so', () => {
  const { store, hook, events } = setup();
  launchShell(hook);
  stopTask(hook, { task_id: 'b1' });
  const task = store.task('a', 'b1');
  assert.equal(task.status, 'killed');
  assert.ok(task.finishedAt);
  assert.equal(taskEvents(events).at(-1).status, 'killed');
  hook('Stop', { background_tasks: [] });
  assert.deepEqual(events.findLast(e => e.kind === 'turn.end').tasks, []);
});

test('the older tool that stopped a shell counts too', () => {
  const { store, hook } = setup();
  launchShell(hook);
  hook('PreToolUse', { tool_name: 'KillShell', tool_input: { shell_id: 'b1' }, tool_use_id: 'kill' });
  hook('PostToolUse', { tool_name: 'KillShell', tool_input: { shell_id: 'b1' }, tool_use_id: 'kill', tool_response: {} });
  assert.equal(store.task('a', 'b1').status, 'killed');
});

test('a stop that failed leaves the task running', () => {
  const { store, hook } = setup();
  launchShell(hook);
  stopTask(hook, { task_id: 'b1' }, { fails: true });
  assert.equal(store.task('a', 'b1').status, 'running');
});

test('stopping a task that already finished, or one never seen, changes nothing', () => {
  const { store, hook, events } = setup();
  launchShell(hook);
  hook('UserPromptSubmit', { prompt: finishedShell });
  const before = taskEvents(events).length;
  stopTask(hook, { task_id: 'b1' });
  stopTask(hook, { task_id: 'nope' });
  assert.equal(store.task('a', 'b1').status, 'completed');
  assert.equal(taskEvents(events).length, before);
  assert.throws(() => store.task('a', 'nope'), { code: 'unknown_task' });
});

test('a session that ends takes its running tasks with it', () => {
  const { store, hook } = setup();
  launchShell(hook);
  hook('Stop', { background_tasks: [{ id: 'w1', type: 'workflow', status: 'running' }] });
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>old</task-id>\n<status>completed</status>\n</task-notification>' });
  hook('SessionEnd', { reason: 'other' });
  assert.deepEqual(['b1', 'w1', 'old'].map(id => store.task('a', id).status), ['stopped', 'stopped', 'completed']);
});

test('a finished task is not listed as running at the next stop', () => {
  const { hook, events } = setup();
  launchShell(hook);
  hook('UserPromptSubmit', { prompt: finishedShell });
  hook('Stop', { background_tasks: [] });
  assert.deepEqual(events.find(e => e.kind === 'turn.end').tasks, []);
});

test('nothing is reported when a task has not changed', () => {
  const { hook, events } = setup();
  hook('Stop', { background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] });
  hook('Stop', { background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] });
  assert.equal(taskEvents(events).length, 1);
});

test('a launch read from the transcript after the finish does not reopen the task', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: finishedShell });
  store.handleTranscriptRecord('a', {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: b1. Output is being written to: /t/b1.output. Keep going.' }] },
  });
  assert.equal(store.task('a', 'b1').status, 'completed');
});

test('a running command\'s output file comes from its tool result', () => {
  const { store, hook } = setup();
  launchShell(hook);
  store.handleTranscriptRecord('a', {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: b1. Output is being written to: /t/b1.output. Keep going.' }] },
  });
  assert.equal(store.task('a', 'b1').outputFile, '/t/b1.output');
});

test('an agent that is sent more work runs again', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>' });
  hook('Stop', { background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] });
  assert.equal(store.task('a', 'a1').status, 'running');
  assert.equal(store.task('a', 'a1').finishedAt, undefined);
});

test('old finished tasks fall off, running ones never do', () => {
  const { store, hook } = setup();
  hook('Stop', { background_tasks: [{ id: 'keep', status: 'running' }] });
  for (let i = 0; i < 150; i++) hook('UserPromptSubmit', { prompt: `<task-notification>\n<task-id>t${i}</task-id>\n<status>completed</status>\n</task-notification>` });
  assert.equal(store.get('a').tasks.size, 100);
  assert.equal(store.task('a', 'keep').status, 'running');
});

test('an unknown task is an error', () => {
  const { store, hook } = setup();
  hook('Stop', {});
  assert.throws(() => store.task('a', 'nope'), { code: 'unknown_task' });
});

test('a subagent\'s calls name the call that started it', () => {
  const { hook, events } = setup({ agentParent: (transcript, agentId) => (agentId === 'a1' ? 'parent' : undefined) });
  hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  hook('PreToolUse', { ...bash, tool_use_id: 't1', agent_id: 'a1' });
  hook('PostToolUse', { ...bash, tool_use_id: 't1', agent_id: 'a1', tool_response: {} });
  assert.equal(events.find(e => e.kind === 'agent.start').parentToolUseId, 'parent');
  assert.equal(events.find(e => e.kind === 'tool.start').parentToolUseId, 'parent');
  assert.equal(events.find(e => e.kind === 'tool.end').parentToolUseId, 'parent');
});

test('a parent that is not on disk yet is looked up again, then remembered', () => {
  let reads = 0;
  const { hook, events } = setup({ agentParent: () => (++reads < 2 ? undefined : 'parent') });
  hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  hook('PreToolUse', { ...bash, tool_use_id: 't1', agent_id: 'a1' });
  hook('PreToolUse', { ...bash, tool_use_id: 't2', agent_id: 'a1' });
  assert.equal(events.find(e => e.kind === 'agent.start').parentToolUseId, undefined);
  assert.deepEqual(events.filter(e => e.kind === 'tool.start').map(e => e.parentToolUseId), ['parent', 'parent']);
  assert.equal(reads, 2);
});

test('the main thread\'s calls have no parent, and read no files', () => {
  let reads = 0;
  const { hook, events } = setup({ agentParent: () => { reads++; return 'x'; } });
  hook('PreToolUse', { ...bash, tool_use_id: 't1' });
  assert.equal(events.find(e => e.kind === 'tool.start').parentToolUseId, undefined);
  assert.equal(reads, 0);
});

const boundary = { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 900, postTokens: 100 } };
const compactEnds = events => events.filter(e => e.kind === 'compact.end');

test('compaction ends once the transcript gives its sizes', () => {
  const { store, hook, events } = setup();
  hook('PostCompact', { trigger: 'manual' });
  assert.equal(compactEnds(events).length, 0, 'the sizes reach the transcript just after this hook');
  store.handleTranscriptRecord('a', boundary);
  const [end] = compactEnds(events);
  assert.deepEqual([end.trigger, end.preTokens, end.postTokens], ['manual', 900, 100]);
});

test('compaction sizes that arrive first are still used', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.handleTranscriptRecord('a', boundary);
  hook('PostCompact', { trigger: 'auto' });
  assert.deepEqual(compactEnds(events).map(e => [e.trigger, e.preTokens]), [['auto', 900]]);
  hook('PostCompact', { trigger: 'auto' });
  assert.equal(compactEnds(events).length, 1, 'they are only used once');
});

test('compaction still ends if the transcript never says', async () => {
  const { hook, events } = setup({ compactWaitMs: 5 });
  hook('PostCompact', { trigger: 'manual' });
  await new Promise(resolve => { setTimeout(resolve, 30); });
  assert.deepEqual(compactEnds(events).map(e => [e.trigger, e.preTokens]), [['manual', undefined]]);
});

test('a second compaction replaces the wait of the first, and its timer', async () => {
  const { store, hook, events } = setup({ compactWaitMs: 5 });
  hook('PostCompact', { trigger: 'manual' });
  hook('PostCompact', { trigger: 'auto' });
  await new Promise(resolve => { setTimeout(resolve, 30); });
  assert.equal(compactEnds(events).length, 1);
  store.handleTranscriptRecord('a', boundary);
  assert.equal(compactEnds(events).length, 1);
});

test('thinking from the transcript reaches clients without changing the status', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.handleTranscriptRecord('a', { type: 'assistant', thinkingDurationMs: 700, message: { content: [{ type: 'thinking', thinking: '' }] } });
  const thinking = events.find(e => e.kind === 'message.thinking');
  assert.deepEqual([thinking.text, thinking.durationMs], ['', 700]);
  assert.equal(store.get('a').status, 'idle');
});

test('a refusal says which message it was about', () => {
  const { store, hook, events } = setup();
  hook('UserPromptSubmit', { prompt: 'do the thing' });
  store.handleTranscriptRecord('a', { type: 'system', subtype: 'model_refusal_no_fallback', uuid: 'r1', originalModel: 'big', apiRefusalCategory: 'bio' });
  const refusal = events.find(e => e.kind === 'model.refusal');
  assert.deepEqual([refusal.id, refusal.model, refusal.category, refusal.prompt], ['r1', 'big', 'bio', 'do the thing']);
});

const LATER = 60_000;
const turnKinds = (store, now) => store.openTurn(store.get('a'), now).map(e => e.kind);

test('a session with no turn going has nothing to replay', () => {
  const { store, hook } = setup();
  hook('SessionStart', { source: 'startup' });
  assert.deepEqual(store.openTurn(store.get('a')), []);
});

test('a running turn is replayed from its prompt', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'one' });
  hook('Stop', { last_assistant_message: 'done' });
  hook('MessageDisplay', { message_id: 'late', delta: 'done', index: 0, final: true });
  hook('UserPromptSubmit', { prompt: 'two' });
  hook('PreToolUse', { tool_use_id: 't', ...bash });
  const turn = store.openTurn(store.get('a'), Date.now() + LATER);
  assert.deepEqual(turn.map(e => e.kind), ['message.user', 'session.status', 'tool.start']);
  assert.equal(turn[0].text, 'two');
});

test('a message sent during a turn stays inside it', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'one' });
  hook('PreToolUse', { tool_use_id: 't', ...bash });
  hook('UserPromptSubmit', { prompt: 'and another thing' });
  store.handleTranscriptRecord('a', { type: 'queue-operation', operation: 'remove', content: 'and another thing' });
  const turn = store.openTurn(store.get('a'));
  assert.equal(turn[0].text, 'one');
  assert.equal(turn.filter(e => e.kind === 'message.user').length, 2);
});

test('a turn waiting for an answer is still open', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'one' });
  hook('PreToolUse', { tool_use_id: 't', ...bash });
  hook('PermissionRequest', bash);
  assert.equal(store.get('a').status, 'waiting');
  assert.ok(turnKinds(store, Date.now() + LATER).includes('request.opened'));
});

test('a turn started by a finished task begins with its notification', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'one' });
  hook('Stop', { last_assistant_message: 'done' });
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>1</task-id>\n<status>completed</status>' });
  hook('PreToolUse', { tool_use_id: 't', ...bash });
  const kinds = turnKinds(store, Date.now() + LATER);
  assert.equal(kinds[0], 'task.notification');
  assert.ok(!kinds.includes('message.user'));
});

test('a turn that has only just ended is replayed whole, until the transcript has caught up', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'zero' });
  hook('Stop', { last_assistant_message: 'old' });
  t.mock.timers.tick(5000);
  hook('UserPromptSubmit', { prompt: 'one' });
  hook('Stop', { last_assistant_message: 'done' });
  hook('MessageDisplay', { message_id: 'late', delta: 'done', index: 0, final: true });
  const turn = store.openTurn(store.get('a'));
  assert.equal(turn[0].text, 'one');
  assert.deepEqual(turn.map(e => e.kind), ['message.user', 'session.status', 'session.status', 'turn.end', 'message.assistant.delta']);
  t.mock.timers.tick(5000);
  assert.deepEqual(store.openTurn(store.get('a')), []);
});

for (const [name, end] of [
  ['interrupted', (store) => store.handleTranscriptRecord('a', { type: 'user', message: { content: '[Request interrupted by user]' } })],
  ['failed', (store, hook) => hook('StopFailure', { error: 'overloaded' })],
  ['ended with its session', (store, hook) => hook('SessionEnd', { reason: 'other' })],
]) {
  test(`a turn that ${name} is over once the transcript has caught up`, t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const { store, hook } = setup();
    hook('UserPromptSubmit', { prompt: 'one' });
    end(store, hook);
    assert.notEqual(store.get('a').status, 'running');
    assert.equal(store.openTurn(store.get('a'))[0].text, 'one');
    t.mock.timers.tick(5000);
    assert.deepEqual(store.openTurn(store.get('a')), []);
  });
}

test('a turn that follows straight on from another brings it along', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'one' });
  t.mock.timers.tick(5000);
  hook('Stop', { last_assistant_message: 'done' });
  t.mock.timers.tick(50);
  hook('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>1</task-id>\n<status>completed</status>' });
  const turn = store.openTurn(store.get('a'));
  assert.equal(turn[0].text, 'one', 'the first turn\'s last words may still be on their way to the file');
  t.mock.timers.tick(5000);
  assert.equal(store.openTurn(store.get('a'))[0].kind, 'task.notification');
});

test('a turn is only ever made of its own session\'s events', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'mine' });
  store.handleHook({ session_id: 'b', cwd: '/x', hook_event_name: 'UserPromptSubmit', prompt: 'theirs' });
  assert.ok(store.openTurn(store.get('a')).every(e => e.sessionId === 'a'));
});

test('a turn that started before the log did is replayed from what is left', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'long' });
  for (let i = 0; i < 2600; i++) {
    hook('PreToolUse', { tool_use_id: `t${i}`, ...bash });
    hook('PostToolUse', { tool_use_id: `t${i}`, ...bash, tool_response: {} });
  }
  assert.deepEqual(store.openTurn(store.get('a')), [], 'nothing left says where it began, so history stands alone');
  hook('UserPromptSubmit', { prompt: 'still going' });
  store.handleTranscriptRecord('a', { type: 'queue-operation', operation: 'remove', content: 'still going' });
  assert.equal(store.openTurn(store.get('a'))[0].text, 'still going');
});

test('a session reports its model and its last words for a list', () => {
  const { store, hook } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-x' });
  hook('UserPromptSubmit', { prompt: 'hi' });
  hook('Stop', { last_assistant_message: 'done' });
  const [view] = store.sessions();
  assert.deepEqual([view.model, view.lastPrompt, view.lastMessage], ['claude-x', 'hi', 'done']);
});

test('a session from before a restart is listed again, idle and with nothing in progress', () => {
  const { store } = setup();
  store.restore([{ id: 'a', cwd: '/w', pane: '%1', transcriptPath: '/t', lastPrompt: 'hi', lastMessage: 'done', lastEventAt: 5 }]);
  const [view] = store.sessions();
  assert.deepEqual([view.id, view.status, view.pane, view.lastPrompt, view.lastMessage], ['a', 'idle', '%1', 'hi', 'done']);
  assert.deepEqual([view.tasks, view.requests], [[], []]);
});

test('a restored session carries on when it is next heard from', () => {
  const { store, hook, kinds } = setup();
  store.restore([{ id: 'a', cwd: '/w', pane: '%1', transcriptPath: '/t' }]);
  hook('UserPromptSubmit', { prompt: 'again' });
  assert.equal(store.get('a').status, 'running');
  assert.equal(store.get('a').pane, '%1', 'its pane is kept, so it can be typed into straight away');
  assert.ok(!kinds().includes('session.discovered'));
});

test('restoring never overwrites a session already heard from', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'new' });
  store.restore([{ id: 'a', cwd: '/old', pane: '%9' }]);
  assert.equal(store.get('a').cwd, '/w');
  assert.equal(store.get('a').status, 'running');
});

test('only sessions a restart could not find again are remembered', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'tmux', cwd: '/w', hook_event_name: 'SessionStart' }, { pane: '%1' });
  store.handleHook({ session_id: 'plain', cwd: '/w', hook_event_name: 'SessionStart' });
  store.handleHook({ session_id: 'gone', cwd: '/w', hook_event_name: 'SessionStart' }, { pane: '%2' });
  store.handleHook({ session_id: 'gone', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.deepEqual(store.registry().map(s => s.id), ['tmux']);
});

test('a model switch reaches clients, and the session remembers it', () => {
  const { store, hook, events } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
  hook('PostModelSwitch', { from_model: 'claude-haiku-5-5', to_model: 'claude-sonnet-5-5', source: 'command' });
  assert.equal(events.find(e => e.kind === 'session.model').model, 'claude-sonnet-5-5');
  assert.equal(store.sessions()[0].model, 'claude-sonnet-5-5');
});

test('a switch with no name leaves the model as it was', () => {
  const { store, hook, kinds } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
  hook('PostModelSwitch', {});
  assert.equal(store.get('a').model, 'claude-haiku-5-5');
  assert.ok(!kinds().includes('session.model'));
});

test('a switch to the model it\'s already on tells nobody', () => {
  const { hook, kinds } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
  hook('PostModelSwitch', { to_model: 'claude-haiku-5-5' });
  assert.ok(!kinds().includes('session.model'));
});

const effortEvents = events => events.filter(e => e.kind === 'session.effort').map(e => e.effort);

test('effort is reported when it changes, and only then', () => {
  const { store, hook, events } = setup();
  hook('Stop', { effort: { level: 'high' } });
  hook('PreToolUse', { ...bash, tool_use_id: 't', effort: { level: 'high' } });
  hook('Stop', { effort: { level: 'low' } });
  assert.deepEqual(effortEvents(events), ['high', 'low']);
  assert.equal(store.sessions()[0].effort, 'low');
});

test('an event with no effort says nothing about it', () => {
  const { store, hook, events } = setup();
  hook('Stop', { effort: { level: 'high' } });
  hook('UserPromptSubmit', { prompt: 'hi' });
  assert.deepEqual(effortEvents(events), ['high']);
  assert.equal(store.get('a').effort, 'high');
});

test('a subagent\'s effort is its own', () => {
  const { store, hook, events } = setup();
  hook('Stop', { effort: { level: 'high' } });
  hook('PreToolUse', { ...bash, tool_use_id: 't', agent_id: 'x', agent_type: 'Explore', effort: { level: 'low' } });
  assert.deepEqual(effortEvents(events), ['high']);
  assert.equal(store.get('a').effort, 'high');
});

test('a switch about to happen gets no answer, so Claude Code does what it would anyway', () => {
  const { hook } = setup();
  hook('SessionStart', {});
  assert.equal(hook('PreModelSwitch', { to_model: 'claude-sonnet-5-5' }), undefined);
});

const replyFrom = model => ({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'hi' }] } });

test('a session that hasn\'t said which model it\'s on is known by its replies', () => {
  const { store, hook, events } = setup();
  hook('SessionStart', { source: 'resume' });
  store.handleTranscriptRecord('a', replyFrom('claude-sonnet-5-5'));
  store.handleTranscriptRecord('a', replyFrom('claude-sonnet-5-5'));
  assert.deepEqual(events.filter(e => e.kind === 'session.model').map(e => e.model), ['claude-sonnet-5-5']);
  assert.equal(store.get('a').model, 'claude-sonnet-5-5');
});

test('a reply that lands after a switch doesn\'t undo it', () => {
  const { store, hook } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
  hook('PostModelSwitch', { to_model: 'claude-sonnet-5-5' });
  store.handleTranscriptRecord('a', replyFrom('claude-haiku-5-5'));
  assert.equal(store.get('a').model, 'claude-sonnet-5-5');
});

test('a resume forgets the old model, which it may not be on any more', () => {
  const { store, hook } = setup();
  hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
  hook('SessionStart', { source: 'resume' });
  assert.equal(store.get('a').model, undefined);
  hook('SessionStart', { source: 'resume', model: 'claude-opus-5-5' });
  assert.equal(store.get('a').model, 'claude-opus-5-5');
});

test('clearing or compacting leaves the model alone, when it says nothing about it', () => {
  for (const source of ['clear', 'compact']) {
    const { store, hook } = setup();
    hook('SessionStart', { source: 'startup', model: 'claude-haiku-5-5' });
    hook('SessionStart', { source });
    assert.equal(store.get('a').model, 'claude-haiku-5-5', source);
  }
});

test('a session that\'s deleted goes, and every client hears', () => {
  const { store, hook, events } = setup();
  hook('SessionStart', {});
  hook('SessionEnd', { reason: 'other' });
  store.forget('a');
  assert.equal(store.find('a'), undefined);
  assert.deepEqual(store.sessions(), []);
  assert.equal(events.at(-1).kind, 'session.deleted');
  assert.equal(events.at(-1).sessionId, 'a');
});

test('a session that\'s over with nothing kept of it is dropped, and every client hears', () => {
  const { store, hook, events } = setup();
  hook('SessionStart', {});
  // One still going isn't dropped, whatever is kept of it.
  assert.equal(store.drop('a'), false);
  assert.equal(store.get('a').status, 'idle');
  hook('SessionEnd', { reason: 'other' });
  assert.deepEqual(store.overSessions().map(s => [s.id, typeof s.endedAt]), [['a', 'number']]);
  assert.equal(store.drop('a'), true);
  assert.deepEqual([store.find('a'), store.sessions(), store.overSessions()], [undefined, [], []]);
  assert.deepEqual([events.at(-1).kind, events.at(-1).sessionId], ['session.deleted', 'a']);
  // There's nothing to drop twice, and nothing is said twice.
  const said = events.length;
  assert.equal(store.drop('a'), false);
  assert.equal(store.drop('never-heard-of'), false);
  assert.equal(events.length, said);
});

test('a dropped session whose terminal is there after all is a session again with its next hook', () => {
  const { store, hook, kinds } = setup();
  hook('SessionStart', {});
  hook('SessionEnd', { reason: 'other' });
  store.drop('a');
  const before = kinds().length;
  hook('UserPromptSubmit', { prompt: 'hi' });
  assert.equal(store.get('a').status, 'running');
  assert.ok(kinds().slice(before).includes('session.discovered'));
  assert.ok(kinds().slice(before).includes('message.user'));
});

test('a session the helper never heard from can be deleted too', () => {
  const { store, events } = setup();
  store.forget('stored');
  assert.deepEqual(events.map(e => [e.kind, e.sessionId]), [['session.deleted', 'stored']]);
});

test('a live session is ended on its way out, with its requests answered', async () => {
  const { store, hook, kinds } = setup();
  hook('UserPromptSubmit', { prompt: 'hi' });
  const held = hook('PermissionRequest', { ...bash });
  store.forget('a');
  assert.deepEqual(kinds().slice(-3), ['session.status', 'session.ended', 'session.deleted']);
  await held.decision;
  assert.deepEqual(store.requests(), []);
});

test('the last hooks of a deleted session don\'t bring it back', () => {
  const { store, hook, kinds } = setup();
  hook('SessionStart', {});
  store.forget('a');
  const before = kinds().length;
  hook('SessionEnd', { reason: 'other' });
  hook('Stop', {});
  assert.equal(store.find('a'), undefined);
  assert.equal(kinds().length, before);
});

const inRex = { pane: 'block:1', rexSession: 'session:1', rexServer: 'unix:///s' };

test('a session in Rex has a pane like any other, so clients can type into it', () => {
  const { store, kinds } = setup();
  store.handleHook({ session_id: 'a', cwd: '/w', hook_event_name: 'SessionStart' }, inRex);
  assert.equal(store.sessions()[0].pane, 'block:1');
  assert.equal(store.sessions()[0].tmuxSocket, null);
  assert.equal(store.get('a').rexSession, 'session:1');
  assert.equal(store.get('a').rexServer, 'unix:///s');
  assert.ok(kinds().includes('session.attached'));
});

test('/clear in a Rex block retires the old session, as it does in a tmux pane', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'old', cwd: '/w', hook_event_name: 'SessionStart' }, inRex);
  store.handleHook({ session_id: 'new', cwd: '/w', hook_event_name: 'SessionStart' }, inRex);
  assert.equal(store.get('old').status, 'ended');
  assert.notEqual(store.get('new').status, 'ended');
});

test('a session that reopens forgets its old block', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'a', cwd: '/w', hook_event_name: 'SessionStart' }, inRex);
  store.handleHook({ session_id: 'a', hook_event_name: 'SessionEnd', reason: 'other' });
  const session = store.reopen('a', { cwd: '/w' });
  assert.deepEqual([session.pane, session.rexSession, session.rexServer], [undefined, undefined, undefined]);
});

test('a session that moves from tmux to Rex takes on the new terminal', () => {
  const { store } = setup();
  store.handleHook({ session_id: 'a', cwd: '/w', hook_event_name: 'SessionStart' }, { pane: '%1', socket: '/t' });
  store.handleHook({ session_id: 'a', cwd: '/w', hook_event_name: 'Stop' }, inRex);
  assert.deepEqual([store.get('a').pane, store.get('a').tmuxSocket, store.get('a').rexSession], ['block:1', undefined, 'session:1']);
});

// A line run with `!` reaches the store only as transcript records.
const CAVEAT_TEXT = '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>';
const shellLine = (command, { uuid, after, at = new Date().toISOString() } = {}) => ({
  type: 'user', uuid, parentUuid: after, timestamp: at, message: { content: `<bash-input>${command}</bash-input>` },
});
const printed = (stdout, stderr = '', at = new Date().toISOString()) => ({
  type: 'user', timestamp: at, message: { content: `<bash-stdout>${stdout}</bash-stdout><bash-stderr>${stderr}</bash-stderr>` },
});

test('a line run with ! from here echoes with its send, prints, and Claude answers it in a turn', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  const s = store.get('a');
  store.expectEcho(s, 'c1', '!pwd');
  const typedAt = '2026-11-08T09:30:41.259Z';
  store.handleTranscriptRecord('a', shellLine('pwd', { uuid: 'i1', after: 'p0', at: typedAt }));
  store.handleTranscriptRecord('a', printed('a&lt;b'));
  const user = events.find(e => e.kind === 'message.user');
  assert.deepEqual([user.text, user.clientId, user.shell, user.at], ['!pwd', 'c1', true, Date.parse(typedAt)]);
  const output = events.find(e => e.kind === 'message.output');
  assert.deepEqual([output.stdout, output.stderr, output.replies, output.clientId], ['a<b', '', true, 'c1']);
  assert.equal(s.status, 'running');
  assert.equal(s.lastPrompt, '!pwd');
  hook('Stop', { last_assistant_message: 'It is a<b.' });
  assert.equal(s.status, 'idle');
});

test('a line run with ! in the terminal echoes with no send', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.handleTranscriptRecord('a', shellLine(' ls'));
  store.handleTranscriptRecord('a', printed('x'));
  const user = events.find(e => e.kind === 'message.user');
  assert.deepEqual([user.text, user.clientId], ['! ls', undefined]);
  assert.equal(events.find(e => e.kind === 'message.output').clientId, undefined);
});

test('a line run with ! that Claude won\'t answer leaves the session idle, and is over once it has printed', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  const s = store.get('a');
  const typed = Date.now();
  store.handleTranscriptRecord('a', { type: 'user', isMeta: true, uuid: 'c', message: { content: CAVEAT_TEXT } });
  store.handleTranscriptRecord('a', shellLine('ls nothere', { uuid: 'i', after: 'c', at: new Date(typed).toISOString() }));
  store.handleTranscriptRecord('a', printed('', 'ls: nothere: No such file or directory', new Date(typed).toISOString()));
  const output = events.find(e => e.kind === 'message.output');
  assert.deepEqual([output.stderr, output.replies], ['ls: nothere: No such file or directory', false]);
  assert.equal(s.status, 'idle');
  assert.ok(!events.some(e => e.kind === 'session.status' && e.status === 'running'));
  assert.deepEqual(store.openTurn(s, typed + 1000).map(e => e.kind), ['message.user', 'message.output']);
  assert.deepEqual(store.openTurn(s, typed + 3000), []);
});

test('only the caveat just before a line says Claude won\'t answer it', () => {
  const { store, hook, events } = setup();
  hook('Stop', {});
  store.handleTranscriptRecord('a', { type: 'user', isMeta: true, uuid: 'c', message: { content: CAVEAT_TEXT } });
  store.handleTranscriptRecord('a', shellLine('pwd', { uuid: 'i', after: 'other' }));
  store.handleTranscriptRecord('a', printed('/w'));
  assert.equal(events.find(e => e.kind === 'message.output').replies, true);
  assert.equal(store.get('a').status, 'running');
});

test('what is queued for Claude and not read yet is listed, with the send each came from', () => {
  const { store, hook } = setup();
  hook('UserPromptSubmit', { prompt: 'first' });
  const s = store.get('a');
  store.expectEcho(s, 'c1', 'second');
  hook('UserPromptSubmit', { prompt: 'second' });
  hook('UserPromptSubmit', { prompt: 'typed in the terminal' });
  assert.deepEqual(store.queuedFor(s), [{ text: 'second', clientId: 'c1' }, { text: 'typed in the terminal' }]);
  assert.deepEqual(store.queuedFor(s), [{ text: 'second', clientId: 'c1' }, { text: 'typed in the terminal' }], 'listing takes nothing away');
  store.handleTranscriptRecord('a', { type: 'queue-operation', operation: 'remove', content: 'second' });
  assert.deepEqual(store.queuedFor(s), [{ text: 'typed in the terminal' }]);
  hook('Stop', {});
  assert.deepEqual(store.queuedFor(s), [], 'what was left starts the next turn');
});

test('a session followed without hooks is one from then on, and says whose it is', () => {
  const { store, events } = setup();
  const session = store.adopt('t1', { agent: 'codex', cwd: '/w', model: 'gpt-6' });
  assert.equal(session.status, 'idle');
  assert.deepEqual({ ...events[0], seq: 0, at: 0 }, { seq: 0, at: 0, sessionId: 't1', kind: 'session.discovered', cwd: '/w', agent: 'codex' });
  assert.equal(store.sessions()[0].agent, 'codex');
  // Adopted again, it's the same one, with what's new of it.
  store.adopt('t1', { model: 'gpt-5' });
  assert.equal(events.length, 1);
  assert.equal(store.get('t1').model, 'gpt-5');
  // It has no terminal, so a restart doesn't look for one.
  assert.deepEqual(store.registry(), []);
  // One from hooks says nothing of an agent.
  store.handleHook({ session_id: 'a', cwd: '/w', hook_event_name: 'SessionStart' });
  assert.equal('agent' in store.sessions().find(view => view.id === 'a'), false);
});

test('what\'s reported of one changes what\'s known of it, and a status is said once', () => {
  const { store, events, kinds } = setup();
  store.adopt('t1', { agent: 'codex', cwd: '/w' });
  store.report('t1', 'session.status', { status: 'running' });
  store.report('t1', 'session.status', { status: 'running' });
  store.report('t1', 'message.user', { text: 'hi' }, { lastPrompt: 'hi' });
  store.report('t1', 'session.model', { model: 'gpt-6' });
  store.report('t1', 'session.model', { model: 'gpt-6' });
  assert.deepEqual(kinds(), ['session.discovered', 'session.status', 'message.user', 'session.model']);
  assert.deepEqual([store.get('t1').status, store.get('t1').lastPrompt, store.get('t1').model], ['running', 'hi', 'gpt-6']);
  store.report('t1', 'session.ended', { reason: 'closed' });
  store.report('t1', 'session.ended', { reason: 'closed' });
  assert.deepEqual(kinds().slice(-2), ['session.status', 'session.ended']);
  assert.equal(events.at(-1).reason, 'closed');
  // One that ended and is adopted again goes on.
  store.adopt('t1');
  assert.equal(store.get('t1').status, 'idle');
  // Nothing is said of a session there isn't.
  store.report('nobody', 'message.user', { text: 'hi' });
  assert.equal(events.at(-1).sessionId, 't1');
});

test('a request something else waits on is answered by what it decides', async () => {
  const { store, events } = setup();
  store.adopt('t1', { agent: 'codex', cwd: '/w' });
  store.report('t1', 'session.status', { status: 'running' });
  const { request, decision } = store.ask('t1', { kind: 'permission', agent: 'codex', toolName: 'commandExecution', input: { command: 'ls' }, options: [] },
    answer => { if (answer.decision !== 'allow') throw new Error('no'); return { result: 'accepted' }; });
  assert.equal(store.get('t1').status, 'waiting');
  assert.deepEqual(Object.keys(request).sort(), ['agent', 'id', 'input', 'kind', 'openedAt', 'options', 'sessionId', 'toolName']);
  assert.deepEqual(events.at(-1).request, request);
  assert.throws(() => store.respond(request.id, { decision: 'deny' }), /no/);
  assert.equal(store.requests().length, 1);
  store.respond(request.id, { decision: 'allow' });
  assert.deepEqual(await decision, { result: 'accepted' });
  assert.equal(store.get('t1').status, 'running');
  assert.deepEqual([events.at(-2).kind, events.at(-2).by], ['request.closed', 'client']);
});

test('one settled somewhere else closes with nothing to say back', async () => {
  const { store, events } = setup();
  store.adopt('t1', { agent: 'codex' });
  const first = store.ask('t1', { kind: 'permission' }, () => ({}));
  const second = store.ask('t1', { kind: 'question' }, () => ({}));
  store.settle(first.request.id, { decision: 'unknown', by: 'terminal' });
  assert.equal(await first.decision, undefined);
  assert.equal(events.at(-1).by, 'terminal');
  store.settleAll('t1', { decision: 'unknown', by: 'turn_end' });
  assert.equal(await second.decision, undefined);
  assert.equal(store.requests().length, 0);
  // Settling what's gone, or a session there isn't, does nothing.
  store.settle(first.request.id, { decision: 'unknown', by: 'terminal' });
  store.settleAll('nobody', { decision: 'unknown', by: 'turn_end' });
});

test('a session keeps where it started and where it has worked, the latest first', () => {
  const store = new SessionStore();
  const at = cwd => store.handleHook({ session_id: 'm', cwd, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't', tool_input: {} });
  for (const cwd of ['/w', '/w', '/w/ios', '/w/helper', '/w/ios', undefined]) at(cwd);
  const session = store.find('m');
  assert.deepEqual([session.cwd, session.startFolder, session.folders], ['/w/ios', '/w', ['/w/ios', '/w/helper', '/w']]);
  for (let number = 0; number < 20; number++) at(`/w/folder-${number}`);
  assert.deepEqual([session.folders.length, session.folders[0], session.startFolder], [12, '/w/folder-19', '/w']);
});

test('a session can be switched to the modes it always has, and to those it has been seen in', () => {
  const store = new SessionStore();
  const events = [];
  store.on('event', event => events.push(event));
  const at = (permission_mode, fields = {}) => store.handleHook({ session_id: 'm', cwd: '/w', permission_mode, hook_event_name: 'UserPromptSubmit', prompt: 'go', ...fields });
  const view = () => store.sessions().find(session => session.id === 'm');
  const modeEvents = () => events.filter(event => event.kind === 'session.mode').map(event => [event.permissionMode, event.permissionModes]);
  at('default');
  assert.deepEqual([view().permissionMode, view().permissionModes], ['default', ['default', 'acceptEdits', 'plan']]);
  // A subagent's own mode isn't one the session has been in.
  at('bypassPermissions', { agent_id: 'sub' });
  at('default');
  assert.deepEqual(view().permissionModes, ['default', 'acceptEdits', 'plan']);
  at('auto');
  at('bypassPermissions');
  assert.deepEqual(view().permissionModes, ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto']);
  assert.deepEqual(modeEvents().at(-1), ['bypassPermissions', ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto']]);

  // Switched from afar, it says so at once, and the modes it passed on the way are ones it has.
  const other = new SessionStore();
  const told = [];
  other.on('event', event => told.push(event));
  other.handleHook({ session_id: 'n', cwd: '/w', permission_mode: 'default', hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  other.noteMode('n', 'plan', ['acceptEdits', 'plan']);
  const session = other.get('n');
  assert.deepEqual([session.permissionMode, session.modeBeforePlan, session.modes], ['plan', 'default', ['default', 'acceptEdits', 'plan']]);
  // The mode a session is first met in comes with the session, and only a change is told of by itself.
  assert.deepEqual(told.filter(event => event.kind === 'session.mode').map(event => event.permissionMode), ['plan']);
  other.noteMode('n', 'default', ['bypassPermissions', 'auto', 'default']);
  assert.deepEqual(other.sessions()[0].permissionModes, ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto']);
  // The same mode again is nothing to say, and a session that isn't known is no one's.
  const before = told.length;
  other.noteMode('n', 'default');
  other.noteMode('nobody', 'plan');
  assert.equal(told.length, before);
});

test('how much has changed in a session\'s repository is kept with it, and told when it changes', () => {
  const store = new SessionStore();
  const told = [];
  store.on('event', event => { if (event.kind === 'session.changes') told.push([event.sessionId, event.files, event.added, event.removed]); });
  store.handleHook({ session_id: 'c', cwd: '/w', permission_mode: 'default', hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  // The key is there from the start, so that a client that joins again drops what it showed before.
  assert.equal(store.sessions()[0].changes, null);
  // Nothing changed, or no repository, is nothing to say of a session that had nothing.
  store.noteChanges('c', { files: 0, added: 0, removed: 0 });
  store.noteChanges('c', undefined);
  assert.deepEqual(told, []);
  store.noteChanges('c', { files: 2, added: 10, removed: 3 });
  assert.deepEqual(store.sessions()[0].changes, { files: 2, added: 10, removed: 3 });
  // The same again is nothing new, and other numbers are.
  store.noteChanges('c', { files: 2, added: 10, removed: 3 });
  store.noteChanges('c', { files: 2, added: 11, removed: 3 });
  // Back to nothing, as after a commit, is told as no files, and kept as none.
  store.noteChanges('c', { files: 0, added: 0, removed: 0 });
  assert.deepEqual(told, [['c', 2, 10, 3], ['c', 2, 11, 3], ['c', 0, 0, 0]]);
  assert.equal(store.sessions()[0].changes, null);
  // A session that isn't known is no one's.
  store.noteChanges('nobody', { files: 1, added: 1, removed: 0 });
  assert.equal(told.length, 3);
});


test('what\'s said of a session as of its last work leaves it where it was, events and all, and an end said again is nothing new', () => {
  const store = new SessionStore();
  const events = [];
  store.on('event', event => events.push(event));
  store.adopt('c1', { agent: 'codex', cwd: '/x' }, { at: 5000 });
  assert.equal(store.get('c1').lastEventAt, 5000);
  assert.equal(store.get('c1').startedAt, 5000);
  store.report('c1', 'session.model', { model: 'gpt-6' }, undefined, { at: 5000 });
  // Never older than what was known of it already.
  store.report('c1', 'session.ended', { reason: 'closed' }, undefined, { at: 4000 });
  assert.equal(store.get('c1').status, 'ended');
  assert.equal(store.get('c1').lastEventAt, 5000);
  assert.ok(events.length >= 3);
  assert.ok(events.every(event => event.at === 5000));
  const told = events.length;
  store.report('c1', 'session.ended', { reason: 'closed' });
  assert.equal(events.length, told);
  assert.equal(store.get('c1').lastEventAt, 5000);
  // Something done in it now is now.
  const before = Date.now();
  store.adopt('c1');
  assert.ok(store.get('c1').lastEventAt >= before);
  assert.ok(events.at(-1).at >= before);
});
