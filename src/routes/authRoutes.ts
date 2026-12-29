import { Router } from 'express';
import passport from 'passport';
import { 
  googleSuccess, 
  devLogin, 
  getMe, 
  logout, 
  subscribePush,
  getPushNotificationStatus,
  updatePushNotificationPreferences,
  unsubscribePush,
  sendTestPush,
  getVapidKey,
  register,
  registerCreator,
  login,
  verifyEmail,
  resendVerificationEmail,
  adminLogin,
  updateProfile,
  changePassword,
  requestSetPasswordCode,
  setPasswordWithCode,
  forgotPassword,
  resetPassword,
  requestDeleteAccountCode,
  deleteAccount,
  buyCoins
} from '../controllers/authController';
import { protect } from '../middlewares/authMiddleware';
import { authLimiter, signupLimiter, pushTestLimiter } from '../middlewares/rateLimiters';

const router = Router();

// Standard Auth Mappings
router.post('/register', signupLimiter, register);
router.post('/register-creator', signupLimiter, registerCreator);
router.post('/login', authLimiter, login);
router.post('/verify-email', signupLimiter, verifyEmail);
router.post('/resend-verification', signupLimiter, resendVerificationEmail);

// Isolated Admin Login Mapping
router.post('/admin-login', authLimiter, adminLogin);

// Password Self-Service Mappings (No auth required)
router.post('/forgot-password', authLimiter, forgotPassword);
router.post('/reset-password', authLimiter, resetPassword);

// Profile & Password Update Mappings (Protected)
router.post('/profile/update', protect, updateProfile);
router.post('/profile/change-password', protect, authLimiter, changePassword);
router.post('/profile/request-password-code', protect, authLimiter, requestSetPasswordCode);
router.post('/profile/set-password', protect, authLimiter, setPasswordWithCode);
router.post('/profile/request-delete-code', protect, authLimiter, requestDeleteAccountCode);
router.post('/profile/delete-account', protect, authLimiter, deleteAccount);
router.post('/buy-coins', protect, buyCoins);

// Google OAuth login start
router.get(
  '/google',
  passport.authenticate('google', { scope: ['profile', 'email'] })
);

// Google OAuth callback (custom handler preserves specific failure codes like ip_limit_reached or account_suspended)
router.get('/google/callback', (req, res, next) => {
  passport.authenticate('google', { session: false }, (err: any, user: any, info: any) => {
    const clientUrl = (process.env.CLIENT_URL || 'http://localhost:5173').split(',')[0].trim();
    if (err || !user) {
      const code = info?.message || 'auth_failed';
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(code)}`);
    }
    req.user = user;
    return googleSuccess(req, res);
  })(req, res, next);
});

// Mock login for developer testing (controller itself 404s in production)
router.post('/dev-login', authLimiter, devLogin);

// Get public VAPID key
router.get('/vapid-key', getVapidKey);

// Current user profile check
router.get('/me', protect, getMe);

// Web Push notification management
router.post('/subscribe', protect, subscribePush);
router.get('/push/status', protect, getPushNotificationStatus);
router.put('/push/preferences', protect, updatePushNotificationPreferences);
router.post('/push/unsubscribe', protect, unsubscribePush);
router.post('/push/test', protect, pushTestLimiter, sendTestPush);

// Logout
router.post('/logout', protect, logout);

export default router;
