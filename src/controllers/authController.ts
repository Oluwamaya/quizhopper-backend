import { Request, Response } from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { getGlobalConfig } from '../models/AppConfig';
import {
  registerSubscription,
  unregisterSubscription,
  getPushStatus,
  updatePushPreferences,
  sendPushNotification,
  isPushConfigured
} from '../services/pushService';
import { AuthRequest } from '../middlewares/authMiddleware';
import { env } from '../config/env';
import { setCache, getCache, deleteCache } from '../services/redisService';
import { emitAdminTransaction, emitForceLogout, emitWalletUpdate } from '../utils/adminEvents';
import { sendServerError } from '../middlewares/errorHandler';
import {
  isEmailConfigured,
  sendAccountDeletedEmail,
  sendAccountDeletionCodeEmail,
  sendEmailVerificationEmail,
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
  sendWelcomeEmail
} from '../services/emailService';
import {
  canonicalizeEmail,
  checkSignupIpEligibility,
  computeDeletedEmailHash,
  formatSuspendedNotice,
  getClientIp,
  SUPPORT_CONTACT_EMAIL
} from '../utils/authHelpers';

const JWT_SECRET = env.JWT_SECRET;
const CLIENT_URL = env.CLIENT_URL;

// Minimum acceptable password strength for new/changed passwords
const isPasswordStrongEnough = (password: string): boolean => {
  return typeof password === 'string' && password.length >= 8;
};

const RESET_TTL_SECONDS = 15 * 60; // 15 minutes
const VERIFY_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const MAX_CODE_ATTEMPTS = 5;

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hashSecret = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

const timingSafeEqualHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
};

const resetTokenCacheKey = (tokenHash: string) => `pwreset:tok:${tokenHash}`;
const resetCodeCacheKey = (email: string) => `pwreset:code:${email}`;
const verifyTokenCacheKey = (tokenHash: string) => `emailverify:tok:${tokenHash}`;
const verifyCodeCacheKey = (email: string) => `emailverify:code:${email}`;

const findUserByEmailCaseInsensitive = (email: string, includePassword = false) => {
  const normalized = email.trim().toLowerCase();
  const query = User.findOne({
    email: { $regex: `^${escapeRegex(normalized)}$`, $options: 'i' }
  });
  return includePassword ? query.select('+password') : query;
};

interface StoredResetCodePayload {
  codeHash: string;
  tokenHash: string;
  attempts: number;
}

// Issues a single-use reset token + 6-digit code (both stored only as SHA-256
// hashes with 15-min TTL) and emails them via ZeptoMail.
const issuePasswordVerificationChallenge = async (user: any) => {
  const normalizedEmail = user.email.trim().toLowerCase();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const rawCode = crypto.randomInt(100000, 1000000).toString();

  const tokenHash = hashSecret(rawToken);
  const codeHash = hashSecret(rawCode);

  // If a prior code/token existed for this email, clean up the old token too
  const previousRaw = await getCache(resetCodeCacheKey(normalizedEmail));
  if (previousRaw) {
    try {
      const prev = JSON.parse(previousRaw) as StoredResetCodePayload;
      if (prev.tokenHash) await deleteCache(resetTokenCacheKey(prev.tokenHash));
    } catch {
      // ignore malformed legacy entry
    }
  }

  await setCache(resetTokenCacheKey(tokenHash), normalizedEmail, RESET_TTL_SECONDS);
  await setCache(
    resetCodeCacheKey(normalizedEmail),
    JSON.stringify({ codeHash, tokenHash, attempts: 0 } satisfies StoredResetCodePayload),
    RESET_TTL_SECONDS
  );

  const resetLink = `${CLIENT_URL}/reset-password?token=${rawToken}&email=${encodeURIComponent(normalizedEmail)}`;
  const isGoogleSetup = !user.password && Boolean(user.googleId);

  const emailResult = await sendPasswordResetEmail({
    to: normalizedEmail,
    name: user.displayName || normalizedEmail.split('@')[0],
    resetLink,
    code: rawCode,
    isGoogleSetup
  });

  if (!env.isProduction && !emailResult.sent) {
    console.log('\n======================================================');
    console.log(`PASSWORD VERIFICATION REQUEST FOR: ${normalizedEmail}`);
    console.log(`6-Digit Code: ${rawCode}`);
    console.log(`Reset Link:   ${resetLink}`);
    console.log('======================================================\n');
  }

  return {
    resetLink,
    rawCode,
    emailSent: emailResult.sent,
    isGoogleSetup
  };
};

// Issues a single-use email verification link + 6-digit code (24h TTL) and
// sends it via ZeptoMail.
const issueEmailVerificationChallenge = async (user: any) => {
  const normalizedEmail = user.email.trim().toLowerCase();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const rawCode = crypto.randomInt(100000, 1000000).toString();

  const tokenHash = hashSecret(rawToken);
  const codeHash = hashSecret(rawCode);

  const previousRaw = await getCache(verifyCodeCacheKey(normalizedEmail));
  if (previousRaw) {
    try {
      const prev = JSON.parse(previousRaw) as StoredResetCodePayload;
      if (prev.tokenHash) await deleteCache(verifyTokenCacheKey(prev.tokenHash));
    } catch {
      // ignore malformed legacy entry
    }
  }

  await setCache(verifyTokenCacheKey(tokenHash), normalizedEmail, VERIFY_TTL_SECONDS);
  await setCache(
    verifyCodeCacheKey(normalizedEmail),
    JSON.stringify({ codeHash, tokenHash, attempts: 0 } satisfies StoredResetCodePayload),
    VERIFY_TTL_SECONDS
  );

  const verifyLink = `${CLIENT_URL}/verify-email?token=${rawToken}&email=${encodeURIComponent(normalizedEmail)}`;

  const emailResult = await sendEmailVerificationEmail({
    to: normalizedEmail,
    name: user.displayName || normalizedEmail.split('@')[0],
    verifyLink,
    code: rawCode
  });

  if (!env.isProduction && !emailResult.sent) {
    console.log('\n======================================================');
    console.log(`EMAIL VERIFICATION FOR: ${normalizedEmail}`);
    console.log(`6-Digit Code: ${rawCode}`);
    console.log(`Verify Link:  ${verifyLink}`);
    console.log('======================================================\n');
  }

  return {
    verifyLink,
    rawCode,
    emailSent: emailResult.sent
  };
};

// Helper to normalize and validate optional phone numbers
const validatePhone = (raw: unknown): { valid: boolean; value: string; error?: string } => {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { valid: false, value: '', error: 'Invalid phone number format' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, value: '' };
  }
  if (trimmed.length > 20 || !/^[+]?[\d\s\-()]{7,20}$/.test(trimmed)) {
    return { valid: false, value: '', error: 'Please enter a valid phone number (7–20 digits, e.g. +2348012345678 or 08012345678)' };
  }
  const digitCount = trimmed.replace(/\D/g, '').length;
  if (digitCount < 7 || digitCount > 15) {
    return { valid: false, value: '', error: 'Phone number must contain between 7 and 15 digits' };
  }
  return { valid: true, value: trimmed };
};

