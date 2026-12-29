import { Request, Response } from 'express';
import { GameSession } from '../models/GameSession';
import { AuthRequest } from '../middlewares/authMiddleware';
import { getGlobalConfig } from '../models/AppConfig';
import { getMaxHostedPlayers, normalizeHostingTiers } from '../utils/hostingPricing';
import { sendServerError } from '../middlewares/errorHandler';
import { getSessionQuestions, rankJackpotPlayers } from '../services/jackpotService';

// Public, read-only room metadata for WhatsApp / Open Graph social link previews.
// Exposes zero sensitive host/player PII — only the room title, PIN, question count,
// and (for Jackpot/Creator rooms) prize label, entry cost, and schedule.
export const getPublicRoomShareMeta = async (req: Request, res: Response) => {
  try {
    const rawPin = String(req.params.pin || '').replace(/[^0-9]/g, '');
    if (rawPin.length < 4 || rawPin.length > 8) {
      return res.status(400).json({ success: false, message: 'Invalid room PIN' });
    }

    const session: any = await GameSession.findOne({ gamePin: rawPin })
      .sort({ createdAt: -1 })
      .populate('quiz', 'title questions')
      .lean();

    if (!session) {
      return res.status(404).json({ success: false, message: 'Room not found' });
    }

    const questions = getSessionQuestions(session, session.quiz);
    const isJackpot = Boolean(session.isJackpot);
    const title = isJackpot
      ? (session.jackpot?.title || session.quiz?.title || 'Live Jackpot Trivia')
      : (session.quiz?.title || 'Live Quiz Session');

    res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=30');
    return res.status(200).json({
      success: true,
      room: {
        gamePin: session.gamePin,
        title,
        isJackpot,
        roomCategory: isJackpot ? (session.jackpot?.roomCategory || 'jackpot') : 'standard',
        prizeLabel: isJackpot ? (session.jackpot?.prizeLabel || '') : '',
        entryCostCoins: isJackpot ? Number(session.jackpot?.entryCostCoins ?? 0) : 0,
        playerLimit: Number(session.playerLimit || 10),
        totalQuestions: questions.length,
        scheduledAt: isJackpot ? (session.jackpot?.scheduledAt || null) : (session.scheduledAt || null),
        state: session.state
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getPublicRoomShareMeta');
  }
};

// Public pre-flight check for a standard game PIN before a guest picks avatar/nickname.
// Blocks latecomers immediately once a quiz has started, is full, or is locked by host.
export const checkPublicRoomPin = async (req: Request, res: Response) => {
  try {
    const cleanPin = String(req.params.pin || '').replace(/[^0-9]/g, '');
    if (cleanPin.length < 5 || cleanPin.length > 6) {
      return res.status(404).json({ success: false, message: 'No active quiz room found for this PIN.' });
    }

    const session: any = await GameSession.findOne({
      gamePin: cleanPin,
      isJackpot: { $ne: true },
      state: { $nin: ['FINISHED', 'CANCELLED'] }
    })
      .sort({ createdAt: -1 })
      .populate('quiz', 'title questions')
      .lean();

    if (!session) {
      return res.status(404).json({ success: false, message: 'No active quiz room found for this PIN.' });
    }

    const playerCount = Array.isArray(session.players) ? session.players.length : 0;
    const playerLimit = Number(session.playerLimit || 10);

    if (session.state !== 'LOBBY') {
      return res.status(403).json({
        success: false,
        code: 'QUIZ_ALREADY_STARTED',
        started: true,
        message: 'This quiz has already started and is now closed to new players.'
      });
    }

    if (session.isLocked) {
      return res.status(403).json({
        success: false,
        code: 'ROOM_LOCKED',
        locked: true,
        message: 'This quiz lobby has been locked by the host.'
      });
    }

    if (playerCount >= playerLimit) {
      return res.status(400).json({
        success: false,
        code: 'ROOM_FULL',
        isFull: true,
        message: `This room is full (${playerCount}/${playerLimit} players).`
      });
    }

    return res.status(200).json({
      success: true,
      room: {
        gamePin: session.gamePin,
        title: session.quiz?.title || 'Live Quiz Session',
        totalQuestions: Array.isArray(session.quiz?.questions) ? session.quiz.questions.length : 0,
        playerCount,
        playerLimit,
        scheduledAt: session.scheduledAt || null
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'checkPublicRoomPin');
  }
};

// Retrieve currently active / scheduled non-Jackpot rooms hosted by the authenticated user
export const getActiveHostedRooms = async (req: AuthRequest, res: Response) => {
  try {
    const hostId = req.userId;
    const sessions = await GameSession.find({
      host: hostId,
      isJackpot: { $ne: true },
      state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
    })
      .populate('quiz', 'title questions')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const rooms = sessions.map((s: any) => ({
      id: String(s._id),
      gamePin: s.gamePin,
      quizTitle: s.quiz?.title || 'Quiz Session',
      totalQuestions: Array.isArray(s.quiz?.questions) ? s.quiz.questions.length : 0,
      playerCount: Array.isArray(s.players) ? s.players.length : 0,
      playerLimit: s.playerLimit || 10,
      state: s.state,
      chatEnabled: s.chatEnabled !== false,
      autoNext: Boolean(s.autoNext),
      autoNextDelaySeconds: s.autoNextDelaySeconds || 5,
      isLocked: Boolean(s.isLocked),
      scheduledAt: s.scheduledAt || null,
      createdAt: s.createdAt
    }));

    return res.status(200).json({ success: true, rooms });
  } catch (error: any) {
    return sendServerError(res, error, 'getActiveHostedRooms');
  }
};

// Retrieve current platform pricing: flat room-size hosting tiers and the coin exchange rate
export const getHostingPricing = async (req: AuthRequest, res: Response) => {
  try {
    const config = await getGlobalConfig();
    const hostingTiers = normalizeHostingTiers(config.hostingTiers);
    return res.status(200).json({
      success: true,
      pricing: {
        hostingTiers,
        freeTierLimit: config.freeTierLimit,
        maxHostedPlayers: getMaxHostedPlayers(hostingTiers),
        coinPrice: config.coinPrice,
        aiGenerationCoinCost: config.aiGenerationCoinCost
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getHostingPricing');
  }
};

// Retrieve completed game sessions hosted by the current user (paginated)
export const getGameHistory = async (req: AuthRequest, res: Response) => {
  try {
    const hostId = req.userId;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string, 10) || 10));

    // Only normal (non-Jackpot) hosted quizzes appear in Host Game History;
    // Jackpot Rooms have their own dedicated history & Top 5 winners view.
    const filter = { host: hostId, state: 'FINISHED' as const, isJackpot: { $ne: true } };
    const totalCount = await GameSession.countDocuments(filter);

    const sessions = await GameSession.find(filter)
      .populate('quiz', 'title questions')
      .sort({ finishedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const formattedHistory = sessions.map((session: any) => {
      const questions = getSessionQuestions(session, session.quiz);
      const rankedPlayers = session.isJackpot
        ? rankJackpotPlayers(session.players, questions).map((entry) => entry.player)
        : [...session.players].sort((a, b) => b.score - a.score);

      return {
        id: session._id,
        gamePin: session.gamePin,
        quizTitle: session.isJackpot
          ? `${session.jackpot?.title || 'Jackpot Room'} (Jackpot)`
          : (session.quiz ? session.quiz.title : 'Deleted Quiz'),
        isJackpot: !!session.isJackpot,
        totalQuestions: questions.length,
        playerCount: session.players.length,
        players: rankedPlayers.map((player, index) => ({
          rank: index + 1,
          nickname: player.nickname,
          avatar: player.avatar,
          score: player.score
        })),
        createdAt: session.createdAt,
        finishedAt: session.finishedAt
      };
    });

    return res.status(200).json({
      success: true,
      count: formattedHistory.length,
      history: formattedHistory,
      page,
      limit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / limit))
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getGameHistory');
  }
};

// Delete a single hosted game session from the current user's history
export const deleteGameHistory = async (req: AuthRequest, res: Response) => {
  try {
    const hostId = req.userId;
    const { id } = req.params;

    const session = await GameSession.findById(id);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session history entry not found' });
    }

    if (session.host.toString() !== hostId) {
      return res.status(403).json({ success: false, message: 'Access Denied: You are not the host of this session' });
    }

    if (session.isJackpot) {
      return res.status(400).json({ success: false, message: 'Jackpot Room records are managed in Jackpot Rooms and cannot be deleted from normal game history.' });
    }

    if (session.state !== 'FINISHED') {
      return res.status(400).json({ success: false, message: 'Only finished sessions can be removed from history' });
    }

    await GameSession.findByIdAndDelete(id);
    return res.status(200).json({ success: true, message: 'Session removed from history' });
  } catch (error: any) {
    return sendServerError(res, error, 'deleteGameHistory');
  }
};
