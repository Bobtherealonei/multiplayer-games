// social/challenges.js — challenging someone to a one-on-one debate.
//
//   challenges/{id}
//     id, fromId, toId, status 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled',
//     source { type 'post' | 'comment' | 'live' | 'profile', postId?, commentId?, topicId?, messageId? },
//     claim (what will be debated), quote (the comment or message that set it off),
//     challengerSide 'support' | 'oppose', createdAt, expiresAt, respondedAt,
//     debateId, debateStatus ('active' | 'judging' | 'verdict_pending' | 'finished'),
//     debateTurnUserId, debateTurnEndsAt (while the debate is active),
//     debateOutcome { winnerId, forfeit, winnerTotal, loserTotal } once it is over
//
// What is debated, and who is on which side:
//   post     the post. Its author supports it; the challenger opposes.
//   comment  the post the comment is on. The challenger picks their side
//            (the commenter gets the other one); the comment is quoted.
//   live     today's topic. The person challenged keeps the side they had
//            when they wrote the message; the challenger takes the other.
//   profile  a claim the challenger writes, with the side they pick.
// So the challenger is always on the opposite side from the person they
// challenged.
//
// Who can see a challenge:
//   • Until it is accepted, only the two people involved. Nothing is shown
//     where it came from, nothing about it is sent to anyone else, and every
//     request that reads one refuses a third person with `not_found`.
//   • Declined, cancelled and expired challenges stay private for good. The
//     challenger gets a private notification when theirs is declined or
//     expires.
//   • Accepting it starts the debate (social/debates.js) and makes it
//     public: a debate card appears under the post or comment it came from
//     (or in the live stream), and is kept up to date as the debate moves
//     on. A post's `debateCount` counts accepted challenges only.
//
// A request waits `challenge.expiryHours` for an answer. The challenger
// posts first, so the person who was challenged has the last word.
//
// Socket events:
//   challengeSend     { source, toId?, claim?, side? }  → { challenge }
//   challengeRespond  { challengeId, accept }           → { challenge, debateId? }
//   challengeCancel   { challengeId }                   → { challenge }   (the challenger, while pending)
//   challengeInbox                                      → { incoming, outgoing }
//   challengeGet      { challengeId }                   → { challenge }
//   challenge         (server → the two people)         → { challenge }

const core = require('./core');
const posts = require('./posts');
const comments = require('./comments');
const debates = require('./debates');
const notifications = require('./notifications');

const CHALLENGES = 'challenges';
const SWEEP_MS = 60 * 1000;
const SWEEP_BATCH = 100;
const CARDS_PER_POST = 100;

const col = () => core.requireDb().collection(CHALLENGES);
const ref = (id) => col().doc(id);
const byId = () => core.FieldPath().documentId();
const other = (side) => (side === 'support' ? 'oppose' : 'support');
const involves = (c, uid) => c.fromId === uid || c.toId === uid;

function requireSide(value) {
  if (value !== 'support' && value !== 'oppose') throw core.clientError('side_required');
  return value;
}

// ── Shapes ─────────────────────────────────────────────────────────────────

// Debates from the earlier timed format were 'live' while they ran.
const debateStatusOf = (c) => (c.debateStatus === 'live' ? 'finished' : c.debateStatus || null);

/** The challenge as the two people involved get it. */
function wireOne(c, users) {
  const expired = c.status === 'pending' && c.expiresAt <= Date.now();
  return {
    id: c.id,
    from: users.get(c.fromId),
    to: users.get(c.toId),
    status: expired ? 'expired' : c.status,
    source: c.source,
    claim: c.claim,
    quote: c.quote || null,
    challengerSide: c.challengerSide,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt,
    debateId: c.debateId || null,
    debateStatus: debateStatusOf(c),
    debateOutcome: c.debateOutcome || null
  };
}

/**
 * The public debate card of an accepted challenge: who is debating (the
 * challenger is `a`), whose turn it is, and the result once it is over.
 * Null for a challenge that was not accepted: those have no public form.
 */