const ALLOWED_SOCIAL_PLATFORMS = new Set([
  'Instagram',
  'TikTok',
  'X (Twitter)',
  'YouTube',
  'Facebook',
  'Twitch',
  'Snapchat',
  'LinkedIn',
  'Other'
]);

const validateSocialUrl = (raw: unknown): { valid: boolean; value: string; error?: string } => {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { valid: false, value: '', error: 'Invalid social media URL format.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: '' };
  if (trimmed.length > 250) {
    return { valid: false, value: '', error: 'Social media URL must be under 250 characters.' };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, value: '', error: 'Social media URL must start with https://' };
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
      return { valid: false, value: '', error: 'Please enter a valid social media profile URL (e.g. https://instagram.com/yourhandle).' };
    }
    return { valid: true, value: parsed.toString() };
  } catch {
    return { valid: false, value: '', error: 'Please enter a valid social media profile URL (e.g. https://instagram.com/yourhandle).' };
  }
};

const normalizeCreatorHandle = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^@+/, '').replace(/\s+/g, '').slice(0, 38);
  return cleaned ? `@${cleaned}` : '';
};

const serializeAuthUser = (user: any, hasPasswordOverride?: boolean, hasPinOverride?: boolean) => ({
  id: user._id,
  displayName: user.displayName,
  email: user.email,
  phone: user.phone || '',
  avatarUrl: user.avatarUrl,
  status: user.status || 'active',
  emailVerified: user.emailVerified !== false,
  isPremium: user.isPremium,
  isAdmin: Boolean(user.isAdmin || user.isSuperAdmin),
  isSuperAdmin: Boolean(user.isSuperAdmin),
  isCreator: Boolean(user.isCreator),
  creatorHandle: user.creatorHandle || '',
  creatorSocialPlatform: user.creatorSocialPlatform || '',
  creatorSocialUrl: user.creatorSocialUrl || '',
  creatorBio: user.creatorBio || '',
  balance: user.balance || 0,
  coins: user.coins || 0,
  paidCoins: user.paidCoins ?? 0,
  bonusCoins: user.bonusCoins ?? 0,
  salesCount: user.salesCount,
  lastLoginAt: user.lastLoginAt || user.lastActiveAt || user.createdAt,
  hasGoogle: Boolean(user.googleId),
  hasTransactionPin:
    hasPinOverride !== undefined
      ? hasPinOverride
      : Boolean(user.transactionPinSetAt || user.transactionPinHash),
  savedBankAccounts: Array.isArray(user.savedBankAccounts) ? user.savedBankAccounts : [],
  ...(hasPasswordOverride !== undefined
    ? { hasPassword: hasPasswordOverride }
    : (user.password !== undefined ? { hasPassword: Boolean(user.password) } : {}))
});

// Helper to enforce single-device login:
// 1. Rotates user.activeSessionId so every previously issued JWT is invalid immediately.
// 2. Notifies and disconnects any live Socket.IO sessions for this user on other devices.
// 3. Signs and sets the new single-session JWT cookie.
const sendTokenResponse = async (user: any, _statusCode: number, res: Response, req?: Request): Promise<string> => {
  const sessionId = crypto.randomBytes(16).toString('hex');
  user.activeSessionId = sessionId;
  await User.updateOne({ _id: user._id }, { $set: { activeSessionId: sessionId } });

  // Immediately kick any active Socket.IO connections belonging to older sessions
  const io = req?.app?.get('socketio');
  if (io && user._id) {
    emitForceLogout(io, String(user._id), {
      code: 'SESSION_REPLACED',
      message: 'You were signed out because your account was logged in on another device.'
    });
  }

  const token = jwt.sign({ id: user._id, email: user.email, sid: sessionId }, JWT_SECRET, {
    expiresIn: '30d'
  });

  const cookieOptions = {
    expires: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'lax' as const
  };

  res.cookie('token', token, cookieOptions);
  return token;
};

// 1. Standard Email & Password Registration
export const register = async (req: Request, res: Response) => {
  try {
    const { displayName, email, password } = req.body;
    if (!displayName || !email || !password) {
      return res.status(400).json({ success: false, message: 'Display name, email, and password are required' });
    }

    if (typeof displayName !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Invalid input format' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address' });
    }

    if (!isPasswordStrongEnough(password)) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters long' });
    }

    if (displayName.trim().length < 2 || displayName.trim().length > 32) {
      return res.status(400).json({ success: false, message: 'Display name must be between 2 and 32 characters' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const canonical = canonicalizeEmail(normalizedEmail);
    const clientIp = getClientIp(req);

    // Check if displayName (username) is unique
    const usernameTaken = await User.findOne({ displayName: displayName.trim() });
    if (usernameTaken) {
      return res.status(400).json({ success: false, message: 'Username (Display name) is already taken' });
    }

    // Check if email or canonical email alias already registered (blocks +tag / Gmail dot aliasing)
    const userExists = await User.findOne({
      $or: [
        { email: { $regex: `^${escapeRegex(normalizedEmail)}$`, $options: 'i' } },
        { canonicalEmail: canonical }
      ]
    }).select('+password');

    if (userExists) {
      if (!userExists.password && userExists.googleId) {
        return res.status(409).json({
          success: false,
          code: 'NEEDS_PASSWORD_SETUP',
          message: 'An account with this email already exists via Google Sign-In. Sign in with Google, or use "Set / Reset Password" to verify your email and add a password.'
        });
      }
      if (userExists.status === 'pending' || userExists.emailVerified === false) {
        return res.status(409).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          email: userExists.email,
          message: 'This email is already registered and awaiting verification. Check your inbox or request a new verification code.'
        });
      }
      return res.status(400).json({ success: false, message: 'Email address is already in use' });
    }

    // Prevent one user from creating multiple accounts from the same IP address
    const ipCheck = await checkSignupIpEligibility(clientIp);
    if (!ipCheck.allowed) {
      return res.status(429).json({
        success: false,
        code: 'IP_SIGNUP_LIMIT',
        message: ipCheck.message
      });
    }

    // Encrypt password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const isFirstUser = (await User.countDocuments()) === 0;
    const config = await getGlobalConfig();
    const deletedHash = canonical ? computeDeletedEmailHash(canonical) : '';
    const previouslyDeleted = deletedHash ? await User.exists({ deletedCanonicalHash: deletedHash }) : null;
    const effectiveSignupBonus = previouslyDeleted ? 0 : config.signupCoinGift;

    const user = await User.create({
      displayName: displayName.trim(),
      email: normalizedEmail,
      canonicalEmail: canonical,
      password: hashedPassword,
      status: isFirstUser ? 'active' : 'pending',
      emailVerified: isFirstUser,
      signupIp: clientIp || undefined,
      lastLoginIp: clientIp || undefined,
      lastLoginAt: new Date(),
      lastActiveAt: new Date(),
      avatarUrl: `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(displayName)}`,
      isAdmin: isFirstUser,
      isSuperAdmin: isFirstUser,
      isPremium: false,
      balance: 0,
      coins: effectiveSignupBonus,
      paidCoins: 0,
      bonusCoins: effectiveSignupBonus,
      salesCount: 0
    });

    if (effectiveSignupBonus > 0) {
      await WalletTransaction.create({
        user: user._id,
        type: 'signup_bonus',
        coinsChange: effectiveSignupBonus,
        amountMoney: 0,
        description: `Welcome bonus: ${effectiveSignupBonus} free hosting coins`,
        status: 'completed'
      });
    }

    // Standard email/password registrations must verify their email before accessing the platform
    if (!isFirstUser) {
      const challenge = await issueEmailVerificationChallenge(user);
      return res.status(201).json({
        success: true,
        requiresEmailVerification: true,
        email: normalizedEmail,
        emailDelivery: challenge.emailSent ? 'sent' : 'console',
        message: challenge.emailSent
          ? 'Account created! We sent a 6-digit verification code and link to your email. Please verify to activate your account.'
          : 'Account created! Enter the 6-digit verification code or link to activate your account.',
        ...(!env.isProduction && !challenge.emailSent
          ? { devVerifyUrl: challenge.verifyLink, devCode: challenge.rawCode }
          : {})
      });
    }

    const token = await sendTokenResponse(user, 201, res, req);

    return res.status(201).json({
      success: true,
      token,
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'register');
  }
};

