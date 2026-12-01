// social/notifications.js — the in-app notification list, its unread badges,
// and the matching push notification.
//
//   users/{uid}/notifications/{id}
//     id, type, tab, actorId, read, createdAt (ms), sortKey, tabKey,
//     postId?, commentId?, challengeId?, debateId?, chatId?, topicId?,
//     messageId?, text?
//
// The list has two tabs, each with its own unread count:
//   activity    follow, like, comment, reply, mention, repost
//   challenges  challenge (a request waiting for my answer),
//               challenge_accepted, challenge_declined, challenge_expired,
//               debate_turn, debate_reminder (3 hours left), debate_result,
//               and admin_alert (admins only, no actor)
// A direct message is a push notification only: Chats has its own unread
// count, so `message` is never written to the list.
//
// `tabKey` is "<tab>:<sortKey>", so one tab's page is a range over a single
// field and needs no composite index.
//
// Events that would otherwise pile up (the same person liking and unliking,
// each turn of one debate) pass a `key`: the notification for that key is
// rewritten and bumped to the top instead of a new one being added. A keyed
// notification can also be taken back (`retract`): an unlike, an unfollow,
// a challenge that was answered.
//
// Unread counts are always sent as { activity, challenges, total }.
//
// Socket events:
//   notifications       { tab, cursor? }         → { items, next, unread }
//   notificationsRead   { ids? | tab? | all? }   → { unread }
//   notification        (server → user)          → { item, unread }
//   notificationsUnread (server → user)          → { unread }
//   notificationRemoved (server → user)          → { id, unread }

const core = require('./core');

const PAGE_SIZE = 30;
const UNREAD_CAP = 99;
const MARK_ALL_LIMIT = 400;
const BACKFILL_LIMIT = 300;
const BACKFILL_FLAG_S = 90 * 24 * 60 * 60;
const CHECKED_MAX = 50000;

const TABS = ['activity', 'challenges'];
const TAB_OF = {
  follow: 'activity',
  like: 'activity',
  comment: 'activity',
  reply: 'activity',
  mention: 'activity',
  repost: 'activity',
  challenge: 'challenges',
  challenge_accepted: 'challenges',
  challenge_declined: 'challenges',
  challenge_expired: 'challenges',
  debate_turn: 'challenges',
  debate_reminder: 'challenges',
  debate_result: 'challenges',
  admin_alert: 'challenges'
};
// Sent to the device, never listed.
const PUSH_ONLY = new Set(['message']);
// Types that are no longer written, for notifications stored before the tabs.
const OLD_TAB_OF = { debate_started: 'challenges' };

const validTab = (value) => (TABS.includes(value) ? value : null);
const listRef = (uid) => core.requireDb().collection('users').doc(uid).collection('notifications');
const tabKey = (tab, sortKey) => `${tab}:${sortKey}`;

// ── Notifications stored before the tabs ───────────────────────────────────

const checked = new Set(); // uids this process has already looked at

// Gives each of a person's older notifications its tab, once. Old "new
// message" entries are removed: Chats shows those.
async function ensureTabs(uid) {
  if (checked.has(uid)) return;
  try {
    const flag = `notif:tabs:${uid}`;
    if (!(await core.redis.get(flag))) {
      const snap = await listRef(uid).orderBy('sortKey', 'desc').limit(BACKFILL_LIMIT).get();
      const work = [];
      snap.docs.forEach((doc) => {
        const data = doc.data() || {};
        if (data.tab) return;
        const tab = TAB_OF[data.type] || OLD_TAB_OF[data.type];
        work.push(tab ? doc.ref.update({ tab, tabKey: tabKey(tab, data.sortKey) }) : doc.ref.delete());
      });
      await Promise.allSettled(work);
      await core.redis.set(flag, '1', 'EX', BACKFILL_FLAG_S);
    }
    if (checked.size >= CHECKED_MAX) checked.clear();
    checked.add(uid);
  } catch (err) {
    console.warn('[notifications] tab backfill failed:', err.message);
  }
}

// ── Unread counts ──────────────────────────────────────────────────────────

/** { activity, challenges, total }, each capped at 99. */
async function unreadCounts(uid) {
  await ensureTabs(uid);
  const snaps = await Promise.all(
    TABS.map((tab) => listRef(uid).where('read', '==', false).where('tab', '==', tab).count().get())
  );
  const out = {};
  TABS.forEach((tab, i) => {
    out[tab] = Math.min(snaps[i].data().count, UNREAD_CAP);
  });
  out.total = Math.min(TABS.reduce((sum, tab) => sum + out[tab], 0), UNREAD_CAP);
  return out;
}

