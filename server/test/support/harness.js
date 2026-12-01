// test/support/harness.js — runs the real social handlers in this process
// with stand-in sockets, for the debate, challenge and notification tests.
//
// What it touches:
//   • Redis: always the local one (or TEST_REDIS_URL), and only keys that
//     start with "tstest:". The server's own REDIS_URL is never used.
//   • Firestore: the project the service account points at. Every document
//     it writes belongs to made-up accounts (ids starting "zzDebateTestU")
//     and is deleted again by `cleanup`. No real account is read, written or
//     notified, and the admins are replaced by a made-up one.
//   • The live debate: the tests never post in the real topic of the day.
//     `useLiveTopic` points the server (in this process only) at a made-up
//     day, 2099-12-31, which `cleanup` deletes.
//
// The test files share these accounts, so they must run one at a time
// (`npm test` passes --test-concurrency=1).
//
// Needs FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_JSON.

const env = require('./env');

process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379';
process.env.REDIS_KEY_PREFIX = 'tstest:';

const redisClient = require('../../redisClient');
const { getDb, getAdmin } = require('../../firestoreClient');
const socialConfig = require('../../socialConfig');
const social = require('../../social');
const debates = require('../../social/debates');
const dailyTopic = require('../../dailyTopic');

if (redisClient.KEY_PREFIX !== 'tstest:') throw new Error('The tests only run with the "tstest:" Redis prefix.');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

// ── Made-up people ─────────────────────────────────────────────────────────

const FIRST = ['Quinn', 'Rory', 'Tamsin', 'Leopold', 'Marisol', 'Dashiell', 'Ottilie', 'Barnaby', 'Calista', 'Fergus',
  'Imogen', 'Lachlan', 'Sunniva', 'Thaddeus', 'Odalys', 'Peregrine', 'Rosalind', 'Septimus', 'Winifred', 'Zebedee'];
const LAST = ['Testerly', 'Sampleton', 'Mockford', 'Fixturely', 'Stubbins', 'Harnessby', 'Probewell', 'Checkley', 'Assertson', 'Dryrunner',
  'Casework', 'Suiteham', 'Specwright', 'Runwell', 'Viewerson', 'Onlooker', 'Bystander', 'Watchwell', 'Gallery', 'Overseer'];
const PEOPLE = FIRST.length;
const ADMIN = PEOPLE; // the last one stands in for the admins

const person = (n) => ({
  uid: `zzDebateTestU${n}`,
  name: `${FIRST[n - 1]} ${LAST[n - 1]}`,
  first: FIRST[n - 1],
  last: LAST[n - 1],
  handle: `zzd_${FIRST[n - 1].toLowerCase()}`
});

// ── The clock the debates run on ───────────────────────────────────────────

let now = Date.now();
const clock = {
  now: () => now,
  advance(ms) {
    now += ms;
    return now;
  },
  set(ms) {
    now = ms;
    return now;
  }
};

// ── Stand-in socket.io ─────────────────────────────────────────────────────

const sockets = new Set();
function chain(rooms, except) {
  return {
    to(room) {
      return chain(new Set([...rooms, room]), except);
    },
    emit(event, payload) {
      for (const s of sockets) {
        if (s === except) continue;
        if ([...rooms].some((r) => s.rooms.has(r))) s.received.push({ event, payload });
      }
    }
  };
}
const io = { to: (room) => chain(new Set([room]), null), local: { to: (room) => chain(new Set([room]), null) } };

/** A signed-in connection for made-up person `n`. */
function connect(n) {
  const who = person(n);
  const s = {
    ...who,
    id: `sock_${Math.random().toString(36).slice(2)}`,
    data: { uid: who.uid, authenticated: true, email: null, emailVerified: false },
    rooms: new Set(),
    handlers: {},
    received: [],
    on(event, fn) {
      (this.handlers[event] = this.handlers[event] || []).push(fn);
    },
    join(room) {
      this.rooms.add(room);
      return Promise.resolve();
    },
    leave(room) {
      this.rooms.delete(room);
      return Promise.resolve();
    },
    emit(event, payload) {
      this.received.push({ event, payload });
    },
    to(room) {
      return chain(new Set([room]), this);
    },
    // Sends an event the way the app does and resolves with the ack.
    call(event, payload) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: 'TEST_TIMEOUT' }), 60000);
        if (!this.handlers[event]) {
          clearTimeout(timer);
          return resolve({ ok: false, error: 'NO_HANDLER' });
        }
        this.handlers[event][0]([payload || {}], (body) => {
          clearTimeout(timer);
          resolve(body);
        });
      });
    },
    got(event, pred = () => true) {
      return this.received.filter((r) => r.event === event && pred(r.payload)).map((r) => r.payload);
    },
    notes(type) {
      return this.got('notification', (n) => n.item.type === type).map((n) => n.item);
    },
    clear() {
      this.received = [];
    }
  };
  sockets.add(s);
  social.register(io, s, who.uid);
  return s;
}

