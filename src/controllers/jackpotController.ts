import { Response } from 'express';
import mongoose from 'mongoose';
import { Quiz } from '../models/Quiz';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { AuthRequest } from '../middlewares/authMiddleware';
import { sendServerError } from '../middlewares/errorHandler';
import { generateQuizQuestions, isAiGenerationConfigured, QuizDifficulty } from '../services/aiQuizService';
import {
  buildRandomizedQuestions,
  cancelAndRefundJackpotRoom,
  emitJackpotLiveUpdate,
  serializeLiveJackpotRoom
} from '../services/jackpotService';
import { emitAdminTransaction, emitWalletUpdate } from '../utils/adminEvents';
import {
  sendJackpotEntryEmail,
  sendJackpotEventAnnouncementEmail,
  sendJackpotSuperAdminAlertEmail
} from '../services/emailService';
import { notifyJackpotRoomUpdated, sendPushToAllSubscribed } from '../services/pushService';
import { env } from '../config/env';
import {
  forceCloseActiveRoom,
  registerActiveRoom,
  syncPaidJackpotPlayerToActiveRoom,
  syncUpdatedJackpotLobbyRoom
} from '../sockets/gameSocket';

const MAX_TITLE_LENGTH = 120;
const MAX_PRIZE_LABEL_LENGTH = 120;
const MAX_QUESTIONS = 100;
const MAX_QUESTION_TEXT_LENGTH = 500;
const MAX_OPTIONS_PER_QUESTION = 8;
const MAX_OPTION_TEXT_LENGTH = 200;
const AI_DIFFICULTIES: QuizDifficulty[] = ['easy', 'medium', 'hard'];

const validateJackpotQuestions = (questions: any, defaultTimeLimit: number): string | null => {
  if (!Array.isArray(questions) || questions.length === 0) {
    return 'At least one question is required';
  }
  if (questions.length > MAX_QUESTIONS) {
    return `A Jackpot Room cannot have more than ${MAX_QUESTIONS} questions`;
  }
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > MAX_QUESTION_TEXT_LENGTH) {
      return `Question #${i + 1} must have text under ${MAX_QUESTION_TEXT_LENGTH} characters`;
    }
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > MAX_OPTIONS_PER_QUESTION) {
      return `Question #${i + 1} must have between 2 and ${MAX_OPTIONS_PER_QUESTION} options`;
    }
    if (q.options.some((opt: any) => typeof opt !== 'string' || !opt.trim() || opt.length > MAX_OPTION_TEXT_LENGTH)) {
      return `Each option in Question #${i + 1} must be non-empty and under ${MAX_OPTION_TEXT_LENGTH} characters`;
    }
    const trimmedOpts = q.options.map((o: string) => o.trim());
    if (new Set(trimmedOpts.map((o: string) => o.toLowerCase())).size !== trimmedOpts.length) {
      return `Question #${i + 1} contains duplicate answer options`;
    }
    if (typeof q.correctOption !== 'string' || !trimmedOpts.includes(q.correctOption.trim())) {
      return `The correct option for Question #${i + 1} must match one of the choices`;
    }
    const t = q.timeLimit !== undefined ? Number(q.timeLimit) : defaultTimeLimit;
    if (!Number.isFinite(t) || t < 5 || t > 120) {
      return `Timer for Question #${i + 1} must be between 5 and 120 seconds`;
    }
  }
  return null;
};

const generateUniqueGamePin = async (): Promise<string> => {
  let gamePin = Math.floor(100000 + Math.random() * 900000).toString();
  let existing = await GameSession.findOne({ gamePin, state: { $nin: ['FINISHED', 'CANCELLED'] } });
  while (existing) {
    gamePin = Math.floor(100000 + Math.random() * 900000).toString();
    existing = await GameSession.findOne({ gamePin, state: { $nin: ['FINISHED', 'CANCELLED'] } });
  }
  return gamePin;
};

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseCashLabelNaira = (label: string): number => {
  const trimmed = String(label || '').trim();
  if (!trimmed) return 0;
  const pureNumeric = trimmed.replace(/[,\s]/g, '');
  const pureMatch = pureNumeric.match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
  if (pureMatch) {
    let val = parseFloat(pureMatch[1]);
    if (!Number.isFinite(val) || val <= 0) return 0;
    const s = (pureMatch[2] || '').toLowerCase();
    if (s === 'k') val *= 1000;
    if (s === 'm') val *= 1000000;
    return Math.round(val);
  }
  const currencyMatch = trimmed.match(/(?:₦|ngn\s*|naira\s*)(\d[\d,]*(?:\.\d+)?)\s*([km])?\b|(\d[\d,]*(?:\.\d+)?)\s*([km])?\s*(?:ngn|naira)\b/i);
  if (currencyMatch) {
    const rawNum = (currencyMatch[1] || currencyMatch[3] || '').replace(/,/g, '');
    const suffix = (currencyMatch[2] || currencyMatch[4] || '').toLowerCase();
    let val = parseFloat(rawNum);
    if (!Number.isFinite(val) || val <= 0) return 0;
    if (suffix === 'k') val *= 1000;
    if (suffix === 'm') val *= 1000000;
    return Math.round(val);
  }
  return 0;
};

// 1. PUBLIC (optionalAuth): Get currently live Jackpot rooms for the "Jackpot Live" card
export const getLiveJackpotRooms = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;

    // Everyone sees rooms in LOBBY. Authenticated players who already paid
    // also see active (QUESTION_ACTIVE / SCOREBOARD) rooms they joined so they
    // can seamlessly re-enter if they closed their tab.
    const filter: any = userId
      ? {
          isJackpot: true,
          'jackpot.roomCategory': { $ne: 'creator' },
          $or: [
            { state: 'LOBBY', 'jackpot.isPrivate': { $ne: true } },
            { state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }, 'players.userId': userId }
          ]
        }
      : {
          isJackpot: true,
          'jackpot.roomCategory': { $ne: 'creator' },
          'jackpot.isPrivate': { $ne: true },
          state: 'LOBBY'
        };

    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    if (rawSearch) {
      const safe = escapeRegex(rawSearch);
      filter.$and = [
        {
          $or: [
            { 'jackpot.title': { $regex: safe, $options: 'i' } },
            { 'jackpot.prizeLabel': { $regex: safe, $options: 'i' } }
          ]
        }
      ];
    }

    const sessions = await GameSession.find(filter).sort({ createdAt: -1 }).limit(50);
    const rooms = sessions.map((s) => serializeLiveJackpotRoom(s, userId));

    return res.status(200).json({ success: true, rooms, totalCount: rooms.length });
  } catch (error: any) {
    return sendServerError(res, error, 'getLiveJackpotRooms');
  }
};

