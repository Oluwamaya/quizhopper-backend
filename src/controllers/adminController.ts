import crypto from 'crypto';
import mongoose from 'mongoose';
import { Response } from 'express';
import { User } from '../models/User';
import { Quiz } from '../models/Quiz';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { WalletTransaction } from '../models/WalletTransaction';
import { Withdrawal } from '../models/Withdrawal';
import { ScheduledBroadcast } from '../models/ScheduledBroadcast';
import { getGlobalConfig, IAppConfig } from '../models/AppConfig';
import {
  getFreeTierMaxPlayers,
  normalizeHostingTiers,
  validateHostingTiers
} from '../utils/hostingPricing';
import { AuthRequest } from '../middlewares/authMiddleware';
import { sendServerError } from '../middlewares/errorHandler';
import { emitForceLogout, emitWalletUpdate } from '../utils/adminEvents';
import { formatSuspendedNotice, SUPPORT_CONTACT_EMAIL } from '../utils/authHelpers';
import { env } from '../config/env';
import {
  sendAccountReactivatedEmail,
  sendAccountSuspendedEmail
} from '../services/emailService';
import { deliverBroadcastNow, sendPushNotification } from '../services/pushService';
import {
  finalizeWithdrawalSuccess,
  getPaystackMerchantBalance,
  refundFailedWithdrawal
} from '../services/withdrawalService';
import { clearAnthropicUsageHistory, getAnthropicCreditSummary } from '../services/aiQuizService';

// Escape regex metacharacters so user search input is always treated as a
// literal substring — an unescaped pattern could both cause a NoSQL/ReDoS
// style catastrophic-backtracking match and behave unexpectedly for users
// who type things like "." or "(".
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Public-safe subset of platform rules shared across signup pages, creator desk,
// host dashboard, and withdrawal modals so displayed rates always match live DB rules.
export const serializePublicConfig = (config: IAppConfig) => {
  const hostingTiers = normalizeHostingTiers(config.hostingTiers);
  return {
    freeTierLimit: getFreeTierMaxPlayers(hostingTiers),
    extraPlayerCoinCost: config.extraPlayerCoinCost ?? 0,
    hostingTiers,
    coinPrice: config.coinPrice,
    signupCoinGift: config.signupCoinGift,
    aiGenerationCoinCost: config.aiGenerationCoinCost,
    withdrawalFeePercent: config.withdrawalFeePercent ?? 15,
    minWithdrawalNaira: config.minWithdrawalNaira ?? 1000,
    maxWithdrawalNaira: config.maxWithdrawalNaira ?? 100000,
    dailyWithdrawalLimitNaira: config.dailyWithdrawalLimitNaira ?? 250000,
    withdrawalMode: config.withdrawalMode || 'auto_paystack',
    creatorRevenueSharePercent: config.creatorRevenueSharePercent ?? 70,
    creatorFreeGiveawayFeePercent: config.creatorFreeGiveawayFeePercent ?? 5,
    soloDailyCustomAiLimit: config.soloDailyCustomAiLimit ?? 5,
    dailyChallengeWinnerCoins: config.dailyChallengeWinnerCoins ?? 2,
    updatedAt: config.updatedAt
  };
};

// Public unauthenticated endpoint so guests on /register and /register/creator
// see the exact live fees, revenue share, and limits configured by Super Admin.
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
    if (!req.isSuperAdmin) {
      const safeObj = config.toObject();
      delete safeObj.anthropicCreditBaselineUsd;
      delete safeObj.anthropicCreditBaselineAt;
      delete safeObj.anthropicLowCreditAlertUsd;
      if (!req.isAdmin) {
        delete safeObj.companyVaultPercent;
        delete safeObj.adminRevenueSharePercent;
      }
      return res.status(200).json({ success: true, config: safeObj });
    }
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
      hostingTiers,
      coinPrice,
      quizPriceCoins,
      signupCoinGift,
      aiGenerationCoinCost,
      withdrawalFeePercent,
      minWithdrawalNaira,
      maxWithdrawalNaira,
      dailyWithdrawalLimitNaira,
      withdrawalMode,
      creatorRevenueSharePercent,
      creatorFreeGiveawayFeePercent,
      soloDailyCustomAiLimit,
      dailyChallengeWinnerCoins,
      companyVaultPercent,
      adminRevenueSharePercent
    } = req.body;
    const config = await getGlobalConfig();

    if (hostingTiers !== undefined) {
      const checkedTiers = validateHostingTiers(hostingTiers);
      if (!checkedTiers.ok) {
        return res.status(400).json({ success: false, message: checkedTiers.message });
      }
      config.hostingTiers = checkedTiers.tiers;
      config.freeTierLimit = getFreeTierMaxPlayers(checkedTiers.tiers);
      config.extraPlayerCoinCost = 0;
    } else {
      if (freeTierLimit !== undefined) {
        if (freeTierLimit < 1 || freeTierLimit > 1000) {
          return res.status(400).json({ success: false, message: 'Free-tier player limit must be between 1 and 1000' });
        }
        config.freeTierLimit = freeTierLimit;
      }

      if (extraPlayerCoinCost !== undefined) {
        if (extraPlayerCoinCost < 0) {
          return res.status(400).json({ success: false, message: 'Extra player coin cost must be 0 or greater' });
        }
        config.extraPlayerCoinCost = extraPlayerCoinCost;
      }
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

    if (withdrawalFeePercent !== undefined) {
      const val = Number(withdrawalFeePercent);
      if (!Number.isFinite(val) || val < 0 || val > 50) {
        return res.status(400).json({ success: false, message: 'Withdrawal fee percentage must be between 0% and 50%' });
      }
      config.withdrawalFeePercent = val;
    }

    if (minWithdrawalNaira !== undefined) {
      const val = Number(minWithdrawalNaira);
      if (!Number.isFinite(val) || val < 100 || val > 1000000) {
        return res.status(400).json({ success: false, message: 'Minimum withdrawal must be between ₦100 and ₦1,000,000' });
      }
      config.minWithdrawalNaira = Math.round(val);
    }

    if (maxWithdrawalNaira !== undefined) {
      const val = Number(maxWithdrawalNaira);
      if (!Number.isFinite(val) || val < 500 || val > 10000000) {
        return res.status(400).json({ success: false, message: 'Maximum single withdrawal must be between ₦500 and ₦10,000,000' });
      }
      config.maxWithdrawalNaira = Math.round(val);
    }

    if (dailyWithdrawalLimitNaira !== undefined) {
      const val = Number(dailyWithdrawalLimitNaira);
      if (!Number.isFinite(val) || val < 500 || val > 20000000) {
        return res.status(400).json({ success: false, message: 'Daily withdrawal limit must be between ₦500 and ₦20,000,000' });
      }
      config.dailyWithdrawalLimitNaira = Math.round(val);
    }

    if (withdrawalMode !== undefined) {
      if (withdrawalMode !== 'auto_paystack' && withdrawalMode !== 'manual_queue') {
        return res.status(400).json({ success: false, message: 'Withdrawal mode must be auto_paystack or manual_queue' });
      }
      config.withdrawalMode = withdrawalMode;
    }

    if (creatorRevenueSharePercent !== undefined) {
      const val = Number(creatorRevenueSharePercent);
      if (!Number.isFinite(val) || val < 0 || val > 95) {
        return res.status(400).json({ success: false, message: 'Creator revenue share must be between 0% and 95%' });
      }
      config.creatorRevenueSharePercent = val;
    }

    if (creatorFreeGiveawayFeePercent !== undefined) {
      const val = Number(creatorFreeGiveawayFeePercent);
      if (!Number.isFinite(val) || val < 0 || val > 50) {
        return res.status(400).json({ success: false, message: 'Creator free-giveaway platform fee must be between 0% and 50%' });
      }
      config.creatorFreeGiveawayFeePercent = val;
    }

    if (soloDailyCustomAiLimit !== undefined) {
      const val = Number(soloDailyCustomAiLimit);
      if (!Number.isFinite(val) || val < 1 || val > 100) {
        return res.status(400).json({ success: false, message: 'Solo daily custom AI limit must be between 1 and 100' });
      }
      config.soloDailyCustomAiLimit = Math.round(val);
    }

    if (dailyChallengeWinnerCoins !== undefined) {
      const val = Number(dailyChallengeWinnerCoins);
      if (!Number.isFinite(val) || val < 0 || val > 20) {
        return res.status(400).json({ success: false, message: 'Daily Challenge winner reward must be between 0 and 20 coins' });
      }
      config.dailyChallengeWinnerCoins = Math.round(val);
    }

    if (companyVaultPercent !== undefined) {
      const val = Number(companyVaultPercent);
      if (!Number.isFinite(val) || val < 0 || val > 50) {
        return res.status(400).json({ success: false, message: 'Company Reserve Vault percentage must be between 0% and 50%' });
      }
      config.companyVaultPercent = Number(val.toFixed(2));
    }

    if (adminRevenueSharePercent !== undefined) {
      const val = Number(adminRevenueSharePercent);
      if (!Number.isFinite(val) || val < 0 || val > 70) {
        return res.status(400).json({ success: false, message: 'Partner Admin revenue share must be between 0% and 70%' });
      }
      config.adminRevenueSharePercent = Number(val.toFixed(2));
    }

    if (config.minWithdrawalNaira > config.maxWithdrawalNaira) {
      return res.status(400).json({ success: false, message: 'Minimum withdrawal cannot exceed maximum single withdrawal' });
    }

    config.updatedAt = new Date();
    await config.save();

    // Broadcast updated platform rules live to every connected client so signup
    // pages, Creator Desk, Host Dashboard, and WithdrawModal stay in sync immediately.
    const io = req.app.get('socketio');
    if (io) {
      io.emit('platform_config_updated', serializePublicConfig(config));
    }

    return res.status(200).json({ success: true, message: 'Settings updated successfully', config });
  } catch (error: any) {
    return sendServerError(res, error, 'updateAdminConfig');
  }
};

