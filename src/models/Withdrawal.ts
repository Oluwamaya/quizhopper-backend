import { Schema, model, Document } from 'mongoose';

export type WithdrawalStatus = 'pending_approval' | 'processing' | 'completed' | 'failed' | 'reversed';
export type WithdrawalPayoutMode = 'auto_paystack' | 'manual_queue';

export interface IWithdrawalStatusHistoryItem {
  status: WithdrawalStatus;
  at: Date;
  note?: string;
}

export interface IWithdrawal extends Document {
  user: Schema.Types.ObjectId;
  reference: string;
  amountRequested: number;  // Gross Naira debited from user's wallet
  feePercent: number;       // System fee % applied at time of withdrawal (e.g. 15)
  feeAmount: number;        // System fee in Naira
  netAmount: number;        // Net Naira transferred to user's bank account
  balanceBefore: number;    // User's Naira wallet balance immediately before debit
  balanceAfter: number;     // User's Naira wallet balance immediately after debit
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  recipientCode: string;
  payoutMode?: WithdrawalPayoutMode;
  providerTransferCode?: string;
  providerStatus?: string;
  status: WithdrawalStatus;
  failureReason?: string;
  processedBy?: Schema.Types.ObjectId;
  adminNote?: string;
  ipAddress?: string;
  userAgent?: string;
  statusHistory: IWithdrawalStatusHistoryItem[];
  completedAt?: Date;
  refundedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WithdrawalStatusHistorySchema = new Schema<IWithdrawalStatusHistoryItem>({
  status: { type: String, enum: ['pending_approval', 'processing', 'completed', 'failed', 'reversed'], required: true },
  at: { type: Date, default: Date.now },
  note: { type: String, maxlength: 400 }
}, { _id: false });

const WithdrawalSchema = new Schema<IWithdrawal>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reference: { type: String, required: true, unique: true, maxlength: 100 },
  amountRequested: { type: Number, required: true, min: 1 },
  feePercent: { type: Number, required: true, min: 0, max: 50 },
  feeAmount: { type: Number, required: true, min: 0 },
  netAmount: { type: Number, required: true, min: 1 },
  balanceBefore: { type: Number, required: true },
  balanceAfter: { type: Number, required: true },
  bankCode: { type: String, required: true, maxlength: 32 },
  bankName: { type: String, required: true, maxlength: 120 },
  accountNumber: { type: String, required: true, maxlength: 20 },
  accountName: { type: String, required: true, maxlength: 120 },
  recipientCode: { type: String, required: true, maxlength: 120 },
  payoutMode: { type: String, enum: ['auto_paystack', 'manual_queue'], default: 'auto_paystack' },
  providerTransferCode: { type: String, maxlength: 120 },
  providerStatus: { type: String, maxlength: 60 },
  status: {
    type: String,
    enum: ['pending_approval', 'processing', 'completed', 'failed', 'reversed'],
    default: 'processing',
    index: true
  },
  failureReason: { type: String, maxlength: 400 },
  processedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  adminNote: { type: String, maxlength: 400 },
  ipAddress: { type: String, maxlength: 64 },
  userAgent: { type: String, maxlength: 300 },
  statusHistory: [WithdrawalStatusHistorySchema],
  completedAt: { type: Date },
  refundedAt: { type: Date }
}, { timestamps: true });

// Supports daily withdrawal cap calculation & user withdrawal history
WithdrawalSchema.index({ user: 1, createdAt: -1 });
WithdrawalSchema.index({ status: 1, createdAt: 1 });

export const Withdrawal = model<IWithdrawal>('Withdrawal', WithdrawalSchema);