function cardOf(c, users) {
  if (!c || c.status !== 'accepted' || !c.debateId) return null;
  const status = debateStatusOf(c) || 'active';
  const active = status === 'active';
  return {
    id: c.debateId,
    challengeId: c.id,
    a: users.get(c.fromId),
    b: users.get(c.toId),
    claim: c.claim,
    source: c.source,
    status,
    turnUserId: active ? c.debateTurnUserId || null : null,
    turnEndsAt: active ? c.debateTurnEndsAt || null : null,
    outcome: c.debateOutcome || null,
    startedAt: c.respondedAt || c.createdAt
  };
}

/** challengeId → debate card, for the challenges among `ids` that were accepted. */
async function cardsFor(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const snaps = await core.requireDb().getAll(...unique.map((id) => ref(id)));
  const accepted = snaps.filter((s) => s.exists).map((s) => s.data()).filter((c) => c.status === 'accepted' && c.debateId);
  const users = await core.getUsers(accepted.flatMap((c) => [c.fromId, c.toId]));
  return new Map(accepted.map((c) => [c.id, cardOf(c, users)]));
}

/**
 * The debate cards under a post, oldest first: the debates that started
 * from the post itself (`source.type` 'post') or from one of its comments
 * ('comment', with `source.commentId`). Debates involving someone the
 * viewer blocked are left out.
 */
async function postCards(postId, viewerId) {
  const snap = await col().where('source.postId', '==', postId).where('status', '==', 'accepted').limit(CARDS_PER_POST).get();
  const blocked = await core.blockedBy(viewerId);
  const accepted = snap.docs
    .map((d) => d.data())
    .filter((c) => c.debateId && !blocked.has(c.fromId) && !blocked.has(c.toId));
  const users = await core.getUsers(accepted.flatMap((c) => [c.fromId, c.toId]));
  return accepted.map((c) => cardOf(c, users)).sort((x, y) => x.startedAt - y.startedAt);
}

// Tells the two people. Once the challenge has been accepted, also updates
// the public debate card for whoever has the thread or the live debate open.
async function publish(io, c) {
  const users = await core.getUsers([c.fromId, c.toId]);
  const challenge = wireOne(c, users);
  if (io) {
    io.to(core.userRoom(c.fromId)).to(core.userRoom(c.toId)).emit('challenge', { challenge });
    const card = cardOf(c, users);
    if (card && c.source && c.source.postId) comments.pushDebate(io, c.source.postId, card);
    if (card && c.source && c.source.type === 'live') require('./live').pushDebate(io, c.source.topicId, card);
  }
  return challenge;
}

// Where the challenge came from, for a notification about it.
const sourceFields = (c) => ({
  challengeId: c.id,
  postId: (c.source && c.source.postId) || null,
  commentId: (c.source && c.source.commentId) || null,
  topicId: (c.source && c.source.topicId) || null,
  messageId: (c.source && c.source.messageId) || null,
  text: core.clip(c.claim, 140)
});

// The request no longer waits for an answer: take it out of the challenged
// person's notifications.
const closeRequest = (io, c) => notifications.retract(io, c.toId, 'challenge', c.id);

// ── What is being debated ──────────────────────────────────────────────────

