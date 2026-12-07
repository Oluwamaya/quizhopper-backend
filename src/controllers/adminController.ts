import { Response } from 'express';
import { User } from '../models/User';
import { Quiz } from '../models/Quiz';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig, IAppConfig } from '../models/AppConfig';
import { AuthRequest } from '../middlewares/authMiddleware';
import { sendServerError } from '../middlewares/errorHandler';
import { emitWalletUpdate } from '../utils/adminEvents';
import { env } from '../config/env';
import { sendPlatformAnnouncementEmail } from '../services/emailService';
import { clearAnthropicUsageHistory, getAnthropicCreditSummary } from '../services/aiQuizService';
import { sendPushToAllSubscribed } from '../services/pushService';

// Escape regex metacharacters so user search input is always treated as a
// literal substring — an unescaped pattern could both cause a NoSQL/ReDoS
// style catastrophic-backtracking match and behave unexpectedly for users
// who type things like "." or "(".
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Public-safe subset of platform rules shared across dashboards and modals
export const serializePublicConfig = (config: IAppConfig) => ({
  freeTierLimit: config.freeTierLimit,
  extraPlayerCoinCost: config.extraPlayerCoinCost,
  coinPrice: config.coinPrice,
  signupCoinGift: config.signupCoinGift,
  aiGenerationCoinCost: config.aiGenerationCoinCost,
  soloDailyCustomAiLimit: config.soloDailyCustomAiLimit ?? 5,
  updatedAt: config.updatedAt
});

export const getPublicPlatformConfig = async (_req: AuthRequest, res: Response) => {
  try {
    const config = await getGlobalConfig();
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, config: serializePublicConfig(config) });
  } catch (error: any) {
    return sendServerError(res, error, 'getPublicPlatformConfig');
  }
};

// Retrieve global system configuration (commission rate, player limit)
export const getAdminConfig = async (req: AuthRequest, res: Response) => {
  try {
    const config = await getGlobalConfig();
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, config });
  } catch (error: any) {
    return sendServerError(res, error, 'getAdminConfig');
  }
};

// Update global system configuration (commission rate, player limit)
export const updateAdminConfig = async (req: AuthRequest, res: Response) => {
  try {
    const {
      freeTierLimit,
      extraPlayerCoinCost,
      coinPrice,
      quizPriceCoins,
      signupCoinGift,
      aiGenerationCoinCost,
      soloDailyCustomAiLimit
    } = req.body;
    const config = await getGlobalConfig();

    if (freeTierLimit !== undefined) {
      if (freeTierLimit < 2 || freeTierLimit > 1000) {
        return res.status(400).json({ success: false, message: 'Free-tier player limit must be between 2 and 1000' });
      }
      config.freeTierLimit = freeTierLimit;
    }

    if (extraPlayerCoinCost !== undefined) {
      if (extraPlayerCoinCost < 0) {
        return res.status(400).json({ success: false, message: 'Extra player coin cost must be 0 or greater' });
      }
      config.extraPlayerCoinCost = extraPlayerCoinCost;
    }

    if (coinPrice !== undefined) {
      if (coinPrice <= 0) {
        return res.status(400).json({ success: false, message: 'Coin exchange rate must be greater than 0' });
      }
      config.coinPrice = coinPrice;
    }

    if (quizPriceCoins !== undefined) {
      if (quizPriceCoins < 0 || quizPriceCoins > 10) {
        return res.status(400).json({ success: false, message: 'Default quiz price must be between 0 and 10 coins' });
      }
      config.quizPriceCoins = quizPriceCoins;
    }

    if (signupCoinGift !== undefined) {
      if (signupCoinGift < 0 || signupCoinGift > 1000) {
        return res.status(400).json({ success: false, message: 'Signup coin gift must be between 0 and 1000' });
      }
      config.signupCoinGift = signupCoinGift;
    }

    if (aiGenerationCoinCost !== undefined) {
      if (aiGenerationCoinCost < 0 || aiGenerationCoinCost > 1000) {
        return res.status(400).json({ success: false, message: 'AI generation coin cost must be between 0 and 1000' });
      }
      config.aiGenerationCoinCost = aiGenerationCoinCost;
    }

    if (soloDailyCustomAiLimit !== undefined) {
      const parsedLimit = Math.floor(Number(soloDailyCustomAiLimit));
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        return res.status(400).json({ success: false, message: 'Solo daily custom AI quiz limit must be between 1 and 100' });
      }
      config.soloDailyCustomAiLimit = parsedLimit;
    }

    config.updatedAt = new Date();
    await config.save();

    const io = req.app.get('socketio');
    if (io) {
      io.emit('platform_config_updated', serializePublicConfig(config));
    }

    return res.status(200).json({ success: true, message: 'Settings updated successfully', config });
  } catch (error: any) {
    return sendServerError(res, error, 'updateAdminConfig');
  }
};

