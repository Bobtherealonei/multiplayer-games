// social/debates.js — one-on-one debates that start from an accepted
// challenge and are decided by the AI judge.
//
//   challengeDebates/{id}
//     format 'async5', id, challengeId, claim, quote, source,
//     supportId, opposeId, challengerId, challengedId, participantIds,
//     status 'active' | 'judging' | 'verdict_pending' | 'finished',
//     messagesPerSide, totalTurns, maxTurnLength,
//     firstId, turnIndex, turnUserId, turnEndsAt (ms), remindAt (ms), remindedTurn,
//     lastMessageAt, votingEndsAt, votesSupport, votesOppose, views,
//     outcome 'verdict' | 'forfeit' | null, result 'support' | 'oppose' | null,
//     winnerId, forfeitById,
//     verdict { totals, scores, summary, keyIssues, feedback, flags, agreeing, model, judgedAt },
//     judge { state, passes, startedAt, failedAt, lastError },
//     rev, recordApplied, startedAt, endedAt
//   challengeDebates/{id}/turns/{00..09}    index, number, userId, side, text, createdAt
//   challengeDebates/{id}/votes/{uid}       side, updatedAt
//   challengeDebates/{id}/audience/{id}     id, userId, text, createdAt
//   challengeDebates/{id}/judgeRuns/{id}    every attempt of the three judge runs, raw
//
// Format: 5 messages each, 10 in all. The debaters alternate one message
// at a time and the challenger goes first, so the person who was challenged
// has the last word. A message is at most `maxTurnLength` characters. After
// the other person's message (or the start) a debater has 24 hours; a
// reminder goes out when 3 are left. Missing the deadline is a forfeit: the
// debate ends, the other debater wins and the judge is not run.
//
// The 10th message moves the debate to 'judging' and the judge
// (social/debateJudge.js) runs here, on the server. A verdict finishes the
// debate, updates both win–loss records once and notifies both debaters.
// Without a valid majority the debate becomes 'verdict_pending' with no
// winner, the admins are alerted, and the judge is tried again later a few
// times. No socket event runs the judge or writes a verdict.
//
// The audience votes for who they think is ahead and may change their vote
// until 24 hours after the last message. The crowd vote never decides the
// winner and never touches a win–loss record.
//
// Deadlines and reminders sit in two Redis sorted sets that each instance
// sweeps; a short lock and a Firestore transaction make a forfeit or a
// reminder happen exactly once. Firestore is the record: `reconcile`
// rebuilds the Redis side from it on start and every few minutes.
//
// Everyone with the debate open sits in the room `debate:{id}`.
//
// Socket events:
//   debateOpen          { debateId }          → { debate, turns, myVote, isDebater } and joins the room
//   debateClose         { debateId }
//   debateSay           { debateId, text }    (the debater whose turn it is)
//   debateVote          { debateId, side }    (anyone but the debaters, until voting locks)
//   debateAudience      { debateId, cursor? } → { messages, next }
//   debateAudienceSend  { debateId, text }
//   profileDebates      { userId, cursor? }   → { items, next }
//   server → room: debateUpdate { debate, turn? }, debateVotes { debateId, support, oppose },
//                  debateAudienceMessage { debateId, message }
//   server → each debater: debateUpdate with `myFeedback` once there is a verdict

const core = require('./core');
const notifications = require('./notifications');
const debateJudge = require('./debateJudge');

const DEBATES = 'challengeDebates';
const FORMAT = 'async5';
const ACTIVE = 'active';
const JUDGING = 'judging';
const PENDING = 'verdict_pending';
const FINISHED = 'finished';

const HOUR = 60 * 60 * 1000;
const MESSAGES_PER_SIDE = 5;
const TOTAL_TURNS = MESSAGES_PER_SIDE * 2;
const TURN_MS = 24 * HOUR;
const REMIND_BEFORE_MS = 3 * HOUR;
const VOTE_OPEN_MS = 24 * HOUR;
// A message that left the phone just before the deadline still counts.
const TURN_GRACE_MS = 2000;

const DEADLINES = 'duel:deadlines';
const REMINDERS = 'duel:reminders';
const SWEEP_MS = 20 * 1000;
const SWEEP_BATCH = 25;
const RECONCILE_MS = 5 * 60 * 1000;
const LOCK_MS = 8000;
const ACTIVE_TTL_S = 12 * 24 * 60 * 60;
const VIEW_ONCE_S = 6 * 60 * 60;
const JUDGE_LOCK_MS = 15 * 60 * 1000;
// When a debate without a verdict is judged again, counted from the last
// failure: three more passes, then it waits for a person.
const RETRY_AFTER_MS = [10 * 60 * 1000, HOUR, 6 * HOUR];
const AUDIENCE_PAGE = 50;
const LIST_PAGE = 20;

const col = () => core.requireDb().collection(DEBATES);
const ref = (id) => col().doc(id);
const turnRef = (id, index) => ref(id).collection('turns').doc(String(index).padStart(2, '0'));
const room = (id) => `debate:${id}`;
const activeKey = (uid) => `duel:active:${uid}`;
const byId = () => core.FieldPath().documentId();
const otherDebater = (d, uid) => (uid === d.supportId ? d.opposeId : d.supportId);
const sideOf = (d, uid) => (uid === d.supportId ? 'support' : uid === d.opposeId ? 'oppose' : null);
const isCurrent = (d) => !!d && d.format === FORMAT;

