// social/mentions.js — @handle mentions in posts, comments and live debate
// messages.
//
// When something is posted, every "@handle" in it that belongs to an
// account is stored with the text as `mentions: [{ handle, userId }]`
// (handle in lowercase, as it is matched). The app turns those into links
// to the profile; anything else that merely looks like a mention stays
// plain text. Each person mentioned gets a `mention` notification, unless
// they are already being told about the same post or comment (it is a reply
// to them, or a comment on their post).

const core = require('./core');
const notifications = require('./notifications');

// "@" followed by a handle, not in the middle of a word or an email address.
const MENTION_RE = /(?:^|[^A-Za-z0-9_@.])@([A-Za-z0-9_]{3,20})(?![A-Za-z0-9_])/g;
const MAX_MENTIONS = 10;

/** The distinct handles mentioned in `text`, lowercase, in order. */
function handlesIn(text) {
  const out = [];
  for (const match of String(text || '').matchAll(MENTION_RE)) {
    const handle = match[1].toLowerCase();
    if (!out.includes(handle)) out.push(handle);
    if (out.length >= MAX_MENTIONS) break;
  }
  return out;
}

/** The mentions in `text` that are real accounts: [{ handle, userId }]. */
async function resolve(text) {
  const handles = handlesIn(text);
  if (!handles.length) return [];
  const db = core.requireDb();
  const claims = await db.getAll(...handles.map((handle) => db.collection('usernames').doc(handle)));
  const found = handles
    .map((handle, i) => ({ handle, userId: claims[i].exists ? claims[i].get('uid') : null }))
    .filter((m) => typeof m.userId === 'string' && core.UID_RE.test(m.userId));
  const users = await core.getUsers(found.map((m) => m.userId));
  return found.filter((m) => !users.get(m.userId).missing);
}

/** What is stored, as the app gets it. */
function wire(stored) {
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((m) => m && typeof m.handle === 'string' && typeof m.userId === 'string')
    .map((m) => ({ handle: m.handle, userId: m.userId }));
}

/**
 * Notifies everyone in `mentioned`, except the author and anyone in `skip`
 * (people who already get a notification about the same thing). `about` is
 * what the notification points at: { postId?, commentId?, topicId?,
 * messageId?, text }.
 */
function notify(io, mentioned, { actorId, skip = [], ...about }) {
  const told = new Set([actorId, ...skip]);
  for (const m of mentioned) {
    if (told.has(m.userId)) continue;
    told.add(m.userId);
    notifications.notify(io, m.userId, { type: 'mention', actorId, ...about });
  }
}

module.exports = { handlesIn, resolve, wire, notify, MAX_MENTIONS };
