// index.js — game-server entry point.
//
// Multi-instance ready: every piece of cross-instance state lives in Redis,
// and Socket.IO emits are routed cluster-wide via @socket.io/redis-adapter.
// See RENDER_DEPLOY.md for the deploy walkthrough and gameStore.js for the
// Redis schema.

const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');

// Touching redisClient first means a missing REDIS_URL fails fast with a
// helpful error before we set up any HTTP listeners.
const { pubClient, subClient } = require('./redisClient');

const GameManager = require('./gameManager');
const Matchmaking = require('./matchmaking');
const DebateLobbyManager = require('./debateLobby');
const store = require('./gameStore');
const coachRoute = require('./coach');
const judgeRoute = require('./judge');
const nextQuestionRoute = require('./nextQuestion');
const rewardsRoute = require('./rewards');
const shopRoute = require('./shop');
const shopRotation = require('./shopRotation');
const leaderboardRoute = require('./leaderboard');
const social = require('./social');
const { getAuth } = require('./firestoreClient');

const app = express();

// HTTP middleware (used by /coach, /judge — Socket.IO has its
// own CORS).
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_URL || '*',
    methods: ['GET', 'POST'],
    credentials: true
  },
  // Websocket-only — no HTTP-polling fallback.
  //
  // Render does not support sticky sessions; with multiple instances behind
  // its load balancer, polling requests for the same Socket.IO session can
  // land on different instances and the session lookup fails ("Session ID
  // unknown"). Forcing websocket gives every client one long-lived
  // connection that doesn't bounce between instances. The redis-adapter
  // installed below routes emits across instances over Redis pub/sub.
  // The iOS client must match this with .forceWebsockets(true).
  transports: ['websocket'],
  allowUpgrades: false
});

// The redis-adapter routes broadcasts (io.to(...).emit, etc.) and operations
// like fetchSockets() across every instance that's connected to the same
// Redis. Without this, two players on different instances couldn't see
// each other's chat messages.
io.adapter(createAdapter(pubClient, subClient));
console.log('[socket.io] redis adapter installed');

const gameManager = new GameManager(io);
const lobbyManager = new DebateLobbyManager(io, gameManager, null);
const matchmaking = new Matchmaking(gameManager, io, lobbyManager);
lobbyManager.matchmaking = matchmaking;

// Bump this on every deploy-relevant change so `/` confirms what Render runs.
const SERVER_VERSION = 'social-5';

// Health check (also used by Render's healthcheck pings).
app.get('/', (req, res) => {
  res.status(200).json({ status: 'OK', version: SERVER_VERSION });
});

// LLM proxy routes (keys live only in Render env vars).
app.use(coachRoute.makeRouter());
app.use(judgeRoute.makeRouter({ io }));
app.use(nextQuestionRoute.makeRouter());
app.use(rewardsRoute.makeRouter());
app.use(shopRoute.makeRouter());
app.use(leaderboardRoute.makeRouter());

// Seed the cosmetic catalog (if empty) and keep the daily/weekly Spark Shop
// rotations fresh. Deterministic generation means every instance agrees.
shopRotation.scheduleRotations();

// ── Socket identity ────────────────────────────────────────────────────────
// Newer apps send a Firebase ID token in the Socket.IO connect payload
// (`handshake.auth.idToken`); the uid comes from the verified token, never
// from the client's claim. Pre-token builds only send `query.userId`; those
// are still admitted (flagged `authenticated=false`) until the fleet has
// moved on — set REQUIRE_SOCKET_AUTH=true to turn them away.
const REQUIRE_SOCKET_AUTH = process.env.REQUIRE_SOCKET_AUTH === 'true';