async function pushUnread(io, uid) {
  if (io) io.to(core.userRoom(uid)).emit('notificationsUnread', { unread: await unreadCounts(uid) });
}

// ── Push ───────────────────────────────────────────────────────────────────

// Title and body of the push for one notification.
function pushText(n, actor) {
  const who = actor && !actor.missing ? actor.name : 'Someone';
  const quote = n.text ? `: ${core.clip(n.text, 120)}` : '';
  switch (n.type) {
    case 'follow':
      return { title: 'New follower', body: `${who} followed you` };
    case 'like':
      return { title: 'Trendspark', body: `${who} liked your ${n.commentId ? 'comment' : n.topicId ? 'argument' : 'post'}` };
    case 'repost':
      return { title: 'Trendspark', body: `${who} reposted your post` };
    case 'comment':
      return { title: 'New comment', body: `${who} commented${quote}` };
    case 'reply':
      return { title: 'New reply', body: `${who} replied${quote}` };
    case 'mention':
      return { title: 'New mention', body: `${who} mentioned you${quote}` };
    case 'challenge':
      return { title: '1-on-1 challenge', body: `${who} challenged you to a one-on-one debate` };
    case 'challenge_accepted':
      return { title: 'Challenge accepted', body: `${who} accepted. You go first, and you have 24 hours.` };
    case 'challenge_declined':
      return { title: 'Challenge declined', body: `${who} declined your challenge` };
    case 'challenge_expired':
      return { title: 'Challenge expired', body: `${who} didn't answer your challenge in time` };
    case 'debate_turn':
      return { title: 'Your turn', body: `${who} replied. You have 24 hours to answer.` };
    case 'debate_reminder':
      return { title: `Your turn against ${who}`, body: n.text || 'Time is running out to reply, or you forfeit.' };
    case 'debate_result':
      return { title: 'Debate finished', body: n.text || `Your debate with ${who} has ended` };
    case 'admin_alert':
      return { title: 'Trendspark admin', body: n.text || 'Something needs your attention' };
    case 'message':
      return { title: who, body: core.clip(n.text || 'Sent you a message', 200) };
    default:
      return { title: 'Trendspark', body: '' };
  }
}

/**
 * Push notification to the user's device, if they have one registered.
 * Never throws: a missing or stale token just means no push.
 */
async function sendPush(userId, { title, body, data = {} }) {
  try {
    const db = core.requireDb();
    const snap = await db.collection('users').doc(userId).get();
    const token = snap.exists ? String(snap.get('fcmToken') || '').trim() : '';
    if (!token) return false;
    const stringData = {};
    for (const [k, v] of Object.entries(data)) {
      if (v !== null && v !== undefined) stringData[k] = String(v);
    }
    await core.getAdmin().messaging().send({
      token,
      notification: { title: core.clip(title, 120) || 'Trendspark', body: core.clip(body, 240) },
      data: stringData,
      apns: { payload: { aps: { sound: 'default' } } }
    });
    return true;
  } catch (err) {
    console.warn(`[notifications] push to ${userId} failed:`, err.message);
    return false;
  }
}

// ── Writing ────────────────────────────────────────────────────────────────

function wire(data, users) {
  return {
    id: data.id,
    type: data.type,
    tab: data.tab || TAB_OF[data.type] || OLD_TAB_OF[data.type] || 'activity',
    actor: data.actorId ? users.get(data.actorId) || null : null,
    read: data.read === true,
    createdAt: data.createdAt || 0,
    postId: data.postId || null,
    commentId: data.commentId || null,
    challengeId: data.challengeId || null,
    debateId: data.debateId || null,
    chatId: data.chatId || null,
    topicId: data.topicId || null,
    messageId: data.messageId || null,
    text: data.text || null
  };
}

const keyedId = (type, key) => `${type}_${String(key).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200)}`;

/**
 * Adds one notification for `toId`, pushes it to their open sockets and
 * their device. Never throws; a failed notification must not fail the
 * action that caused it.
 *
 * `n`: { type, actorId, key?, postId?, commentId?, challengeId?, debateId?,
 *        chatId?, topicId?, messageId?, text?, push? (false to skip the
 *        device push) }
 */
