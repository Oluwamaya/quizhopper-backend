import { Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { User } from '../models/User';
import { Withdrawal } from '../models/Withdrawal';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig } from '../models/AppConfig';
import { AuthRequest } from '../middlewares/authMiddleware';
import { acquireOnce, deleteCache, getCache, setCache } from '../services/redisService';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import { sendServerError } from '../middlewares/errorHandler';
import { getClientIp } from '../utils/authHelpers';
import { env } from '../config/env';
import {
  sendPinLockoutAlertEmail,
  sendTransactionPinOtpEmail
} from '../services/emailService';
import {
  checkPaystackMerchantFloat,
  createPaystackTransferRecipient,
  fetchNigerianBanks,
  finalizeWithdrawalSuccess,
  initiatePaystackTransfer,
  refundFailedWithdrawal,
  resolveBankAccount
} from '../services/withdrawalService';

const PIN_PATTERN = /^\d{4}$/;
const ACCOUNT_NUM_PATTERN = /^\d{10}$/;
const PIN_OTP_TTL_SECONDS = 15 * 60; // 15 minutes
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_DURATION_MS = 30 * 60 * 1000; // 30 minutes
const MAX_SAVED_BANK_ACCOUNTS = 2;

const hashCode = (val: string) => crypto.createHash('sha256').update(val).digest('hex');
const pinOtpCacheKey = (userId: string) => `txnpin:otp:${userId}`;
const withdrawLockKey = (userId: string) => `withdraw:lock:${userId}`;

// Helper: sum of user's non-failed withdrawals in the trailing 24 hours
const getUserDailyWithdrawnNaira = async (userId: string): Promise<number> => {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const agg = await Withdrawal.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(userId),
        status: { $in: ['pending_approval', 'processing', 'completed'] },
        createdAt: { $gte: since }
      }
    },
    { $group: { _id: null, total: { $sum: '$amountRequested' } } }
  ]);
  return agg.length > 0 ? Number(agg[0].total || 0) : 0;
};

// 1. GET /api/wallet/withdraw/config — limits, fee %, daily remaining, PIN status, saved banks
export const getWithdrawalConfig = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const [config, user, dailyUsed] = await Promise.all([
      getGlobalConfig(),
      User.findById(userId).select('+transactionPinHash +password'),
      getUserDailyWithdrawnNaira(userId)
    ]);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    const dailyLimit = config.dailyWithdrawalLimitNaira ?? 250000;
    const dailyRemaining = Math.max(0, dailyLimit - dailyUsed);
    const pinLocked = Boolean(user.pinLockedUntil && user.pinLockedUntil.getTime() > Date.now());

    return res.status(200).json({
      success: true,
      config: {
        feePercent: config.withdrawalFeePercent ?? 15,
        minWithdrawalNaira: config.minWithdrawalNaira ?? 1000,
        maxWithdrawalNaira: config.maxWithdrawalNaira ?? 100000,
        dailyWithdrawalLimitNaira: dailyLimit,
        withdrawalMode: config.withdrawalMode || 'auto_paystack',
        dailyUsedNaira: dailyUsed,
        dailyRemainingNaira: dailyRemaining,
        balance: user.balance || 0,
        hasTransactionPin: Boolean(user.transactionPinHash),
        hasPassword: Boolean(user.password),
        pinLocked,
        pinLockedUntil: pinLocked ? user.pinLockedUntil : null,
        savedBankAccounts: user.savedBankAccounts || []
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getWithdrawalConfig');
  }
};

// 2. GET /api/wallet/banks — cached Nigerian banks list from Paystack
export const getNigerianBanks = async (_req: AuthRequest, res: Response) => {
  try {
    const banks = await fetchNigerianBanks();
    return res.status(200).json({ success: true, banks });
  } catch (error: any) {
    return sendServerError(res, error, 'getNigerianBanks');
  }
};

// 3. POST /api/wallet/resolve-account — verify 10-digit NUBAN account holder name
export const resolveUserBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const { accountNumber, bankCode } = req.body || {};
    const cleanAcct = typeof accountNumber === 'string' ? accountNumber.replace(/\D/g, '') : '';
    const cleanBank = typeof bankCode === 'string' ? bankCode.trim() : '';

    if (!ACCOUNT_NUM_PATTERN.test(cleanAcct)) {
      return res.status(400).json({ success: false, message: 'Account number must be exactly 10 digits.' });
    }
    if (!cleanBank || cleanBank.length > 32) {
      return res.status(400).json({ success: false, message: 'Please select a valid bank.' });
    }

    const resolved = await resolveBankAccount(cleanAcct, cleanBank);
    if (!resolved.ok) {
      return res.status(400).json({ success: false, message: resolved.message });
    }

    return res.status(200).json({
      success: true,
      accountName: resolved.accountName,
      accountNumber: resolved.accountNumber,
      bankCode: cleanBank
    });
  } catch (error: any) {
    return sendServerError(res, error, 'resolveUserBankAccount');
  }
};

