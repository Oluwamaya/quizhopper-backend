import { Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { AuthRequest } from '../middlewares/authMiddleware';
import { User } from '../models/User';
import { getGlobalConfig } from '../models/AppConfig';
import {
  DailyChallengePack,
  DailyChallengeSettlement,
  ISoloQuestion,
  SoloAttempt,
  SoloRun,
  SoloTopicCache
} from '../models/SoloModels';
import { generateQuizQuestions, isAiGenerationConfigured, QuizDifficulty } from '../services/aiQuizService';
import { getCache, setCache } from '../services/redisService';
import { getClientIp } from '../utils/authHelpers';
import { sendServerError } from '../middlewares/errorHandler';
import { settleYesterdayDailyChallengeWinner } from '../services/dailyChallengeService';

const DAILY_POOL_SIZE = 10;
const SOLO_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const VALID_DIFFICULTIES: QuizDifficulty[] = ['easy', 'medium', 'hard'];
const VALID_QUESTION_COUNTS = [5, 10, 15];
const VALID_BOT_COUNTS = [0, 1, 2, 3, 4, 5];

export type BotSkill = 'casual' | 'competitive' | 'pro';
const VALID_BOT_SKILLS: BotSkill[] = ['casual', 'competitive', 'pro'];

// Curated Nigerian & Global themes used for the 10 daily rotating quizzes + "Surprise Me"
const CURATED_TOPICS: Array<{ topic: string; category: string; description: string }> = [
  { topic: 'Nigerian History & Landmarks', category: 'Nigeria', description: 'Independence, iconic cities, national symbols, heroes, and historic events in Nigeria.' },
  { topic: 'Afrobeats & Nigerian Music Legends', category: 'Music', description: 'Fela Kuti, Wizkid, Burna Boy, Davido, Tiwa Savage, Rema, Tems, Asake, and classic Afrobeats hits.' },
  { topic: 'Premier League & Football Trivia', category: 'Sports', description: 'Premier League clubs, legendary players, AFCON, Super Eagles, and World Cup moments.' },
  { topic: 'WAEC & JAMB Science Essentials', category: 'Education', description: 'Core Biology, Chemistry, and Physics concepts commonly tested in Nigerian secondary exams.' },
  { topic: 'World Geography & Capitals', category: 'Geography', description: 'African and world capitals, rivers, mountains, flags, and country facts.' },
  { topic: 'Classic Nollywood & Global Cinema', category: 'Movies', description: 'Iconic Nollywood films, actors, Hollywood blockbusters, and famous movie trivia.' },
  { topic: 'Bible & Moral Wisdom Trivia', category: 'General', description: 'Well-known Bible stories, characters, proverbs, and parables.' },
  { topic: 'Tech, Startups & Digital World', category: 'Tech', description: 'Modern smartphones, internet history, AI, apps, and African fintech milestones.' },
  { topic: 'Nigerian Food, Culture & Proverbs', category: 'Culture', description: 'Jollof rice, regional Nigerian dishes, festivals, languages, and cultural traditions.' },
  { topic: 'Space, Nature & Amazing Science', category: 'Science', description: 'Planets, human body facts, wildlife, weather phenomena, and inventions.' },
  { topic: 'Super Eagles & African Football History', category: 'Sports', description: 'AFCON champions, Nigerian football icons, CAF awards, and memorable matches.' },
  { topic: 'Business, Finance & Everyday Money Smarts', category: 'Finance', description: 'Personal finance basics, entrepreneurship, global brands, and Nigerian economy facts.' },
  { topic: 'English Vocabulary & Tricky Grammar', category: 'Education', description: 'Idioms, synonyms, commonly confused words, and WAEC English comprehension concepts.' },
  { topic: 'World History & Famous Inventions', category: 'History', description: 'Great civilizations, inventors, world leaders, and major turning points in history.' },
  { topic: 'General Knowledge Lightning Mix', category: 'General', description: 'A fun balanced mix of pop culture, science, geography, sports, and everyday facts.' }
];

export const QUICK_TOPIC_CHIPS = [
  'Nigerian History',
  'Afrobeats',
  'Premier League',
  'WAEC Prep',
  'Bible & General Knowledge',
  'Tech & Movies',
  'Super Eagles & AFCON',
  'Nigerian Food & Culture'
];

// Clearly labeled AI practice opponent personas — NEVER used in prize or real multiplayer rooms!
const AI_BOT_PERSONAS = [
  { name: 'Kemi', seed: 'bot-kemi-ng' },
  { name: 'Tunde', seed: 'bot-tunde-ng' },
  { name: 'Chidi', seed: 'bot-chidi-ng' },
  { name: 'Zainab', seed: 'bot-zainab-ng' },
  { name: 'Seyi', seed: 'bot-seyi-ng' },
  { name: 'Amaka', seed: 'bot-amaka-ng' },
  { name: 'Ibrahim', seed: 'bot-ibrahim-ng' },
  { name: 'Bola', seed: 'bot-bola-ng' },
  { name: 'Ngozi', seed: 'bot-ngozi-ng' },
  { name: 'Femi', seed: 'bot-femi-ng' }
];

const getLagosDateKey = (date = new Date()): string => {
  // Africa/Lagos is UTC+1 year-round (no DST)
  const lagosMs = date.getTime() + 60 * 60 * 1000;
  return new Date(lagosMs).toISOString().slice(0, 10);
};

const shiftDateKey = (dateKey: string, deltaDays: number): string => {
  const dt = new Date(`${dateKey}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
};

const shuffleArray = <T,>(items: T[]): T[] => {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

const sanitizeQuestionsForClient = (questions: ISoloQuestion[]) =>
  shuffleArray(questions).map((q) => ({
    question: String(q.question || '').trim(),
    options: shuffleArray(q.options).map((opt) => String(opt || '').trim()),
    correctOption: String(q.correctOption || '').trim(),
    explanation: q.explanation ? String(q.explanation).trim() : '',
    timeLimit: q.timeLimit || 15
  }));

// Deterministic seed per Lagos day so the 10 daily slots rotate cleanly every day
const pickDailySlotTheme = (dateKey: string, slot: number) => {
  const dayHash = dateKey.split('-').reduce((acc, part) => acc * 31 + Number(part || 0), 7);
  const idx = Math.abs(dayHash + slot * 3) % CURATED_TOPICS.length;
  const base = CURATED_TOPICS[idx];
  const difficulties: QuizDifficulty[] = ['easy', 'medium', 'medium', 'hard'];
  const diff = difficulties[(dayHash + slot) % difficulties.length];
  return {
    topic: base.topic,
    category: base.category,
    difficulty: diff,
    description: `${base.description} Daily Challenge Edition #${slot} for ${dateKey} — make every question fresh, engaging, and unique to set #${slot}.`
  };
};

const buildAiOpponents = (count: number, skill: BotSkill) => {
  if (count <= 0) return [];
  const chosen = shuffleArray(AI_BOT_PERSONAS).slice(0, count);

  const skillRange: Record<BotSkill, { accMin: number; accMax: number; speedMin: number; speedMax: number }> = {
    casual: { accMin: 0.45, accMax: 0.68, speedMin: 0.32, speedMax: 0.82 },
    competitive: { accMin: 0.65, accMax: 0.84, speedMin: 0.22, speedMax: 0.66 },
    pro: { accMin: 0.78, accMax: 0.94, speedMin: 0.14, speedMax: 0.50 }
  };

  const range = skillRange[skill] || skillRange.competitive;

  return chosen.map((p, idx) => {
    const acc = Number((range.accMin + Math.random() * (range.accMax - range.accMin)).toFixed(2));
    return {
      id: `ai_bot_${idx + 1}`,
      nickname: p.name,
      avatar: `https://api.dicebear.com/7.x/bottts-neutral/svg?seed=${encodeURIComponent(p.seed)}`,
      isBot: true,
      botBadge: 'AI BOT',
      skill,
      accuracyRate: acc,
      minSpeedRatio: range.speedMin,
      maxSpeedRatio: range.speedMax
    };
  });
};

const getCustomQuotaCacheKey = (identity: string, dateKey: string) =>
  `solo:custom_ai:${dateKey}:${identity}`;

const getGuestIpSampleCountKey = (ip: string, dateKey: string) =>
  `solo:guest_ip_samples:${dateKey}:${ip}`;

// Generous per-IP daily safety cap for shared Wi-Fi / Nigerian mobile CGNAT networks.
// Individual devices are gated strictly at 1 free taste via their persistent guestId.
const MAX_GUEST_SAMPLES_PER_IP_PER_DAY = 15;

const getGuestIpSampleCount = async (ip: string, dateKey: string): Promise<number> => {
  const raw = await getCache(getGuestIpSampleCountKey(ip, dateKey));
  return raw ? Math.max(0, parseInt(raw, 10) || 0) : 0;
};

const incrementGuestIpSampleCount = async (ip: string, dateKey: string): Promise<number> => {
  const next = (await getGuestIpSampleCount(ip, dateKey)) + 1;
  await setCache(getGuestIpSampleCountKey(ip, dateKey), String(next), 36 * 60 * 60);
  return next;
};

const getCustomQuotaUsed = async (identity: string, dateKey: string): Promise<number> => {
  const raw = await getCache(getCustomQuotaCacheKey(identity, dateKey));
  return raw ? Math.max(0, parseInt(raw, 10) || 0) : 0;
};

const incrementCustomQuotaUsed = async (identity: string, dateKey: string): Promise<number> => {
  const next = (await getCustomQuotaUsed(identity, dateKey)) + 1;
  await setCache(getCustomQuotaCacheKey(identity, dateKey), String(next), 36 * 60 * 60);
  return next;
};

const computeDailyStreak = (distinctDateKeys: string[], todayKey: string): number => {
  if (distinctDateKeys.length === 0) return 0;
  const set = new Set(distinctDateKeys);
  const yesterdayKey = shiftDateKey(todayKey, -1);

  let cursor = set.has(todayKey) ? todayKey : set.has(yesterdayKey) ? yesterdayKey : null;
  if (!cursor) return 0;

  let streak = 0;
  while (cursor && set.has(cursor)) {
    streak += 1;
    cursor = shiftDateKey(cursor, -1);
  }
  return streak;
};

// 1. GET /api/solo/summary — Daily Challenge pool status, leaderboard, personal bests, streak & quota
export const getSoloSummary = async (req: AuthRequest, res: Response) => {
  try {
    const todayKey = getLagosDateKey();
    const userId = req.userId;
    const guestId = typeof req.query.guestId === 'string' ? req.query.guestId.trim().slice(0, 80) : '';
    const clientIp = getClientIp(req);
    const quotaIdentity = userId ? `u:${userId}` : `ip:${clientIp}`;

    void settleYesterdayDailyChallengeWinner(req.app.get('socketio')).catch(() => {});

    const [config, todayPacksCount, dailyLeaderboardRaw, customUsedToday, guestIpSampleCount, guestDailyAttemptsCount, latestSettlement] = await Promise.all([
      getGlobalConfig(),
      DailyChallengePack.countDocuments({ dateKey: todayKey }),
      SoloAttempt.aggregate([
        { $match: { mode: 'daily_challenge', dateKey: todayKey, user: { $ne: null }, score: { $gt: 0 } } },
        { $sort: { score: -1, totalAnswerTimeMs: 1, createdAt: 1 } },
        {
          $group: {
            _id: '$user',
            nickname: { $first: '$nickname' },
            avatar: { $first: '$avatar' },
            score: { $first: '$score' },
            correctCount: { $first: '$correctCount' },
            questionCount: { $first: '$questionCount' },
            totalAnswerTimeMs: { $first: '$totalAnswerTimeMs' },
            dailySlot: { $first: '$dailySlot' }
          }
        },
        { $sort: { score: -1, totalAnswerTimeMs: 1 } }
      ]),
      userId ? getCustomQuotaUsed(quotaIdentity, todayKey) : Promise.resolve(0),
      !userId ? getGuestIpSampleCount(clientIp, todayKey) : Promise.resolve(0),
      !userId && guestId
        ? SoloAttempt.countDocuments({ guestId, mode: 'daily_challenge' })
        : Promise.resolve(0),
      DailyChallengeSettlement.findOne({ winnerUser: { $exists: true }, coinsAwarded: { $gt: 0 } })
        .sort({ dateKey: -1 })
        .select('dateKey winnerNickname winnerAvatar score correctCount questionCount coinsAwarded')
        .lean()
    ]);

    const dailyCustomLimit = Math.max(1, Number(config.soloDailyCustomAiLimit ?? 5));
    const dailyWinnerCoins = Math.min(20, Math.max(0, Math.round(Number(config.dailyChallengeWinnerCoins ?? 2))));
    const freeDailySampleUsed =
      !userId && (guestDailyAttemptsCount >= 1 || guestIpSampleCount >= MAX_GUEST_SAMPLES_PER_IP_PER_DAY);

    // Fetch personal stats if logged in or guestId provided
    const identityFilter: any = userId
      ? { user: new mongoose.Types.ObjectId(userId) }
      : guestId
        ? { guestId }
        : null;

    let personalBest = {
      highScore: 0,
      bestByDifficulty: { easy: 0, medium: 0, hard: 0 },
      bestStreak: 0,
      avgAccuracyPercent: 0,
      totalGames: 0,
      dailyStreak: 0,
      todayDailyPlayedSlots: [] as number[],
      todayDailyBestScore: 0
    };
    let recentAttempts: any[] = [];

    if (identityFilter) {
      const [allAttempts, todayDailyAttempts, dailyDatesRaw] = await Promise.all([
        SoloAttempt.find(identityFilter).sort({ createdAt: -1 }).limit(100).lean(),
        SoloAttempt.find({ ...identityFilter, mode: 'daily_challenge', dateKey: todayKey })
          .select('dailySlot score')
          .lean(),
        SoloAttempt.distinct('dateKey', { ...identityFilter, mode: 'daily_challenge', dateKey: { $ne: null } })
      ]);

      let totalCorrect = 0;
      let totalQuestions = 0;
      const playedSlotsToday = new Set<number>();

      for (const da of todayDailyAttempts) {
        if (da.dailySlot) playedSlotsToday.add(da.dailySlot);
        if (da.score > personalBest.todayDailyBestScore) {
          personalBest.todayDailyBestScore = da.score;
        }
      }

      for (const a of allAttempts) {
        if (a.score > personalBest.highScore) personalBest.highScore = a.score;
        if (a.maxStreak > personalBest.bestStreak) personalBest.bestStreak = a.maxStreak;
        if (a.difficulty && a.score > (personalBest.bestByDifficulty[a.difficulty] || 0)) {
          personalBest.bestByDifficulty[a.difficulty] = a.score;
        }
        totalCorrect += a.correctCount || 0;
        totalQuestions += a.questionCount || 0;
      }

      personalBest.totalGames = allAttempts.length;
      personalBest.avgAccuracyPercent = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;
      personalBest.dailyStreak = computeDailyStreak(dailyDatesRaw.filter(Boolean) as string[], todayKey);
      personalBest.todayDailyPlayedSlots = Array.from(playedSlotsToday).sort((a, b) => a - b);

      recentAttempts = allAttempts.slice(0, 8).map((a) => ({
        id: String(a._id),
        mode: a.mode,
        topic: a.topic,
        difficulty: a.difficulty,
        score: a.score,
        correctCount: a.correctCount,
        questionCount: a.questionCount,
        botCount: a.botCount,
        playerRank: a.playerRank,
        dailySlot: a.dailySlot || null,
        createdAt: a.createdAt
      }));
    }

    return res.status(200).json({
      success: true,
      todayDateKey: todayKey,
      aiConfigured: isAiGenerationConfigured(),
      quickTopics: QUICK_TOPIC_CHIPS,
      dailyChallenge: {
        poolSize: DAILY_POOL_SIZE,
        generatedTodayCount: todayPacksCount,
        playedSlotsToday: personalBest.todayDailyPlayedSlots,
        todayBestScore: personalBest.todayDailyBestScore,
        dailyStreak: personalBest.dailyStreak,
        winnerCoins: dailyWinnerCoins,
        myTodayRank: userId
          ? (() => {
              const idx = dailyLeaderboardRaw.findIndex((row: any) => String(row._id) === String(userId));
              return idx >= 0 ? idx + 1 : null;
            })()
          : null,
        totalTodayPlayers: dailyLeaderboardRaw.length,
        yesterdayChampion: latestSettlement
          ? {
              dateKey: latestSettlement.dateKey,
              nickname: latestSettlement.winnerNickname || 'Champion',
              avatar: latestSettlement.winnerAvatar || '',
              score: latestSettlement.score,
              correctCount: latestSettlement.correctCount,
              questionCount: latestSettlement.questionCount,
              coinsAwarded: latestSettlement.coinsAwarded
            }
          : null,
        leaderboard: dailyLeaderboardRaw.slice(0, 10).map((row: any, i: number) => ({
          rank: i + 1,
          nickname: row.nickname,
          avatar: row.avatar,
          score: row.score,
          correctCount: row.correctCount,
          questionCount: row.questionCount,
          totalAnswerTimeMs: row.totalAnswerTimeMs,
          dailySlot: row.dailySlot || null
        }))
      },
      customQuota: {
        dailyLimit: dailyCustomLimit,
        usedToday: customUsedToday,
        remainingToday: userId ? Math.max(0, dailyCustomLimit - customUsedToday) : 0
      },
      guestAccess: {
        isGuest: !userId,
        freeDailySampleUsed,
        canPlayCustomAi: Boolean(userId)
      },
      personalBest,
      recentAttempts
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getSoloSummary');
  }
};

// 2. POST /api/solo/start — Generate or fetch Solo AI / Daily Challenge (10 rotating packs/day) + AI Opponents
export const startSoloGame = async (req: AuthRequest, res: Response) => {
  try {
    if (!isAiGenerationConfigured()) {
      return res.status(503).json({
        success: false,
        message: 'AI quiz generation is not configured on the server yet.'
      });
    }

    const {
      mode: rawMode,
      topic: rawTopic,
      description: rawDescription,
      surpriseMe,
      difficulty: rawDifficulty,
      numQuestions: rawCount,
      botCount: rawBotCount,
      botSkill: rawBotSkill,
      guestId: rawGuestId
    } = req.body || {};

    const mode: 'solo' | 'vs_ai' | 'daily_challenge' =
      rawMode === 'daily_challenge' ? 'daily_challenge' : rawMode === 'vs_ai' ? 'vs_ai' : 'solo';

    const botCount = VALID_BOT_COUNTS.includes(Number(rawBotCount))
      ? Number(rawBotCount)
      : mode === 'vs_ai'
        ? 5
        : 0;
    const botSkill: BotSkill = VALID_BOT_SKILLS.includes(rawBotSkill) ? rawBotSkill : 'competitive';
    const guestId = typeof rawGuestId === 'string' ? rawGuestId.trim().slice(0, 80) : '';
    const todayKey = getLagosDateKey();
    const clientIp = getClientIp(req);

    // OPTION 1 GATE: Custom AI Topic generation strictly requires a signed-in free account
    // (protects Anthropic API credits & drives real user signups).
    if (mode !== 'daily_challenge' && !req.userId) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED_CUSTOM_AI',
        message: 'Create a free Quiz Hopper account to unlock Custom AI quizzes, save your streak, and claim free signup coins!'
      });
    }

    // MODE A: Daily Challenge — 10 unique rotating AI packs/day, randomly assigned so players don't see identical questions!
    if (mode === 'daily_challenge') {
      // Guest visitors get 1 free cached Daily Challenge taste per device (guestId), then must sign up free to keep playing
      if (!req.userId) {
        const [ipCount, guestAttempts] = await Promise.all([
          getGuestIpSampleCount(clientIp, todayKey),
          guestId ? SoloAttempt.countDocuments({ guestId, mode: 'daily_challenge' }) : Promise.resolve(0)
        ]);
        if (guestAttempts >= 1 || ipCount >= MAX_GUEST_SAMPLES_PER_IP_PER_DAY) {
          return res.status(401).json({
            success: false,
            code: 'GUEST_SAMPLE_USED',
            message: 'You already played your 1 free Daily Challenge taste! Create a free account in 15 seconds to keep playing, save your streak & unlock Custom AI.'
          });
        }

        // Reuse an already-cached Daily Challenge pack whenever available so guests cost $0 extra AI credit
        const cachedPacks = await DailyChallengePack.find({ dateKey: todayKey }).lean();
        let pack: any =
          cachedPacks.length > 0
            ? cachedPacks[Math.floor(Math.random() * cachedPacks.length)]
            : null;
        let fromCache = Boolean(pack);
        const chosenSlot = pack ? pack.slot : 1;

        if (!pack) {
          const theme = pickDailySlotTheme(todayKey, 1);
          const generated = await generateQuizQuestions({
            topic: theme.topic,
            description: theme.description,
            numQuestions: 10,
            difficulty: theme.difficulty,
            mode: 'solo_fast',
            includeExplanations: true,
            usageFeature: 'daily_challenge'
          });
          try {
            const created = await DailyChallengePack.create({
              dateKey: todayKey,
              slot: 1,
              topic: theme.topic,
              category: theme.category,
              difficulty: theme.difficulty,
              questions: generated
            });
            pack = created.toObject();
          } catch (dupErr: any) {
            if (dupErr?.code === 11000) {
              pack = await DailyChallengePack.findOne({ dateKey: todayKey, slot: 1 }).lean();
              fromCache = true;
            } else {
              throw dupErr;
            }
          }
        }

        if (!pack) {
          return res.status(500).json({ success: false, message: 'Could not prepare Daily Challenge pack.' });
        }

        // Increment generous per-IP daily safety counter (individual device is enforced by guestId attempt record)
        await incrementGuestIpSampleCount(clientIp, todayKey);

        const guestQuestions = sanitizeQuestionsForClient(pack.questions);
        const guestRunToken = crypto.randomBytes(16).toString('hex');
        await SoloRun.create({
          runId: guestRunToken,
          ...(guestId ? { guestId } : {}),
          mode: 'daily_challenge',
          dateKey: todayKey,
          dailySlot: chosenSlot,
          questionKeys: guestQuestions.map((q) => ({
            question: q.question,
            correctOption: q.correctOption,
            timeLimit: q.timeLimit
          })),
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000)
        });

        const bots = buildAiOpponents(botCount, botSkill);
        return res.status(200).json({
          success: true,
          session: {
            runToken: guestRunToken,
            mode: 'daily_challenge',
            dateKey: todayKey,
            dailySlot: chosenSlot,
            dailyPoolSize: DAILY_POOL_SIZE,
            topic: pack.topic,
            category: pack.category,
            difficulty: pack.difficulty,
            fromCache,
            questions: guestQuestions,
            bots
          }
        });
      }

      const identityFilter: any = { user: new mongoose.Types.ObjectId(req.userId) };

      const playedSlotsRaw = identityFilter
        ? await SoloAttempt.distinct('dailySlot', {
            ...identityFilter,
            mode: 'daily_challenge',
            dateKey: todayKey,
            dailySlot: { $gte: 1, $lte: DAILY_POOL_SIZE }
          })
        : [];
      const playedSet = new Set<number>(playedSlotsRaw.map(Number));

      const allSlots = Array.from({ length: DAILY_POOL_SIZE }, (_, i) => i + 1);
      const unplayedSlots = allSlots.filter((s) => !playedSet.has(s));
      const candidateSlots = unplayedSlots.length > 0 ? unplayedSlots : allSlots;

      // Pick a random slot from candidateSlots so solo players get varied questions from today's 10-pack pool
      const chosenSlot = candidateSlots[Math.floor(Math.random() * candidateSlots.length)];

      let pack: any = await DailyChallengePack.findOne({ dateKey: todayKey, slot: chosenSlot }).lean();
      let fromCache = Boolean(pack);

      if (!pack) {
        const theme = pickDailySlotTheme(todayKey, chosenSlot);
        const generated = await generateQuizQuestions({
          topic: theme.topic,
          description: theme.description,
          numQuestions: 10,
          difficulty: theme.difficulty,
          mode: 'solo_fast',
          includeExplanations: true,
          usageFeature: 'daily_challenge',
          userId: req.userId
        });

        try {
          const created = await DailyChallengePack.create({
            dateKey: todayKey,
            slot: chosenSlot,
            topic: theme.topic,
            category: theme.category,
            difficulty: theme.difficulty,
            questions: generated
          });
          pack = created.toObject();
        } catch (dupErr: any) {
          // Concurrent request already populated this slot — load it cleanly
          if (dupErr?.code === 11000) {
            pack = await DailyChallengePack.findOne({ dateKey: todayKey, slot: chosenSlot }).lean();
            fromCache = true;
          } else {
            throw dupErr;
          }
        }
      }

      if (!pack) {
        return res.status(500).json({ success: false, message: 'Could not prepare Daily Challenge pack.' });
      }

      const servedQuestions = sanitizeQuestionsForClient(pack.questions);
      const runToken = crypto.randomBytes(16).toString('hex');
      await SoloRun.create({
        runId: runToken,
        user: req.userId,
        mode: 'daily_challenge',
        dateKey: todayKey,
        dailySlot: chosenSlot,
        questionKeys: servedQuestions.map((q) => ({
          question: q.question,
          correctOption: q.correctOption,
          timeLimit: q.timeLimit
        })),
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000)
      });

      const bots = buildAiOpponents(botCount, botSkill);

      return res.status(200).json({
        success: true,
        session: {
          runToken,
          mode: 'daily_challenge',
          dateKey: todayKey,
          dailySlot: chosenSlot,
          dailyPoolSize: DAILY_POOL_SIZE,
          topic: pack.topic,
          category: pack.category,
          difficulty: pack.difficulty,
          fromCache,
          questions: servedQuestions,
          bots
        }
      });
    }

    // MODE B: Custom Topic / "Surprise Me" Solo or vs-AI Practice
    const difficulty: QuizDifficulty = VALID_DIFFICULTIES.includes(rawDifficulty) ? rawDifficulty : 'medium';
    const numQuestions = VALID_QUESTION_COUNTS.includes(Number(rawCount)) ? Number(rawCount) : 10;

    let topic = typeof rawTopic === 'string' ? rawTopic.trim().slice(0, 140) : '';
    let description = typeof rawDescription === 'string' ? rawDescription.trim().slice(0, 500) : '';

    if (surpriseMe || !topic) {
      const pick = CURATED_TOPICS[Math.floor(Math.random() * CURATED_TOPICS.length)];
      topic = pick.topic;
      description = pick.description;
    }

    if (topic.length < 2) {
      return res.status(400).json({ success: false, message: 'Please enter a quiz topic or click Surprise Me.' });
    }

    const normalizedKey = `${topic.toLowerCase().replace(/\s+/g, ' ')}::${description.toLowerCase().slice(0, 80)}::${difficulty}::${numQuestions}`;
    let cached = await SoloTopicCache.findOne({ cacheKey: normalizedKey }).lean();
    let questions: ISoloQuestion[];
    let fromCache = false;

    const config = await getGlobalConfig();
    const dailyCustomLimit = Math.max(1, Number(config.soloDailyCustomAiLimit ?? 5));
    const quotaIdentity = req.userId ? `u:${req.userId}` : `ip:${getClientIp(req)}`;
    let usedToday = await getCustomQuotaUsed(quotaIdentity, todayKey);

    if (cached && cached.questions?.length === numQuestions) {
      questions = cached.questions;
      fromCache = true;
    } else {
      if (usedToday >= dailyCustomLimit) {
        return res.status(429).json({
          success: false,
          code: 'SOLO_DAILY_QUOTA_REACHED',
          message: `You’ve reached your ${dailyCustomLimit} free custom AI quizzes for today. Play Today’s Daily Challenge (10 rotating sets) or try a popular quick topic — unlimited and free!`
        });
      }

      const generated = await generateQuizQuestions({
        topic,
        description,
        numQuestions,
        difficulty,
        mode: 'solo_fast',
        includeExplanations: true,
        usageFeature: 'solo_custom',
        userId: req.userId
      });

      questions = generated;
      usedToday = await incrementCustomQuotaUsed(quotaIdentity, todayKey);

      await SoloTopicCache.findOneAndUpdate(
        { cacheKey: normalizedKey },
        {
          $set: {
            topic,
            difficulty,
            questionCount: numQuestions,
            questions: generated,
            expiresAt: new Date(Date.now() + SOLO_CACHE_TTL_MS)
          }
        },
        { upsert: true }
      ).catch(() => {});
    }

    const bots = buildAiOpponents(botCount, botSkill);

    return res.status(200).json({
      success: true,
      session: {
        mode: bots.length > 0 ? 'vs_ai' : 'solo',
        dateKey: todayKey,
        dailySlot: null,
        topic,
        difficulty,
        fromCache,
        questions: sanitizeQuestionsForClient(questions),
        bots
      },
      customQuota: {
        dailyLimit: dailyCustomLimit,
        usedToday,
        remainingToday: Math.max(0, dailyCustomLimit - usedToday)
      }
    });
  } catch (error: any) {
    console.error('[SoloStart] Failed:', error);
    const rawMsg = typeof error?.message === 'string' ? error.message : '';
    const safeMsg =
      rawMsg.startsWith('AI declined') || rawMsg.startsWith('AI quiz generation')
        ? rawMsg
        : 'Could not prepare Solo AI questions right now. Please tap again in a moment.';
    return res.status(502).json({
      success: false,
      message: safeMsg
    });
  }
};

