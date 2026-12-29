import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import { Request } from 'express';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig } from '../models/AppConfig';
import { sendWelcomeEmail } from '../services/emailService';
import { env } from './env';
import {
  canonicalizeEmail,
  checkSignupIpEligibility,
  computeDeletedEmailHash,
  getClientIp
} from '../utils/authHelpers';

const GOOGLE_CLIENT_ID = env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = env.GOOGLE_CLIENT_SECRET;
const BACKEND_URL = env.BACKEND_URL;

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  passport.use(
    new GoogleStrategy(
      {
        clientID: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
        callbackURL: `${BACKEND_URL}/api/auth/google/callback`,
        proxy: true,
        passReqToCallback: true
      },
      async (req: Request, _accessToken, _refreshToken, profile, done) => {
        try {
          const emailEntry = profile.emails?.[0] as { value?: string; verified?: boolean } | undefined;
          const rawEmail = emailEntry?.value || '';
          const normalizedEmail = rawEmail.trim().toLowerCase();
          const canonical = normalizedEmail ? canonicalizeEmail(normalizedEmail) : '';
          const clientIp = getClientIp(req);

          // Find existing account by Google ID first
          let user = await User.findOne({ googleId: profile.id });
          if (user) {
            if (user.status === 'suspended') {
              return done(null, false, { message: 'account_suspended' });
            }
            let dirty = false;
            if (normalizedEmail && user.email !== normalizedEmail) {
              user.email = normalizedEmail;
              user.canonicalEmail = canonical;
              dirty = true;
            }
            if (!user.emailVerified || user.status === 'pending') {
              user.emailVerified = true;
              user.status = 'active';
              dirty = true;
            }
            if (clientIp && user.lastLoginIp !== clientIp) {
              user.lastLoginIp = clientIp;
              dirty = true;
            }
            user.lastLoginAt = new Date();
            user.lastActiveAt = new Date();
            if (dirty || true) {
              await user.save();
            }
            return done(null, user);
          }

          if (!normalizedEmail) {
            return done(new Error('Google account did not provide an email address'), undefined);
          }

          // Case-insensitive & canonical email lookup so existing accounts
          // (including pending email/password signups or Gmail dot aliases)
          // link cleanly and verify automatically via Google.
          user = await User.findOne({
            $or: [
              { email: { $regex: `^${escapeRegex(normalizedEmail)}$`, $options: 'i' } },
              ...(canonical ? [{ canonicalEmail: canonical }] : [])
            ]
          });

          if (user) {
            if (user.status === 'suspended') {
              return done(null, false, { message: 'account_suspended' });
            }
            if (emailEntry?.verified === false) {
              return done(new Error('Google email address is not verified'), undefined);
            }
            const wasPendingVerification = user.status === 'pending' || !user.emailVerified;
            user.googleId = profile.id;
            user.email = normalizedEmail;
            user.canonicalEmail = canonical;
            user.emailVerified = true;
            if (user.status === 'pending') {
              user.status = 'active';
            }
            if (clientIp) user.lastLoginIp = clientIp;
            user.lastLoginAt = new Date();
            user.lastActiveAt = new Date();
            if (!user.avatarUrl && profile.photos?.[0]?.value) {
              user.avatarUrl = profile.photos[0].value;
            }
            await user.save();
            if (wasPendingVerification && user.email) {
              getGlobalConfig()
                .then((cfg) =>
                  sendWelcomeEmail({
                    to: user!.email,
                    name: user!.displayName,
                    bonusCoins: cfg.signupCoinGift,
                    dailyWinnerCoins: cfg.dailyChallengeWinnerCoins ?? 2
                  })
                )
                .catch(() => {});
            }
            return done(null, user);
          }

          // Brand-new Google signup: enforce IP multi-account guard
          const ipCheck = await checkSignupIpEligibility(clientIp);
          if (!ipCheck.allowed) {
            return done(null, false, { message: 'ip_limit_reached' });
          }

          const config = await getGlobalConfig();
          const isFirstUser = (await User.countDocuments()) === 0;
          const deletedHash = canonical ? computeDeletedEmailHash(canonical) : '';
          const previouslyDeleted = deletedHash ? await User.exists({ deletedCanonicalHash: deletedHash }) : null;
          const effectiveSignupBonus = previouslyDeleted ? 0 : config.signupCoinGift;
          let baseName = (profile.displayName || normalizedEmail.split('@')[0] || 'User').trim().slice(0, 26);
          if (baseName.length < 2) baseName = 'Player';

          let finalDisplayName = baseName;
          const nameTaken = await User.exists({ displayName: finalDisplayName });
          if (nameTaken) {
            finalDisplayName = `${baseName.slice(0, 22)}_${Math.floor(100 + Math.random() * 900)}`;
          }

          user = await User.create({
            displayName: finalDisplayName,
            email: normalizedEmail,
            canonicalEmail: canonical,
            googleId: profile.id,
            status: 'active',
            emailVerified: true,
            signupIp: clientIp || undefined,
            lastLoginIp: clientIp || undefined,
            lastLoginAt: new Date(),
            lastActiveAt: new Date(),
            avatarUrl: profile.photos?.[0]?.value || `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(finalDisplayName)}`,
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

          if (user.email) {
            sendWelcomeEmail({
              to: user.email,
              name: user.displayName,
              bonusCoins: effectiveSignupBonus,
              dailyWinnerCoins: config.dailyChallengeWinnerCoins ?? 2
            }).catch(() => {});
          }

          return done(null, user);
        } catch (error: any) {
          return done(error, undefined);
        }
      }
    )
  );
} else {
  console.warn(
    'WARNING: Google Client ID or Secret is missing in env. Google login will be disabled. Developer mock login will be active.'
  );
}

// Serialize/deserialize for passport session integration if needed
passport.serializeUser((user: any, done) => {
  done(null, user.id);
});

passport.deserializeUser(async (id, done) => {
  try {
    const user = await User.findById(id);
    done(null, user);
  } catch (err) {
    done(err, null);
  }
});