// Estimate Paystack Nigeria processing fee per completed deposit (1.5% + ₦100 on >= ₦2,500, capped at ₦2,000)
const estimatePaystackDepositFeeNaira = (amountNaira: number): number => {
  const amt = Number(amountNaira || 0);
  if (amt <= 0) return 0;
  const variable = amt * 0.015;
  const flat = amt >= 2500 ? 100 : 0;
  return Math.min(2000, Math.round(variable + flat));
};

// Extract realized cash prize awarded on a finished Official Jackpot session
const extractFinishedOfficialJackpotPrizeNaira = (session: any): number => {
  const jp = session?.jackpot;
  if (!jp) return 0;
  if (jp.prizeType === 'item') return 0;
  const winners = Array.isArray(jp.winners) ? jp.winners : [];
  if (winners.length === 0) return 0;

  const winnerPrizeSum = winners.reduce((sum: number, w: any) => sum + Math.max(0, Number(w?.prizeNaira || 0)), 0);
  if (winnerPrizeSum > 0) return Math.round(winnerPrizeSum);

  const breakdown = Array.isArray(jp.prizeBreakdown) ? jp.prizeBreakdown : [];
  if (breakdown.length > 0) {
    const awardedSum = breakdown
      .filter((tier: any) => Number(tier?.rank || 0) >= 1 && Number(tier?.rank || 0) <= winners.length)
      .reduce((sum: number, tier: any) => sum + Math.max(0, Number(tier?.amountNaira || 0)), 0);
    if (awardedSum > 0) return Math.round(awardedSum);
  }

  const label = String(jp.prizeLabel || '').trim();
  if (/^\d[\d,\s]*$/.test(label)) {
    const digits = Number(label.replace(/[^0-9.]/g, ''));
    if (Number.isFinite(digits) && digits > 0) return Math.round(digits);
  }
  const currencyMatch = label.match(/(?:₦|ngn|naira)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:ngn|naira)/i);
  if (currencyMatch) {
    const rawNum = (currencyMatch[1] || currencyMatch[2] || '').replace(/,/g, '');
    const digits = Number(rawNum);
    if (Number.isFinite(digits) && digits > 0) return Math.round(digits);
  }
  return 0;
};

interface RevenuePeriodBreakdown {
  grossCashRevenueNaira: number;
  paidCoinPurchasesNaira: number;
  platformFeesNaira: number;
  gatewayFeesNaira: number;
  officialJackpotPrizesNaira: number;
  holdsAndPayoutsNaira: number;
  directDeductionsNaira: number;
  netOperatingRevenueNaira: number;
  companyVaultNaira: number;
  netDistributableNaira: number;
  adminShareNaira: number;
  companyPoolShareNaira: number;
  totalCompanyRetainedNaira: number;
}

