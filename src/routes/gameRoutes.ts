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

// Public read-only room metadata for WhatsApp / Open Graph invite link previews
router.get('/share-meta/:pin', getPublicRoomShareMeta);

// Public pre-flight check before a guest enters avatar/nickname selection (blocks started/locked/full rooms)
router.get('/check-pin/:pin', roomPinCheckLimiter, checkPublicRoomPin);

// Host active / scheduled non-Jackpot rooms (for dashboard lobby recovery & scheduling)
router.get('/active-hosted', protect, getActiveHostedRooms);

// Retrieve game session host history
router.get('/history', protect, getGameHistory);

// Delete a single hosted session from history
router.delete('/history/:id', protect, deleteGameHistory);

// Retrieve current hosting capacity pricing (free tier + per-player coin cost)
router.get('/pricing', protect, getHostingPricing);

export default router;