// Retrieve overall platform statistics + separated Normal Gameplay vs Jackpot Wallet accounting (Super Admin only)
export const getPlatformStats = async (req: AuthRequest, res: Response) => {
  try {
    const config = await getGlobalConfig();
    const coinPrice = config.coinPrice || 200;

    const [
      totalUsers,
      totalQuizzes,
      activeSessions,
      totalFinishedGames,
      normalActiveRooms,
      normalFinishedGames,
      jackpotLiveRooms,
      jackpotFinishedRooms,
      jackpotCancelledRooms,
      totalJackpotPaidEntries,
      coinsAgg,
      depositAgg,
      txnBreakdown,
      anthropicSummary
    ] = await Promise.all([
      User.countDocuments(),
      Quiz.countDocuments({ isDefault: false }),
      GameSession.countDocuments({ state: { $nin: ['FINISHED', 'CANCELLED'] } }),
      GameSession.countDocuments({ state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: { $ne: true }, state: { $nin: ['FINISHED', 'CANCELLED'] } }),
      GameSession.countDocuments({ isJackpot: { $ne: true }, state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' }, state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] } }),
      GameSession.countDocuments({ isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' }, state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' }, state: 'CANCELLED' }),
      JackpotEntry.countDocuments({ status: 'paid' }),
      WalletTransaction.aggregate([
        { $match: { coinsChange: { $gt: 0 }, status: 'completed' } },
        { $group: { _id: null, total: { $sum: '$coinsChange' } } }
      ]),
      WalletTransaction.aggregate([
        { $match: { type: 'deposit', status: 'completed' } },
        { $group: { _id: null, total: { $sum: '$amountMoney' } } }
      ]),
      WalletTransaction.aggregate([
        { $match: { status: 'completed' } },
        {
          $group: {
            _id: '$type',
            totalCoins: { $sum: '$coinsChange' },
            totalMoney: { $sum: '$amountMoney' },
            count: { $sum: 1 }
          }
        }
      ]),
      getAnthropicCreditSummary()
    ]);

    const byType = new Map<string, { totalCoins: number; totalMoney: number; count: number }>();
    for (const row of txnBreakdown) {
      byType.set(row._id, {
        totalCoins: row.totalCoins || 0,
        totalMoney: row.totalMoney || 0,
        count: row.count || 0
      });
    }

    const totalCoinsAccumulated = coinsAgg.length > 0 ? coinsAgg[0].total : 0;
    const totalMoneyDeposited = depositAgg.length > 0 ? depositAgg[0].total : 0;

    // Separated Normal Gameplay Wallet calculations
    const hostingCoinsSpent = Math.abs(byType.get('host_game')?.totalCoins || 0);
    const aiCoinsSpent = Math.abs(byType.get('ai_quiz_generation')?.totalCoins || 0);
    const totalNormalCoinsSpent = hostingCoinsSpent + aiCoinsSpent;
    const totalCoinsPurchased = byType.get('buy_coins')?.totalCoins || 0;
    const signupBonusCoins = byType.get('signup_bonus')?.totalCoins || 0;

    // Separated Jackpot Wallet calculations
    const jackpotGrossCoins = Math.abs(byType.get('jackpot_entry')?.totalCoins || 0);
    const jackpotRefundedCoins = Math.abs(byType.get('jackpot_refund')?.totalCoins || 0);
    const jackpotNetCoins = Math.max(0, jackpotGrossCoins - jackpotRefundedCoins);

    return res.status(200).json({
      success: true,
      stats: {
        coinPrice,
        totalUsers,
        totalQuizzes,
        activeSessions,
        totalFinishedGames,
        totalCoinsAccumulated,
        totalMoneyDeposited,
        wallets: {
          normal: {
            hostingCoinsSpent,
            hostingNairaValue: hostingCoinsSpent * coinPrice,
            aiCoinsSpent,
            aiNairaValue: aiCoinsSpent * coinPrice,
            totalCoinsSpent: totalNormalCoinsSpent,
            totalNairaValue: totalNormalCoinsSpent * coinPrice,
            totalPaystackDepositsNaira: totalMoneyDeposited,
            totalCoinsPurchased,
            signupBonusCoins,
            activeRooms: normalActiveRooms,
            finishedGames: normalFinishedGames
          },
          jackpot: {
            grossCoinsCollected: jackpotGrossCoins,
            grossNairaValue: jackpotGrossCoins * coinPrice,
            refundedCoins: jackpotRefundedCoins,
            refundedNairaValue: jackpotRefundedCoins * coinPrice,
            netCoinsCollected: jackpotNetCoins,
            netNairaValue: jackpotNetCoins * coinPrice,
            liveRooms: jackpotLiveRooms,
            finishedRooms: jackpotFinishedRooms,
            cancelledRooms: jackpotCancelledRooms,
            totalPaidEntries: totalJackpotPaidEntries
          }
        },
        anthropic: anthropicSummary
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPlatformStats');
  }
};

// Retrieve users list with search filter
export const getPlatformUsers = async (req: AuthRequest, res: Response) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    let query = {};

    if (search) {
      const safePattern = escapeRegex(search);
      query = {
        $or: [
          { displayName: { $regex: safePattern, $options: 'i' } },
          { email: { $regex: safePattern, $options: 'i' } }
        ]
      };
    }

    const users = await User.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: users.length, users });
  } catch (error: any) {
    return sendServerError(res, error, 'getPlatformUsers');
  }
};

