import { Server, Socket } from 'socket.io';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Quiz } from '../models/Quiz';
import { User } from '../models/User';
import { getGlobalConfig } from '../models/AppConfig';
import { GameSession } from '../models/GameSession';
import { WalletTransaction } from '../models/WalletTransaction';
import { setRoomCache, getRoomCache, delRoomCache, withRoomLock } from '../services/redisService';
import { env } from '../config/env';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import { getSafeErrorMessage } from '../middlewares/errorHandler';
import { isTokenRevokedByPasswordChange } from '../middlewares/authMiddleware';
import { censorMessage, validateChatMessage, isChatRateLimited, clearChatRateLimit } from '../utils/chatModeration';
import { deductUserCoinsAtomic } from '../utils/coinHelpers';
import { resolveHostingTier } from '../utils/hostingPricing';
import {
  buildRandomizedQuestions,
  buildTop5Winners,
  cancelAndRefundJackpotRoom,
  emitJackpotLiveUpdate,
  getSessionQuestions,
  notifyJackpotWinnersByEmail,
  rankJackpotPlayers,
  refundSingleJackpotEntry,
  settleEscrowedRoomPayouts
} from '../services/jackpotService';
import { notifyJackpotSeatHolders } from '../services/pushService';

const JWT_SECRET = env.JWT_SECRET;

const sanitizePlayerNickname = (raw: string): string =>
  String(raw || '')
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF<>]/g, '')
    .trim()
    .slice(0, 20);

interface AuthenticatedSocket extends Socket {
  userId?: string;
  userEmail?: string;
}

// Same rationale as sendServerError in errorHandler.ts, applied to socket
// error emits instead of HTTP responses: log the real exception server-side,
// only forward a raw message to the client outside production.
const emitSocketError = (socket: Socket, err: any, context: string) => {
  console.error(`${context}:`, err);
  socket.emit('error', { message: getSafeErrorMessage(err, 'Something went wrong. Please try again.') });
};

// Track active timers by game pin
const activeTimers: { [gamePin: string]: NodeJS.Timeout } = {};

// Per-room coalesced lobby_update broadcast timers. When 100 players join or
// reconnect within a few seconds, coalescing into a 250ms window turns 100
// full-roster broadcasts × 100 recipients (10,000 deliveries) into ~4/sec.
const lobbyUpdateTimers: { [gamePin: string]: NodeJS.Timeout } = {};
const autoNextTimers: { [gamePin: string]: NodeJS.Timeout } = {};
const autoNextDeadlines: { [gamePin: string]: number } = {};
const getReadyTimers: { [gamePin: string]: NodeJS.Timeout } = {};
const getReadyDeadlines: { [gamePin: string]: number } = {};
const answerReviewDeadlines: { [gamePin: string]: number } = {};
const finalPodiumTimers: { [gamePin: string]: NodeJS.Timeout } = {};
const GET_READY_SECONDS = 3;
const ANSWER_REVIEW_SECONDS = 5;
const LOBBY_UPDATE_COALESCE_MS = 250;

const clearAutoNextTimer = (gamePin: string) => {
  if (autoNextTimers[gamePin]) {
    clearTimeout(autoNextTimers[gamePin]);
    delete autoNextTimers[gamePin];
  }
  delete autoNextDeadlines[gamePin];
};

const clearGetReadyTimer = (gamePin: string) => {
  if (getReadyTimers[gamePin]) {
    clearTimeout(getReadyTimers[gamePin]);
    delete getReadyTimers[gamePin];
  }
  delete getReadyDeadlines[gamePin];
};

const clearAnswerReviewState = (gamePin: string) => {
  if (finalPodiumTimers[gamePin]) {
    clearTimeout(finalPodiumTimers[gamePin]);
    delete finalPodiumTimers[gamePin];
  }
  delete answerReviewDeadlines[gamePin];
};

const clampAutoNextDelay = (val: unknown): number => {
  const n = Number(val);
  if (!Number.isFinite(n)) return 5;
  return Math.min(15, Math.max(3, Math.round(n)));
};

const computeOptionCounts = (players: any[], questionIndex: number, options: string[]): number[] => {
  const counts = options.map(() => 0);
  if (!Array.isArray(players) || !options.length) return counts;
  for (const p of players) {
    const ans = Array.isArray(p?.answers)
      ? p.answers.find((a: any) => a.questionIndex === questionIndex)
      : null;
    if (!ans || typeof ans.selectedAnswer !== 'string') continue;
    const idx = options.indexOf(ans.selectedAnswer);
    if (idx !== -1) counts[idx]++;
  }
  return counts;
};

const scheduleLobbyUpdate = (io: Server | undefined | null, gamePin: string) => {
  if (!io) return;
  if (lobbyUpdateTimers[gamePin]) return;

  lobbyUpdateTimers[gamePin] = setTimeout(() => {
    delete lobbyUpdateTimers[gamePin];
    const session = activeSessions[gamePin];
    if (!session) return;
    io.to(`room:${gamePin}`).emit('lobby_update', {
      players: (session.players || []).map((p: any) => ({
        nickname: p.nickname,
        avatar: p.avatar
      }))
    });
  }, LOBBY_UPDATE_COALESCE_MS);
};

// In-memory cache of each active room's quiz document. player_submit_answer
// runs inside a per-room lock (see withRoomLock) that serializes concurrent
// answers, so any awaited work inside it directly multiplies into the queue
// depth — re-fetching the quiz from Mongo on every single answer would mean
// 50 simultaneous answers pay 50 serialized Atlas round-trips back to back.
// The quiz never changes mid-game, so it's fetched once and reused.
const activeQuizzes: { [gamePin: string]: any } = {};

// In-memory cache of each active room's live session state — the same
// reasoning as activeQuizzes above, applied to the session document itself.
// player_join_lobby and player_submit_answer both run their read-modify-write
// inside withRoomLock, so every AWAITED Redis round-trip in there multiplies
// directly into how long the whole queue of concurrent players waits (measured:
// with 100 players, awaiting a Redis get+set per answer serialized out to
// 60-75+ seconds per question and climbing, since the cached payload grows
// every question). Once a room is warm here, reads never hit Redis at all,
// and writes are fired off without being awaited — Redis stays a resilience
// checkpoint (still authoritative for reconnect/restart), not a per-message
// blocking dependency. Safe because this app runs as a single instance; if
// it's ever horizontally scaled, this cache needs to become instance-shared.
const activeSessions: { [gamePin: string]: any } = {};

// Reads the live session for a room, preferring the in-memory cache (always
// current within this process) over Redis/Mongo, and warms the cache on a
// cold read so subsequent calls in the same room skip the network entirely.
const getActiveSession = async (gamePin: string, requiredState?: string): Promise<any | null> => {
  if (activeSessions[gamePin]) {
    return activeSessions[gamePin];
  }
  let session = await getRoomCache(gamePin);
  if (!session) {
    const query: any = { gamePin };
    if (requiredState) {
      query.state = requiredState;
    } else {
      query.state = { $nin: ['FINISHED', 'CANCELLED'] };
    }
    const dbSession = await GameSession.findOne(query).sort({ createdAt: -1 });
    if (dbSession) session = dbSession.toObject();
  }
  if (session) {
    activeSessions[gamePin] = session;
  }
  return session;
};

// Updates the in-memory session cache and fires off a Redis checkpoint write
// without awaiting it — callers inside withRoomLock must not block the lock
// queue on a network round-trip. Mongo remains the durable record (already
// written separately, also non-blocking) and Redis remains the cross-restart
// checkpoint; the in-memory cache is what every read in this process actually
// uses while the room is active.
const syncSession = (gamePin: string, session: any) => {
  activeSessions[gamePin] = session;
  setRoomCache(gamePin, session).catch((err) => console.error(`Redis checkpoint failed for room:${gamePin}:`, err));
};

const clearActiveSession = (gamePin: string) => {
  delete activeSessions[gamePin];
};

// Clears every in-memory trace of a room: the session cache, the quiz cache,
// and any pending question timer. Every place a room can end — the game
// finishing normally, the host closing it, or the inactivity cron force-closing
// an abandoned lobby/match — must call this, or that room's entry (quiz
// document, growing player/answers list) sits in process memory forever until
// the next restart, since these maps are private module state the cron has no
// other way to reach.
export const clearRoomMemory = (gamePin: string) => {
  clearActiveSession(gamePin);
  delete activeQuizzes[gamePin];
  if (activeTimers[gamePin]) {
    clearTimeout(activeTimers[gamePin]);
    delete activeTimers[gamePin];
  }
  if (lobbyUpdateTimers[gamePin]) {
    clearTimeout(lobbyUpdateTimers[gamePin]);
    delete lobbyUpdateTimers[gamePin];
  }
  clearAutoNextTimer(gamePin);
  clearGetReadyTimer(gamePin);
  clearAnswerReviewState(gamePin);
};

// Registers a newly created room (e.g. from the HTTP Jackpot controller) into
// the live in-memory + Redis caches so host/player socket events see it right away.
export const registerActiveRoom = async (gamePin: string, sessionObj: any, quizDoc: any) => {
  await setRoomCache(gamePin, sessionObj);
  activeSessions[gamePin] = sessionObj;
  if (quizDoc) {
    activeQuizzes[gamePin] = quizDoc;
  }
};

// Atomically updates an active LOBBY Jackpot/Creator room's metadata & questions in
// memory + Redis while preserving already-joined players and rejecting if match started.
export const syncUpdatedJackpotLobbyRoom = async (
  io: Server | undefined | null,
  gamePin: string,
  patch: {
    playerLimit: number;
    autoNext: boolean;
    autoNextDelaySeconds: number;
    randomizedQuestions: any[];
    jackpotPatch: Record<string, any>;
  },
  quizDoc?: any
): Promise<boolean> => {
  const applied = await withRoomLock(gamePin, async () => {
    const session = await getActiveSession(gamePin);
    if (!session) return true; // Not cached in memory yet; DB update is authoritative
    if (session.state !== 'LOBBY') return false;

    session.playerLimit = patch.playerLimit;
    session.autoNext = patch.autoNext;
    session.autoNextDelaySeconds = patch.autoNextDelaySeconds;
    session.randomizedQuestions = patch.randomizedQuestions;
    session.jackpot = {
      ...(session.jackpot || {}),
      ...patch.jackpotPatch,
      paidSeatsCount: Math.max(
        Number(session.jackpot?.paidSeatsCount || 0),
        Array.isArray(session.players) ? session.players.length : 0
      )
    };
    if (quizDoc) {
      activeQuizzes[gamePin] = quizDoc;
    }
    syncSession(gamePin, session);
    return true;
  });

  if (applied && io) {
    io.to(`room:${gamePin}`).emit('jackpot_room_updated', {
      gamePin,
      title: patch.jackpotPatch.title,
      isPrivate: Boolean(patch.jackpotPatch.isPrivate),
      prizeType: patch.jackpotPatch.prizeType,
      prizeLabel: patch.jackpotPatch.prizeLabel,
      winnerCount: patch.jackpotPatch.winnerCount,
      prizeBreakdown: patch.jackpotPatch.prizeBreakdown || [],
      entryCostCoins: patch.jackpotPatch.entryCostCoins,
      playerLimit: patch.playerLimit,
      autoNext: patch.autoNext,
      autoNextDelaySeconds: patch.autoNextDelaySeconds,
      totalQuestions: patch.randomizedQuestions.length,
      scheduledAt: patch.jackpotPatch.scheduledAt || null
    });
  }
  return applied;
};

