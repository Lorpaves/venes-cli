// A session that's over stays in what the helper lists until the helper starts again, so that a client has
// its last words and can go on with it. One with nothing kept of it on the computer has nothing to go on
// with: a session closed before anything was said in it, which no agent writes down, or one whose
// conversation was deleted since by something other than Venes, as a script that starts an agent in a
// terminal, takes its answer and deletes the conversation does. It was a row in every client's list all
// the same, which opened on an empty page: 162 of the 181 sessions listed on 2026-12-04, three days after
// the helper started, 147 of them Antigravity conversations a script had started in Rex and deleted when
// it had their answers. The user saw them from the phone:
// 「通过电脑端 用代码在rex里启动会话（四种都有），移动端看不到这个会话的内容」.
//
// So the sessions that are over are looked at every so often, and one with nothing kept is dropped: every
// client hears `session.deleted`, and lets go of its row.

import fs from 'node:fs';

// How often the sessions that are over are looked at.
const CHECK_MS = 15_000;
// How long one has to have been over first. An agent can still be writing a conversation down as it quits,
// and whatever deletes one does it once the agent has gone.
const SETTLE_MS = 10_000;

// Whether a file is known not to be there. One that couldn't be looked at isn't known to have gone.
export function isMissing(file) {
  try {
    fs.statSync(file);
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

// Whether nothing is kept of a session that's over. Claude Code keeps a session as its transcript, which a
// hook names, and writes none until something is said. Another agent's session is its agent's to say, and
// one whose agent doesn't say is kept.
export function keepsNothing(session, others = []) {
  if (session.agent) return others.find(other => other?.name === session.agent)?.keepsNothing?.(session) === true;
  return typeof session.transcriptPath === 'string' && isMissing(session.transcriptPath);
}

// Drops every session that has been over a while with nothing kept of it. The ids that went.
export function dropGone(store, others = [], { now = Date.now(), settleMs = SETTLE_MS } = {}) {
  const gone = [];
  for (const session of store.overSessions()) {
    if (now - (session.endedAt ?? 0) < settleMs) continue;
    if (keepsNothing(session, others) && store.drop(session.id)) gone.push(session.id);
  }
  return gone;
}

// Looks every so often, until the function it returns is called.
export function startDroppingGone(store, others = [], { every = CHECK_MS, settleMs = SETTLE_MS } = {}) {
  const timer = setInterval(() => {
    try {
      dropGone(store, others, { settleMs });
    } catch (error) {
      // A look that failed is one look lost, and no reason to stop the helper.
      console.error(`gone sessions: ${error.message}`);
    }
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}