// Retrieve detailed activity history for a single user (created quizzes, purchases)
export const getPlatformUserDetail = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, message: 'User ID is required' });
    }

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Normal custom quizzes created by this user (exclude Jackpot backing quizzes)
    const quizzesCreated = await Quiz.find({
      creator: id,
      isDefault: false,
      isJackpot: { $ne: true }
    }).sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      userDetail: {
        id: user._id,
        displayName: user.displayName,
        email: user.email,
        phone: user.phone || '',
        status: user.status || 'active',
        emailVerified: user.emailVerified !== false,
        signupIp: user.signupIp || '',
        lastLoginIp: user.lastLoginIp || '',
        lastActiveAt: user.lastActiveAt || user.createdAt,
        isPremium: user.isPremium,
        isAdmin: Boolean(user.isAdmin || user.isSuperAdmin),
        isSuperAdmin: Boolean(user.isSuperAdmin),
        balance: user.balance,
        coins: user.coins,
        createdAt: user.createdAt,
        quizzesCreated
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPlatformUserDetail');
  }
};

// Modify user flags (grant Premium, Toggle Admin / Super Admin, adjust balance/coins)
export const updateUserStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { targetUserId, isPremium, isAdmin, isSuperAdmin, status, balance, coins } = req.body;

    if (!targetUserId) {
      return res.status(400).json({ success: false, message: 'Target User ID is required' });
    }

    if (targetUserId === req.userId && (isAdmin === false || isSuperAdmin === false || status === 'suspended')) {
      return res.status(400).json({ success: false, message: 'You cannot revoke or suspend your own Super Admin account' });
    }

    const updateFields: any = {};
    if (status !== undefined && ['pending', 'active', 'suspended'].includes(status)) {
      updateFields.status = status;
      if (status === 'active') {
        updateFields.emailVerified = true;
      }
    }
    if (isPremium !== undefined) updateFields.isPremium = !!isPremium;
    if (isAdmin !== undefined) {
      updateFields.isAdmin = !!isAdmin;
      // Demoting from Admin also revokes Super Admin
      if (!isAdmin) updateFields.isSuperAdmin = false;
    }
    if (isSuperAdmin !== undefined) {
      updateFields.isSuperAdmin = !!isSuperAdmin;
      // Promoting to Super Admin always grants Admin capabilities too
      if (isSuperAdmin) updateFields.isAdmin = true;
    }
    if (balance !== undefined) {
      const numericBalance = Number(balance);
      if (!Number.isFinite(numericBalance) || numericBalance < 0) {
        return res.status(400).json({ success: false, message: 'Balance must be a non-negative number' });
      }
      updateFields.balance = numericBalance;
    }
    if (coins !== undefined) {
      const numericCoins = Number(coins);
      if (!Number.isFinite(numericCoins) || numericCoins < 0) {
        return res.status(400).json({ success: false, message: 'Coins must be a non-negative number' });
      }
      updateFields.coins = numericCoins;
    }

    const user = await User.findByIdAndUpdate(targetUserId, updateFields, { new: true });
    if (!user) {
      return res.status(404).json({ success: false, message: 'Target user not found' });
    }

    // The admin is the one making this request, not the affected user —
    // without this push, someone whose balance/coins an admin just changed
    // wouldn't see it update until their next unrelated refresh.
    if (balance !== undefined || coins !== undefined) {
      emitWalletUpdate(req.app.get('socketio'), String(user._id), { coins: user.coins, balance: user.balance });
    }

    return res.status(200).json({ success: true, message: 'User updated successfully', user });
  } catch (error: any) {
    return sendServerError(res, error, 'updateUserStatus');
  }
};

