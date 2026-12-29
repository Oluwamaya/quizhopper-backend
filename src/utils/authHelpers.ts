import crypto from 'crypto';
import { Request } from 'express';
import { User } from '../models/User';
import { env } from '../config/env';

// Extracts a clean, normalized client IP address. Express's `trust proxy = 1`
// already populates `req.ip` from the first trusted X-Forwarded-For hop.
export const getClientIp = (req: Request): string => {
  const raw =
    (typeof req.ip === 'string' && req.ip) ||
    (Array.isArray(req.headers['x-forwarded-for'])
      ? req.headers['x-forwarded-for'][0]
      : typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0]
        : '') ||
    req.socket?.remoteAddress ||
    '';

  const trimmed = raw.trim();
  // Strip IPv4-mapped IPv6 prefix (::ffff:1.2.3.4 -> 1.2.3.4)
  return trimmed.replace(/^::ffff:/i, '');
};

export const SUPPORT_CONTACT_EMAIL = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';

export const formatSuspendedNotice = (reason?: string | null): string => {
  const clean = typeof reason === 'string' ? reason.trim() : '';
  return clean
    ? `Your account has been suspended (${clean}). Please contact ${SUPPORT_CONTACT_EMAIL} for assistance.`
    : `Your account has been suspended. Please contact ${SUPPORT_CONTACT_EMAIL} for assistance.`;
};

export const isLoopbackIp = (ip: string): boolean => {
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
};

// Canonicalizes an email address to stop alias-farming with the same inbox:
// - Lowercases & trims
// - Strips "+tag" sub-addressing on all domains
// - Strips dots in the local part for Gmail / Googlemail domains
export const canonicalizeEmail = (email: string): string => {
  const lower = email.trim().toLowerCase();
  const atIdx = lower.lastIndexOf('@');
  if (atIdx <= 0) return lower;

  let local = lower.slice(0, atIdx);
  let domain = lower.slice(atIdx + 1);

  if (domain === 'googlemail.com') {
    domain = 'gmail.com';
  }

  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) {
    local = local.slice(0, plusIdx);
  }

  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }

  return `${local}@${domain}`;
};

// One-way HMAC hash used to detect if a canonical email previously belonged
// to a deleted account (prevents delete -> re-register signup bonus farming
// without retaining plaintext PII).
export const computeDeletedEmailHash = (canonicalOrRawEmail: string): string => {
  const canonical = canonicalizeEmail(canonicalOrRawEmail);
  return crypto.createHmac('sha256', env.JWT_SECRET).update(`deleted:${canonical}`).digest('hex');
};

// Prevents automated account-farming floods from a single IP address while
// allowing legitimate groups sharing a location (schools, churches, offices,
// event venues, or Nigerian mobile carrier CGNAT IPs) to sign up freely.
// Loopback IPs in local development are exempted so local testing is not blocked.
export const checkSignupIpEligibility = async (
  ip: string
): Promise<{ allowed: boolean; message?: string }> => {
  if (!ip) return { allowed: true };
  if (!env.isProduction && isLoopbackIp(ip)) return { allowed: true };

  // Guard against automated unverified signup floods (same IP spamming >15 unverified
  // accounts within 1 hour) without blocking a legitimate room of attendees signing up together.
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recentPendingFromIp = await User.countDocuments({
    signupIp: ip,
    status: 'pending',
    createdAt: { $gte: oneHourAgo }
  });
  if (recentPendingFromIp >= 15) {
    return {
      allowed: false,
      message: 'Too many unverified signups from this network right now. Please verify an existing email or wait a few minutes before trying again.'
    };
  }

  // Rolling 24-hour ceiling per IP (instead of a permanent lifetime block, since
  // Nigerian ISP/mobile carrier and venue Wi-Fi IPs are shared by many real users).
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const accountsFromIpLast24h = await User.countDocuments({
    signupIp: ip,
    isAdmin: { $ne: true },
    isSuperAdmin: { $ne: true },
    createdAt: { $gte: oneDayAgo }
  });

  if (accountsFromIpLast24h >= env.MAX_ACCOUNTS_PER_IP) {
    return {
      allowed: false,
      message: 'This network has reached today’s temporary signup limit. Please try again later or contact support.'
    };
  }

  return { allowed: true };
};