// 1B. PUBLIC INVITE LOOKUP (optionalAuth + rate-limited): Resolve a specific Official
// Jackpot Room (including Private / Invite-Only rooms) when an invited player opens
// the shared flyer link, scans the QR code, or enters the 6-digit Room PIN directly.
export const getJackpotInviteByPin = async (req: AuthRequest, res: Response) => {
  try {
    const cleanPin = String(req.params.pin || '').replace(/[^0-9]/g, '');
    if (cleanPin.length < 5 || cleanPin.length > 6) {
      return res.status(404).json({
        success: false,
        code: 'INVITE_NOT_FOUND',
        message: 'No active Jackpot Room found for this PIN.'
      });
    }

    const session = await GameSession.findOne({
      gamePin: cleanPin,
      isJackpot: true,
      'jackpot.roomCategory': { $ne: 'creator' },
      state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
    }).sort({ createdAt: -1 });

    if (!session || !session.jackpot) {
      return res.status(404).json({
        success: false,
        code: 'INVITE_NOT_FOUND',
        message: 'No active Jackpot Room found for this PIN.'
      });
    }

    const userId = req.userId;
    let serialized = serializeLiveJackpotRoom(session, userId, { includePinForInvite: true });

    // Belt-and-suspenders: if userId holds a paid JackpotEntry for this session even if
    // session.players didn't contain them (e.g. legacy partial state), restore their seat!
    if (userId && !serialized.hasJoined) {
      const paidEntry: any = await JackpotEntry.findOne({
        gameSession: session._id,
        user: userId,
        status: 'paid'
      }).lean();
      if (paidEntry) {
        const repairedPlayer = {
          socketId: '',
          userId: paidEntry.user,
          nickname: paidEntry.nickname,
          avatar: paidEntry.avatar || `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(paidEntry.nickname || 'Player')}`,
          score: 0,
          answers: [],
          totalAnswerTimeMs: 0,
          joinedAt: paidEntry.createdAt || new Date(),
          mutedInChat: false
        };
        session.players.push(repairedPlayer);
        await GameSession.updateOne(
          { _id: session._id, 'players.userId': { $ne: userId } },
          { $push: { players: repairedPlayer } }
        );
        serialized = serializeLiveJackpotRoom(session, userId, { includePinForInvite: true });
      }
    }

    if (session.state !== 'LOBBY' && !serialized.hasJoined) {
      return res.status(400).json({
        success: false,
        code: 'ROOM_ALREADY_STARTED',
        message: 'This Jackpot Room has already started and new entries are closed.'
      });
    }

    return res.status(200).json({
      success: true,
      room: serialized
    });
  } catch (error: any) {
    return sendServerError(res, error, 'getJackpotInviteByPin');
  }
};

// 2. PLAYER (protect): Atomically pay entry coins, claim seat, and join Jackpot Room
export const joinJackpotRoom = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId!;
    const { nickname: rawNickname, avatar: rawAvatar, gamePin: rawGamePin } = req.body || {};

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Account not found' });
    }

    if (user.isAdmin || user.isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Admin accounts cannot join Jackpot Rooms as players.'
      });
    }

    const session = await GameSession.findOne({ _id: id, isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' } });
    if (!session || !session.jackpot) {
      return res.status(404).json({ success: false, message: 'Jackpot Room not found' });
    }

    // Block duplicate joins — if this user already holds a paid seat, never
    // charge again and let the client know they are already registered.
    const existingEntry = await JackpotEntry.findOne({ gameSession: session._id, user: user._id });
    if (existingEntry) {
      if (existingEntry.status === 'paid') {
        const existingPlayer = session.players.find((p: any) => p.userId && String(p.userId) === String(user._id));
        return res.status(409).json({
          success: false,
          code: 'ALREADY_JOINED',
          alreadyJoined: true,
          message: 'You have already joined this Jackpot Room.',
          gamePin: session.gamePin,
          nickname: existingPlayer?.nickname || existingEntry.nickname,
          avatar: existingPlayer?.avatar || existingEntry.avatar,
          state: session.state,
          jackpot: {
            id: String(session._id),
            title: session.jackpot.title,
            isPrivate: Boolean(session.jackpot.isPrivate),
            prizeType: session.jackpot.prizeType || 'cash',
            prizeLabel: session.jackpot.prizeLabel,
            winnerCount: session.jackpot.winnerCount || 5,
            prizeBreakdown: session.jackpot.prizeBreakdown || [],
            entryCostCoins: session.jackpot.entryCostCoins,
            playerLimit: session.playerLimit,
            scheduledAt: session.jackpot.scheduledAt || null
          }
        });
      }
      return res.status(403).json({
        success: false,
        message: 'Your entry for this Jackpot Room was previously removed and refunded.'
      });
    }

    if (session.state !== 'LOBBY') {
      return res.status(400).json({
        success: false,
        message: 'This Jackpot Room has already started or ended.'
      });
    }

    // Private / Invite-Only rooms require proof of the 6-digit Room PIN from the invite flyer/link
    if (session.jackpot.isPrivate) {
      const suppliedPin = typeof rawGamePin === 'string' ? rawGamePin.replace(/[^0-9]/g, '') : '';
      if (!suppliedPin || suppliedPin !== session.gamePin) {
        return res.status(403).json({
          success: false,
          code: 'PRIVATE_INVITE_REQUIRED',
          message: 'This is a Private Invite-Only Jackpot Room. Please join using the invite flyer link, QR code, or 6-digit Room PIN shared by the Admin.'
        });
      }
    }

    const entryCost = Math.max(0, Math.floor(session.jackpot.entryCostCoins));
    const chosenNickname = (typeof rawNickname === 'string' && rawNickname.trim())
      ? rawNickname.trim().slice(0, 20)
      : user.displayName.trim().slice(0, 20);
    const chosenAvatar = (typeof rawAvatar === 'string' && rawAvatar.trim())
      ? rawAvatar.trim()
      : (user.avatarUrl || `https://api.dicebear.com/7.x/adventurer/svg?seed=${encodeURIComponent(chosenNickname)}`);

    if (chosenNickname.length < 2) {
      return res.status(400).json({ success: false, message: 'Nickname must be at least 2 characters' });
    }

    // Check nickname collision with other players already in the room
    const nickCollision = session.players.some(
      (p: any) => p.nickname.toLowerCase() === chosenNickname.toLowerCase()
    );
    if (nickCollision) {
      return res.status(400).json({ success: false, message: 'That nickname is already taken in this room. Try another.' });
    }

    // Step 1: Atomically claim a seat slot on GameSession (enforces playerLimit & LOBBY state)
    const reservedSession = await GameSession.findOneAndUpdate(
      {
        _id: session._id,
        isJackpot: true,
        state: 'LOBBY',
        $expr: { $lt: ['$jackpot.paidSeatsCount', '$playerLimit'] },
        'players.userId': { $ne: user._id }
      },
      { $inc: { 'jackpot.paidSeatsCount': 1 } },
      { new: true }
    );

    if (!reservedSession) {
      const latest = await GameSession.findById(session._id);
      if (!latest || latest.state !== 'LOBBY') {
        return res.status(400).json({ success: false, message: 'This Jackpot Room is no longer open.' });
      }
      const alreadyIn = latest.players.some((p: any) => p.userId && String(p.userId) === String(user._id));
      if (alreadyIn) {
        return res.status(409).json({ success: false, code: 'ALREADY_JOINED', message: 'You have already joined this Jackpot Room.' });
      }
      return res.status(400).json({
        success: false,
        code: 'ROOM_FULL',
        message: 'Room full! This Jackpot Room has reached its player limit.'
      });
    }

    // Step 2: Claim unique JackpotEntry record before touching coins (blocks concurrent double-joins)
    let entry;
    try {
      entry = await JackpotEntry.create({
        gameSession: session._id,
        user: user._id,
        nickname: chosenNickname,
        avatar: chosenAvatar,
        coinsPaid: entryCost,
        status: 'paid'
      });
    } catch (err: any) {
      await GameSession.updateOne(
        { _id: session._id, 'jackpot.paidSeatsCount': { $gt: 0 } },
        { $inc: { 'jackpot.paidSeatsCount': -1 } }
      );
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          code: 'ALREADY_JOINED',
          message: 'You have already joined this Jackpot Room.'
        });
      }
      throw err;
    }

    // Step 3: Atomically deduct coins from User wallet
    let remainingCoins = user.coins;
    const io = req.app.get('socketio');

    if (entryCost > 0) {
      const deductedUser = await User.findOneAndUpdate(
        { _id: user._id, coins: { $gte: entryCost } },
        { $inc: { coins: -entryCost } },
        { new: true }
      );

      if (!deductedUser) {
        // Roll back seat & entry atomically
        await JackpotEntry.deleteOne({ _id: entry._id });
        await GameSession.updateOne(
          { _id: session._id, 'jackpot.paidSeatsCount': { $gt: 0 } },
          { $inc: { 'jackpot.paidSeatsCount': -1 } }
        );
        const freshUser = await User.findById(user._id).select('coins');
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_COINS',
          message: `Insufficient coins. Entry costs ${entryCost} coins, and you currently have ${freshUser?.coins ?? 0} coins.`
        });
      }

      remainingCoins = deductedUser.coins;

      // Step 4: Record WalletTransaction with deterministic unique reference
      try {
        const txn = await WalletTransaction.create({
          user: user._id,
          type: 'jackpot_entry',
          amountMoney: 0,
          coinsChange: -entryCost,
          description: `Joined Jackpot Room "${session.jackpot.title}" (${session.jackpot.prizeLabel})`,
          reference: `jackpot_entry:${session._id}:${user._id}`,
          status: 'completed'
        });
        emitAdminTransaction(io, txn);
      } catch (txnErr: any) {
        if (txnErr.code !== 11000) {
          console.error('Jackpot WalletTransaction error:', txnErr);
        }
      }

      emitWalletUpdate(io, String(user._id), { coins: remainingCoins });
    }

    if (user.email) {
      sendJackpotEntryEmail({
        to: user.email,
        name: user.displayName || chosenNickname,
        roomTitle: session.jackpot.title,
        prizeLabel: session.jackpot.prizeLabel,
        coinsPaid: entryCost
      }).catch(() => {});
    }

    // Step 5: Persist player on GameSession and sync live Socket.IO room cache
    const newPlayer = {
      socketId: '',
      userId: user._id,
      nickname: chosenNickname,
      avatar: chosenAvatar,
      score: 0,
      answers: [],
      totalAnswerTimeMs: 0,
      joinedAt: new Date(),
      mutedInChat: false
    };

    const updatedSession = await GameSession.findByIdAndUpdate(
      session._id,
      { $push: { players: newPlayer } },
      { new: true }
    );

    await syncPaidJackpotPlayerToActiveRoom(io, session.gamePin, newPlayer);
    emitJackpotLiveUpdate(io);

    const playersList = (updatedSession?.players || [newPlayer]).map((p: any) => ({
      nickname: p.nickname,
      avatar: p.avatar
    }));

    return res.status(200).json({
      success: true,
      message: entryCost > 0
        ? `Joined Jackpot Room! ${entryCost} coins deducted.`
        : 'Joined Jackpot Room!',
      gamePin: session.gamePin,
      nickname: chosenNickname,
      avatar: chosenAvatar,
      players: playersList,
      chatEnabled: session.chatEnabled !== false,
      remainingCoins,
      jackpot: {
        id: String(session._id),
        title: session.jackpot.title,
        isPrivate: Boolean(session.jackpot.isPrivate),
        prizeType: session.jackpot.prizeType || 'cash',
        prizeLabel: session.jackpot.prizeLabel,
        winnerCount: session.jackpot.winnerCount || 5,
        prizeBreakdown: session.jackpot.prizeBreakdown || [],
        entryCostCoins: entryCost,
        playerLimit: session.playerLimit,
        scheduledAt: session.jackpot.scheduledAt || null
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'joinJackpotRoom');
  }
};

