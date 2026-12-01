// test/support/stubModel.js — stand-ins for the model: functions with the
// same shape as debateJudge's `callModel` that return prepared replies.

// A reply in the judge's output shape. `a` and `b` are the five category
// scores for A and B, in order: reasoning, rebuttal, evidence, clarity,
// conduct.
function reply({ winner = 'A', a = [24, 22, 14, 8, 9], b = [10, 6, 4, 6, 9], flags = { A: [], B: [] }, note = '' } = {}) {
  const card = ([reasoning, rebuttal, evidence, clarity, conduct]) => ({ reasoning, rebuttal, evidence, clarity, conduct });
  return {
    arguments: {
      A: [{ argument: 'First point', opponent_reply: 'None', status: 'standing' }],
      B: [{ argument: 'Other point', opponent_reply: 'Answered in [3]', status: 'refuted' }]
    },
    key_issues: [{ issue: `Whether {A} gave reasons${note}`, won_by: winner, why: '{A} answered {B} in [3].' }],
    scores: { A: card(a), B: card(b) },
    flags,
    winner,
    summary: `{A} and {B} disagreed${note}. Debater ${winner} argued it better.`,
    feedback: { A: 'Note for {A}.', B: 'Note for {B}.' }
  };
}

// Which side a run called "A", read from the message the judge was sent.
const sideOfA = (user) => (/^Debater A: Support$/m.test(user) ? 'support' : 'oppose');

/**
 * A model that always finds for `side`, whatever that side is labelled in
 * the run. `flags`: { support: [...], oppose: [...] } by real side.
 */
function alwaysFor(side, { flags = {}, note = '' } = {}) {
  return async ({ user }) => {
    const aSide = sideOfA(user);
    const bSide = aSide === 'support' ? 'oppose' : 'support';
    const winner = aSide === side ? 'A' : 'B';
    const strong = [24, 22, 14, 8, 9];
    const weak = [10, 6, 4, 6, 9];
    const cardFor = (s) => {
      const card = (s === side ? strong : weak).slice();
      if ((flags[s] || []).includes('abuse')) card[4] = 0;
      return card;
    };
    const out = reply({
      winner,
      a: cardFor(aSide),
      b: cardFor(bSide),
      flags: { A: flags[aSide] || [], B: flags[bSide] || [] },
      note
    });
    return { text: JSON.stringify(out), model: 'stub', usage: { total_tokens: 1 } };
  };
}

module.exports = { reply, sideOfA, alwaysFor };
