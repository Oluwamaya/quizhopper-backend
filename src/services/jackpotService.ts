import crypto from 'crypto';
import { Server } from 'socket.io';
import { IQuestion } from '../models/Quiz';
import { GameSession, IGameSession, IJackpotWinner } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig } from '../models/AppConfig';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import {
  sendJackpotRefundEmail,
  sendJackpotWinnerEmail,
  sendPrizeWalletPayoutEmail
} from './emailService';

// Cryptographically unbiased Fisher-Yates shuffle
export const shuffleArray = <T>(items: T[]): T[] => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

// Randomizes both question order and each question's answer option order.
// `correctOption` is matched by exact text throughout the codebase, so
// shuffling options is always safe.
export const buildRandomizedQuestions = (questions: IQuestion[], defaultTimeLimit?: number): IQuestion[] => {
  const shuffledQuestions = shuffleArray(questions);
  return shuffledQuestions.map((q) => ({
    question: q.question.trim(),
    options: shuffleArray(q.options.map((o) => o.trim())),
    correctOption: q.correctOption.trim(),
    timeLimit: Number.isFinite(q.timeLimit) && q.timeLimit >= 5 && q.timeLimit <= 120
      ? Math.floor(q.timeLimit)
      : (defaultTimeLimit && defaultTimeLimit >= 5 && defaultTimeLimit <= 120 ? Math.floor(defaultTimeLimit) : 15)
  }));
};

// Returns the authoritative question list for a session: Jackpot sessions use
// their per-session randomized snapshot; standard v1 sessions use the quiz doc.
export const getSessionQuestions = (session: any, fallbackQuiz?: any): IQuestion[] => {
  if (Array.isArray(session?.randomizedQuestions) && session.randomizedQuestions.length > 0) {
    return session.randomizedQuestions;
  }
  return fallbackQuiz?.questions || [];
};

// Computes a player's total answer time across all questions in the quiz.
// Unanswered / timed-out questions incur the full question timeLimit so
// skipping a question can never yield a lower total time than answering.
export const computePlayerTotalTimeMs = (player: any, questions: IQuestion[]): number => {
  const answersByIndex = new Map<number, any>();
  for (const ans of player.answers || []) {
    answersByIndex.set(ans.questionIndex, ans);
  }

  let totalMs = 0;
  for (let i = 0; i < questions.length; i++) {
    const qLimitMs = (questions[i]?.timeLimit || 15) * 1000;
    const ans = answersByIndex.get(i);
    if (ans && typeof ans.timeTakenMs === 'number' && Number.isFinite(ans.timeTakenMs)) {
      totalMs += Math.max(0, Math.min(Math.round(ans.timeTakenMs), qLimitMs));
    } else {
      totalMs += qLimitMs;
    }
  }
  return totalMs;
};

// Determines when a player finished answering (timestamp of their latest
// submitted answer, falling back to joinedAt if they submitted none).
export const getPlayerFinishedAt = (player: any): Date => {
  if (player.lastAnswerAt) {
    return new Date(player.lastAnswerAt);
  }
  const answers = player.answers || [];
  if (answers.length > 0) {
    let latestMs = 0;
    for (const ans of answers) {
      const ts = ans.submittedAt ? new Date(ans.submittedAt).getTime() : 0;
      if (ts > latestMs) latestMs = ts;
    }
    if (latestMs > 0) return new Date(latestMs);
  }
  return new Date(player.joinedAt || Date.now());
};

export interface RankedPlayerEntry {
  player: any;
  score: number;
  totalAnswerTimeMs: number;
  finishedAt: Date;
}