// 3. ADMIN: Generate Jackpot questions with AI (0 coin cost for admins, returned for review/edit)
export const adminGenerateJackpotQuestions = async (req: AuthRequest, res: Response) => {
  try {
    const { topic, description, numQuestions, difficulty, defaultTimeLimit } = req.body || {};

    if (!topic || typeof topic !== 'string' || !topic.trim() || topic.length > 200) {
      return res.status(400).json({ success: false, message: 'Topic is required and must be under 200 characters' });
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 1000)) {
      return res.status(400).json({ success: false, message: 'Description must be under 1000 characters' });
    }
    const count = Number(numQuestions);
    if (!Number.isInteger(count) || count < 1 || count > 25) {
      return res.status(400).json({ success: false, message: 'Number of questions must be an integer between 1 and 25' });
    }
    if (typeof difficulty !== 'string' || !AI_DIFFICULTIES.includes(difficulty as QuizDifficulty)) {
      return res.status(400).json({ success: false, message: 'Difficulty must be easy, medium, or hard' });
    }
    if (!isAiGenerationConfigured()) {
      return res.status(503).json({ success: false, message: 'AI quiz generation is not configured on the server.' });
    }

    const generated = await generateQuizQuestions({
      topic: topic.trim(),
      description: typeof description === 'string' ? description.trim() : '',
      numQuestions: count,
      difficulty: difficulty as QuizDifficulty,
      usageFeature: 'jackpot_quiz',
      userId: req.userId
    });

    const timerOverride = Number(defaultTimeLimit);
    const hasTimerOverride = Number.isFinite(timerOverride) && timerOverride >= 5 && timerOverride <= 120;

    const questions = generated.map((q) => ({
      ...q,
      timeLimit: hasTimerOverride ? Math.floor(timerOverride) : q.timeLimit
    }));

    return res.status(200).json({
      success: true,
      message: `Generated ${questions.length} questions — review and edit before creating the Jackpot Room.`,
      questions
    });
  } catch (error: any) {
    console.error('adminGenerateJackpotQuestions failed:', error);
    return res.status(502).json({
      success: false,
      message: error?.message || 'AI question generation failed. Please try again.'
    });
  }
};

