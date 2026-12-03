import { Server } from 'socket.io';
import { env } from '../config/env';
import { User } from '../models/User';
import { Withdrawal } from '../models/Withdrawal';
import { WalletTransaction } from '../models/WalletTransaction';
import { getCache, setCache } from './redisService';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import { sendWithdrawalReceiptEmail, sendWithdrawalRefundEmail } from './emailService';

const PAYSTACK_BASE = 'https://api.paystack.co';
const BANKS_CACHE_KEY = 'paystack:banks:ng:v1';
const BANKS_CACHE_TTL_SECONDS = 24 * 60 * 60; // 24 hours

export interface NigerianBank {
  name: string;
  code: string;
  slug?: string;
}

const getPaystackHeaders = () => ({
  Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
  'Content-Type': 'application/json'
});

// Fallback Nigerian banks list for local dev when Paystack keys are unset
const FALLBACK_DEV_BANKS: NigerianBank[] = [
  { name: 'Access Bank', code: '044', slug: 'access-bank' },
  { name: 'First Bank of Nigeria', code: '011', slug: 'first-bank-of-nigeria' },
  { name: 'Guaranty Trust Bank', code: '058', slug: 'guaranty-trust-bank' },
  { name: 'Kuda Bank', code: '50211', slug: 'kuda-bank' },
  { name: 'Moniepoint MFB', code: '50515', slug: 'moniepoint-mfb-ng' },
  { name: 'OPay Digital Services Limited (OPay)', code: '999992', slug: 'paycom' },
  { name: 'PalmPay', code: '999991', slug: 'palmpay' },
  { name: 'United Bank For Africa', code: '033', slug: 'united-bank-for-africa' },
  { name: 'Wema Bank', code: '035', slug: 'wema-bank' },
  { name: 'Zenith Bank', code: '057', slug: 'zenith-bank' }
];

export const fetchNigerianBanks = async (): Promise<NigerianBank[]> => {
  const cached = await getCache(BANKS_CACHE_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // Fall through to live fetch
    }
  }

  if (!env.PAYSTACK_SECRET_KEY) {
    return FALLBACK_DEV_BANKS;
  }

  try {
    const res = await fetch(`${PAYSTACK_BASE}/bank?country=nigeria&perPage=200`, {
      method: 'GET',
      headers: getPaystackHeaders()
    });
    const data: any = await res.json();
    if (data?.status && Array.isArray(data.data)) {
      const uniqueMap = new Map<string, NigerianBank>();
      for (const b of data.data) {
        if (!b?.code || !b?.name || b.active === false) continue;
        if (!uniqueMap.has(String(b.code))) {
          uniqueMap.set(String(b.code), {
            name: String(b.name).trim(),
            code: String(b.code).trim(),
            slug: b.slug ? String(b.slug) : undefined
          });
        }
      }
      const list = Array.from(uniqueMap.values()).sort((a, b) => a.name.localeCompare(b.name));
      if (list.length > 0) {
        await setCache(BANKS_CACHE_KEY, JSON.stringify(list), BANKS_CACHE_TTL_SECONDS);
        return list;
      }
    }
  } catch (err) {
    console.error('[Paystack] Failed to fetch Nigerian bank list:', err);
  }

  return FALLBACK_DEV_BANKS;
};

