import { Router } from 'express';
import {
  getLiveJackpotRooms,
  getJackpotInviteByPin,
  joinJackpotRoom,
  adminGenerateJackpotQuestions,
  adminCreateJackpotRoom,
  adminUpdateJackpotRoom,
  adminListJackpotRooms,
  adminGetJackpotRoomDetail,
  adminCancelJackpotRoom
} from '../controllers/jackpotController';
import { optionalAuth, protect } from '../middlewares/authMiddleware';
import { adminProtect } from '../middlewares/adminMiddleware';
import { aiGenerationLimiter, jackpotInviteLookupLimiter } from '../middlewares/rateLimiters';

const router = Router();

// Player / public live card & direct invite PIN lookup
router.get('/live', optionalAuth, getLiveJackpotRooms);
router.get('/invite/:pin', optionalAuth, jackpotInviteLookupLimiter, getJackpotInviteByPin);
router.post('/:id/join', protect, joinJackpotRoom);

// Admin-only Jackpot management
router.post('/admin/generate-ai', protect, adminProtect, aiGenerationLimiter, adminGenerateJackpotQuestions);
router.post('/admin/create', protect, adminProtect, adminCreateJackpotRoom);
router.get('/admin/rooms', protect, adminProtect, adminListJackpotRooms);
router.get('/admin/rooms/:id', protect, adminProtect, adminGetJackpotRoomDetail);
router.put('/admin/rooms/:id', protect, adminProtect, adminUpdateJackpotRoom);
router.post('/admin/rooms/:id/cancel', protect, adminProtect, adminCancelJackpotRoom);

export default router;