// Synchronizes a player who just paid via the atomic HTTP Jackpot join route
// into the live room cache and broadcasts lobby_update to everyone in the room.
export const syncPaidJackpotPlayerToActiveRoom = async (
  io: Server | undefined | null,
  gamePin: string,
  newPlayer: any
) => {
  const playersList = await withRoomLock(gamePin, async () => {
    const session = await getActiveSession(gamePin);
    if (!session) return null;

    const alreadyPresent = session.players.some(
      (p: any) => p.userId && newPlayer.userId && String(p.userId) === String(newPlayer.userId)
    );
    if (!alreadyPresent) {
      session.players.push({
        ...newPlayer,
        userId: newPlayer.userId ? String(newPlayer.userId) : undefined
      });
      if (session.jackpot) {
        session.jackpot.paidSeatsCount = Math.max(
          (session.jackpot.paidSeatsCount || 0) + 1,
          session.players.length
        );
      }
      syncSession(gamePin, session);
    }

    return session.players.map((p: any) => ({
      nickname: p.nickname,
      avatar: p.avatar
    }));
  });

  if (io && playersList) {
    scheduleLobbyUpdate(io, gamePin);
  }
};

// Cleans up caches/timers and evicts all sockets from an active room.
export const forceCloseActiveRoom = async (
  io: Server | undefined | null,
  gamePin: string,
  message: string
) => {
  await delRoomCache(gamePin);
  clearRoomMemory(gamePin);

  if (!io) return;

  io.to(`room:${gamePin}`).emit('room_closed', { message });

  const roomName = `room:${gamePin}`;
  const activeSocketsInRoom = io.sockets.adapter.rooms.get(roomName);
  if (activeSocketsInRoom) {
    for (const socketId of activeSocketsInRoom) {
      const clientSocket = io.sockets.sockets.get(socketId);
      if (clientSocket) {
        clientSocket.leave(roomName);
      }
    }
  }
};

// Socket.IO's own `.connected` flag only reflects what its heartbeat has
// detected SO FAR — a connection that died without a clean close (phone
// lost signal, wifi dropped) can still read as "connected" for up to the
// full ping interval + timeout (~20s on this server's config) after it
// actually died. For deciding whether a nickname can be reclaimed, that's
// too slow a fallback to lean on alone, so this does a real-time check
// instead: ping the socket and wait briefly for an actual reply.
//
// Deliberately NOT called from inside withRoomLock. A 2.5s wait inside
// the per-room lock would serialize every other action in that room
// behind it — exactly the shape of bug that caused the OOM crash during
// the 100-player load test (a cheap-looking op placed inside the lock
// turning into a pile-up under load). Callers probe here first, outside
// any lock, then re-verify the cheap synchronous flag once inside the
// lock immediately before committing.
const confirmSocketAlive = async (io: Server, socketId: string): Promise<boolean> => {
  const target = io.sockets.sockets.get(socketId);
  if (!target || !target.connected) return false;

  try {
    const acked = await new Promise<boolean>((resolve) => {
      target.timeout(2500).emit('presence_check', (err: any) => resolve(!err));
    });
    if (acked) return true; // confirmed alive — in practice this is near-instant

    // No ack within 2.5s does NOT prove the connection is dead — on the
    // congested shared wifi this app actually runs on (church/school events,
    // many devices on one access point — see the ping/pong timing comment
    // on the Server() config in app.ts), a genuinely-connected client can
    // easily take longer than that without being dead. Treating silence
    // alone as proof of death would let a nickname be reclaimed during
    // ordinary network jitter — a narrower, timing-based version of the
    // exact hijack this whole check exists to prevent. So a timeout only
    // ever defers to Socket.IO's own independent heartbeat verdict, never
    // substitutes for it: if THAT has also concluded the connection is
    // gone by now, trust it; if it still says connected, play it safe.
    return !!io.sockets.sockets.get(socketId)?.connected;
  } catch {
    return true; // fail safe: an error probing is not proof of death
  }
};