// 1b. Dedicated Content Creator Registration (captures social handle, platform & URL for flyers)
export const registerCreator = async (req: Request, res: Response) => {
  try {
    const {
      displayName,
      email,
      password,
      phone,
      creatorHandle,
      creatorSocialPlatform,
      creatorSocialUrl,
      creatorBio
    } = req.body || {};

    if (!displayName || !email || !password) {
      return res.status(400).json({ success: false, message: 'Display name, email, and password are required.' });
    }
    if (typeof displayName !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Invalid input format.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
    }
    if (!isPasswordStrongEnough(password)) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters long.' });
    }
    if (displayName.trim().length < 2 || displayName.trim().length > 32) {
      return res.status(400).json({ success: false, message: 'Display name must be between 2 and 32 characters.' });
    }

    const phoneCheck = validatePhone(phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ success: false, message: phoneCheck.error });
    }

    const normalizedHandle = normalizeCreatorHandle(creatorHandle);
    if (!normalizedHandle || normalizedHandle.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Please provide your social media handle / username (e.g. @yourhandle) so it can appear on your promo flyers.'
      });
    }

    const cleanPlatform = typeof creatorSocialPlatform === 'string' && ALLOWED_SOCIAL_PLATFORMS.has(creatorSocialPlatform.trim())
      ? creatorSocialPlatform.trim()
      : '';
    if (!cleanPlatform) {
      return res.status(400).json({
        success: false,
        message: 'Please select your primary social media platform (Instagram, TikTok, YouTube, X, Facebook, etc.).'
      });
    }

    const urlCheck = validateSocialUrl(creatorSocialUrl);
    if (!urlCheck.valid || !urlCheck.value) {
      return res.status(400).json({
        success: false,
        message: urlCheck.error || 'Please provide your social media profile link (URL) for your promo flyers.'
      });
    }

    const cleanBio = typeof creatorBio === 'string' ? creatorBio.trim().slice(0, 180) : '';

    const normalizedEmail = email.trim().toLowerCase();
    const canonical = canonicalizeEmail(normalizedEmail);
    const clientIp = getClientIp(req);

    const usernameTaken = await User.findOne({ displayName: displayName.trim() });
    if (usernameTaken) {
      return res.status(400).json({ success: false, message: 'Display name is already taken. Please choose another.' });
    }

    const userExists = await User.findOne({
      $or: [
        { email: { $regex: `^${escapeRegex(normalizedEmail)}$`, $options: 'i' } },
        { canonicalEmail: canonical }
      ]
    }).select('+password');

    if (userExists) {
      if (!userExists.password && userExists.googleId) {
        return res.status(409).json({
          success: false,
          code: 'NEEDS_PASSWORD_SETUP',
          message: 'An account with this email already exists via Google Sign-In. Please sign in and contact support to enable Creator access.'
        });
      }
      if (userExists.status === 'pending' || userExists.emailVerified === false) {
        return res.status(409).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          email: userExists.email,
          message: 'This email is already registered and awaiting verification. Check your inbox for your 6-digit code.'
        });
      }
      return res.status(400).json({ success: false, message: 'Email address is already in use.' });
    }

    const ipCheck = await checkSignupIpEligibility(clientIp);
    if (!ipCheck.allowed) {
      return res.status(429).json({
        success: false,
        code: 'IP_SIGNUP_LIMIT',
        message: ipCheck.message
      });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const isFirstUser = (await User.countDocuments()) === 0;
    const config = await getGlobalConfig();
    const deletedHash = canonical ? computeDeletedEmailHash(canonical) : '';
    const previouslyDeleted = deletedHash ? await User.exists({ deletedCanonicalHash: deletedHash }) : null;
    const effectiveSignupBonus = previouslyDeleted ? 0 : config.signupCoinGift;

    const user = await User.create({
      displayName: displayName.trim(),
      email: normalizedEmail,
      canonicalEmail: canonical,
      phone: phoneCheck.value || undefined,
      password: hashedPassword,
      status: isFirstUser ? 'active' : 'pending',
      emailVerified: isFirstUser,
      signupIp: clientIp || undefined,
      lastLoginIp: clientIp || undefined,
      lastLoginAt: new Date(),
      lastActiveAt: new Date(),
      avatarUrl: `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(displayName)}`,
      isAdmin: isFirstUser,
      isSuperAdmin: isFirstUser,
      isCreator: true,
      creatorHandle: normalizedHandle,
      creatorSocialPlatform: cleanPlatform,
      creatorSocialUrl: urlCheck.value,
      creatorBio: cleanBio || undefined,
      isPremium: false,
      balance: 0,
      coins: effectiveSignupBonus,
      paidCoins: 0,
      bonusCoins: effectiveSignupBonus,
      salesCount: 0
    });

    if (effectiveSignupBonus > 0) {
      await WalletTransaction.create({
        user: user._id,
        type: 'signup_bonus',
        coinsChange: effectiveSignupBonus,
        amountMoney: 0,
        description: `Creator welcome bonus: ${effectiveSignupBonus} free hosting coins`,
        status: 'completed'
      });
    }

    if (!isFirstUser) {
      const challenge = await issueEmailVerificationChallenge(user);
      return res.status(201).json({
        success: true,
        requiresEmailVerification: true,
        isCreator: true,
        email: normalizedEmail,
        emailDelivery: challenge.emailSent ? 'sent' : 'console',
        message: challenge.emailSent
          ? 'Creator account created! Check your email for the 6-digit verification code to activate your Creator Desk.'
          : 'Creator account created! Enter the 6-digit verification code to activate your Creator Desk.',
        ...(!env.isProduction && !challenge.emailSent
          ? { devVerifyUrl: challenge.verifyLink, devCode: challenge.rawCode }
          : {})
      });
    }

    const token = await sendTokenResponse(user, 201, res, req);

    return res.status(201).json({
      success: true,
      token,
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'registerCreator');
  }
};