// Replaceable in tests.
let clock = () => Date.now();
let judgeFn = (input) => debateJudge.judgeDebate(input);

// ── Shapes ─────────────────────────────────────────────────────────────────

// Messages each side has posted. The first debater has sent the odd ones.
function sentBySide(d) {
  const firstSide = d.firstId === d.opposeId ? 'oppose' : 'support';
  const first = Math.ceil(d.turnIndex / 2);
  const second = Math.floor(d.turnIndex / 2);
  return firstSide === 'support' ? { support: first, oppose: second } : { support: second, oppose: first };
}

/**
 * The debate as sent to the app. A debater also gets the judge's note
 * written for them (`myFeedback`); nobody else gets either note. `brief`
 * leaves out the long parts of the verdict, for lists.
 */
async function wire(d, viewerId = null, { brief = false } = {}) {
  const users = await core.getUsers([d.supportId, d.opposeId]);
  const support = users.get(d.supportId);
  const oppose = users.get(d.opposeId);
  const now = clock();
  const base = {
    id: d.id,
    challengeId: d.challengeId || null,
    claim: d.claim,
    quote: d.quote || null,
    source: d.source || null,
    support,
    oppose,
    votesSupport: core.count(d.votesSupport),
    votesOppose: core.count(d.votesOppose),
    views: core.count(d.views),
    startedAt: d.startedAt,
    endedAt: d.endedAt || null,
    serverTime: now
  };

  // A debate from the earlier timed format: shown as over, decided (or
  // tied) by the audience vote it ended with.
  if (!isCurrent(d)) {
    return {
      ...base,
      status: FINISHED,
      outcome: 'legacy',
      rev: 0,
      messagesPerSide: Math.ceil(core.count(d.totalTurns) / 2),
      totalTurns: core.count(d.totalTurns),
      turnIndex: core.count(d.turnIndex),
      sentSupport: 0,
      sentOppose: 0,
      maxTurnLength: d.maxTurnLength || 500,
      turnUserId: null,
      turnEndsAt: null,
      lastMessageAt: null,
      votingEndsAt: null,
      votingOpen: false,
      result: d.result === 'support' || d.result === 'oppose' ? d.result : null,
      winnerId: d.winnerId || null,
      forfeitById: null,
      verdict: null,
      myFeedback: null
    };
  }

  const sent = sentBySide(d);
  const names = { support: support.name, oppose: oppose.name };
  const fill = (text) => debateJudge.fillNames(text, names);
  let verdict = null;
  let myFeedback = null;
  if (d.verdict) {
    verdict = { totals: d.verdict.totals, judgedAt: d.verdict.judgedAt || null };
    if (!brief) {
      verdict.scores = d.verdict.scores;
      verdict.summary = fill(d.verdict.summary);
      verdict.keyIssues = (d.verdict.keyIssues || []).map((k) => ({ issue: fill(k.issue), wonBy: k.wonBy, why: fill(k.why) }));
      const mySide = viewerId ? sideOf(d, viewerId) : null;
      if (mySide && d.verdict.feedback && d.verdict.feedback[mySide]) myFeedback = fill(d.verdict.feedback[mySide]);
    }
  }
  return {
    ...base,
    status: d.status,
    outcome: d.outcome || null,
    rev: core.count(d.rev),
    messagesPerSide: d.messagesPerSide,
    totalTurns: d.totalTurns,
    turnIndex: d.turnIndex,
    sentSupport: sent.support,
    sentOppose: sent.oppose,
    maxTurnLength: d.maxTurnLength,
    turnUserId: d.turnUserId || null,
    turnEndsAt: d.turnEndsAt || null,
    lastMessageAt: d.lastMessageAt || null,
    votingEndsAt: d.votingEndsAt || null,
    votingOpen: !!d.votingEndsAt && now < d.votingEndsAt,
    result: d.result || null,
    winnerId: d.winnerId || null,
    forfeitById: d.forfeitById || null,
    verdict,
    myFeedback
  };
}

const wireTurn = (t) => ({
  index: t.index,
  // Which of this debater's messages it is: 1 to 5.
  number: t.number || Math.floor(t.index / 2) + 1,
  userId: t.userId,
  side: t.side,
  text: t.text || null,
  skipped: t.skipped === true,
  createdAt: t.createdAt
});

async function load(debateId) {
  const snap = await ref(debateId).get();
  if (!snap.exists) throw core.clientError('not_found');
  return snap.data();
}

/** The debate `uid` is in right now (still exchanging messages), if any. */
async function activeDebate(uid) {
  const debateId = await core.redis.get(activeKey(uid));
  if (!debateId) return null;
  const snap = await ref(debateId).get();
  const d = snap.exists ? snap.data() : null;
  if (isCurrent(d) && d.status === ACTIVE && d.participantIds.includes(uid)) return d;
  // Left over from a debate that has since moved on.
  if ((await core.redis.get(activeKey(uid))) === debateId) await core.redis.del(activeKey(uid));
  return null;
}

const activeDebateId = async (uid) => {
  const d = await activeDebate(uid);
  return d ? d.id : null;
};

/** What a profile shows while its owner is in a debate. */
async function activeSummary(uid) {
  const d = await activeDebate(uid);
  if (!d) return null;
  const users = await core.getUsers([d.supportId, d.opposeId]);
  return {
    id: d.id,
    claim: d.claim,
    turnUserId: d.turnUserId,
    turnUser: users.get(d.turnUserId) || null,
    turnEndsAt: d.turnEndsAt,
    support: users.get(d.supportId),
    oppose: users.get(d.opposeId),
    serverTime: clock()
  };
}