export const setupGameSockets = (io: Server) => {
  // Socket auth middleware
  io.use(async (socket: AuthenticatedSocket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (token && typeof token === 'string') {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { id: string; email: string; sid?: string; iat?: number };
        const revoked = await isTokenRevokedByPasswordChange(decoded.id, decoded.iat, decoded.sid);
        if (!revoked) {
          socket.userId = decoded.id;
          socket.userEmail = decoded.email;
        }
      } catch (err) {
        console.log('Socket connection without auth token validation:', socket.id);
      }
    }
    next();
  });

  io.on('connection', (socket: AuthenticatedSocket) => {
    console.log('Client connected:', socket.id);

    // Every authenticated connection joins its own private per-user room,
    // so any server-side code that changes this user's coins/balance can
    // push them a live update regardless of which socket/tab they're on —
    // including cases with no HTTP response to piggyback an update onto,
    // like a Paystack webhook crediting a deposit asynchronously.
    if (socket.userId) {
      socket.join(`user:${socket.userId}`);
    }

    // --- HOST HANDLERS ---

    // 1. Host creates a game lobby
    socket.on('host_create_lobby', async ({
      quizId,
      playerLimitTier,
      scheduledAt
    }: {
      quizId: string;
      playerLimitTier?: number;
      scheduledAt?: string | null;
    }) => {
      try {
        if (!socket.userId) {
          return socket.emit('error', { message: 'Authentication required to host games' });
        }

        let parsedScheduledAt: Date | undefined;
        if (scheduledAt !== undefined && scheduledAt !== null && String(scheduledAt).trim() !== '') {
          const dt = new Date(scheduledAt);
          if (Number.isNaN(dt.getTime())) {
            return socket.emit('error', { message: 'Invalid scheduled start date & time.' });
          }
          const maxFutureMs = 30 * 24 * 60 * 60 * 1000;
          if (dt.getTime() > Date.now() + maxFutureMs) {
            return socket.emit('error', { message: 'Scheduled start time cannot be more than 30 days in the future.' });
          }
          parsedScheduledAt = dt;
        }

        const quiz = await Quiz.findById(quizId);
        if (!quiz) {
          return socket.emit('error', { message: 'Quiz not found' });
        }
        const isJackpotBackedQuiz = Boolean(
          quiz.isJackpot ||
          (await GameSession.exists({ quiz: quiz._id, isJackpot: true }))
        );
        if (isJackpotBackedQuiz) {
          const isCreator = quiz.creator?.toString() === socket.userId;
          const [hasFinishedJackpot, hasUnfinishedOrRefundedJackpot] = await Promise.all([
            GameSession.exists({
              quiz: quiz._id,
              isJackpot: true,
              state: 'FINISHED',
              'jackpot.refundProcessedAt': { $exists: false }
            }),
            GameSession.exists({
              quiz: quiz._id,
              isJackpot: true,
              state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD', 'CANCELLED'] }
            })
          ]);
          if (!isCreator || !hasFinishedJackpot || hasUnfinishedOrRefundedJackpot) {
            return socket.emit('error', {
              message: 'Unplayed, active, or refunded Jackpot quizzes cannot be hosted in a normal room until played and completed.'
            });
          }
        }

        // Fetch system configurations and authoritatively resolve flat room-size tier pricing
        const config = await getGlobalConfig();
        const tierResolution = resolveHostingTier(playerLimitTier, config.hostingTiers);
        if (!tierResolution.ok) {
          return socket.emit('error', { message: tierResolution.message });
        }

        const playerLimit = tierResolution.playerLimit;
        const coinCost = tierResolution.coinCost;

        // Find user and check coins
        const userPreview = await User.findById(socket.userId);
        if (!userPreview) {
          return socket.emit('error', { message: 'Host account not found' });
        }

        if (userPreview.coins < coinCost) {
          return socket.emit('error', { message: `Insufficient coins. This tier requires ${coinCost} coins. Your current balance is ${userPreview.coins} coins.` });
        }

        // Generate a unique 6-digit Game Pin
        let gamePin = Math.floor(100000 + Math.random() * 900000).toString();
        let existingSession = await GameSession.findOne({ gamePin, state: { $nin: ['FINISHED', 'CANCELLED'] } });
        while (existingSession) {
          gamePin = Math.floor(100000 + Math.random() * 900000).toString();
          existingSession = await GameSession.findOne({ gamePin, state: { $nin: ['FINISHED', 'CANCELLED'] } });
        }

        // Deduct coins if cost is greater than 0. Atomic conditional update
        // keeps `coins === paidCoins + bonusCoins` strictly consistent.
        let remainingCoinsAfterHost = userPreview.coins;
        if (coinCost > 0) {
          const deducted = await deductUserCoinsAtomic(socket.userId, coinCost, { paidOnly: false });
          if (!deducted) {
            return socket.emit('error', { message: `Insufficient coins. This tier requires ${coinCost} coins.` });
          }
          remainingCoinsAfterHost = deducted.coins;
          const txn = await WalletTransaction.create({
            user: socket.userId,
            type: 'host_game',
            coinsChange: -coinCost,
            amountMoney: 0,
            description: `Hosted game session for "${quiz.title}" (${playerLimit} players)`,
            status: 'completed'
          });
          emitAdminTransaction(io, txn);
          emitWalletUpdate(io, socket.userId, {
            coins: deducted.coins,
            paidCoins: deducted.paidCoins,
            bonusCoins: deducted.bonusCoins
          });
        }

        // Create the session
        const session = await GameSession.create({
          gamePin,
          host: socket.userId,
          quiz: quizId,
          state: 'LOBBY',
          currentQuestionIndex: 0,
          backgroundMusic: 'off',
          playerLimit,
          ...(parsedScheduledAt ? { scheduledAt: parsedScheduledAt } : {}),
          isLocked: false,
          players: []
        });

        const sessionObj: any = session.toObject();
        // In-memory/cache-only convenience field (never written to Mongo —
        // not part of the schema) so chat messages can label the host by
        // name without a DB lookup on every single message sent.
        sessionObj.hostDisplayName = userPreview.displayName;
        // Seed cache — awaited here since it's once per lobby, not once per
        // player action, so blocking briefly is fine.
        await setRoomCache(gamePin, sessionObj);
        activeSessions[gamePin] = sessionObj;
        activeQuizzes[gamePin] = quiz;

        socket.join(`room:${gamePin}`);
        console.log(`Host created lobby room:${gamePin} (Limit: ${playerLimit}, Coins spent: ${coinCost})`);

        socket.emit('lobby_created', {
          gamePin,
          quizTitle: quiz.title,
          totalQuestions: quiz.questions.length,
          playerLimit,
          coinsDeducted: coinCost,
          remainingCoins: remainingCoinsAfterHost,
          chatEnabled: sessionObj.chatEnabled !== false,
          autoNext: Boolean(sessionObj.autoNext),
          autoNextDelaySeconds: clampAutoNextDelay(sessionObj.autoNextDelaySeconds),
          scheduledAt: sessionObj.scheduledAt || null,
          isLocked: Boolean(sessionObj.isLocked)
        });
      } catch (err: any) {
        emitSocketError(socket, err, 'host_create_lobby');
      }
    });

    // Host configures Manual vs Auto-Next Question progression BEFORE quiz start.
    // Strictly locked for Jackpot/Creator rooms (configured at room creation) and
    // strictly locked once the quiz starts (state !== 'LOBBY').
    socket.on(
      'host_set_auto_next',
      async ({ gamePin, autoNext, autoNextDelaySeconds }: { gamePin: string; autoNext: boolean; autoNextDelaySeconds?: number }) => {
        try {
          const session = await getActiveSession(gamePin, 'LOBBY');
          if (!session) {
            return socket.emit('error', { message: 'Question progression can only be changed before the quiz starts' });
          }
          if (session.host.toString() !== socket.userId) {
            return socket.emit('error', { message: 'Only the host can change lobby settings' });
          }
          if (session.isJackpot) {
            return socket.emit('error', { message: 'Jackpot & Creator progression mode is locked at room creation' });
          }

          const nextAuto = Boolean(autoNext);
          const nextDelay = clampAutoNextDelay(autoNextDelaySeconds ?? session.autoNextDelaySeconds);
          session.autoNext = nextAuto;
          session.autoNextDelaySeconds = nextDelay;

          GameSession.findByIdAndUpdate(session._id, {
            autoNext: nextAuto,
            autoNextDelaySeconds: nextDelay
          }).catch(err => console.error('DB AutoNext Update error:', err));

          syncSession(gamePin, session);

          io.to(`room:${gamePin}`).emit('auto_next_updated', {
            autoNext: nextAuto,
            autoNextDelaySeconds: nextDelay
          });
        } catch (err: any) {
          emitSocketError(socket, err, 'host_set_auto_next');
        }
      }
    );

    // Host changes lobby background music
    socket.on('host_change_lobby_music', async ({ gamePin, lobbyMusic }: { gamePin: string; lobbyMusic: string }) => {
      try {
        const session = await getActiveSession(gamePin);
        if (!session) return;
        if (!socket.userId || session.host?.toString() !== socket.userId) {
          return socket.emit('error', { message: 'Only the host can change lobby music' });
        }

        const safeMusic = typeof lobbyMusic === 'string' && /^(off|song([1-9]|10)\.mp3)$/.test(lobbyMusic) ? lobbyMusic : 'off';
        session.lobbyMusic = safeMusic;
        syncSession(gamePin, session);

        // Broadcast to all players in the lobby room
        io.to(`room:${gamePin}`).emit('lobby_music_changed', { lobbyMusic: safeMusic });
      } catch (e) {
        console.error('Change lobby music error:', e);
      }
    });

    // Host locks or unlocks waiting room to block any new guests from entering
    socket.on('host_toggle_lock', async ({ gamePin, locked }: { gamePin: string; locked: boolean }) => {
      try {
        const session = await getActiveSession(gamePin, 'LOBBY');
        if (!session) {
          return socket.emit('error', { message: 'Room lock can only be changed while waiting in the lobby' });
        }
        if (!socket.userId || session.host?.toString() !== socket.userId) {
          return socket.emit('error', { message: 'Only the host can lock or unlock this room' });
        }
        session.isLocked = Boolean(locked);
        GameSession.findByIdAndUpdate(session._id, { isLocked: session.isLocked })
          .catch(err => console.error('DB Lock Update error:', err));
        syncSession(gamePin, session);
        io.to(`room:${gamePin}`).emit('room_lock_changed', { isLocked: session.isLocked });
      } catch (err: any) {
        emitSocketError(socket, err, 'host_toggle_lock');
      }
    });

    // 2. Host starts the game
    socket.on(
      'host_start_game',
      async ({
        gamePin,
        backgroundMusic,
        autoNext,
        autoNextDelaySeconds,
        overrideSchedule
      }: {
        gamePin: string;
        backgroundMusic?: string;
        autoNext?: boolean;
        autoNextDelaySeconds?: number;
        overrideSchedule?: boolean;
      }) => {
      try {
        const session = await getActiveSession(gamePin, 'LOBBY');

        if (!session) {
          return socket.emit('error', { message: 'Lobby not found or already started' });
        }

        if (session.host.toString() !== socket.userId) {
          return socket.emit('error', { message: 'Only the host can start this game' });
        }

        // Prevent starting a scheduled room before its scheduled start time
        // (strictly locked for Jackpot/Creator rooms; normal hosts must explicitly confirm override)
        const activeSchedAt = session.isJackpot ? session.jackpot?.scheduledAt : session.scheduledAt;
        if (activeSchedAt && (session.isJackpot || !overrideSchedule)) {
          const scheduledMs = new Date(activeSchedAt).getTime();
          const nowMs = Date.now();
          if (!Number.isNaN(scheduledMs) && scheduledMs > nowMs) {
            const remainingSec = Math.ceil((scheduledMs - nowMs) / 1000);
            const days = Math.floor(remainingSec / 86400);
            const hrs = Math.floor((remainingSec % 86400) / 3600);
            const mins = Math.floor((remainingSec % 3600) / 60);
            const secs = remainingSec % 60;
            const parts: string[] = [];
            if (days > 0) parts.push(`${days}d`);
            if (hrs > 0 || days > 0) parts.push(`${hrs}h`);
            if (mins > 0 || hrs > 0 || days > 0) parts.push(`${mins}m`);
            parts.push(`${secs}s`);
            return socket.emit('error', {
              message: `This event is scheduled to start in ${parts.join(' ')}. You cannot start the quiz before the scheduled time.`
            });
          }
        }

        const quiz = await Quiz.findById(session.quiz);
        if (!quiz || quiz.questions.length === 0) {
          return socket.emit('error', { message: 'Quiz questions not found' });
        }
        activeQuizzes[gamePin] = quiz;

        // For Jackpot rooms, freshly randomize question and answer order at start
        // and store it durably on the session so host, players, reconnects, and
        // server-side grading all reference the exact same shuffled sequence.
        if (session.isJackpot) {
          session.randomizedQuestions = buildRandomizedQuestions(
            quiz.questions,
            session.jackpot?.defaultTimeLimit
          );
        }

        const questions = getSessionQuestions(session, quiz);
        if (questions.length === 0) {
          return socket.emit('error', { message: 'Quiz questions not found' });
        }

        // Lock Manual vs Auto-Next progression for the entire match, then enter
        // a 3-second Get Ready countdown so every player can prepare before Q1 starts.
        session.backgroundMusic = backgroundMusic || 'off';
        if (!session.isJackpot) {
          if (typeof autoNext === 'boolean') {
            session.autoNext = autoNext;
          }
          if (autoNextDelaySeconds !== undefined) {
            session.autoNextDelaySeconds = clampAutoNextDelay(autoNextDelaySeconds);
          }
        }
        session.autoNext = Boolean(session.autoNext);
        session.autoNextDelaySeconds = clampAutoNextDelay(session.autoNextDelaySeconds);

        const countdownEndsAt = Date.now() + GET_READY_SECONDS * 1000;
        session.state = 'GET_READY';
        session.currentQuestionIndex = 0;

        const startUpdate: any = {
          state: 'GET_READY',
          currentQuestionIndex: 0,
          backgroundMusic: session.backgroundMusic,
          autoNext: session.autoNext,
          autoNextDelaySeconds: session.autoNextDelaySeconds
        };
        if (session.isJackpot && session.randomizedQuestions) {
          startUpdate.randomizedQuestions = session.randomizedQuestions;
        }
        if (session.isJackpot) {
          startUpdate['jackpot.livePushSent'] = true;
          startUpdate['jackpot.scheduledStartAlertSent'] = true;
        }

        // Update database in background
        GameSession.findByIdAndUpdate(session._id, startUpdate)
          .catch(err => console.error('DB Update error:', err));

        syncSession(gamePin, session);

        if (session.isJackpot) {
          emitJackpotLiveUpdate(io);
          const roomCategory = session.jackpot?.roomCategory === 'creator' ? 'creator' : 'jackpot';
          const title = session.jackpot?.title || (roomCategory === 'creator' ? 'Creator Prize Arena' : 'Jackpot Arena');
          // Immediately notify all paid seat-holders via BOTH PWA Push AND Email that the match is LIVE NOW
          void notifyJackpotSeatHolders(
            String(session._id),
            {
              title: `🚀 LIVE NOW: ${title}`,
              body: `Your reserved match just started! Tap now to jump into PIN ${gamePin}.`,
              url: `/join/jackpot/${gamePin}`,
              tag: `jackpot-live-${gamePin}`,
              renotify: true,
              requireInteraction: true
            },
            {
              stage: 'live',
              roomCategory,
              roomTitle: title,
              prizeLabel: session.jackpot?.prizeLabel || '',
              gamePin,
              scheduledAt: session.jackpot?.scheduledAt
            }
          ).catch((pushErr) => console.error('[JackpotPush] Live kickoff notify error:', pushErr));
        }

        // Broadcast to room that the game has started with the 3s prep countdown
        io.to(`room:${gamePin}`).emit('game_started', {
          autoNext: session.autoNext,
          autoNextDelaySeconds: session.autoNextDelaySeconds,
          questionIndex: 0,
          totalQuestions: questions.length,
          seconds: GET_READY_SECONDS,
          countdownEndsAt
        });

        launchQuestionWithCountdown(io, gamePin, session, questions, 0, countdownEndsAt);

      } catch (err: any) {
        emitSocketError(socket, err, 'host_start_game');
      }
    });

    // 3. Host advances to next question (Manual mode only — locked out in Auto-Next mode)
    socket.on('host_next_question', async ({ gamePin }: { gamePin: string }) => {
      try {
        const session = await getActiveSession(gamePin, 'SCOREBOARD');

        if (!session) {
          return socket.emit('error', { message: 'Game session must be showing the scoreboard to advance' });
        }

        if (session.host.toString() !== socket.userId) {
          return socket.emit('error', { message: 'Only the host can advance the game' });
        }

        if (session.autoNext) {
          return; // Locked in Auto-Next mode — server timer advances automatically
        }

        // Wait until the 5-second Answer Review phase finishes before allowing manual Next
        if (finalPodiumTimers[gamePin] || (answerReviewDeadlines[gamePin] && Date.now() < answerReviewDeadlines[gamePin])) {
          return;
        }

        await advanceToNextQuestion(io, gamePin);
      } catch (err: any) {
        emitSocketError(socket, err, 'host_next_question');
      }
    });

    // 3b. Host closes / aborts the room entirely (Host cancels lobby or clicks Close Room)
    socket.on('host_close_room', async ({ gamePin }: { gamePin: string }) => {
      try {
        const session = await GameSession.findOne({ gamePin });
        if (session) {
          if (!socket.userId || session.host.toString() !== socket.userId) {
            return socket.emit('error', { message: 'Only the host can close this room' });
          }

          if (session.isJackpot && session.state !== 'FINISHED' && session.state !== 'CANCELLED') {
            const reason = session.state === 'LOBBY'
              ? 'Cancelled by admin before start'
              : 'Ended early by admin';
            await cancelAndRefundJackpotRoom(io, { sessionId: String(session._id) }, reason);
            await forceCloseActiveRoom(
              io,
              gamePin,
              'This Jackpot Room was cancelled by the admin. Any entry coins have been automatically refunded to your wallet.'
            );
            console.log(`Admin cancelled Jackpot room:${gamePin} with automatic refunds`);
            return;
          }

          if (!session.isJackpot && session.state !== 'FINISHED') {
            session.state = 'FINISHED';
            session.finishedAt = new Date();
            await session.save();
          }
        }

        await forceCloseActiveRoom(io, gamePin, 'The host has ended this game session.');
        console.log(`Host aborted room:${gamePin}`);
      } catch (err: any) {
        emitSocketError(socket, err, 'host_close_room');
      }
    });

    // --- PLAYER HANDLERS ---

    // 4. Player joins a lobby room
    socket.on('player_join_lobby', async ({
      gamePin,
      nickname,
      avatar,
      rejoinToken
    }: {
      gamePin: string;
      nickname: string;
      avatar: string;
      rejoinToken?: string;
    }) => {
      try {
        const cleanNickname = sanitizePlayerNickname(nickname);
        if (!gamePin || cleanNickname.length < 2 || !avatar) {
          return socket.emit('error', { message: 'Valid PIN, Nickname (min 2 chars), and Avatar are required' });
        }

        // Outside the lock, on purpose (see confirmSocketAlive above): if this
        // nickname currently maps to a socket that LOOKS connected per
        // Socket.IO's cached heartbeat state, actively confirm that in
        // real time before ever taking the room lock. Only runs when the
        // in-memory session is already warm, which it always is for a game
        // that's actually in progress — the only time it's cold is right
        // after a server restart before anyone's touched the room yet.
        const peekSession = activeSessions[gamePin];
        if (peekSession && peekSession.state !== 'LOBBY') {
          const trimmedNickname = cleanNickname.toLowerCase();
          const peekMatch = peekSession.players.find((p: any) => p.nickname.toLowerCase() === trimmedNickname);
          if (peekMatch && peekMatch.socketId && peekMatch.socketId !== socket.id) {
            const stillAlive = await confirmSocketAlive(io, peekMatch.socketId);
            if (stillAlive) {
              return socket.emit('join_failed', { message: 'Nickname is already taken by an active player in this game.' });
            }
          }
        }

        // The read-check-modify-write below must be atomic per room: without the
        // lock, two players joining in the same instant could both read the same
        // pre-join state and each write their own version back, silently dropping
        // whichever player's update got overwritten (and letting the room exceed
        // its player cap, since both reads would see it as not-yet-full).
        const result = await withRoomLock(gamePin, async () => {
          // Not scoped to LOBBY here — an active game must still be found so
          // a returning player (matched below) can rejoin after the server
          // cache is cold (e.g. a restart mid-game), not just while warm.
          const session = await getActiveSession(gamePin);

          if (!session) {
            return { status: 'error' as const, message: 'Active game lobby not found. Check the Game Pin.' };
          }

          // Jackpot rooms require atomic coin payment via POST /api/jackpot/:id/join.
          // Block unpaid / anonymous PIN joins; allow already-paid authenticated
          // players to bind their socket and enter cleanly.
          if (session.isJackpot) {
            if (!socket.userId) {
              return { status: 'join_failed' as const, message: 'Please sign in and join this prize room from the live card.' };
            }
            const joiner = await User.findById(socket.userId).select('isAdmin isSuperAdmin isCreator');
            if (joiner?.isCreator || joiner?.isAdmin || joiner?.isSuperAdmin) {
              return { status: 'join_failed' as const, message: 'Creator and Admin accounts cannot join prize rooms as players.' };
            }
            const paidPlayer = session.players.find(
              (p: any) => p.userId && String(p.userId) === String(socket.userId)
            );
            if (!paidPlayer) {
              return { status: 'join_failed' as const, message: 'Entry payment is required. Join this room from the Jackpot Live card.' };
            }

            if (paidPlayer.socketId && paidPlayer.socketId !== socket.id) {
              const currentSocket = io.sockets.sockets.get(paidPlayer.socketId);
              if (currentSocket && currentSocket.connected) {
                return { status: 'join_failed' as const, message: 'You are already connected to this Jackpot Room in another tab.' };
              }
            }

            paidPlayer.socketId = socket.id;
            GameSession.updateOne(
              { _id: session._id, 'players.userId': socket.userId },
              { $set: { 'players.$.socketId': socket.id } }
            ).catch((err: any) => console.error('DB Jackpot Bind Socket error:', err));
            syncSession(gamePin, session);

            if (session.state === 'LOBBY') {
              return {
                status: 'ok' as const,
                newPlayer: paidPlayer,
                players: session.players,
                chatEnabled: session.chatEnabled !== false,
                chatMessages: session.chatMessages || []
              };
            }
            return { status: 'rejoined' as const, session };
          }

          // A matching rejoinToken (even in LOBBY or across a newly opened tab) or matching
          // nickname in progress means this is the same player reconnecting — let them back
          // in seamlessly instead of treating them as a duplicate/new guest.
          const existingByToken = rejoinToken
            ? session.players.find((p: any) => p.rejoinToken && p.rejoinToken === rejoinToken)
            : undefined;
          const existingPlayer =
            existingByToken ||
            session.players.find((p: any) => p.nickname.toLowerCase() === cleanNickname.toLowerCase());
          if (existingPlayer) {
            const hasValidToken = Boolean(
              rejoinToken && existingPlayer.rejoinToken && existingPlayer.rejoinToken === rejoinToken
            );
            if (session.state === 'LOBBY' && !hasValidToken) {
              return { status: 'join_failed' as const, message: 'Nickname is already taken. Try another!' };
            }

            // Security: Prevent any new player or spoofed browser from hijacking an
            // existing seat without their session's cryptographic rejoinToken.
            if (!hasValidToken && existingPlayer.rejoinToken) {
              return { status: 'join_failed' as const, message: 'This quiz has already started and is locked to new players.' };
            }

            const prevSocketId = existingPlayer.socketId;
            const currentSocket = prevSocketId ? io.sockets.sockets.get(prevSocketId) : undefined;
            if (!hasValidToken && currentSocket && currentSocket.connected) {
              return { status: 'join_failed' as const, message: 'Nickname is already taken by an active player in this game.' };
            }

            existingPlayer.socketId = socket.id;
            GameSession.updateOne(
              { _id: session._id, 'players.nickname': existingPlayer.nickname },
              { $set: { 'players.$.socketId': socket.id } }
            ).catch((err: any) => console.error('DB Rejoin Update error:', err));
            syncSession(gamePin, session);

            return {
              status: 'rejoined' as const,
              session,
              supersededSocketId: prevSocketId && prevSocketId !== socket.id ? prevSocketId : undefined
            };
          }

          if (session.state !== 'LOBBY') {
            return { status: 'join_failed' as const, message: 'This quiz has already started and is now closed to new players.' };
          }

          if (session.isLocked) {
            return { status: 'join_failed' as const, message: 'This lobby has been locked by the host.' };
          }

          // Block a single socket connection from spawning multiple ghost players in the same lobby
          if (session.players.some((p: any) => p.socketId === socket.id)) {
            return { status: 'join_failed' as const, message: 'You have already joined this lobby from this browser.' };
          }

          // Check player count against host's playerLimit tier
          const limit = session.playerLimit || 10;
          if (session.players.length >= limit) {
            return { status: 'join_failed' as const, message: `This game lobby is full! The maximum cap for this session is ${limit} players.` };
          }

          const issuedRejoinToken = crypto.randomBytes(16).toString('hex');
          const newPlayer = {
            socketId: socket.id,
            rejoinToken: issuedRejoinToken,
            nickname: cleanNickname,
            avatar,
            score: 0,
            answers: [],
            joinedAt: new Date()
          };

          session.players.push(newPlayer);

          // Update MongoDB in background
          GameSession.findByIdAndUpdate(session._id, {
            $push: { players: newPlayer }
          }).catch((err: any) => console.error('DB Update error:', err));

          syncSession(gamePin, session);

          return {
            status: 'ok' as const,
            newPlayer,
            players: session.players,
            chatEnabled: session.chatEnabled !== false,
            chatMessages: session.chatMessages || [],
            scheduledAt: session.scheduledAt || null,
            isLocked: Boolean(session.isLocked)
          };
        });

        if (result.status === 'error') {
          return socket.emit('error', { message: result.message });
        }
        if (result.status === 'join_failed') {
          return socket.emit('join_failed', { message: result.message });
        }

        if (result.status === 'rejoined') {
          const { session, supersededSocketId } = result;
          if (supersededSocketId) {
            const oldSock = io.sockets.sockets.get(supersededSocketId);
            if (oldSock) {
              oldSock.leave(`room:${gamePin}`);
              oldSock.emit('rejoin_superseded', {
                message: 'You resumed this game session in another tab or window.'
              });
            }
          }
          socket.join(`room:${gamePin}`);
          console.log(`Player ${nickname} rejoined room:${gamePin} with socket ${socket.id}`);

          const roomState = await getRoomStateSnapshot(session, gamePin);
          const rejoinedPlayer = session.players.find((p: any) => p.socketId === socket.id);
          socket.emit('rejoin_success', {
            roomState,
            player: {
              nickname: rejoinedPlayer.nickname,
              avatar: rejoinedPlayer.avatar,
              rejoinToken: rejoinedPlayer.rejoinToken
            }
          });

          scheduleLobbyUpdate(io, gamePin);
          return;
        }

        const { newPlayer, players, chatEnabled, chatMessages, scheduledAt, isLocked } = result;
        socket.join(`room:${gamePin}`);
        console.log(`Player ${newPlayer.nickname} joined room:${gamePin}`);

        const playersList = players.map((p: any) => ({
          nickname: p.nickname,
          avatar: p.avatar
        }));

        // Confirm join success and return players list + private rejoinToken
        socket.emit('join_success', {
          gamePin,
          nickname: newPlayer.nickname,
          avatar: newPlayer.avatar,
          players: playersList,
          chatEnabled,
          chatMessages,
          rejoinToken: newPlayer.rejoinToken,
          scheduledAt,
          isLocked
        });

        // Coalesced broadcast of updated players list to room (scales cleanly to 100+ simultaneous joins)
        scheduleLobbyUpdate(io, gamePin);
      } catch (err: any) {
        emitSocketError(socket, err, 'player_join_lobby');
      }
    });

    // 4d. Player explicitly leaves a waiting room via the Back button.
    // - Standard (non-Jackpot) room in LOBBY: removes player & frees seat/nickname.
    // - Jackpot room: keeps their paid seat reserved so they can re-enter anytime,
    //   and simply unsubscribes this socket from the live lobby channel.
    socket.on('player_leave_lobby', async ({ gamePin }: { gamePin: string }) => {
      try {
        if (!gamePin) return;
        socket.leave(`room:${gamePin}`);

        const removed = await withRoomLock(gamePin, async () => {
          const session = await getActiveSession(gamePin);
          if (!session) return false;

          // Never drop paid seats from a Jackpot room when navigating back
          if (session.isJackpot) {
            return false;
          }

          if (session.state !== 'LOBBY') {
            return false;
          }

          const idx = session.players.findIndex((p: any) => p.socketId === socket.id);
          if (idx === -1) return false;

          const [leaving] = session.players.splice(idx, 1);
          GameSession.updateOne(
            { _id: session._id },
            { $pull: { players: { nickname: leaving.nickname } } }
          ).catch((err: any) => console.error('DB Leave Lobby Update error:', err));

          syncSession(gamePin, session);
          return true;
        });

        if (removed) {
          scheduleLobbyUpdate(io, gamePin);
        }
      } catch (err: any) {
        console.error('player_leave_lobby error:', err);
      }
    });

    // Host manually removes a player from the lobby — e.g. a duplicate/ghost
    // entry left behind by a flaky connection, or someone who's clearly gone.
    // Scoped to LOBBY only for now: mid-game removal would need to touch
    // scoring/leaderboard logic and isn't handled here.
    socket.on('host_remove_player', async ({ gamePin, nickname }: { gamePin: string; nickname: string }) => {
      try {
        const result = await withRoomLock(gamePin, async () => {
          const session = await getActiveSession(gamePin, 'LOBBY');

          if (!session) {
            return { status: 'error' as const, message: 'Game session not found' };
          }
          if (session.host.toString() !== socket.userId) {
            return { status: 'error' as const, message: 'Only the host can remove players' };
          }
          if (session.state !== 'LOBBY') {
            return { status: 'error' as const, message: 'Players can only be removed while the lobby is open' };
          }

          const playerIndex = session.players.findIndex((p: any) => p.nickname === nickname);
          if (playerIndex === -1) {
            return { status: 'error' as const, message: 'Player not found in this session' };
          }

          const [removedPlayer] = session.players.splice(playerIndex, 1);

          GameSession.updateOne(
            { _id: session._id },
            { $pull: { players: { nickname } } }
          ).catch((err: any) => console.error('DB Update error:', err));

          if (session.isJackpot && session.jackpot && session.jackpot.paidSeatsCount > 0) {
            session.jackpot.paidSeatsCount = Math.max(0, session.jackpot.paidSeatsCount - 1);
          }

          syncSession(gamePin, session);

          return {
            status: 'ok' as const,
            removedPlayer,
            players: session.players,
            isJackpot: !!session.isJackpot,
            sessionId: String(session._id),
            jackpotTitle: session.jackpot?.title || 'Jackpot Room'
          };
        });

        if (result.status === 'error') {
          return socket.emit('error', { message: result.message });
        }

        // If this was a Jackpot Room, automatically refund the removed player's coins
        let refundedCoins = 0;
        if (result.isJackpot && result.removedPlayer.userId) {
          const refundRes = await refundSingleJackpotEntry(
            io,
            result.sessionId,
            String(result.removedPlayer.userId),
            result.jackpotTitle,
            'Removed from lobby by admin'
          );
          refundedCoins = refundRes.coinsRefunded;
          emitJackpotLiveUpdate(io);
        }

        // Disconnect the removed player's own socket from the room and notify them
        const removedSocketId = result.removedPlayer.socketId;
        if (removedSocketId) {
          const removedSocket = io.sockets.sockets.get(removedSocketId);
          if (removedSocket) {
            removedSocket.emit('removed_from_game', {
              message: refundedCoins > 0
                ? `The admin removed you from this Jackpot Room. Your ${refundedCoins} coins have been refunded.`
                : 'The host has removed you from this game session.'
            });
            removedSocket.leave(`room:${gamePin}`);
          }
        }

        // Broadcast updated player list to remaining room members
        io.to(`room:${gamePin}`).emit('lobby_update', {
          players: result.players.map((p: any) => ({ nickname: p.nickname, avatar: p.avatar }))
        });

        console.log(`Host removed player "${nickname}" from room:${gamePin}`);
      } catch (err: any) {
        emitSocketError(socket, err, 'host_remove_player');
      }
    });

    // --- IN-GAME CHAT ---
    // Not wrapped in withRoomLock: this only ever reads `session` (sender
    // lookup, mute/enabled checks), never mutates it, so there's no
    // read-modify-write race to guard against — and keeping it lock-free
    // means a flood of chat messages can never queue up behind, or in
    // front of, the answer-submission lock that actually needs it.

    // Host turns the room's chat on/off — can be changed from the lobby or
    // mid-game, not just before starting.
    socket.on('host_toggle_chat', async ({ gamePin, enabled }: { gamePin: string; enabled: boolean }) => {
      try {
        const session = await getActiveSession(gamePin);
        if (!session) return socket.emit('chat_error', { message: 'Game session not found' });
        if (!socket.userId || session.host?.toString() !== socket.userId) {
          return socket.emit('chat_error', { message: 'Only the host can change chat settings' });
        }

        session.chatEnabled = !!enabled;
        GameSession.updateOne({ _id: session._id }, { chatEnabled: session.chatEnabled })
          .catch((err: any) => console.error('DB Update error:', err));
        syncSession(gamePin, session);

        io.to(`room:${gamePin}`).emit('chat_toggled', { chatEnabled: session.chatEnabled });
      } catch (err: any) {
        emitSocketError(socket, err, 'host_toggle_chat');
      }
    });

    const setPlayerChatMute = async (
      socket: AuthenticatedSocket,
      gamePin: string,
      nickname: string,
      muted: boolean
    ) => {
      const session = await getActiveSession(gamePin);
      if (!session) return socket.emit('chat_error', { message: 'Game session not found' });
      if (!socket.userId || session.host?.toString() !== socket.userId) {
        return socket.emit('chat_error', { message: 'Only the host can mute or unmute players' });
      }
      const player = session.players.find((p: any) => p.nickname === nickname);
      if (!player) return socket.emit('chat_error', { message: 'Player not found in this session' });

      player.mutedInChat = muted;
      GameSession.updateOne(
        { _id: session._id, 'players.nickname': nickname },
        { $set: { 'players.$.mutedInChat': muted } }
      ).catch((err: any) => console.error('DB Update error:', err));
      syncSession(gamePin, session);

      if (player.socketId) {
        io.sockets.sockets.get(player.socketId)?.emit('chat_mute_status', { muted });
      }
      io.to(`room:${gamePin}`).emit('player_mute_changed', { nickname, muted });
    };

    socket.on('host_mute_player', ({ gamePin, nickname }: { gamePin: string; nickname: string }) => {
      setPlayerChatMute(socket, gamePin, nickname, true).catch((err) => emitSocketError(socket, err, 'host_mute_player'));
    });

    socket.on('host_unmute_player', ({ gamePin, nickname }: { gamePin: string; nickname: string }) => {
      setPlayerChatMute(socket, gamePin, nickname, false).catch((err) => emitSocketError(socket, err, 'host_unmute_player'));
    });

    // Any player or the host sends a chat message
    socket.on('chat_message', async ({ gamePin, text }: { gamePin: string; text: string }) => {
      try {
        const session = await getActiveSession(gamePin);
        if (!session) return;

        if (session.chatEnabled === false) {
          return socket.emit('chat_error', { message: 'Chat is disabled for this game.' });
        }

        const validationError = validateChatMessage(text);
        if (validationError) {
          return socket.emit('chat_error', { message: validationError });
        }

        if (isChatRateLimited(socket.id)) {
          return socket.emit('chat_error', { message: 'You are sending messages too quickly. Please slow down.' });
        }

        let senderNickname: string;
        let senderAvatar: string | null = null;
        let isHost = false;

        if (socket.userId && session.host?.toString() === socket.userId) {
          isHost = true;
          senderNickname = session.hostDisplayName || 'Host';
        } else {
          const player = session.players.find((p: any) => p.socketId === socket.id);
          if (!player) {
            return socket.emit('chat_error', { message: 'You are not part of this game session.' });
          }
          if (player.mutedInChat) {
            return socket.emit('chat_error', { message: 'You have been muted by the host and cannot send messages.' });
          }
          senderNickname = player.nickname;
          senderAvatar = player.avatar;
        }

        const chatMessage = {
          nickname: senderNickname,
          avatar: senderAvatar,
          isHost,
          text: censorMessage(text.trim()),
          timestamp: Date.now()
        };

        // Kept in-memory only (never written to Mongo — see the schema
        // comment on chatEnabled) so a genuine reconnect (new tab, new
        // device, cleared storage — not just navigating between the lobby
        // and game-room screens, which the client's own chat store already
        // handles) can still catch up on what it missed. This naturally
        // disappears the moment the room itself closes, since that's
        // exactly when clearRoomMemory deletes this whole session object.
        if (!Array.isArray(session.chatMessages)) session.chatMessages = [];
        session.chatMessages.push(chatMessage);
        if (session.chatMessages.length > 100) session.chatMessages.shift();
        syncSession(gamePin, session);

        io.to(`room:${gamePin}`).emit('chat_message_received', chatMessage);
      } catch (err: any) {
        emitSocketError(socket, err, 'chat_message');
      }
    });

    // Helper to construct snapshot of active game room state for rejoining clients
    const getRoomStateSnapshot = async (session: any, gamePin: string) => {
      let quiz = activeQuizzes[gamePin];
      if (!quiz) {
        quiz = await Quiz.findById(session.quiz);
        if (quiz) activeQuizzes[gamePin] = quiz;
      }
      const questions = getSessionQuestions(session, quiz);
      let activeQuestionData = null;
      let secondsRemaining = 0;
      let answeredCount = 0;
      let totalActivePlayers = (session.players || []).length;
      let correctOption = '';
      let optionCounts: number[] = [];

      if (session.state === 'QUESTION_ACTIVE' && questions.length > 0) {
        const currentQuestion = questions[session.currentQuestionIndex];
        if (currentQuestion) {
          const timePassedMs = Math.max(0, new Date().getTime() - new Date(session.questionActiveSince).getTime());
          secondsRemaining = Math.max(0, currentQuestion.timeLimit - Math.floor(timePassedMs / 1000));
          activeQuestionData = {
            questionIndex: session.currentQuestionIndex,
            questionText: currentQuestion.question,
            options: currentQuestion.options,
            timeLimit: currentQuestion.timeLimit,
            totalQuestions: questions.length
          };
          for (const p of session.players || []) {
            if (Array.isArray(p.answers) && p.answers.some((ans: any) => ans.questionIndex === session.currentQuestionIndex)) {
              answeredCount++;
            }
          }
        }
      } else if (session.state === 'SCOREBOARD' && questions.length > 0) {
        const currentQuestion = questions[session.currentQuestionIndex];
        if (currentQuestion) {
          activeQuestionData = {
            questionIndex: session.currentQuestionIndex,
            questionText: currentQuestion.question,
            options: currentQuestion.options,
            timeLimit: currentQuestion.timeLimit,
            totalQuestions: questions.length
          };
          correctOption = currentQuestion.correctOption || '';
          optionCounts = computeOptionCounts(session.players || [], session.currentQuestionIndex, currentQuestion.options || []);
        }
      }

      const mappedLeaderboard = session.isJackpot
        ? rankJackpotPlayers(session.players, questions).map((entry, idx) => ({
            rank: idx + 1,
            nickname: entry.player.nickname,
            avatar: entry.player.avatar,
            score: entry.score,
            totalAnswerTimeMs: entry.totalAnswerTimeMs,
            finishedAt: entry.finishedAt,
            isCorrect: entry.player.answers.find((ans: any) => ans.questionIndex === session.currentQuestionIndex)?.isCorrect || false
          }))
        : [...session.players].sort((a, b) => b.score - a.score).map((p: any, idx) => ({
            rank: idx + 1,
            nickname: p.nickname,
            avatar: p.avatar,
            score: p.score,
            isCorrect: p.answers.find((ans: any) => ans.questionIndex === session.currentQuestionIndex)?.isCorrect || false
          }));

      return {
        state: session.state,
        currentQuestionIndex: session.currentQuestionIndex,
        secondsRemaining,
        totalQuestions: questions.length,
        quizTitle: session.isJackpot ? (session.jackpot?.title || quiz?.title || '') : (quiz ? quiz.title : ''),
        playerLimit: session.playerLimit || 10,
        lobbyMusic: session.lobbyMusic || 'off',
        players: session.players.map((p: any) => ({ nickname: p.nickname, avatar: p.avatar, mutedInChat: !!p.mutedInChat })),
        activeQuestion: activeQuestionData,
        answeredCount,
        totalActivePlayers,
        correctOption,
        optionCounts,
        leaderboard: mappedLeaderboard,
        chatEnabled: session.chatEnabled !== false,
        autoNext: Boolean(session.autoNext),
        autoNextDelaySeconds: clampAutoNextDelay(session.autoNextDelaySeconds),
        autoNextAt: session.state === 'SCOREBOARD' ? (autoNextDeadlines[gamePin] || null) : null,
        reviewEndsAt: session.state === 'SCOREBOARD' ? (answerReviewDeadlines[gamePin] || null) : null,
        isFinalQuestion: session.state === 'SCOREBOARD' && questions.length > 0 && session.currentQuestionIndex + 1 >= questions.length,
        countdownEndsAt: session.state === 'GET_READY' ? (getReadyDeadlines[gamePin] || null) : null,
        chatMessages: session.chatMessages || [],
        scheduledAt: session.isJackpot ? (session.jackpot?.scheduledAt || null) : (session.scheduledAt || null),
        isLocked: Boolean(session.isLocked),
        isJackpot: !!session.isJackpot,
        jackpot: session.isJackpot && session.jackpot
          ? {
              id: String(session._id),
              title: session.jackpot.title,
              isPrivate: Boolean(session.jackpot.isPrivate),
              prizeType: session.jackpot.prizeType || 'cash',
              prizeLabel: session.jackpot.prizeLabel,
              roomCategory: session.jackpot.roomCategory || 'jackpot',
              hostHandle: session.jackpot.hostHandle || null,
              winnerCount: session.jackpot.winnerCount || 1,
              prizeBreakdown: session.jackpot.prizeBreakdown || [],
              prizePoolEscrowNaira: session.jackpot.prizePoolEscrowNaira || 0,
              escrowStatus: session.jackpot.escrowStatus || 'none',
              entryCostCoins: session.jackpot.entryCostCoins,
              playerLimit: session.playerLimit,
              scheduledAt: session.jackpot.scheduledAt || null
            }
          : null
      };
    };

    // 4b. Host re-joins after page refresh/reconnect
    socket.on('host_rejoin', async ({ gamePin }: { gamePin: string }) => {
      try {
        const session = await getActiveSession(gamePin);
        if (!session) return;

        if (!socket.userId || session.host?.toString() !== socket.userId) {
          return socket.emit('error', { message: 'Only the host who created this room can access its host lobby.' });
        }

        socket.join(`room:${gamePin}`);
        console.log(`Host re-joined room:${gamePin}`);

        const roomState = await getRoomStateSnapshot(session, gamePin);
        socket.emit('rejoin_success', { roomState });
      } catch (e) {
        console.error('Host rejoin error:', e);
      }
    });

    // 4c. Player re-joins after page refresh/reconnect. Lock-protected like
    // join/submit-answer — a burst of reconnects (e.g. flaky venue wifi
    // dropping many phones at once) mutates the same in-memory players
    // array and needs the same serialization guarantee.
    socket.on('player_rejoin', async ({
      gamePin,
      nickname,
      rejoinToken
    }: {
      gamePin: string;
      nickname?: string;
      rejoinToken?: string;
    }) => {
      try {
        // Same outside-the-lock real-time probe as player_join_lobby, unless the caller
        // already proves seat ownership via their cryptographic rejoinToken (in which
        // case they are legitimately resuming their own seat in a new tab/link click).
        const peekSession = activeSessions[gamePin];
        if (peekSession) {
          const trimmedNickname = (nickname || '').toLowerCase().trim();
          const tokenMatched = Boolean(
            rejoinToken && peekSession.players.some((p: any) => p.rejoinToken && p.rejoinToken === rejoinToken)
          );
          if (!tokenMatched) {
            const peekMatch = peekSession.isJackpot && socket.userId
              ? peekSession.players.find((p: any) => p.userId && String(p.userId) === String(socket.userId))
              : peekSession.players.find((p: any) => trimmedNickname && p.nickname.toLowerCase() === trimmedNickname);
            if (peekMatch && peekMatch.socketId && peekMatch.socketId !== socket.id) {
              const stillAlive = await confirmSocketAlive(io, peekMatch.socketId);
              if (stillAlive) {
                socket.emit('rejoin_failed', { message: 'This seat is currently active in another window.' });
                return;
              }
            }
          }
        }

        const player = await withRoomLock(gamePin, async () => {
          const session = await getActiveSession(gamePin);
          if (!session) return null;

          let match: any = null;
          let hasValidToken = false;
          if (session.isJackpot) {
            // Jackpot seats are strictly bound to authenticated userId — prevents seat hijacking
            if (!socket.userId) return null;
            match = session.players.find(
              (p: any) => p.userId && String(p.userId) === String(socket.userId)
            );
          } else {
            const tokenMatch = rejoinToken
              ? session.players.find((p: any) => p.rejoinToken && p.rejoinToken === rejoinToken)
              : undefined;
            if (tokenMatch) {
              match = tokenMatch;
              hasValidToken = true;
            } else {
              const trimmed = (nickname || '').toLowerCase().trim();
              match = trimmed
                ? session.players.find((p: any) => p.nickname.toLowerCase() === trimmed)
                : undefined;
              if (match && session.state !== 'LOBBY' && match.rejoinToken && match.rejoinToken !== rejoinToken) {
                return null;
              }
            }
          }
          if (!match) return null;

          // Only reject active-socket collisions when the caller has NOT proved ownership
          // with their valid rejoinToken. When a player re-clicks a shared invite link in a
          // new tab with their valid rejoinToken, cleanly transfer their seat to the new tab.
          const prevSocketId = match.socketId;
          if (!hasValidToken && prevSocketId && prevSocketId !== socket.id) {
            const currentSocket = io.sockets.sockets.get(prevSocketId);
            if (currentSocket && currentSocket.connected) return null;
          }

          match.socketId = socket.id;

          const updateQuery = session.isJackpot && match.userId
            ? { _id: session._id, 'players.userId': match.userId }
            : { _id: session._id, 'players.nickname': match.nickname };

          GameSession.updateOne(
            updateQuery,
            { $set: { 'players.$.socketId': socket.id } }
          ).catch(err => console.error('DB Rejoin Update error:', err));

          syncSession(gamePin, session);

          return {
            nickname: match.nickname,
            avatar: match.avatar,
            rejoinToken: match.rejoinToken,
            supersededSocketId: hasValidToken && prevSocketId && prevSocketId !== socket.id ? prevSocketId : undefined,
            session
          };
        });

        if (!player) {
          socket.emit('rejoin_failed', { message: 'Your saved seat in this room is no longer active.' });
          return;
        }

        if (player.supersededSocketId) {
          const oldSock = io.sockets.sockets.get(player.supersededSocketId);
          if (oldSock) {
            oldSock.leave(`room:${gamePin}`);
            oldSock.emit('rejoin_superseded', {
              message: 'You resumed this game session in another tab or window.'
            });
          }
        }

        socket.join(`room:${gamePin}`);
        console.log(`Player ${player.nickname} re-joined room:${gamePin} with socket ${socket.id}`);

        const roomState = await getRoomStateSnapshot(player.session, gamePin);
        socket.emit('rejoin_success', {
          roomState,
          player: {
            nickname: player.nickname,
            avatar: player.avatar,
            rejoinToken: player.rejoinToken
          }
        });

        scheduleLobbyUpdate(io, gamePin);
      } catch (e) {
        console.error('Player rejoin error:', e);
      }
    });

    // 5. Player submits an answer
    socket.on('player_submit_answer', async ({ gamePin, selectedAnswer }: { gamePin: string; selectedAnswer: string }) => {
      try {
        // Same read-modify-write hazard as player_join_lobby: without the lock,
        // two players answering in the same instant could both read the same
        // pre-answer cached session and each write their own version back,
        // silently dropping whichever player's answer/score got overwritten
        // from the live leaderboard cache (Mongo stays correct via $inc/$push,
        // but the in-memory room state used to broadcast the scoreboard would not).
        const result = await withRoomLock(gamePin, async () => {
          const session = await getActiveSession(gamePin, 'QUESTION_ACTIVE');

          if (!session || session.state !== 'QUESTION_ACTIVE') {
            return { status: 'error' as const, message: 'Game is not accepting answers right now' };
          }

          const player = session.isJackpot && socket.userId
            ? session.players.find((p: any) => p.socketId === socket.id && String(p.userId) === String(socket.userId))
            : session.players.find((p: any) => p.socketId === socket.id);
          if (!player) {
            return { status: 'error' as const, message: 'Player record not found in session' };
          }

          const alreadyAnswered = player.answers.some((ans: any) => ans.questionIndex === session.currentQuestionIndex);
          if (alreadyAnswered) {
            return { status: 'error' as const, message: 'Answer already submitted' };
          }

          // Read from the in-memory quiz cache instead of hitting Mongo on every
          // single answer — this runs inside the per-room lock, so a DB round-trip
          // here would be paid once per player, serially, for every simultaneous
          // answer burst. Fall back to a fresh fetch only if the cache was never
          // populated (e.g. server restarted mid-game).
          let quiz = activeQuizzes[gamePin];
          if (!quiz && !session.randomizedQuestions?.length) {
            quiz = await Quiz.findById(session.quiz);
            if (!quiz) return { status: 'error' as const, message: 'Quiz not found' };
            activeQuizzes[gamePin] = quiz;
          }

          const questions = getSessionQuestions(session, quiz);
          const currentQuestion = questions[session.currentQuestionIndex];
          if (!currentQuestion) {
            return { status: 'error' as const, message: 'Active question not found' };
          }

          // Server-side validation: answer must be one of the question's actual options
          if (typeof selectedAnswer !== 'string' || !currentQuestion.options.includes(selectedAnswer)) {
            return { status: 'error' as const, message: 'Invalid answer option selected' };
          }

          const now = new Date();
          const rawTimeTakenMs = now.getTime() - new Date(session.questionActiveSince).getTime();
          const timeLimitMs = currentQuestion.timeLimit * 1000;

          // Server-side timer validation (small 750ms grace for network latency)
          if (rawTimeTakenMs > timeLimitMs + 750) {
            return { status: 'error' as const, message: 'Time is up for this question' };
          }

          const timeTakenMs = Math.max(0, Math.min(rawTimeTakenMs, timeLimitMs));
          const isCorrect = (selectedAnswer === currentQuestion.correctOption);

          let scoreAwarded = 0;
          if (isCorrect) {
            const ratio = Math.min(timeTakenMs / timeLimitMs, 1.0);
            scoreAwarded = Math.round(100 * (1 - ratio * 0.5));
          }

          const answerLog = {
            questionIndex: session.currentQuestionIndex,
            selectedAnswer,
            isCorrect,
            scoreAwarded,
            timeTakenMs,
            submittedAt: now
          };

          player.answers.push(answerLog);
          player.score += scoreAwarded;
          player.totalAnswerTimeMs = (player.totalAnswerTimeMs || 0) + timeTakenMs;
          player.lastAnswerAt = now;

          const playerMatchQuery = session.isJackpot && player.userId
            ? { _id: session._id, 'players.userId': player.userId }
            : { _id: session._id, 'players.socketId': socket.id };

          GameSession.updateOne(
            playerMatchQuery,
            {
              $push: { 'players.$.answers': answerLog },
              $inc: {
                'players.$.score': scoreAwarded,
                'players.$.totalAnswerTimeMs': timeTakenMs
              },
              $set: { 'players.$.lastAnswerAt': now }
            }
          ).catch(err => console.error('DB Update error:', err));

          // No Redis write here on purpose. The in-memory activeSessions cache
          // is authoritative for every read in this process, and endQuestion /
          // host_next_question already checkpoint to Redis once per question.
          // Syncing on every single answer used to fire up to 100 full-session
          // (and growing) writes per question at remote Upstash — non-blocking,
          // so they queued up in ioredis faster than the network could drain
          // them and OOM-crashed the process under 100-player load.

          const activeSocketsInRoom = io.sockets.adapter.rooms.get(`room:${gamePin}`);
          let joinedPlayersCount = 0;
          let answeredCount = 0;
          if (activeSocketsInRoom && activeSocketsInRoom.size > 0) {
            for (const p of session.players) {
              if (!p.socketId || !activeSocketsInRoom.has(p.socketId)) continue;
              joinedPlayersCount++;
              if (p.answers.some((ans: any) => ans.questionIndex === session.currentQuestionIndex)) {
                answeredCount++;
              }
            }
          }

          const allAnswered = answeredCount >= joinedPlayersCount && joinedPlayersCount > 0;

          return {
            status: 'ok' as const,
            isCorrect,
            scoreAwarded,
            totalScore: player.score,
            allAnswered,
            answeredCount,
            totalPlayers: joinedPlayersCount || session.players.length
          };
        });

        if (result.status === 'error') {
          return socket.emit('error', { message: result.message });
        }

        socket.emit('answer_received', { isCorrect: result.isCorrect, scoreAwarded: result.scoreAwarded, totalScore: result.totalScore });
        io.to(`room:${gamePin}`).emit('answer_count_update', {
          answeredCount: result.answeredCount,
          totalPlayers: result.totalPlayers
        });

        if (result.allAnswered) {
          console.log(`All players in room:${gamePin} answered. Ending question early.`);
          clearTimeout(activeTimers[gamePin]);
          endQuestion(io, gamePin);
        }
      } catch (err: any) {
        emitSocketError(socket, err, 'player_submit_answer');
      }
    });

    // 6. Handle client disconnect (Survives refreshes - player is not auto-evicted)
    socket.on('disconnect', async () => {
      console.log('Client socket disconnected:', socket.id);
      clearChatRateLimit(socket.id);
    });
  });
};