// 2. Standard User Login (Checks email + password)
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const user = await findUserByEmailCaseInsensitive(email, true);
    if (!user || user.status === 'deleted') {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Account exists via Google Sign-In but has no password yet — guide user
    // to either continue with Google OR verify email via code/link to set one.
    if (!user.password) {
      return res.status(401).json({
        success: false,
        code: 'NEEDS_PASSWORD_SETUP',
        message: 'This email is registered with Google and has no password yet. Continue with Google, or click "Set / Reset Password" to verify your email and create a password.'
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_SUSPENDED',
        message: formatSuspendedNotice(user.suspensionReason)
      });
    }

    if (user.status === 'pending' || user.emailVerified === false) {
      return res.status(403).json({
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        email: user.email,
        message: 'Please verify your email address before signing in. Check your inbox or request a new code.'
      });
    }

    // Self-heal legacy mixed-case email & record login IP / activity
    const normalizedEmail = email.trim().toLowerCase();
    const clientIp = getClientIp(req);
    user.email = normalizedEmail;
    if (!user.canonicalEmail) user.canonicalEmail = canonicalizeEmail(normalizedEmail);
    if (clientIp) user.lastLoginIp = clientIp;
    user.lastLoginAt = new Date();
    user.lastActiveAt = new Date();
    await user.save();

    const token = await sendTokenResponse(user, 200, res, req);

    return res.status(200).json({
      success: true,
      token,
      user: serializeAuthUser(user, true)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'login');
  }
};

// 2b. Verify Email via clickable link token OR 6-digit code
export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const { token, email, code } = req.body || {};

    let verifiedEmail: string | null = null;
    let tokenHashToClear: string | null = null;

    if (token && typeof token === 'string' && token.trim()) {
      const tokenHash = hashSecret(token.trim());
      const cachedEmail = await getCache(verifyTokenCacheKey(tokenHash));
      if (!cachedEmail) {
        return res.status(400).json({
          success: false,
          message: 'This verification link is invalid or has expired. Please request a new one.'
        });
      }
      verifiedEmail = cachedEmail;
      tokenHashToClear = tokenHash;
    } else if (email && code && typeof email === 'string' && typeof code === 'string') {
      const normalizedEmail = email.trim().toLowerCase();
      const cleanedCode = code.trim().replace(/\s+/g, '');
      const rawStored = await getCache(verifyCodeCacheKey(normalizedEmail));
      if (!rawStored) {
        return res.status(400).json({
          success: false,
          message: 'Verification code is invalid or has expired. Please request a new one.'
        });
      }

      let stored: StoredResetCodePayload;
      try {
        stored = JSON.parse(rawStored) as StoredResetCodePayload;
      } catch {
        return res.status(400).json({ success: false, message: 'Verification session expired. Request a new code.' });
      }

      if (stored.attempts >= MAX_CODE_ATTEMPTS) {
        await deleteCache(verifyCodeCacheKey(normalizedEmail));
        if (stored.tokenHash) await deleteCache(verifyTokenCacheKey(stored.tokenHash));
        return res.status(429).json({
          success: false,
          message: 'Too many failed verification attempts. Please request a new verification code.'
        });
      }

      const providedHash = hashSecret(cleanedCode);
      if (!timingSafeEqualHex(providedHash, stored.codeHash)) {
        stored.attempts += 1;
        await setCache(verifyCodeCacheKey(normalizedEmail), JSON.stringify(stored), VERIFY_TTL_SECONDS);
        return res.status(400).json({
          success: false,
          message: `Invalid verification code. ${Math.max(0, MAX_CODE_ATTEMPTS - stored.attempts)} attempt(s) remaining.`
        });
      }

      verifiedEmail = normalizedEmail;
      tokenHashToClear = stored.tokenHash || null;
    } else {
      return res.status(400).json({
        success: false,
        message: 'Provide either a verification link token or your email and 6-digit code.'
      });
    }

    const user = await findUserByEmailCaseInsensitive(verifiedEmail, true);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }
    if (user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_SUSPENDED',
        message: formatSuspendedNotice(user.suspensionReason)
      });
    }

    const clientIp = getClientIp(req);
    const wasPendingVerification = user.status === 'pending' || user.emailVerified === false;
    user.emailVerified = true;
    user.status = 'active';
    if (clientIp) user.lastLoginIp = clientIp;
    user.lastLoginAt = new Date();
    user.lastActiveAt = new Date();
    await user.save();

    if (wasPendingVerification && user.email) {
      getGlobalConfig()
        .then((cfg) =>
          sendWelcomeEmail({
            to: user.email,
            name: user.displayName,
            bonusCoins: Number(user.bonusCoins || 0),
            dailyWinnerCoins: cfg.dailyChallengeWinnerCoins ?? 2
          })
        )
        .catch(() => {});
    }

    // Burn single-use verification tokens
    await deleteCache(verifyCodeCacheKey(verifiedEmail));
    if (tokenHashToClear) {
      await deleteCache(verifyTokenCacheKey(tokenHashToClear));
    }

    const authToken = await sendTokenResponse(user, 200, res, req);

    return res.status(200).json({
      success: true,
      message: 'Email verified! Your Quiz Hopper account is now active.',
      token: authToken,
      user: serializeAuthUser(user, Boolean(user.password))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'verifyEmail');
  }
};

// 2c. Resend Email Verification Code & Link
export const resendVerificationEmail = async (req: Request, res: Response) => {
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await findUserByEmailCaseInsensitive(normalizedEmail);

    let devPreview: Record<string, string> = {};
    if (user && (user.status === 'pending' || user.emailVerified === false)) {
      const challenge = await issueEmailVerificationChallenge(user);
      if (!env.isProduction && !challenge.emailSent) {
        devPreview = { devVerifyUrl: challenge.verifyLink, devCode: challenge.rawCode };
      }
    }

    return res.status(200).json({
      success: true,
      message: 'If an unverified account exists for this email, a fresh verification code and link have been sent.',
      ...devPreview
    });
  } catch (error: any) {
    return sendServerError(res, error, 'resendVerificationEmail');
  }
};

// 3. Isolated Admin Login Gate
export const adminLogin = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() }).select('+password');
    if (!user || !user.password) {
      return res.status(401).json({ success: false, message: 'Invalid administrator credentials' });
    }

    if (!user.isAdmin && !user.isSuperAdmin) {
      return res.status(403).json({ success: false, message: 'Access Denied: Invalid administrator credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid administrator credentials' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_SUSPENDED',
        message: formatSuspendedNotice(user.suspensionReason)
      });
    }

    const token = await sendTokenResponse(user, 200, res, req);

    return res.status(200).json({
      success: true,
      token,
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminLogin');
  }
};