// ── Starting and ending ────────────────────────────────────────────────────

/** Starts the debate for an accepted challenge. `firstId` posts first. */
async function create(challenge, { supportId, opposeId, firstId }) {
  const cfg = (await core.loadSocialConfig()).debate;
  const now = clock();
  const turnEndsAt = now + TURN_MS;
  const debate = {
    format: FORMAT,
    id: core.newId(now),
    challengeId: challenge.id,
    claim: challenge.claim,
    quote: challenge.quote || null,
    source: challenge.source || null,
    supportId,
    opposeId,
    challengerId: challenge.fromId,
    challengedId: challenge.toId,
    participantIds: [supportId, opposeId],
    status: ACTIVE,
    messagesPerSide: MESSAGES_PER_SIDE,
    totalTurns: TOTAL_TURNS,
    maxTurnLength: cfg.maxTurnLength,
    firstId,
    turnIndex: 0,
    turnUserId: firstId,
    turnEndsAt,
    remindAt: turnEndsAt - REMIND_BEFORE_MS,
    remindedTurn: -1,
    lastMessageAt: null,
    votingEndsAt: now + VOTE_OPEN_MS,
    votesSupport: 0,
    votesOppose: 0,
    views: 0,
    outcome: null,
    result: null,
    winnerId: null,
    forfeitById: null,
    verdict: null,
    judge: null,
    rev: 0,
    recordApplied: false,
    startedAt: now,
    endedAt: null
  };
  // One debate at a time per person: both seats are claimed before it
  // starts, so two requests accepted at the same moment can't both go
  // through.
  const claimed = [];
  try {
    for (const uid of debate.participantIds) {
      if (!(await core.redis.set(activeKey(uid), debate.id, 'EX', ACTIVE_TTL_S, 'NX'))) {
        // The seat may be held by a debate that is already over.
        if (await activeDebate(uid)) throw core.clientError(uid === challenge.toId ? 'busy' : 'challenger_busy');
        if (!(await core.redis.set(activeKey(uid), debate.id, 'EX', ACTIVE_TTL_S, 'NX'))) {
          throw core.clientError(uid === challenge.toId ? 'busy' : 'challenger_busy');
        }
      }
      claimed.push(uid);
    }
    await ref(debate.id).create(debate);
    await schedule(debate);
  } catch (err) {
    await Promise.all(claimed.map((uid) => core.redis.del(activeKey(uid)))).catch(() => {});
    throw err;
  }
  return debate;
}

// Puts the debate's deadline and reminder where the sweep will find them.
async function schedule(d) {
  if (d.status !== ACTIVE) {
    await Promise.all([core.redis.zrem(DEADLINES, d.id), core.redis.zrem(REMINDERS, d.id)]);
    return;
  }
  await core.redis.zadd(DEADLINES, d.turnEndsAt, d.id);
  if (d.remindedTurn !== d.turnIndex) await core.redis.zadd(REMINDERS, d.remindAt, d.id);
  else await core.redis.zrem(REMINDERS, d.id);
}

// Frees both debaters once the exchange is over.
async function release(d) {
  await Promise.all([core.redis.zrem(DEADLINES, d.id), core.redis.zrem(REMINDERS, d.id)]);
  for (const uid of d.participantIds) {
    if ((await core.redis.get(activeKey(uid))) === d.id) await core.redis.del(activeKey(uid));
  }
}

// Adds the result to both debaters' win–loss records, once.
async function applyRecord(debateId) {
  const db = core.requireDb();
  const uids = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref(debateId));
    const d = snap.exists ? snap.data() : null;
    if (!isCurrent(d) || d.status !== FINISHED || !d.winnerId || d.recordApplied) return [];
    const one = core.FieldValue().increment(1);
    for (const uid of [d.supportId, d.opposeId]) {
      const field = uid === d.winnerId ? 'debateWins' : 'debateLosses';
      tx.set(db.collection('users').doc(uid), { [field]: one }, { merge: true });
      tx.set(db.collection('publicProfiles').doc(uid), { [field]: one }, { merge: true });
    }
    tx.update(ref(debateId), { recordApplied: true });
    return [d.supportId, d.opposeId];
  });
  uids.forEach(core.forgetUser);
}

// Tells the room, and each debater separately once there is a verdict (the
// room's copy carries nobody's private note).
async function emitUpdate(io, d, turn = null) {
  const payload = { debate: await wire(d), turn: turn ? wireTurn(turn) : null };
  if (!io) return payload;
  io.to(room(d.id)).emit('debateUpdate', payload);
  if (d.verdict) {
    for (const uid of d.participantIds) {
      io.to(core.userRoom(uid)).emit('debateUpdate', { debate: await wire(d, uid), turn: null });
    }
  }
  return payload;
}

const challengeChanged = (io, d) => require('./challenges').debateChanged(io, d);

