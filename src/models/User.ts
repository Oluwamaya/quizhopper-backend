import { Schema, model, Document } from 'mongoose';

export interface IPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    auth: string;
    p256dh: string;
  };
}

export interface IPushPreferences {
  dailyChallenge: boolean;
  jackpotAlerts: boolean;
  announcements: boolean;
}

export type UserStatus = 'pending' | 'active' | 'suspended' | 'deleted';

export interface ISavedBankAccount {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  recipientCode: string;
  createdAt: Date;
}

export interface IUser extends Document {
  displayName: string;
  email: string;
  canonicalEmail?: string;
  phone?: string;
  avatarUrl?: string;
  googleId?: string;
  password?: string; // Optional for standard Email/Password accounts
  passwordChangedAt?: Date; // Invalidates any JWT issued prior to password change/reset
  activeSessionId?: string; // Single active session ID — new login invalidates all other devices
  status: UserStatus;
  emailVerified: boolean;
  suspensionReason?: string;
  suspendedAt?: Date;
  reactivatedAt?: Date;
  deletedAt?: Date;
  deletedCanonicalHash?: string;
  signupIp?: string;
  lastLoginIp?: string;
  lastLoginAt?: Date;
  lastActiveAt?: Date;
  isPremium: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isCreator: boolean;
  creatorHandle?: string;
  creatorSocialPlatform?: string;
  creatorSocialUrl?: string;
  creatorBio?: string;
  balance: number;      // Unified Naira wallet (deposits, winnings, creator escrows, withdrawals)
  coins: number;        // Total coins (paidCoins + bonusCoins)
  paidCoins: number;    // Coins bought with real Naira (required for paid Creator prize rooms)
  bonusCoins: number;   // Free signup/promotional coins (usable for hosting, AI, and Admin Jackpot rooms)
  salesCount: number;   // Total copy count of quizzes sold
  transactionPinHash?: string; // bcrypt hash of 4-digit withdrawal PIN (select: false)
  transactionPinSetAt?: Date;
  pinFailedAttempts: number;
  pinLockedUntil?: Date;
  savedBankAccounts: ISavedBankAccount[];
  pushSubscriptions: IPushSubscription[];
  pushPreferences?: IPushPreferences;
  lastDailyPushDateKey?: string;
  createdAt: Date;
}

const PushSubscriptionSchema = new Schema<IPushSubscription>({
  endpoint: { type: String, required: true },
  expirationTime: { type: Number, default: null },
  keys: {
    auth: { type: String, required: true },
    p256dh: { type: String, required: true }
  }
});

const SavedBankAccountSchema = new Schema<ISavedBankAccount>({
  bankCode: { type: String, required: true, maxlength: 32 },
  bankName: { type: String, required: true, maxlength: 120 },
  accountNumber: { type: String, required: true, maxlength: 20 },
  accountName: { type: String, required: true, maxlength: 120 },
  recipientCode: { type: String, required: true, maxlength: 120 },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const UserSchema = new Schema<IUser>({
  displayName: { type: String, required: true, maxlength: 32 },
  email: { type: String, required: true, unique: true, maxlength: 254 },
  canonicalEmail: { type: String, index: true, sparse: true, maxlength: 254 },
  phone: { type: String, trim: true, maxlength: 20 },
  avatarUrl: { type: String, maxlength: 1000 },
  googleId: { type: String, unique: true, sparse: true },
  // select: false — password hash is never returned by default; controllers
  // that need it explicitly call .select('+password').
  password: { type: String, select: false },
  passwordChangedAt: { type: Date },
  activeSessionId: { type: String, maxlength: 64 },
  // Defaults preserve backward compatibility for existing accounts in DB;
  // new email/password signups explicitly set status='pending', emailVerified=false.
  status: { type: String, enum: ['pending', 'active', 'suspended', 'deleted'], default: 'active', index: true },
  emailVerified: { type: Boolean, default: true },
  suspensionReason: { type: String, trim: true, maxlength: 400 },
  suspendedAt: { type: Date },
  reactivatedAt: { type: Date },
  deletedAt: { type: Date },
  deletedCanonicalHash: { type: String, index: true, sparse: true, maxlength: 128 },
  signupIp: { type: String, index: true, maxlength: 64 },
  lastLoginIp: { type: String, maxlength: 64 },
  // Intentionally no default: Date.now here — Mongoose applies schema defaults at read time
  // when hydrating legacy docs that lack the field, which faked "today" as lastLoginAt.
  lastLoginAt: { type: Date },
  lastActiveAt: { type: Date },
  isPremium: { type: Boolean, default: false },
  isAdmin: { type: Boolean, default: false },
  isSuperAdmin: { type: Boolean, default: false },
  isCreator: { type: Boolean, default: false },
  creatorHandle: { type: String, trim: true, maxlength: 40 },
  creatorSocialPlatform: { type: String, trim: true, maxlength: 40 },
  creatorSocialUrl: { type: String, trim: true, maxlength: 250 },
  creatorBio: { type: String, trim: true, maxlength: 180 },
  balance: { type: Number, default: 0 },
  coins: { type: Number, default: 0 },
  paidCoins: { type: Number, default: 0 },
  bonusCoins: { type: Number, default: 0 },
  salesCount: { type: Number, default: 0 },
  transactionPinHash: { type: String, select: false },
  transactionPinSetAt: { type: Date },
  pinFailedAttempts: { type: Number, default: 0 },
  pinLockedUntil: { type: Date },
  savedBankAccounts: [SavedBankAccountSchema],
  pushSubscriptions: [PushSubscriptionSchema],
  pushPreferences: {
    dailyChallenge: { type: Boolean, default: true },
    jackpotAlerts: { type: Boolean, default: true },
    announcements: { type: Boolean, default: true }
  },
  lastDailyPushDateKey: { type: String, maxlength: 16 },
  createdAt: { type: Date, default: Date.now }
});

// Covers active non-admin player lookup for Jackpot event announcements
UserSchema.index({ status: 1, isAdmin: 1, isSuperAdmin: 1 });
// Covers 6 PM Daily Challenge push scheduler lookup
UserSchema.index({ status: 1, lastDailyPushDateKey: 1 });

export const User = model<IUser>('User', UserSchema);