// ── Helpers ────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `fn` returns something truthy, and returns it. */
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() >= end) return value;
    await sleep(100);
  }
}

const db = () => getDb();
const debateDoc = async (id) => (await db().collection('challengeDebates').doc(id).get()).data();

/** Wins and losses on the public profile and on the account. */
async function record(uid) {
  const [pub, user] = await Promise.all([db().collection('publicProfiles').doc(uid).get(), db().collection('users').doc(uid).get()]);
  const of = (snap) => ({ wins: snap.get('debateWins') || 0, losses: snap.get('debateLosses') || 0 });
  return { public: of(pub), account: of(user) };
}

/** `challenger` challenges `challenged` from their profile; `challenged` accepts. */
async function startDebate(challenger, challenged, { claim, side = 'support' }) {
  const sent = await challenger.call('challengeSend', { source: { type: 'profile' }, toId: challenged.uid, claim, side });
  if (!sent.ok) throw new Error(`challengeSend failed: ${JSON.stringify(sent)}`);
  const accepted = await challenged.call('challengeRespond', { challengeId: sent.challenge.id, accept: true });
  if (!accepted.ok) throw new Error(`challengeRespond failed: ${JSON.stringify(accepted)}`);
  return { challengeId: sent.challenge.id, debateId: accepted.debateId };
}

// ── The live debate ────────────────────────────────────────────────────────

const LIVE_TOPIC = {
  id: '2099-12-31',
  statement: 'Test topic: a test should clean up after itself',
  category: 'other',
  endsAt: Date.UTC(2100, 0, 1)
};
let realTodayTopic = null;

/** Makes "today's live debate" a made-up day, for this process only. */
async function useLiveTopic() {
  if (!realTodayTopic) {
    realTodayTopic = dailyTopic.getTodayTopic;
    dailyTopic.getTodayTopic = async () => ({ ...LIVE_TOPIC });
  }
  await db().collection('dailyTopics').doc(LIVE_TOPIC.id).set({ id: LIVE_TOPIC.id, statement: LIVE_TOPIC.statement, socialTest: true });
  return LIVE_TOPIC;
}

function restoreLiveTopic() {
  if (realTodayTopic) dailyTopic.getTodayTopic = realTodayTopic;
  realTodayTopic = null;
}

// ── Data ───────────────────────────────────────────────────────────────────

// Deletes every document of `collection` whose `field` is `value`.
async function deleteWhere(collection, field, value) {
  for (;;) {
    const snap = await db().collection(collection).where(field, '==', value).limit(300).get();
    if (!snap.size) return;
    const batch = db().batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    if (snap.size < 300) return;
  }
}

// Posts by a made-up person with everything under them, and their own
// comments, likes and reposts.
async function deleteContentOf(uid) {
  const mine = await db().collection('posts').where('authorId', '==', uid).get();
  for (const doc of mine.docs) {
    if (doc.get('kind') === 'post') {
      for (const name of ['comments', 'commentLikes', 'postLikes', 'postReposts']) await deleteWhere(name, 'postId', doc.id);
    }
    await doc.ref.delete();
  }
  await deleteWhere('comments', 'authorId', uid);
  for (const name of ['commentLikes', 'postLikes', 'postReposts']) await deleteWhere(name, 'userId', uid);
}

async function seed() {
  const batch = db().batch();
  for (let n = 1; n <= PEOPLE; n++) {
    const p = person(n);
    batch.set(db().collection('users').doc(p.uid), {
      name: p.name,
      username: p.handle,
      usernameLower: p.handle,
      profileComplete: true,
      isTestAccount: true,
      socialTest: true
    });
    batch.set(db().collection('publicProfiles').doc(p.uid), { name: p.name, username: p.handle, bio: '', socialTest: true });
    batch.set(db().collection('usernames').doc(p.handle), { uid: p.uid, socialTest: true });
  }
  await batch.commit();
}

async function debatesOf(uid) {
  const snaps = await Promise.all(
    ['supportId', 'opposeId'].map((field) => db().collection('challengeDebates').where(field, '==', uid).get())
  );
  return snaps.flatMap((s) => s.docs);
}