// Ranks players by:
// 1. Higher score
// 2. Lower total answer time (ms)
// 3. Earlier finish timestamp
// 4. Earlier lobby join (deterministic fallback)
export const rankJackpotPlayers = (players: any[], questions: IQuestion[]): RankedPlayerEntry[] => {
  const enriched: RankedPlayerEntry[] = (players || []).map((player) => ({
    player,
    score: player.score || 0,
    totalAnswerTimeMs: computePlayerTotalTimeMs(player, questions),
    finishedAt: getPlayerFinishedAt(player)
  }));

  enriched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.totalAnswerTimeMs !== b.totalAnswerTimeMs) return a.totalAnswerTimeMs - b.totalAnswerTimeMs;
    const finishDiff = a.finishedAt.getTime() - b.finishedAt.getTime();
    if (finishDiff !== 0) return finishDiff;
    const aJoin = new Date(a.player.joinedAt || 0).getTime();
    const bJoin = new Date(b.player.joinedAt || 0).getTime();
    return aJoin - bJoin;
  });

  return enriched;
};

// Computes the Top N winners (1..5) enriched with authoritative User contact details
// and their allocated per-rank prizeNaira from the room's prizeBreakdown.
export const buildTop5Winners = async (session: any, questions: IQuestion[]): Promise<IJackpotWinner[]> => {
  const maxWinners = Math.min(5, Math.max(1, Number(session.jackpot?.winnerCount || 5)));
  const ranked = rankJackpotPlayers(session.players || [], questions).slice(0, maxWinners);
  const userIds = ranked
    .map((entry) => entry.player.userId)
    .filter((id) => Boolean(id));

  const users = userIds.length > 0
    ? await User.find({ _id: { $in: userIds } }).select('displayName email phone avatarUrl')
    : [];
  const userMap = new Map<string, any>(users.map((u) => [String(u._id), u]));

  const breakdownMap = new Map<number, number>();
  for (const row of session.jackpot?.prizeBreakdown || []) {
    if (row && Number.isFinite(Number(row.rank)) && Number.isFinite(Number(row.amountNaira))) {
      breakdownMap.set(Number(row.rank), Math.max(0, Math.round(Number(row.amountNaira))));
    }
  }

  return ranked.map((entry, idx) => {
    const rank = idx + 1;
    const uid = entry.player.userId ? String(entry.player.userId) : undefined;
    const userDoc = uid ? userMap.get(uid) : null;
    return {
      rank,
      userId: entry.player.userId,
      displayName: userDoc?.displayName || entry.player.nickname,
      nickname: entry.player.nickname,
      email: userDoc?.email || '',
      phone: userDoc?.phone || '',
      avatar: entry.player.avatar,
      score: entry.score,
      totalAnswerTimeMs: entry.totalAnswerTimeMs,
      finishedAt: entry.finishedAt,
      prizeNaira: breakdownMap.get(rank) || 0,
      payoutCredited: false
    };
  });
};

// Public/player-safe view of a live Jackpot or Creator Prize Room (never includes questions/answers)
export const serializeLiveJackpotRoom = (
  session: any,
  currentUserId?: string,
  options?: { includePinForInvite?: boolean }
) => {
  const players = session.players || [];
  const paidCount = Math.max(session.jackpot?.paidSeatsCount ?? 0, players.length);
  const limit = session.playerLimit || 10;
  const spotsLeft = Math.max(0, limit - paidCount);
  const matchedPlayer = currentUserId
    ? players.find((p: any) => p.userId && String(p.userId) === String(currentUserId))
    : null;

  return {
    id: String(session._id),
    gamePin: matchedPlayer || options?.includePinForInvite ? session.gamePin : undefined,
    title: session.jackpot?.title || 'Jackpot Room',
    isPrivate: Boolean(session.jackpot?.isPrivate),
    prizeType: session.jackpot?.prizeType || 'cash',
    prizeLabel: session.jackpot?.prizeLabel || '',
    roomCategory: session.jackpot?.roomCategory || 'jackpot',
    hostHandle: session.jackpot?.hostHandle || '',
    hostSocialPlatform: session.jackpot?.hostSocialPlatform || '',
    hostSocialUrl: session.jackpot?.hostSocialUrl || '',
    winnerCount: session.jackpot?.winnerCount || 5,
    prizeBreakdown: session.jackpot?.prizeBreakdown || [],
    prizePoolEscrowNaira: session.jackpot?.prizePoolEscrowNaira || 0,
    escrowVerified: session.jackpot?.escrowStatus === 'locked' || session.jackpot?.escrowStatus === 'settled',
    entryCostCoins: session.jackpot?.entryCostCoins ?? 3,
    playerLimit: limit,
    playersJoined: paidCount,
    spotsLeft,
    isFull: paidCount >= limit,
    state: session.state,
    totalQuestions: Array.isArray(session.randomizedQuestions) ? session.randomizedQuestions.length : 0,
    defaultTimeLimit: session.jackpot?.defaultTimeLimit ?? 15,
    scheduledAt: session.jackpot?.scheduledAt || null,
    hasJoined: Boolean(matchedPlayer),
    isOwner: Boolean(currentUserId && String(session.host) === String(currentUserId)),
    myNickname: matchedPlayer?.nickname,
    myAvatar: matchedPlayer?.avatar,
    createdAt: session.createdAt
  };
};

