import { Router } from 'express';
import { optionalAuth } from '../middlewares/authMiddleware';
import { aiGenerationLimiter } from '../middlewares/rateLimiters';
import { completeSoloGame, getSoloSummary, startSoloGame } from '../controllers/soloController';

const router = Router();

// Public + authenticated Solo AI Practice, 10-Pack Daily Challenge & AI Opponents (100% Free Practice — Zero Prizes/Coins)
router.get('/summary', optionalAuth, getSoloSummary);
router.post('/start', optionalAuth, aiGenerationLimiter, startSoloGame);
router.post('/complete', optionalAuth, completeSoloGame);

export default router;