// Single-source-of-truth Company-First Revenue Waterfall shared by Super Admin Overview
// and Partner Admin Read-Only Analytics. Excludes free signup bonus coins, admin test
// accounts, unspent wallet balances, and active refundable lobbies; deducts gateway
// charges and finished Official Jackpot prizes first; reserves Company Vault (default 10%)
// off the top before computing Partner Admin share (default 30% of remaining 90%).
const computePartnerRevenueWaterfall = async (config: IAppConfig) => {
  const coinPrice = Number(config.coinPrice || 200);
  const companyVaultPercent = Math.min(50, Math.max(0, Number(config.companyVaultPercent ?? 10)));
  const adminRevenueSharePercent = Math.min(70, Math.max(0, Number(config.adminRevenueSharePercent ?? 30)));
  const distributablePercent = Number(Math.max(0, 100 - companyVaultPercent).toFixed(2));

  // Africa/Lagos (UTC+1) current month start
  const lagosOffsetMs = 60 * 60 * 1000;
  const lagosNow = new Date(Date.now() + lagosOffsetMs);
  const monthStartUtc = new Date(
    Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), 1, 0, 0, 0) - lagosOffsetMs
  );
  const monthLabel = lagosNow.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const adminUsers = await User.find({ $or: [{ isAdmin: true }, { isSuperAdmin: true }] })
    .select('_id')
    .lean();
  const adminIds = adminUsers.map((u) => u._id);
  const nonAdminUserMatch = adminIds.length > 0 ? { $nin: adminIds } : { $exists: true };

  const [
    allTimeDeposits,
    allTimeTxns,
    monthTxns,
    allTimeCompletedWds,
    monthCompletedWds,
    allTimeFinishedOfficialJackpots,
    monthFinishedOfficialJackpots,
    activeOfficialLobbies,
    activeLockedCreatorFeeAgg
  ] = await Promise.all([
    WalletTransaction.find({
      type: 'deposit',
      status: 'completed',
      user: nonAdminUserMatch
    })
      .select('amountMoney createdAt')
      .lean(),
    WalletTransaction.aggregate([
      {
        $match: {
          status: 'completed',
          user: nonAdminUserMatch,
          type: { $in: ['buy_coins', 'creator_platform_fee', 'creator_revenue_share'] }
        }
      },
      {
        $group: {
          _id: '$type',
          totalMoney: { $sum: '$amountMoney' }
        }
      }
    ]),
    WalletTransaction.aggregate([
      {
        $match: {
          status: 'completed',
          user: nonAdminUserMatch,
          createdAt: { $gte: monthStartUtc },
          type: { $in: ['buy_coins', 'creator_platform_fee', 'creator_revenue_share'] }
        }
      },
      {
        $group: {
          _id: '$type',
          totalMoney: { $sum: '$amountMoney' }
        }
      }
    ]),
    Withdrawal.aggregate([
      { $match: { status: 'completed', user: nonAdminUserMatch } },
      { $group: { _id: null, fees: { $sum: '$feeAmount' } } }
    ]),
    Withdrawal.aggregate([
      { $match: { status: 'completed', user: nonAdminUserMatch, createdAt: { $gte: monthStartUtc } } },
      { $group: { _id: null, fees: { $sum: '$feeAmount' } } }
    ]),
    GameSession.find({
      isJackpot: true,
      'jackpot.roomCategory': { $ne: 'creator' },
      state: 'FINISHED'
    })
      .select('jackpot.prizeType jackpot.winners jackpot.prizeBreakdown jackpot.prizeLabel finishedAt')
      .lean(),
    GameSession.find({
      isJackpot: true,
      'jackpot.roomCategory': { $ne: 'creator' },
      state: 'FINISHED',
      finishedAt: { $gte: monthStartUtc }
    })
      .select('jackpot.prizeType jackpot.winners jackpot.prizeBreakdown jackpot.prizeLabel finishedAt')
      .lean(),
    GameSession.find({
      isJackpot: true,
      'jackpot.roomCategory': { $ne: 'creator' },
      state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
    })
      .select('jackpot.entryCostCoins jackpot.paidSeatsCount')
      .lean(),
    GameSession.aggregate([
      {
        $match: {
          isJackpot: true,
          'jackpot.escrowStatus': 'locked',
          state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
        }
      },
      { $group: { _id: null, feeEscrow: { $sum: { $ifNull: ['$jackpot.platformFeeEscrowNaira', 0] } } } }
    ])
  ]);

  let allTimeVerifiedDepositsNaira = 0;
  let allTimeGatewayFeesNaira = 0;
  let monthGatewayFeesNaira = 0;

  for (const dep of allTimeDeposits) {
    const amt = Math.max(0, Number(dep.amountMoney || 0));
    allTimeVerifiedDepositsNaira += amt;
    const fee = estimatePaystackDepositFeeNaira(amt);
    allTimeGatewayFeesNaira += fee;
    if (dep.createdAt && new Date(dep.createdAt) >= monthStartUtc) {
      monthGatewayFeesNaira += fee;
    }
  }

  // Active refundable Official Jackpot lobby seats are held back until the match finishes
  const activeLobbyCoinHoldNaira = activeOfficialLobbies.reduce((sum, s: any) => {
    const entryCost = Math.max(0, Number(s?.jackpot?.entryCostCoins || 0));
    const seats = Math.max(0, Number(s?.jackpot?.paidSeatsCount || 0));
    return sum + entryCost * seats * coinPrice;
  }, 0);

  const lockedCreatorFeeNaira = Math.max(0, Number(activeLockedCreatorFeeAgg[0]?.feeEscrow || 0));
  const enforcePaystackCashCap = env.NODE_ENV === 'production' || allTimeVerifiedDepositsNaira > 0;

  const buildPeriod = (
    txnRows: Array<{ _id: string; totalMoney: number }>,
    wdFeesRaw: number,
    gatewayFeesRaw: number,
    finishedJackpotSessions: any[]
  ): RevenuePeriodBreakdown => {
    const map = new Map<string, number>();
    for (const r of txnRows) map.set(r._id, Math.abs(Number(r.totalMoney || 0)));

    const rawBuyCoins = map.get('buy_coins') || 0;
    const paidCoinPurchasesNaira = enforcePaystackCashCap
      ? Math.round(Math.min(rawBuyCoins, allTimeVerifiedDepositsNaira))
      : Math.round(rawBuyCoins);

    const creatorFeeRealized = Math.max(0, (map.get('creator_platform_fee') || 0) - lockedCreatorFeeNaira);
    const platformFeesNaira = Math.round(Math.max(0, wdFeesRaw) + creatorFeeRealized);
    const grossCashRevenueNaira = paidCoinPurchasesNaira + platformFeesNaira;

    const gatewayFeesNaira = Math.round(gatewayFeesRaw);
    const officialJackpotPrizesNaira = finishedJackpotSessions.reduce(
      (sum, s) => sum + extractFinishedOfficialJackpotPrizeNaira(s),
      0
    );
    const creatorSharesPaid = Math.round(map.get('creator_revenue_share') || 0);
    const holdsAndPayoutsNaira = creatorSharesPaid + Math.min(paidCoinPurchasesNaira, Math.round(activeLobbyCoinHoldNaira));

    const directDeductionsNaira = gatewayFeesNaira + officialJackpotPrizesNaira + holdsAndPayoutsNaira;
    const netOperatingRevenueNaira = Math.max(0, grossCashRevenueNaira - directDeductionsNaira);

    // Company Vault (rounded up) comes off the top before the 90% Distributable Pool is split
    const companyVaultNaira = Math.ceil(netOperatingRevenueNaira * (companyVaultPercent / 100));
    const netDistributableNaira = Math.max(0, netOperatingRevenueNaira - companyVaultNaira);
    const adminShareNaira = Math.floor(netDistributableNaira * (adminRevenueSharePercent / 100));
    const companyPoolShareNaira = Math.max(0, netDistributableNaira - adminShareNaira);
    const totalCompanyRetainedNaira = companyVaultNaira + companyPoolShareNaira;

    return {
      grossCashRevenueNaira,
      paidCoinPurchasesNaira,
      platformFeesNaira,
      gatewayFeesNaira,
      officialJackpotPrizesNaira,
      holdsAndPayoutsNaira,
      directDeductionsNaira,
      netOperatingRevenueNaira,
      companyVaultNaira,
      netDistributableNaira,
      adminShareNaira,
      companyPoolShareNaira,
      totalCompanyRetainedNaira
    };
  };

  const allTime = buildPeriod(
    allTimeTxns,
    Number(allTimeCompletedWds[0]?.fees || 0),
    allTimeGatewayFeesNaira,
    allTimeFinishedOfficialJackpots
  );

  const thisMonth = buildPeriod(
    monthTxns,
    Number(monthCompletedWds[0]?.fees || 0),
    monthGatewayFeesNaira,
    monthFinishedOfficialJackpots
  );

  return {
    monthLabel,
    rates: {
      companyVaultPercent,
      distributablePercent,
      adminRevenueSharePercent,
      companyPoolSharePercent: Number(Math.max(0, 100 - adminRevenueSharePercent).toFixed(2))
    },
    thisMonth,
    allTime
  };
};