// Everything that follows the end of a debate, by verdict or by forfeit.
async function finish(io, d) {
  await release(d);
  await applyRecord(d.id);
  await emitUpdate(io, d);

  const users = await core.getUsers([d.supportId, d.opposeId]);
  const loserId = otherDebater(d, d.winnerId);
  for (const uid of d.participantIds) {
    const won = uid === d.winnerId;
    let text;
    if (d.outcome === 'forfeit') {
      text = won
        ? `${users.get(loserId).name} didn't reply within 24 hours. You win by forfeit.`
        : 'You missed the 24-hour deadline, so the debate was forfeited.';
    } else {
      const totals = d.verdict.totals;
      const score = `${totals[sideOf(d, d.winnerId)]}–${totals[sideOf(d, loserId)]}`;
      text = won ? `The judge decided for you, ${score}.` : `The judge decided for ${users.get(d.winnerId).name}, ${score}.`;
    }
    notifications.notify(io, uid, {
      type: 'debate_result',
      actorId: otherDebater(d, uid),
      key: d.id,
      debateId: d.id,
      text
    });
  }
  await challengeChanged(io, d);
}

// ── Turns ──────────────────────────────────────────────────────────────────

/** Posts `userId`'s message for the current turn. */
async function say(io, debateId, userId, text) {
  const db = core.requireDb();
  const { debate, turn } = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref(debateId));
    const d = snap.exists ? snap.data() : null;
    if (!d) throw core.clientError('not_found');
    if (!d.participantIds.includes(userId)) throw core.clientError('not_allowed');
    if (!isCurrent(d) || d.status !== ACTIVE) throw core.clientError('debate_over');
    if (d.turnUserId !== userId) throw core.clientError('not_your_turn');
    const now = clock();
    if (now > d.turnEndsAt + TURN_GRACE_MS) throw core.clientError('turn_expired');

    const posted = {
      index: d.turnIndex,
      number: Math.floor(d.turnIndex / 2) + 1,
      userId,
      side: sideOf(d, userId),
      text,
      skipped: false,
      createdAt: now
    };
    const turnIndex = d.turnIndex + 1;
    const patch = { turnIndex, lastMessageAt: now, votingEndsAt: now + VOTE_OPEN_MS, rev: core.count(d.rev) + 1 };
    if (turnIndex >= d.totalTurns) {
      Object.assign(patch, {
        status: JUDGING,
        turnUserId: null,
        turnEndsAt: null,
        remindAt: null,
        judge: { state: 'running', passes: 0, startedAt: now, failedAt: null, lastError: null }
      });
    } else {
      Object.assign(patch, {
        turnUserId: otherDebater(d, userId),
        turnEndsAt: now + TURN_MS,
        remindAt: now + TURN_MS - REMIND_BEFORE_MS
      });
    }
    // The turn's document id is its index: a second message for the same
    // turn cannot be created.
    tx.create(turnRef(debateId, d.turnIndex), posted);
    tx.update(ref(debateId), patch);
    return { debate: { ...d, ...patch }, turn: posted };
  });

  if (debate.status === JUDGING) await release(debate);
  else await schedule(debate);
  const payload = await emitUpdate(io, debate, turn);

  if (debate.status === JUDGING) {
    await challengeChanged(io, debate);
    startVerdict(io, debate.id);
  } else {
    // The public debate card says whose turn it is.
    await challengeChanged(io, debate);
    notifications.notify(io, debate.turnUserId, {
      type: 'debate_turn',
      actorId: userId,
      key: debate.id,
      debateId: debate.id,
      text: core.clip(debate.claim, 140)
    });
  }
  return payload;
}

// Ends the debate if the debater on the clock is out of time. Returns the
// finished debate, or null if nothing was due.
async function forfeitIfDue(io, debateId) {
  const db = core.requireDb();
  const debate = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref(debateId));
    const d = snap.exists ? snap.data() : null;
    if (!isCurrent(d) || d.status !== ACTIVE) return null;
    const now = clock();
    if (now < d.turnEndsAt + TURN_GRACE_MS) return null;
    const winnerId = otherDebater(d, d.turnUserId);
    const patch = {
      status: FINISHED,
      outcome: 'forfeit',
      forfeitById: d.turnUserId,
      winnerId,
      result: sideOf(d, winnerId),
      turnUserId: null,
      turnEndsAt: null,
      remindAt: null,
      endedAt: now,
      rev: core.count(d.rev) + 1
    };
    tx.update(ref(debateId), patch);
    return { ...d, ...patch };
  });
  if (debate) await finish(io, debate);
  return debate;
}

// Settles one debate's clock: a forfeit if its deadline has passed,
// otherwise the deadline goes back where Firestore says it is. Safe to call
// from anywhere, any number of times.
async function settleClock(io, debateId) {
  const lockKey = `duel:lock:${debateId}`;
  if (!(await core.redis.set(lockKey, '1', 'PX', LOCK_MS, 'NX'))) return;
  try {
    if (await forfeitIfDue(io, debateId)) return;
    const snap = await ref(debateId).get();
    const d = snap.exists ? snap.data() : null;
    if (isCurrent(d)) {
      await schedule(d);
      // Finished, but the instance went down before the bookkeeping.
      if (d.status === FINISHED && d.winnerId && !d.recordApplied) await finish(io, d);
    } else {
      await Promise.all([core.redis.zrem(DEADLINES, debateId), core.redis.zrem(REMINDERS, debateId)]);
    }
  } catch (err) {
    console.error('[debates] settleClock failed:', err.message);
  } finally {
    await core.redis.del(lockKey);
  }
}