// 4. Update Profile (DisplayName/Username + Phone number)
export const updateProfile = async (req: AuthRequest, res: Response) => {
  try {
    const { displayName, phone, creatorHandle } = req.body;
    const userId = req.userId;

    const updateFields: Record<string, any> = {};

    if (displayName !== undefined) {
      if (typeof displayName !== 'string' || !displayName.trim()) {
        return res.status(400).json({ success: false, message: 'Display name cannot be empty' });
      }

      const trimmedName = displayName.trim();

      if (trimmedName.length < 2 || trimmedName.length > 32) {
        return res.status(400).json({ success: false, message: 'Display name must be between 2 and 32 characters' });
      }

      // Check if the username is already taken by another user
      const usernameTaken = await User.findOne({ 
        displayName: trimmedName,
        _id: { $ne: userId }
      });

      if (usernameTaken) {
        return res.status(400).json({ success: false, message: 'Username is already taken' });
      }

      updateFields.displayName = trimmedName;
      updateFields.avatarUrl = `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(trimmedName)}`;
    }

    if (phone !== undefined) {
      const phoneCheck = validatePhone(phone);
      if (!phoneCheck.valid) {
        return res.status(400).json({ success: false, message: phoneCheck.error });
      }
      updateFields.phone = phoneCheck.value;
    }

    if (creatorHandle !== undefined) {
      if (typeof creatorHandle !== 'string') {
        return res.status(400).json({ success: false, message: 'Creator handle must be text' });
      }
      const cleanedHandle = creatorHandle.trim().replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32);
      updateFields.creatorHandle = cleanedHandle ? `@${cleanedHandle}` : '';
    }

    if (req.body.creatorSocialPlatform !== undefined) {
      const rawPlat = typeof req.body.creatorSocialPlatform === 'string' ? req.body.creatorSocialPlatform.trim() : '';
      if (rawPlat && !ALLOWED_SOCIAL_PLATFORMS.has(rawPlat)) {
        return res.status(400).json({ success: false, message: 'Unsupported social media platform selected' });
      }
      updateFields.creatorSocialPlatform = rawPlat;
    }

    if (req.body.creatorSocialUrl !== undefined) {
      const urlCheck = validateSocialUrl(req.body.creatorSocialUrl);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, message: urlCheck.error });
      }
      updateFields.creatorSocialUrl = urlCheck.value;
    }

    if (req.body.creatorBio !== undefined) {
      updateFields.creatorBio = typeof req.body.creatorBio === 'string' ? req.body.creatorBio.trim().slice(0, 180) : '';
    }

    if (Object.keys(updateFields).length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    const user = await User.findByIdAndUpdate(
      userId, 
      updateFields, 
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'updateProfile');
  }
};

// 5. Change Password (Inside Profile)
export const changePassword = async (req: AuthRequest, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.userId;

    if (!currentPassword || !newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'Current password and new password are required' });
    }

    const user = await User.findById(userId).select('+password');
    if (!user || !user.password) {
      return res.status(404).json({ success: false, message: 'User not found or password not set' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Incorrect current password' });
    }

    if (!isPasswordStrongEnough(newPassword)) {
      return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long' });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    user.passwordChangedAt = new Date();
    await user.save();

    // Re-issue fresh token for this device so the user stays signed in while
    // every previously issued JWT on other devices is invalidated immediately.
    const freshToken = await sendTokenResponse(user, 200, res, req);
    sendPasswordChangedEmail({ to: user.email, name: user.displayName }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully',
      token: freshToken
    });
  } catch (error: any) {
    return sendServerError(res, error, 'changePassword');
  }
};

// 5b. Request verification code for a logged-in Google user to set their password
export const requestSetPasswordCode = async (req: AuthRequest, res: Response) => {
  try {
    const user = await User.findById(req.userId).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    if (user.password) {
      return res.status(400).json({ success: false, message: 'Your account already has a password. Use Change Password instead.' });
    }

    const issued = await issuePasswordVerificationChallenge(user);

    return res.status(200).json({
      success: true,
      emailSent: issued.emailSent,
      message: issued.emailSent
        ? `A 6-digit verification code has been sent to ${user.email}.`
        : 'Verification code generated (email delivery is not configured yet in this environment).',
      ...(!env.isProduction && !issued.emailSent ? { devCode: issued.rawCode } : {})
    });
  } catch (error: any) {
    return sendServerError(res, error, 'requestSetPasswordCode');
  }
};

// 5c. Verify code and set initial password for a logged-in Google user (keeps Google Sign-In working!)
export const setPasswordWithCode = async (req: AuthRequest, res: Response) => {
  try {
    const { code, newPassword } = req.body || {};
    if (!code || !newPassword || typeof code !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'Verification code and new password are required' });
    }
    if (!isPasswordStrongEnough(newPassword)) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters long' });
    }

    const user = await User.findById(req.userId).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const normalizedEmail = user.email.trim().toLowerCase();
    const storedRaw = await getCache(resetCodeCacheKey(normalizedEmail));
    if (!storedRaw) {
      return res.status(400).json({ success: false, message: 'Verification code expired or not requested. Please request a new code.' });
    }

    let payload: StoredResetCodePayload;
    try {
      payload = JSON.parse(storedRaw);
    } catch {
      await deleteCache(resetCodeCacheKey(normalizedEmail));
      return res.status(400).json({ success: false, message: 'Invalid verification state. Please request a new code.' });
    }

    if (payload.attempts >= MAX_CODE_ATTEMPTS) {
      await deleteCache(resetCodeCacheKey(normalizedEmail));
      if (payload.tokenHash) await deleteCache(resetTokenCacheKey(payload.tokenHash));
      return res.status(429).json({ success: false, message: 'Too many invalid attempts. Please request a new verification code.' });
    }

    const providedHash = hashSecret(code.trim());
    if (!timingSafeEqualHex(providedHash, payload.codeHash)) {
      payload.attempts += 1;
      await setCache(resetCodeCacheKey(normalizedEmail), JSON.stringify(payload), RESET_TTL_SECONDS);
      return res.status(400).json({ success: false, message: 'Invalid verification code. Please check your email and try again.' });
    }

    // Single-use: revoke both code and link token immediately
    await deleteCache(resetCodeCacheKey(normalizedEmail));
    if (payload.tokenHash) await deleteCache(resetTokenCacheKey(payload.tokenHash));

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    user.passwordChangedAt = new Date();
    user.email = normalizedEmail;
    await user.save();

    const freshToken = await sendTokenResponse(user, 200, res, req);
    sendPasswordChangedEmail({ to: normalizedEmail, name: user.displayName }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Password set successfully! You can now sign in with either Google or Email & Password.',
      token: freshToken,
      user: serializeAuthUser(user, true)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'setPasswordWithCode');
  }
};