// 3. POST /api/solo/complete — Save completed solo/vs-AI attempt, compute Personal Best & Daily Streak
export const completeSoloGame = async (req: AuthRequest, res: Response) => {
  try {
    const {
      runToken,
      answers,
      mode: rawMode,
      dateKey: rawDateKey,
      dailySlot: rawDailySlot,
      topic: rawTopic,
      difficulty: rawDifficulty,
      questionCount: rawQuestionCount,
      correctCount: rawCorrectCount,
      score: rawScore,
      maxStreak: rawMaxStreak,
      totalAnswerTimeMs: rawTimeMs,
      botCount: rawBotCount,
      botSkill: rawBotSkill,
      botStandings: rawBotStandings,
      playerRank: rawRank,
      beatAllBots,
      nickname: rawNickname,
      avatar: rawAvatar,
      guestId: rawGuestId
    } = req.body || {};

    const mode: 'solo' | 'vs_ai' | 'daily_challenge' =
      rawMode === 'daily_challenge' ? 'daily_challenge' : rawMode === 'vs_ai' ? 'vs_ai' : 'solo';
    const difficulty: QuizDifficulty = VALID_DIFFICULTIES.includes(rawDifficulty) ? rawDifficulty : 'medium';
    let questionCount = Math.min(25, Math.max(1, Math.round(Number(rawQuestionCount) || 1)));
    let correctCount = Math.min(questionCount, Math.max(0, Math.round(Number(rawCorrectCount) || 0)));
    const maxPossibleScore = questionCount * 1500;
    let score = Math.min(maxPossibleScore, Math.max(0, Math.round(Number(rawScore) || 0)));
    let maxStreak = Math.min(questionCount, Math.max(0, Math.round(Number(rawMaxStreak) || 0)));
    let totalAnswerTimeMs = Math.max(0, Math.round(Number(rawTimeMs) || 0));
    const botCount = Math.min(10, Math.max(0, Math.round(Number(rawBotCount) || 0)));
    const botSkill: BotSkill | undefined = VALID_BOT_SKILLS.includes(rawBotSkill) ? rawBotSkill : undefined;
    const playerRank = Math.max(1, Math.round(Number(rawRank) || 1));
    const topic = typeof rawTopic === 'string' && rawTopic.trim() ? rawTopic.trim().slice(0, 160) : 'Solo Trivia';
    const guestId = typeof rawGuestId === 'string' ? rawGuestId.trim().slice(0, 80) : '';
    const todayKey = getLagosDateKey();
    let dateKey = mode === 'daily_challenge'
      ? (typeof rawDateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDateKey) ? rawDateKey : todayKey)
      : todayKey;
    let dailySlot = mode === 'daily_challenge' && Number(rawDailySlot) >= 1 && Number(rawDailySlot) <= DAILY_POOL_SIZE
      ? Math.round(Number(rawDailySlot))
      : undefined;

    // Authoritative server-side verification for Daily Challenge runs (prevents spoofed #1 coin farming)
    if (mode === 'daily_challenge') {
      const cleanToken = typeof runToken === 'string' ? runToken.trim() : '';
      if (req.userId && (!cleanToken || !Array.isArray(answers))) {
        return res.status(400).json({
          success: false,
          message: 'Verified Daily Challenge run data is required.'
        });
      }

      if (cleanToken && Array.isArray(answers)) {
        const claimedRun = await SoloRun.findOneAndUpdate(
          {
            runId: cleanToken,
            mode: 'daily_challenge',
            completedAt: { $exists: false },
            ...(req.userId ? { user: req.userId } : {})
          },
          { $set: { completedAt: new Date() } },
          { new: true }
        ).lean();

        if (!claimedRun) {
          return res.status(400).json({
            success: false,
            message: 'Daily Challenge session expired or already submitted.'
          });
        }

        const keys = claimedRun.questionKeys || [];
        questionCount = keys.length || questionCount;
        dateKey = claimedRun.dateKey || dateKey;
        dailySlot = claimedRun.dailySlot || dailySlot;

        const wallElapsedMs = Math.max(0, Date.now() - new Date(claimedRun.startedAt).getTime());
        let verifiedScore = 0;
        let verifiedCorrect = 0;
        let currentStreak = 0;
        let verifiedMaxStreak = 0;
        let verifiedTimeMs = 0;

        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const timeLimitMs = (Number(k.timeLimit) || 15) * 1000;
          const ans =
            answers.find(
              (a: any) =>
                a &&
                a.questionIndex !== null &&
                a.questionIndex !== undefined &&
                Number(a.questionIndex) === i
            ) || answers[i];
          const picked = typeof ans?.selectedOption === 'string' ? ans.selectedOption.trim() : '';

          if (!picked) {
            verifiedTimeMs += timeLimitMs;
            currentStreak = 0;
            continue;
          }

          const rawQMs = Number(ans?.timeTakenMs);
          const qMs = Number.isFinite(rawQMs)
            ? Math.min(timeLimitMs, Math.max(150, Math.round(rawQMs)))
            : timeLimitMs;
          verifiedTimeMs += qMs;

          if (picked === String(k.correctOption || '').trim()) {
            const speedRatio = Math.max(0, 1 - qMs / timeLimitMs);
            currentStreak += 1;
            const streakBonus = currentStreak >= 2 ? Math.min(250, (currentStreak - 1) * 50) : 0;
            verifiedScore += Math.round(500 + 500 * speedRatio) + streakBonus;
            verifiedCorrect += 1;
            if (currentStreak > verifiedMaxStreak) verifiedMaxStreak = currentStreak;
          } else {
            currentStreak = 0;
          }
        }

        const answeredCount = answers.filter((a: any) => typeof a?.selectedOption === 'string' && a.selectedOption.trim()).length;
        if (req.userId && answeredCount > 0 && wallElapsedMs < answeredCount * 120) {
          return res.status(400).json({
            success: false,
            message: 'Submission rejected by server timing verification.'
          });
        }

        score = verifiedScore;
        correctCount = verifiedCorrect;
        maxStreak = verifiedMaxStreak;
        totalAnswerTimeMs = verifiedTimeMs;
      }
    }

    let nickname = typeof rawNickname === 'string' && rawNickname.trim() ? rawNickname.trim().slice(0, 32) : 'Player';
    let avatar = typeof rawAvatar === 'string' ? rawAvatar.trim().slice(0, 300) : '';

    if (req.userId) {
      const u = await User.findById(req.userId).select('displayName avatarUrl');
      if (u) {
        if (!rawNickname) nickname = u.displayName;
        if (!avatar) avatar = u.avatarUrl || '';
      }
    }
    if (!avatar) {
      avatar = `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(nickname)}`;
    }

    const identityFilter: any = req.userId
      ? { user: new mongoose.Types.ObjectId(req.userId) }
      : guestId
        ? { guestId }
        : null;

    let previousHighScore = 0;
    if (identityFilter) {
      const prevBest = await SoloAttempt.findOne(identityFilter).sort({ score: -1 }).select('score').lean();
      previousHighScore = prevBest?.score || 0;
    }

    // Recompute rank authoritatively against any AI bot standings so client & DB always agree
    let finalPlayerRank = playerRank;
    let finalBeatAllBots = Boolean(beatAllBots);
    if (Array.isArray(rawBotStandings) && rawBotStandings.length > 0) {
      let betterBots = 0;
      for (const b of rawBotStandings) {
        const bScore = Math.max(0, Math.round(Number(b?.score) || 0));
        const bTime = Math.max(0, Math.round(Number(b?.totalAnswerTimeMs) || 0));
        if (bScore > score || (bScore === score && bTime < totalAnswerTimeMs)) {
          betterBots += 1;
        }
      }
      finalPlayerRank = 1 + betterBots;
      finalBeatAllBots = finalPlayerRank === 1;
    }

    const attempt = await SoloAttempt.create({
      ...(req.userId ? { user: req.userId } : {}),
      ...(guestId ? { guestId } : {}),
      nickname,
      avatar,
      mode,
      dateKey,
      ...(dailySlot ? { dailySlot } : {}),
      topic,
      difficulty,
      questionCount,
      correctCount,
      score,
      maxStreak,
      totalAnswerTimeMs,
      botCount,
      ...(botSkill ? { botSkill } : {}),
      playerRank: finalPlayerRank,
      beatAllBots: finalBeatAllBots
    });

    const isNewPersonalBest = score > previousHighScore && score > 0;

    let dailyStreak = 0;
    if (identityFilter) {
      const dailyDates = await SoloAttempt.distinct('dateKey', {
        ...identityFilter,
        mode: 'daily_challenge',
        dateKey: { $ne: null }
      });
      dailyStreak = computeDailyStreak(dailyDates.filter(Boolean) as string[], todayKey);
    }

    let myDailyRank: number | null = null;
    let totalDailyPlayers = 0;
    let todayBestScore = mode === 'daily_challenge' ? score : 0;
    if (mode === 'daily_challenge' && req.userId) {
      const rankedToday = await SoloAttempt.aggregate([
        { $match: { mode: 'daily_challenge', dateKey, user: { $ne: null }, score: { $gt: 0 } } },
        { $sort: { score: -1, totalAnswerTimeMs: 1, createdAt: 1 } },
        { $group: { _id: '$user', score: { $first: '$score' }, totalAnswerTimeMs: { $first: '$totalAnswerTimeMs' } } },
        { $sort: { score: -1, totalAnswerTimeMs: 1 } }
      ]);
      totalDailyPlayers = rankedToday.length;
      const idx = rankedToday.findIndex((r: any) => String(r._id) === String(req.userId));
      myDailyRank = idx >= 0 ? idx + 1 : null;
      if (idx >= 0) todayBestScore = rankedToday[idx].score;
    }

    return res.status(201).json({
      success: true,
      attemptId: String(attempt._id),
      isNewPersonalBest,
      previousHighScore,
      newHighScore: Math.max(previousHighScore, score),
      dailyStreak,
      verifiedScore: score,
      verifiedCorrectCount: correctCount,
      verifiedMaxStreak: maxStreak,
      verifiedTotalTimeMs: totalAnswerTimeMs,
      verifiedPlayerRank: finalPlayerRank,
      myDailyRank,
      totalDailyPlayers,
      todayBestScore
    });
  } catch (error: any) {
    return sendServerError(res, error, 'completeSoloGame');
  }
};