// Broadcast an alert popup to all connected sockets AND email active users so offline users are notified too
export const broadcastAnnouncement = async (req: AuthRequest, res: Response) => {
  try {
    const { message, sendEmail, sendPush } = req.body;
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Announcement message cannot be empty' });
    }
    const trimmedMessage = message.trim();
    if (trimmedMessage.length > 500) {
      return res.status(400).json({ success: false, message: 'Announcement message must be under 500 characters' });
    }

    const io = req.app.get('socketio');
    if (!io) {
      return res.status(500).json({ success: false, message: 'Socket server instance not active' });
    }

    io.emit('system_announcement', {
      message: trimmedMessage,
      date: new Date()
    });

    const shouldEmail = sendEmail !== false;
    const shouldPush = sendPush !== false;
    let emailRecipientCount = 0;

    if (shouldPush) {
      void sendPushToAllSubscribed(
        {
          title: '📣 Quiz Hopper Announcement',
          body: trimmedMessage,
          url: '/host/dashboard',
          tag: 'quizhopper-broadcast',
          renotify: true
        },
        'announcements'
      ).catch((pushErr) => console.error('[BroadcastPush] Background push dispatch failed:', pushErr));
    }

    if (shouldEmail) {
      const recipients = await User.find({
        status: 'active',
        emailVerified: { $ne: false },
        email: { $exists: true, $ne: '' }
      }).select('displayName email');

      emailRecipientCount = recipients.length;
      const appUrl = env.CLIENT_URL.replace(/\/+$/, '');

      // Dispatch batched emails asynchronously so the admin UI responds immediately
      void (async () => {
        try {
          const BATCH_SIZE = 15;
          for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
            const batch = recipients.slice(i, i + BATCH_SIZE);
            await Promise.allSettled(
              batch.map((u) =>
                sendPlatformAnnouncementEmail({
                  to: u.email,
                  name: u.displayName || 'Player',
                  message: trimmedMessage,
                  appUrl
                })
              )
            );
            if (i + BATCH_SIZE < recipients.length) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
        } catch (emailErr) {
          console.error('[BroadcastEmail] Background announcement email dispatch failed:', emailErr);
        }
      })();
    }

    const channels: string[] = ['live sockets'];
    if (shouldPush) channels.push('PWA push alerts');
    if (shouldEmail) channels.push(`email (${emailRecipientCount} user${emailRecipientCount === 1 ? '' : 's'})`);

    return res.status(200).json({
      success: true,
      emailRecipientCount,
      pushDispatched: shouldPush,
      message: `Broadcast dispatched via ${channels.join(' + ')}.`
    });
  } catch (error: any) {
    return sendServerError(res, error, 'broadcastAnnouncement');
  }
};

