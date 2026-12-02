import { Router } from 'express';
import { getGameHistory, getHostingPricing, deleteGameHistory, getPublicRoomShareMeta } from '../controllers/gameHistoryController';
import { protect } from '../middlewares/authMiddleware';

const router = Router();

// Public read-only room metadata for WhatsApp / Open Graph invite link previews
router.get('/share-meta/:pin', getPublicRoomShareMeta);

// Retrieve game session host history
router.get('/history', protect, getGameHistory);

// Delete a single hosted session from history
router.delete('/history/:id', protect, deleteGameHistory);

// Retrieve current hosting capacity pricing (free tier + per-player coin cost)
router.get('/pricing', protect, getHostingPricing);

export default router;
