import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { User } from '../models/User';
import { formatSuspendedNotice } from '../utils/authHelpers';

const JWT_SECRET = env.JWT_SECRET;

// Extend Request interface to include userId, userEmail, and role flags
export interface AuthRequest extends Request {
  userId?: string;
  userEmail?: string;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  isCreator?: boolean;
}

interface JwtPayload {
  id: string;
  email: string;
  sid?: string;
  iat?: number;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_ACTIVE_TOUCH_INTERVAL_MS = 15 * 60 * 1000;
const lastActiveTouchMap = new Map<string, number>();

const touchLastActiveThrottled = (userId: string) => {
  const now = Date.now();
  const prev = lastActiveTouchMap.get(userId) || 0;
  if (now - prev < LAST_ACTIVE_TOUCH_INTERVAL_MS) return;
  lastActiveTouchMap.set(userId, now);
  if (lastActiveTouchMap.size > 10000) {
    // Prevent unbounded growth on long-running single instance
    lastActiveTouchMap.clear();
    lastActiveTouchMap.set(userId, now);
  }
  User.updateOne({ _id: userId }, { $set: { lastActiveAt: new Date(now) } }).catch(() => {});
};

// Rejects tokens issued before the user's most recent password reset/change,
// replaced by a newer login on another device, or belonging to accounts that
// are suspended / not yet email-verified.
export const isTokenRevokedByPasswordChange = async (
  userId: string,
  tokenIatSeconds?: number,
  tokenSid?: string
): Promise<boolean> => {
  const user = await User.findById(userId)
    .select('passwordChangedAt activeSessionId status emailVerified lastLoginAt')
    .lean();
  if (!user) return true;
  if (user.status === 'deleted' || user.status === 'suspended' || user.status === 'pending' || user.emailVerified === false) return true;
  if (user.activeSessionId && tokenSid !== user.activeSessionId) return true;
  const effectiveLoginMs = user.lastLoginAt
    ? new Date(user.lastLoginAt).getTime()
    : (tokenIatSeconds ? tokenIatSeconds * 1000 : null);
  if (effectiveLoginMs && Date.now() - effectiveLoginMs > THIRTY_DAYS_MS) return true;
  if (!tokenIatSeconds || !user.passwordChangedAt) return false;
  return tokenIatSeconds * 1000 < new Date(user.passwordChangedAt).getTime() - 1000;
};

// Decodes a JWT if one is present, but never rejects the request when it's
// missing or invalid — for routes anonymous guests can also reach (the
// support widget), where we want to recognize a logged-in visitor when
// possible without requiring login.
export const optionalAuth = async (req: AuthRequest, _res: Response, next: NextFunction) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  } else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
      const revoked = await isTokenRevokedByPasswordChange(decoded.id, decoded.iat, decoded.sid);
      if (!revoked) {
        req.userId = decoded.id;
        req.userEmail = decoded.email;
      }
    } catch {
      // Expired/invalid token on an otherwise-anonymous route — proceed as guest.
    }
  }

  next();
};

export const protect = async (req: AuthRequest, res: Response, next: NextFunction) => {
  let token;

  // 1. Check Authorization header for Bearer token
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }
  // 2. Check cookies
  else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  // Check if token exists
  if (!token) {
    return res.status(401).json({ success: false, message: 'Not authorized to access this resource' });
  }

  try {
    // Verify token
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;

    const user = await User.findById(decoded.id)
      .select('passwordChangedAt activeSessionId status suspensionReason emailVerified lastLoginAt')
      .lean();
    if (!user || user.status === 'deleted') {
      return res.status(401).json({ success: false, code: 'ACCOUNT_DELETED', message: 'This account is no longer active. Please log in or create a new account.' });
    }
    if (user.status === 'suspended') {
      return res.status(403).json({ success: false, code: 'ACCOUNT_SUSPENDED', message: formatSuspendedNotice(user.suspensionReason) });
    }
    if (user.status === 'pending' || user.emailVerified === false) {
      return res.status(403).json({ success: false, code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email address before accessing your account.' });
    }
    if (user.activeSessionId && decoded.sid !== user.activeSessionId) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_REPLACED',
        message: 'You were signed out because your account was logged in on another device.'
      });
    }
    const effectiveLoginMs = user.lastLoginAt
      ? new Date(user.lastLoginAt).getTime()
      : (decoded.iat ? decoded.iat * 1000 : null);
    if (effectiveLoginMs && Date.now() - effectiveLoginMs > THIRTY_DAYS_MS) {
      return res.status(401).json({
        success: false,
        code: 'LOGIN_WINDOW_EXPIRED',
        message: 'Your 30-day verified login window has expired. Please sign in again.'
      });
    }
    if (decoded.iat && user.passwordChangedAt && decoded.iat * 1000 < new Date(user.passwordChangedAt).getTime() - 1000) {
      return res.status(401).json({ success: false, message: 'Your password was recently changed. Please log in again.' });
    }

    touchLastActiveThrottled(decoded.id);
    // Attach user credentials to request
    req.userId = decoded.id;
    req.userEmail = decoded.email;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid authentication session, please log in again' });
  }
};