const startCountdown = (io: Server, gamePin: string, durationSeconds: number) => {
  if (activeTimers[gamePin]) {
    clearTimeout(activeTimers[gamePin]);
  }

  let secondsLeft = durationSeconds;

  const tick = () => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      endQuestion(io, gamePin);
    } else {
      io.to(`room:${gamePin}`).emit('timer_tick', { secondsRemaining: secondsLeft });
      activeTimers[gamePin] = setTimeout(tick, 1000);
    }
  };

  activeTimers[gamePin] = setTimeout(tick, 1000);
};

// Shared game completion helper for both endQuestion (last question) and
// host_next_question. For Jackpot rooms, computes tie-broken Top 5 winners,
// persists them durably, broadcasts public winners to the room, and sends
// the full payout contact list (name/email/phone) privately to the admin host.
const finalizeGameSession = async (io: Server, gamePin: string, session: any, questions: any[]) => {
  session.state = 'FINISHED';
  session.finishedAt = new Date();

  if (session.isJackpot) {
    const ranked = rankJackpotPlayers(session.players || [], questions);
    const winners = await buildTop5Winners(session, questions);

    // Atomically settle locked escrow: credit winners directly to their wallets,
    // refund any unclaimed positions to host, and credit Creator's 70% entry revenue share.
    const settlement = await settleEscrowedRoomPayouts(io, session, winners);

    await GameSession.findByIdAndUpdate(session._id, {
      $set: {
        state: 'FINISHED',
        finishedAt: session.finishedAt,
        'jackpot.winners': winners,
        'jackpot.creatorRevenueNaira': settlement.creatorRevenueNaira
      }
    }).catch(err => console.error('DB Jackpot Finalize error:', err));

    await delRoomCache(gamePin);
    clearRoomMemory(gamePin);

    const publicLeaderboard = ranked.map((entry, idx) => ({
      rank: idx + 1,
      nickname: entry.player.nickname,
      avatar: entry.player.avatar,
      score: entry.score,
      totalAnswerTimeMs: entry.totalAnswerTimeMs,
      finishedAt: entry.finishedAt
    }));

    const publicWinners = winners.map((w) => ({
      rank: w.rank,
      nickname: w.nickname,
      avatar: w.avatar,
      score: w.score,
      totalAnswerTimeMs: w.totalAnswerTimeMs,
      finishedAt: w.finishedAt,
      prizeNaira: w.prizeNaira || 0,
      payoutCredited: Boolean(w.payoutCredited)
    }));

    io.to(`room:${gamePin}`).emit('game_over', {
      isJackpot: true,
      jackpot: session.jackpot
        ? {
            id: String(session._id),
            title: session.jackpot.title,
            prizeLabel: session.jackpot.prizeLabel,
            roomCategory: session.jackpot.roomCategory || 'jackpot',
            hostHandle: session.jackpot.hostHandle || null,
            winnerCount: session.jackpot.winnerCount || winners.length || 1,
            prizeBreakdown: session.jackpot.prizeBreakdown || [],
            prizePoolEscrowNaira: session.jackpot.prizePoolEscrowNaira || 0,
            entryCostCoins: session.jackpot.entryCostCoins
          }
        : null,
      winners: publicWinners,
      leaderboard: publicLeaderboard
    });

    // Send full winner list & settlement breakdown privately to the hosting Admin or Content Creator
    const hostDoc = await User.findById(session.host).select('isAdmin isSuperAdmin isCreator');
    if (hostDoc?.isAdmin || hostDoc?.isSuperAdmin || hostDoc?.isCreator) {
      io.to(`user:${String(session.host)}`).emit('jackpot_admin_winners', {
        sessionId: String(session._id),
        gamePin,
        title: session.jackpot?.title || '',
        prizeLabel: session.jackpot?.prizeLabel || '',
        roomCategory: session.jackpot?.roomCategory || 'jackpot',
        totalWinnersPaidNaira: settlement.totalWinnersPaidNaira,
        unclaimedRefundNaira: settlement.unclaimedRefundNaira,
        creatorRevenueNaira: settlement.creatorRevenueNaira,
        winners
      });
    }

    // Notify any non-escrowed legacy winners via ZeptoMail asynchronously (escrowed winners
    // already received their instant wallet-credit email inside settleEscrowedRoomPayouts)
    notifyJackpotWinnersByEmail(
      session.jackpot?.title || 'Jackpot Room',
      session.jackpot?.prizeLabel || 'Jackpot Prize',
      winners
    );

    emitJackpotLiveUpdate(io);
    return;
  }

  GameSession.findByIdAndUpdate(session._id, {
    state: 'FINISHED',
    finishedAt: session.finishedAt
  }).catch(err => console.error('DB Update error:', err));

  await delRoomCache(gamePin);
  clearRoomMemory(gamePin);

  const finalLeaderboard = [...session.players].sort((a, b) => b.score - a.score);

  io.to(`room:${gamePin}`).emit('game_over', {
    leaderboard: finalLeaderboard.map((p, idx) => ({
      rank: idx + 1,
      nickname: p.nickname,
      avatar: p.avatar,
      score: p.score
    }))
  });
};

