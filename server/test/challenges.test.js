// test/challenges.test.js — who can see a challenge, the public debate card,
// the two notification tabs, and @mentions.
//
//   FIREBASE_SERVICE_ACCOUNT_PATH=/path/to/service-account.json \
//   node --test test/challenges.test.js
//
// The real socket handlers run in this process against Firestore and the
// local Redis, with made-up accounts that are deleted afterwards (see
// test/support/harness.js). The live-debate tests use a made-up day, never
// the real topic. The model is a stand-in. Skipped entirely without a
// Firebase service account.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const env = require('./support/env');
const skip = env.hasFirebase ? false : 'FIREBASE_SERVICE_ACCOUNT_PATH is not set';
const h = env.hasFirebase ? require('./support/harness') : null;
const debates = env.hasFirebase ? require('../social/debates') : null;
const challenges = env.hasFirebase ? require('../social/challenges') : null;
const notifications = env.hasFirebase ? require('../social/notifications') : null;
const socialConfig = env.hasFirebase ? require('../socialConfig') : null;
const judge = require('../social/debateJudge');
const mentions = env.hasFirebase ? require('../social/mentions') : null;
const { alwaysFor } = require('./support/stubModel');

// ── Helpers ────────────────────────────────────────────────────────────────

const ok = async (socket, event, payload) => {
  const res = await socket.call(event, payload);
  assert.equal(res.ok, true, `${event}: ${JSON.stringify(res)}`);
  return res;
};
const refused = async (socket, event, payload, code) => {
  const res = await socket.call(event, payload);
  assert.equal(res.ok, false, `${event} should be refused`);
  assert.equal(res.error, code, `${event}: ${JSON.stringify(res)}`);
};

const post = async (socket, text) => (await ok(socket, 'postCreate', { text })).post;
const comment = async (socket, postId, text, parentId) =>
  (await ok(socket, 'commentCreate', parentId ? { postId, text, parentId } : { postId, text })).comment;
const thread = (socket, postId) => ok(socket, 'threadOpen', { postId });
const inbox = (socket) => ok(socket, 'challengeInbox');
const listTab = async (socket, tab) => (await ok(socket, 'notifications', { tab })).items;
const unread = async (socket) => (await ok(socket, 'notificationsRead', { ids: [] })).unread;
const challengeDoc = async (id) => (await h.db().collection('challenges').doc(id).get()).data();

// Everything a connection was sent about challenges, debates and threads.
const publicEvents = (socket) =>
  socket.received.filter((r) => ['threadEvent', 'challenge', 'liveMessage', 'liveDebate', 'notification'].includes(r.event));
const debateEvents = (socket, debateId) =>
  socket.got('threadEvent', (e) => e.type === 'debate' && e.debate.id === debateId).map((e) => e.debate);

function forbidJudge() {
  debates._setJudgeForTests(async () => {
    throw new Error('the judge must not run in this test');
  });
}

// ── Challenge visibility ───────────────────────────────────────────────────