// Notify all connected clients whenever live Jackpot room availability/counts change.
// Coalesced with a 2-second throttle window so a burst of 100 players joining at once
// doesn't trigger 100 global broadcasts × 100 client GET /api/jackpot/live refetches.
let jackpotLiveEmitTimer: NodeJS.Timeout | null = null;
let lastJackpotLiveEmitAt = 0;
const JACKPOT_LIVE_EMIT_MIN_INTERVAL_MS = 2000;

export const emitJackpotLiveUpdate = (io: Server | undefined | null, immediate = false) => {
  if (!io) return;

  const now = Date.now();
  const elapsed = now - lastJackpotLiveEmitAt;

  if (immediate || elapsed >= JACKPOT_LIVE_EMIT_MIN_INTERVAL_MS) {
    if (jackpotLiveEmitTimer) {
      clearTimeout(jackpotLiveEmitTimer);
      jackpotLiveEmitTimer = null;
    }
    lastJackpotLiveEmitAt = now;
    io.emit('jackpot_live_updated', { timestamp: now });
    return;
  }

  if (!jackpotLiveEmitTimer) {
    jackpotLiveEmitTimer = setTimeout(() => {
      jackpotLiveEmitTimer = null;
      lastJackpotLiveEmitAt = Date.now();
      io.emit('jackpot_live_updated', { timestamp: lastJackpotLiveEmitAt });
    }, JACKPOT_LIVE_EMIT_MIN_INTERVAL_MS - elapsed);
  }
};

// Atomically and idempotently refund a single paid JackpotEntry (used when
// admin removes a player from a Jackpot lobby before the game starts).
export const refundSingleJackpotEntry = async (
  io: Server | undefined | null,
  sessionId: string,
  userId: string,
  title: string,
  reason: string
): Promise<{ refunded: boolean; coinsRefunded: number }> => {
  const now = new Date();
  const entry = await JackpotEntry.findOneAndUpdate(
    { gameSession: sessionId, user: userId, status: 'paid' },
    { $set: { status: 'refunded', refundedAt: now } },
    { new: true }
  );

  if (!entry) {
    return { refunded: false, coinsRefunded: 0 };
  }

  // Free the seat count on the session
  await GameSession.updateOne(
    { _id: sessionId, 'jackpot.paidSeatsCount': { $gt: 0 } },
    { $inc: { 'jackpot.paidSeatsCount': -1 } }
  );

  if (entry.coinsPaid > 0) {
    const reference = `jackpot_refund:${sessionId}:${userId}:${entry._id}`;
    try {
      const txn = await WalletTransaction.create({
        user: entry.user,
        type: 'jackpot_refund',
        amountMoney: 0,
        coinsChange: entry.coinsPaid,
        description: `Refund for Jackpot Room "${title}" (${reason})`,
        reference,
        status: 'completed'
      });

      const paidBack = entry.paidCoinsUsed > 0 || entry.bonusCoinsUsed > 0 ? entry.paidCoinsUsed : entry.coinsPaid;
      const bonusBack = entry.bonusCoinsUsed || 0;

      const updatedUser = await User.findByIdAndUpdate(
        entry.user,
        { $inc: { coins: entry.coinsPaid, paidCoins: paidBack, bonusCoins: bonusBack } },
        { new: true }
      );

      emitAdminTransaction(io, txn);
      emitWalletUpdate(io, String(entry.user), {
        coins: updatedUser?.coins,
        paidCoins: updatedUser?.paidCoins,
        bonusCoins: updatedUser?.bonusCoins
      });
      if (updatedUser?.email) {
        sendJackpotRefundEmail({
          to: updatedUser.email,
          name: updatedUser.displayName || entry.nickname,
          roomTitle: title,
          coinsRefunded: entry.coinsPaid,
          reason
        }).catch(() => {});
      }
    } catch (err: any) {
      if (err.code !== 11000) throw err; // already refunded
    }
  }

  return { refunded: true, coinsRefunded: entry.coinsPaid };
};

