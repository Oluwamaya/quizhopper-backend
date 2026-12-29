import { Schema, model, Document } from 'mongoose';
import {
  DEFAULT_HOSTING_TIERS,
  HostingTier,
  getFreeTierMaxPlayers,
  normalizeHostingTiers
} from '../utils/hostingPricing';

export interface IAppConfig extends Document {
  key: string; // e.g. "global"
  freeTierLimit: number; // derived from contiguous 0-coin tiers in hostingTiers (default 10)
  extraPlayerCoinCost: number; // legacy field kept for backward schema compatibility
  hostingTiers: HostingTier[]; // flat-price tiers by room size (1-10: 0, 11-20: 5, 21-50: 15, 51-100: 25)
  coinPrice: number; // exchange rate of 1 coin in currency (e.g. 200 or 1.00)
  quizPriceCoins: number; // default price of marketplace quizzes in coins (e.g. 5)
  signupCoinGift: number; // coins automatically granted to every new user on signup (e.g. 10)
  aiGenerationCoinCost: number; // coins charged per AI quiz generation (e.g. 5)
  withdrawalFeePercent: number; // system withdrawal fee percentage (e.g. 15)
  minWithdrawalNaira: number; // minimum withdrawal amount in Naira (e.g. 1000)
  maxWithdrawalNaira: number; // max single withdrawal amount in Naira (e.g. 100000)
  dailyWithdrawalLimitNaira: number; // max total withdrawal per user per 24h (e.g. 250000)
  withdrawalMode: 'auto_paystack' | 'manual_queue'; // auto Paystack Transfers API vs Super Admin manual queue
  creatorRevenueSharePercent: number; // % of paid-coin entry value credited to Creator on finish (e.g. 70)
  creatorFreeGiveawayFeePercent: number; // % platform fee on 0-coin Creator prize rooms (e.g. 5)
  soloDailyCustomAiLimit: number; // free custom AI solo quiz generations per user/IP per day (e.g. 5)
  dailyChallengeWinnerCoins: number; // daily #1 leaderboard champion reward in coins (default 2)
  companyVaultPercent: number; // % of Net Operating Revenue reserved in Company Operations & Infrastructure Vault before partner split (default 10)
  adminRevenueSharePercent: number; // % of Net Distributable Revenue (after Company Vault) allocated to Partner Admin (default 30)
  anthropicCreditBaselineUsd: number; // Super Admin synced starting credit balance in USD from Claude Console
  anthropicCreditBaselineAt?: Date; // timestamp when credit baseline was synced
  anthropicLowCreditAlertUsd: number; // warning threshold in USD (e.g. 5)
  updatedAt: Date;
}

const HostingTierSchema = new Schema<HostingTier>(
  {
    minPlayers: { type: Number, required: true, min: 1 },
    maxPlayers: { type: Number, required: true, min: 1, max: 1000 },
    coinCost: { type: Number, required: true, min: 0 }
  },
  { _id: false }
);

const AppConfigSchema = new Schema<IAppConfig>({
  key: { type: String, default: 'global', unique: true },
  freeTierLimit: { type: Number, default: 10 },
  extraPlayerCoinCost: { type: Number, default: 0 },
  hostingTiers: { type: [HostingTierSchema], default: () => DEFAULT_HOSTING_TIERS.map((t) => ({ ...t })) },
  coinPrice: { type: Number, default: 200 },
  quizPriceCoins: { type: Number, default: 5 },
  signupCoinGift: { type: Number, default: 10 },
  aiGenerationCoinCost: { type: Number, default: 5 },
  withdrawalFeePercent: { type: Number, default: 15 },
  minWithdrawalNaira: { type: Number, default: 1000 },
  maxWithdrawalNaira: { type: Number, default: 100000 },
  dailyWithdrawalLimitNaira: { type: Number, default: 250000 },
  withdrawalMode: { type: String, enum: ['auto_paystack', 'manual_queue'], default: 'auto_paystack' },
  creatorRevenueSharePercent: { type: Number, default: 70 },
  creatorFreeGiveawayFeePercent: { type: Number, default: 5 },
  soloDailyCustomAiLimit: { type: Number, default: 5 },
  dailyChallengeWinnerCoins: { type: Number, default: 2, min: 0, max: 20 },
  companyVaultPercent: { type: Number, default: 10 },
  adminRevenueSharePercent: { type: Number, default: 30 },
  anthropicCreditBaselineUsd: { type: Number, default: 0 },
  anthropicCreditBaselineAt: { type: Date },
  anthropicLowCreditAlertUsd: { type: Number, default: 5 },
  updatedAt: { type: Date, default: Date.now }
});

export const AppConfig = model<IAppConfig>('AppConfig', AppConfigSchema);

// Helper to fetch global configuration with defaults
export const getGlobalConfig = async (): Promise<IAppConfig> => {
  let config = await AppConfig.findOne({ key: 'global' });
  if (!config) {
    config = await AppConfig.create({
      key: 'global',
      freeTierLimit: getFreeTierMaxPlayers(DEFAULT_HOSTING_TIERS),
      extraPlayerCoinCost: 0,
      hostingTiers: DEFAULT_HOSTING_TIERS.map((t) => ({ ...t })),
      coinPrice: 200,
      quizPriceCoins: 5,
      signupCoinGift: 10,
      aiGenerationCoinCost: 5
    });
  } else if (!Array.isArray(config.hostingTiers) || config.hostingTiers.length === 0) {
    // One-time seamless upgrade for existing DB configs without touching any user wallets/history
    config.hostingTiers = normalizeHostingTiers(undefined);
    config.freeTierLimit = getFreeTierMaxPlayers(config.hostingTiers);
    config.extraPlayerCoinCost = 0;
    await config.save();
  }
  return config;
};
