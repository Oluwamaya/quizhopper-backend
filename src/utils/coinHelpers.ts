import { User } from '../models/User';

export interface CoinDeductionResult {
  coins: number;
  paidCoins: number;
  bonusCoins: number;
  paidCoinsUsed: number;
  bonusCoinsUsed: number;
}

/**
 * Atomically deducts coins from a user while keeping `coins === paidCoins + bonusCoins`
 * strictly consistent.
 *
 * - When `paidOnly` is true (e.g., Content Creator cash-prize rooms):
 *   requires `paidCoins >= amount` AND `coins >= amount`, deducting strictly from `paidCoins`.
 * - When `paidOnly` is false (normal hosting, AI generation, marketplace, Admin Jackpot):
 *   consumes `bonusCoins` first, then `paidCoins`, in a single atomic pipeline update.
 */
export const deductUserCoinsAtomic = async (
  userId: string,
  amount: number,
  options?: { paidOnly?: boolean }
): Promise<CoinDeductionResult | null> => {
  const safeAmount = Math.max(0, Math.floor(amount));
  if (safeAmount <= 0) {
    const u = await User.findById(userId).select('coins paidCoins bonusCoins');
    if (!u) return null;
    return {
      coins: u.coins || 0,
      paidCoins: u.paidCoins || 0,
      bonusCoins: u.bonusCoins || 0,
      paidCoinsUsed: 0,
      bonusCoinsUsed: 0
    };
  }

  if (options?.paidOnly) {
    const updated = await User.findOneAndUpdate(
      {
        _id: userId,
        coins: { $gte: safeAmount },
        paidCoins: { $gte: safeAmount }
      },
      {
        $inc: {
          coins: -safeAmount,
          paidCoins: -safeAmount
        }
      },
      { new: true }
    );
    if (!updated) return null;
    return {
      coins: updated.coins,
      paidCoins: updated.paidCoins || 0,
      bonusCoins: updated.bonusCoins || 0,
      paidCoinsUsed: safeAmount,
      bonusCoinsUsed: 0
    };
  }

  // Consume bonusCoins first, then paidCoins — single atomic pipeline update.
  // Returning `new: false` gives us the exact pre-deduction balances so we can
  // compute exact `bonusCoinsUsed` / `paidCoinsUsed` without any race window.
  const prev = await User.findOneAndUpdate(
    { _id: userId, coins: { $gte: safeAmount } },
    [
      {
        $set: {
          _prevBonus: { $max: [0, { $ifNull: ['$bonusCoins', 0] }] },
          _newCoins: { $subtract: ['$coins', safeAmount] }
        }
      },
      {
        $set: {
          _bonusUsed: { $min: ['$_prevBonus', safeAmount] }
        }
      },
      {
        $set: {
          coins: '$_newCoins',
          bonusCoins: { $max: [0, { $subtract: ['$_prevBonus', '$_bonusUsed'] }] },
          paidCoins: {
            $max: [
              0,
              {
                $subtract: [
                  '$_newCoins',
                  { $max: [0, { $subtract: ['$_prevBonus', '$_bonusUsed'] }] }
                ]
              }
            ]
          }
        }
      },
      {
        $unset: ['_prevBonus', '_newCoins', '_bonusUsed']
      }
    ],
    { new: false }
  );

  if (!prev) return null;

  const prevBonus = Math.max(0, Number(prev.bonusCoins) || 0);
  const bonusCoinsUsed = Math.min(prevBonus, safeAmount);
  const paidCoinsUsed = safeAmount - bonusCoinsUsed;
  const newCoins = Math.max(0, (Number(prev.coins) || 0) - safeAmount);
  const newBonus = Math.max(0, prevBonus - bonusCoinsUsed);
  const newPaid = Math.max(0, newCoins - newBonus);

  return {
    coins: newCoins,
    paidCoins: newPaid,
    bonusCoins: newBonus,
    paidCoinsUsed,
    bonusCoinsUsed
  };
};

export const refundUserCoinsAtomic = async (
  userId: string,
  paidCoins: number,
  bonusCoins: number
): Promise<{ coins: number; paidCoins: number; bonusCoins: number } | null> => {
  const safePaid = Math.max(0, Math.floor(paidCoins));
  const safeBonus = Math.max(0, Math.floor(bonusCoins));
  const total = safePaid + safeBonus;
  if (total <= 0) return null;

  const updated = await User.findByIdAndUpdate(
    userId,
    {
      $inc: {
        coins: total,
        paidCoins: safePaid,
        bonusCoins: safeBonus
      }
    },
    { new: true }
  );
  if (!updated) return null;
  return {
    coins: updated.coins,
    paidCoins: updated.paidCoins || 0,
    bonusCoins: updated.bonusCoins || 0
  };
};