// "3 hours left": once per turn, to the debater on the clock.
async function remind(io, debateId) {
  const db = core.requireDb();
  try {
    const debate = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref(debateId));
      const d = snap.exists ? snap.data() : null;
      if (!isCurrent(d) || d.status !== ACTIVE || d.remindedTurn === d.turnIndex) return null;
      const now = clock();
      if (now < d.remindAt || now >= d.turnEndsAt) return null;
      tx.update(ref(debateId), { remindedTurn: d.turnIndex });
      return { ...d, remindedTurn: d.turnIndex };
    });
    if (debate) {
      const hours = Math.max(1, Math.round((debate.turnEndsAt - clock()) / HOUR));
      notifications.notify(io, debate.turnUserId, {
        type: 'debate_reminder',
        actorId: otherDebater(debate, debate.turnUserId),
        key: debate.id,
        debateId: debate.id,
        text: `${hours} ${hours === 1 ? 'hour' : 'hours'} left to reply, or you forfeit.`
      });
    }
    const snap = await ref(debateId).get();
    const d = snap.exists ? snap.data() : null;
    if (isCurrent(d)) await schedule(d);
    else await core.redis.zrem(REMINDERS, debateId);
  } catch (err) {
    console.error('[debates] remind failed:', err.message);
  }
}

/** One pass over what is due: forfeits, then reminders. */
async function sweep(io) {
  const now = clock();
  const due = await core.redis.zrangebyscore(DEADLINES, 0, now - TURN_GRACE_MS, 'LIMIT', 0, SWEEP_BATCH);
  await Promise.all(due.map((id) => settleClock(io, id)));
  const reminders = await core.redis.zrangebyscore(REMINDERS, 0, now, 'LIMIT', 0, SWEEP_BATCH);
  await Promise.all(reminders.map((id) => remind(io, id)));
}

// ── The verdict ────────────────────────────────────────────────────────────

const inflight = new Set();

// Runs the judge in the background; the message that triggered it has
// already been answered.
function startVerdict(io, debateId) {
  const task = runVerdict(io, debateId)
    .catch((err) => console.error('[debates] verdict failed:', (err && err.stack) || err))
    .finally(() => inflight.delete(task));
  inflight.add(task);
  return task;
}

let adminIdsOverride = null;

async function adminIds() {
  if (adminIdsOverride) return adminIdsOverride();
  const db = core.requireDb();
  const ids = new Set();
  try {
    (await db.collection('admins').select().get()).docs.forEach((doc) => ids.add(doc.id));
  } catch (err) {
    console.warn('[debates] could not list admins:', err.message);
  }
  for (const email of core.PERMANENT_ADMIN_EMAILS) {
    try {
      ids.add((await core.getAuth().getUserByEmail(email)).uid);
    } catch (_) {
      // No such account.
    }
  }
  return [...ids];
}

// The debate could not be judged: tell the admins in the app and put it in
// the moderation queue on the admin website.
async function alertAdmins(io, d, reason) {
  console.error(`[debates] VERDICT PENDING for debate ${d.id}: ${reason}`);
  try {
    const users = await core.getUsers([d.supportId, d.opposeId]);
    const who = `${users.get(d.supportId).name} vs ${users.get(d.opposeId).name}`;
    await core
      .requireDb()
      .collection('socialReports')
      .doc(`judge_pending_${d.id}`)
      .set({
        id: `judge_pending_${d.id}`,
        reporterId: 'ai_judge',
        reporterName: 'AI judge',
        targetType: 'debate_verdict',
        contentType: '1-on-1 debate without a verdict',
        targetId: d.id,
        targetUserId: null,
        targetUserName: who,
        text: core.clip(d.claim, 2000),
        reason: 'The judge could not reach a valid decision',
        details: core.clip(String(reason || ''), 500),
        context: { debateId: d.id },
        roomId: d.id,
        status: 'open',
        createdAt: core.FieldValue().serverTimestamp()
      });
    for (const uid of await adminIds()) {
      notifications.notify(io, uid, {
        type: 'admin_alert',
        actorId: null,
        key: `verdict_${d.id}`,
        debateId: d.id,
        text: `Verdict pending: ${who}. The judge could not reach a valid decision (${core.clip(String(reason || ''), 120)}).`
      });
    }
  } catch (err) {
    console.error('[debates] alertAdmins failed:', err.message);
  }
}

// A run flagged a debater for abuse: one report per debater per debate.
async function reportAbuse(d, turns, result) {
  if (!result.abuse || !result.abuse.length) return;
  const users = await core.getUsers([d.supportId, d.opposeId]);
  const flaggedRuns = (side) =>
    result.runs.filter((run) => run.attempts.some((a) => Array.isArray(a.abuse) && a.abuse.includes(side))).map((run) => run.index + 1);
  for (const side of result.abuse) {
    const uid = side === 'support' ? d.supportId : d.opposeId;
    const id = `judge_abuse_${d.id}_${uid}`;
    const text = turns
      .filter((t) => t.userId === uid && t.text)
      .map((t) => `[${t.index + 1}] ${t.text}`)
      .join('\n');
    await core
      .requireDb()
      .collection('socialReports')
      .doc(id)
      .set({
        id,
        reporterId: 'ai_judge',
        reporterName: 'AI judge',
        targetType: 'debate_abuse',
        contentType: '1-on-1 debate messages',
        targetId: d.id,
        targetUserId: uid,
        targetUserName: users.get(uid).missing ? '' : users.get(uid).name,
        text: core.clip(text, 2000),
        reason: 'Abuse flagged by the AI judge',
        details: `Flagged in judge run ${flaggedRuns(side).join(', ')} of ${debateJudge.RUNS}. Their messages in the debate are quoted above.`,
        context: { debateId: d.id },
        roomId: d.id,
        status: 'open',
        createdAt: core.FieldValue().serverTimestamp()
      });
  }
}

