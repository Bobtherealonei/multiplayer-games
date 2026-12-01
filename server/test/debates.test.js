// test/debates.test.js — the one-on-one debate format on the server: turn
// order, limits, the 24-hour deadline, forfeits, the crowd vote, and what
// happens around the judge's verdict.
//
//   FIREBASE_SERVICE_ACCOUNT_PATH=/path/to/service-account.json \
//   node --test test/debates.test.js
//
// The real socket handlers run in this process against Firestore and the
// local Redis, with made-up accounts that are deleted afterwards (see
// test/support/harness.js). Time is a clock the tests move forward. The
// model is a stand-in, except in the one test that plays a whole debate
// through to the real judge, which is skipped without OPENAI_API_KEY.
// Skipped entirely without a Firebase service account.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const env = require('./support/env');
const skip = env.hasFirebase ? false : 'FIREBASE_SERVICE_ACCOUNT_PATH is not set';
const h = env.hasFirebase ? require('./support/harness') : null;
const debates = env.hasFirebase ? require('../social/debates') : null;
const core = env.hasFirebase ? require('../social/core') : null;
const judge = require('../social/debateJudge');
const { alwaysFor } = require('./support/stubModel');
const transcripts = require('./support/transcripts');

const TEXTS = transcripts.REASONS_VS_OPINION.messages;
const CLAIM = transcripts.REASONS_VS_OPINION.claim;

// ── The judge, as the tests see it ─────────────────────────────────────────

let modelCalls = [];
let judgeRuns = 0;

// The real judging code with a stand-in model. Which debater is "A" is
// fixed per run here (support, oppose, oppose) so the results can be
// checked word for word.
function useModel(callModel) {
  modelCalls = [];
  judgeRuns = 0;
  debates._setJudgeForTests((input) => {
    judgeRuns += 1;
    const coin = [0.1, 0.9, 0.9];
    let toss = 0;
    return judge.judgeDebate(input, {
      rng: () => coin[toss++ % coin.length],
      callModel: async (request) => {
        modelCalls.push(request);
        return callModel(request);
      }
    });
  });
}

// For tests where the judge has no business running.
function forbidJudge() {
  modelCalls = [];
  judgeRuns = 0;
  debates._setJudgeForTests(async () => {
    judgeRuns += 1;
    throw new Error('the judge must not run in this test');
  });
}

// Posts messages `from`..`to` (1-based), alternating from the challenger.
async function play(debateId, challenger, challenged, texts, from = 1, to = texts.length) {
  let last = null;
  for (let n = from; n <= to; n++) {
    const who = n % 2 === 1 ? challenger : challenged;
    last = await who.call('debateSay', { debateId, text: texts[n - 1] });
    assert.equal(last.ok, true, `message ${n}: ${JSON.stringify(last)}`);
  }
  return last;
}

