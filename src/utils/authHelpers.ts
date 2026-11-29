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

// Prevents one user from creating multiple accounts using different emails from
// the same IP address. Loopback IPs in local development are exempted so local
// testing is not blocked.
export const checkSignupIpEligibility = async (
  ip: string
): Promise<{ allowed: boolean; message?: string }> => {
  if (!ip) return { allowed: true };
  if (!env.isProduction && isLoopbackIp(ip)) return { allowed: true };

  // Block if this IP already has an unverified pending signup within the last 24h
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const pendingFromIp = await User.exists({
    signupIp: ip,
    status: 'pending',
    createdAt: { $gte: oneDayAgo }
  });
  if (pendingFromIp) {
    return {
      allowed: false,
      message: 'An unverified account was already registered from this network. Please verify your existing email before creating another account.'
    };
  }

  const accountsFromIp = await User.countDocuments({
    signupIp: ip,
    isAdmin: { $ne: true },
    isSuperAdmin: { $ne: true }
  });

  if (accountsFromIp >= env.MAX_ACCOUNTS_PER_IP) {
    return {
      allowed: false,
      message: 'Too many accounts have been created from this network/IP address. Please sign in to your existing account or contact support.'
    };
  }

  return { allowed: true };
};
