import rateLimit from 'express-rate-limit';

// Applied globally to /api — generous ceiling to stop scraping/abuse without
// blocking 100+ players joining simultaneously from a shared venue/school/church Wi-Fi IP.
export const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 2500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again later.' }
});

// Tight limiter for credential-guessing surfaces (login/admin-login/password reset).
// Keyed by IP + target email (when present) so one attendee mistyping their password
// on a shared school/church/office Wi-Fi or mobile carrier NAT never locks out others.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return email ? `${req.ip}:${email}` : String(req.ip || 'unknown');
  },
  message: { success: false, message: 'Too many failed attempts for this account. Please try again in 15 minutes.' }
});

// Generous registration & email-verification limiter designed for shared-location
// events (classrooms, churches, offices, and Nigerian mobile carrier NATs) where
// many real people sign up simultaneously from the same public IP address.
export const signupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 80,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many signup requests from this network right now. Please wait a few minutes and try again.' }
});

// File upload endpoint — cheap to abuse for disk-fill DoS.
export const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many uploads. Please try again later.' }
});

// Paystack init/verify — throttles both API-quota abuse against Paystack and
// (now that the fallback credit is gone) brute-force reference guessing.
export const paystackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many wallet requests. Please try again later.' }
});

// AI quiz generation — each request costs real money against the Anthropic
// API on top of the coin charge, so this stays tight regardless of a user's
// coin balance.
export const aiGenerationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many AI generation requests. Please try again later.' }
});

export const pushTestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many test push notifications. Please wait a few minutes.' }
});

// Dedicated limiter for /api/solo/start: Daily Challenge & popular topics serve
// from MongoDB cache at $0 AI cost, while uncached Custom AI enforces per-user
// soloDailyCustomAiLimit inside startSoloGame. Keying by userId (when signed in)
// prevents shared Wi-Fi / Nigerian mobile CGNAT players from false 429s.
export const soloStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => (req.userId ? `u:${req.userId}` : `ip:${String(req.ip || 'unknown')}`),
  message: { success: false, message: 'Too many quiz start requests. Please wait a moment and try again.' }
});

// Protects direct/private Jackpot invite PIN lookups (/api/jackpot/invite/:pin)
// against 6-digit PIN enumeration while allowing groups on shared Wi-Fi/NATs to open flyers.
export const jackpotInviteLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => (req.userId ? `u:${req.userId}` : `ip:${String(req.ip || 'unknown')}`),
  message: { success: false, message: 'Too many invite code lookups. Please wait a few minutes and try again.' }
});

// Protects standard game PIN pre-flight checks (/api/games/check-pin/:pin) against
// brute-force room enumeration while remaining generous for school/event shared Wi-Fi.
export const roomPinCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => (req.userId ? `u:${req.userId}` : `ip:${String(req.ip || 'unknown')}`),
  message: { success: false, message: 'Too many room PIN checks. Please wait a moment and try again.' }
});