// 6. Forgot / Set Password (Sends real ZeptoMail verification link + 6-digit code)
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, message: 'Email address is required' });
    }

    // Generic response regardless of outcome — do not reveal whether an
    // account exists for this email (prevents user enumeration).
    const genericResponse = {
      success: true,
      emailConfigured: isEmailConfigured(),
      message: 'If an account exists for this email address, a verification code and reset link have been sent to your inbox.'
    };

    const user = await findUserByEmailCaseInsensitive(email, true);
    if (!user) {
      return res.status(200).json(genericResponse);
    }

    const issued = await issuePasswordVerificationChallenge(user);

    // Never expose the reset link/code in production OR once ZeptoMail is live.
    if (!env.isProduction && !issued.emailSent) {
      return res.status(200).json({
        ...genericResponse,
        devResetLink: issued.resetLink,
        devCode: issued.rawCode
      });
    }

    return res.status(200).json(genericResponse);
  } catch (error: any) {
    return sendServerError(res, error, 'forgotPassword');
  }
};

// 7. Reset / Set Password (Supports either link `token` OR `email` + 6-digit `code`)
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, email, code, newPassword } = req.body || {};

    if (!newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'New password is required' });
    }

    if (!isPasswordStrongEnough(newPassword)) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters long' });
    }

    let verifiedEmail: string | null = null;

    if (token && typeof token === 'string') {
      const tokenHash = hashSecret(token.trim());
      const cachedEmail = await getCache(resetTokenCacheKey(tokenHash));
      if (!cachedEmail) {
        return res.status(400).json({ success: false, message: 'Invalid or expired password reset link' });
      }
      // Single-use: delete both token and companion code immediately
      await deleteCache(resetTokenCacheKey(tokenHash));
      await deleteCache(resetCodeCacheKey(cachedEmail));
      verifiedEmail = cachedEmail;
    } else if (email && code && typeof email === 'string' && typeof code === 'string') {
      const normalizedEmail = email.trim().toLowerCase();
      const storedRaw = await getCache(resetCodeCacheKey(normalizedEmail));
      if (!storedRaw) {
        return res.status(400).json({ success: false, message: 'Invalid or expired verification code' });
      }

      let payload: StoredResetCodePayload;
      try {
        payload = JSON.parse(storedRaw);
      } catch {
        await deleteCache(resetCodeCacheKey(normalizedEmail));
        return res.status(400).json({ success: false, message: 'Invalid or expired verification code' });
      }

      if (payload.attempts >= MAX_CODE_ATTEMPTS) {
        await deleteCache(resetCodeCacheKey(normalizedEmail));
        if (payload.tokenHash) await deleteCache(resetTokenCacheKey(payload.tokenHash));
        return res.status(429).json({ success: false, message: 'Too many invalid attempts. Please request a new reset code.' });
      }

      const providedHash = hashSecret(code.trim());
      if (!timingSafeEqualHex(providedHash, payload.codeHash)) {
        payload.attempts += 1;
        await setCache(resetCodeCacheKey(normalizedEmail), JSON.stringify(payload), RESET_TTL_SECONDS);
        return res.status(400).json({ success: false, message: 'Invalid verification code. Please check your email and try again.' });
      }

      // Single-use: revoke both code and link token immediately
      await deleteCache(resetCodeCacheKey(normalizedEmail));
      if (payload.tokenHash) await deleteCache(resetTokenCacheKey(payload.tokenHash));
      verifiedEmail = normalizedEmail;
    } else {
      return res.status(400).json({ success: false, message: 'Provide either a reset link token or your email and 6-digit verification code' });
    }

    const user = await findUserByEmailCaseInsensitive(verifiedEmail, true);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    user.passwordChangedAt = new Date();
    user.email = verifiedEmail;
    await user.save();

    sendPasswordChangedEmail({ to: verifiedEmail, name: user.displayName }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: user.googleId
        ? 'Password updated! You can now sign in with Email & Password or continue using Google.'
        : 'Password reset successfully. You can now log in with your new password.'
    });
  } catch (error: any) {
    return sendServerError(res, error, 'resetPassword');
  }
};

// Google OAuth Success Redirect Handler
export const googleSuccess = async (req: Request, res: Response) => {
  if (!req.user) {
    return res.redirect(`${CLIENT_URL}/login?error=auth_failed`);
  }
  const token = await sendTokenResponse(req.user, 200, res, req);
  res.redirect(`${CLIENT_URL}/auth/callback?token=${token}`);
};

// Developer Bypass Login Route (Mock Login) — disabled outside development,
// since it authenticates as any email with no password check.
export const devLogin = async (req: Request, res: Response) => {
  if (env.isProduction) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }

  try {
    const { email, displayName } = req.body;
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, message: 'Email is required for mock login' });
    }

    const normalizedEmail = email.trim().toLowerCase();

    let user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      const isFirst = (await User.countDocuments()) === 0;
      const config = await getGlobalConfig();
      user = await User.create({
        displayName: displayName || normalizedEmail.split('@')[0],
        email: normalizedEmail,
        avatarUrl: `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(email)}`,
        isPremium: false,
        isAdmin: isFirst,
        isSuperAdmin: isFirst,
        balance: 0,
        coins: config.signupCoinGift,
      paidCoins: 0,
      bonusCoins: config.signupCoinGift,
        salesCount: 0
      });

      if (config.signupCoinGift > 0) {
        await WalletTransaction.create({
          user: user._id,
          type: 'signup_bonus',
          coinsChange: config.signupCoinGift,
          amountMoney: 0,
          description: `Welcome bonus: ${config.signupCoinGift} free hosting coins`,
          status: 'completed'
        });
      }
    }

    if (user) {
      if (user.status === 'suspended') {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          message: formatSuspendedNotice(user.suspensionReason)
        });
      }
      user.lastLoginAt = new Date();
      user.lastActiveAt = new Date();
      await user.save();
    }

    const token = await sendTokenResponse(user, 200, res, req);
    return res.status(200).json({
      success: true,
      token,
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'devLogin');
  }
};

// Register Web Push subscription
export const subscribePush = async (req: AuthRequest, res: Response) => {
  try {
    const { subscription, preferences } = req.body;
    if (!subscription || !subscription.endpoint || !subscription.keys?.auth || !subscription.keys?.p256dh) {
      return res.status(400).json({ success: false, message: 'Valid push subscription payload is required' });
    }
    const result = await registerSubscription(req.userId!, subscription, preferences);
    return res.status(200).json({
      ...result,
      message: 'Push notifications enabled on this device!'
    });
  } catch (error: any) {
    return sendServerError(res, error, 'subscribePush');
  }
};

// Get current user's Web Push subscription status & preferences
export const getPushNotificationStatus = async (req: AuthRequest, res: Response) => {
  try {
    const status = await getPushStatus(req.userId!);
    return res.status(200).json({ success: true, ...status });
  } catch (error: any) {
    return sendServerError(res, error, 'getPushNotificationStatus');
  }
};

// Update user's push notification category preferences (Daily Challenge / Jackpot Alerts / Announcements)
export const updatePushNotificationPreferences = async (req: AuthRequest, res: Response) => {
  try {
    const { dailyChallenge, jackpotAlerts, announcements } = req.body || {};
    const status = await updatePushPreferences(req.userId!, {
      dailyChallenge,
      jackpotAlerts,
      announcements
    });
    return res.status(200).json({
      success: true,
      message: 'Notification preferences updated.',
      ...status
    });
  } catch (error: any) {
    return sendServerError(res, error, 'updatePushNotificationPreferences');
  }
};