// Read-Only Partner Admin Analytics (Accessible to Jackpot Admin `isAdmin` & Super Admin; NEVER Content Creators)
export const getPartnerAnalytics = async (_req: AuthRequest, res: Response) => {
  try {
    const config = await getGlobalConfig();
    const lagosOffsetMs = 60 * 60 * 1000;
    const lagosNow = new Date(Date.now() + lagosOffsetMs);
    const monthStartUtc = new Date(
      Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), 1, 0, 0, 0) - lagosOffsetMs
    );

    const nonAdminFilter = { isAdmin: { $ne: true }, isSuperAdmin: { $ne: true } };

    const [
      totalUsers,
      verifiedUsers,
      newUsersThisMonth,
      completedQuizzes,
      completedOfficialJackpots,
      activeLiveRooms,
      waterfall
    ] = await Promise.all([
      User.countDocuments(nonAdminFilter),
      User.countDocuments({ ...nonAdminFilter, status: 'active', emailVerified: { $ne: false } }),
      User.countDocuments({ ...nonAdminFilter, createdAt: { $gte: monthStartUtc } }),
      GameSession.countDocuments({ isJackpot: { $ne: true }, state: 'FINISHED' }),
      GameSession.countDocuments({
        isJackpot: true,
        'jackpot.roomCategory': { $ne: 'creator' },
        state: 'FINISHED'
      }),
      GameSession.countDocuments({
        'jackpot.roomCategory': { $ne: 'creator' },
        state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
      }),
      computePartnerRevenueWaterfall(config)
    ]);

    const stripInternalRetained = (p: RevenuePeriodBreakdown) => ({
      grossCashRevenueNaira: p.grossCashRevenueNaira,
      paidCoinPurchasesNaira: p.paidCoinPurchasesNaira,
      platformFeesNaira: p.platformFeesNaira,
      gatewayFeesNaira: p.gatewayFeesNaira,
      officialJackpotPrizesNaira: p.officialJackpotPrizesNaira,
      holdsAndPayoutsNaira: p.holdsAndPayoutsNaira,
      directDeductionsNaira: p.directDeductionsNaira,
      netOperatingRevenueNaira: p.netOperatingRevenueNaira,
      companyVaultNaira: p.companyVaultNaira,
      netDistributableNaira: p.netDistributableNaira,
      adminShareNaira: p.adminShareNaira
    });

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      analytics: {
        generatedAt: new Date().toISOString(),
        monthLabel: waterfall.monthLabel,
        rates: {
          companyVaultPercent: waterfall.rates.companyVaultPercent,
          distributablePercent: waterfall.rates.distributablePercent,
          adminRevenueSharePercent: waterfall.rates.adminRevenueSharePercent
        },
        community: {
          totalUsers,
          verifiedUsers,
          newUsersThisMonth,
          completedQuizzes,
          completedOfficialJackpots,
          activeLiveRooms
        },
        thisMonth: stripInternalRetained(waterfall.thisMonth),
        allTime: stripInternalRetained(waterfall.allTime)
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPartnerAnalytics');
  }
};

