import { Server } from 'socket.io';
import { getGlobalConfig } from '../models/AppConfig';
import { DailyChallengeSettlement, SoloAttempt } from '../models/SoloModels';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import { sendDailyChallengeWinnerEmail } from './emailService';
import { sendPushToUsers } from './pushService';
import { env } from '../config/env';

export const getLagosDateKey = (date = new Date()): string => {
  // Africa/Lagos is UTC+1 year-round (no DST)
  const lagosMs = date.getTime() + 60 * 60 * 1000;
  return new Date(lagosMs).toISOString().slice(0, 10);
};

export const shiftLagosDateKey = (dateKey: string, deltaDays: number): string => {
  const dt = new Date(`${dateKey}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
};

let settlingKey: string | null = null;

/**
 * Settles yesterday's Daily Challenge #1 leaderboard champion (Africa/Lagos) once,
 * awarding the configured coin prize directly into the winner's normal `coins`
 * balance (while keeping `dev`'s `coins === paidCoins + bonusCoins` invariant
 * consistent) and sending a Push + Email celebration alert.
 */
export const settleYesterdayDailyChallengeWinner = async (io?: Server | null): Promise<void> => {
  const todayKey = getLagosDateKey();
  const yesterdayKey = shiftLagosDateKey(todayKey, -1);

  if (settlingKey === yesterdayKey) return;

  const alreadySettled = await DailyChallengeSettlement.exists({ dateKey: yesterdayKey });
  if (alreadySettled) return;

  settlingKey = yesterdayKey;
  try {
    const config = await getGlobalConfig();
    const configuredReward = Math.min(20, Math.max(0, Math.round(Number(config.dailyChallengeWinnerCoins ?? 2))));

    // Aggregate top attempts for yesterdayKey (signed-in accounts only)
    const rankedCandidates = await SoloAttempt.aggregate([
      { $match: { mode: 'daily_challenge', dateKey: yesterdayKey, user: { $ne: null }, score: { $gt: 0 } } },
      { $sort: { score: -1, totalAnswerTimeMs: 1, createdAt: 1 } },
      {
        $group: {
          _id: '$user',
          nickname: { $first: '$nickname' },
          avatar: { $first: '$avatar' },
          score: { $first: '$score' },
          correctCount: { $first: '$correctCount' },
          questionCount: { $first: '$questionCount' },
          totalAnswerTimeMs: { $first: '$totalAnswerTimeMs' },
          dailySlot: { $first: '$dailySlot' },
          firstAt: { $first: '$createdAt' }
        }
      },
      { $sort: { score: -1, totalAnswerTimeMs: 1, firstAt: 1 } },
      { $limit: 25 }
    ]);

    let winnerRow: any = null;
    let winnerUserDoc: any = null;

    if (rankedCandidates.length > 0) {
      const candidateIds = rankedCandidates.map((c) => c._id);
      const users = await User.find({
        _id: { $in: candidateIds },
        status: 'active',
        emailVerified: { $ne: false },
        isAdmin: { $ne: true },
        isSuperAdmin: { $ne: true }
      })
        .select('_id displayName email avatarUrl')
        .lean();
      const eligibleMap = new Map(users.map((u: any) => [String(u._id), u]));

      for (const row of rankedCandidates) {
        const u = eligibleMap.get(String(row._id));
        if (!u) continue;
        // Minimum accuracy guardrail (>= 50% correct) prevents empty-day farming
        const minCorrectNeeded = Math.max(1, Math.ceil((Number(row.questionCount) || 10) * 0.5));
        if (Number(row.correctCount || 0) < minCorrectNeeded) continue;
        winnerRow = row;
        winnerUserDoc = u;
        break;
      }
    }

    const coinsToAward = winnerRow && winnerUserDoc ? configuredReward : 0;

    try {
      await DailyChallengeSettlement.create({
        dateKey: yesterdayKey,
        ...(winnerUserDoc ? { winnerUser: winnerUserDoc._id } : {}),
        winnerNickname: winnerRow?.nickname || winnerUserDoc?.displayName || '',
        winnerAvatar: winnerRow?.avatar || winnerUserDoc?.avatarUrl || '',
        score: winnerRow?.score || 0,
        correctCount: winnerRow?.correctCount || 0,
        questionCount: winnerRow?.questionCount || 0,
        totalAnswerTimeMs: winnerRow?.totalAnswerTimeMs || 0,
        ...(winnerRow?.dailySlot ? { dailySlot: winnerRow.dailySlot } : {}),
        coinsAwarded: coinsToAward,
        settledAt: new Date()
      });
    } catch (dupErr: any) {
      if (dupErr?.code === 11000) return;
      throw dupErr;
    }

    if (!winnerRow || !winnerUserDoc || coinsToAward <= 0) {
      return;
    }

    const rewardRef = `daily_winner:${yesterdayKey}`;
    try {
      const txn = await WalletTransaction.create({
        user: winnerUserDoc._id,
        type: 'daily_challenge_reward',
        coinsChange: coinsToAward,
        amountMoney: 0,
        description: `Daily Challenge #1 Champion (${yesterdayKey}) — ${Number(winnerRow.score).toLocaleString()} pts`,
        reference: rewardRef,
        status: 'completed',
        metadata: {
          dateKey: yesterdayKey,
          score: winnerRow.score,
          correctCount: winnerRow.correctCount,
          questionCount: winnerRow.questionCount
        }
      });

      const updatedUser = await User.findByIdAndUpdate(
        winnerUserDoc._id,
        { $inc: { coins: coinsToAward, bonusCoins: coinsToAward } },
        { new: true }
      ).select('coins paidCoins bonusCoins');

      if (io && updatedUser) {
        emitAdminTransaction(io, txn);
        emitWalletUpdate(io, String(winnerUserDoc._id), {
          coins: updatedUser.coins,
          paidCoins: updatedUser.paidCoins,
          bonusCoins: updatedUser.bonusCoins
        });
      }
    } catch (txnErr: any) {
      if (txnErr?.code === 11000) return;
      throw txnErr;
    }

    const baseUrl = (env.CLIENT_URL || 'https://www.quizhopper.online').trim().replace(/\/+$/, '');
    const soloUrl = `${baseUrl}/solo`;
    const winnerIdStr = String(winnerUserDoc._id);

    void sendPushToUsers(
      [winnerIdStr],
      {
        title: `🏆 You Won #1 Yesterday! (+${coinsToAward} Coins)`,
        body: `Congrats ${winnerRow.nickname || winnerUserDoc.displayName}! Your ${Number(winnerRow.score).toLocaleString()} pts topped ${yesterdayKey} — +${coinsToAward} Coins added!`,
        url: '/solo',
        tag: `daily-winner-${yesterdayKey}`,
        renotify: true,
        requireInteraction: true
      },
      'dailyChallenge'
    ).catch(() => {});

    if (winnerUserDoc.email) {
      void sendDailyChallengeWinnerEmail({
        to: winnerUserDoc.email,
        name: winnerUserDoc.displayName || winnerRow.nickname || 'Champion',
        dateKey: yesterdayKey,
        score: Number(winnerRow.score || 0),
        correctCount: Number(winnerRow.correctCount || 0),
        questionCount: Number(winnerRow.questionCount || 10),
        coinsAwarded: coinsToAward,
        soloUrl
      }).catch(() => {});
    }

    console.log(
      `[DailyChallengeSettlement] Awarded +${coinsToAward} Coins to #1 ${winnerUserDoc.displayName} (${yesterdayKey}, ${winnerRow.score} pts).`
    );
  } finally {
    if (settlingKey === yesterdayKey) settlingKey = null;
  }
};