async function resolve(payload, userId, cfg) {
  const source = payload.source && typeof payload.source === 'object' ? payload.source : {};
  const db = core.requireDb();

  switch (source.type) {
    case 'post': {
      const post = await posts.getPost(core.requireId(source.postId));
      if (!post) throw core.clientError('not_found');
      return {
        toId: post.authorId,
        claim: core.clip(post.text, cfg.quoteLength),
        quote: null,
        challengerSide: 'oppose',
        source: { type: 'post', postId: post.id }
      };
    }
    case 'comment': {
      const snap = await comments.ref(core.requireId(source.commentId)).get();
      const comment = snap.exists ? snap.data() : null;
      if (!comment || comment.kind === 'challenge') throw core.clientError('not_found');
      const post = await posts.getPost(comment.postId);
      if (!post) throw core.clientError('not_found');
      return {
        toId: comment.authorId,
        claim: core.clip(post.text, cfg.quoteLength),
        quote: core.clip(comment.text, cfg.quoteLength),
        challengerSide: requireSide(payload.side),
        source: { type: 'comment', postId: post.id, commentId: comment.id }
      };
    }
    case 'live': {
      if (!core.DAY_KEY_RE.test(source.topicId || '')) throw core.clientError('bad_request');
      const topicRef = db.collection('dailyTopics').doc(source.topicId);
      const [topicSnap, messageSnap] = await db.getAll(
        topicRef,
        topicRef.collection('liveMessages').doc(core.requireId(source.messageId))
      );
      const message = messageSnap.exists ? messageSnap.data() : null;
      if (!topicSnap.exists || !message || message.kind === 'challenge') throw core.clientError('not_found');
      return {
        toId: message.userId,
        claim: core.clip(topicSnap.get('statement') || '', cfg.quoteLength),
        quote: core.clip(message.text, cfg.quoteLength),
        challengerSide: other(message.side === 'oppose' ? 'oppose' : 'support'),
        source: { type: 'live', topicId: source.topicId, messageId: message.id }
      };
    }
    case 'profile': {
      return {
        toId: core.requireUid(payload.toId),
        claim: await core.validText(payload.claim, { max: cfg.maxClaimLength, singleLine: true }),
        quote: null,
        challengerSide: requireSide(payload.side),
        source: { type: 'profile' }
      };
    }
    default:
      throw core.clientError('bad_request');
  }
}

// ── State changes ──────────────────────────────────────────────────────────

// Moves a pending challenge to `status`. Returns the updated challenge, or
// null if it was no longer pending.
async function settle(challengeId, status, extra = {}) {
  const db = core.requireDb();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref(challengeId));
    const c = snap.exists ? snap.data() : null;
    if (!c || c.status !== 'pending') return null;
    const patch = { status, respondedAt: Date.now(), ...extra };
    tx.update(ref(challengeId), patch);
    return { ...c, ...patch };
  });
}

// Withdraws a pending challenge without telling anyone but the two people.
async function withdraw(io, challengeId) {
  const cancelled = await settle(challengeId, 'cancelled');
  if (!cancelled) return null;
  const wire = await publish(io, cancelled);
  closeRequest(io, cancelled);
  return wire;
}

// Nobody answered in time: the challenger is told, privately.
async function expire(io, challengeId) {
  const expired = await settle(challengeId, 'expired');
  if (!expired) return null;
  await publish(io, expired);
  closeRequest(io, expired);
  notifications.notify(io, expired.fromId, { type: 'challenge_expired', actorId: expired.toId, ...sourceFields(expired) });
  return expired;
}

/** Withdraws every pending challenge between two people (one blocked the other). */
async function withdrawBetween(io, a, b) {
  const snaps = await Promise.all(
    [[a, b], [b, a]].map(([from, to]) =>
      col().where('fromId', '==', from).where('toId', '==', to).where('status', '==', 'pending').limit(20).get()
    )
  );
  for (const doc of snaps.flatMap((s) => s.docs)) await withdraw(io, doc.id);
}

/** Withdraws every pending challenge to or from one person (their account is gone). */
async function withdrawAll(io, uid) {
  const snaps = await Promise.all(
    ['fromId', 'toId'].map((field) => col().where(field, '==', uid).where('status', '==', 'pending').limit(200).get())
  );
  for (const doc of snaps.flatMap((s) => s.docs)) await withdraw(io, doc.id);
}

/**
 * The debate that came out of a challenge moved on (a message was posted,
 * the judge is deciding, it is over): bring its public card up to date.
 * While the debate runs the card says whose turn it is; a finished one
 * shows who won and the totals, or that it was a forfeit.
 */
