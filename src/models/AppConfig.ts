import { Schema, model, Document } from 'mongoose';

export interface IAppConfig extends Document {
  key: string; // e.g. "global"
  freeTierLimit: number; // e.g. 5 players hosted for free
  extraPlayerCoinCost: number; // coins charged per player above the free tier (e.g. 2)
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

const AppConfigSchema = new Schema<IAppConfig>({
  key: { type: String, default: 'global', unique: true },
  freeTierLimit: { type: Number, default: 5 },
  extraPlayerCoinCost: { type: Number, default: 2 },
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
      freeTierLimit: 5,
      extraPlayerCoinCost: 2,
      coinPrice: 200,
      quizPriceCoins: 5,
      signupCoinGift: 10,
      aiGenerationCoinCost: 5
    });
  }
  return config;
};