io.use(async (socket, next) => {
  const q = socket.handshake.query || {};
  const a = socket.handshake.auth || {};
  const claimed = (typeof q.userId === 'string' && q.userId) || (typeof a.userId === 'string' && a.userId) || null;
  const idToken = (typeof a.idToken === 'string' && a.idToken) || (typeof q.idToken === 'string' && q.idToken) || null;

  if (idToken) {
    const auth = getAuth();
    if (!auth) return next(new Error('auth_unavailable'));
    try {
      const decoded = await auth.verifyIdToken(idToken);
      if (claimed && claimed !== decoded.uid) {
        console.warn(`[auth] uid mismatch: token=${decoded.uid} claimed=${claimed}`);
        return next(new Error('auth_mismatch'));
      }
      socket.data.uid = decoded.uid;
      socket.data.authenticated = true;
      socket.data.email = typeof decoded.email === 'string' ? decoded.email : null;
      socket.data.emailVerified = decoded.email_verified === true;
      return next();
    } catch (err) {
      const expired = err && err.code === 'auth/id-token-expired';
      return next(new Error(expired ? 'auth_expired' : 'auth_invalid'));
    }
  }

  if (REQUIRE_SOCKET_AUTH || !claimed) {
    return next(new Error('auth_required'));
  }
  socket.data.uid = claimed;
  socket.data.authenticated = false;
  return next();
});