// Atomically cancels a non-finished Jackpot Room and refunds every paid entry
// exactly once. Safe to call concurrently from admin cancel, host_close_room,
// or the inactivity cleanup cron.
export const cancelAndRefundJackpotRoom = async (
  io: Server | undefined | null,
  sessionIdOrPin: { sessionId?: string; gamePin?: string },
  reason: string
): Promise<{ session: IGameSession | null; refundedCount: number; totalCoinsRefunded: number; escrowRefundedNaira: number }> => {
  const filter: any = { isJackpot: true };
  if (sessionIdOrPin.sessionId) filter._id = sessionIdOrPin.sessionId;
  else if (sessionIdOrPin.gamePin) filter.gamePin = sessionIdOrPin.gamePin;
  else return { session: null, refundedCount: 0, totalCoinsRefunded: 0, escrowRefundedNaira: 0 };

  const now = new Date();

  // Transition any unfinished Jackpot room to CANCELLED. Never cancel a FINISHED room.
  let session = await GameSession.findOneAndUpdate(
    { ...filter, state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] } },
    {
      $set: {
        state: 'CANCELLED',
        finishedAt: now,
        'jackpot.cancelReason': reason,
        'jackpot.refundProcessedAt': now
      }
    },
    { new: true }
  );

  if (!session) {
    // Already cancelled? Check if any unpaid refund entries remain (crash recovery)
    const existing = await GameSession.findOne(filter);
    if (!existing || existing.state !== 'CANCELLED') {
      return { session: existing, refundedCount: 0, totalCoinsRefunded: 0, escrowRefundedNaira: 0 };
    }
    session = existing;
  }

  const title = session.jackpot?.title || 'Jackpot Room';
  const paidEntries = await JackpotEntry.find({ gameSession: session._id, status: 'paid' });

  let refundedCount = 0;
  let totalCoinsRefunded = 0;

  for (const candidate of paidEntries) {
    // Atomic claim per entry ensures zero double-refunds even under concurrent calls
    const claimed = await JackpotEntry.findOneAndUpdate(
      { _id: candidate._id, status: 'paid' },
      { $set: { status: 'refunded', refundedAt: now } },
      { new: true }
    );
    if (!claimed) continue;

    refundedCount++;
    if (claimed.coinsPaid > 0) {
      const reference = `jackpot_refund:${session._id}:${claimed.user}:${claimed._id}`;
      try {
        const txn = await WalletTransaction.create({
          user: claimed.user,
          type: 'jackpot_refund',
          amountMoney: 0,
          coinsChange: claimed.coinsPaid,
          description: `Auto-refund for cancelled Jackpot Room "${title}" (${reason})`,
          reference,
          status: 'completed'
        });

        const paidBack = claimed.paidCoinsUsed > 0 || claimed.bonusCoinsUsed > 0 ? claimed.paidCoinsUsed : claimed.coinsPaid;
        const bonusBack = claimed.bonusCoinsUsed || 0;

        const updatedUser = await User.findByIdAndUpdate(
          claimed.user,
          { $inc: { coins: claimed.coinsPaid, paidCoins: paidBack, bonusCoins: bonusBack } },
          { new: true }
        );

        totalCoinsRefunded += claimed.coinsPaid;
        emitAdminTransaction(io, txn);
        emitWalletUpdate(io, String(claimed.user), {
          coins: updatedUser?.coins,
          paidCoins: updatedUser?.paidCoins,
          bonusCoins: updatedUser?.bonusCoins
        });
        if (updatedUser?.email) {
          sendJackpotRefundEmail({
            to: updatedUser.email,
            name: updatedUser.displayName || claimed.nickname,
            roomTitle: title,
            coinsRefunded: claimed.coinsPaid,
            reason
          }).catch(() => {});
        }
      } catch (err: any) {
        if (err.code !== 11000) {
          console.error(`Failed refunding JackpotEntry ${claimed._id}:`, err);
        }
      }
    }
  }

  // Atomically refund 100% of any locked escrow (prize pool + 0-coin creator platform fee)
  // back to the hosting Admin / Content Creator's wallet on cancellation.
  let escrowRefundedNaira = 0;
  const escrowRefundClaim = await GameSession.findOneAndUpdate(
    { _id: session._id, 'jackpot.escrowStatus': 'locked' },
    { $set: { 'jackpot.escrowStatus': 'refunded' } },
    { new: true }
  );

  if (escrowRefundClaim?.jackpot) {
    const prizeEscrow = Math.max(0, Number(escrowRefundClaim.jackpot.prizePoolEscrowNaira || 0));
    const feeEscrow = Math.max(0, Number(escrowRefundClaim.jackpot.platformFeeEscrowNaira || 0));
    const totalEscrowReturn = prizeEscrow + feeEscrow;

    if (totalEscrowReturn > 0) {
      escrowRefundedNaira = totalEscrowReturn;
      const hostUpdated = await User.findByIdAndUpdate(
        escrowRefundClaim.host,
        { $inc: { balance: totalEscrowReturn } },
        { new: true }
      );
      const balanceAfter = hostUpdated?.balance ?? totalEscrowReturn;
      const balanceBefore = Math.max(0, balanceAfter - totalEscrowReturn);
      const isCreatorRoom = escrowRefundClaim.jackpot.roomCategory === 'creator';

      try {
        const escrowTxn = await WalletTransaction.create({
          user: escrowRefundClaim.host,
          type: isCreatorRoom ? 'creator_escrow_refund' : 'jackpot_escrow_refund',
          amountMoney: totalEscrowReturn,
          coinsChange: 0,
          balanceBefore,
          balanceAfter,
          description: `Escrow refund for cancelled ${isCreatorRoom ? 'Creator Prize' : 'Jackpot'} Room "${title}" (${reason})`,
          reference: `escrow_refund:${escrowRefundClaim._id}`,
          status: 'completed'
        });
        emitAdminTransaction(io, escrowTxn);
      } catch (escErr: any) {
        if (escErr.code !== 11000) {
          console.error(`Failed logging escrow refund for ${escrowRefundClaim._id}:`, escErr);
        }
      }

      if (hostUpdated) {
        emitWalletUpdate(io, String(hostUpdated._id), {
          balance: hostUpdated.balance,
          coins: hostUpdated.coins,
          paidCoins: hostUpdated.paidCoins,
          bonusCoins: hostUpdated.bonusCoins
        });
      }
    }
  }

  emitJackpotLiveUpdate(io);
  return { session, refundedCount, totalCoinsRefunded, escrowRefundedNaira };
};