// Keeps everything the three runs returned, attempt by attempt.
async function saveRuns(debateId, pass, result) {
  const batch = core.requireDb().batch();
  for (const run of result.runs) {
    batch.set(ref(debateId).collection('judgeRuns').doc(`pass${pass}-run${run.index + 1}`), {
      pass,
      run: run.index + 1,
      assignment: run.assignment,
      valid: run.valid,
      winner: run.winner || null,
      model: run.model || result.model || null,
      attempts: run.attempts.map((a) => ({
        raw: a.raw || null,
        error: a.error || null,
        ms: a.ms || 0,
        usage: a.usage || null
      })),
      createdAt: Date.now()
    });
  }
  await batch.commit();
}

/**
 * Judges a debate that is waiting for it, saves the verdict (or marks the
 * debate as having none), and does everything that follows. One instance
 * at a time per debate.
 */
async function runVerdict(io, debateId) {
  const lockKey = `duel:judge:${debateId}`;
  if (!(await core.redis.set(lockKey, '1', 'PX', JUDGE_LOCK_MS, 'NX'))) return null;
  try {
    const d = await load(debateId);
    if (!isCurrent(d) || d.status !== JUDGING) return null;
    const turnSnap = await ref(debateId).collection('turns').orderBy(byId(), 'asc').get();
    const turns = turnSnap.docs.map((doc) => doc.data());
    const users = await core.getUsers([d.supportId, d.opposeId]);
    const person = (uid) => {
      const user = users.get(uid);
      return user && !user.missing ? { name: user.name, handle: user.handle } : null;
    };
    const pass = core.count(d.judge && d.judge.passes) + 1;

    let result;
    try {
      if (turns.length !== d.totalTurns) throw new Error(`expected ${d.totalTurns} messages, found ${turns.length}`);
      result = await judgeFn({
        claim: d.claim,
        messages: turns.map((t) => ({ side: t.side, text: t.text || '' })),
        people: { support: person(d.supportId), oppose: person(d.opposeId) }
      });
    } catch (err) {
      result = { status: 'pending', reason: `judge failed: ${String((err && err.message) || err).slice(0, 200)}`, runs: [], abuse: [] };
    }

    await saveRuns(debateId, pass, result).catch((err) => console.error('[debates] saveRuns failed:', err.message));
    await reportAbuse(d, turns, result).catch((err) => console.error('[debates] reportAbuse failed:', err.message));

    const db = core.requireDb();
    const now = clock();
    const decided = result.status === 'decided';
    const debate = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref(debateId));
      const current = snap.exists ? snap.data() : null;
      if (!isCurrent(current) || current.status !== JUDGING) return null;
      const patch = decided
        ? {
            status: FINISHED,
            outcome: 'verdict',
            result: result.winner,
            winnerId: result.winner === 'support' ? current.supportId : current.opposeId,
            verdict: {
              totals: result.totals,
              scores: result.scores,
              summary: result.summary,
              keyIssues: result.keyIssues,
              feedback: result.feedback,
              flags: result.flags,
              agreeing: result.agreeing,
              model: result.model || null,
              judgedAt: now
            },
            judge: { ...(current.judge || {}), state: 'done', passes: pass, lastError: null },
            endedAt: now,
            rev: core.count(current.rev) + 1
          }
        : {
            status: PENDING,
            judge: { ...(current.judge || {}), state: 'failed', passes: pass, failedAt: now, lastError: String(result.reason || 'no valid majority') },
            rev: core.count(current.rev) + 1
          };
      tx.update(ref(debateId), patch);
      return { ...current, ...patch };
    });
    if (!debate) return null;

    if (decided) {
      await finish(io, debate);
      // A later pass got the verdict the first could not: close the entry
      // that asked an admin to look ('checked' is what the admin website
      // sets when a person has dealt with a report).
      if (pass > 1) {
        await core
          .requireDb()
          .collection('socialReports')
          .doc(`judge_pending_${debateId}`)
          .update({ status: 'checked', checkedNote: `The judge reached a verdict on pass ${pass}.` })
          .catch(() => {});
      }
    } else {
      await emitUpdate(io, debate);
      await challengeChanged(io, debate);
      if (pass === 1) await alertAdmins(io, debate, result.reason);
      else console.error(`[debates] debate ${debateId} still has no verdict after pass ${pass}: ${result.reason}`);
    }
    return debate;
  } finally {
    await core.redis.del(lockKey);
  }
}

/**
 * Puts a debate without a verdict back in front of the judge. Used by the
 * later automatic passes and by scripts/rejudge-debate.js; no socket event
 * reaches it.
 */
async function rejudge(io, debateId) {
  const db = core.requireDb();
  const debate = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref(debateId));
    const d = snap.exists ? snap.data() : null;
    if (!isCurrent(d) || d.status !== PENDING) return null;
    const patch = { status: JUDGING, judge: { ...(d.judge || {}), state: 'running', startedAt: clock() }, rev: core.count(d.rev) + 1 };
    tx.update(ref(debateId), patch);
    return { ...d, ...patch };
  });
  if (!debate) return null;
  await emitUpdate(io, debate);
  await challengeChanged(io, debate);
  return runVerdict(io, debateId);
}