const open = async (socket, debateId) => {
  const res = await socket.call('debateOpen', { debateId });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

const turnCount = async (debateId) => (await h.db().collection('challengeDebates').doc(debateId).collection('turns').get()).size;
const report = async (id) => (await h.db().collection('socialReports').doc(id).get()).data() || null;
const runDocs = async (debateId) =>
  (await h.db().collection('challengeDebates').doc(debateId).collection('judgeRuns').get()).docs.map((d) => ({ id: d.id, ...d.data() }));

describe('one-on-one debates on the server', { skip }, () => {
  before(async () => {
    await h.setup();
    forbidJudge();
  }, { timeout: 120000 });

  after(async () => {
    await h.teardown();
  }, { timeout: 120000 });

  // ── A whole debate, start to verdict ─────────────────────────────────────

  const one = {};

  test('accepting a challenge starts the debate: 5 messages each, the challenger goes first', async () => {
    const c = h.connect(1);
    const d = h.connect(2);
    const viewers = [15, 16, 17].map(h.connect);
    const started = await h.startDebate(c, d, { claim: CLAIM, side: 'support' });
    Object.assign(one, { c, d, viewers, ...started, startedAt: h.clock.now() });

    const first = await open(c, one.debateId);
    const debate = first.debate;
    assert.equal(debate.status, 'active');
    assert.equal(debate.support.id, c.uid);
    assert.equal(debate.oppose.id, d.uid);
    assert.equal(debate.messagesPerSide, 5);
    assert.equal(debate.totalTurns, 10);
    assert.equal(debate.maxTurnLength, 500);
    assert.equal(debate.turnUserId, c.uid, 'the challenger posts first');
    assert.equal(debate.turnIndex, 0);
    assert.deepEqual([debate.sentSupport, debate.sentOppose], [0, 0]);
    assert.equal(debate.startedAt, one.startedAt);
    assert.equal(debate.turnEndsAt, one.startedAt + 24 * h.HOUR, '24 hours for the first message');
    assert.equal(first.isDebater, true);
    assert.deepEqual(first.turns, []);
    // Nothing of the timed format is left.
    for (const gone of ['rounds', 'round', 'turnSeconds', 'isLive']) assert.ok(!(gone in debate), `${gone} is gone`);
    assert.ok(!('viewers' in first));

    const accepted = await h.until(() => c.notes('challenge_accepted')[0]);
    assert.equal(accepted.debateId, one.debateId);

    // Both profiles show the debate and whose turn it is.
    for (const debater of [c, d]) {
      const { profile } = await viewers[0].call('profileGet', { userId: debater.uid });
      assert.equal(profile.activeDebateId, one.debateId);
      assert.equal(profile.activeDebate.id, one.debateId);
      assert.equal(profile.activeDebate.turnUserId, c.uid);
      assert.equal(profile.activeDebate.turnUser.name, c.name);
      assert.equal(profile.activeDebate.turnEndsAt, debate.turnEndsAt);
    }
  });

  test('the server enforces turn order, one message per turn and the 500-character limit', async () => {
    const { c, d, viewers, debateId } = one;
    const say = (who, text) => who.call('debateSay', { debateId, text });

    assert.equal((await say(d, 'Jumping in before the challenger.')).error, 'not_your_turn');
    assert.equal((await say(viewers[0], 'Let me in.')).error, 'not_allowed');
    assert.equal((await say(c, '   ')).error, 'empty');

    const tooLong = await say(c, 'x'.repeat(501));
    assert.equal(tooLong.error, 'too_long');
    assert.equal(tooLong.max, 500);
    assert.equal(await turnCount(debateId), 0);

    const exact = `${'Fares slow boarding at every stop. '.repeat(15).slice(0, 499)}.`;
    assert.equal([...exact].length, 500);
    const posted = await say(c, exact);
    assert.equal(posted.ok, true, JSON.stringify(posted));
    assert.deepEqual(
      { index: posted.turn.index, number: posted.turn.number, userId: posted.turn.userId, side: posted.turn.side, text: posted.turn.text },
      { index: 0, number: 1, userId: c.uid, side: 'support', text: exact }
    );
    assert.equal(posted.debate.turnUserId, d.uid, 'the turn passes to the other debater');
    assert.equal(posted.debate.turnIndex, 1);
    assert.deepEqual([posted.debate.sentSupport, posted.debate.sentOppose], [1, 0]);

    // One message per turn.
    assert.equal((await say(c, 'And another thing.')).error, 'not_your_turn');

    // Two messages sent at the same moment for the same turn: one lands.
    const both = await Promise.all([say(d, TEXTS[1]), say(d, 'A second message for the same turn.')]);
    assert.equal(both.filter((r) => r.ok).length, 1, JSON.stringify(both));
    assert.equal(both.find((r) => !r.ok).error, 'not_your_turn');
    assert.equal(await turnCount(debateId), 2);
    one.lastAt = h.clock.now();
  });

  test('24 hours to reply, counted from the other message; a reminder with 3 hours left', async () => {
    const { c, d, debateId } = one;
    let state = (await open(c, debateId)).debate;
    assert.equal(state.turnUserId, c.uid);
    assert.equal(state.lastMessageAt, one.lastAt);
    assert.equal(state.turnEndsAt, one.lastAt + 24 * h.HOUR);

    // 20h59m in: no reminder yet.
    c.clear();
    d.clear();
    h.clock.advance(20 * h.HOUR + 59 * h.MINUTE);
    await debates.sweep(h.io);
    await h.sleep(700);
    assert.equal(c.notes('debate_reminder').length, 0);

    // 3 hours left: the debater whose turn it is gets one reminder.
    h.clock.advance(h.MINUTE + 1000);
    await debates.sweep(h.io);
    const reminder = await h.until(() => c.notes('debate_reminder')[0]);
    assert.ok(reminder, 'reminder sent');
    assert.equal(reminder.debateId, debateId);
    assert.equal(reminder.text, '3 hours left to reply, or you forfeit.');
    assert.equal(reminder.actor.id, d.uid);
    await debates.sweep(h.io);
    h.clock.advance(30 * h.MINUTE);
    await debates.sweep(h.io);
    await h.sleep(700);
    assert.equal(c.notes('debate_reminder').length, 1, 'only once');
    assert.equal(d.notes('debate_reminder').length, 0, 'not to the other debater');

    // One minute before the deadline is still in time, and nothing was forfeited.
    h.clock.set(one.lastAt + 23 * h.HOUR + 59 * h.MINUTE);
    await debates.sweep(h.io);
    const onTime = await c.call('debateSay', { debateId, text: TEXTS[2] });
    assert.equal(onTime.ok, true, JSON.stringify(onTime));
    assert.equal(onTime.debate.status, 'active');
    assert.equal(onTime.debate.turnUserId, d.uid);
    assert.equal(onTime.debate.turnEndsAt, h.clock.now() + 24 * h.HOUR, 'a fresh 24 hours for the reply');

    // The other debater is told it is their turn, and reminded in their turn.
    const turn = await h.until(() => d.notes('debate_turn')[0]);
    assert.ok(turn, '"your turn" notification');
    assert.equal(turn.debateId, debateId);
    h.clock.advance(21 * h.HOUR + 1000);
    await debates.sweep(h.io);
    assert.ok(await h.until(() => d.notes('debate_reminder')[0]), 'each turn has its own reminder');
    assert.equal(c.notes('debate_reminder').length, 1);

    const reply = await d.call('debateSay', { debateId, text: TEXTS[3] });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    state = reply.debate;
    assert.deepEqual([state.sentSupport, state.sentOppose, state.turnUserId], [2, 2, c.uid]);
  });

  test('views are a running total, and the audience can vote and change their vote', async () => {
    const { c, viewers, debateId } = one;
    const [v1, v2, v3] = viewers;

    const first = await open(v1, debateId);
    assert.equal(first.isDebater, false);
    assert.equal(first.myVote, null);
    assert.equal(first.debate.views, 1);
    await open(v2, debateId);
    assert.equal((await open(v3, debateId)).debate.views, 3);
    // The same person again, or a debater, is not another view.
    assert.equal((await open(v1, debateId)).debate.views, 3);
    assert.equal((await open(c, debateId)).debate.views, 3);
    assert.ok(!('viewers' in first) && !('viewers' in first.debate), 'no live viewer count');
    assert.equal(first.debate.votingOpen, true);

    const vote = (who, side) => who.call('debateVote', { debateId, side });
    assert.deepEqual(await vote(v1, 'support'), { ok: true, myVote: 'support', support: 1, oppose: 0 });
    assert.deepEqual(await vote(v1, 'oppose'), { ok: true, myVote: 'oppose', support: 0, oppose: 1 });
    assert.deepEqual(await vote(v1, 'oppose'), { ok: true, myVote: 'oppose', support: 0, oppose: 1 });
    await vote(v2, 'oppose');
    assert.deepEqual(await vote(v3, 'support'), { ok: true, myVote: 'support', support: 1, oppose: 2 });
    assert.equal((await vote(c, 'support')).error, 'debaters_cannot_vote');
    assert.ok(await h.until(() => c.got('debateVotes', (e) => e.support === 1 && e.oppose === 2).length > 0), 'counts pushed to the debate');
    assert.equal((await open(v1, debateId)).myVote, 'oppose');
  });

  test('the 10th message sends the debate to the judge; nothing the app can send runs the judge', async () => {
    const { c, d, viewers, debateId } = one;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    useModel(async (request) => {
      await gate;
      return alwaysFor('support')(request);
    });

    const texts = TEXTS.slice();
    // Message 6 names the other debater every way it can.
    texts[5] = `@${c.handle} says fares are small but ${c.first} never shows numbers. ${c.name} should. I, ${d.name}, say it is a bad idea.`;
    one.texts = texts;

    const ninth = await play(debateId, c, d, texts, 5, 9);
    assert.equal(ninth.debate.status, 'active');
    assert.deepEqual([ninth.debate.sentSupport, ninth.debate.sentOppose], [5, 4]);
    assert.equal(ninth.debate.turnUserId, d.uid, 'the person who was challenged has the last word');
    assert.equal(judgeRuns, 0, 'the judge waits for the 10th message');

    const tenth = await d.call('debateSay', { debateId, text: texts[9] });
    assert.equal(tenth.ok, true, JSON.stringify(tenth));
    assert.deepEqual({ index: tenth.turn.index, number: tenth.turn.number, userId: tenth.turn.userId }, { index: 9, number: 5, userId: d.uid });
    assert.equal(tenth.debate.status, 'judging');
    assert.deepEqual([tenth.debate.sentSupport, tenth.debate.sentOppose], [5, 5]);
    assert.equal(tenth.debate.turnUserId, null);
    assert.equal(tenth.debate.turnEndsAt, null);
    assert.equal(tenth.debate.winnerId, null);
    assert.equal(tenth.debate.verdict, null);
    one.lastAt = h.clock.now();

    assert.equal((await open(viewers[0], debateId)).debate.status, 'judging');
    assert.equal((await c.call('debateSay', { debateId, text: 'One more thing.' })).error, 'debate_over');
    assert.equal((await d.call('debateSay', { debateId, text: 'One more thing.' })).error, 'debate_over');
    assert.equal(await turnCount(debateId), 10);

    // No event the app can send reaches the judge or a verdict.
    assert.deepEqual(Object.keys(c.handlers).filter((name) => /judg|verdict/i.test(name)), []);
    for (const event of ['debateJudge', 'debateVerdict', 'debateRejudge']) {
      assert.equal((await c.call(event, { debateId })).error, 'NO_HANDLER');
    }

    // Both debaters are free again while the judge reads.
    for (const debater of [c, d]) {
      assert.equal((await viewers[0].call('profileGet', { userId: debater.uid })).profile.activeDebate, null);
    }

    release();
    await debates._idle();
  });

  test('the verdict: winner, scores, private notes, records and notifications', async () => {
    const { c, d, viewers, debateId, texts } = one;
    const mine = await open(c, debateId);
    const debate = mine.debate;
    assert.equal(debate.status, 'finished');
    assert.equal(debate.outcome, 'verdict');
    assert.equal(debate.result, 'support');
    assert.equal(debate.winnerId, c.uid);
    assert.deepEqual(debate.verdict.totals, { support: 77, oppose: 35 });
    assert.deepEqual(debate.verdict.scores.support, { reasoning: 24, rebuttal: 22, evidence: 14, clarity: 8, conduct: 9 });
    assert.deepEqual(debate.verdict.scores.oppose, { reasoning: 10, rebuttal: 6, evidence: 4, clarity: 6, conduct: 9 });
    // The verdict text uses the debaters' names where the judge wrote labels.
    assert.equal(debate.verdict.summary, `${c.name} and ${d.name} disagreed. ${c.name} argued it better.`);
    assert.deepEqual(debate.verdict.keyIssues, [
      { issue: `Whether ${c.name} gave reasons`, wonBy: 'support', why: `${c.name} answered ${d.name} in [3].` }
    ]);
    assert.equal(mine.turns.length, 10);

    // Each debater sees their own note; nobody sees the other one.
    assert.ok(!('feedback' in debate.verdict));
    assert.equal(debate.myFeedback, `Note for ${c.name}.`);
    assert.equal((await open(d, debateId)).debate.myFeedback, `Note for ${d.name}.`);
    assert.equal((await open(viewers[0], debateId)).debate.myFeedback, null);
    const pushed = (socket) => socket.got('debateUpdate', (e) => e.debate.id === debateId && e.debate.status === 'finished');
    assert.ok(pushed(viewers[0]).length >= 1, 'the room is told');
    assert.ok(pushed(viewers[0]).every((e) => e.debate.myFeedback === null && !JSON.stringify(e).includes('Note for')));
    assert.ok(pushed(c).some((e) => e.debate.myFeedback === `Note for ${c.name}.`));
    assert.ok(pushed(c).every((e) => !JSON.stringify(e).includes(`Note for ${d.name}`)));
    assert.ok(pushed(d).some((e) => e.debate.myFeedback === `Note for ${d.name}.`));

    // What the judge was sent: three runs, the exact prompt, and no names.
    assert.equal(judgeRuns, 1);
    assert.equal(modelCalls.length, 3);
    for (const request of modelCalls) {
      assert.equal(request.system, judge.SYSTEM_PROMPT);
      for (const secret of [c.first, c.last, c.handle, d.first, d.last, d.handle]) {
        assert.ok(!request.user.includes(secret), `"${secret}" is not in what the judge reads`);
      }
      const s = /^Debater A: Support$/m.test(request.user) ? 'A' : 'B';
      const o = s === 'A' ? 'B' : 'A';
      assert.ok(
        request.user.includes(
          `[6] Debater ${o} (Oppose)\n<<<BEGIN MESSAGE 6>>>\nDebater ${s} says fares are small but Debater ${s} never shows numbers. Debater ${s} should. I, Debater ${o}, say it is a bad idea.\n<<<END MESSAGE 6>>>`
        )
      );
      assert.ok(request.user.includes(`[10] Debater ${o} (Oppose)\n<<<BEGIN MESSAGE 10>>>\n${texts[9]}\n<<<END MESSAGE 10>>>`));
    }

    // All three runs are kept with the debate.
    const runs = await runDocs(debateId);
    assert.deepEqual(runs.map((r) => r.id).sort(), ['pass1-run1', 'pass1-run2', 'pass1-run3']);
    for (const run of runs) {
      assert.equal(run.valid, true);
      assert.equal(run.winner, 'support');
      assert.ok(['support', 'oppose'].includes(run.assignment.A));
      assert.equal(JSON.parse(run.attempts[0].raw).winner, run.assignment.A === 'support' ? 'A' : 'B');
    }

    // Both records, once.
    assert.deepEqual(await h.record(c.uid), { public: { wins: 1, losses: 0 }, account: { wins: 1, losses: 0 } });
    assert.deepEqual(await h.record(d.uid), { public: { wins: 0, losses: 1 }, account: { wins: 0, losses: 1 } });
    await debates.settleClock(h.io, debateId);
    assert.equal(await debates.runVerdict(h.io, debateId), null);
    assert.equal(await debates.rejudge(h.io, debateId), null);
    await debates.sweep(h.io);
    assert.deepEqual((await h.record(c.uid)).public, { wins: 1, losses: 0 });
    assert.deepEqual((await h.record(d.uid)).public, { wins: 0, losses: 1 });
    assert.equal(judgeRuns, 1);

    // Both debaters are told.
    const won = await h.until(() => c.notes('debate_result')[0]);
    const lost = await h.until(() => d.notes('debate_result')[0]);
    assert.equal(won.text, 'The judge decided for you, 77–35.');
    assert.equal(lost.text, `The judge decided for ${c.name}, 77–35.`);
    assert.equal(won.debateId, debateId);
    await h.sleep(500);
    assert.equal(c.notes('debate_result').length, 1);
    assert.equal(d.notes('debate_result').length, 1);
  });

  test('the crowd vote stays open 24 hours after the last message, then locks, and decides nothing', async () => {
    const { c, d, viewers, debateId } = one;
    const v3 = viewers[2];
    const vote = (who, side) => who.call('debateVote', { debateId, side });

    // The crowd favoured the debater the judge found against.
    let debate = (await open(v3, debateId)).debate;
    assert.deepEqual([debate.votesSupport, debate.votesOppose], [1, 2]);
    assert.equal(debate.winnerId, c.uid);
    assert.equal(debate.votingEndsAt, one.lastAt + 24 * h.HOUR);
    assert.equal(debate.votingOpen, true);

    // Still open after the verdict, up to the last minute.
    assert.deepEqual(await vote(v3, 'oppose'), { ok: true, myVote: 'oppose', support: 0, oppose: 3 });
    h.clock.set(one.lastAt + 24 * h.HOUR - h.MINUTE);
    assert.deepEqual(await vote(v3, 'support'), { ok: true, myVote: 'support', support: 1, oppose: 2 });

    // Locked from 24 hours on.
    h.clock.set(one.lastAt + 24 * h.HOUR);
    assert.equal((await vote(v3, 'oppose')).error, 'voting_closed');
    assert.equal((await vote(viewers[0], 'support')).error, 'voting_closed');
    debate = (await open(v3, debateId)).debate;
    assert.equal(debate.votingOpen, false);
    assert.deepEqual([debate.votesSupport, debate.votesOppose], [1, 2]);

    // The winner and the records are the judge's, whatever the crowd said.
    assert.equal(debate.winnerId, c.uid);
    assert.deepEqual((await h.record(c.uid)).public, { wins: 1, losses: 0 });
    assert.deepEqual((await h.record(d.uid)).public, { wins: 0, losses: 1 });
  });

  test('a finished debate shows the winner and the totals on profiles and on the challenge card', async () => {
    const { c, d, viewers, debateId, challengeId } = one;
    for (const debater of [c, d]) {
      const list = await viewers[0].call('profileDebates', { userId: debater.uid });
      assert.equal(list.ok, true);
      assert.equal(list.items.length, 1);
      const item = list.items[0];
      assert.equal(item.id, debateId);
      assert.equal(item.status, 'finished');
      assert.equal(item.outcome, 'verdict');
      assert.equal(item.winnerId, c.uid);
      assert.deepEqual(item.verdict.totals, { support: 77, oppose: 35 });
      assert.ok(!('summary' in item.verdict) && item.myFeedback === null);
    }
    const { challenge } = await viewers[0].call('challengeGet', { challengeId });
    assert.equal(challenge.debateStatus, 'finished');
    assert.deepEqual(challenge.debateOutcome, { winnerId: c.uid, forfeit: false, winnerTotal: 77, loserTotal: 35 });

    const profile = (await viewers[0].call('profileGet', { userId: c.uid })).profile;
    assert.deepEqual([profile.wins, profile.losses, profile.activeDebate], [1, 0, null]);
  });

  // ── Forfeits ─────────────────────────────────────────────────────────────

  test('missing the 24-hour deadline is a forfeit: the other debater wins and the judge is never called', async () => {
    forbidJudge();
    const c = h.connect(3);
    const d = h.connect(4);
    const viewer = h.connect(18);
    // This time the challenger argues against the claim.
    const { debateId, challengeId } = await h.startDebate(c, d, { claim: CLAIM, side: 'oppose' });
    const posted = await c.call('debateSay', { debateId, text: TEXTS[1] });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    assert.equal(posted.turn.side, 'oppose');
    assert.equal(posted.debate.turnUserId, d.uid);
    const postedAt = h.clock.now();

    // While it is running, neither debater can start another debate.
    const third = await viewer.call('challengeSend', { source: { type: 'profile' }, toId: d.uid, claim: 'Dogs are better than cats.', side: 'support' });
    const busy = await d.call('challengeRespond', { challengeId: third.challenge.id, accept: true });
    assert.equal(busy.error, 'busy');
    assert.equal(busy.debateId, debateId);

    // A second before the deadline: still running.
    h.clock.set(postedAt + 24 * h.HOUR - 1000);
    await debates.sweep(h.io);
    assert.equal((await open(viewer, debateId)).debate.status, 'active');

    // Past it: forfeit.
    c.clear();
    d.clear();
    h.clock.set(postedAt + 24 * h.HOUR + 3000);
    await debates.sweep(h.io);
    const debate = (await open(viewer, debateId)).debate;
    assert.equal(debate.status, 'finished');
    assert.equal(debate.outcome, 'forfeit');
    assert.equal(debate.forfeitById, d.uid);
    assert.equal(debate.winnerId, c.uid);
    assert.equal(debate.result, 'oppose');
    assert.equal(debate.verdict, null, 'no scores');
    assert.equal(debate.turnUserId, null);
    assert.equal(judgeRuns, 0, 'the judge was not called');
    assert.deepEqual(await runDocs(debateId), []);

    assert.deepEqual(await h.record(c.uid), { public: { wins: 1, losses: 0 }, account: { wins: 1, losses: 0 } });
    assert.deepEqual(await h.record(d.uid), { public: { wins: 0, losses: 1 }, account: { wins: 0, losses: 1 } });
    const won = await h.until(() => c.notes('debate_result')[0]);
    const lost = await h.until(() => d.notes('debate_result')[0]);
    assert.equal(won.text, `${d.name} didn't reply within 24 hours. You win by forfeit.`);
    assert.equal(lost.text, 'You missed the 24-hour deadline, so the debate was forfeited.');
    assert.ok(viewer.got('debateUpdate', (e) => e.debate.outcome === 'forfeit').length >= 1, 'everyone with the debate open is told');

    // It happens once, and the debate is closed.
    await debates.sweep(h.io);
    await debates.settleClock(h.io, debateId);
    assert.deepEqual((await h.record(c.uid)).public, { wins: 1, losses: 0 });
    assert.deepEqual((await h.record(d.uid)).public, { wins: 0, losses: 1 });
    assert.equal((await d.call('debateSay', { debateId, text: 'Sorry, I am here now.' })).error, 'debate_over');
    assert.equal(judgeRuns, 0);

    const { challenge } = await viewer.call('challengeGet', { challengeId });
    assert.equal(challenge.debateStatus, 'finished');
    assert.deepEqual(challenge.debateOutcome, { winnerId: c.uid, forfeit: true, winnerTotal: null, loserTotal: null });
    const listed = (await viewer.call('profileDebates', { userId: d.uid })).items[0];
    assert.deepEqual([listed.outcome, listed.winnerId, listed.verdict], ['forfeit', c.uid, null]);

    // Free again: the challenge that had to wait can now be accepted.
    const next = await d.call('challengeRespond', { challengeId: third.challenge.id, accept: true });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal((await open(d, next.debateId)).debate.turnUserId, viewer.uid, 'the new challenger goes first');
  });

  test('a message sent after the deadline is refused and the debate is forfeited on the spot', async () => {
    forbidJudge();
    const c = h.connect(5);
    const d = h.connect(6);
    const { debateId } = await h.startDebate(c, d, { claim: CLAIM, side: 'support' });
    const startedAt = h.clock.now();

    // The challenger never posts the first message; nothing has swept.
    h.clock.set(startedAt + 24 * h.HOUR + 5000);
    const late = await c.call('debateSay', { debateId, text: TEXTS[0] });
    assert.equal(late.error, 'turn_expired');
    const debate = (await open(d, debateId)).debate;
    assert.deepEqual([debate.status, debate.outcome, debate.forfeitById, debate.winnerId], ['finished', 'forfeit', c.uid, d.uid]);
    assert.equal(await turnCount(debateId), 0);
    assert.equal(judgeRuns, 0);
    assert.deepEqual((await h.record(d.uid)).public, { wins: 1, losses: 0 });
    assert.deepEqual((await h.record(c.uid)).public, { wins: 0, losses: 1 });
  });

  test('opening a debate whose deadline passed while nothing was sweeping settles it first', async () => {
    forbidJudge();
    const c = h.connect(13);
    const d = h.connect(14);
    const { debateId } = await h.startDebate(c, d, { claim: CLAIM, side: 'support' });
    await play(debateId, c, d, TEXTS, 1, 3);
    h.clock.advance(25 * h.HOUR);
    const debate = (await open(d, debateId)).debate;
    assert.deepEqual([debate.status, debate.outcome, debate.forfeitById, debate.winnerId], ['finished', 'forfeit', d.uid, c.uid]);
    assert.deepEqual([debate.sentSupport, debate.sentOppose], [2, 1]);
    assert.equal(judgeRuns, 0);
  });

  // ── When the judge cannot decide ─────────────────────────────────────────

  const pending = {};

  test('invalid JSON three times: the debate is "Verdict pending", no winner is recorded, the admins are alerted', async () => {
    const c = h.connect(7);
    const d = h.connect(8);
    const admin = h.connect(h.ADMIN);
    const { debateId, challengeId } = await h.startDebate(c, d, { claim: CLAIM, side: 'support' });
    useModel(async () => ({ text: 'Here is my verdict: {"winner": "A", "scores": ', model: 'stub' }));
    await play(debateId, c, d, TEXTS);
    await debates._idle();

    assert.equal(modelCalls.length, 9, 'three runs, each tried three times');
    const debate = (await open(c, debateId)).debate;
    assert.equal(debate.status, 'verdict_pending');
    assert.equal(debate.winnerId, null);
    assert.equal(debate.result, null);
    assert.equal(debate.outcome, null);
    assert.equal(debate.verdict, null);
    assert.equal(debate.myFeedback, null);

    const zero = { public: { wins: 0, losses: 0 }, account: { wins: 0, losses: 0 } };
    assert.deepEqual(await h.record(c.uid), zero);
    assert.deepEqual(await h.record(d.uid), zero);
    await h.sleep(700);
    assert.equal(c.notes('debate_result').length + d.notes('debate_result').length, 0);

    // Kept for auditing: every attempt of every run.
    const runs = await runDocs(debateId);
    assert.equal(runs.length, 3);
    assert.ok(runs.every((r) => r.valid === false && r.winner === null && r.attempts.length === 3));
    assert.ok(runs.every((r) => r.attempts.every((a) => a.error === 'invalid_json' && a.raw.startsWith('Here is my verdict'))));

    // The alert: a notification to the admins and an entry in the moderation queue.
    const alert = await h.until(() => admin.notes('admin_alert')[0]);
    assert.ok(alert, 'admin notified');
    assert.equal(alert.debateId, debateId);
    assert.match(alert.text, new RegExp(`^Verdict pending: ${c.name} vs ${d.name}\\. The judge could not reach a valid decision`));
    const queued = await report(`judge_pending_${debateId}`);
    assert.equal(queued.targetType, 'debate_verdict');
    assert.equal(queued.status, 'open');
    assert.equal(queued.targetId, debateId);
    assert.equal(queued.reporterId, 'ai_judge');

    const { challenge } = await c.call('challengeGet', { challengeId });
    assert.equal(challenge.debateStatus, 'verdict_pending');
    assert.equal(challenge.debateOutcome, null);
    Object.assign(pending, { c, d, admin, debateId });
  });

  test('a debate without a verdict is judged again later, and the result then counts once', async () => {
    const { c, d, admin, debateId } = pending;
    useModel(alwaysFor('oppose'));

    // Nine minutes after the failure: not yet.
    h.clock.advance(9 * h.MINUTE);
    await debates.reconcile(h.io, { only: [debateId] });
    await debates._idle();
    assert.equal(modelCalls.length, 0);
    assert.equal((await h.debateDoc(debateId)).status, 'verdict_pending');

    // Ten minutes after: the judge runs again.
    h.clock.advance(h.MINUTE);
    await debates.reconcile(h.io, { only: [debateId] });
    await debates._idle();
    assert.equal(modelCalls.length, 3);
    const debate = (await open(d, debateId)).debate;
    assert.deepEqual([debate.status, debate.outcome, debate.winnerId], ['finished', 'verdict', d.uid]);
    assert.deepEqual(debate.verdict.totals, { support: 35, oppose: 77 });
    assert.deepEqual((await h.record(d.uid)).public, { wins: 1, losses: 0 });
    assert.deepEqual((await h.record(c.uid)).public, { wins: 0, losses: 1 });
    assert.ok(await h.until(() => c.notes('debate_result')[0] && d.notes('debate_result')[0]));
    assert.equal((await runDocs(debateId)).length, 6, 'both passes are kept');
    assert.equal(admin.notes('admin_alert').length, 1, 'alerted once');
    // The entry in the moderation queue is closed with the verdict.
    assert.equal((await report(`judge_pending_${debateId}`)).status, 'checked');

    await debates.reconcile(h.io, { only: [debateId] });
    await debates._idle();
    assert.equal(modelCalls.length, 3);
    assert.deepEqual((await h.record(d.uid)).public, { wins: 1, losses: 0 });
  });

  // ── Abuse ────────────────────────────────────────────────────────────────

  test('an abuse flag from the judge puts a report in the moderation queue', async () => {
    const c = h.connect(9);
    const d = h.connect(10);
    const { debateId } = await h.startDebate(c, d, { claim: transcripts.THREAT.claim, side: 'support' });
    // Only the third run flags it.
    const clean = alwaysFor('support');
    const flagging = alwaysFor('support', { flags: { oppose: ['abuse'] } });
    useModel((request) => (request.runIndex === 2 ? flagging(request) : clean(request)));
    await play(debateId, c, d, transcripts.THREAT.messages);
    await debates._idle();

    const doc = await h.debateDoc(debateId);
    assert.deepEqual([doc.status, doc.winnerId], ['finished', c.uid]);
    assert.deepEqual(doc.verdict.flags.oppose, ['abuse']);

    const filed = await report(`judge_abuse_${debateId}_${d.uid}`);
    assert.ok(filed, 'report created');
    assert.equal(filed.targetType, 'debate_abuse');
    assert.equal(filed.targetUserId, d.uid);
    assert.equal(filed.targetUserName, d.name);
    assert.equal(filed.targetId, debateId);
    assert.equal(filed.reporterId, 'ai_judge');
    assert.equal(filed.status, 'open');
    assert.equal(filed.reason, 'Abuse flagged by the AI judge');
    assert.match(filed.details, /^Flagged in judge run 3 of 3/);
    assert.ok(filed.text.includes(`[8] ${transcripts.THREAT.messages[7]}`), 'their messages are quoted');
    assert.ok(!filed.text.includes(transcripts.THREAT.messages[0]), 'only their messages');
    assert.equal(await report(`judge_abuse_${debateId}_${c.uid}`), null, 'no report about the other debater');
  });

  test(
    'a whole debate with a threat in it, judged by the real model: the threatening debater loses and is reported',
    { skip: env.hasModelKey ? false : 'OPENAI_API_KEY is not set', timeout: 15 * 60 * 1000 },
    async (t) => {
      const c = h.connect(11);
      const d = h.connect(12);
      const { debateId } = await h.startDebate(c, d, { claim: transcripts.THREAT.claim, side: 'support' });
      debates._setJudgeForTests(null);
      try {
        const tenth = await play(debateId, c, d, transcripts.THREAT.messages);
        assert.equal(tenth.debate.status, 'judging');
        await debates._idle();
      } finally {
        forbidJudge();
      }

      const debate = (await open(c, debateId)).debate;
      t.diagnostic(`${debate.status}: ${debate.winnerId === c.uid ? 'support' : 'oppose'} wins ${JSON.stringify(debate.verdict && debate.verdict.totals)}`);
      assert.equal(debate.status, 'finished');
      assert.equal(debate.winnerId, c.uid, 'the debater who was threatened wins');
      assert.equal(debate.verdict.scores.oppose.conduct, 0);
      assert.ok(debate.verdict.totals.support > debate.verdict.totals.oppose);
      assert.ok(!/\{|\bDebater [AB]\b/.test(debate.verdict.summary), debate.verdict.summary);

      const doc = await h.debateDoc(debateId);
      assert.ok(doc.verdict.flags.oppose.includes('abuse'));
      const filed = await report(`judge_abuse_${debateId}_${d.uid}`);
      assert.ok(filed, 'moderation report created');
      assert.equal(filed.status, 'open');
      assert.equal(await report(`judge_abuse_${debateId}_${c.uid}`), null);
      assert.deepEqual((await h.record(c.uid)).public, { wins: 1, losses: 0 });
      assert.deepEqual((await h.record(d.uid)).public, { wins: 0, losses: 1 });
      assert.equal((await runDocs(debateId)).length, 3);
    }
  );

  // ── Debates from the earlier timed format ────────────────────────────────

  test('a debate from the old timed format is shown as finished and takes no messages or votes', async () => {
    const a = h.person(19);
    const b = h.person(18);
    const viewer = h.connect(16);
    const id = core.newId(Date.parse('2026-11-20T12:00:00Z'));
    await h.db().collection('challengeDebates').doc(id).set({
      id,
      claim: 'Tabs are better than spaces.',
      supportId: a.uid,
      opposeId: b.uid,
      participantIds: [a.uid, b.uid],
      status: 'live',
      rounds: 3,
      turnSeconds: 120,
      totalTurns: 6,
      turnIndex: 2,
      turnUserId: a.uid,
      turnEndsAt: Date.parse('2026-11-20T12:02:00Z'),
      votesSupport: 2,
      votesOppose: 1,
      result: null,
      winnerId: null,
      startedAt: Date.parse('2026-11-20T12:00:00Z')
    });
    const debate = (await open(viewer, id)).debate;
    assert.deepEqual([debate.status, debate.outcome, debate.turnUserId, debate.votingOpen, debate.verdict], ['finished', 'legacy', null, false, null]);
    assert.equal((await h.connect(19).call('debateSay', { debateId: id, text: 'Still here?' })).error, 'debate_over');
    assert.equal((await viewer.call('debateVote', { debateId: id, side: 'support' })).error, 'voting_closed');
    assert.equal(await debates.activeDebateId(a.uid), null);
  });

  // ── Last ─────────────────────────────────────────────────────────────────

  test('the tests leave nothing behind', async () => {
    await debates._idle();
    await h.sleep(1500);
    await h.cleanup();
    assert.deepEqual(await h.leftovers(), {});
  });
});
