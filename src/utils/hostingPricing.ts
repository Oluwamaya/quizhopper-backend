export interface HostingTier {
  minPlayers: number;
  maxPlayers: number;
  coinCost: number;
}

export const DEFAULT_HOSTING_TIERS: HostingTier[] = [
  { minPlayers: 1, maxPlayers: 10, coinCost: 0 },
  { minPlayers: 11, maxPlayers: 20, coinCost: 5 },
  { minPlayers: 21, maxPlayers: 50, coinCost: 15 },
  { minPlayers: 51, maxPlayers: 100, coinCost: 25 }
];

const cloneDefaultTiers = (): HostingTier[] =>
  DEFAULT_HOSTING_TIERS.map((t) => ({ ...t }));

/**
 * Validates and normalizes admin-supplied hosting tiers:
 * - 1 to 10 contiguous integer ranges starting at 1 player
 * - maxPlayers <= 1000
 * - non-negative integer coinCost
 */
export const validateHostingTiers = (
  rawTiers: unknown
): { ok: true; tiers: HostingTier[] } | { ok: false; message: string } => {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0 || rawTiers.length > 10) {
    return { ok: false, message: 'Provide between 1 and 10 hosting price tiers.' };
  }

  const parsed: HostingTier[] = [];
  for (let i = 0; i < rawTiers.length; i++) {
    const item: any = rawTiers[i];
    const minPlayers = Math.round(Number(item?.minPlayers));
    const maxPlayers = Math.round(Number(item?.maxPlayers));
    const coinCost = Math.round(Number(item?.coinCost));

    if (!Number.isFinite(minPlayers) || !Number.isFinite(maxPlayers) || !Number.isFinite(coinCost)) {
      return { ok: false, message: `Tier #${i + 1} has invalid numeric values.` };
    }
    if (minPlayers < 1 || maxPlayers < minPlayers || maxPlayers > 1000) {
      return {
        ok: false,
        message: `Tier #${i + 1}: player range must satisfy 1 <= minPlayers <= maxPlayers <= 1000.`
      };
    }
    if (coinCost < 0 || coinCost > 10000) {
      return { ok: false, message: `Tier #${i + 1}: coin cost must be between 0 and 10,000.` };
    }

    parsed.push({ minPlayers, maxPlayers, coinCost });
  }

  parsed.sort((a, b) => a.minPlayers - b.minPlayers);

  if (parsed[0].minPlayers !== 1) {
    return { ok: false, message: 'The first hosting tier must start at 1 player.' };
  }

  for (let i = 1; i < parsed.length; i++) {
    const prev = parsed[i - 1];
    const curr = parsed[i];
    if (curr.minPlayers !== prev.maxPlayers + 1) {
      return {
        ok: false,
        message: `Hosting tiers must be contiguous without gaps or overlaps (tier #${i + 1} should start at ${prev.maxPlayers + 1}).`
      };
    }
  }

  return { ok: true, tiers: parsed };
};

export const normalizeHostingTiers = (rawTiers?: unknown): HostingTier[] => {
  const checked = validateHostingTiers(rawTiers);
  return checked.ok ? checked.tiers : cloneDefaultTiers();
};

export const getFreeTierMaxPlayers = (rawTiers?: unknown): number => {
  const tiers = normalizeHostingTiers(rawTiers);
  let freeMax = 0;
  for (const tier of tiers) {
    if (tier.coinCost === 0) {
      freeMax = tier.maxPlayers;
    } else {
      break;
    }
  }
  return freeMax;
};

export const getMaxHostedPlayers = (rawTiers?: unknown): number => {
  const tiers = normalizeHostingTiers(rawTiers);
  return tiers[tiers.length - 1].maxPlayers;
};

/**
 * Authoritatively resolves a requested room capacity against live configured tiers.
 * Grants the full tier maxPlayers cap for the tier's flat coinCost.
 */
export const resolveHostingTier = (
  requestedPlayers: unknown,
  rawTiers?: unknown
): { ok: true; tier: HostingTier; playerLimit: number; coinCost: number } | { ok: false; message: string } => {
  const tiers = normalizeHostingTiers(rawTiers);
  const maxSupported = tiers[tiers.length - 1].maxPlayers;

  if (requestedPlayers === undefined || requestedPlayers === null || requestedPlayers === '') {
    const first = tiers[0];
    return { ok: true, tier: first, playerLimit: first.maxPlayers, coinCost: first.coinCost };
  }

  const numeric = Number(requestedPlayers);
  if (!Number.isFinite(numeric)) {
    return { ok: false, message: 'Invalid room capacity selected.' };
  }

  const cappedCount = Math.floor(numeric);
  if (cappedCount < 1) {
    return { ok: false, message: 'Room capacity must be at least 1 player.' };
  }
  if (cappedCount > maxSupported) {
    return {
      ok: false,
      message: `Maximum supported room size is ${maxSupported} players.`
    };
  }

  const matched = tiers.find((t) => cappedCount >= t.minPlayers && cappedCount <= t.maxPlayers);
  if (!matched) {
    return {
      ok: false,
      message: `No hosting pricing tier covers ${cappedCount} players.`
    };
  }

  return {
    ok: true,
    tier: matched,
    playerLimit: matched.maxPlayers,
    coinCost: matched.coinCost
  };
};