/**
 * Brings the Redis side back in line with Firestore: deadlines, reminders
 * and "in a debate" markers for active debates; the judge for debates that
 * were waiting for it when an instance went down; another pass for debates
 * without a verdict, when one is due. `only` limits it to some debates
 * (tests use it to stay away from everyone else's).
 */
async function reconcile(io, { only = null } = {}) {
  const snap = await col().where('status', 'in', [ACTIVE, JUDGING, PENDING]).get();
  const now = clock();
  for (const doc of snap.docs) {
    const d = doc.data();
    if (!isCurrent(d) || (only && !only.includes(d.id))) continue;
    try {
      if (d.status === ACTIVE) {
        await schedule(d);
        for (const uid of d.participantIds) await core.redis.set(activeKey(uid), d.id, 'EX', ACTIVE_TTL_S, 'NX');
      } else if (d.status === JUDGING) {
        startVerdict(io, d.id);
      } else {
        const passes = core.count(d.judge && d.judge.passes);
        const wait = RETRY_AFTER_MS[passes - 1];
        const failedAt = (d.judge && d.judge.failedAt) || 0;
        if (wait !== undefined && now >= failedAt + wait) {
          const task = rejudge(io, d.id)
            .catch((err) => console.error('[debates] rejudge failed:', err.message))
            .finally(() => inflight.delete(task));
          inflight.add(task);
        }
      }
    } catch (err) {
      console.error(`[debates] reconcile ${d.id} failed:`, err.message);
    }
  }
}

let sweeper = null;
let reconciler = null;

/** Starts the deadline clock and the catch-up pass for this instance. */
function start(io) {
  if (sweeper) return;
  sweeper = setInterval(() => {
    sweep(io).catch((err) => console.error('[debates] sweep failed:', err.message));
  }, SWEEP_MS);
  reconciler = setInterval(() => {
    reconcile(io).catch((err) => console.error('[debates] reconcile failed:', err.message));
  }, RECONCILE_MS);
  for (const timer of [sweeper, reconciler]) if (typeof timer.unref === 'function') timer.unref();
  reconcile(io).catch((err) => console.error('[debates] reconcile failed:', err.message));
}

function stop() {
  if (sweeper) clearInterval(sweeper);
  if (reconciler) clearInterval(reconciler);
  sweeper = null;
  reconciler = null;
}

// ── Votes ──────────────────────────────────────────────────────────────────

const debounceVotes = core.makeDebouncer(400);

function pushVotes(io, debateId) {
  debounceVotes(debateId, async () => {
    const d = await load(debateId);
    io.to(room(debateId)).emit('debateVotes', {
      debateId,
      support: core.count(d.votesSupport),
      oppose: core.count(d.votesOppose)
    });
  });
}

// ── Socket events ──────────────────────────────────────────────────────────