// Atomically settles an escrowed Jackpot or Creator Prize Room upon completion:
// 1. Credits each Top N winner's allocated Naira prize directly into their wallet.
// 2. Refunds any unfilled rank prize pool back to the host's wallet.
// 3. For paid Content Creator rooms, credits Creator's configured revenue share %
//    (default 70%) strictly from real paidCoinsUsed entries.
export const settleEscrowedRoomPayouts = async (
  io: Server | undefined | null,
  session: any,
  winners: IJackpotWinner[]
): Promise<{
  settled: boolean;
  totalWinnersPaidNaira: number;
  unclaimedRefundNaira: number;
  creatorRevenueNaira: number;
}> => {
  const roomCategory: 'jackpot' | 'creator' =
    session.jackpot?.roomCategory === 'creator' ? 'creator' : 'jackpot';
  const title = session.jackpot?.title || (roomCategory === 'creator' ? 'Creator Prize Room' : 'Jackpot Room');

  // Claim escrow settlement atomically so a room can never settle twice
  const claimed = await GameSession.findOneAndUpdate(
    { _id: session._id, 'jackpot.escrowStatus': 'locked' },
    {
      $set: {
        'jackpot.escrowStatus': 'settled',
        'jackpot.payoutProcessedAt': new Date()
      }
    },
    { new: true }
  );

  if (!claimed || !claimed.jackpot) {
    return {
      settled: false,
      totalWinnersPaidNaira: 0,
      unclaimedRefundNaira: 0,
      creatorRevenueNaira: 0
    };
  }

  const totalEscrow = Math.max(0, Number(claimed.jackpot.prizePoolEscrowNaira || 0));
  let totalWinnersPaidNaira = 0;

  // 1. Credit each qualifying winner's Naira wallet directly
  for (const w of winners) {
    const prizeNaira = Math.max(0, Math.round(Number(w.prizeNaira || 0)));
    if (!w.userId || prizeNaira <= 0) continue;

    // Never exceed the locked escrow budget
    if (totalWinnersPaidNaira + prizeNaira > totalEscrow) continue;

    const winRef = `prize_win:${claimed._id}:r${w.rank}:${w.userId}`;
    try {
      const winnerUser = await User.findByIdAndUpdate(
        w.userId,
        { $inc: { balance: prizeNaira } },
        { new: true }
      );
      if (!winnerUser) continue;

      const balanceAfter = winnerUser.balance;
      const balanceBefore = Math.max(0, balanceAfter - prizeNaira);

      const winTxn = await WalletTransaction.create({
        user: winnerUser._id,
        type: roomCategory === 'creator' ? 'creator_prize_win' : 'jackpot_prize_win',
        amountMoney: prizeNaira,
        coinsChange: 0,
        balanceBefore,
        balanceAfter,
        description: `Won #${w.rank} in ${roomCategory === 'creator' ? 'Creator Prize' : 'Jackpot'} Room "${title}" (+₦${prizeNaira.toLocaleString()})`,
        reference: winRef,
        status: 'completed',
        metadata: { sessionId: String(claimed._id), rank: w.rank, roomCategory }
      });

      w.payoutCredited = true;
      totalWinnersPaidNaira += prizeNaira;

      emitAdminTransaction(io, winTxn);
      emitWalletUpdate(io, String(winnerUser._id), {
        balance: winnerUser.balance,
        coins: winnerUser.coins,
        paidCoins: winnerUser.paidCoins,
        bonusCoins: winnerUser.bonusCoins
      });

      if (winnerUser.email) {
        sendPrizeWalletPayoutEmail({
          to: winnerUser.email,
          name: winnerUser.displayName || w.nickname,
          rank: w.rank,
          roomTitle: title,
          prizeNaira,
          score: w.score,
          totalAnswerTimeMs: w.totalAnswerTimeMs,
          roomCategory
        }).catch(() => {});
      }
    } catch (winErr: any) {
      if (winErr.code !== 11000) {
        console.error(`[Escrow] Failed crediting winner rank #${w.rank} for ${claimed._id}:`, winErr);
      }
    }
  }

  // 2. Refund any unclaimed escrow (when fewer players finished than winnerCount) back to host
  const unclaimedRefundNaira = Math.max(0, totalEscrow - totalWinnersPaidNaira);
  if (unclaimedRefundNaira > 0) {
    const hostRefundUser = await User.findByIdAndUpdate(
      claimed.host,
      { $inc: { balance: unclaimedRefundNaira } },
      { new: true }
    );
    if (hostRefundUser) {
      const balanceAfter = hostRefundUser.balance;
      const balanceBefore = Math.max(0, balanceAfter - unclaimedRefundNaira);
      try {
        const unclaimedTxn = await WalletTransaction.create({
          user: hostRefundUser._id,
          type: roomCategory === 'creator' ? 'creator_escrow_refund' : 'jackpot_escrow_refund',
          amountMoney: unclaimedRefundNaira,
          coinsChange: 0,
          balanceBefore,
          balanceAfter,
          description: `Unclaimed prize positions refunded from "${title}" (+₦${unclaimedRefundNaira.toLocaleString()})`,
          reference: `escrow_unclaimed:${claimed._id}`,
          status: 'completed'
        });
        emitAdminTransaction(io, unclaimedTxn);
      } catch (e: any) {
        if (e.code !== 11000) console.error('[Escrow] Unclaimed refund ledger error:', e);
      }
      emitWalletUpdate(io, String(hostRefundUser._id), {
        balance: hostRefundUser.balance,
        coins: hostRefundUser.coins,
        paidCoins: hostRefundUser.paidCoins,
        bonusCoins: hostRefundUser.bonusCoins
      });
    }
  }

  // 3. Content Creator paid-coin entry revenue share (default 70% Creator / 30% Platform)
  let creatorRevenueNaira = 0;
  if (roomCategory === 'creator' && (claimed.jackpot.entryCostCoins || 0) > 0) {
    const [config, paidEntriesAgg] = await Promise.all([
      getGlobalConfig(),
      JackpotEntry.aggregate([
        { $match: { gameSession: claimed._id, status: 'paid' } },
        { $group: { _id: null, totalPaidCoins: { $sum: '$paidCoinsUsed' } } }
      ])
    ]);

    const totalPaidCoins = paidEntriesAgg.length > 0 ? Number(paidEntriesAgg[0].totalPaidCoins || 0) : 0;
    const sharePercent = Math.min(95, Math.max(0, Number(config.creatorRevenueSharePercent ?? 70)));
    const grossEntryNaira = totalPaidCoins * (config.coinPrice || 200);
    creatorRevenueNaira = Math.round((grossEntryNaira * sharePercent) / 100);

    if (creatorRevenueNaira > 0) {
      const creatorUser = await User.findByIdAndUpdate(
        claimed.host,
        { $inc: { balance: creatorRevenueNaira } },
        { new: true }
      );
      if (creatorUser) {
        const balanceAfter = creatorUser.balance;
        const balanceBefore = Math.max(0, balanceAfter - creatorRevenueNaira);
        try {
          const revTxn = await WalletTransaction.create({
            user: creatorUser._id,
            type: 'creator_revenue_share',
            amountMoney: creatorRevenueNaira,
            coinsChange: 0,
            balanceBefore,
            balanceAfter,
            description: `Creator ${sharePercent}% entry revenue share for "${title}" (${totalPaidCoins} paid coins)`,
            reference: `creator_rev:${claimed._id}`,
            status: 'completed',
            metadata: { sessionId: String(claimed._id), totalPaidCoins, sharePercent, grossEntryNaira }
          });
          emitAdminTransaction(io, revTxn);
        } catch (revErr: any) {
          if (revErr.code !== 11000) console.error('[Escrow] Creator revenue share ledger error:', revErr);
        }
        emitWalletUpdate(io, String(creatorUser._id), {
          balance: creatorUser.balance,
          coins: creatorUser.coins,
          paidCoins: creatorUser.paidCoins,
          bonusCoins: creatorUser.bonusCoins
        });
      }
    }
  }

  return {
    settled: true,
    totalWinnersPaidNaira,
    unclaimedRefundNaira,
    creatorRevenueNaira
  };
};

// Fire-and-forget ZeptoMail notification for legacy non-escrowed Jackpot rooms
export const notifyJackpotWinnersByEmail = (
  roomTitle: string,
  prizeLabel: string,
  winners: IJackpotWinner[]
) => {
  if (!Array.isArray(winners) || winners.length === 0) return;
  Promise.allSettled(
    winners
      .filter((w) => w.email && !w.payoutCredited)
      .map((w) =>
        sendJackpotWinnerEmail({
          to: w.email,
          name: w.displayName || w.nickname,
          rank: w.rank,
          roomTitle,
          prizeLabel,
          score: w.score,
          totalAnswerTimeMs: w.totalAnswerTimeMs
        })
      )
  ).catch(() => {});
};