async function notify(io, toId, n) {
  try {
    if (!toId || !n || toId === n.actorId) return null;
    const tab = TAB_OF[n.type];
    if (!tab && !PUSH_ONLY.has(n.type)) return null;
    if (n.actorId && (await core.blockedBy(toId)).has(n.actorId)) return null;

    const now = Date.now();
    const id = n.key ? keyedId(n.type, n.key) : core.newId(now);
    const sortKey = core.newId(now);
    const data = {
      id,
      type: n.type,
      tab: tab || null,
      actorId: n.actorId || null,
      read: false,
      createdAt: now,
      sortKey,
      tabKey: tab ? tabKey(tab, sortKey) : null,
      postId: n.postId || null,
      commentId: n.commentId || null,
      challengeId: n.challengeId || null,
      debateId: n.debateId || null,
      chatId: n.chatId || null,
      topicId: n.topicId || null,
      messageId: n.messageId || null,
      text: n.text ? core.clip(n.text, 300) : null
    };
    const users = n.actorId ? await core.getUsers([n.actorId]) : new Map();
    const item = wire(data, users);

    if (tab) {
      await listRef(toId).doc(id).set(data);
      if (io) io.to(core.userRoom(toId)).emit('notification', { item, unread: await unreadCounts(toId) });
    }
    if (n.push !== false) {
      const text = pushText(data, item.actor);
      sendPush(toId, {
        ...text,
        data: {
          kind: 'social',
          type: data.type,
          tab,
          notificationId: tab ? id : null,
          postId: data.postId,
          debateId: data.debateId,
          challengeId: data.challengeId,
          chatId: data.chatId,
          topicId: data.topicId,
          userId: data.actorId
        }
      });
    }
    return tab ? item : null;
  } catch (err) {
    console.error('[notifications] notify failed:', err.message);
    return null;
  }
}

// Marks a keyed notification read (the debate was opened) without the user
// having to open the list.
async function markKeyRead(io, userId, type, key) {
  try {
    await listRef(userId).doc(keyedId(type, key)).update({ read: true });
    await pushUnread(io, userId);
  } catch (_) {
    // No such notification: nothing to mark.
  }
}

// Takes back a notification written with `key` (an unlike, an unfollow, a
// challenge that was answered or withdrawn).
async function retract(io, toId, type, key) {
  try {
    const id = keyedId(type, key);
    await listRef(toId).doc(id).delete();
    if (io) io.to(core.userRoom(toId)).emit('notificationRemoved', { id, unread: await unreadCounts(toId) });
  } catch (err) {
    console.warn('[notifications] retract failed:', err.message);
  }
}

// ── Reading ────────────────────────────────────────────────────────────────

// One page of one tab, newest first.
async function list(userId, tab, cursor) {
  await ensureTabs(userId);
  let query = listRef(userId).orderBy('tabKey', 'desc');
  query = cursor ? query.startAfter(tabKey(tab, cursor)) : query.startAt(`${tab}:\uf8ff`);
  const snap = await query.endAt(`${tab}:`).limit(PAGE_SIZE).get();
  const docs = snap.docs.map((d) => d.data() || {});
  const blocked = await core.blockedBy(userId);
  const visible = docs.filter((d) => !d.actorId || !blocked.has(d.actorId));
  const users = await core.getUsers(visible.map((d) => d.actorId));
  return {
    items: visible.map((d) => wire(d, users)),
    next: docs.length === PAGE_SIZE ? docs[docs.length - 1].sortKey : null
  };
}

async function markRead(userId, { ids, tab, all }) {
  let refs = [];
  if (all || tab) {
    let query = listRef(userId).where('read', '==', false);
    if (!all) query = query.where('tab', '==', tab);
    const snap = await query.limit(MARK_ALL_LIMIT).select().get();
    refs = snap.docs.map((d) => d.ref);
  } else if (Array.isArray(ids)) {
    refs = ids
      .filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,260}$/.test(id))
      .slice(0, 100)
      .map((id) => listRef(userId).doc(id));
  }
  // One update per doc rather than a batch: update() refuses a doc that was
  // removed in the meantime, and that must not fail the rest.
  await Promise.allSettled(refs.map((ref) => ref.update({ read: true })));
}

function register({ io, on, userId }) {
  on('notifications', async (payload) => {
    const tab = validTab(payload.tab) || 'activity';
    const cursor = core.optionalId(payload.cursor);
    const [page, unread] = await Promise.all([list(userId, tab, cursor), unreadCounts(userId)]);
    return { tab, ...page, unread };
  });

  on('notificationsRead', async (payload) => {
    await markRead(userId, { ids: payload.ids, tab: validTab(payload.tab), all: payload.all === true });
    const unread = await unreadCounts(userId);
    io.to(core.userRoom(userId)).emit('notificationsUnread', { unread });
    return { unread };
  });
}

module.exports = { register, notify, retract, markKeyRead, sendPush, unreadCounts, TABS };