// Unsubscribe current device (or all devices) from Web Push
export const unsubscribePush = async (req: AuthRequest, res: Response) => {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : undefined;
    const result = await unregisterSubscription(req.userId!, endpoint);
    return res.status(200).json({
      ...result,
      message: 'Push notifications disabled for this device.'
    });
  } catch (error: any) {
    return sendServerError(res, error, 'unsubscribePush');
  }
};

// Send an immediate test push notification to the user's subscribed device(s)
export const sendTestPush = async (req: AuthRequest, res: Response) => {
  try {
    if (!isPushConfigured()) {
      return res.status(503).json({
        success: false,
        message: 'Web Push VAPID keys are not configured on the server yet.'
      });
    }
    const status = await getPushStatus(req.userId!);
    if (!status.subscribed) {
      return res.status(400).json({
        success: false,
        message: 'Enable notifications on this device first before sending a test alert.'
      });
    }

    const result = await sendPushNotification(req.userId!, {
      title: '🔔 Quiz Hopper Alerts Active!',
      body: 'You’re all set for 6 PM Daily Challenge streak reminders & reserved Jackpot kickoff alerts.',
      url: '/solo',
      tag: 'quizhopper-test',
      renotify: true
    });

    if (result.sent === 0) {
      return res.status(400).json({
        success: false,
        message: 'No active device subscription received the test push. Try disabling and re-enabling alerts.'
      });
    }

    return res.status(200).json({
      success: true,
      message: `Test push sent to ${result.sent} device${result.sent === 1 ? '' : 's'}!`,
      ...result
    });
  } catch (error: any) {
    return sendServerError(res, error, 'sendTestPush');
  }
};