// 4. ADMIN: Create and open a live Jackpot Room (no hosting coin charge for admin)
export const adminCreateJackpotRoom = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = req.userId!;
    const {
      title,
      isPrivate: rawIsPrivate,
      prizeType: rawPrizeType,
      prizeLabel,
      winnerCount,
      prizeBreakdown,
      playerLimit,
      entryCostCoins,
      defaultTimeLimit,
      autoNext,
      autoNextDelaySeconds,
      scheduledAt,
      notifyPlayers,
      questions
    } = req.body || {};

    if (!title || typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
      return res.status(400).json({ success: false, message: `Title is required and must be under ${MAX_TITLE_LENGTH} characters` });
    }

    const parsedIsPrivate = Boolean(rawIsPrivate);
    const requestedPrizeType: 'cash' | 'item' = rawPrizeType === 'item' ? 'item' : 'cash';

    // Optional selectable winner count (1..5, default 5) + optional per-rank Naira breakdown
    // (purely informational for players & flyers on main; prizes are paid outside the app by admin).
    const parsedWinnerCount = winnerCount !== undefined ? Number(winnerCount) : 5;
    if (!Number.isInteger(parsedWinnerCount) || parsedWinnerCount < 1 || parsedWinnerCount > 5) {
      return res.status(400).json({ success: false, message: 'Number of winners must be between 1 and 5' });
    }

    const rawPrizeLabel = typeof prizeLabel === 'string' ? prizeLabel.trim().slice(0, MAX_PRIZE_LABEL_LENGTH) : '';
    let cleanBreakdown: Array<{ rank: number; amountNaira: number }> = [];
    let resolvedPrizeLabel = rawPrizeLabel;

    if (requestedPrizeType === 'item') {
      if (rawPrizeLabel.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Please describe the Gift / Item / Voucher prize (e.g. "1 Sharwama & Cold Drink" or "10GB Data Bundle")'
        });
      }
      if (/^[₦$]?\s*\d[\d,\s]*(\.\d+)?\s*[km]?$/i.test(rawPrizeLabel)) {
        return res.status(400).json({
          success: false,
          message: 'For pure cash amounts, select "Cash Prize (₦)" instead of "Gift / Item / Voucher"'
        });
      }
      cleanBreakdown = [];
      resolvedPrizeLabel = rawPrizeLabel;
    } else {
      if (Array.isArray(prizeBreakdown) && prizeBreakdown.length > 0) {
        const slice = prizeBreakdown.slice(0, parsedWinnerCount);
        for (let i = 0; i < slice.length; i++) {
          const amt = Math.round(Number(slice[i]?.amountNaira || 0));
          if (Number.isFinite(amt) && amt > 0 && amt <= 25_000_000) {
            cleanBreakdown.push({ rank: i + 1, amountNaira: amt });
          }
        }
      }

      const breakdownTotalNaira = cleanBreakdown.reduce((sum, b) => sum + b.amountNaira, 0);
      const strippedNumeric = rawPrizeLabel.replace(/[₦$,\s]/g, '');
      const isMismatchedNumericLabel =
        breakdownTotalNaira > 0 &&
        Boolean(strippedNumeric) &&
        /^\d+(\.\d+)?$/.test(strippedNumeric) &&
        Math.round(Number(strippedNumeric)) !== breakdownTotalNaira;

      resolvedPrizeLabel =
        (!rawPrizeLabel || isMismatchedNumericLabel) && breakdownTotalNaira > 0
          ? `₦${breakdownTotalNaira.toLocaleString('en-NG')} Cash Prize`
          : rawPrizeLabel;

      if (!resolvedPrizeLabel) {
        return res.status(400).json({ success: false, message: `Jackpot prize label/amount is required and must be under ${MAX_PRIZE_LABEL_LENGTH} characters` });
      }
    }

    const parsedLimit = Number(playerLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 2 || parsedLimit > 1000) {
      return res.status(400).json({ success: false, message: 'Player limit must be an integer between 2 and 1000' });
    }

    const parsedEntryCost = entryCostCoins === undefined ? 3 : Number(entryCostCoins);
    if (!Number.isInteger(parsedEntryCost) || parsedEntryCost < 0 || parsedEntryCost > 1000) {
      return res.status(400).json({ success: false, message: 'Entry cost must be a whole number between 0 and 1000 coins' });
    }

    const parsedTimer = defaultTimeLimit === undefined ? 15 : Number(defaultTimeLimit);
    if (!Number.isInteger(parsedTimer) || parsedTimer < 5 || parsedTimer > 120) {
      return res.status(400).json({ success: false, message: 'Timer per question must be between 5 and 120 seconds' });
    }

    const parsedAutoNext = Boolean(autoNext);
    const rawAutoDelay = autoNextDelaySeconds === undefined ? 5 : Number(autoNextDelaySeconds);
    const parsedAutoNextDelay = Number.isFinite(rawAutoDelay)
      ? Math.min(15, Math.max(3, Math.round(rawAutoDelay)))
      : 5;
    let parsedScheduledAt: Date | undefined;
    if (scheduledAt !== undefined && scheduledAt !== null && String(scheduledAt).trim() !== '') {
      const dt = new Date(scheduledAt);
      if (Number.isNaN(dt.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid event date & time' });
      }
      const maxFutureMs = 365 * 24 * 60 * 60 * 1000;
      if (dt.getTime() > Date.now() + maxFutureMs) {
        return res.status(400).json({ success: false, message: 'Event date cannot be more than 1 year in the future' });
      }
      parsedScheduledAt = dt;
    }

    const qError = validateJackpotQuestions(questions, parsedTimer);
    if (qError) {
      return res.status(400).json({ success: false, message: qError });
    }

    const adminUser = await User.findById(adminId);
    if (!adminUser || (!adminUser.isAdmin && !adminUser.isSuperAdmin)) {
      return res.status(403).json({ success: false, message: 'Admin privileges required' });
    }

    const cleanQuestions = questions.map((q: any) => ({
      question: q.question.trim(),
      options: q.options.map((o: string) => o.trim()),
      correctOption: q.correctOption.trim(),
      timeLimit: q.timeLimit !== undefined ? Math.floor(Number(q.timeLimit)) : parsedTimer
    }));

    // Persist backing Quiz document (unpublished, owned by admin) so existing
    // GameSession.quiz population and host history work seamlessly.
    const quiz = await Quiz.create({
      title: title.trim(),
      description: `Jackpot Room — Prize: ${resolvedPrizeLabel}`,
      creator: adminId,
      questions: cleanQuestions,
      isDefault: false,
      isJackpot: true
    });

    const gamePin = await generateUniqueGamePin();
    const randomizedQuestions = buildRandomizedQuestions(cleanQuestions, parsedTimer);

    const session = await GameSession.create({
      gamePin,
      host: adminId,
      quiz: quiz._id,
      state: 'LOBBY',
      currentQuestionIndex: 0,
      backgroundMusic: 'off',
      playerLimit: parsedLimit,
      chatEnabled: true,
      autoNext: parsedAutoNext,
      autoNextDelaySeconds: parsedAutoNextDelay,
      players: [],
      isJackpot: true,
      jackpot: {
        title: title.trim(),
        isPrivate: parsedIsPrivate,
        prizeType: requestedPrizeType,
        prizeLabel: resolvedPrizeLabel,
        winnerCount: parsedWinnerCount,
        ...(cleanBreakdown.length > 0 ? { prizeBreakdown: cleanBreakdown } : {}),
        entryCostCoins: parsedEntryCost,
        paidSeatsCount: 0,
        defaultTimeLimit: parsedTimer,
        ...(parsedScheduledAt ? { scheduledAt: parsedScheduledAt } : {}),
        winners: []
      },
      randomizedQuestions
    });

    const sessionObj: any = session.toObject();
    sessionObj.hostDisplayName = adminUser.displayName;
    await registerActiveRoom(gamePin, sessionObj, quiz);

    const io = req.app.get('socketio');
    if (!parsedIsPrivate) {
      emitJackpotLiveUpdate(io);
    }

    // Dispatch role-aware ZeptoMail notifications asynchronously so creation returns immediately:
    // 1. For Public rooms only (!parsedIsPrivate), active non-admin users receive the Player Event Announcement (when notifyPlayers !== false).
    //    Private / Invite-Only rooms NEVER send global email blasts or global push notifications.
    // 2. If created by a Jackpot Admin (not Super Admin), Super Admin(s) receive a separate Oversight Alert.
    //    If created by a Super Admin, Jackpot Admins are NOT notified.
    const shouldNotifyPlayers = !parsedIsPrivate && notifyPlayers !== false;
    const creatorIsSuperAdmin = Boolean(adminUser.isSuperAdmin);
    const publicBaseUrl = env.CLIENT_URL.replace(/\/+$/, '');
    const joinUrl = `${publicBaseUrl}/join/jackpot/${gamePin}`;
    const adminUrl = `${publicBaseUrl}/admin/jackpot`;

    void (async () => {
      try {
        if (shouldNotifyPlayers) {
          // Send off-app PWA Push Notification to opted-in players immediately
          void sendPushToAllSubscribed(
            {
              title: `🏆 New Live Jackpot: ${session.jackpot!.title}`,
              body: `Prize: ${session.jackpot!.prizeLabel} • Tap to reserve your seat before it fills up!`,
              url: `/join/jackpot/${gamePin}`,
              tag: `jackpot-new-${gamePin}`,
              renotify: true
            },
            'jackpotAlerts',
            { excludeAdmins: true }
          ).catch((pushErr) => console.error('[JackpotPush] New room push error:', pushErr));

          const activePlayers = await User.find({
            status: 'active',
            emailVerified: { $ne: false },
            isAdmin: { $ne: true },
            isSuperAdmin: { $ne: true }
          }).select('displayName email');

          const BATCH_SIZE = 15;
          for (let i = 0; i < activePlayers.length; i += BATCH_SIZE) {
            const batch = activePlayers.slice(i, i + BATCH_SIZE);
            await Promise.allSettled(
              batch.map((player) =>
                sendJackpotEventAnnouncementEmail({
                  to: player.email,
                  name: player.displayName || 'Player',
                  roomTitle: session.jackpot!.title,
                  prizeLabel: session.jackpot!.prizeLabel,
                  entryCostCoins: session.jackpot!.entryCostCoins,
                  playerLimit: session.playerLimit,
                  scheduledAt: session.jackpot?.scheduledAt || null,
                  joinUrl
                })
              )
            );
            if (i + BATCH_SIZE < activePlayers.length) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
        }

        // Only alert Super Admins when a Jackpot Admin hosts/creates the event
        if (!creatorIsSuperAdmin) {
          const superAdmins = await User.find({
            isSuperAdmin: true,
            status: { $ne: 'suspended' }
          }).select('displayName email');

          await Promise.allSettled(
            superAdmins.map((sa) =>
              sendJackpotSuperAdminAlertEmail({
                to: sa.email,
                superAdminName: sa.displayName || 'Super Admin',
                hostName: adminUser.displayName,
                hostEmail: adminUser.email,
                roomTitle: session.jackpot!.title,
                gamePin,
                prizeLabel: session.jackpot!.prizeLabel,
                entryCostCoins: session.jackpot!.entryCostCoins,
                playerLimit: session.playerLimit,
                scheduledAt: session.jackpot?.scheduledAt || null,
                adminUrl
              })
            )
          );
        }
      } catch (notifyErr) {
        console.error('[JackpotNotify] Background email notification error:', notifyErr);
      }
    })();

    return res.status(201).json({
      success: true,
      message: 'Jackpot Event published! Share your promo flyer or open the host lobby whenever you are ready.',
      room: {
        id: String(session._id),
        gamePin,
        title: session.jackpot!.title,
        isPrivate: parsedIsPrivate,
        prizeType: session.jackpot!.prizeType || 'cash',
        prizeLabel: session.jackpot!.prizeLabel,
        winnerCount: session.jackpot!.winnerCount || 5,
        prizeBreakdown: session.jackpot!.prizeBreakdown || [],
        entryCostCoins: session.jackpot!.entryCostCoins,
        playerLimit: session.playerLimit,
        totalQuestions: randomizedQuestions.length,
        defaultTimeLimit: parsedTimer,
        autoNext: parsedAutoNext,
        autoNextDelaySeconds: parsedAutoNextDelay,
        scheduledAt: session.jackpot?.scheduledAt || null,
        state: session.state,
        chatEnabled: session.chatEnabled
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminCreateJackpotRoom');
  }
};

// 5. ADMIN: List Jackpot rooms (Super Admin sees all; Jackpot Admin sees only their own)
// Supports pagination (page, limit), search (title, prize, PIN, host), and status filter (all, live, finished, cancelled).
export const adminListJackpotRooms = async (req: AuthRequest, res: Response) => {
  try {
    const hasPaginationParams = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, parseInt(String(req.query.limit || (hasPaginationParams ? '6' : '50')), 10) || 6)
    );
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'all';
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';

    const baseOwnershipFilter: any = { isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' } };
    if (!req.isSuperAdmin && req.userId && mongoose.Types.ObjectId.isValid(req.userId)) {
      baseOwnershipFilter.host = new mongoose.Types.ObjectId(req.userId);
    } else if (!req.isSuperAdmin) {
      baseOwnershipFilter.host = req.userId;
    }

    const queryFilter: any = { ...baseOwnershipFilter };

    if (statusParam === 'live') {
      queryFilter.state = { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] };
    } else if (statusParam === 'finished') {
      queryFilter.state = 'FINISHED';
    } else if (statusParam === 'cancelled') {
      queryFilter.state = 'CANCELLED';
    }

    if (rawSearch) {
      const safe = escapeRegex(rawSearch);
      const searchOr: any[] = [
        { 'jackpot.title': { $regex: safe, $options: 'i' } },
        { 'jackpot.prizeLabel': { $regex: safe, $options: 'i' } },
        { gamePin: { $regex: safe, $options: 'i' } }
      ];

      if (req.isSuperAdmin) {
        const matchedHosts = await User.find({
          $or: [
            { displayName: { $regex: safe, $options: 'i' } },
            { email: { $regex: safe, $options: 'i' } }
          ]
        }).select('_id');
        if (matchedHosts.length > 0) {
          searchOr.push({ host: { $in: matchedHosts.map((h) => h._id) } });
        }
      }

      queryFilter.$or = searchOr;
    }

    const [totalCount, statusBuckets, sessions] = await Promise.all([
      GameSession.countDocuments(queryFilter),
      GameSession.aggregate([
        { $match: baseOwnershipFilter },
        { $group: { _id: '$state', count: { $sum: 1 } } }
      ]),
      GameSession.find(queryFilter)
        .populate('host', 'displayName email isSuperAdmin')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
    ]);

    const counts = { all: 0, live: 0, finished: 0, cancelled: 0 };
    for (const bucket of statusBuckets) {
      const c = bucket.count || 0;
      counts.all += c;
      if (bucket._id === 'LOBBY' || bucket._id === 'GET_READY' || bucket._id === 'QUESTION_ACTIVE' || bucket._id === 'SCOREBOARD') {
        counts.live += c;
      } else if (bucket._id === 'FINISHED') {
        counts.finished += c;
      } else if (bucket._id === 'CANCELLED') {
        counts.cancelled += c;
      }
    }

    const sessionIds = sessions.map((s) => s._id);
    const entryStats = sessionIds.length > 0
      ? await JackpotEntry.aggregate([
          { $match: { gameSession: { $in: sessionIds } } },
          {
            $group: {
              _id: { gameSession: '$gameSession', status: '$status' },
              count: { $sum: 1 },
              coins: { $sum: '$coinsPaid' }
            }
          }
        ])
      : [];

    const statsBySession = new Map<string, { paidCount: number; paidCoins: number; refundedCount: number; refundedCoins: number }>();
    for (const row of entryStats) {
      const sid = String(row._id.gameSession);
      const curr = statsBySession.get(sid) || { paidCount: 0, paidCoins: 0, refundedCount: 0, refundedCoins: 0 };
      if (row._id.status === 'paid') {
        curr.paidCount += row.count;
        curr.paidCoins += row.coins;
      } else if (row._id.status === 'refunded') {
        curr.refundedCount += row.count;
        curr.refundedCoins += row.coins;
      }
      statsBySession.set(sid, curr);
    }

    const rooms = sessions.map((s) => {
      const st = statsBySession.get(String(s._id)) || { paidCount: 0, paidCoins: 0, refundedCount: 0, refundedCoins: 0 };
      const hostObj: any = s.host;
      const hostId = hostObj?._id ? String(hostObj._id) : String(s.host);
      return {
        id: String(s._id),
        gamePin: s.gamePin,
        title: s.jackpot?.title || 'Jackpot Room',
        isPrivate: Boolean(s.jackpot?.isPrivate),
        prizeType: s.jackpot?.prizeType || 'cash',
        prizeLabel: s.jackpot?.prizeLabel || '',
        winnerCount: s.jackpot?.winnerCount || 5,
        prizeBreakdown: s.jackpot?.prizeBreakdown || [],
        entryCostCoins: s.jackpot?.entryCostCoins ?? 3,
        playerLimit: s.playerLimit,
        playersJoined: Math.max(s.players.length, s.jackpot?.paidSeatsCount || 0),
        totalQuestions: s.randomizedQuestions?.length || 0,
        defaultTimeLimit: s.jackpot?.defaultTimeLimit ?? 15,
        autoNext: Boolean(s.autoNext),
        autoNextDelaySeconds: s.autoNextDelaySeconds || 5,
        scheduledAt: s.jackpot?.scheduledAt || null,
        state: s.state,
        cancelReason: s.jackpot?.cancelReason,
        refundProcessedAt: s.jackpot?.refundProcessedAt,
        paidEntriesCount: st.paidCount,
        totalCoinsCollected: st.paidCoins,
        refundedEntriesCount: st.refundedCount,
        totalCoinsRefunded: st.refundedCoins,
        winners: s.jackpot?.winners || [],
        canViewPayoutContacts: true,
        hostId,
        hostName: hostObj?.displayName || 'Admin',
        hostIsSuperAdmin: Boolean(hostObj?.isSuperAdmin),
        isOwner: hostId === String(req.userId),
        createdAt: s.createdAt,
        finishedAt: s.finishedAt
      };
    });

    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    return res.status(200).json({
      success: true,
      rooms,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages
      },
      counts
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminListJackpotRooms');
  }
};

// 6. ADMIN: Get single Jackpot room details & Top 5 winners payout list
// Super Admin can inspect any room; Jackpot Admin can only inspect rooms they created.
export const adminGetJackpotRoomDetail = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const filter: any = { _id: id, isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' } };
    if (!req.isSuperAdmin) {
      filter.host = req.userId;
    }

    const session = await GameSession.findOne(filter);
    if (!session || !session.jackpot) {
      return res.status(404).json({ success: false, message: 'Jackpot Room not found' });
    }

    const [entries, quizDoc] = await Promise.all([
      JackpotEntry.find({ gameSession: session._id })
        .populate('user', 'displayName email phone avatarUrl')
        .sort({ paidAt: 1 }),
      session.quiz ? Quiz.findById(session.quiz).select('questions').lean() : Promise.resolve(null)
    ]);

    const sourceQuestions = Array.isArray((quizDoc as any)?.questions) && (quizDoc as any).questions.length > 0
      ? (quizDoc as any).questions
      : (session.randomizedQuestions || []);

    return res.status(200).json({
      success: true,
      room: {
        id: String(session._id),
        gamePin: session.gamePin,
        title: session.jackpot.title,
        isPrivate: Boolean(session.jackpot.isPrivate),
        prizeType: session.jackpot.prizeType || 'cash',
        prizeLabel: session.jackpot.prizeLabel,
        winnerCount: session.jackpot.winnerCount || 5,
        prizeBreakdown: session.jackpot.prizeBreakdown || [],
        entryCostCoins: session.jackpot.entryCostCoins,
        playerLimit: session.playerLimit,
        playersJoined: Math.max(session.players.length, session.jackpot.paidSeatsCount || 0),
        totalQuestions: session.randomizedQuestions?.length || 0,
        defaultTimeLimit: session.jackpot.defaultTimeLimit,
        autoNext: Boolean(session.autoNext),
        autoNextDelaySeconds: session.autoNextDelaySeconds || 5,
        scheduledAt: session.jackpot.scheduledAt || null,
        state: session.state,
        cancelReason: session.jackpot.cancelReason,
        refundProcessedAt: session.jackpot.refundProcessedAt,
        winners: session.jackpot.winners || [],
        canViewPayoutContacts: true,
        createdAt: session.createdAt,
        finishedAt: session.finishedAt,
        questions: sourceQuestions.map((q: any) => ({
          question: q.question || '',
          options: Array.isArray(q.options) ? q.options : ['', '', '', ''],
          correctOption: q.correctOption || '',
          timeLimit: Number(q.timeLimit) || session.jackpot?.defaultTimeLimit || 15
        })),
        entries: entries.map((e: any) => ({
          id: String(e._id),
          userId: e.user?._id ? String(e.user._id) : String(e.user),
          displayName: e.user?.displayName || e.nickname,
          nickname: e.nickname,
          email: e.user?.email || '',
          phone: e.user?.phone || '',
          coinsPaid: e.coinsPaid,
          status: e.status,
          paidAt: e.paidAt,
          refundedAt: e.refundedAt
        }))
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminGetJackpotRoomDetail');
  }
};

// 7. ADMIN: Cancel a Jackpot room and refund all paid participants automatically
// Super Admin can cancel any room; Jackpot Admin can only cancel rooms they created.
export const adminCancelJackpotRoom = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 200)
      : 'Cancelled by admin';

    const cancelFilter: any = { _id: id, isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' } };
    if (!req.isSuperAdmin) {
      cancelFilter.host = req.userId;
    }

    const existing = await GameSession.findOne(cancelFilter);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Jackpot Room not found' });
    }
    if (existing.state === 'FINISHED') {
      return res.status(400).json({ success: false, message: 'Cannot cancel a Jackpot Room that has already finished.' });
    }

    const io = req.app.get('socketio');
    const result = await cancelAndRefundJackpotRoom(io, { sessionId: String(existing._id) }, reason);

    await forceCloseActiveRoom(
      io,
      existing.gamePin,
      'This Jackpot Room was cancelled by the admin. Any entry coins have been automatically refunded to your wallet.'
    );

    return res.status(200).json({
      success: true,
      message: result.refundedCount > 0
        ? `Jackpot Room cancelled. Refunded ${result.totalCoinsRefunded} coins across ${result.refundedCount} player(s).`
        : 'Jackpot Room cancelled.',
      refundedCount: result.refundedCount,
      totalCoinsRefunded: result.totalCoinsRefunded
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminCancelJackpotRoom');
  }
};

// 8. ADMIN: Update an unstarted (LOBBY) Official Jackpot room with anti-bait-and-switch protections
export const adminUpdateJackpotRoom = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const editorId = req.userId!;

    const editFilter: any = { _id: id, isJackpot: true, 'jackpot.roomCategory': { $ne: 'creator' } };
    if (!req.isSuperAdmin) {
      editFilter.host = editorId;
    }

    const existing = await GameSession.findOne(editFilter);
    if (!existing || !existing.jackpot) {
      return res.status(404).json({ success: false, message: 'Jackpot Room not found' });
    }

    if (existing.state !== 'LOBBY') {
      return res.status(400).json({
        success: false,
        message: 'Only unstarted Jackpot Rooms in LOBBY can be edited. Once a game starts or ends, room settings are locked.'
      });
    }

    const paidEntriesCount = await JackpotEntry.countDocuments({
      gameSession: existing._id,
      status: 'paid'
    });
    const joinedCount = Math.max(
      Number(existing.jackpot.paidSeatsCount || 0),
      existing.players.length,
      paidEntriesCount
    );

    const {
      title,
      isPrivate: rawIsPrivate,
      prizeType: rawPrizeType,
      prizeLabel,
      winnerCount,
      prizeBreakdown,
      playerLimit,
      entryCostCoins,
      defaultTimeLimit,
      autoNext,
      autoNextDelaySeconds,
      scheduledAt,
      questions
    } = req.body || {};

    if (!title || typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
      return res.status(400).json({ success: false, message: `Title is required and must be under ${MAX_TITLE_LENGTH} characters` });
    }

    const parsedIsPrivate = rawIsPrivate !== undefined
      ? Boolean(rawIsPrivate)
      : Boolean(existing.jackpot.isPrivate);
    const oldPrizeType: 'cash' | 'item' = existing.jackpot.prizeType === 'item' ? 'item' : 'cash';
    const requestedPrizeType: 'cash' | 'item' = rawPrizeType === 'item'
      ? 'item'
      : rawPrizeType === 'cash'
      ? 'cash'
      : oldPrizeType;

    const parsedWinnerCount = winnerCount !== undefined ? Number(winnerCount) : (existing.jackpot.winnerCount || 5);
    if (!Number.isInteger(parsedWinnerCount) || parsedWinnerCount < 1 || parsedWinnerCount > 5) {
      return res.status(400).json({ success: false, message: 'Number of winners must be between 1 and 5' });
    }

    const parsedLimit = playerLimit !== undefined ? Number(playerLimit) : existing.playerLimit;
    if (!Number.isInteger(parsedLimit) || parsedLimit < 2 || parsedLimit > 1000) {
      return res.status(400).json({ success: false, message: 'Player limit must be an integer between 2 and 1000' });
    }

    const parsedEntryCost = entryCostCoins !== undefined ? Number(entryCostCoins) : existing.jackpot.entryCostCoins;
    if (!Number.isInteger(parsedEntryCost) || parsedEntryCost < 0 || parsedEntryCost > 1000) {
      return res.status(400).json({ success: false, message: 'Entry cost must be a whole number between 0 and 1000 coins' });
    }

    const parsedTimer = defaultTimeLimit !== undefined ? Number(defaultTimeLimit) : existing.jackpot.defaultTimeLimit;
    if (!Number.isInteger(parsedTimer) || parsedTimer < 5 || parsedTimer > 120) {
      return res.status(400).json({ success: false, message: 'Timer per question must be between 5 and 120 seconds' });
    }

    const parsedAutoNext = autoNext !== undefined ? Boolean(autoNext) : Boolean(existing.autoNext);
    const rawAutoDelay = autoNextDelaySeconds !== undefined ? Number(autoNextDelaySeconds) : (existing.autoNextDelaySeconds || 5);
    const parsedAutoNextDelay = Number.isFinite(rawAutoDelay)
      ? Math.min(15, Math.max(3, Math.round(rawAutoDelay)))
      : 5;

    let parsedScheduledAt: Date | null = existing.jackpot.scheduledAt ? new Date(existing.jackpot.scheduledAt) : null;
    if (scheduledAt === null || (typeof scheduledAt === 'string' && scheduledAt.trim() === '')) {
      parsedScheduledAt = null;
    } else if (scheduledAt !== undefined) {
      const dt = new Date(scheduledAt);
      if (Number.isNaN(dt.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid event date & time' });
      }
      const maxFutureMs = 365 * 24 * 60 * 60 * 1000;
      if (dt.getTime() > Date.now() + maxFutureMs) {
        return res.status(400).json({ success: false, message: 'Event date cannot be more than 1 year in the future' });
      }
      parsedScheduledAt = dt;
    }

    const rawPrizeLabel = typeof prizeLabel === 'string' ? prizeLabel.trim().slice(0, MAX_PRIZE_LABEL_LENGTH) : '';
    let cleanBreakdown: Array<{ rank: number; amountNaira: number }> = [];
    let resolvedPrizeLabel = rawPrizeLabel;

    if (requestedPrizeType === 'item') {
      if (rawPrizeLabel.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Please describe the Gift / Item / Voucher prize (e.g. "1 Sharwama & Cold Drink" or "10GB Data Bundle")'
        });
      }
      if (/^[₦$]?\s*\d[\d,\s]*(\.\d+)?\s*[km]?$/i.test(rawPrizeLabel)) {
        return res.status(400).json({
          success: false,
          message: 'For pure cash amounts, select "Cash Prize (₦)" instead of "Gift / Item / Voucher"'
        });
      }
      cleanBreakdown = [];
      resolvedPrizeLabel = rawPrizeLabel;
    } else {
      if (Array.isArray(prizeBreakdown) && prizeBreakdown.length > 0) {
        const slice = prizeBreakdown.slice(0, parsedWinnerCount);
        for (let i = 0; i < slice.length; i++) {
          const amt = Math.round(Number(slice[i]?.amountNaira || 0));
          if (Number.isFinite(amt) && amt > 0 && amt <= 25_000_000) {
            cleanBreakdown.push({ rank: i + 1, amountNaira: amt });
          }
        }
      }

      const breakdownTotalNaira = cleanBreakdown.reduce((sum, b) => sum + b.amountNaira, 0);
      const strippedNumeric = rawPrizeLabel.replace(/[₦$,\s]/g, '');
      const isMismatchedNumericLabel =
        breakdownTotalNaira > 0 &&
        Boolean(strippedNumeric) &&
        /^\d+(\.\d+)?$/.test(strippedNumeric) &&
        Math.round(Number(strippedNumeric)) !== breakdownTotalNaira;

      resolvedPrizeLabel =
        (!rawPrizeLabel || isMismatchedNumericLabel) && breakdownTotalNaira > 0
          ? `₦${breakdownTotalNaira.toLocaleString('en-NG')} Cash Prize`
          : rawPrizeLabel;

      if (!resolvedPrizeLabel) {
        return res.status(400).json({
          success: false,
          message: `Jackpot prize label/amount is required and must be under ${MAX_PRIZE_LABEL_LENGTH} characters`
        });
      }
    }

    // Anti-bait-and-switch guardrails once 1 or more players have joined/reserved seats
    if (joinedCount > 0) {
      if (parsedEntryCost !== existing.jackpot.entryCostCoins) {
        return res.status(400).json({
          success: false,
          message: `Entry fee is locked at ${existing.jackpot.entryCostCoins} Coins because ${joinedCount} player(s) have already joined. Cancel & Refund to change entry cost.`
        });
      }
      if (parsedLimit < joinedCount) {
        return res.status(400).json({
          success: false,
          message: `Player limit cannot be lower than the ${joinedCount} player(s) already registered.`
        });
      }
      if (oldPrizeType === 'cash' && requestedPrizeType === 'item') {
        return res.status(400).json({
          success: false,
          message: 'Cannot switch a Cash Prize room to a Gift/Item prize after players have paid to join. Cancel & Refund first.'
        });
      }
      if (parsedWinnerCount < (existing.jackpot.winnerCount || 1)) {
        return res.status(400).json({
          success: false,
          message: `Cannot reduce winner slots below ${existing.jackpot.winnerCount || 1} after players have joined.`
        });
      }
      if (oldPrizeType === 'cash') {
        const oldBreakdownSum = (existing.jackpot.prizeBreakdown || []).reduce(
          (sum, b) => sum + Math.max(0, Math.round(Number(b.amountNaira) || 0)),
          0
        );
        const oldCashPool = oldBreakdownSum > 0 ? oldBreakdownSum : parseCashLabelNaira(existing.jackpot.prizeLabel);
        const newBreakdownSum = cleanBreakdown.reduce((sum, b) => sum + b.amountNaira, 0);
        const newCashPool = newBreakdownSum > 0 ? newBreakdownSum : parseCashLabelNaira(resolvedPrizeLabel);
        if (oldCashPool > 0 && newCashPool < oldCashPool) {
          return res.status(400).json({
            success: false,
            message: `Cannot lower the advertised cash prize below ₦${oldCashPool.toLocaleString()} after players have joined. You may keep or increase it.`
          });
        }
      }
      if (existing.jackpot.scheduledAt && parsedScheduledAt) {
        const maxPostponeMs = 24 * 60 * 60 * 1000;
        if (parsedScheduledAt.getTime() > new Date(existing.jackpot.scheduledAt).getTime() + maxPostponeMs) {
          return res.status(400).json({
            success: false,
            message: 'Event start time cannot be postponed by more than 24 hours once players have reserved seats. Cancel & Refund to reschedule further out.'
          });
        }
      }
    }

    const qError = validateJackpotQuestions(questions, parsedTimer);
    if (qError) {
      return res.status(400).json({ success: false, message: qError });
    }

    const cleanQuestions = questions.map((q: any) => ({
      question: q.question.trim(),
      options: q.options.map((o: string) => o.trim()),
      correctOption: q.correctOption.trim(),
      timeLimit: q.timeLimit !== undefined ? Math.floor(Number(q.timeLimit)) : parsedTimer
    }));

    const randomizedQuestions = buildRandomizedQuestions(cleanQuestions, parsedTimer);

    const setFields: Record<string, any> = {
      playerLimit: parsedLimit,
      autoNext: parsedAutoNext,
      autoNextDelaySeconds: parsedAutoNextDelay,
      'jackpot.title': title.trim(),
      'jackpot.isPrivate': parsedIsPrivate,
      'jackpot.prizeType': requestedPrizeType,
      'jackpot.prizeLabel': resolvedPrizeLabel,
      'jackpot.winnerCount': parsedWinnerCount,
      'jackpot.prizeBreakdown': cleanBreakdown,
      'jackpot.entryCostCoins': parsedEntryCost,
      'jackpot.defaultTimeLimit': parsedTimer,
      randomizedQuestions
    };

    const unsetFields: Record<string, any> = {};
    if (parsedScheduledAt) {
      setFields['jackpot.scheduledAt'] = parsedScheduledAt;
      const oldMs = existing.jackpot.scheduledAt ? new Date(existing.jackpot.scheduledAt).getTime() : 0;
      if (parsedScheduledAt.getTime() !== oldMs && parsedScheduledAt.getTime() > Date.now()) {
        setFields['jackpot.reminder30mSent'] = false;
        setFields['jackpot.reminder15mPushSent'] = false;
        setFields['jackpot.reminder10mSent'] = false;
        setFields['jackpot.scheduledStartAlertSent'] = false;
        setFields['jackpot.livePushSent'] = false;
      }
    } else {
      unsetFields['jackpot.scheduledAt'] = 1;
    }

    const updateOps: Record<string, any> = { $set: setFields };
    if (Object.keys(unsetFields).length > 0) {
      updateOps.$unset = unsetFields;
    }

    const updatedSession = await GameSession.findOneAndUpdate(
      { _id: existing._id, state: 'LOBBY' },
      updateOps,
      { new: true }
    );

    if (!updatedSession || !updatedSession.jackpot) {
      return res.status(409).json({
        success: false,
        message: 'Room state changed while saving — only unstarted LOBBY rooms can be updated.'
      });
    }

    let updatedQuizDoc: any = null;
    if (updatedSession.quiz) {
      updatedQuizDoc = await Quiz.findByIdAndUpdate(
        updatedSession.quiz,
        {
          $set: {
            title: title.trim(),
            description: `Jackpot Room — Prize: ${resolvedPrizeLabel}`,
            questions: cleanQuestions
          }
        },
        { new: true }
      );
    }

    const changes: string[] = [];
    if (title.trim() !== existing.jackpot.title) changes.push(`Title → "${title.trim()}"`);
    if (resolvedPrizeLabel !== existing.jackpot.prizeLabel) changes.push(`Prize → ${resolvedPrizeLabel}`);
    if (parsedWinnerCount !== (existing.jackpot.winnerCount || 5)) changes.push(`Winners → Top ${parsedWinnerCount}`);
    if (parsedLimit !== existing.playerLimit) changes.push(`Max Players → ${parsedLimit}`);
    if (parsedEntryCost !== existing.jackpot.entryCostCoins) changes.push(`Entry Fee → ${parsedEntryCost} Coins`);
    if (parsedTimer !== existing.jackpot.defaultTimeLimit) changes.push(`Timer → ${parsedTimer}s per Q`);
    const oldSchedMs = existing.jackpot.scheduledAt ? new Date(existing.jackpot.scheduledAt).getTime() : 0;
    const newSchedMs = parsedScheduledAt ? parsedScheduledAt.getTime() : 0;
    if (oldSchedMs !== newSchedMs) {
      changes.push(
        parsedScheduledAt
          ? `Schedule → ${parsedScheduledAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
          : 'Schedule → Ready to start anytime'
      );
    }
    if (parsedIsPrivate !== Boolean(existing.jackpot.isPrivate)) {
      changes.push(parsedIsPrivate ? 'Visibility → Private Invite-Only' : 'Visibility → Public');
    }
    if (randomizedQuestions.length !== (existing.randomizedQuestions?.length || 0)) {
      changes.push(`Questions → ${randomizedQuestions.length} total`);
    } else if (changes.length === 0) {
      changes.push('Questions or room settings updated');
    }

    const io = req.app.get('socketio');
    await syncUpdatedJackpotLobbyRoom(io, updatedSession.gamePin, updatedSession, updatedQuizDoc);
    if (!existing.jackpot.isPrivate || !parsedIsPrivate) {
      emitJackpotLiveUpdate(io, true);
    }

    // Notify every reserved player via BOTH PWA Push and Email when room settings change
    if (joinedCount > 0 && changes.length > 0) {
      void notifyJackpotRoomUpdated(String(updatedSession._id), {
        roomTitle: updatedSession.jackpot.title,
        prizeLabel: updatedSession.jackpot.prizeLabel,
        gamePin: updatedSession.gamePin,
        changes
      }).catch((notifyErr) => console.error('[JackpotEditNotify] Notification error:', notifyErr));
    }

    return res.status(200).json({
      success: true,
      message: 'Jackpot Room updated! Live card and promo flyer are refreshed.',
      room: {
        id: String(updatedSession._id),
        gamePin: updatedSession.gamePin,
        title: updatedSession.jackpot.title,
        isPrivate: parsedIsPrivate,
        prizeType: updatedSession.jackpot.prizeType || 'cash',
        prizeLabel: updatedSession.jackpot.prizeLabel,
        winnerCount: updatedSession.jackpot.winnerCount || 5,
        prizeBreakdown: updatedSession.jackpot.prizeBreakdown || [],
        entryCostCoins: updatedSession.jackpot.entryCostCoins,
        playerLimit: updatedSession.playerLimit,
        playersJoined: joinedCount,
        totalQuestions: randomizedQuestions.length,
        defaultTimeLimit: parsedTimer,
        autoNext: parsedAutoNext,
        autoNextDelaySeconds: parsedAutoNextDelay,
        scheduledAt: updatedSession.jackpot.scheduledAt || null,
        state: updatedSession.state,
        chatEnabled: updatedSession.chatEnabled
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminUpdateJackpotRoom');
  }
};