io.on('connection', async (socket) => {
  const userId = socket.data.uid;
  socket.userId = userId;

  // Social features (profiles, feed, comments, challenges, one-on-one
  // debates, the daily live debate, messages, notifications — see social/).
  // Registered before the awaits below because the app asks for its session
  // the instant it connects; a listener added later would miss that request.
  social.register(io, socket, userId);

  // Record what this build supports (see gameStore.setClientCaps). Older
  // apps send neither field.
  const hs = socket.handshake.query || {};
  const appVersion = typeof hs.appVersion === 'string' ? hs.appVersion.slice(0, 20) : null;
  const serverTurns = hs.serverTurns === '1' || hs.serverTurns === 'true';
  // Private Support/Oppose selection lobby (see debateLobby.js). Only builds
  // that handle lobbyCreated for topic debates send this.
  const sideSelect = hs.sideSelect === '1' || hs.sideSelect === 'true';
  // Tie-break overtime (see judge.js maybeStartOvertime): one extra turn
  // each after a judged tie. Only builds that handle `overtimeStarted` and
  // the 10-turn schedule send this.
  const overtime = hs.overtime === '1' || hs.overtime === 'true';
  store.setClientCaps(userId, { appVersion, serverTurns, sideSelect, overtime, at: Date.now() }).catch((err) => {
    console.error('[connection] setClientCaps failed:', err.message);
  });

  console.log(`Player connected: socket.id=${socket.id}, userId=${userId} auth=${socket.data.authenticated ? 'token' : 'legacy'} app=${appVersion || 'legacy'} serverTurns=${serverTurns} sideSelect=${sideSelect} overtime=${overtime}`);

  // Every socket joins this user's personal room. All cross-instance
  // emits to a specific user go through `io.to(userRoom(uid)).emit(...)`,
  // which is delivered by the redis-adapter to whichever instance owns
  // the live socket. Never let a Redis hiccup here abort the handler
  // before the event listeners below are registered (the socket would stay
  // connected but deaf).
  try {
    await socket.join(`user:${userId}`);
    await store.setPlayerOnline(userId);
  } catch (err) {
    console.error('[connection] join/online failed:', err.message);
  }

  // If this user already has an active game (e.g. they had a transient
  // blip and Socket.IO auto-reconnected, possibly to a DIFFERENT instance
  // than before), reattach this fresh socket to the game room and cancel
  // the grace-period timer so the other player never sees a "disconnected"
  // notice.
  try {
    if (await gameManager.reattachSocket(userId, socket)) {
      console.log(`  ↳ reattached to active game for userId=${userId}`);
    } else if (await lobbyManager.reattachLobby(userId, socket)) {
      console.log(`  ↳ reattached to active lobby for userId=${userId}`);
    } else {
      // No live game. If one ENDED while they were offline (grace-timer
      // forfeit, or the opponent quit while they were backgrounded), tell
      // this socket so the app can leave the dead debate screen. Delivered
      // once; clients that don't know the event ignore it.
      const notice = await store.takeEndedNotice(userId);
      if (notice) {
        console.log(`  ↳ delivering gameEnded notice userId=${userId} gameId=${notice.gameId} reason=${notice.reason}`);
        socket.emit('gameEnded', notice);
      }
    }
  } catch (err) {
    console.error('[connection] reattach failed:', err.message);
  }

  // Client thinks it's mid-debate (e.g. app came back from the background)
  // and asks whether that game is still alive. If it is, the connection
  // handler above already reattached — nothing to do. If not, answer with
  // gameEnded so the client exits instead of debating an empty room.
  socket.on('resumeGame', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const askedGameId = typeof payload?.gameId === 'string' ? payload.gameId : null;
    if (!askedGameId) return;
    try {
      const liveGameId = await store.getPlayerGame(userId);
      if (liveGameId === askedGameId && (await store.loadGameState(askedGameId))) {
        return; // still live; reattach already happened on connect
      }
      const stored = await store.takeEndedNotice(userId);
      const notice = stored && stored.gameId === askedGameId
        ? stored
        : {
            gameId: askedGameId,
            reason: 'not_found',
            kind: 'disconnected',
            message: 'This debate has already ended.'
          };
      console.log(`[resumeGame] userId=${userId} gameId=${askedGameId} → gameEnded reason=${notice.reason}`);
      socket.emit('gameEnded', notice);
    } catch (err) {
      console.error('[resumeGame] failed:', err.message);
    }
  });

  socket.on('findMatch', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const gameType = payload?.gameType || 'religion'; // Default to "Trending in the USA"
    try {
      await store.touchPlayerOnline(userId);
      // Already mid-debate (e.g. the app was closed and reopened)? Put the
      // player back into their live game instead of matching a new one —
      // rematching would restart the debate.
      if (await gameManager.reattachSocket(userId, socket)) {
        console.log(`[findMatch] ${userId} already in a game — reattached instead of rematching`);
        return;
      }
      await matchmaking.addPlayer(socket, gameType, userId, payload || {});
    } catch (err) {
      console.error('[findMatch] failed:', err.message);
      socket.emit('matchmakingStatus', { status: 'error', error: 'Internal error' });
    }
  });

  // AI debates: pick the question BEFORE the game exists so the client can
  // show it on the Support/Oppose selection screen. The pick is stashed on
  // this socket and reused by the matchWithAI that follows, so the player
  // debates exactly the question they saw.
  socket.on('previewAIQuestion', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const gameType = payload?.gameType || 'religion';
    const philosopher = payload?.philosopher || null;
    try {
      await store.touchPlayerOnline(userId);
      const preview = await gameManager.previewAIQuestion(userId, gameType, philosopher);
      socket.data.aiQuestionPreview = { gameType, philosopher, ...preview };
      socket.emit('aiQuestionPreview', {
        gameType,
        question: preview.question,
        topicTitle: preview.topicTitle,
      });
    } catch (err) {
      console.error('[previewAIQuestion] failed:', err.message);
      socket.data.aiQuestionPreview = null;
      socket.emit('aiQuestionPreview', { gameType, question: null });
    }
  });

  socket.on('matchWithAI', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const gameType = payload?.gameType || 'religion';
    // Server-side stash only — never trust a preview sent in the payload.
    const stored = socket.data.aiQuestionPreview || null;
    const preview =
      stored &&
      stored.gameType === gameType &&
      (stored.philosopher || null) === (payload?.philosopher || null)
        ? stored
        : null;
    socket.data.aiQuestionPreview = null;
    try {
      await store.touchPlayerOnline(userId);
      // Same rejoin guard as findMatch: never spin up a second game for a
      // player whose debate is still live.
      if (await gameManager.reattachSocket(userId, socket)) {
        console.log(`[matchWithAI] ${userId} already in a game — reattached instead of rematching`);
        return;
      }
      await matchmaking.removePlayer(userId);
      await gameManager.createAIGame(userId, gameType, { ...(payload || {}), preview });
      socket.emit('matchmakingStatus', { status: 'aiMatched', gameType });
    } catch (err) {
      console.error('[matchWithAI] failed:', err.message);
      socket.emit('matchmakingStatus', { status: 'error', error: 'Could not start AI debate' });
    }
  });

  socket.on('submitLobbySelection', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const lobbyId = payload?.lobbyId;
    const position = payload?.position;
    if (!lobbyId || !position) {
      socket.emit('lobbyError', { error: 'lobbyId and position are required' });
      return;
    }
    try {
      const result = await lobbyManager.submitSelection(userId, lobbyId, position);
      if (!result.ok) {
        socket.emit('lobbyError', { lobbyId, error: result.error });
      }
    } catch (err) {
      console.error('[submitLobbySelection] failed:', err.message);
      socket.emit('lobbyError', { error: 'Internal error' });
    }
  });

  socket.on('makeMove', async (data) => {
    const moveData = Array.isArray(data) ? data[0] : data;
    console.log('Received makeMove from', userId, '(socket:', socket.id, ') data:', JSON.stringify(moveData));
    try {
      await gameManager.handleMove(userId, moveData);
    } catch (err) {
      console.error('[makeMove] failed:', err.message);
    }
  });

  socket.on('chatMessage', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    try {
      await gameManager.handleChat(userId, payload);
    } catch (err) {
      console.error('[chatMessage] failed:', err.message);
    }
  });

  // A player ended their turn early (Finish Turn button) — echo to the whole
  // game room so both clients jump their local clocks in lockstep.
  socket.on('finishTurn', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    try {
      await gameManager.handleFinishTurn(userId, payload);
    } catch (err) {
      console.error('[finishTurn] failed:', err.message);
    }
  });

  // AI debates: the client asks for the AI's reply partway through the AI's
  // turn in the fixed turn schedule (so the AI "thinks" before answering).
  socket.on('requestAIReply', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    try {
      await gameManager.handleAIReplyRequest(userId, payload);
    } catch (err) {
      console.error('[requestAIReply] failed:', err.message);
    }
  });

  socket.on('leaveGame', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    const reason = payload?.reason || 'Player has disconnected';
    console.log(`[leaveGame] userId=${userId} reason=${reason} gameId=${payload?.gameId || 'none'}`);
    try {
      await matchmaking.removePlayer(userId);
      await gameManager.handleLeaveGame(userId, reason);
    } catch (err) {
      console.error('[leaveGame] failed:', err.message);
    }
  });

  socket.on('passMatch', async (data) => {
    const payload = Array.isArray(data) ? data[0] : data;
    console.log(`[passMatch] userId=${userId} gameId=${payload?.gameId || 'none'}`);
    try {
      await gameManager.handlePassMatch(userId, payload?.gameId);
    } catch (err) {
      console.error('[passMatch] failed:', err.message);
    }
  });

  socket.on('disconnect', async () => {
    console.log(`Player disconnected: userId=${userId}, socket.id=${socket.id}`);
    try {
      // Best-effort: drop them from the matchmaking queue so we don't
      // try to match against a phantom userId. handleDisconnect schedules
      // the grace-period timer; if the user reconnects within that
      // window (possibly to another instance), the timer is cancelled.
      await store.clearPlayerOnline(userId);
      await matchmaking.removePlayer(userId, { keepLobby: true });
      await gameManager.handleDisconnect(userId);
    } catch (err) {
      console.error('[disconnect] failed:', err.message);
    }
  });
});

// Background work for the social features: one-on-one debate deadlines,
// reminders and AI-judge verdicts, challenge expiry and the midnight topic
// change. Every instance runs it; Redis locks keep each step from
// happening twice.
social.start(io);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