// Get current logged-in user profile
export const getMe = async (req: AuthRequest, res: Response) => {
  try {
    const user = await User.findById(req.userId).select('+password +transactionPinHash');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.status(200).json({
      success: true,
      user: serializeAuthUser(user, Boolean(user.password), Boolean(user.transactionPinHash))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getMe');
  }
};

// Get public VAPID key dynamically
export const getVapidKey = (req: Request, res: Response) => {
  return res.status(200).json({
    success: true,
    publicKey: env.VAPID_PUBLIC_KEY
  });
};

// Log out, rotate server session ID (revoking the JWT), and clear cookies
export const logout = async (req: AuthRequest, res: Response) => {
  if (req.userId) {
    await User.updateOne(
      { _id: req.userId },
      { $set: { activeSessionId: crypto.randomBytes(16).toString('hex') } }
    ).catch(() => {});
  }
  res.cookie('token', 'none', {
    expires: new Date(Date.now() + 10 * 1000),
    httpOnly: true
  });
  return res.status(200).json({ success: true, message: 'Logged out successfully' });
};

// Purchase hosting coins using wallet balance
export const buyCoins = async (req: AuthRequest, res: Response) => {
  const { amount } = req.body;
  if (!amount || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount) || amount > 100000) {
    return res.status(400).json({ success: false, message: 'Invalid coins amount requested' });
  }

  try {
    const config = await getGlobalConfig();
    const totalCost = amount * config.coinPrice;

    // Atomic conditional deduction — see purchaseQuiz for why a plain
    // read-check-then-save() is unsafe under concurrent requests.
    const user = await User.findOneAndUpdate(
      { _id: req.userId, balance: { $gte: totalCost } },
      { $inc: { balance: -totalCost, coins: amount, paidCoins: amount } },
      { new: true }
    );

    if (!user) {
      const existing = await User.findById(req.userId).select('balance');
      if (!existing) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. You need ₦ ${totalCost.toLocaleString()} to purchase ${amount} coins. Current balance: ₦ ${existing.balance.toLocaleString()}`
      });
    }

    const balanceAfter = user.balance;
    const balanceBefore = balanceAfter + totalCost;

    // Log Wallet Transaction with before/after Naira snapshot
    const txn = await WalletTransaction.create({
      user: user._id,
      type: 'buy_coins',
      amountMoney: -totalCost,
      coinsChange: amount,
      balanceBefore,
      balanceAfter,
      description: `Purchased ${amount} Hosting Coins (₦ ${totalCost.toLocaleString()})`,
      status: 'completed'
    });
    emitAdminTransaction(req.app.get('socketio'), txn);
    emitWalletUpdate(req.app.get('socketio'), String(user._id), {
      coins: user.coins,
      paidCoins: user.paidCoins,
      bonusCoins: user.bonusCoins,
      balance: user.balance
    });

    return res.status(200).json({
      success: true,
      message: `Successfully purchased ${amount} game hosting coins!`,
      user: serializeAuthUser(user)
    });
  } catch (error: any) {
    return sendServerError(res, error, 'buyCoins');
  }
};

const deleteCodeCacheKey = (userId: string) => `acctdel:code:${userId}`;

// Checks treasury, escrow, role, and active-room invariants before allowing self-serve account deletion.
const checkAccountDeletionEligibility = async (user: any): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> => {
  if (!user || user.status === 'deleted') {
    return { ok: false, status: 404, code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.' };
  }
  if (user.isAdmin || user.isSuperAdmin) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_DELETE_BLOCKED',
      message: 'Admin accounts cannot be self-deleted. Ask a Super Admin to demote the account first.'
    };
  }
  if (user.status === 'suspended') {
    return {
      ok: false,
      status: 403,
      code: 'SUSPENDED_DELETE_BLOCKED',
      message: `Suspended accounts cannot be self-deleted. Please contact ${SUPPORT_CONTACT_EMAIL} for assistance.`
    };
  }

  if (Number(user.balance || 0) > 0.009) {
    return {
      ok: false,
      status: 400,
      code: 'BALANCE_NOT_EMPTY',
      message: `You still have ₦${Number(user.balance).toLocaleString('en-NG', { minimumFractionDigits: 2 })} in your wallet. Please clear or withdraw your balance (or contact ${SUPPORT_CONTACT_EMAIL}) before deleting your account.`
    };
  }

  const WithdrawalModel = mongoose.models.Withdrawal;
  if (WithdrawalModel) {
    const pendingWd = await WithdrawalModel.exists({
      user: user._id,
      status: { $in: ['pending_approval', 'processing'] }
    });
    if (pendingWd) {
      return {
        ok: false,
        status: 400,
        code: 'PENDING_WITHDRAWAL',
        message: 'You have a pending or processing bank withdrawal. Please wait until it settles before deleting your account.'
      };
    }
  }

  const activeHostedRoom = await GameSession.exists({
    host: user._id,
    state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
  });
  if (activeHostedRoom) {
    return {
      ok: false,
      status: 400,
      code: 'ACTIVE_HOST_ROOM',
      message: 'You currently have an open or active hosted quiz room. Please close or finish that room before deleting your account.'
    };
  }

  const activePaidEntries = await JackpotEntry.find({
    user: user._id,
    status: 'paid'
  })
    .select('gameSession')
    .lean();

  if (activePaidEntries.length > 0) {
    const sessionIds = activePaidEntries.map((entry) => entry.gameSession);
    const liveJackpotWithSeat = await GameSession.exists({
      _id: { $in: sessionIds },
      state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
    });
    if (liveJackpotWithSeat) {
      return {
        ok: false,
        status: 400,
        code: 'ACTIVE_JACKPOT_ENTRY',
        message: 'You hold a reserved seat in an upcoming or live prize room. Wait for that event to finish (or cancel/refund) before deleting your account.'
      };
    }
  }

  return { ok: true };
};

// Request 6-digit email verification code before deleting a passwordless (Google Sign-In) account
export const requestDeleteAccountCode = async (req: AuthRequest, res: Response) => {
  try {
    const user = await User.findById(req.userId).select('+password');
    const eligibility = await checkAccountDeletionEligibility(user);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        success: false,
        code: eligibility.code,
        message: eligibility.message
      });
    }
    if (!user) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }
    if (user.password) {
      return res.status(400).json({
        success: false,
        message: 'Confirm account deletion using your current account password.'
      });
    }

    const rawCode = crypto.randomInt(100000, 1000000).toString();
    const codeHash = hashSecret(rawCode);
    await setCache(
      deleteCodeCacheKey(String(user._id)),
      JSON.stringify({ codeHash, attempts: 0 }),
      RESET_TTL_SECONDS
    );

    const emailResult = await sendAccountDeletionCodeEmail({
      to: user.email,
      name: user.displayName || 'Player',
      code: rawCode
    });

    if (!env.isProduction && !emailResult.sent) {
      console.log('\n======================================================');
      console.log(`ACCOUNT DELETION OTP FOR: ${user.email}`);
      console.log(`6-Digit Code: ${rawCode}`);
      console.log('======================================================\n');
    }

    return res.status(200).json({
      success: true,
      emailSent: emailResult.sent,
      message: emailResult.sent
        ? `A 6-digit deletion confirmation code was sent to ${user.email}.`
        : 'Verification code generated (email delivery is not configured in this environment).',
      ...(!env.isProduction && !emailResult.sent ? { devCode: rawCode } : {})
    });
  } catch (error: any) {
    return sendServerError(res, error, 'requestDeleteAccountCode');
  }
};

// Self-serve account deletion with strong re-auth, treasury/escrow checks, PII erasure, and session revocation
export const deleteAccount = async (req: AuthRequest, res: Response) => {
  try {
    const {
      currentPassword,
      verificationCode,
      confirmText,
      forfeitCoinsAcknowledged
    } = req.body || {};

    if (typeof confirmText !== 'string' || confirmText.trim() !== 'DELETE') {
      return res.status(400).json({
        success: false,
        message: 'Type DELETE in all caps to confirm permanent account deletion.'
      });
    }

    const user = await User.findById(req.userId).select('+password');
    const eligibility = await checkAccountDeletionEligibility(user);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        success: false,
        code: eligibility.code,
        message: eligibility.message
      });
    }
    if (!user) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }

    if (Number(user.coins || 0) > 0 && forfeitCoinsAcknowledged !== true) {
      return res.status(400).json({
        success: false,
        code: 'COINS_FORFEIT_REQUIRED',
        message: `Please confirm that you understand your remaining ${user.coins} coins will be permanently forfeited.`
      });
    }

    // Strict re-authentication before destructive action
    if (user.password) {
      if (!currentPassword || typeof currentPassword !== 'string') {
        return res.status(400).json({ success: false, message: 'Current password is required to delete your account.' });
      }
      const isMatch = await bcrypt.compare(currentPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({ success: false, message: 'Incorrect current password.' });
      }
    } else {
      if (!verificationCode || typeof verificationCode !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'A 6-digit email verification code is required to delete a Google-linked account.'
        });
      }
      const key = deleteCodeCacheKey(String(user._id));
      const storedRaw = await getCache(key);
      if (!storedRaw) {
        return res.status(400).json({
          success: false,
          message: 'Verification code expired or not requested. Please request a new code.'
        });
      }
      let stored: { codeHash: string; attempts: number };
      try {
        stored = JSON.parse(storedRaw);
      } catch {
        await deleteCache(key);
        return res.status(400).json({ success: false, message: 'Invalid verification state. Please request a new code.' });
      }
      if (stored.attempts >= MAX_CODE_ATTEMPTS) {
        await deleteCache(key);
        return res.status(429).json({
          success: false,
          message: 'Too many invalid verification attempts. Please request a new code.'
        });
      }
      const providedHash = hashSecret(verificationCode.trim());
      if (!timingSafeEqualHex(providedHash, stored.codeHash)) {
        stored.attempts += 1;
        await setCache(key, JSON.stringify(stored), RESET_TTL_SECONDS);
        return res.status(400).json({
          success: false,
          message: 'Invalid 6-digit verification code. Please check your email and try again.'
        });
      }
      await deleteCache(key);
    }

    const originalEmail = user.email;
    const originalName = user.displayName || 'Player';
    const deletedHash = user.canonicalEmail
      ? computeDeletedEmailHash(user.canonicalEmail)
      : (originalEmail ? computeDeletedEmailHash(originalEmail) : undefined);

    const anonymizedEmail = `deleted_${String(user._id)}_${Date.now()}@deleted.quizhopper.invalid`;

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          displayName: 'Deleted User',
          email: anonymizedEmail,
          status: 'deleted',
          emailVerified: false,
          deletedAt: new Date(),
          ...(deletedHash ? { deletedCanonicalHash: deletedHash } : {}),
          activeSessionId: crypto.randomBytes(16).toString('hex'),
          coins: 0,
          paidCoins: 0,
          bonusCoins: 0,
          isPremium: false,
          isAdmin: false,
          isSuperAdmin: false,
          isCreator: false,
          pushSubscriptions: [],
          savedBankAccounts: []
        },
        $unset: {
          canonicalEmail: 1,
          googleId: 1,
          password: 1,
          passwordChangedAt: 1,
          phone: 1,
          avatarUrl: 1,
          signupIp: 1,
          lastLoginIp: 1,
          creatorHandle: 1,
          creatorSocialPlatform: 1,
          creatorSocialUrl: 1,
          creatorBio: 1,
          transactionPinHash: 1,
          transactionPinSetAt: 1,
          suspensionReason: 1,
          suspendedAt: 1
        }
      }
    );

    emitForceLogout(req.app.get('socketio'), String(user._id), {
      code: 'ACCOUNT_DELETED',
      message: 'Your Quiz Hopper account has been permanently deleted.'
    });

    res.cookie('token', 'none', {
      expires: new Date(Date.now() + 10 * 1000),
      httpOnly: true
    });

    if (originalEmail && !originalEmail.endsWith('@deleted.quizhopper.invalid')) {
      sendAccountDeletedEmail({
        to: originalEmail,
        name: originalName
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: 'Your Quiz Hopper account has been permanently deleted.'
    });
  } catch (error: any) {
    return sendServerError(res, error, 'deleteAccount');
  }
};