// 4. POST /api/wallet/pin/request-otp — send 6-digit email OTP to set or reset Transaction PIN
export const requestTransactionPinOtp = async (req: AuthRequest, res: Response) => {
  try {
    const user = await User.findById(req.userId).select('+transactionPinHash');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    const rawCode = crypto.randomInt(100000, 1000000).toString();
    await setCache(
      pinOtpCacheKey(String(user._id)),
      JSON.stringify({ codeHash: hashCode(rawCode), attempts: 0 }),
      PIN_OTP_TTL_SECONDS
    );

    const emailRes = await sendTransactionPinOtpEmail({
      to: user.email,
      name: user.displayName || 'Player',
      code: rawCode,
      isReset: Boolean(user.transactionPinHash)
    });

    if (!env.isProduction && !emailRes.sent) {
      console.log(`\n[DEV TRANSACTION PIN OTP] ${user.email} => ${rawCode}\n`);
    }

    return res.status(200).json({
      success: true,
      message: `A 6-digit verification code has been sent to ${user.email}.`,
      ...(!env.isProduction && !emailRes.sent ? { devCode: rawCode } : {})
    });
  } catch (error: any) {
    return sendServerError(res, error, 'requestTransactionPinOtp');
  }
};

// 5. POST /api/wallet/pin/set — set first-time Transaction PIN or reset with Password / Current PIN / Email OTP
export const setTransactionPin = async (req: AuthRequest, res: Response) => {
  try {
    const { pin, confirmPin, currentPassword, currentPin, otpCode } = req.body || {};

    if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) {
      return res.status(400).json({ success: false, message: 'Transaction PIN must be exactly 4 digits (0–9).' });
    }
    if (confirmPin !== undefined && pin !== confirmPin) {
      return res.status(400).json({ success: false, message: 'PIN and confirmation PIN do not match.' });
    }

    // Disallow trivially weak PINs like 0000 or 1234
    if (/^(\d)\1{3}$/.test(pin) || pin === '1234' || pin === '4321') {
      return res.status(400).json({
        success: false,
        message: 'Please choose a stronger 4-digit PIN (avoid repeating digits like 0000 or 1234).'
      });
    }

    const user = await User.findById(req.userId).select('+password +transactionPinHash');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    let verified = false;

    // Path A: Verified via 6-digit Email OTP (works for Google-only accounts & Forgot PIN)
    if (typeof otpCode === 'string' && otpCode.trim()) {
      const cachedRaw = await getCache(pinOtpCacheKey(String(user._id)));
      if (!cachedRaw) {
        return res.status(400).json({ success: false, message: 'Verification code expired or not requested. Request a new code.' });
      }
      const parsed = JSON.parse(cachedRaw) as { codeHash: string; attempts: number };
      if (parsed.attempts >= 5) {
        await deleteCache(pinOtpCacheKey(String(user._id)));
        return res.status(400).json({ success: false, message: 'Too many invalid code attempts. Request a new code.' });
      }
      const submittedHash = hashCode(otpCode.trim());
      if (submittedHash !== parsed.codeHash) {
        parsed.attempts += 1;
        await setCache(pinOtpCacheKey(String(user._id)), JSON.stringify(parsed), PIN_OTP_TTL_SECONDS);
        return res.status(400).json({ success: false, message: 'Invalid 6-digit email verification code.' });
      }
      await deleteCache(pinOtpCacheKey(String(user._id)));
      verified = true;
    }

    // Path B: Verified via current Transaction PIN (changing existing PIN)
    if (!verified && user.transactionPinHash && typeof currentPin === 'string' && PIN_PATTERN.test(currentPin)) {
      const ok = await bcrypt.compare(currentPin, user.transactionPinHash);
      if (!ok) {
        return res.status(401).json({ success: false, message: 'Current Transaction PIN is incorrect.' });
      }
      verified = true;
    }

    // Path C: Verified via account password (first-time PIN setup for password accounts)
    if (!verified && user.password && typeof currentPassword === 'string' && currentPassword.length > 0) {
      const ok = await bcrypt.compare(currentPassword, user.password);
      if (!ok) {
        return res.status(401).json({ success: false, message: 'Account password is incorrect.' });
      }
      verified = true;
    }

    if (!verified) {
      const hint = user.password
        ? 'Please verify with your account password or a 6-digit email OTP code.'
        : 'Please click "Send Email OTP" and enter the 6-digit code sent to your email.';
      return res.status(400).json({ success: false, message: hint });
    }

    const salt = await bcrypt.genSalt(10);
    user.transactionPinHash = await bcrypt.hash(pin, salt);
    user.transactionPinSetAt = new Date();
    user.pinFailedAttempts = 0;
    user.pinLockedUntil = undefined;
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Transaction PIN saved securely!',
      hasTransactionPin: true
    });
  } catch (error: any) {
    return sendServerError(res, error, 'setTransactionPin');
  }
};

