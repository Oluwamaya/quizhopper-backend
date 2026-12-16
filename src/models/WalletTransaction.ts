import { Schema, model, Document } from 'mongoose';

export type WalletTransactionType =
  | 'deposit'
  | 'buy_coins'
  | 'host_game'
  | 'marketplace_buy'
  | 'marketplace_sale'
  | 'withdrawal'
  | 'withdrawal_refund'
  | 'signup_bonus'
  | 'daily_challenge_reward'
  | 'ai_quiz_generation'
  | 'jackpot_entry'
  | 'jackpot_refund'
  | 'jackpot_prize_escrow'
  | 'jackpot_prize_win'
  | 'jackpot_escrow_refund'
  | 'creator_prize_escrow'
  | 'creator_platform_fee'
  | 'creator_prize_win'
  | 'creator_revenue_share'
  | 'creator_escrow_refund';

export interface IWalletTransaction extends Document {
  user: Schema.Types.ObjectId;
  type: WalletTransactionType;
  amountMoney: number; // in Naira ₦
  coinsChange: number; // e.g. +10 or -10
  balanceBefore?: number;
  balanceAfter?: number;
  feeAmount?: number;
  netAmount?: number;
  description: string;
  reference?: string;
  status: 'pending' | 'completed' | 'failed';
  metadata?: Record<string, any>;
  createdAt: Date;
}

const WalletTransactionSchema = new Schema<IWalletTransaction>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { 
    type: String, 
    enum: [
      'deposit',
      'buy_coins',
      'host_game',
      'marketplace_buy',
      'marketplace_sale',
      'withdrawal',
      'withdrawal_refund',
      'signup_bonus',
      'daily_challenge_reward',
      'ai_quiz_generation',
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
    ],
    required: true 
  },
  amountMoney: { type: Number, default: 0 },
  coinsChange: { type: Number, default: 0 },
  balanceBefore: { type: Number },
  balanceAfter: { type: Number },
  feeAmount: { type: Number },
  netAmount: { type: Number },
  description: { type: String, required: true },
  reference: { type: String },
  status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' },
  metadata: { type: Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now }
});

// Prevent the same payment-provider reference from ever being credited
// twice, even under concurrent requests (sparse: most transaction types
// have no reference at all).
WalletTransactionSchema.index({ reference: 1 }, { unique: true, sparse: true });

export const WalletTransaction = model<IWalletTransaction>('WalletTransaction', WalletTransactionSchema);