// Retrieve every wallet transaction platform-wide (coin purchases, Paystack
// deposits, marketplace sales, etc.), paginated, newest first, with the
// owning user's identity attached so the admin can see who did what.
export const getAllTransactions = async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string, 10) || 10));
    const typeFilter = typeof req.query.type === 'string' && req.query.type !== 'all' ? req.query.type : undefined;
    const categoryFilter = typeof req.query.category === 'string' ? req.query.category : 'all';

    const filter: any = {};
    if (!req.isSuperAdmin) {
      // Jackpot Admins only see Jackpot transactions (entries & refunds) for
      // Jackpot rooms THEY created — never Super Admin's or other admins' rooms,
      // and never users' private Paystack deposits or normal hosting history.
      const ownJackpotSessions = await GameSession.find({
        isJackpot: true,
        host: req.userId
      }).select('_id');

      if (ownJackpotSessions.length === 0) {
        return res.status(200).json({
          success: true,
          transactions: [],
          page,
          limit,
          totalCount: 0,
          totalPages: 1
        });
      }

      const ownSessionIdsPattern = ownJackpotSessions.map((s) => String(s._id)).join('|');
      filter.reference = { $regex: `^jackpot_(entry|refund):(${ownSessionIdsPattern}):` };

      if (typeFilter === 'jackpot_entry' || typeFilter === 'jackpot_refund') {
        filter.type = typeFilter;
      } else {
        filter.type = { $in: ['jackpot_entry', 'jackpot_refund'] };
      }
    } else if (typeFilter) {
      filter.type = typeFilter;
    } else if (categoryFilter === 'jackpot') {
      filter.type = { $in: ['jackpot_entry', 'jackpot_refund'] };
    } else if (categoryFilter === 'normal') {
      filter.type = { $nin: ['jackpot_entry', 'jackpot_refund'] };
    }

    const totalCount = await WalletTransaction.countDocuments(filter);

    const transactions = await WalletTransaction.find(filter)
      .populate('user', 'displayName email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    return res.status(200).json({
      success: true,
      transactions,
      page,
      limit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / limit))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getAllTransactions');
  }
};

// Super Admin: Sync current Anthropic prepaid credit balance (USD) from Claude Console so
// the platform automatically deducts every real API call's token cost in real time.
export const syncAnthropicCreditBaseline = async (req: AuthRequest, res: Response) => {
  try {
    const { creditBalanceUsd, lowCreditAlertUsd } = req.body || {};
    const parsedBal = Number(creditBalanceUsd);
    if (!Number.isFinite(parsedBal) || parsedBal < 0 || parsedBal > 1000000) {
      return res.status(400).json({
        success: false,
        message: 'Credit balance must be a valid USD amount between $0 and $1,000,000.'
      });
    }

    const config = await getGlobalConfig();
    config.anthropicCreditBaselineUsd = Number(parsedBal.toFixed(4));
    config.anthropicCreditBaselineAt = new Date();

    if (lowCreditAlertUsd !== undefined) {
      const parsedAlert = Number(lowCreditAlertUsd);
      if (Number.isFinite(parsedAlert) && parsedAlert >= 0 && parsedAlert <= 100000) {
        config.anthropicLowCreditAlertUsd = Number(parsedAlert.toFixed(2));
      }
    }

    config.updatedAt = new Date();
    await Promise.all([
      config.save(),
      clearAnthropicUsageHistory()
    ]);

    const anthropic = await getAnthropicCreditSummary();
    return res.status(200).json({
      success: true,
      message: `Anthropic credit synced to $${parsedBal.toFixed(2)} and previous usage history cleared for the new sync.`,
      anthropic
    });
  } catch (error: any) {
    return sendServerError(res, error, 'syncAnthropicCreditBaseline');
  }
};