// 6. POST /api/wallet/bank-accounts — verify & save a bank account (max 2)
export const saveUserBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const { bankCode, bankName, accountNumber } = req.body || {};
    const cleanAcct = typeof accountNumber === 'string' ? accountNumber.replace(/\D/g, '') : '';
    const cleanBankCode = typeof bankCode === 'string' ? bankCode.trim() : '';
    const cleanBankName = typeof bankName === 'string' ? bankName.trim().slice(0, 120) : '';

    if (!ACCOUNT_NUM_PATTERN.test(cleanAcct) || !cleanBankCode || !cleanBankName) {
      return res.status(400).json({ success: false, message: 'Valid bank and 10-digit account number are required.' });
    }

    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    const alreadySaved = (user.savedBankAccounts || []).find(
      (a) => a.accountNumber === cleanAcct && a.bankCode === cleanBankCode
    );
    if (alreadySaved) {
      return res.status(200).json({
        success: true,
        message: 'Bank account is already saved.',
        savedBankAccounts: user.savedBankAccounts
      });
    }

    if ((user.savedBankAccounts || []).length >= MAX_SAVED_BANK_ACCOUNTS) {
      return res.status(400).json({
        success: false,
        message: `You can save up to ${MAX_SAVED_BANK_ACCOUNTS} bank accounts. Remove one first to add a new account.`
      });
    }

    const resolved = await resolveBankAccount(cleanAcct, cleanBankCode);
    if (!resolved.ok) {
      return res.status(400).json({ success: false, message: resolved.message });
    }

    const recipient = await createPaystackTransferRecipient({
      name: resolved.accountName,
      accountNumber: resolved.accountNumber,
      bankCode: cleanBankCode
    });
    if (!recipient.ok) {
      return res.status(400).json({ success: false, message: recipient.message });
    }

    user.savedBankAccounts.push({
      bankCode: cleanBankCode,
      bankName: cleanBankName,
      accountNumber: resolved.accountNumber,
      accountName: resolved.accountName,
      recipientCode: recipient.recipientCode,
      createdAt: new Date()
    });
    await user.save();

    return res.status(201).json({
      success: true,
      message: `Saved ${cleanBankName} account (${resolved.accountName})`,
      savedBankAccounts: user.savedBankAccounts
    });
  } catch (error: any) {
    return sendServerError(res, error, 'saveUserBankAccount');
  }
};