// Retrieve overall platform statistics + Live Paystack Treasury + Accumulated Earnings + Separated Wallets (Super Admin only)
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
      userBalancesAgg,
      activeEscrowAgg,
      withdrawalAgg,
      paystackBalance,
      anthropicSummary,
      partnerWaterfall
    ] = await Promise.all([
      User.countDocuments(),
      Quiz.countDocuments({ isDefault: false }),
      GameSession.countDocuments({ state: { $nin: ['FINISHED', 'CANCELLED'] } }),
      GameSession.countDocuments({ state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: { $ne: true }, state: { $nin: ['FINISHED', 'CANCELLED'] } }),
      GameSession.countDocuments({ isJackpot: { $ne: true }, state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: true, state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] } }),
      GameSession.countDocuments({ isJackpot: true, state: 'FINISHED' }),
      GameSession.countDocuments({ isJackpot: true, state: 'CANCELLED' }),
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
            totalFees: { $sum: { $ifNull: ['$feeAmount', 0] } },
            count: { $sum: 1 }
          }
        }
      ]),
      User.aggregate([
        { $group: { _id: null, totalBalance: { $sum: { $ifNull: ['$balance', 0] } } } }
      ]),
      GameSession.aggregate([
        {
          $match: {
            isJackpot: true,
            'jackpot.escrowStatus': 'locked',
            state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
          }
        },
        {
          $group: {
            _id: null,
            prizeEscrow: { $sum: { $ifNull: ['$jackpot.prizePoolEscrowNaira', 0] } },
            feeEscrow: { $sum: { $ifNull: ['$jackpot.platformFeeEscrowNaira', 0] } }
          }
        }
      ]),
      Withdrawal.aggregate([
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            totalRequested: { $sum: '$amountRequested' },
            totalFees: { $sum: '$feeAmount' },
            totalNet: { $sum: '$netAmount' }
          }
        }
      ]),
      getPaystackMerchantBalance(),
      getAnthropicCreditSummary(),
      computePartnerRevenueWaterfall(config)
    ]);

    const byType = new Map<string, { totalCoins: number; totalMoney: number; totalFees: number; count: number }>();
    for (const row of txnBreakdown) {
      byType.set(row._id, {
        totalCoins: row.totalCoins || 0,
        totalMoney: row.totalMoney || 0,
        totalFees: row.totalFees || 0,
        count: row.count || 0
      });
    }

    const wdByStatus = new Map<string, { count: number; totalRequested: number; totalFees: number; totalNet: number }>();
    for (const row of withdrawalAgg) {
      wdByStatus.set(row._id, {
        count: row.count || 0,
        totalRequested: row.totalRequested || 0,
        totalFees: row.totalFees || 0,
        totalNet: row.totalNet || 0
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
    const dailyChallengeRewardCoins = byType.get('daily_challenge_reward')?.totalCoins || 0;

    // Separated Jackpot / Prize Room calculations
    const jackpotGrossCoins = Math.abs(byType.get('jackpot_entry')?.totalCoins || 0);
    const jackpotRefundedCoins = Math.abs(byType.get('jackpot_refund')?.totalCoins || 0);
    const jackpotNetCoins = Math.max(0, jackpotGrossCoins - jackpotRefundedCoins);
    const lockedEscrowNaira = activeEscrowAgg.length > 0 ? Number(activeEscrowAgg[0].prizeEscrow || 0) : 0;
    const activeLockedPlatformFeeNaira = activeEscrowAgg.length > 0 ? Number(activeEscrowAgg[0].feeEscrow || 0) : 0;
    const totalPrizesPaidNaira =
      Math.abs(byType.get('jackpot_prize_win')?.totalMoney || 0) +
      Math.abs(byType.get('creator_prize_win')?.totalMoney || 0);
    const escrowRefundedNaira =
      Math.abs(byType.get('jackpot_escrow_refund')?.totalMoney || 0) +
      Math.abs(byType.get('creator_escrow_refund')?.totalMoney || 0);

    // Withdrawals aggregation
    const wdCompleted = wdByStatus.get('completed') || { count: 0, totalRequested: 0, totalFees: 0, totalNet: 0 };
    const wdPendingApproval = wdByStatus.get('pending_approval') || { count: 0, totalRequested: 0, totalFees: 0, totalNet: 0 };
    const wdProcessing = wdByStatus.get('processing') || { count: 0, totalRequested: 0, totalFees: 0, totalNet: 0 };
    const wdFailed = wdByStatus.get('failed') || { count: 0, totalRequested: 0, totalFees: 0, totalNet: 0 };
    const wdReversed = wdByStatus.get('reversed') || { count: 0, totalRequested: 0, totalFees: 0, totalNet: 0 };

    // Treasury & Float Coverage (Paystack NGN Balance vs All User Wallet + Escrow Obligations)
    const totalUserWalletLiabilitiesNaira = userBalancesAgg.length > 0
      ? Number((userBalancesAgg[0].totalBalance || 0).toFixed(2))
      : 0;
    const totalObligationsNaira = Number((totalUserWalletLiabilitiesNaira + lockedEscrowNaira + wdPendingApproval.totalNet + wdProcessing.totalNet).toFixed(2));
    const floatSurplusNaira = paystackBalance.available && paystackBalance.balanceNaira !== null
      ? Number((paystackBalance.balanceNaira - totalObligationsNaira).toFixed(2))
      : null;
    const floatStatus: 'healthy' | 'low' | 'unavailable' =
      floatSurplusNaira === null ? 'unavailable' : floatSurplusNaira >= 0 ? 'healthy' : 'low';

    // Realized Platform System Earnings (Naira)
    const withdrawalFeeEarningsNaira = Math.round(wdCompleted.totalFees);
    const hostingCoinRevenueNaira = hostingCoinsSpent * coinPrice;
    const aiCoinRevenueNaira = aiCoinsSpent * coinPrice;
    const creatorRevenueSharePaidNaira = Math.abs(byType.get('creator_revenue_share')?.totalMoney || 0);
    const jackpotNetCoinRevenueNaira = Math.max(0, jackpotNetCoins * coinPrice - creatorRevenueSharePaidNaira);
    const creatorGiveawayFeesGross = Math.abs(byType.get('creator_platform_fee')?.totalMoney || 0);
    const creatorGiveawayFeesNaira = Math.max(0, creatorGiveawayFeesGross - activeLockedPlatformFeeNaira);
    const totalAccumulatedEarningsNaira =
      withdrawalFeeEarningsNaira +
      hostingCoinRevenueNaira +
      aiCoinRevenueNaira +
      jackpotNetCoinRevenueNaira +
      creatorGiveawayFeesNaira;

    return res.status(200).json({
      success: true,
      stats: {
        coinPrice,
        withdrawalMode: config.withdrawalMode || 'auto_paystack',
        totalUsers,
        totalQuizzes,
        activeSessions,
        totalFinishedGames,
        totalCoinsAccumulated,
        totalMoneyDeposited,
        anthropic: anthropicSummary,
        partnerSplit: partnerWaterfall,
        treasury: {
          paystack: paystackBalance,
          totalUserWalletLiabilitiesNaira,
          activeLockedEscrowNaira: lockedEscrowNaira,
          activeLockedPlatformFeeNaira,
          pendingPayoutsNetNaira: wdPendingApproval.totalNet + wdProcessing.totalNet,
          totalObligationsNaira,
          floatSurplusNaira,
          floatStatus
        },
        earnings: {
          totalAccumulatedEarningsNaira,
          withdrawalFeeEarningsNaira,
          hostingCoinRevenueNaira,
          aiCoinRevenueNaira,
          jackpotNetCoinRevenueNaira,
          creatorGiveawayFeesNaira,
          creatorRevenueSharePaidNaira
        },
        withdrawals: {
          completedCount: wdCompleted.count,
          completedGrossNaira: wdCompleted.totalRequested,
          completedNetSentNaira: wdCompleted.totalNet,
          completedFeesNaira: wdCompleted.totalFees,
          pendingApprovalCount: wdPendingApproval.count,
          pendingApprovalGrossNaira: wdPendingApproval.totalRequested,
          pendingApprovalNetNaira: wdPendingApproval.totalNet,
          processingCount: wdProcessing.count,
          processingGrossNaira: wdProcessing.totalRequested,
          processingNetNaira: wdProcessing.totalNet,
          failedRefundedCount: wdFailed.count + wdReversed.count,
          failedRefundedNaira: wdFailed.totalRequested + wdReversed.totalRequested
        },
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
            dailyChallengeRewardCoins,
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
            lockedEscrowNaira,
            totalPrizesPaidNaira,
            escrowRefundedNaira,
            liveRooms: jackpotLiveRooms,
            finishedRooms: jackpotFinishedRooms,
            cancelledRooms: jackpotCancelledRooms,
            totalPaidEntries: totalJackpotPaidEntries
          }
        }
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPlatformStats');
  }
};

// Retrieve users list with search + status filter and per-status breakdown counts
export const getPlatformUsers = async (req: AuthRequest, res: Response) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'all';
    const statusFilter = ['all', 'active', 'pending', 'suspended', 'deleted'].includes(rawStatus) ? rawStatus : 'all';

    const baseQuery: Record<string, any> = {};
    if (search) {
      const safePattern = escapeRegex(search);
      baseQuery.$or = [
        { displayName: { $regex: safePattern, $options: 'i' } },
        { email: { $regex: safePattern, $options: 'i' } }
      ];
    }

    const listQuery: Record<string, any> = { ...baseQuery };
    if (statusFilter !== 'all') {
      listQuery.status = statusFilter;
    }

    const [users, allCount, activeCount, pendingCount, suspendedCount, deletedCount] = await Promise.all([
      User.find(listQuery).sort({ createdAt: -1 }),
      User.countDocuments({}),
      User.countDocuments({ $or: [{ status: 'active' }, { status: { $exists: false } }] }),
      User.countDocuments({ status: 'pending' }),
      User.countDocuments({ status: 'suspended' }),
      User.countDocuments({ status: 'deleted' })
    ]);

    return res.status(200).json({
      success: true,
      count: users.length,
      statusCounts: {
        all: allCount,
        active: activeCount,
        pending: pendingCount,
        suspended: suspendedCount,
        deleted: deletedCount
      },
      users
    });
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
        suspensionReason: user.suspensionReason || '',
        suspendedAt: user.suspendedAt || null,
        deletedAt: user.deletedAt || null,
        signupIp: user.signupIp || '',
        lastLoginIp: user.lastLoginIp || '',
        lastLoginAt: user.lastLoginAt || user.lastActiveAt || user.createdAt,
        lastActiveAt: user.lastActiveAt || user.createdAt,
        isPremium: user.isPremium,
        isAdmin: Boolean(user.isAdmin || user.isSuperAdmin),
        isSuperAdmin: Boolean(user.isSuperAdmin),
        isCreator: Boolean(user.isCreator),
        creatorHandle: user.creatorHandle || '',
        creatorSocialPlatform: user.creatorSocialPlatform || '',
        creatorSocialUrl: user.creatorSocialUrl || '',
        creatorBio: user.creatorBio || '',
        balance: user.balance,
        coins: user.coins,
        paidCoins: user.paidCoins ?? 0,
        bonusCoins: user.bonusCoins ?? 0,
        createdAt: user.createdAt,
        quizzesCreated
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPlatformUserDetail');
  }
};