export const resolveBankAccount = async (
  accountNumber: string,
  bankCode: string
): Promise<{ ok: true; accountName: string; accountNumber: string } | { ok: false; message: string }> => {
  if (!env.PAYSTACK_SECRET_KEY) {
    if (!env.isProduction) {
      return { ok: true, accountName: 'DEV TEST ACCOUNT HOLDER', accountNumber };
    }
    return { ok: false, message: 'Payment provider is not configured.' };
  }

  try {
    const url = `${PAYSTACK_BASE}/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: getPaystackHeaders()
    });
    const data: any = await res.json();
    if (data?.status && data.data?.account_name) {
      return {
        ok: true,
        accountName: String(data.data.account_name).trim(),
        accountNumber: String(data.data.account_number || accountNumber).trim()
      };
    }
    return {
      ok: false,
      message: data?.message || 'Could not confirm this bank account number. Please double-check the bank and digits.'
    };
  } catch (err: any) {
    console.error('[Paystack] resolveBankAccount error:', err?.message || err);
    return { ok: false, message: 'Unable to reach bank verification service. Please try again.' };
  }
};

export const createPaystackTransferRecipient = async (params: {
  name: string;
  accountNumber: string;
  bankCode: string;
}): Promise<{ ok: true; recipientCode: string } | { ok: false; message: string }> => {
  if (!env.PAYSTACK_SECRET_KEY) {
    if (!env.isProduction) {
      return { ok: true, recipientCode: `RCP_dev_${params.bankCode}_${params.accountNumber.slice(-4)}` };
    }
    return { ok: false, message: 'Payment provider is not configured.' };
  }

  try {
    const res = await fetch(`${PAYSTACK_BASE}/transferrecipient`, {
      method: 'POST',
      headers: getPaystackHeaders(),
      body: JSON.stringify({
        type: 'nuban',
        name: params.name,
        account_number: params.accountNumber,
        bank_code: params.bankCode,
        currency: 'NGN'
      })
    });
    const data: any = await res.json();
    if (data?.status && data.data?.recipient_code) {
      return { ok: true, recipientCode: String(data.data.recipient_code) };
    }
    return {
      ok: false,
      message: data?.message || 'Could not register payout bank recipient with payment provider.'
    };
  } catch (err: any) {
    console.error('[Paystack] createTransferRecipient error:', err?.message || err);
    return { ok: false, message: 'Payment provider unavailable while setting up payout account.' };
  }
};

export interface PaystackMerchantBalanceInfo {
  available: boolean;
  balanceNaira: number | null;
  mode: 'live' | 'test' | 'unconfigured';
  currency: string;
  fetchedAt: string;
  note?: string;
}

// Live Paystack merchant balance check for Super Admin Treasury Dashboard
export const getPaystackMerchantBalance = async (): Promise<PaystackMerchantBalanceInfo> => {
  const fetchedAt = new Date().toISOString();
  if (!env.PAYSTACK_SECRET_KEY) {
    return {
      available: false,
      balanceNaira: null,
      mode: 'unconfigured',
      currency: 'NGN',
      fetchedAt,
      note: 'Paystack secret key is not configured.'
    };
  }

  const mode: 'live' | 'test' = env.PAYSTACK_LIVE_MODE ? 'live' : 'test';
  try {
    const res = await fetch(`${PAYSTACK_BASE}/balance`, {
      method: 'GET',
      headers: getPaystackHeaders()
    });
    const data: any = await res.json();
    if (data?.status && Array.isArray(data.data)) {
      const ngnEntry = data.data.find((row: any) => String(row.currency || '').toUpperCase() === 'NGN');
      if (ngnEntry && typeof ngnEntry.balance === 'number') {
        return {
          available: true,
          balanceNaira: Number((ngnEntry.balance / 100).toFixed(2)),
          mode,
          currency: 'NGN',
          fetchedAt
        };
      }
      return {
        available: true,
        balanceNaira: 0,
        mode,
        currency: 'NGN',
        fetchedAt
      };
    }
    return {
      available: false,
      balanceNaira: null,
      mode,
      currency: 'NGN',
      fetchedAt,
      note: data?.message || 'Unable to read Paystack balance (check Registered Business status).'
    };
  } catch (err: any) {
    console.error('[Paystack] getPaystackMerchantBalance error:', err?.message || err);
    return {
      available: false,
      balanceNaira: null,
      mode,
      currency: 'NGN',
      fetchedAt,
      note: 'Could not reach Paystack API right now.'
    };
  }
};

// Pre-withdrawal merchant float check — ensures our Paystack NGN balance can
// cover the transfer before initiating, avoiding failed payouts when float is low.
export const checkPaystackMerchantFloat = async (
  requiredNetNaira: number
): Promise<{ ok: boolean; availableNaira?: number; skipped?: boolean; message?: string }> => {
  if (!env.PAYSTACK_SECRET_KEY || !env.PAYSTACK_LIVE_MODE) {
    // In test mode or unconfigured local dev, Paystack's /balance endpoint
    // reflects test balance and shouldn't block dev verification.
    return { ok: true, skipped: true };
  }

  try {
    const res = await fetch(`${PAYSTACK_BASE}/balance`, {
      method: 'GET',
      headers: getPaystackHeaders()
    });
    const data: any = await res.json();
    if (data?.status && Array.isArray(data.data)) {
      const ngnEntry = data.data.find((row: any) => String(row.currency || '').toUpperCase() === 'NGN');
      if (ngnEntry && typeof ngnEntry.balance === 'number') {
        const availableNaira = ngnEntry.balance / 100;
        if (availableNaira < requiredNetNaira) {
          return {
            ok: false,
            availableNaira,
            message: 'Payout liquidity is being topped up. Please try your withdrawal again shortly or contact support.'
          };
        }
        return { ok: true, availableNaira };
      }
    }
    return { ok: true, skipped: true };
  } catch (err: any) {
    console.error('[Paystack] checkPaystackMerchantFloat error:', err?.message || err);
    // Fail open only on transient balance-check network blip; Paystack /transfer
    // itself still strictly enforces real balance and triggers safe rollback if insufficient.
    return { ok: true, skipped: true };
  }
};

export const initiatePaystackTransfer = async (params: {
  netAmountNaira: number;
  recipientCode: string;
  reference: string;
  reason: string;
}): Promise<
  | { ok: true; transferCode: string; providerStatus: string }
  | { ok: false; message: string; providerStatus?: string }
> => {
  if (!env.PAYSTACK_SECRET_KEY) {
    if (!env.isProduction) {
      return {
        ok: true,
        transferCode: `TRF_dev_${Date.now()}`,
        providerStatus: 'success'
      };
    }
    return { ok: false, message: 'Payment provider is not configured.' };
  }

  try {
    const res = await fetch(`${PAYSTACK_BASE}/transfer`, {
      method: 'POST',
      headers: getPaystackHeaders(),
      body: JSON.stringify({
        source: 'balance',
        amount: Math.round(params.netAmountNaira * 100), // in kobo
        recipient: params.recipientCode,
        reference: params.reference,
        reason: params.reason
      })
    });
    const data: any = await res.json();
    if (data?.status && data.data) {
      return {
        ok: true,
        transferCode: String(data.data.transfer_code || ''),
        providerStatus: String(data.data.status || 'pending').toLowerCase()
      };
    }
    return {
      ok: false,
      message: data?.message || 'Bank transfer initiation was declined by payment provider.',
      providerStatus: data?.data?.status
    };
  } catch (err: any) {
    console.error('[Paystack] initiateTransfer error:', err?.message || err);
    return { ok: false, message: 'Network error while initiating bank transfer.' };
  }
};

export const verifyPaystackTransfer = async (
  reference: string
): Promise<{ status: 'success' | 'failed' | 'reversed' | 'pending' | 'unknown'; transferCode?: string; reason?: string }> => {
  if (!env.PAYSTACK_SECRET_KEY) {
    return { status: 'unknown' };
  }

  try {
    const res = await fetch(`${PAYSTACK_BASE}/transfer/verify/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: getPaystackHeaders()
    });
    const data: any = await res.json();
    if (!data?.status || !data.data) {
      return { status: 'unknown' };
    }
    const raw = String(data.data.status || '').toLowerCase();
    const transferCode = data.data.transfer_code ? String(data.data.transfer_code) : undefined;
    const reason = data.data.failures || data.data.reason || undefined;
    if (raw === 'success') return { status: 'success', transferCode };
    if (raw === 'failed' || raw === 'abandoned' || raw === 'blocked' || raw === 'rejected') {
      return { status: 'failed', transferCode, reason: typeof reason === 'string' ? reason : 'Transfer failed at bank' };
    }
    if (raw === 'reversed') {
      return { status: 'reversed', transferCode, reason: typeof reason === 'string' ? reason : 'Transfer reversed by bank' };
    }
    return { status: 'pending', transferCode };
  } catch (err: any) {
    console.error('[Paystack] verifyTransfer error:', err?.message || err);
    return { status: 'unknown' };
  }
};