// 7. DELETE /api/wallet/bank-accounts/:accountNumber — remove a saved bank account
export const deleteUserBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const cleanAcct = String(req.params.accountNumber || '').replace(/\D/g, '');
    const user = await User.findByIdAndUpdate(
      req.userId,
      { $pull: { savedBankAccounts: { accountNumber: cleanAcct } } },
      { new: true }
    );
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }
    return res.status(200).json({
      success: true,
      message: 'Saved bank account removed.',
      savedBankAccounts: user.savedBankAccounts || []
    });
  } catch (error: any) {
    return sendServerError(res, error, 'deleteUserBankAccount');
  }
};

// 8. POST /api/wallet/withdraw — Full bank-grade fiat withdrawal with PIN, pre/post checks, audit logs & Paystack transfer
export const initiateWithdrawal = async (req: AuthRequest, res: Response) => {
  const userId = req.userId!;
  let lockAcquired = false;

  try {
    const { amount, transactionPin, bankCode, bankName, accountNumber, saveAccount } = req.body || {};

    // Basic input validation
    const grossAmount = Math.round(Number(amount));
    if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Enter a valid withdrawal amount in Naira.' });
    }
    if (typeof transactionPin !== 'string' || !PIN_PATTERN.test(transactionPin)) {
      return res.status(400).json({ success: false, message: 'Enter your 4-digit Transaction PIN.' });
    }
    const cleanAcct = typeof accountNumber === 'string' ? accountNumber.replace(/\D/g, '') : '';
    const cleanBankCode = typeof bankCode === 'string' ? bankCode.trim() : '';
    const cleanBankName = typeof bankName === 'string' ? bankName.trim().slice(0, 120) : '';
    if (!ACCOUNT_NUM_PATTERN.test(cleanAcct) || !cleanBankCode || !cleanBankName) {
      return res.status(400).json({ success: false, message: 'Please confirm your bank and 10-digit account number.' });
    }

    // Per-user withdrawal mutex (blocks concurrent double-click race conditions)
    lockAcquired = await acquireOnce(withdrawLockKey(userId), 30);
    if (!lockAcquired) {
      return res.status(429).json({
        success: false,
        message: 'A withdrawal request is already being processed for your account. Please wait a few seconds.'
      });
    }

    const [config, user, existingProcessing, dailyUsed] = await Promise.all([
      getGlobalConfig(),
      User.findById(userId).select('+transactionPinHash'),
      Withdrawal.exists({ user: userId, status: { $in: ['pending_approval', 'processing'] } }),
      getUserDailyWithdrawnNaira(userId)
    ]);

    // Check 1: Account status & verification
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found.' });
    }
    if (user.status !== 'active' || user.emailVerified === false) {
      return res.status(403).json({ success: false, message: 'Your account must be active and email-verified to withdraw funds.' });
    }

    // Check 2: Transaction PIN exists, not locked, and matches bcrypt hash
    if (!user.transactionPinHash) {
      return res.status(400).json({
        success: false,
        code: 'PIN_NOT_SET',
        message: 'Please set up your 4-digit Transaction PIN before making a withdrawal.'
      });
    }

    if (user.pinLockedUntil && user.pinLockedUntil.getTime() > Date.now()) {
      const minsLeft = Math.max(1, Math.ceil((user.pinLockedUntil.getTime() - Date.now()) / 60000));
      return res.status(423).json({
        success: false,
        code: 'PIN_LOCKED',
        message: `Withdrawals are temporarily locked after too many wrong PIN attempts. Try again in ${minsLeft} minute(s) or reset your PIN via email OTP.`
      });
    }

    const pinValid = await bcrypt.compare(transactionPin, user.transactionPinHash);
    if (!pinValid) {
      const nextFails = (user.pinFailedAttempts || 0) + 1;
      const update: any = { pinFailedAttempts: nextFails };
      if (nextFails >= MAX_PIN_ATTEMPTS) {
        update.pinLockedUntil = new Date(Date.now() + PIN_LOCK_DURATION_MS);
        update.pinFailedAttempts = 0;
        if (user.email) {
          sendPinLockoutAlertEmail({ to: user.email, name: user.displayName || 'Player' }).catch(() => {});
        }
      }
      await User.updateOne({ _id: user._id }, { $set: update });

      const remaining = Math.max(0, MAX_PIN_ATTEMPTS - nextFails);
      return res.status(401).json({
        success: false,
        code: nextFails >= MAX_PIN_ATTEMPTS ? 'PIN_LOCKED' : 'INVALID_PIN',
        message:
          nextFails >= MAX_PIN_ATTEMPTS
            ? 'Incorrect PIN. Withdrawals have been locked for 30 minutes for your security.'
            : `Incorrect Transaction PIN. ${remaining} attempt(s) remaining before temporary lock.`
      });
    }

    if (user.pinFailedAttempts > 0 || user.pinLockedUntil) {
      await User.updateOne({ _id: user._id }, { $set: { pinFailedAttempts: 0 }, $unset: { pinLockedUntil: 1 } });
    }

    // Check 3: No other in-flight withdrawal for this user
    if (existingProcessing) {
      return res.status(409).json({
        success: false,
        message: 'You already have a withdrawal currently processing. Please wait for it to finish before starting another.'
      });
    }

    // Check 4: Min, Max, and Daily Limit checks
    const minLimit = config.minWithdrawalNaira ?? 1000;
    const maxLimit = config.maxWithdrawalNaira ?? 100000;
    const dailyLimit = config.dailyWithdrawalLimitNaira ?? 250000;
    const feePercent = Math.min(50, Math.max(0, Number(config.withdrawalFeePercent ?? 15)));

    if (grossAmount < minLimit) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal amount is ₦${minLimit.toLocaleString()}.`
      });
    }
    if (grossAmount > maxLimit) {
      return res.status(400).json({
        success: false,
        message: `Maximum single withdrawal amount is ₦${maxLimit.toLocaleString()}.`
      });
    }
    if (dailyUsed + grossAmount > dailyLimit) {
      const remaining = Math.max(0, dailyLimit - dailyUsed);
      return res.status(400).json({
        success: false,
        message: `Daily withdrawal limit is ₦${dailyLimit.toLocaleString()}. You have ₦${remaining.toLocaleString()} remaining today.`
      });
    }

    // Check 5: Pre-debit user balance check
    if ((user.balance || 0) < grossAmount) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Available: ₦${(user.balance || 0).toLocaleString()}.`
      });
    }

    const feeAmount = Math.round((grossAmount * feePercent) / 100);
    const netAmount = grossAmount - feeAmount;
    if (netAmount < 100) {
      return res.status(400).json({
        success: false,
        message: 'Net payout amount after system fee is too low to transfer.'
      });
    }

    const withdrawalMode = config.withdrawalMode === 'manual_queue' ? 'manual_queue' : 'auto_paystack';

    // Check 6: Confirm account name & (when in auto_paystack mode) Paystack transfer recipient
    const savedMatch = (user.savedBankAccounts || []).find(
      (a) => a.accountNumber === cleanAcct && a.bankCode === cleanBankCode
    );

    let verifiedAccountName = savedMatch?.accountName || '';
    let recipientCode = savedMatch?.recipientCode || '';

    if (!verifiedAccountName || (withdrawalMode === 'auto_paystack' && (!recipientCode || recipientCode === 'MANUAL_QUEUE'))) {
      const resolved = await resolveBankAccount(cleanAcct, cleanBankCode);
      if (!resolved.ok) {
        return res.status(400).json({ success: false, message: resolved.message });
      }
      verifiedAccountName = resolved.accountName;

      if (withdrawalMode === 'auto_paystack') {
        const createdRecipient = await createPaystackTransferRecipient({
          name: verifiedAccountName,
          accountNumber: cleanAcct,
          bankCode: cleanBankCode
        });
        if (!createdRecipient.ok) {
          return res.status(400).json({ success: false, message: createdRecipient.message });
        }
        recipientCode = createdRecipient.recipientCode;
      } else {
        recipientCode = recipientCode || 'MANUAL_QUEUE';
      }

      if (saveAccount && !savedMatch && (user.savedBankAccounts || []).length < MAX_SAVED_BANK_ACCOUNTS) {
        await User.updateOne(
          { _id: user._id },
          {
            $push: {
              savedBankAccounts: {
                bankCode: cleanBankCode,
                bankName: cleanBankName,
                accountNumber: cleanAcct,
                accountName: verifiedAccountName,
                ...(recipientCode && recipientCode !== 'MANUAL_QUEUE' ? { recipientCode } : {}),
                createdAt: new Date()
              }
            }
          }
        );
      }
    }

    // Check 7: Paystack live merchant float check (only when executing automatic Paystack transfers)
    if (withdrawalMode === 'auto_paystack') {
      const floatCheck = await checkPaystackMerchantFloat(netAmount);
      if (!floatCheck.ok) {
        return res.status(503).json({
          success: false,
          message: floatCheck.message || 'Withdrawal service temporarily unavailable. Please try again shortly.'
        });
      }
    }

    // Step 8: Atomic wallet debit with exact before/after balance snapshot
    const debitedUser = await User.findOneAndUpdate(
      { _id: user._id, balance: { $gte: grossAmount } },
      { $inc: { balance: -grossAmount } },
      { new: true }
    );

    if (!debitedUser) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient wallet balance. Your balance changed before this request completed.'
      });
    }

    const balanceAfter = debitedUser.balance;
    const balanceBefore = balanceAfter + grossAmount;
    const wdObjectId = new mongoose.Types.ObjectId();
    const reference = `wd_${wdObjectId.toString()}`;
    const ipAddress = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
    const now = new Date();
    const initialStatus = withdrawalMode === 'manual_queue' ? 'pending_approval' : 'processing';

    // Persist audit Withdrawal record + pending WalletTransaction
    const withdrawal = await Withdrawal.create({
      _id: wdObjectId,
      user: user._id,
      reference,
      amountRequested: grossAmount,
      feePercent,
      feeAmount,
      netAmount,
      balanceBefore,
      balanceAfter,
      bankCode: cleanBankCode,
      bankName: cleanBankName,
      accountNumber: cleanAcct,
      accountName: verifiedAccountName,
      recipientCode: recipientCode || 'MANUAL_QUEUE',
      payoutMode: withdrawalMode,
      status: initialStatus,
      ipAddress,
      userAgent,
      statusHistory: [
        {
          status: initialStatus,
          at: now,
          note:
            withdrawalMode === 'manual_queue'
              ? `Queued for Super Admin payout approval. Wallet debited ₦${grossAmount.toLocaleString()} (Net payout: ₦${netAmount.toLocaleString()} after ${feePercent}% fee).`
              : `Wallet debited ₦${grossAmount.toLocaleString()} (Before: ₦${balanceBefore.toLocaleString()}, After: ₦${balanceAfter.toLocaleString()}). Net payout: ₦${netAmount.toLocaleString()} after ${feePercent}% fee.`
        }
      ]
    });

    const io = req.app.get('socketio');
    const txn = await WalletTransaction.create({
      user: user._id,
      type: 'withdrawal',
      amountMoney: -grossAmount,
      coinsChange: 0,
      balanceBefore,
      balanceAfter,
      feeAmount,
      netAmount,
      description: `Bank Withdrawal to ${cleanBankName} (••••${cleanAcct.slice(-4)} — ${verifiedAccountName}) • Net ₦${netAmount.toLocaleString()} (${feePercent}% fee)`,
      reference,
      status: 'pending',
      metadata: {
        withdrawalId: String(withdrawal._id),
        payoutMode: withdrawalMode,
        bankName: cleanBankName,
        accountNumber: `••••••${cleanAcct.slice(-4)}`,
        accountName: verifiedAccountName,
        feePercent,
        feeAmount,
        netAmount
      }
    });

    emitAdminTransaction(io, txn);
    emitWalletUpdate(io, userId, {
      balance: debitedUser.balance,
      coins: debitedUser.coins,
      paidCoins: debitedUser.paidCoins,
      bonusCoins: debitedUser.bonusCoins
    });

    // Manual Queue Mode: lock funds cleanly and notify user that Super Admin will disburse shortly
    if (withdrawalMode === 'manual_queue') {
      return res.status(200).json({
        success: true,
        message: `Withdrawal request submitted! ₦${netAmount.toLocaleString()} is queued for admin approval and bank transfer to ${cleanBankName} (${verifiedAccountName}).`,
        withdrawal: {
          id: String(withdrawal._id),
          reference,
          status: 'pending_approval',
          payoutMode: 'manual_queue',
          amountRequested: grossAmount,
          feePercent,
          feeAmount,
          netAmount,
          balanceBefore,
          balanceAfter,
          bankName: cleanBankName,
          accountNumber: `••••••${cleanAcct.slice(-4)}`,
          accountName: verifiedAccountName
        },
        balance: debitedUser.balance
      });
    }

    // Step 9: Initiate Paystack Transfer (deterministic idempotent reference)
    const transferRes = await initiatePaystackTransfer({
      netAmountNaira: netAmount,
      recipientCode,
      reference,
      reason: `Quiz Hopper Withdrawal (${reference})`
    });

    if (!transferRes.ok) {
      // Immediate synchronous rejection from Paystack -> atomically refund 100% back to user wallet!
      await refundFailedWithdrawal(io, reference, transferRes.message, 'failed');
      const refundedUser = await User.findById(userId).select('balance coins paidCoins bonusCoins');
      return res.status(502).json({
        success: false,
        message: `Bank transfer could not be started (${transferRes.message}). Your ₦${grossAmount.toLocaleString()} has been automatically refunded to your wallet.`,
        balance: refundedUser?.balance ?? balanceBefore
      });
    }

    // Record transfer code from Paystack
    await Withdrawal.updateOne(
      { _id: withdrawal._id },
      {
        $set: {
          providerTransferCode: transferRes.transferCode,
          providerStatus: transferRes.providerStatus
        }
      }
    );

    // If Paystack confirmed success immediately (e.g. test mode), finalize right now;
    // otherwise transfer.success / transfer.failed / transfer.reversed webhook will finalize it.
    let finalStatus: 'processing' | 'completed' = 'processing';
    if (transferRes.providerStatus === 'success') {
      await finalizeWithdrawalSuccess(io, reference, transferRes.transferCode);
      finalStatus = 'completed';
    }

    return res.status(200).json({
      success: true,
      message:
        finalStatus === 'completed'
          ? `Withdrawal complete! ₦${netAmount.toLocaleString()} sent to ${cleanBankName} (${verifiedAccountName}).`
          : `Withdrawal initiated! ₦${netAmount.toLocaleString()} is on its way to ${cleanBankName} (${verifiedAccountName}).`,
      withdrawal: {
        id: String(withdrawal._id),
        reference,
        status: finalStatus,
        amountRequested: grossAmount,
        feePercent,
        feeAmount,
        netAmount,
        balanceBefore,
        balanceAfter,
        bankName: cleanBankName,
        accountNumber: `••••••${cleanAcct.slice(-4)}`,
        accountName: verifiedAccountName
      },
      balance: debitedUser.balance
    });
  } catch (error: any) {
    return sendServerError(res, error, 'initiateWithdrawal');
  } finally {
    if (lockAcquired) {
      await deleteCache(withdrawLockKey(userId)).catch(() => {});
    }
  }
};

// 9. GET /api/wallet/withdrawals — paginated withdrawal history for the current user
export const getMyWithdrawals = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '10'), 10) || 10));

    const [totalCount, withdrawals] = await Promise.all([
      Withdrawal.countDocuments({ user: userId }),
      Withdrawal.find({ user: userId })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
    ]);

    return res.status(200).json({
      success: true,
      withdrawals,
      page,
      limit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / limit))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getMyWithdrawals');
  }
};