/** Deletes everything the tests made. */
async function cleanup() {
  for (let n = 1; n <= PEOPLE; n++) {
    const p = person(n);
    for (const doc of await debatesOf(p.uid)) {
      const d = doc.data() || {};
      const reports = [`judge_pending_${doc.id}`, `judge_abuse_${doc.id}_${d.supportId}`, `judge_abuse_${doc.id}_${d.opposeId}`];
      await Promise.all(reports.map((id) => db().collection('socialReports').doc(id).delete()));
      await db().recursiveDelete(doc.ref);
    }
    for (const field of ['fromId', 'toId']) {
      const snap = await db().collection('challenges').where(field, '==', p.uid).get();
      for (const doc of snap.docs) await db().recursiveDelete(doc.ref);
    }
    await deleteContentOf(p.uid);
    await db().recursiveDelete(db().collection('users').doc(p.uid));
    await db().recursiveDelete(db().collection('publicProfiles').doc(p.uid));
    await db().collection('usernames').doc(p.handle).delete();
  }
  await db().recursiveDelete(db().collection('dailyTopics').doc(LIVE_TOPIC.id));
  // Everything the tests put in Redis is under the test prefix.
  const raw = redisClient.client.duplicate({ keyPrefix: '' });
  const keys = await raw.keys('tstest:*');
  for (let i = 0; i < keys.length; i += 500) await raw.del(...keys.slice(i, i + 500));
  raw.disconnect();
}

/** What is still there after `cleanup`: an empty object when all is gone. */
async function leftovers() {
  const out = {};
  const countOf = async (label, query) => {
    const n = (await query.count().get()).data().count;
    if (n) out[label] = n;
  };
  for (let n = 1; n <= PEOPLE; n++) {
    const p = person(n);
    await Promise.all([
      countOf(`debates as support:${n}`, db().collection('challengeDebates').where('supportId', '==', p.uid)),
      countOf(`debates as oppose:${n}`, db().collection('challengeDebates').where('opposeId', '==', p.uid)),
      countOf(`challenges from:${n}`, db().collection('challenges').where('fromId', '==', p.uid)),
      countOf(`challenges to:${n}`, db().collection('challenges').where('toId', '==', p.uid)),
      countOf(`reports about:${n}`, db().collection('socialReports').where('targetUserId', '==', p.uid)),
      countOf(`posts:${n}`, db().collection('posts').where('authorId', '==', p.uid)),
      countOf(`comments:${n}`, db().collection('comments').where('authorId', '==', p.uid)),
      countOf(`post likes:${n}`, db().collection('postLikes').where('userId', '==', p.uid)),
      countOf(`reposts:${n}`, db().collection('postReposts').where('userId', '==', p.uid)),
      countOf(`notifications:${n}`, db().collection('users').doc(p.uid).collection('notifications'))
    ]);
    for (const c of ['users', 'publicProfiles']) {
      if ((await db().collection(c).doc(p.uid).get()).exists) out[`${c}:${n}`] = 1;
    }
  }
  const topic = db().collection('dailyTopics').doc(LIVE_TOPIC.id);
  if ((await topic.get()).exists) out.liveTopic = 1;
  await countOf('live messages', topic.collection('liveMessages'));
  const raw = redisClient.client.duplicate({ keyPrefix: '' });
  const keys = await raw.keys('tstest:*');
  raw.disconnect();
  if (keys.length) out.redisKeys = keys.length;
  return out;
}

// ── Start and stop ─────────────────────────────────────────────────────────

async function setup() {
  const reachable = await Promise.race([redisClient.client.ping().then(() => true, () => false), sleep(4000).then(() => false)]);
  if (!reachable) throw new Error(`Redis is not reachable at ${process.env.REDIS_URL}. Start it (docker compose up -d redis) or set TEST_REDIS_URL.`);
  if (!db()) throw new Error('Firestore is not configured: set FIREBASE_SERVICE_ACCOUNT_PATH.');

  await cleanup();
  await seed();
  // No waiting between audience messages; everything else as shipped.
  socialConfig._setForTests({ debate: { audienceCooldownSeconds: 0 } });
  clock.set(Date.now());
  debates._setClockForTests(clock.now);
  // "The admins" are one made-up account, so no real person is alerted.
  debates._setAdminIdsForTests(() => [person(ADMIN).uid]);
}

async function teardown() {
  try {
    await debates._idle();
    await cleanup();
  } finally {
    social.stop();
    restoreLiveTopic();
    debates._setClockForTests(null);
    debates._setJudgeForTests(null);
    debates._setAdminIdsForTests(null);
    socialConfig._setForTests(null);
    for (const client of [redisClient.client, redisClient.pubClient, redisClient.subClient]) client.disconnect();
    const admin = getAdmin();
    await Promise.all(admin.apps.map((app) => app.delete())).catch(() => {});
  }
}

module.exports = {
  ready: env.hasFirebase,
  hasModelKey: env.hasModelKey,
  HOUR,
  MINUTE,
  ADMIN,
  io,
  clock,
  person,
  connect,
  sleep,
  until,
  db,
  debateDoc,
  record,
  startDebate,
  useLiveTopic,
  setup,
  cleanup,
  leftovers,
  teardown
};