async function debateChanged(io, debate) {
  if (!debate.challengeId) return;
  try {
    const active = debate.status === 'active';
    const patch = {
      debateStatus: debate.status,
      debateTurnUserId: active ? debate.turnUserId || null : null,
      debateTurnEndsAt: active ? debate.turnEndsAt || null : null
    };
    if (debate.status === 'finished' && debate.winnerId) {
      const forfeit = debate.outcome === 'forfeit';
      const totals = (debate.verdict && debate.verdict.totals) || null;
      const winnerSide = debate.winnerId === debate.supportId ? 'support' : 'oppose';
      patch.debateOutcome = {
        winnerId: debate.winnerId,
        forfeit,
        winnerTotal: !forfeit && totals ? totals[winnerSide] : null,
        loserTotal: !forfeit && totals ? totals[other(winnerSide)] : null
      };
    }
    await ref(debate.challengeId).update(patch);
    const snap = await ref(debate.challengeId).get();
    if (snap.exists) await publish(io, snap.data());
  } catch (err) {
    console.warn('[challenges] debateChanged failed:', err.message);
  }
}

let sweeper = null;

// Expires requests nobody answered in time. `only` limits it to some
// challenges (the tests use it to stay away from everyone else's).
async function sweep(io, { only = null } = {}) {
  const snap = await col().where('status', '==', 'pending').orderBy(byId(), 'asc').limit(SWEEP_BATCH).get();
  const now = Date.now();
  for (const doc of snap.docs) {
    if (only && !only.includes(doc.id)) continue;
    if (doc.get('expiresAt') > now) continue;
    await expire(io, doc.id);
  }
}

function start(io) {
  if (sweeper) return;
  sweeper = setInterval(() => {
    sweep(io).catch((err) => console.error('[challenges] sweep failed:', err.message));
  }, SWEEP_MS);
  if (typeof sweeper.unref === 'function') sweeper.unref();
}

function stop() {
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}

// ── Socket events ──────────────────────────────────────────────────────────