// Strictly idempotent completion handler (called from webhook, synchronous test success, manual approval, or cron reconciliation)
export const finalizeWithdrawalSuccess = async (
  io: Server | undefined | null,
  reference: string,
  transferCode?: string,
  options?: { note?: string; processedBy?: string; adminNote?: string }
): Promise<boolean> => {
  const now = new Date();
  const updated = await Withdrawal.findOneAndUpdate(
    { reference, status: { $in: ['processing', 'pending_approval'] } },
    {
      $set: {
        status: 'completed',
        providerStatus: 'success',
        ...(transferCode ? { providerTransferCode: transferCode } : {}),
        ...(options?.processedBy ? { processedBy: options.processedBy } : {}),
        ...(options?.adminNote ? { adminNote: options.adminNote.slice(0, 380) } : {}),
        completedAt: now
      },
      $push: {
        statusHistory: {
          status: 'completed',
          at: now,
          note: options?.note || 'Bank transfer confirmed by Paystack'
        }
      }
    },
    { new: true }
  );

  if (!updated) return false; // Already finalized or refunded

  await WalletTransaction.updateOne(
    { reference },
    { $set: { status: 'completed' } }
  );

  const user = await User.findById(updated.user).select('displayName email balance coins paidCoins bonusCoins');
  if (user) {
    emitWalletUpdate(io, String(user._id), {
      balance: user.balance,
      coins: user.coins,
      paidCoins: user.paidCoins,
      bonusCoins: user.bonusCoins
    });
    if (user.email) {
      sendWithdrawalReceiptEmail({
        to: user.email,
        name: user.displayName || 'Player',
        amountRequested: updated.amountRequested,
        feePercent: updated.feePercent,
        feeAmount: updated.feeAmount,
        netAmount: updated.netAmount,
        bankName: updated.bankName,
        accountNumber: updated.accountNumber,
        accountName: updated.accountName,
        reference: updated.reference
      }).catch(() => {});
    }
  }

  return true;
};