// Modify user flags (grant Premium, Toggle Admin / Super Admin / Creator, adjust balance/coins)
export const updateUserStatus = async (req: AuthRequest, res: Response) => {
  try {
    const {
      targetUserId,
      isPremium,
      isAdmin,
      isSuperAdmin,
      isCreator,
      status,
      suspensionReason,
      reactivationNote,
      balance,
      coins
    } = req.body;

    if (!targetUserId) {
      return res.status(400).json({ success: false, message: 'Target User ID is required' });
    }

    if (targetUserId === req.userId && (isAdmin === false || isSuperAdmin === false || status === 'suspended')) {
      return res.status(400).json({ success: false, message: 'You cannot revoke or suspend your own Super Admin account' });
    }

    const existingTarget = await User.findById(targetUserId).select('balance status email displayName suspensionReason');
    if (!existingTarget) {
      return res.status(404).json({ success: false, message: 'Target user not found' });
    }
    if (existingTarget.status === 'deleted') {
      return res.status(400).json({
        success: false,
        message: 'Deleted accounts have been permanently anonymized and cannot be modified or reactivated.'
      });
    }

    const cleanReason = typeof suspensionReason === 'string' ? suspensionReason.trim().slice(0, 400) : '';
    const cleanReactivationNote = typeof reactivationNote === 'string' ? reactivationNote.trim().slice(0, 400) : '';
    const wasSuspended = existingTarget.status === 'suspended';

    const updateFields: any = {};
    if (status !== undefined && ['pending', 'active', 'suspended'].includes(status)) {
      updateFields.status = status;
      if (status === 'active') {
        updateFields.emailVerified = true;
        updateFields.suspensionReason = '';
        updateFields.suspendedAt = null;
        if (wasSuspended) {
          updateFields.reactivatedAt = new Date();
        }
      } else if (status === 'suspended') {
        if (!wasSuspended && cleanReason.length < 3) {
          return res.status(400).json({
            success: false,
            message: 'Please provide a brief reason for suspending this account (minimum 3 characters).'
          });
        }
        if (cleanReason) {
          updateFields.suspensionReason = cleanReason;
        }
        updateFields.suspendedAt = new Date();
        // Rotate activeSessionId so all existing HTTP/socket JWTs fail immediately
        updateFields.activeSessionId = crypto.randomBytes(16).toString('hex');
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
    if (isCreator !== undefined) {
      updateFields.isCreator = !!isCreator;
    }

    if (balance !== undefined) {
      const numericBalance = Number(balance);
      if (!Number.isFinite(numericBalance) || numericBalance < 0) {
        return res.status(400).json({ success: false, message: 'Balance must be a non-negative number' });
      }
      // Treasury Integrity Guardrail: Naira balances must come strictly from real Paystack deposits
      // or escrowed winnings — never manual inflation — so User Wallets and Paystack stay 100% in sync.
      if (Math.abs(numericBalance - Number(existingTarget.balance || 0)) > 0.001) {
        return res.status(400).json({
          success: false,
          code: 'MANUAL_BALANCE_EDIT_DISABLED',
          message: 'Naira wallet balances cannot be edited manually — fund wallets via Paystack Deposit so system wallets and Paystack treasury stay 100% in sync.'
        });
      }
    }
    if (coins !== undefined) {
      const numericCoins = Number(coins);
      if (!Number.isFinite(numericCoins) || numericCoins < 0) {
        return res.status(400).json({ success: false, message: 'Coins must be a non-negative number' });
      }
      updateFields.coins = numericCoins;
      updateFields.paidCoins = numericCoins;
      updateFields.bonusCoins = 0;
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

    if (status === 'suspended') {
      const effectiveReason = user.suspensionReason || cleanReason || 'Account review by administrator';
      emitForceLogout(req.app.get('socketio'), String(user._id), {
        code: 'ACCOUNT_SUSPENDED',
        message: formatSuspendedNotice(effectiveReason)
      });

      if (user.email) {
        sendAccountSuspendedEmail({
          to: user.email,
          name: user.displayName || 'User',
          reason: effectiveReason
        }).catch(() => {});
      }

      sendPushNotification(
        String(user._id),
        {
          title: 'Quiz Hopper Account Suspended',
          body: `Reason: ${effectiveReason}. Need help? Email ${SUPPORT_CONTACT_EMAIL}.`,
          tag: 'qh-account-status',
          renotify: true,
          requireInteraction: true,
          url: '/login?error=account_suspended'
        },
        undefined,
        { allowSuspended: true }
      ).catch(() => {});
    } else if (status === 'active' && wasSuspended) {
      if (user.email) {
        sendAccountReactivatedEmail({
          to: user.email,
          name: user.displayName || 'User',
          note: cleanReactivationNote
        }).catch(() => {});
      }

      const pushBody = cleanReactivationNote
        ? `Your account is active again (${cleanReactivationNote}). Sign in to continue playing, or reach ${SUPPORT_CONTACT_EMAIL}.`
        : `Your Quiz Hopper account has been reactivated! Sign in to continue playing, or reach ${SUPPORT_CONTACT_EMAIL}.`;

      sendPushNotification(String(user._id), {
        title: 'Account Reactivated ✅',
        body: pushBody,
        tag: 'qh-account-status',
        renotify: true,
        url: '/login'
      }).catch(() => {});
    }

    return res.status(200).json({ success: true, message: 'User updated successfully', user });
  } catch (error: any) {
    return sendServerError(res, error, 'updateUserStatus');
  }
};

const MAX_BROADCAST_LENGTH = 750;
const MAX_SCHEDULE_HORIZON_MS = 90 * 24 * 60 * 60 * 1000;

const validateBroadcastMessage = (message: unknown): { ok: true; text: string } | { ok: false; error: string } => {
  if (!message || typeof message !== 'string' || !message.trim()) {
    return { ok: false, error: 'Announcement message cannot be empty' };
  }
  const text = message.trim();
  if (text.length > MAX_BROADCAST_LENGTH) {
    return { ok: false, error: `Announcement message must be under ${MAX_BROADCAST_LENGTH} characters` };
  }
  return { ok: true, text };
};

const validateScheduledDate = (scheduledFor: unknown): { ok: true; date: Date } | { ok: false; error: string } => {
  const targetDate = new Date(scheduledFor as any);
  if (Number.isNaN(targetDate.getTime())) {
    return { ok: false, error: 'Invalid scheduled delivery date/time' };
  }
  const nowMs = Date.now();
  if (targetDate.getTime() < nowMs - 15000) {
    return { ok: false, error: 'Scheduled delivery time must be in the future' };
  }
  if (targetDate.getTime() > nowMs + MAX_SCHEDULE_HORIZON_MS) {
    return { ok: false, error: 'Scheduled delivery must be within 90 days' };
  }
  return { ok: true, date: targetDate };
};

// Broadcast an alert popup to all connected sockets AND email active users so offline users are notified too.
// Supports optional `scheduledFor` ISO datetime so admins can queue one or multiple concurrent/staggered timers.
export const broadcastAnnouncement = async (req: AuthRequest, res: Response) => {
  try {
    const { message, sendEmail, sendPush, scheduledFor } = req.body;
    const msgCheck = validateBroadcastMessage(message);
    if (!msgCheck.ok) {
      return res.status(400).json({ success: false, message: msgCheck.error });
    }
    const trimmedMessage = msgCheck.text;

    const shouldEmail = sendEmail !== false;
    const shouldPush = sendPush !== false;

    if (scheduledFor !== undefined && scheduledFor !== null && String(scheduledFor).trim() !== '') {
      const dateCheck = validateScheduledDate(scheduledFor);
      if (!dateCheck.ok) {
        return res.status(400).json({ success: false, message: dateCheck.error });
      }

      const broadcast = await ScheduledBroadcast.create({
        message: trimmedMessage,
        sendPush: shouldPush,
        sendEmail: shouldEmail,
        scheduledFor: dateCheck.date,
        status: 'scheduled',
        createdBy: req.userId && mongoose.isValidObjectId(req.userId)
          ? new mongoose.Types.ObjectId(req.userId)
          : undefined
      });

      return res.status(201).json({
        success: true,
        scheduled: true,
        broadcast,
        message: 'Announcement scheduled for automated delivery.'
      });
    }

    const io = req.app.get('socketio');
    if (!io) {
      return res.status(500).json({ success: false, message: 'Socket server instance not active' });
    }

    const { emailRecipientCount } = await deliverBroadcastNow({
      io,
      message: trimmedMessage,
      sendPush: shouldPush,
      sendEmail: shouldEmail
    });

    const channels: string[] = ['live sockets'];
    if (shouldPush) channels.push('PWA push alerts');
    if (shouldEmail) channels.push(`email (${emailRecipientCount} user${emailRecipientCount === 1 ? '' : 's'})`);

    return res.status(200).json({
      success: true,
      scheduled: false,
      emailRecipientCount,
      pushDispatched: shouldPush,
      message: `Broadcast dispatched via ${channels.join(' + ')}.`
    });
  } catch (error: any) {
    return sendServerError(res, error, 'broadcastAnnouncement');
  }
};

// List upcoming scheduled broadcasts (chronological) and recent completed/cancelled broadcasts.
export const getScheduledBroadcasts = async (_req: AuthRequest, res: Response) => {
  try {
    const [upcoming, history] = await Promise.all([
      ScheduledBroadcast.find({ status: { $in: ['scheduled', 'processing'] } })
        .sort({ scheduledFor: 1, createdAt: 1 })
        .limit(100)
        .lean(),
      ScheduledBroadcast.find({ status: { $in: ['sent', 'failed', 'cancelled'] } })
        .sort({ updatedAt: -1 })
        .limit(25)
        .lean()
    ]);

    return res.status(200).json({
      success: true,
      upcoming,
      history
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getScheduledBroadcasts');
  }
};

// Edit and/or re-schedule an unsent broadcast (status: scheduled, cancelled, or failed).
// Allows fixing typos or time on a queued or cancelled message and putting it back in the queue.
export const updateScheduledBroadcast = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid scheduled broadcast ID' });
    }

    const { message, sendEmail, sendPush, scheduledFor } = req.body;
    const msgCheck = validateBroadcastMessage(message);
    if (!msgCheck.ok) {
      return res.status(400).json({ success: false, message: msgCheck.error });
    }

    if (scheduledFor === undefined || scheduledFor === null || String(scheduledFor).trim() === '') {
      return res.status(400).json({ success: false, message: 'Scheduled delivery date/time is required' });
    }
    const dateCheck = validateScheduledDate(scheduledFor);
    if (!dateCheck.ok) {
      return res.status(400).json({ success: false, message: dateCheck.error });
    }

    const updated = await ScheduledBroadcast.findOneAndUpdate(
      { _id: id, status: { $in: ['scheduled', 'cancelled', 'failed'] } },
      {
        $set: {
          message: msgCheck.text,
          sendPush: sendPush !== false,
          sendEmail: sendEmail !== false,
          scheduledFor: dateCheck.date,
          status: 'scheduled'
        },
        $unset: {
          cancelledAt: '',
          errorMessage: ''
        }
      },
      { new: true }
    );

    if (!updated) {
      const existing = await ScheduledBroadcast.findById(id).select('status');
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Scheduled broadcast not found' });
      }
      return res.status(400).json({
        success: false,
        message: `Cannot edit broadcast with status "${existing.status}".`
      });
    }

    return res.status(200).json({
      success: true,
      broadcast: updated,
      message: 'Broadcast updated and scheduled.'
    });
  } catch (error: any) {
    return sendServerError(res, error, 'updateScheduledBroadcast');
  }
};

// Cancel a pending scheduled broadcast, or permanently delete any unsent/cancelled/failed broadcast.
export const cancelScheduledBroadcast = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid scheduled broadcast ID' });
    }

    const permanent = String(req.query.permanent || '').toLowerCase() === 'true';

    if (permanent) {
      const deleted = await ScheduledBroadcast.findOneAndDelete({
        _id: id,
        status: { $in: ['scheduled', 'cancelled', 'failed'] }
      });
      if (deleted) {
        return res.status(200).json({
          success: true,
          deleted: true,
          message: 'Scheduled broadcast permanently deleted.'
        });
      }
    } else {
      const updated = await ScheduledBroadcast.findOneAndUpdate(
        { _id: id, status: 'scheduled' },
        { $set: { status: 'cancelled', cancelledAt: new Date() } },
        { new: true }
      );
      if (updated) {
        return res.status(200).json({
          success: true,
          deleted: false,
          broadcast: updated,
          message: 'Scheduled broadcast cancelled.'
        });
      }

      // Calling DELETE on an already-cancelled or failed unsent entry deletes it cleanly
      const removedUnsent = await ScheduledBroadcast.findOneAndDelete({
        _id: id,
        status: { $in: ['cancelled', 'failed'] }
      });
      if (removedUnsent) {
        return res.status(200).json({
          success: true,
          deleted: true,
          message: 'Cancelled broadcast removed.'
        });
      }
    }

    const existing = await ScheduledBroadcast.findById(id).select('status');
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Scheduled broadcast not found' });
    }
    return res.status(400).json({
      success: false,
      message: `Cannot modify broadcast with status "${existing.status}".`
    });
  } catch (error: any) {
    return sendServerError(res, error, 'cancelScheduledBroadcast');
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

    const PRIZE_ROOM_TXN_TYPES = [
      'jackpot_entry',
      'jackpot_refund',
      'jackpot_prize_escrow',
      'jackpot_prize_win',
      'jackpot_escrow_refund',
      'creator_prize_escrow',
      'creator_platform_fee',
      'creator_prize_win',
      'creator_revenue_share',
      'creator_escrow_refund'
    ];
    const HOST_OWN_ESCROW_TYPES = [
      'jackpot_prize_escrow',
      'jackpot_escrow_refund',
      'creator_prize_escrow',
      'creator_platform_fee',
      'creator_revenue_share',
      'creator_escrow_refund'
    ];

    const filter: any = {};
    if (!req.isSuperAdmin) {
      // Jackpot Admins and Content Creators only see transactions tied to their own hosted rooms:
      // - Player entry/refund records referencing their own room IDs
      // - Their own escrow debits, platform fees, escrow refunds, and creator revenue share credits
      const ownJackpotSessions = await GameSession.find({
        isJackpot: true,
        host: req.userId
      }).select('_id');

      const ownConditions: any[] = [
        { user: req.userId, type: { $in: HOST_OWN_ESCROW_TYPES } }
      ];

      if (ownJackpotSessions.length > 0) {
        const ownSessionIdsPattern = ownJackpotSessions.map((s) => String(s._id)).join('|');
        ownConditions.push({
          type: { $in: ['jackpot_entry', 'jackpot_refund'] },
          reference: { $regex: `^jackpot_(entry|refund):(${ownSessionIdsPattern}):` }
        });
      }

      if (typeFilter) {
        filter.$and = [{ $or: ownConditions }, { type: typeFilter }];
      } else {
        filter.$or = ownConditions;
      }
    } else if (typeFilter) {
      filter.type = typeFilter;
    } else if (categoryFilter === 'jackpot') {
      filter.type = { $in: PRIZE_ROOM_TXN_TYPES };
    } else if (categoryFilter === 'withdrawals') {
      filter.type = { $in: ['withdrawal', 'withdrawal_refund'] };
    } else if (categoryFilter === 'normal') {
      filter.type = { $nin: [...PRIZE_ROOM_TXN_TYPES, 'withdrawal', 'withdrawal_refund'] };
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

// Super Admin: List all bank withdrawals with status filter & status counts
export const getAdminWithdrawals = async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '15'), 10) || 15));
    const statusFilter = typeof req.query.status === 'string' && req.query.status !== 'all'
      ? req.query.status.trim()
      : undefined;

    const filter: any = {};
    if (statusFilter && ['pending_approval', 'processing', 'completed', 'failed', 'reversed'].includes(statusFilter)) {
      filter.status = statusFilter;
    }

    const [totalCount, statusBuckets, withdrawals] = await Promise.all([
      Withdrawal.countDocuments(filter),
      Withdrawal.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 }, totalNet: { $sum: '$netAmount' } } }
      ]),
      Withdrawal.find(filter)
        .populate('user', 'displayName email phone')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
    ]);

    const counts: Record<string, number> = {
      all: 0,
      pending_approval: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      reversed: 0
    };
    for (const row of statusBuckets) {
      const c = Number(row.count || 0);
      counts.all += c;
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = c;
      }
    }

    return res.status(200).json({
      success: true,
      withdrawals,
      counts,
      page,
      limit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / limit))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getAdminWithdrawals');
  }
};

