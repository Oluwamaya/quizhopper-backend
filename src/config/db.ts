import mongoose from 'mongoose';
import { env } from './env';
import { User } from '../models/User';
import { Quiz } from '../models/Quiz';
import { GameSession } from '../models/GameSession';

export const connectDB = async (): Promise<void> => {
  try {
    await mongoose.connect(env.MONGODB_URI);
    console.log('MongoDB successfully connected!');

    // One-time bootstrap: if no Super Admin exists yet, upgrade the earliest
    // existing Admin account so the platform owner is never locked out after
    // introducing the Admin vs Super Admin role split.
    const hasSuperAdmin = await User.exists({ isSuperAdmin: true });
    if (!hasSuperAdmin) {
      const firstAdmin = await User.findOne({ isAdmin: true }).sort({ createdAt: 1 });
      if (firstAdmin) {
        firstAdmin.isSuperAdmin = true;
        await firstAdmin.save();
        console.log(`[Bootstrap] Promoted existing admin "${firstAdmin.email}" to Super Admin.`);
      }
    }

    // Idempotent backfill: ensure legacy Jackpot backing quizzes created before
    // Quiz.isJackpot existed are flagged so they never mix into normal Quiz Libraries.
    const jackpotQuizIds = await GameSession.distinct('quiz', { isJackpot: true });
    await Quiz.updateMany(
      {
        isJackpot: { $ne: true },
        $or: [
          ...(jackpotQuizIds.length > 0 ? [{ _id: { $in: jackpotQuizIds } }] : []),
          { description: /^Jackpot Room — Prize:/ }
        ]
      },
      { $set: { isJackpot: true, isPublishedToMarketplace: false } }
    );

    // Idempotent backfill: existing users with coins before paidCoins/bonusCoins
    // tracking was introduced keep their existing coins as paidCoins so nothing breaks.
    await User.updateMany(
      {
        coins: { $gt: 0 },
        $or: [{ paidCoins: { $exists: false } }, { paidCoins: 0 }],
        $and: [{ $or: [{ bonusCoins: { $exists: false } }, { bonusCoins: 0 }] }]
      },
      [{ $set: { paidCoins: '$coins', bonusCoins: 0 } }] as any
    );
  } catch (error) {
    console.error('MongoDB connection error:', error);
    process.exit(1);
  }
};
