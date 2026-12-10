import { Router } from 'express';
import {
  getLiveJackpotRooms,
  joinJackpotRoom,
  adminGenerateJackpotQuestions,
  adminCreateJackpotRoom,
  adminListJackpotRooms,
  adminGetJackpotRoomDetail,
  adminCancelJackpotRoom,
  adminUpdateJackpotRoom
} from '../controllers/jackpotController';
import { optionalAuth, protect } from '../middlewares/authMiddleware';
import { prizeHostProtect } from '../middlewares/adminMiddleware';
import { aiGenerationLimiter } from '../middlewares/rateLimiters';

const router = Router();

// Player / public live card
router.get('/live', optionalAuth, getLiveJackpotRooms);
router.post('/:id/join', protect, joinJackpotRoom);

// Admin & Content Creator Jackpot/Prize Room management (strictly scoped to own rooms for non-Super-Admin)
router.post('/admin/generate-ai', protect, prizeHostProtect, aiGenerationLimiter, adminGenerateJackpotQuestions);
router.post('/admin/create', protect, prizeHostProtect, adminCreateJackpotRoom);
router.get('/admin/rooms', protect, prizeHostProtect, adminListJackpotRooms);
router.get('/admin/rooms/:id', protect, prizeHostProtect, adminGetJackpotRoomDetail);
router.put('/admin/rooms/:id', protect, prizeHostProtect, adminUpdateJackpotRoom);
router.post('/admin/rooms/:id/cancel', protect, prizeHostProtect, adminCancelJackpotRoom);

export default router;