// Super Admin: Approve & mark a manual-queue withdrawal as Paid (sends receipt email)
export const approveAdminWithdrawal = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const adminNote = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    const transferRef = typeof req.body?.transferRef === 'string' ? req.body.transferRef.trim().slice(0, 100) : '';

    const wd = await Withdrawal.findById(id);
    if (!wd) {
      return res.status(404).json({ success: false, message: 'Withdrawal record not found' });
    }
    if (wd.status !== 'pending_approval') {
      return res.status(400).json({
        success: false,
        message: `Only pending-approval withdrawals can be marked as paid manually (current status: ${wd.status}).`
      });
    }

    const ok = await finalizeWithdrawalSuccess(
      req.app.get('socketio'),
      wd.reference,
      transferRef || `MANUAL_${Date.now()}`,
      {
        processedBy: req.userId,
        adminNote: adminNote || 'Disbursed manually by Super Admin',
        note: adminNote
          ? `Approved and marked paid by Super Admin: ${adminNote}`
          : 'Approved and marked paid by Super Admin'
      }
    );

    if (!ok) {
      return res.status(409).json({ success: false, message: 'This withdrawal was already processed.' });
    }

    return res.status(200).json({
      success: true,
      message: `Withdrawal ${wd.reference} marked as completed! Receipt email dispatched to user.`
    });
  } catch (error: any) {
    return sendServerError(res, error, 'approveAdminWithdrawal');
  }
};

// Super Admin: Reject a manual-queue withdrawal and atomically refund 100% to user's wallet
export const rejectAdminWithdrawal = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 300)
      : 'Rejected by administrator';

    const wd = await Withdrawal.findById(id);
    if (!wd) {
      return res.status(404).json({ success: false, message: 'Withdrawal record not found' });
    }
    if (wd.status !== 'pending_approval') {
      return res.status(400).json({
        success: false,
        message: `Only pending-approval withdrawals can be rejected manually (current status: ${wd.status}).`
      });
    }

    const ok = await refundFailedWithdrawal(
      req.app.get('socketio'),
      wd.reference,
      reason,
      'failed',
      {
        processedBy: req.userId,
        adminNote: reason
      }
    );

    if (!ok) {
      return res.status(409).json({ success: false, message: 'This withdrawal was already processed.' });
    }

    return res.status(200).json({
      success: true,
      message: `Withdrawal ${wd.reference} rejected and ₦${wd.amountRequested.toLocaleString()} refunded automatically to user's wallet.`
    });
  } catch (error: any) {
    return sendServerError(res, error, 'rejectAdminWithdrawal');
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
