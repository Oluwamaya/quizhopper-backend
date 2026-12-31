import { Router } from 'express';
import {
  getAdminConfig,
  updateAdminConfig,
  getPlatformStats,
  getPlatformUsers,
  getPlatformUserDetail,
  updateUserStatus,
  broadcastAnnouncement,
  getScheduledBroadcasts,
  updateScheduledBroadcast,
  cancelScheduledBroadcast,
  getAllTransactions,
  getAdminWithdrawals,
  approveAdminWithdrawal,
  rejectAdminWithdrawal,
  syncAnthropicCreditBaseline,
  getPartnerAnalytics
} from '../controllers/adminController';
import { protect } from '../middlewares/authMiddleware';
import { adminProtect, prizeHostProtect, superAdminProtect } from '../middlewares/adminMiddleware';

const router = Router();

// All admin routes require authentication
router.use(protect);

// Allowed for Super Admins, Jackpot Admins, and Content Creators
router.get('/config', prizeHostProtect, getAdminConfig);
// Transactions: Super Admin sees all; Jackpot Admin & Creators strictly scoped to their own rooms' transactions
router.get('/transactions', prizeHostProtect, getAllTransactions);
// Read-Only Partner Admin Analytics (Jackpot Admin `isAdmin` & Super Admin ONLY — strictly blocks Content Creators)
router.get('/partner-analytics', adminProtect, getPartnerAnalytics);

// Everything below is strictly Super Admin only (main engine control room)
router.use(superAdminProtect);

router.post('/config', updateAdminConfig);
router.get('/stats', getPlatformStats);
router.get('/users', getPlatformUsers);
router.get('/user/:id', getPlatformUserDetail);
router.post('/user/update', updateUserStatus);
router.post('/broadcast', broadcastAnnouncement);
router.get('/broadcasts', getScheduledBroadcasts);
router.put('/broadcasts/:id', updateScheduledBroadcast);
router.delete('/broadcasts/:id', cancelScheduledBroadcast);
router.get('/withdrawals', getAdminWithdrawals);
router.post('/withdrawals/:id/approve', approveAdminWithdrawal);
router.post('/withdrawals/:id/reject', rejectAdminWithdrawal);
router.post('/anthropic/sync-credit', syncAnthropicCreditBaseline);

export default router;