// Strictly idempotent failure/reversal handler — atomically claims status transition
// `processing -> failed|reversed` so a replayed webhook can NEVER double-refund a user.
export const refundFailedWithdrawal = async (
  io: Server | undefined | null,
  reference: string,
  reason: string,
  finalStatus: 'failed' | 'reversed' = 'failed',
  options?: { processedBy?: string; adminNote?: string }
): Promise<boolean> => {
  const now = new Date();
  const claimed = await Withdrawal.findOneAndUpdate(
    { reference, status: { $in: ['processing', 'pending_approval'] } },
    {
      $set: {
        status: finalStatus,
        providerStatus: finalStatus,
        failureReason: reason.slice(0, 380),
        ...(options?.processedBy ? { processedBy: options.processedBy } : {}),
        ...(options?.adminNote ? { adminNote: options.adminNote.slice(0, 380) } : {}),
        refundedAt: now
      },
      $push: {
        statusHistory: { status: finalStatus, at: now, note: reason.slice(0, 380) }
      }
    },
    { new: true }
  );

  if (!claimed) return false; // Already refunded or completed

  await WalletTransaction.updateOne(
    { reference },
    { $set: { status: 'failed' } }
  );

  const refundReference = `wd_refund:${claimed.reference}`;
  const updatedUser = await User.findByIdAndUpdate(
    claimed.user,
    { $inc: { balance: claimed.amountRequested } },
    { new: true }
  );

  const balanceAfter = updatedUser?.balance ?? claimed.balanceBefore;
  const balanceBefore = Math.max(0, balanceAfter - claimed.amountRequested);

  try {
    const refundTxn = await WalletTransaction.create({
      user: claimed.user,
      type: 'withdrawal_refund',
      amountMoney: claimed.amountRequested,
      coinsChange: 0,
      balanceBefore,
      balanceAfter,
      description: `Automatic refund for ${finalStatus} withdrawal to ${claimed.bankName} (${reason})`,
      reference: refundReference,
      status: 'completed',
      metadata: { originalReference: claimed.reference }
    });
    emitAdminTransaction(io, refundTxn);
  } catch (err: any) {
    if (err.code !== 11000) {
      console.error('[Withdrawal] Failed to create withdrawal_refund ledger:', err);
    }
  }

  if (updatedUser) {
    emitWalletUpdate(io, String(updatedUser._id), {
      balance: updatedUser.balance,
      coins: updatedUser.coins,
      paidCoins: updatedUser.paidCoins,
      bonusCoins: updatedUser.bonusCoins
    });
    if (updatedUser.email) {
      sendWithdrawalRefundEmail({
        to: updatedUser.email,
        name: updatedUser.displayName || 'Player',
        amountRefunded: claimed.amountRequested,
        bankName: claimed.bankName,
        reference: claimed.reference,
        reason
      }).catch(() => {});
    }
  }

  return true;
};

// Periodic reconciliation for any withdrawal stuck in `processing` > 10 minutes
export const reconcilePendingWithdrawals = async (io: Server | undefined | null) => {
  if (!env.PAYSTACK_SECRET_KEY) return;
  const cutoff = new Date(Date.now() - 10 * 60 * 1000);
  const stuck = await Withdrawal.find({
    status: 'processing',
    createdAt: { $lte: cutoff }
  }).limit(25);

  for (const wd of stuck) {
    const check = await verifyPaystackTransfer(wd.reference);
    if (check.status === 'success') {
      await finalizeWithdrawalSuccess(io, wd.reference, check.transferCode);
    } else if (check.status === 'failed' || check.status === 'reversed') {
      await refundFailedWithdrawal(
        io,
        wd.reference,
        check.reason || `Transfer ${check.status} during reconciliation`,
        check.status
      );
    }
  }
};