const endQuestion = async (io: Server, gamePin: string) => {
  delete activeTimers[gamePin];

  try {
    // Wrapped in the same per-room lock as player_submit_answer so a
    // timer expiring at the exact instant the last player answers (both
    // paths call endQuestion) can't run concurrently and double-broadcast.
    // The QUESTION_ACTIVE guard below makes a second, queued-up call a safe
    // no-op once the first call has already transitioned the room's state.
    await withRoomLock(gamePin, async () => {
      const session = await getActiveSession(gamePin, 'QUESTION_ACTIVE');

      if (!session || session.state !== 'QUESTION_ACTIVE') return;

      let quiz = activeQuizzes[gamePin];
      if (!quiz && !session.randomizedQuestions?.length) {
        quiz = await Quiz.findById(session.quiz);
        if (!quiz) return;
        activeQuizzes[gamePin] = quiz;
      }

      const questions = getSessionQuestions(session, quiz);
      const currentQuestion = questions[session.currentQuestionIndex];
      if (!currentQuestion) return;

      const isLastQuestion = (session.currentQuestionIndex + 1 >= questions.length);

      session.state = 'SCOREBOARD';
      GameSession.findByIdAndUpdate(session._id, { state: 'SCOREBOARD' }).catch(err => console.error('DB Update error:', err));
      syncSession(gamePin, session);

      const leaderboardPayload = session.isJackpot
        ? rankJackpotPlayers(session.players, questions).map((entry, idx) => ({
            rank: idx + 1,
            nickname: entry.player.nickname,
            avatar: entry.player.avatar,
            score: entry.score,
            totalAnswerTimeMs: entry.totalAnswerTimeMs,
            isCorrect: entry.player.answers.find((ans: any) => ans.questionIndex === session.currentQuestionIndex)?.isCorrect || false
          }))
        : [...session.players].sort((a, b) => b.score - a.score).map((p: any, idx) => ({
            rank: idx + 1,
            nickname: p.nickname,
            avatar: p.avatar,
            score: p.score,
            isCorrect: p.answers.find((ans: any) => ans.questionIndex === session.currentQuestionIndex)?.isCorrect || false
          }));

      const optionCounts = computeOptionCounts(
        session.players || [],
        session.currentQuestionIndex,
        currentQuestion.options || []
      );

      clearAutoNextTimer(gamePin);
      clearAnswerReviewState(gamePin);

      // Show the Answer Review cleanly for 5 seconds on both host and player
      // screens before revealing the Leaderboard (or Final Podium on the last question).
      const reviewEndsAt = Date.now() + ANSWER_REVIEW_SECONDS * 1000;
      answerReviewDeadlines[gamePin] = reviewEndsAt;

      if (isLastQuestion) {
        finalPodiumTimers[gamePin] = setTimeout(() => {
          delete finalPodiumTimers[gamePin];
          delete answerReviewDeadlines[gamePin];
          void withRoomLock(gamePin, async () => {
            const liveSession = await getActiveSession(gamePin);
            if (!liveSession || liveSession.state !== 'SCOREBOARD') return;
            let liveQuiz = activeQuizzes[gamePin];
            if (!liveQuiz && !liveSession.randomizedQuestions?.length) {
              liveQuiz = await Quiz.findById(liveSession.quiz);
              if (liveQuiz) activeQuizzes[gamePin] = liveQuiz;
            }
            const liveQuestions = getSessionQuestions(liveSession, liveQuiz);
            await finalizeGameSession(io, gamePin, liveSession, liveQuestions);
          }).catch((err) => console.error('Final podium transition error:', err));
        }, ANSWER_REVIEW_SECONDS * 1000);

        io.to(`room:${gamePin}`).emit('question_ended', {
          correctOption: currentQuestion.correctOption,
          options: currentQuestion.options || [],
          optionCounts,
          leaderboard: leaderboardPayload,
          reviewEndsAt,
          isFinalQuestion: true,
          autoNext: false,
          autoNextDelaySeconds: 0,
          autoNextAt: null
        });
      } else {
        const autoNextEnabled = Boolean(session.autoNext);
        const autoNextDelay = clampAutoNextDelay(session.autoNextDelaySeconds);
        let autoNextAt: number | null = null;

        if (autoNextEnabled) {
          // Auto-Next delay starts AFTER the 5-second Answer Review finishes
          // so players always see both the Answer Review and the Leaderboard.
          autoNextAt = reviewEndsAt + autoNextDelay * 1000;
          autoNextDeadlines[gamePin] = autoNextAt;
          autoNextTimers[gamePin] = setTimeout(() => {
            void advanceToNextQuestion(io, gamePin);
          }, (ANSWER_REVIEW_SECONDS + autoNextDelay) * 1000);
        }

        io.to(`room:${gamePin}`).emit('question_ended', {
          correctOption: currentQuestion.correctOption,
          options: currentQuestion.options || [],
          optionCounts,
          leaderboard: leaderboardPayload,
          reviewEndsAt,
          isFinalQuestion: false,
          autoNext: autoNextEnabled,
          autoNextDelaySeconds: autoNextEnabled ? autoNextDelay : 0,
          autoNextAt
        });
      }
    });
  } catch (err) {
    console.error('Error ending question:', err);
  }
};

