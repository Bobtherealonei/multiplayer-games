// scripts/rejudge-debate.js — runs the AI judge again for a one-on-one
// debate that is waiting for a verdict ("Verdict pending"), or whose
// judging was interrupted.
//
// The judge only ever runs on the server. This is the manual way to run it,
// from the server's own shell with the server's environment:
//
//   node --env-file=.env scripts/rejudge-debate.js <debateId>
//
// It needs the same variables the server does: REDIS_URL, the Firebase
// service account, and OPENAI_API_KEY. It does nothing to a debate that
// already has a verdict or ended by forfeit.

const debateId = process.argv[2];
if (!debateId) {
  console.error('Usage: node --env-file=.env scripts/rejudge-debate.js <debateId>');
  process.exit(2);
}

const debates = require('../social/debates');

(async () => {
  const before = await debates.load(debateId);
  console.log(`Debate ${debateId}: status ${before.status}`);
  let after = null;
  if (before.status === 'verdict_pending') after = await debates.rejudge(null, debateId);
  else if (before.status === 'judging') after = await debates.runVerdict(null, debateId);
  else {
    console.log('Nothing to do: this debate is not waiting for a verdict.');
    process.exit(0);
  }
  if (!after) {
    console.log('Not judged: another instance is working on it, or its status changed. Check again in a minute.');
    process.exit(1);
  }
  if (after.status === 'finished') {
    const totals = after.verdict.totals;
    console.log(`Verdict saved: ${after.result} wins, support ${totals.support} – oppose ${totals.oppose}.`);
    process.exit(0);
  }
  console.log(`Still no verdict: ${after.judge && after.judge.lastError}`);
  process.exit(1);
})().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