function register({ io, socket, on, userId }) {
  const open = new Set(); // debates this socket has open

  const leave = async (debateId) => {
    if (!open.delete(debateId)) return;
    await socket.leave(room(debateId));
  };

  on('debateOpen', async (payload) => {
    const debateId = core.requireId(payload.debateId);
    let debate = await load(debateId);
    // The deadline may have passed while no instance was sweeping.
    if (isCurrent(debate) && debate.status === ACTIVE && clock() >= debate.turnEndsAt + TURN_GRACE_MS) {
      await settleClock(io, debateId);
      debate = await load(debateId);
    }

    const debater = debate.participantIds.includes(userId);
    const blocked = await core.blockedBy(userId);
    if (!debater && debate.participantIds.some((uid) => blocked.has(uid))) throw core.clientError('not_found');

    await socket.join(room(debateId));
    open.add(debateId);
    if (debater) {
      notifications.markKeyRead(io, userId, 'debate_turn', debateId);
      notifications.markKeyRead(io, userId, 'debate_reminder', debateId);
    } else if (await core.redis.set(`duel:viewed:${debateId}:${userId}`, '1', 'EX', VIEW_ONCE_S, 'NX')) {
      // A view: someone other than the debaters opening the debate, counted
      // once per person every few hours.
      await ref(debateId).update({ views: core.FieldValue().increment(1) });
      debate.views = core.count(debate.views) + 1;
    }

    const [turnSnap, voteSnap] = await Promise.all([
      ref(debateId).collection('turns').orderBy(byId(), 'asc').get(),
      debater ? null : ref(debateId).collection('votes').doc(userId).get()
    ]);
    return {
      debate: await wire(debate, userId),
      turns: turnSnap.docs.map((d) => wireTurn(d.data())),
      myVote: voteSnap && voteSnap.exists ? voteSnap.get('side') : null,
      isDebater: debater
    };
  });

  on('debateClose', async (payload) => {
    if (core.optionalId(payload.debateId)) await leave(payload.debateId);
    return {};
  });

  on('debateSay', async (payload) => {
    const debateId = core.requireId(payload.debateId);
    const debate = await load(debateId);
    if (!debate.participantIds.includes(userId)) throw core.clientError('not_allowed');
    const text = await core.validText(payload.text, { max: debate.maxTurnLength || 500 });
    try {
      return await say(io, debateId, userId, text);
    } catch (err) {
      // Too late: record the forfeit now rather than at the next sweep.
      if (err && err.code === 'turn_expired') await settleClock(io, debateId);
      throw err;
    }
  });

  on('debateVote', async (payload) => {
    const debateId = core.requireId(payload.debateId);
    const side = payload.side === 'support' || payload.side === 'oppose' ? payload.side : null;
    if (!side) throw core.clientError('bad_request');
    await core.rateLimit('debateVote', userId, 60, 60 * 1000);

    const db = core.requireDb();
    const voteRef = ref(debateId).collection('votes').doc(userId);
    const counts = await db.runTransaction(async (tx) => {
      const [snap, voteSnap] = await tx.getAll(ref(debateId), voteRef);
      const d = snap.exists ? snap.data() : null;
      if (!d) throw core.clientError('not_found');
      if (d.participantIds.includes(userId)) throw core.clientError('debaters_cannot_vote');
      const now = clock();
      if (!isCurrent(d) || !d.votingEndsAt || now >= d.votingEndsAt) throw core.clientError('voting_closed');
      const previous = voteSnap.exists ? voteSnap.get('side') : null;
      let support = core.count(d.votesSupport);
      let oppose = core.count(d.votesOppose);
      if (previous !== side) {
        if (previous === 'support') support = Math.max(0, support - 1);
        if (previous === 'oppose') oppose = Math.max(0, oppose - 1);
        if (side === 'support') support += 1;
        else oppose += 1;
        tx.set(voteRef, { side, updatedAt: now });
        tx.update(ref(debateId), { votesSupport: support, votesOppose: oppose });
      }
      return { support, oppose };
    });
    pushVotes(io, debateId);
    return { myVote: side, ...counts };
  });

  on('debateAudience', async (payload) => {
    const debateId = core.requireId(payload.debateId);
    // By the `id` field: document ids are only indexed ascending.
    let query = ref(debateId).collection('audience').orderBy('id', 'desc');
    const cursor = core.optionalId(payload.cursor);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.limit(AUDIENCE_PAGE).get();
    const blocked = await core.blockedBy(userId);
    const docs = snap.docs.map((d) => d.data() || {});
    const users = await core.getUsers(docs.map((d) => d.userId));
    return {
      messages: docs
        .filter((d) => !blocked.has(d.userId))
        .map((d) => ({ id: d.id, author: users.get(d.userId), text: d.text, createdAt: d.createdAt }))
        .reverse(),
      next: docs.length === AUDIENCE_PAGE ? docs[docs.length - 1].id : null
    };
  });

  on('debateAudienceSend', async (payload) => {
    const cfg = (await core.loadSocialConfig()).debate;
    const debateId = core.requireId(payload.debateId);
    const debate = await load(debateId);
    if (debate.participantIds.includes(userId)) throw core.clientError('debaters_cannot_chat');
    if (!isCurrent(debate) || debate.status === FINISHED) throw core.clientError('debate_over');
    const text = await core.validText(payload.text, { max: cfg.maxAudienceLength });
    const wait = await core.cooldown(`audience:${debateId}`, userId, cfg.audienceCooldownSeconds * 1000);
    if (wait > 0) throw core.clientError('rate_limited', { retryInMs: wait });

    const now = Date.now();
    const message = { id: core.newId(now), userId, text, createdAt: now };
    await ref(debateId).collection('audience').doc(message.id).create(message);
    const out = { id: message.id, author: await core.getUser(userId), text, createdAt: now };
    io.to(room(debateId)).emit('debateAudienceMessage', { debateId, message: out });
    return { message: out };
  });

  on('profileDebates', async (payload) => {
    const uid = core.requireUid(payload.userId);
    if ((await core.blockedBy(userId)).has(uid)) return { items: [], next: null };
    const cursor = core.optionalId(payload.cursor);
    const snaps = await Promise.all(
      ['supportId', 'opposeId'].map((field) => {
        let q = col().where(field, '==', uid).orderBy(byId(), 'desc');
        if (cursor) q = q.startAfter(cursor);
        return q.limit(LIST_PAGE).get();
      })
    );
    const all = snaps.flatMap((s) => s.docs.map((d) => d.data() || {})).sort((a, b) => (a.id < b.id ? 1 : -1));
    const docs = all.slice(0, LIST_PAGE);
    const more = all.length > LIST_PAGE || snaps.some((s) => s.size === LIST_PAGE);
    return {
      items: await Promise.all(docs.map((d) => wire(d, null, { brief: true }))),
      next: more && docs.length ? docs[docs.length - 1].id : null
    };
  });

  socket.on('disconnect', () => {
    [...open].forEach((debateId) => {
      leave(debateId).catch(() => {});
    });
  });
}

// ── For tests ──────────────────────────────────────────────────────────────

function _setClockForTests(fn) {
  clock = fn || (() => Date.now());
}

function _setJudgeForTests(fn) {
  judgeFn = fn || ((input) => debateJudge.judgeDebate(input));
}

// Who "the admins" are, so a test never notifies a real person.
function _setAdminIdsForTests(fn) {
  adminIdsOverride = fn || null;
}

/** Resolves once no verdict is being worked on. */
async function _idle() {
  while (inflight.size) await Promise.allSettled([...inflight]);
}

module.exports = {
  register,
  start,
  stop,
  create,
  wire,
  load,
  activeDebate,
  activeDebateId,
  activeSummary,
  say,
  sweep,
  settleClock,
  reconcile,
  rejudge,
  runVerdict,
  room,
  FORMAT,
  TURN_MS,
  REMIND_BEFORE_MS,
  VOTE_OPEN_MS,
  MESSAGES_PER_SIDE,
  _setClockForTests,
  _setJudgeForTests,
  _setAdminIdsForTests,
  _idle
};