describe('challenges are private until they are accepted', { skip }, () => {
  before(async () => {
    await h.setup();
    // No waiting between posts, comments and live messages.
    socialConfig._setForTests({
      debate: { audienceCooldownSeconds: 0 },
      content: { postCooldownSeconds: 0, commentCooldownSeconds: 0 },
      live: { messageCooldownSeconds: 0, sideCooldownMs: 0 }
    });
    forbidJudge();
  }, { timeout: 120000 });

  after(async () => {
    await h.teardown();
  }, { timeout: 120000 });

  const s = {};

  test('a pending challenge is only sent to the two people: no card, no event, no way to read it', async () => {
    const author = h.connect(1);
    const challenger = h.connect(2);
    const onlooker = h.connect(3);
    const p = await post(author, 'Cities should make public transport free.');
    await thread(onlooker, p.id); // the onlooker has the thread open
    [author, challenger, onlooker].forEach((x) => x.clear());

    const sent = await ok(challenger, 'challengeSend', { source: { type: 'post', postId: p.id } });
    const id = sent.challenge.id;
    assert.equal(sent.challenge.status, 'pending');
    assert.equal(sent.challenge.from.id, challenger.uid);
    assert.equal(sent.challenge.to.id, author.uid);
    assert.deepEqual(sent.challenge.source, { type: 'post', postId: p.id });
    Object.assign(s, { author, challenger, onlooker, post: p, firstId: id });

    // The two people are told.
    assert.equal(author.got('challenge', (e) => e.challenge.id === id).length, 1);
    assert.equal(challenger.got('challenge', (e) => e.challenge.id === id).length, 1);
    const request = await h.until(() => author.notes('challenge')[0]);
    assert.equal(request.tab, 'challenges');
    assert.equal(request.challengeId, id);
    assert.equal(request.postId, p.id);
    assert.equal(request.actor.id, challenger.uid);

    // Nobody else is: nothing arrives in the open thread, nothing is stored under the post.
    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    const stored = await h.db().collection('comments').where('postId', '==', p.id).get();
    assert.equal(stored.size, 0, 'no "Challenge sent" card is created');
    const seen = await thread(onlooker, p.id);
    assert.deepEqual(seen.items, []);
    assert.deepEqual(seen.debates, []);
    assert.equal(seen.post.debateCount, 0);

    // A third person cannot read it, answer it or cancel it, and is not told it exists.
    await refused(onlooker, 'challengeGet', { challengeId: id }, 'not_found');
    await refused(onlooker, 'challengeRespond', { challengeId: id, accept: true }, 'not_found');
    await refused(onlooker, 'challengeCancel', { challengeId: id }, 'not_found');
    assert.deepEqual(await inbox(onlooker).then((r) => [r.incoming, r.outgoing]), [[], []]);
    assert.deepEqual(await listTab(onlooker, 'challenges'), []);
    assert.equal((await challengeDoc(id)).status, 'pending');

    // The two people can.
    assert.equal((await ok(author, 'challengeGet', { challengeId: id })).challenge.id, id);
    assert.equal((await ok(challenger, 'challengeGet', { challengeId: id })).challenge.id, id);
    assert.deepEqual((await inbox(author)).incoming.map((c) => c.id), [id]);
    assert.deepEqual((await inbox(challenger)).outgoing.map((c) => c.id), [id]);
    assert.deepEqual((await inbox(author)).outgoing, []);
  });

  test('the challenger can cancel while it is pending; the request disappears and nothing was ever public', async () => {
    const { author, challenger, onlooker, post: p, firstId: id } = s;
    [author, challenger, onlooker].forEach((x) => x.clear());

    await refused(author, 'challengeCancel', { challengeId: id }, 'not_allowed');
    const cancelled = await ok(challenger, 'challengeCancel', { challengeId: id });
    assert.equal(cancelled.challenge.status, 'cancelled');

    // Both people are told; the request is taken out of the challenged person's notifications.
    assert.equal(author.got('challenge', (e) => e.challenge.id === id && e.challenge.status === 'cancelled').length, 1);
    const removed = await h.until(() => author.got('notificationRemoved')[0]);
    assert.equal(removed.id, `challenge_${id}`);
    assert.equal(removed.unread.challenges, 0);
    assert.deepEqual(await listTab(author, 'challenges'), []);
    assert.deepEqual(await inbox(author).then((r) => r.incoming), []);
    assert.deepEqual(await inbox(challenger).then((r) => r.outgoing), []);
    // A cancelled challenge sends the challenger no notification either.
    assert.deepEqual(await listTab(challenger, 'challenges'), []);

    await refused(challenger, 'challengeCancel', { challengeId: id }, 'not_pending');
    await refused(author, 'challengeRespond', { challengeId: id, accept: true }, 'not_pending');
    await refused(onlooker, 'challengeGet', { challengeId: id }, 'not_found');

    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    const seen = await thread(onlooker, p.id);
    assert.deepEqual([seen.items, seen.debates, seen.post.debateCount], [[], [], 0]);
  });

  test('a declined challenge stays private; the challenger is told privately', async () => {
    const { author, challenger, onlooker, post: p } = s;
    [author, challenger, onlooker].forEach((x) => x.clear());

    // Cancelling freed the challenger to ask again.
    const { challenge } = await ok(challenger, 'challengeSend', { source: { type: 'post', postId: p.id } });
    await h.until(() => author.notes('challenge')[0]);
    const declined = await ok(author, 'challengeRespond', { challengeId: challenge.id, accept: false });
    assert.equal(declined.challenge.status, 'declined');

    const told = await h.until(() => challenger.notes('challenge_declined')[0]);
    assert.equal(told.tab, 'challenges');
    assert.equal(told.actor.id, author.uid);
    assert.equal(told.challengeId, challenge.id);
    assert.equal(told.postId, p.id);
    // The answered request is gone from the challenged person's list.
    await h.until(() => author.got('notificationRemoved', (e) => e.id === `challenge_${challenge.id}`)[0]);
    assert.deepEqual(await listTab(author, 'challenges'), []);

    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    await refused(onlooker, 'challengeGet', { challengeId: challenge.id }, 'not_found');
    const seen = await thread(onlooker, p.id);
    assert.deepEqual([seen.items, seen.debates, seen.post.debateCount], [[], [], 0]);
  });

  test('an expired challenge stays private; the challenger is told privately', async () => {
    const { author, challenger, onlooker, post: p } = s;
    [author, challenger, onlooker].forEach((x) => x.clear());

    // Found by the sweep.
    const first = (await ok(challenger, 'challengeSend', { source: { type: 'post', postId: p.id } })).challenge;
    await h.until(() => author.notes('challenge')[0]);
    assert.ok(first.expiresAt - first.createdAt === 24 * h.HOUR, '24 hours to answer');
    await h.db().collection('challenges').doc(first.id).update({ expiresAt: Date.now() - 1000 });
    await challenges.sweep(h.io, { only: [first.id] });
    assert.equal((await challengeDoc(first.id)).status, 'expired');
    const told = await h.until(() => challenger.notes('challenge_expired')[0]);
    assert.equal(told.tab, 'challenges');
    assert.equal(told.actor.id, author.uid);
    assert.equal(told.postId, p.id);
    await h.until(() => author.got('notificationRemoved', (e) => e.id === `challenge_${first.id}`)[0]);
    assert.deepEqual(await inbox(author).then((r) => r.incoming), []);
    assert.deepEqual(await inbox(challenger).then((r) => r.outgoing), []);

    // Found when the challenged person answers too late.
    challenger.clear();
    const second = (await ok(challenger, 'challengeSend', { source: { type: 'profile' }, toId: author.uid, claim: 'Tests are worth writing', side: 'support' })).challenge;
    await h.db().collection('challenges').doc(second.id).update({ expiresAt: Date.now() - 1000 });
    await refused(author, 'challengeRespond', { challengeId: second.id, accept: true }, 'expired');
    assert.equal((await challengeDoc(second.id)).status, 'expired');
    assert.equal((await h.until(() => challenger.notes('challenge_expired')[0])).challengeId, second.id);
    assert.equal(await debates.activeDebateId(author.uid), null, 'no debate started');

    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    for (const id of [first.id, second.id]) await refused(onlooker, 'challengeGet', { challengeId: id }, 'not_found');
    const seen = await thread(onlooker, p.id);
    assert.deepEqual([seen.items, seen.debates, seen.post.debateCount], [[], [], 0]);
  });

  test('accepting makes it public: a debate card under the post, kept up to date, and the post counts one debate', async () => {
    const { author, challenger, onlooker, post: p } = s;
    [author, challenger, onlooker].forEach((x) => x.clear());

    const { challenge } = await ok(challenger, 'challengeSend', { source: { type: 'post', postId: p.id } });
    const accepted = await ok(author, 'challengeRespond', { challengeId: challenge.id, accept: true });
    const debateId = accepted.debateId;
    assert.ok(debateId);
    Object.assign(s, { debateId, challengeId: challenge.id });

    // Everyone with the thread open gets the card: A vs B, and whose turn it is.
    const card = await h.until(() => debateEvents(onlooker, debateId)[0]);
    assert.equal(card.challengeId, challenge.id);
    assert.deepEqual([card.a.id, card.b.id], [challenger.uid, author.uid]);
    assert.deepEqual([card.a.name, card.b.name], [challenger.name, author.name]);
    assert.equal(card.status, 'active');
    assert.equal(card.turnUserId, challenger.uid, 'the challenger posts first');
    assert.equal(card.turnEndsAt, h.clock.now() + 24 * h.HOUR);
    assert.equal(card.outcome, null);
    assert.deepEqual(card.source, { type: 'post', postId: p.id });

    // Anyone opening the thread later gets it too, and the count on the post.
    const late = h.connect(4);
    const seen = await h.until(async () => {
      const t = await thread(late, p.id);
      return t.post.debateCount === 1 ? t : null;
    });
    assert.ok(seen, 'the post counts the accepted debate');
    assert.equal(seen.debates.length, 1);
    assert.deepEqual(seen.debates[0], card);
    assert.deepEqual(seen.items, [], 'the card is not a comment');
    assert.equal(seen.post.commentCount, 0);
    assert.equal((await ok(late, 'challengeGet', { challengeId: challenge.id })).challenge.debateId, debateId);

    // The request left the challenged person's list; the challenger is told it was accepted.
    assert.equal((await h.until(() => challenger.notes('challenge_accepted')[0])).debateId, debateId);
    await h.until(() => author.got('notificationRemoved', (e) => e.id === `challenge_${challenge.id}`)[0]);

    // A message moves the turn on the card.
    onlooker.clear();
    await ok(challenger, 'debateSay', { debateId, text: 'Free fares fill buses that already run.' });
    const moved = await h.until(() => debateEvents(onlooker, debateId)[0]);
    assert.equal(moved.status, 'active');
    assert.equal(moved.turnUserId, author.uid);
    assert.equal((await thread(late, p.id)).debates[0].turnUserId, author.uid);
  });

  test('when the debate ends the card shows the winner (here by forfeit)', async () => {
    const { author, challenger, onlooker, post: p, debateId } = s;
    onlooker.clear();
    h.clock.advance(25 * h.HOUR);
    await debates.sweep(h.io);

    const done = await h.until(() => debateEvents(onlooker, debateId).find((c) => c.status === 'finished'));
    assert.ok(done, 'the open thread is told');
    assert.deepEqual(done.outcome, { winnerId: challenger.uid, forfeit: true, winnerTotal: null, loserTotal: null });
    assert.deepEqual([done.turnUserId, done.turnEndsAt], [null, null]);
    const seen = await thread(onlooker, p.id);
    assert.deepEqual(seen.debates[0].outcome, done.outcome);
    assert.equal(seen.post.debateCount, 1);
    assert.equal(await debates.activeDebateId(author.uid), null);
  });

  test('a challenge on a comment: the card belongs under that comment, and shows the score after the verdict', async () => {
    const poster = h.connect(5);
    const commenter = h.connect(6);
    const challenger = h.connect(7);
    const onlooker = h.connect(8);
    const blocker = h.connect(9);
    const p = await post(poster, 'Remote work is better than the office.');
    const c = await comment(commenter, p.id, 'Only for people who already know their job.');
    await thread(onlooker, p.id);
    onlooker.clear();

    await refused(challenger, 'challengeSend', { source: { type: 'comment', commentId: c.id } }, 'side_required');
    const { challenge } = await ok(challenger, 'challengeSend', { source: { type: 'comment', commentId: c.id }, side: 'support' });
    assert.equal(challenge.quote, c.text);
    const request = await h.until(() => commenter.notes('challenge')[0]);
    assert.deepEqual([request.postId, request.commentId], [p.id, c.id]);
    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    assert.deepEqual((await thread(onlooker, p.id)).debates, []);

    debates._setJudgeForTests((input) => judge.judgeDebate(input, { callModel: alwaysFor('support') }));
    const { debateId } = await ok(commenter, 'challengeRespond', { challengeId: challenge.id, accept: true });
    const card = await h.until(() => debateEvents(onlooker, debateId)[0]);
    assert.deepEqual(card.source, { type: 'comment', postId: p.id, commentId: c.id });
    assert.deepEqual([card.a.id, card.b.id], [challenger.uid, commenter.uid]);

    const seen = await h.until(async () => {
      const t = await thread(onlooker, p.id);
      return t.post.debateCount === 1 ? t : null;
    });
    assert.deepEqual(seen.items.map((item) => item.id), [c.id], 'the comments are just the comment');
    assert.equal(seen.post.commentCount, 1);
    assert.equal(seen.debates.length, 1);

    // Someone who blocked one of the debaters is not shown the card.
    await ok(blocker, 'block', { userId: challenger.uid });
    assert.deepEqual((await thread(blocker, p.id)).debates, []);

    // All ten messages, then the verdict.
    for (let n = 1; n <= 10; n++) {
      await ok(n % 2 === 1 ? challenger : commenter, 'debateSay', { debateId, text: `Message ${n} of the exchange, with a reason in it.` });
    }
    await debates._idle();
    const done = await h.until(() => debateEvents(onlooker, debateId).find((x) => x.status === 'finished'));
    assert.ok(done, 'the open thread is told the result');
    assert.deepEqual(done.outcome, { winnerId: challenger.uid, forfeit: false, winnerTotal: 77, loserTotal: 35 });
    assert.ok(debateEvents(onlooker, debateId).some((x) => x.status === 'judging'), 'the card said the judge was deciding');
    assert.deepEqual((await thread(onlooker, p.id)).debates[0].outcome, done.outcome);
    forbidJudge();
  });

  test('the live debate side is locked once you pick', async () => {
    await h.useLiveTopic();
    const voter = h.connect(14);
    const picked = await ok(voter, 'liveSide', { side: 'support' });
    assert.equal(picked.side, 'support');
    assert.equal(picked.support, 1);
    await ok(voter, 'liveSide', { side: 'support' });
    await refused(voter, 'liveSide', { side: 'oppose' }, 'side_locked');
  });

  test('a challenge from a live debate message: nothing in the stream until it is accepted, then a debate card', async () => {
    const topic = await h.useLiveTopic();
    const speaker = h.connect(10);
    const challenger = h.connect(11);
    const onlooker = h.connect(12);
    await ok(speaker, 'liveSide', { side: 'support' });
    await ok(challenger, 'liveSide', { side: 'oppose' });
    const joined = await ok(onlooker, 'liveJoin', {});
    assert.equal(joined.topic.id, topic.id);
    const { message } = await ok(speaker, 'liveSend', { topicId: topic.id, text: 'A test that leaves a mess is a broken test.' });
    onlooker.clear();

    const { challenge } = await ok(challenger, 'challengeSend', { source: { type: 'live', topicId: topic.id, messageId: message.id } });
    assert.equal(challenge.claim, topic.statement);
    assert.equal(challenge.challengerSide, 'oppose');
    const request = await h.until(() => speaker.notes('challenge')[0]);
    assert.deepEqual([request.topicId, request.messageId], [topic.id, message.id]);
    await h.sleep(300);
    assert.deepEqual(publicEvents(onlooker), []);
    let stream = (await ok(onlooker, 'liveJoin', {})).messages;
    assert.deepEqual(stream.map((m) => [m.id, m.kind]), [[message.id, 'message']]);
    assert.equal((await h.db().collection('dailyTopics').doc(topic.id).collection('liveMessages').get()).size, 1);

    onlooker.clear();
    const { debateId } = await ok(speaker, 'challengeRespond', { challengeId: challenge.id, accept: true });
    const entry = (await h.until(() => onlooker.got('liveMessage', (e) => e.message.kind === 'debate')[0])).message;
    assert.equal(entry.debate.id, debateId);
    assert.deepEqual([entry.debate.a.id, entry.debate.b.id], [challenger.uid, speaker.uid]);
    assert.equal(entry.debate.turnUserId, challenger.uid);
    stream = (await ok(onlooker, 'liveJoin', {})).messages;
    assert.deepEqual(stream.map((m) => m.kind), ['message', 'debate']);
    assert.equal(stream[1].debate.id, debateId);

    onlooker.clear();
    await ok(challenger, 'debateSay', { debateId, text: 'A mess shows what the test touched.' });
    const moved = await h.until(() => onlooker.got('liveDebate', (e) => e.debate.id === debateId)[0]);
    assert.equal(moved.debate.turnUserId, speaker.uid);
  });

  // ── Notifications ────────────────────────────────────────────────────────

  test('two tabs with their own unread counts: Activity and Challenges', async () => {
    const me = h.connect(13);
    const them = h.connect(14);
    const p = await post(me, 'Homework should be optional.');
    assert.deepEqual(await unread(me), { activity: 0, challenges: 0, total: 0 });

    await ok(them, 'postLike', { postId: p.id, on: true });
    await ok(them, 'postRepost', { postId: p.id, on: true });
    await ok(them, 'follow', { userId: me.uid, on: true });
    const c = await comment(them, p.id, 'Optional homework is no homework.');
    await comment(them, p.id, 'And you know it.', (await comment(me, p.id, 'Not for everyone.')).id);
    const { challenge } = await ok(them, 'challengeSend', { source: { type: 'profile' }, toId: me.uid, claim: 'Homework helps', side: 'support' });

    const counts = await h.until(async () => {
      const u = await unread(me);
      return u.activity === 5 && u.challenges === 1 ? u : null;
    });
    assert.deepEqual(counts, { activity: 5, challenges: 1, total: 6 });
    assert.deepEqual((await ok(me, 'session')).unreadNotifications, counts);
    const last = me.got('notification').pop();
    assert.deepEqual(Object.keys(last.unread).sort(), ['activity', 'challenges', 'total']);

    const activity = await listTab(me, 'activity');
    assert.deepEqual(activity.map((n) => n.type).sort(), ['comment', 'follow', 'like', 'reply', 'repost']);
    assert.ok(activity.every((n) => n.tab === 'activity' && n.actor.id === them.uid && n.read === false));
    assert.equal(activity.find((n) => n.type === 'comment').commentId, c.id);
    assert.equal(activity.find((n) => n.type === 'repost').postId, p.id);
    const inChallenges = await listTab(me, 'challenges');
    assert.deepEqual(inChallenges.map((n) => [n.type, n.tab, n.challengeId]), [['challenge', 'challenges', challenge.id]]);
    // With no tab named, the first one.
    assert.equal((await ok(me, 'notifications', {})).tab, 'activity');

    // Reading one tab leaves the other's count alone.
    assert.deepEqual((await ok(me, 'notificationsRead', { tab: 'activity' })).unread, { activity: 0, challenges: 1, total: 1 });
    assert.ok((await listTab(me, 'activity')).every((n) => n.read === true));
    assert.equal((await listTab(me, 'challenges'))[0].read, false);

    // Undoing a repost takes its notification back.
    await ok(them, 'postRepost', { postId: p.id, on: false });
    await h.until(() => me.got('notificationRemoved', (e) => e.id === `repost_${p.id}_${them.uid}`)[0]);
    assert.deepEqual((await listTab(me, 'activity')).map((n) => n.type).sort(), ['comment', 'follow', 'like', 'reply']);

    assert.deepEqual((await ok(me, 'notificationsRead', { tab: 'challenges' })).unread, { activity: 0, challenges: 0, total: 0 });
    await ok(them, 'challengeCancel', { challengeId: challenge.id });
  });

  test('a direct message is a push only: it is not listed and not counted', async () => {
    const me = h.connect(13);
    const them = h.connect(14);
    me.clear();
    const before = await unread(me);
    const out = await notifications.notify(h.io, me.uid, { type: 'message', actorId: them.uid, key: 'chat1', chatId: 'chat1', text: 'hello' });
    assert.equal(out, null);
    assert.deepEqual(me.got('notification'), []);
    assert.deepEqual(await unread(me), before);
    assert.equal((await h.db().collection('users').doc(me.uid).collection('notifications').doc('message_chat1').get()).exists, false);
  });

  test('notifications stored before the tabs are sorted into them; old "new message" entries are dropped', async () => {
    const me = h.connect(15);
    const list = h.db().collection('users').doc(me.uid).collection('notifications');
    const old = (id, type, extra = {}) =>
      list.doc(id).set({ id, type, actorId: h.person(14).uid, read: false, createdAt: Date.now(), sortKey: id, ...extra });
    await old('1700000000001-aaaaaaaaaaaa', 'like', { postId: '1700000000000-bbbbbbbbbbbb' });
    await old('1700000000002-aaaaaaaaaaaa', 'debate_turn', { debateId: '1700000000000-cccccccccccc' });
    await old('1700000000003-aaaaaaaaaaaa', 'message', { chatId: 'x' });

    assert.deepEqual(await unread(me), { activity: 1, challenges: 1, total: 2 });
    assert.deepEqual((await listTab(me, 'activity')).map((n) => n.type), ['like']);
    assert.deepEqual((await listTab(me, 'challenges')).map((n) => n.type), ['debate_turn']);
    assert.equal((await list.get()).size, 2);
  });

  // ── Mentions ─────────────────────────────────────────────────────────────

  test('what counts as a mention', () => {
    assert.deepEqual(mentions.handlesIn('@Ada_1 and (@bob99), not mail@site.com, not @ab, not @@carl_x. @ADA_1 again'), ['ada_1', 'bob99']);
    assert.deepEqual(mentions.handlesIn('no handles here'), []);
    assert.equal(mentions.handlesIn(Array.from({ length: 30 }, (_, i) => `@person_${i}`).join(' ')).length, mentions.MAX_MENTIONS);
  });

  test('@mentions in a post, a comment and a live message link to the account and notify it', async () => {
    const writer = h.connect(16);
    const ada = h.connect(17);
    const bob = h.connect(18);
    const at = (x) => `@${x.handle}`;

    // A post: real handles (any case) become mentions; unknown ones and my own do nothing.
    const p = await post(writer, `${at(ada).toUpperCase()} and @zz_nobody_zz should read this. So should ${at(writer)}.`);
    assert.deepEqual(p.mentions, [{ handle: ada.handle, userId: ada.uid }, { handle: writer.handle, userId: writer.uid }]);
    const inPost = await h.until(() => ada.notes('mention')[0]);
    assert.deepEqual([inPost.tab, inPost.actor.id, inPost.postId, inPost.commentId], ['activity', writer.uid, p.id, null]);
    assert.deepEqual((await thread(bob, p.id)).post.mentions, p.mentions, 'everyone gets the links');
    await h.sleep(300);
    assert.deepEqual(writer.notes('mention'), [], 'mentioning yourself tells nobody');

    // A comment on Ada's post that mentions Ada and Bob: Ada already gets
    // "commented on your post", so only Bob gets a mention.
    const adasPost = await post(ada, 'Mentions should link to profiles.');
    ada.clear();
    const c = await comment(writer, adasPost.id, `${at(ada)} agreed, and ${at(bob)} said the same.`);
    assert.deepEqual(c.mentions.map((m) => m.userId), [ada.uid, bob.uid]);
    const inComment = await h.until(() => bob.notes('mention')[0]);
    assert.deepEqual([inComment.postId, inComment.commentId], [adasPost.id, c.id]);
    await h.until(() => ada.notes('comment')[0]);
    await h.sleep(300);
    assert.deepEqual(ada.notes('mention'), []);
    assert.deepEqual((await thread(bob, adasPost.id)).items[0].mentions, c.mentions);

    // A reply to Bob that mentions Bob: one notification, the reply.
    bob.clear();
    await comment(writer, adasPost.id, `${at(bob)} see above.`, (await comment(bob, adasPost.id, 'I did say that.')).id);
    await h.until(() => bob.notes('reply')[0]);
    await h.sleep(300);
    assert.deepEqual(bob.notes('mention'), []);

    // A live debate message.
    const topic = await h.useLiveTopic();
    await ok(writer, 'liveSide', { side: 'support' });
    bob.clear();
    const { message } = await ok(writer, 'liveSend', { topicId: topic.id, text: `${at(bob)} is right about this one.` });
    assert.deepEqual(message.mentions, [{ handle: bob.handle, userId: bob.uid }]);
    const inLive = await h.until(() => bob.notes('mention')[0]);
    assert.deepEqual([inLive.topicId, inLive.messageId, inLive.postId], [topic.id, message.id, null]);

    // Someone who blocked the writer is not notified.
    await ok(ada, 'block', { userId: writer.uid });
    ada.clear();
    await post(writer, `${at(ada)} one more.`);
    await h.sleep(500);
    assert.deepEqual(ada.notes('mention'), []);
  });

  // ── Last ─────────────────────────────────────────────────────────────────

  test('the tests leave nothing behind', async () => {
    await debates._idle();
    await h.sleep(1500);
    await h.cleanup();
    assert.deepEqual(await h.leftovers(), {});
  });
});