// Launches any question (Q1 on Start Game, or Q2..Qn on Next Question / Auto-Next)
// with a 3-second Get Ready preparation countdown before the answer clock begins.
const launchQuestionWithCountdown = (
  io: Server,
  gamePin: string,
  session: any,
  questions: any[],
  questionIndex: number,
  explicitEndsAt?: number
) => {
  clearAutoNextTimer(gamePin);
  clearGetReadyTimer(gamePin);
  clearAnswerReviewState(gamePin);
  if (activeTimers[gamePin]) {
    clearTimeout(activeTimers[gamePin]);
    delete activeTimers[gamePin];
  }

  const countdownEndsAt = explicitEndsAt || (Date.now() + GET_READY_SECONDS * 1000);
  const delayMs = Math.max(500, countdownEndsAt - Date.now());

  session.state = 'GET_READY';
  session.currentQuestionIndex = questionIndex;
  getReadyDeadlines[gamePin] = countdownEndsAt;

  GameSession.findByIdAndUpdate(session._id, {
    state: 'GET_READY',
    currentQuestionIndex: questionIndex
  }).catch(err => console.error('DB Update error:', err));

  syncSession(gamePin, session);

  io.to(`room:${gamePin}`).emit('question_countdown', {
    questionIndex,
    totalQuestions: questions.length,
    seconds: GET_READY_SECONDS,
    countdownEndsAt,
    backgroundMusic: session.backgroundMusic || 'off'
  });

  getReadyTimers[gamePin] = setTimeout(() => {
    delete getReadyTimers[gamePin];
    delete getReadyDeadlines[gamePin];

    void withRoomLock(gamePin, async () => {
      const liveSession = await getActiveSession(gamePin);
      if (
        !liveSession ||
        liveSession.state !== 'GET_READY' ||
        liveSession.currentQuestionIndex !== questionIndex
      ) {
        return;
      }

      let quiz = activeQuizzes[gamePin];
      if (!quiz && !liveSession.randomizedQuestions?.length) {
        quiz = await Quiz.findById(liveSession.quiz);
        if (!quiz) return;
        activeQuizzes[gamePin] = quiz;
      }

      const liveQuestions = getSessionQuestions(liveSession, quiz);
      const activeQ = liveQuestions[questionIndex];
      if (!activeQ) return;

      liveSession.state = 'QUESTION_ACTIVE';
      liveSession.questionActiveSince = new Date();

      GameSession.findByIdAndUpdate(liveSession._id, {
        state: 'QUESTION_ACTIVE',
        currentQuestionIndex: questionIndex,
        questionActiveSince: liveSession.questionActiveSince
      }).catch(err => console.error('DB Update error:', err));

      syncSession(gamePin, liveSession);

      io.to(`room:${gamePin}`).emit('question_start', {
        questionIndex,
        questionText: activeQ.question,
        options: activeQ.options,
        timeLimit: activeQ.timeLimit,
        totalQuestions: liveQuestions.length,
        backgroundMusic: liveSession.backgroundMusic || 'off'
      });

      startCountdown(io, gamePin, activeQ.timeLimit);
    }).catch((err) => console.error('Get Ready launch error:', err));
  }, delayMs);
};

// Shared room-locked progression helper used by both manual host_next_question
// and the server-authoritative Auto-Next timer.
const advanceToNextQuestion = async (io: Server, gamePin: string) => {
  clearAutoNextTimer(gamePin);
  try {
    await withRoomLock(gamePin, async () => {
      const session = await getActiveSession(gamePin, 'SCOREBOARD');
      if (!session || session.state !== 'SCOREBOARD') return;

      let quiz = activeQuizzes[gamePin];
      if (!quiz && !session.randomizedQuestions?.length) {
        quiz = await Quiz.findById(session.quiz);
        if (!quiz) return;
        activeQuizzes[gamePin] = quiz;
      }

      const questions = getSessionQuestions(session, quiz);
      const nextIndex = session.currentQuestionIndex + 1;

      if (nextIndex >= questions.length) {
        await finalizeGameSession(io, gamePin, session, questions);
        return;
      }

      launchQuestionWithCountdown(io, gamePin, session, questions, nextIndex);
    });
  } catch (err) {
    console.error('Error advancing to next question:', err);
  }
};