function register({ io, on, userId }) {
  // A challenge the person asking is part of. Anyone else is told it does
  // not exist.
  const mine = async (challengeId) => {
    const snap = await ref(core.requireId(challengeId)).get();
    const c = snap.exists ? snap.data() : null;
    if (!c || !involves(c, userId)) throw core.clientError('not_found');
    return c;
  };

  on('challengeSend', async (payload) => {
    const cfg = (await core.loadSocialConfig()).challenge;
    const resolved = await resolve(payload, userId, cfg);
    const { toId } = resolved;
    if (toId === userId) throw core.clientError('own_content');
    if (!resolved.claim) throw core.clientError('not_found');

    const target = await core.getUser(toId);
    if (!target || target.missing) throw core.clientError('not_found');
    await core.assertNoBlock(userId, toId);

    const now = Date.now();
    const pending = await col()
      .where('fromId', '==', userId)
      .where('toId', '==', toId)
      .where('status', '==', 'pending')
      .limit(10)
      .get();
    if (pending.docs.some((d) => d.get('expiresAt') > now)) throw core.clientError('already_pending');
    await core.rateLimit('challenge', userId, cfg.maxPerHour, 60 * 60 * 1000);

    const challenge = {
      id: core.newId(now),
      fromId: userId,
      toId,
      status: 'pending',
      source: resolved.source,
      claim: resolved.claim,
      quote: resolved.quote,
      challengerSide: resolved.challengerSide,
      createdAt: now,
      expiresAt: now + cfg.expiryHours * 60 * 60 * 1000,
      respondedAt: null,
      debateId: null,
      debateStatus: null
    };
    await ref(challenge.id).create(challenge);

    // Private until it is accepted: the two people are told, nobody else.
    const wire = await publish(io, challenge);
    notifications.notify(io, toId, { type: 'challenge', actorId: userId, key: challenge.id, ...sourceFields(challenge) });
    return { challenge: wire };
  });

  on('challengeRespond', async (payload) => {
    const accept = payload.accept === true;
    const current = await mine(payload.challengeId);
    const challengeId = current.id;
    if (current.toId !== userId) throw core.clientError('not_allowed');
    if (current.status !== 'pending') throw core.clientError('not_pending', { status: current.status });
    if (current.expiresAt <= Date.now()) {
      await expire(io, challengeId);
      throw core.clientError('expired');
    }

    if (!accept) {
      const declined = await settle(challengeId, 'declined');
      if (!declined) throw core.clientError('not_pending');
      const wire = await publish(io, declined);
      closeRequest(io, declined);
      notifications.notify(io, declined.fromId, { type: 'challenge_declined', actorId: userId, ...sourceFields(declined) });
      return { challenge: wire };
    }

    await core.assertNoBlock(userId, current.fromId);
    const [myDebate, theirDebate] = await Promise.all([debates.activeDebateId(userId), debates.activeDebateId(current.fromId)]);
    if (myDebate) throw core.clientError('busy', { debateId: myDebate });
    if (theirDebate) throw core.clientError('challenger_busy');

    const accepted = await settle(challengeId, 'accepted');
    if (!accepted) throw core.clientError('not_pending');

    let debate;
    try {
      const challengerSupports = accepted.challengerSide === 'support';
      debate = await debates.create(accepted, {
        supportId: challengerSupports ? accepted.fromId : accepted.toId,
        opposeId: challengerSupports ? accepted.toId : accepted.fromId,
        firstId: accepted.fromId
      });
    } catch (err) {
      await ref(challengeId).update({ status: 'pending', respondedAt: null });
      throw err;
    }
    const started = {
      debateId: debate.id,
      debateStatus: debate.status,
      debateTurnUserId: debate.turnUserId,
      debateTurnEndsAt: debate.turnEndsAt
    };
    Object.assign(accepted, started);
    await ref(challengeId).update(started);

    // From here on it is public: the debate card goes where the challenge
    // came from. (Under a post or comment the card is read from this
    // challenge; the live stream gets an entry of its own.)
    if (accepted.source.type === 'live') {
      const users = await core.getUsers([accepted.fromId, accepted.toId]);
      await require('./live')
        .addDebateCard(io, { topicId: accepted.source.topicId, challengeId, fromId: accepted.fromId, card: cardOf(accepted, users) })
        .catch((err) => console.error('[challengeRespond] live card failed:', err.message));
    }
    const wire = await publish(io, accepted);
    closeRequest(io, accepted);
    notifications.notify(io, accepted.fromId, {
      type: 'challenge_accepted',
      actorId: userId,
      ...sourceFields(accepted),
      debateId: debate.id
    });
    if (accepted.source.postId) posts.bump(io, accepted.source.postId, 'debateCount', 1).catch(() => {});

    return { challenge: wire, debateId: debate.id };
  });

  on('challengeCancel', async (payload) => {
    const current = await mine(payload.challengeId);
    if (current.fromId !== userId) throw core.clientError('not_allowed');
    if (current.status !== 'pending') throw core.clientError('not_pending', { status: current.status });
    const wire = await withdraw(io, current.id);
    if (!wire) throw core.clientError('not_pending');
    return { challenge: wire };
  });

  on('challengeInbox', async () => {
    const [incoming, outgoing, blocked] = await Promise.all([
      col().where('toId', '==', userId).where('status', '==', 'pending').limit(50).get(),
      col().where('fromId', '==', userId).where('status', '==', 'pending').limit(50).get(),
      core.blockedBy(userId)
    ]);
    const docs = [...incoming.docs, ...outgoing.docs].map((d) => d.data());
    const users = await core.getUsers(docs.flatMap((c) => [c.fromId, c.toId]));
    const live = (snap, otherField) =>
      snap.docs
        .map((d) => d.data())
        .filter((c) => !blocked.has(c[otherField]))
        .map((c) => wireOne(c, users))
        .filter((c) => c.status === 'pending')
        .sort((a, b) => b.createdAt - a.createdAt);
    return { incoming: live(incoming, 'fromId'), outgoing: live(outgoing, 'toId') };
  });

  // The two people can always read their challenge. Anyone else only once
  // it has been accepted, when the debate is public anyway.
  on('challengeGet', async (payload) => {
    const snap = await ref(core.requireId(payload.challengeId)).get();
    const c = snap.exists ? snap.data() : null;
    if (!c || (!involves(c, userId) && c.status !== 'accepted')) throw core.clientError('not_found');
    const users = await core.getUsers([c.fromId, c.toId]);
    return { challenge: wireOne(c, users) };
  });
}

module.exports = { register, start, stop, sweep, cardsFor, postCards, withdrawBetween, withdrawAll, debateChanged };
