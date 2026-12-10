import { Router } from 'express';
import {
  getGameHistory,
  getHostingPricing,
  deleteGameHistory,
  getPublicRoomShareMeta,
  checkPublicRoomPin,
  getActiveHostedRooms
} from '../controllers/gameHistoryController';
import { protect } from '../middlewares/authMiddleware';
import { roomPinCheckLimiter } from '../middlewares/rateLimiters';

const router = Router();

// Public read-only room metadata & pre-flight PIN checks
router.get('/share-meta/:pin', getPublicRoomShareMeta);
router.get('/check-pin/:pin', roomPinCheckLimiter, checkPublicRoomPin);

// Host active/scheduled rooms recovery
router.get('/active-hosted', protect, getActiveHostedRooms);

// Retrieve game session host history
router.get('/history', protect, getGameHistory);

// Delete a single hosted session from history
router.delete('/history/:id', protect, deleteGameHistory);

// Retrieve current hosting capacity pricing (free tier + per-player coin cost)
router.get('/pricing', protect, getHostingPricing);

export default router;
