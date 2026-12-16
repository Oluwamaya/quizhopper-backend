import { Response } from 'express';
import mongoose from 'mongoose';
import { Quiz } from '../models/Quiz';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig } from '../models/AppConfig';
import { AuthRequest } from '../middlewares/authMiddleware';
import { sendServerError } from '../middlewares/errorHandler';
import { deductUserCoinsAtomic } from '../utils/coinHelpers';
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
import { sendPushToAllSubscribed, notifyJackpotRoomUpdated } from '../services/pushService';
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

// 1. PUBLIC (optionalAuth): Get currently live Jackpot rooms for the "Jackpot Live" card
export const getLiveJackpotRooms = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;

    // Admins manage rooms in Admin Desk and do not see player live feeds.
    // Content Creators may see ONLY their own live Creator Room(s) as a read-only
    // host preview — never other creators' rooms, never Jackpot rooms, and they
    // can never reserve a seat or join as a player.
    let isCreatorCaller = false;
    if (userId) {
      const caller = await User.findById(userId).select('isAdmin isSuperAdmin isCreator');
      if (caller?.isAdmin || caller?.isSuperAdmin) {
        return res.status(200).json({ success: true, rooms: [], totalCount: 0 });
      }
      if (caller?.isCreator) {
        isCreatorCaller = true;
      }
    }

    // Everyone else sees public rooms in LOBBY. Private/Invite-Only rooms are
    // strictly excluded from the public board unless the authenticated player has
    // ALREADY reserved/paid a seat in that room (so they can always re-enter).
    const filter: any = isCreatorCaller
      ? {
          isJackpot: true,
          host: userId,
          'jackpot.roomCategory': 'creator',
          state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }
        }
      : userId
        ? {
            isJackpot: true,
            $or: [
              { state: 'LOBBY', 'jackpot.isPrivate': { $ne: true } },
              { state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD'] }, 'players.userId': userId }
            ]
          }
        : { isJackpot: true, 'jackpot.isPrivate': { $ne: true }, state: 'LOBBY' };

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

// 1B. PUBLIC INVITE LOOKUP (optionalAuth + rate-limited): Resolve a specific Jackpot Room
// (including Admin Private / Invite-Only rooms) when a player opens the shared flyer link,
// scans the flyer QR code, or enters the 6-digit Room PIN directly.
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
        message: 'Admin accounts cannot join prize rooms as players.'
      });
    }

    if (user.isCreator) {
      return res.status(403).json({
        success: false,
        message: 'Content Creator accounts host prize rooms and cannot reserve seats or join prize rooms as players.'
      });
    }

    const session = await GameSession.findOne({ _id: id, isJackpot: true });
    if (!session || !session.jackpot) {
      return res.status(404).json({ success: false, message: 'Prize room not found' });
    }

    if (String(session.host) === String(user._id)) {
      return res.status(403).json({
        success: false,
        message: 'You cannot join your own hosted room as a player.'
      });
    }

    const isCreatorRoom = session.jackpot.roomCategory === 'creator';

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
            title: session.jackpot.title,
            prizeLabel: session.jackpot.prizeLabel,
            entryCostCoins: session.jackpot.entryCostCoins,
            playerLimit: session.playerLimit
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

    // Private Invite-Only rooms require proof of the 6-digit Room PIN from the invite flyer/link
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

    // Step 3: Atomically deduct coins from User wallet.
    // Paid Content Creator rooms strictly require purchased `paidCoins` (so free signup
    // bonus coins cannot be converted into creator Naira payouts).
    // Admin Jackpot rooms accept both `bonusCoins` (used first) and `paidCoins`.
    let remainingCoins = user.coins;
    let remainingPaidCoins = user.paidCoins ?? user.coins;
    let remainingBonusCoins = user.bonusCoins ?? 0;
    const io = req.app.get('socketio');

    if (entryCost > 0) {
      const deducted = await deductUserCoinsAtomic(String(user._id), entryCost, {
        paidOnly: isCreatorRoom
      });

      if (!deducted) {
        // Roll back seat & entry atomically
        await JackpotEntry.deleteOne({ _id: entry._id });
        await GameSession.updateOne(
          { _id: session._id, 'jackpot.paidSeatsCount': { $gt: 0 } },
          { $inc: { 'jackpot.paidSeatsCount': -1 } }
        );
        const freshUser = await User.findById(user._id).select('coins paidCoins bonusCoins');
        const totalCoinsNow = freshUser?.coins ?? 0;
        const paidCoinsNow = freshUser?.paidCoins ?? 0;
        if (isCreatorRoom && totalCoinsNow >= entryCost && paidCoinsNow < entryCost) {
          return res.status(400).json({
            success: false,
            code: 'PAID_COINS_REQUIRED',
            message: `Creator cash-prize rooms require purchased coins. Entry costs ${entryCost} paid coin(s), and you have ${paidCoinsNow} purchased coin(s) (${freshUser?.bonusCoins ?? 0} free bonus coin(s) can be used in Admin Jackpot rooms or normal games).`
          });
        }
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_COINS',
          message: `Insufficient coins. Entry costs ${entryCost} coins, and you currently have ${isCreatorRoom ? paidCoinsNow : totalCoinsNow} ${isCreatorRoom ? 'purchased ' : ''}coins.`
        });
      }

      remainingCoins = deducted.coins;
      remainingPaidCoins = deducted.paidCoins;
      remainingBonusCoins = deducted.bonusCoins;

      await JackpotEntry.updateOne(
        { _id: entry._id },
        {
          $set: {
            paidCoinsUsed: deducted.paidCoinsUsed,
            bonusCoinsUsed: deducted.bonusCoinsUsed
          }
        }
      );

      // Step 4: Record WalletTransaction with deterministic unique reference
      try {
        const txn = await WalletTransaction.create({
          user: user._id,
          type: 'jackpot_entry',
          amountMoney: 0,
          coinsChange: -entryCost,
          description: `Joined ${isCreatorRoom ? 'Creator Room' : 'Jackpot Room'} "${session.jackpot.title}" (${session.jackpot.prizeLabel})`,
          reference: `jackpot_entry:${session._id}:${user._id}`,
          status: 'completed',
          metadata: {
            sessionId: String(session._id),
            roomCategory: isCreatorRoom ? 'creator' : 'jackpot',
            paidCoinsUsed: deducted.paidCoinsUsed,
            bonusCoinsUsed: deducted.bonusCoinsUsed
          }
        });
        emitAdminTransaction(io, txn);
      } catch (txnErr: any) {
        if (txnErr.code !== 11000) {
          console.error('Jackpot WalletTransaction error:', txnErr);
        }
      }

      emitWalletUpdate(io, String(user._id), {
        coins: remainingCoins,
        paidCoins: remainingPaidCoins,
        bonusCoins: remainingBonusCoins
      });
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
      remainingPaidCoins,
      remainingBonusCoins,
      jackpot: {
        id: String(session._id),
        title: session.jackpot.title,
        prizeType: session.jackpot.prizeType || 'cash',
        prizeLabel: session.jackpot.prizeLabel,
        roomCategory: session.jackpot.roomCategory || 'jackpot',
        hostHandle: session.jackpot.hostHandle || null,
        winnerCount: session.jackpot.winnerCount || 1,
        prizeBreakdown: session.jackpot.prizeBreakdown || [],
        prizePoolEscrowNaira: session.jackpot.prizePoolEscrowNaira || 0,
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

// 4. ADMIN / CONTENT CREATOR: Create and open a live escrowed prize room (Jackpot or Creator)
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

    const adminUser = await User.findById(adminId);
    if (!adminUser || (!adminUser.isAdmin && !adminUser.isSuperAdmin && !adminUser.isCreator)) {
      return res.status(403).json({ success: false, message: 'Admin or Content Creator privileges required' });
    }

    const isCreatorHost = Boolean(adminUser.isCreator && !adminUser.isAdmin && !adminUser.isSuperAdmin);
    const roomCategory: 'jackpot' | 'creator' = isCreatorHost ? 'creator' : 'jackpot';
    const requestedPrizeType: 'cash' | 'item' = rawPrizeType === 'item' ? 'item' : 'cash';

    if (isCreatorHost && requestedPrizeType === 'item') {
      return res.status(400).json({
        success: false,
        message: 'Content Creator rooms must use escrow-backed Cash Prizes so winner payouts are 100% guaranteed.'
      });
    }

    if (isCreatorHost && rawIsPrivate === true) {
      return res.status(403).json({
        success: false,
        message: 'Private / Invite-Only rooms are exclusively available for Official Admin Jackpot events.'
      });
    }
    const parsedIsPrivate = !isCreatorHost && Boolean(rawIsPrivate);

    if (!title || typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
      return res.status(400).json({ success: false, message: `Title is required and must be under ${MAX_TITLE_LENGTH} characters` });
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

    // Validate winnerCount (1..5)
    const parsedWinnerCount = winnerCount !== undefined
      ? Number(winnerCount)
      : (Array.isArray(prizeBreakdown) && prizeBreakdown.length > 0 ? prizeBreakdown.length : 1);
    if (!Number.isInteger(parsedWinnerCount) || parsedWinnerCount < 1 || parsedWinnerCount > 5) {
      return res.status(400).json({ success: false, message: 'Number of winners must be between 1 and 5.' });
    }

    const rawPrizeLabel = typeof prizeLabel === 'string' ? prizeLabel.trim().slice(0, MAX_PRIZE_LABEL_LENGTH) : '';
    const cleanBreakdown: { rank: number; amountNaira: number }[] = [];
    let prizePoolEscrowNaira = 0;
    let resolvedPrizeLabel = rawPrizeLabel;
    let escrowStatus: 'none' | 'locked' = 'none';

    if (requestedPrizeType === 'item') {
      if (!rawPrizeLabel || rawPrizeLabel.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Please enter the Gift / Item / Voucher prize name (e.g. "1 Shawarma & Drink" or "10GB Data Bundle").'
        });
      }
      if (/^\d+(\.\d+)?$/.test(rawPrizeLabel.replace(/[₦$,\s]/g, ''))) {
        return res.status(400).json({
          success: false,
          message: 'For pure cash amounts, select "Cash Prize (₦)" instead of Gift / Item Prize.'
        });
      }
      resolvedPrizeLabel = rawPrizeLabel;
      escrowStatus = 'none';
    } else {
      if (!Array.isArray(prizeBreakdown) || prizeBreakdown.length !== parsedWinnerCount) {
        return res.status(400).json({
          success: false,
          message: `Please specify the Naira prize amount for all ${parsedWinnerCount} winner position(s).`
        });
      }

      for (let i = 0; i < parsedWinnerCount; i++) {
        const item = prizeBreakdown[i];
        const amt = Math.round(Number(item?.amountNaira));
        if (!Number.isFinite(amt) || amt < 100 || amt > 10_000_000) {
          return res.status(400).json({
            success: false,
            message: `Prize amount for #${i + 1} winner must be at least ₦100 and at most ₦10,000,000.`
          });
        }
        cleanBreakdown.push({ rank: i + 1, amountNaira: amt });
      }

      prizePoolEscrowNaira = cleanBreakdown.reduce((sum, item) => sum + item.amountNaira, 0);
      if (prizePoolEscrowNaira < 500 || prizePoolEscrowNaira > 25_000_000) {
        return res.status(400).json({
          success: false,
          message: 'Total cash prize pool must be between ₦500 and ₦25,000,000.'
        });
      }

      const strippedNumeric = rawPrizeLabel.replace(/[₦$,\s]/g, '');
      const isMismatchedNumericLabel = Boolean(strippedNumeric) && /^\d+(\.\d+)?$/.test(strippedNumeric) && Math.round(Number(strippedNumeric)) !== prizePoolEscrowNaira;
      resolvedPrizeLabel = (!rawPrizeLabel || isMismatchedNumericLabel)
        ? `₦${prizePoolEscrowNaira.toLocaleString('en-NG')} Cash Prize`
        : rawPrizeLabel;
      escrowStatus = 'locked';
    }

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

    // Free-entry (0-coin) Creator rooms pay the configurable Platform Hosting Fee upfront
    // alongside the escrowed prize pool (both are 100% refunded if the room is cancelled).
    const config = await getGlobalConfig();
    const freeGiveawayFeePct = Number(config.creatorFreeGiveawayFeePercent ?? 5);
    const platformFeeEscrowNaira = (isCreatorHost && parsedEntryCost === 0 && freeGiveawayFeePct > 0)
      ? Math.round((prizePoolEscrowNaira * freeGiveawayFeePct) / 100)
      : 0;

    const totalUpfrontDebit = prizePoolEscrowNaira + platformFeeEscrowNaira;
    let hostBalanceBefore = Number(adminUser.balance || 0);
    let hostBalanceAfterEscrow = hostBalanceBefore;
    let hostBalanceFinal = hostBalanceBefore;

    if (totalUpfrontDebit > 0) {
      // Atomically lock totalUpfrontDebit from host's Naira wallet BEFORE creating the room
      const prevHost = await User.findOneAndUpdate(
        { _id: adminId, balance: { $gte: totalUpfrontDebit } },
        { $inc: { balance: -totalUpfrontDebit } },
        { new: false }
      );

      if (!prevHost) {
        const freshHost = await User.findById(adminId).select('balance');
        const currentBal = Number(freshHost?.balance || 0);
        const feeText = platformFeeEscrowNaira > 0
          ? ` (₦${prizePoolEscrowNaira.toLocaleString('en-NG')} prize escrow + ₦${platformFeeEscrowNaira.toLocaleString('en-NG')} free-giveaway platform fee)`
          : '';
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_WALLET_BALANCE',
          message: `Insufficient Naira wallet balance. You need ₦${totalUpfrontDebit.toLocaleString('en-NG')}${feeText} locked in escrow, but your wallet balance is ₦${currentBal.toLocaleString('en-NG')}. Please fund your wallet first.`
        });
      }

      hostBalanceBefore = Number(prevHost.balance || 0);
      hostBalanceAfterEscrow = hostBalanceBefore - prizePoolEscrowNaira;
      hostBalanceFinal = hostBalanceBefore - totalUpfrontDebit;
    }

    const cleanQuestions = questions.map((q: any) => ({
      question: q.question.trim(),
      options: q.options.map((o: string) => o.trim()),
      correctOption: q.correctOption.trim(),
      timeLimit: q.timeLimit !== undefined ? Math.floor(Number(q.timeLimit)) : parsedTimer
    }));

    const hostHandle = isCreatorHost
      ? (adminUser.creatorHandle || adminUser.displayName)
      : undefined;
    const hostSocialPlatform = isCreatorHost ? (adminUser.creatorSocialPlatform || undefined) : undefined;
    const hostSocialUrl = isCreatorHost ? (adminUser.creatorSocialUrl || undefined) : undefined;

    let quiz: any;
    let session: any;
    let gamePin: string;
    let randomizedQuestions: any[];

    try {
      // Persist backing Quiz document (unpublished, owned by host) so existing
      // GameSession.quiz population and host history work seamlessly.
      quiz = await Quiz.create({
        title: title.trim(),
        description: `${isCreatorHost ? 'Creator Room' : 'Jackpot Room'} — Prize: ${resolvedPrizeLabel}`,
        creator: adminId,
        questions: cleanQuestions,
        isDefault: false,
        isJackpot: true
      });

      gamePin = await generateUniqueGamePin();
      randomizedQuestions = buildRandomizedQuestions(cleanQuestions, parsedTimer);

      session = await GameSession.create({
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
          roomCategory,
          ...(hostHandle ? { hostHandle } : {}),
          ...(hostSocialPlatform ? { hostSocialPlatform } : {}),
          ...(hostSocialUrl ? { hostSocialUrl } : {}),
          winnerCount: parsedWinnerCount,
          prizeBreakdown: cleanBreakdown,
          prizePoolEscrowNaira,
          platformFeeEscrowNaira,
          escrowStatus,
          entryCostCoins: parsedEntryCost,
          paidSeatsCount: 0,
          defaultTimeLimit: parsedTimer,
          ...(parsedScheduledAt ? { scheduledAt: parsedScheduledAt } : {}),
          winners: []
        },
        randomizedQuestions
      });
    } catch (creationErr) {
      // Atomic rollback of host escrow debit if room creation fails
      if (totalUpfrontDebit > 0) {
        await User.findByIdAndUpdate(adminId, { $inc: { balance: totalUpfrontDebit } }).catch((rbErr) => {
          console.error('[EscrowRollback] Failed to rollback host balance:', rbErr);
        });
      }
      throw creationErr;
    }

    const io = req.app.get('socketio');

    // Record immutable escrow ledger entries when cash escrow was locked
    if (totalUpfrontDebit > 0) {
      try {
        if (prizePoolEscrowNaira > 0) {
          const escrowTxn = await WalletTransaction.create({
            user: adminId,
            type: isCreatorHost ? 'creator_prize_escrow' : 'jackpot_prize_escrow',
            amountMoney: -prizePoolEscrowNaira,
            coinsChange: 0,
            balanceBefore: hostBalanceBefore,
            balanceAfter: hostBalanceAfterEscrow,
            description: `Escrow locked for ${isCreatorHost ? 'Creator Room' : 'Jackpot Room'} "${session.jackpot.title}" (${parsedWinnerCount} winner${parsedWinnerCount > 1 ? 's' : ''})`,
            reference: `${roomCategory}_escrow:${session._id}:${adminId}`,
            status: 'completed',
            metadata: {
              sessionId: String(session._id),
              roomCategory,
              winnerCount: parsedWinnerCount,
              prizeBreakdown: cleanBreakdown
            }
          });
          emitAdminTransaction(io, escrowTxn);
        }

        if (platformFeeEscrowNaira > 0) {
          const feeTxn = await WalletTransaction.create({
            user: adminId,
            type: 'creator_platform_fee',
            amountMoney: -platformFeeEscrowNaira,
            coinsChange: 0,
            balanceBefore: hostBalanceAfterEscrow,
            balanceAfter: hostBalanceFinal,
            feeAmount: platformFeeEscrowNaira,
            description: `Free-giveaway platform fee (${freeGiveawayFeePct}%) for "${session.jackpot.title}"`,
            reference: `creator_platform_fee:${session._id}:${adminId}`,
            status: 'completed',
            metadata: {
              sessionId: String(session._id),
              feePercent: freeGiveawayFeePct
            }
          });
          emitAdminTransaction(io, feeTxn);
        }
      } catch (txnErr) {
        console.error('Escrow WalletTransaction error:', txnErr);
      }

      emitWalletUpdate(io, String(adminId), { balance: hostBalanceFinal });
    }

    const sessionObj: any = session.toObject();
    sessionObj.hostDisplayName = adminUser.displayName;
    await registerActiveRoom(gamePin, sessionObj, quiz);

    if (!parsedIsPrivate) {
      emitJackpotLiveUpdate(io);
    }

    // Dispatch role-aware ZeptoMail notifications asynchronously so creation returns immediately:
    // 1. For Public rooms only (!parsedIsPrivate), active non-admin users receive the Player Event Announcement (when notifyPlayers !== false).
    //    Private Invite-Only rooms NEVER send public email blasts or global "New Live Jackpot" PWA pushes.
    // 2. If created by a Jackpot Admin or Content Creator (not Super Admin), Super Admin(s) receive an Oversight Alert.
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

        // Alert Super Admins when a Jackpot Admin or Content Creator creates an event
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
                hostName: hostHandle ? `${adminUser.displayName} (${hostHandle})` : adminUser.displayName,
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
      message: requestedPrizeType === 'item'
        ? `Jackpot Event published with gift prize: ${resolvedPrizeLabel}!`
        : `${isCreatorHost ? 'Creator Event' : 'Jackpot Event'} published! ₦${prizePoolEscrowNaira.toLocaleString('en-NG')} prize pool locked in escrow.`,
      remainingBalance: hostBalanceFinal,
      room: {
        id: String(session._id),
        gamePin,
        title: session.jackpot!.title,
        isPrivate: parsedIsPrivate,
        prizeType: requestedPrizeType,
        prizeLabel: session.jackpot!.prizeLabel,
        roomCategory,
        hostHandle: hostHandle || null,
        hostSocialPlatform: hostSocialPlatform || null,
        hostSocialUrl: hostSocialUrl || null,
        winnerCount: parsedWinnerCount,
        prizeBreakdown: cleanBreakdown,
        prizePoolEscrowNaira,
        platformFeeEscrowNaira,
        escrowStatus,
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

    const baseOwnershipFilter: any = { isJackpot: true };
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
        .populate('host', 'displayName email isSuperAdmin isCreator creatorHandle creatorSocialPlatform creatorSocialUrl')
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
        roomCategory: s.jackpot?.roomCategory || 'jackpot',
        hostHandle: s.jackpot?.hostHandle || hostObj?.creatorHandle || null,
        hostSocialPlatform: s.jackpot?.hostSocialPlatform || hostObj?.creatorSocialPlatform || null,
        hostSocialUrl: s.jackpot?.hostSocialUrl || hostObj?.creatorSocialUrl || null,
        winnerCount: s.jackpot?.winnerCount || 1,
        prizeBreakdown: s.jackpot?.prizeBreakdown || [],
        prizePoolEscrowNaira: s.jackpot?.prizePoolEscrowNaira || 0,
        platformFeeEscrowNaira: s.jackpot?.platformFeeEscrowNaira || 0,
        escrowStatus: s.jackpot?.escrowStatus || 'none',
        creatorRevenueNaira: s.jackpot?.creatorRevenueNaira || 0,
        entryCostCoins: s.jackpot?.entryCostCoins ?? 3,
        playerLimit: s.playerLimit,
        playersJoined: s.players.length,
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
    const filter: any = { _id: id, isJackpot: true };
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
      Quiz.findById(session.quiz).select('questions').lean()
    ]);

    const sourceQuestions = (Array.isArray(quizDoc?.questions) && quizDoc.questions.length > 0)
      ? quizDoc.questions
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
        roomCategory: session.jackpot.roomCategory || 'jackpot',
        hostHandle: session.jackpot.hostHandle || null,
        winnerCount: session.jackpot.winnerCount || 1,
        prizeBreakdown: session.jackpot.prizeBreakdown || [],
        prizePoolEscrowNaira: session.jackpot.prizePoolEscrowNaira || 0,
        platformFeeEscrowNaira: session.jackpot.platformFeeEscrowNaira || 0,
        escrowStatus: session.jackpot.escrowStatus || 'none',
        creatorRevenueNaira: session.jackpot.creatorRevenueNaira || 0,
        entryCostCoins: session.jackpot.entryCostCoins,
        playerLimit: session.playerLimit,
        playersJoined: Math.max(session.players.length, session.jackpot.paidSeatsCount || 0),
        totalQuestions: sourceQuestions.length,
        defaultTimeLimit: session.jackpot.defaultTimeLimit,
        autoNext: Boolean(session.autoNext),
        autoNextDelaySeconds: session.autoNextDelaySeconds || 5,
        scheduledAt: session.jackpot.scheduledAt || null,
        state: session.state,
        cancelReason: session.jackpot.cancelReason,
        refundProcessedAt: session.jackpot.refundProcessedAt,
        winners: session.jackpot.winners || [],
        questions: sourceQuestions.map((q: any) => ({
          question: q.question,
          options: q.options,
          correctOption: q.correctOption,
          timeLimit: q.timeLimit || session.jackpot!.defaultTimeLimit || 15
        })),
        canViewPayoutContacts: true,
        createdAt: session.createdAt,
        finishedAt: session.finishedAt,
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

    const cancelFilter: any = { _id: id, isJackpot: true };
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

    const refundParts: string[] = [];
    if (result.refundedCount > 0) {
      refundParts.push(`refunded ${result.totalCoinsRefunded} coins to ${result.refundedCount} player(s)`);
    }
    if (result.escrowRefundedNaira > 0) {
      refundParts.push(`returned ₦${result.escrowRefundedNaira.toLocaleString('en-NG')} escrow to host wallet`);
    }

    return res.status(200).json({
      success: true,
      message: refundParts.length > 0
        ? `Room cancelled — ${refundParts.join(' and ')}.`
        : 'Room cancelled.',
      refundedCount: result.refundedCount,
      totalCoinsRefunded: result.totalCoinsRefunded,
      escrowRefundedNaira: result.escrowRefundedNaira
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminCancelJackpotRoom');
  }
};

// 8. ADMIN / CONTENT CREATOR: Safely update an open LOBBY Jackpot or Creator room
// Enforces strict anti-bait-and-switch guardrails once >=1 player has reserved a seat,
// and atomically adjusts wallet escrow when the room owner modifies a Cash Prize pool.
export const adminUpdateJackpotRoom = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const editorId = req.userId!;

    const filter: any = { _id: id, isJackpot: true };
    if (!req.isSuperAdmin) {
      filter.host = editorId;
    }

    const existing = await GameSession.findOne(filter);
    if (!existing || !existing.jackpot) {
      return res.status(404).json({ success: false, message: 'Prize Room not found' });
    }

    if (existing.state !== 'LOBBY') {
      return res.status(400).json({
        success: false,
        message: 'Only rooms still in the waiting lobby can be edited. Once a game starts, finishes, or cancels, its settings are locked.'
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

    const isCreatorRoom = existing.jackpot.roomCategory === 'creator';
    const oldPrizeType: 'cash' | 'item' = existing.jackpot.prizeType === 'item' ? 'item' : 'cash';
    const requestedPrizeType: 'cash' | 'item' =
      rawPrizeType === 'item' ? 'item' : rawPrizeType === 'cash' ? 'cash' : oldPrizeType;

    if (isCreatorRoom && requestedPrizeType === 'item') {
      return res.status(400).json({
        success: false,
        message: 'Content Creator rooms must use escrow-backed Cash Prizes.'
      });
    }

    if (isCreatorRoom && rawIsPrivate === true) {
      return res.status(403).json({
        success: false,
        message: 'Private / Invite-Only rooms are exclusively available for Official Admin Jackpot events.'
      });
    }
    const parsedIsPrivate = !isCreatorRoom && (rawIsPrivate !== undefined ? Boolean(rawIsPrivate) : Boolean(existing.jackpot.isPrivate));

    if (!title || typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
      return res.status(400).json({ success: false, message: `Title is required and must be under ${MAX_TITLE_LENGTH} characters` });
    }

    const parsedLimit = Number(playerLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 2 || parsedLimit > 1000) {
      return res.status(400).json({ success: false, message: 'Player limit must be an integer between 2 and 1000' });
    }

    const parsedEntryCost = entryCostCoins === undefined ? existing.jackpot.entryCostCoins : Number(entryCostCoins);
    if (!Number.isInteger(parsedEntryCost) || parsedEntryCost < 0 || parsedEntryCost > 1000) {
      return res.status(400).json({ success: false, message: 'Entry cost must be a whole number between 0 and 1000 coins' });
    }

    const parsedTimer = defaultTimeLimit === undefined ? existing.jackpot.defaultTimeLimit : Number(defaultTimeLimit);
    if (!Number.isInteger(parsedTimer) || parsedTimer < 5 || parsedTimer > 120) {
      return res.status(400).json({ success: false, message: 'Timer per question must be between 5 and 120 seconds' });
    }

    const parsedAutoNext = Boolean(autoNext);
    const rawAutoDelay = autoNextDelaySeconds === undefined ? (existing.autoNextDelaySeconds || 5) : Number(autoNextDelaySeconds);
    const parsedAutoNextDelay = Number.isFinite(rawAutoDelay)
      ? Math.min(15, Math.max(3, Math.round(rawAutoDelay)))
      : 5;

    const parsedWinnerCount = winnerCount !== undefined
      ? Number(winnerCount)
      : (existing.jackpot.winnerCount || 1);
    if (!Number.isInteger(parsedWinnerCount) || parsedWinnerCount < 1 || parsedWinnerCount > 5) {
      return res.status(400).json({ success: false, message: 'Number of winners must be between 1 and 5.' });
    }

    const rawPrizeLabel = typeof prizeLabel === 'string' ? prizeLabel.trim().slice(0, MAX_PRIZE_LABEL_LENGTH) : '';
    const cleanBreakdown: { rank: number; amountNaira: number }[] = [];
    let newPrizePoolEscrowNaira = 0;
    let resolvedPrizeLabel = rawPrizeLabel;

    if (requestedPrizeType === 'item') {
      if (!rawPrizeLabel || rawPrizeLabel.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Please enter the Gift / Item / Voucher prize name (e.g. "1 Shawarma & Drink").'
        });
      }
      if (/^\d+(\.\d+)?$/.test(rawPrizeLabel.replace(/[₦$,\s]/g, ''))) {
        return res.status(400).json({
          success: false,
          message: 'For pure cash amounts, select "Cash Prize (₦)" instead of Gift / Item Prize.'
        });
      }
      resolvedPrizeLabel = rawPrizeLabel;
    } else {
      if (!Array.isArray(prizeBreakdown) || prizeBreakdown.length !== parsedWinnerCount) {
        return res.status(400).json({
          success: false,
          message: `Please specify the Naira prize amount for all ${parsedWinnerCount} winner position(s).`
        });
      }
      for (let i = 0; i < parsedWinnerCount; i++) {
        const amt = Math.round(Number(prizeBreakdown[i]?.amountNaira));
        if (!Number.isFinite(amt) || amt < 100 || amt > 10_000_000) {
          return res.status(400).json({
            success: false,
            message: `Prize amount for #${i + 1} winner must be at least ₦100 and at most ₦10,000,000.`
          });
        }
        cleanBreakdown.push({ rank: i + 1, amountNaira: amt });
      }
      newPrizePoolEscrowNaira = cleanBreakdown.reduce((sum, item) => sum + item.amountNaira, 0);
      if (newPrizePoolEscrowNaira < 500 || newPrizePoolEscrowNaira > 25_000_000) {
        return res.status(400).json({
          success: false,
          message: 'Total cash prize pool must be between ₦500 and ₦25,000,000.'
        });
      }
      const strippedNumeric = rawPrizeLabel.replace(/[₦$,\s]/g, '');
      const isMismatchedNumericLabel = Boolean(strippedNumeric) && /^\d+(\.\d+)?$/.test(strippedNumeric) && Math.round(Number(strippedNumeric)) !== newPrizePoolEscrowNaira;
      resolvedPrizeLabel = (!rawPrizeLabel || isMismatchedNumericLabel)
        ? `₦${newPrizePoolEscrowNaira.toLocaleString('en-NG')} Cash Prize`
        : rawPrizeLabel;
    }

    let parsedScheduledAt: Date | null = null;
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

    // ANTI-BAIT-AND-SWITCH GUARDRAILS ONCE >= 1 PLAYER HAS ALREADY JOINED
    const oldPrizePoolEscrowNaira = Math.max(0, Number(existing.jackpot.prizePoolEscrowNaira || 0));
    const oldPlatformFeeEscrowNaira = Math.max(0, Number(existing.jackpot.platformFeeEscrowNaira || 0));

    if (joinedCount > 0) {
      if (parsedEntryCost !== existing.jackpot.entryCostCoins) {
        return res.status(400).json({
          success: false,
          message: `Entry coin cost cannot be changed after ${joinedCount} player(s) have already reserved seats. Cancel & auto-refund to change entry cost.`
        });
      }
      if (parsedLimit < joinedCount) {
        return res.status(400).json({
          success: false,
          message: `Player limit cannot be lower than the ${joinedCount} player(s) who already joined.`
        });
      }
      if (oldPrizeType === 'cash' && requestedPrizeType === 'item') {
        return res.status(400).json({
          success: false,
          message: 'Cannot switch a Cash Prize room to a Gift / Item prize after players have already joined.'
        });
      }
      if (oldPrizeType === 'cash' && newPrizePoolEscrowNaira < oldPrizePoolEscrowNaira) {
        return res.status(400).json({
          success: false,
          message: `Cash prize pool cannot be reduced (from ₦${oldPrizePoolEscrowNaira.toLocaleString('en-NG')} to ₦${newPrizePoolEscrowNaira.toLocaleString('en-NG')}) after players have joined. You may increase the prize or cancel & auto-refund.`
        });
      }
      if (parsedWinnerCount < (existing.jackpot.winnerCount || 1)) {
        return res.status(400).json({
          success: false,
          message: 'Number of winners cannot be reduced after players have already joined.'
        });
      }
      if (existing.jackpot.scheduledAt && parsedScheduledAt) {
        const oldMs = new Date(existing.jackpot.scheduledAt).getTime();
        if (parsedScheduledAt.getTime() > oldMs + 24 * 60 * 60 * 1000) {
          return res.status(400).json({
            success: false,
            message: 'Scheduled start time cannot be pushed back by more than 24 hours after players have joined.'
          });
        }
      }
    }

    const config = await getGlobalConfig();
    const freeGiveawayFeePct = Number(config.creatorFreeGiveawayFeePercent ?? 5);
    const newPlatformFeeEscrowNaira = (isCreatorRoom && parsedEntryCost === 0 && freeGiveawayFeePct > 0)
      ? Math.round((newPrizePoolEscrowNaira * freeGiveawayFeePct) / 100)
      : 0;

    const oldTotalEscrow = oldPrizePoolEscrowNaira + oldPlatformFeeEscrowNaira;
    const newTotalEscrow = newPrizePoolEscrowNaira + newPlatformFeeEscrowNaira;
    const escrowDelta = newTotalEscrow - oldTotalEscrow;
    const hostIdStr = String(existing.host);

    if (escrowDelta !== 0 && hostIdStr !== String(editorId)) {
      return res.status(403).json({
        success: false,
        message: 'Only the room owner can modify the locked wallet escrow amount for this room.'
      });
    }

    const io = req.app.get('socketio');
    let updatedHostBalance: number | undefined;

    if (escrowDelta > 0) {
      const debitedHost = await User.findOneAndUpdate(
        { _id: existing.host, balance: { $gte: escrowDelta } },
        { $inc: { balance: -escrowDelta } },
        { new: false }
      );
      if (!debitedHost) {
        const freshHost = await User.findById(existing.host).select('balance');
        const currentBal = Number(freshHost?.balance || 0);
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_WALLET_BALANCE',
          message: `Insufficient wallet balance to add ₦${escrowDelta.toLocaleString('en-NG')} additional escrow (available: ₦${currentBal.toLocaleString('en-NG')}).`
        });
      }
      const balBefore = Number(debitedHost.balance || 0);
      updatedHostBalance = balBefore - escrowDelta;
      try {
        const topupTxn = await WalletTransaction.create({
          user: existing.host,
          type: isCreatorRoom ? 'creator_prize_escrow' : 'jackpot_prize_escrow',
          amountMoney: -escrowDelta,
          coinsChange: 0,
          balanceBefore: balBefore,
          balanceAfter: updatedHostBalance,
          description: `Additional escrow locked for updated room "${title.trim()}"`,
          reference: `${isCreatorRoom ? 'creator' : 'jackpot'}_escrow_topup:${existing._id}:${Date.now()}`,
          status: 'completed'
        });
        emitAdminTransaction(io, topupTxn);
      } catch (e) {
        console.error('Escrow top-up ledger error:', e);
      }
    } else if (escrowDelta < 0) {
      const releaseAmt = Math.abs(escrowDelta);
      const creditedHost = await User.findByIdAndUpdate(
        existing.host,
        { $inc: { balance: releaseAmt } },
        { new: true }
      );
      updatedHostBalance = Number(creditedHost?.balance || 0);
      const balBefore = Math.max(0, updatedHostBalance - releaseAmt);
      try {
        const relTxn = await WalletTransaction.create({
          user: existing.host,
          type: isCreatorRoom ? 'creator_escrow_refund' : 'jackpot_escrow_refund',
          amountMoney: releaseAmt,
          coinsChange: 0,
          balanceBefore: balBefore,
          balanceAfter: updatedHostBalance,
          description: `Partial escrow released from updated room "${title.trim()}"`,
          reference: `${isCreatorRoom ? 'creator' : 'jackpot'}_escrow_release:${existing._id}:${Date.now()}`,
          status: 'completed'
        });
        emitAdminTransaction(io, relTxn);
      } catch (e) {
        console.error('Escrow release ledger error:', e);
      }
    }

    const cleanQuestions = questions.map((q: any) => ({
      question: q.question.trim(),
      options: q.options.map((o: string) => o.trim()),
      correctOption: q.correctOption.trim(),
      timeLimit: q.timeLimit !== undefined ? Math.floor(Number(q.timeLimit)) : parsedTimer
    }));
    const randomizedQuestions = buildRandomizedQuestions(cleanQuestions, parsedTimer);
    const newEscrowStatus: 'none' | 'locked' = newPrizePoolEscrowNaira > 0 ? 'locked' : 'none';

    const oldSchedMs = existing.jackpot.scheduledAt ? new Date(existing.jackpot.scheduledAt).getTime() : 0;
    const newSchedMs = parsedScheduledAt ? parsedScheduledAt.getTime() : 0;
    const msUntilNewStart = newSchedMs - Date.now();
    const scheduleMovedFuture = msUntilNewStart > 2 * 60 * 1000 && newSchedMs !== oldSchedMs;

    const resetReminderFlags: Record<string, any> = {};
    if (scheduleMovedFuture) {
      resetReminderFlags['jackpot.reminder15mPushSent'] = false;
      resetReminderFlags['jackpot.scheduledStartAlertSent'] = false;
      resetReminderFlags['jackpot.livePushSent'] = false;
      if (msUntilNewStart > 12 * 60 * 1000) {
        resetReminderFlags['jackpot.reminder10mSent'] = false;
      }
      if (msUntilNewStart > 32 * 60 * 1000) {
        resetReminderFlags['jackpot.reminder30mSent'] = false;
      }
    }

    const updateDoc: any = {
      $set: {
        playerLimit: parsedLimit,
        autoNext: parsedAutoNext,
        autoNextDelaySeconds: parsedAutoNextDelay,
        randomizedQuestions,
        'jackpot.title': title.trim(),
        'jackpot.isPrivate': parsedIsPrivate,
        'jackpot.prizeType': requestedPrizeType,
        'jackpot.prizeLabel': resolvedPrizeLabel,
        'jackpot.winnerCount': parsedWinnerCount,
        'jackpot.prizeBreakdown': cleanBreakdown,
        'jackpot.prizePoolEscrowNaira': newPrizePoolEscrowNaira,
        'jackpot.platformFeeEscrowNaira': newPlatformFeeEscrowNaira,
        'jackpot.escrowStatus': newEscrowStatus,
        'jackpot.entryCostCoins': parsedEntryCost,
        'jackpot.defaultTimeLimit': parsedTimer,
        ...resetReminderFlags
      }
    };
    if (parsedScheduledAt) {
      updateDoc.$set['jackpot.scheduledAt'] = parsedScheduledAt;
    } else {
      updateDoc.$unset = { 'jackpot.scheduledAt': 1 };
    }

    const updatedSession = await GameSession.findOneAndUpdate(
      { _id: existing._id, state: 'LOBBY' },
      updateDoc,
      { new: true }
    );

    if (!updatedSession) {
      // Roll back escrow delta if the room transitioned out of LOBBY at the exact same millisecond
      if (escrowDelta !== 0) {
        await User.findByIdAndUpdate(existing.host, { $inc: { balance: escrowDelta } }).catch(() => {});
      }
      return res.status(409).json({
        success: false,
        message: 'Room just started or closed and can no longer be edited.'
      });
    }

    const updatedQuiz = await Quiz.findByIdAndUpdate(
      existing.quiz,
      {
        $set: {
          title: title.trim(),
          description: `${isCreatorRoom ? 'Creator Room' : 'Jackpot Room'} — Prize: ${resolvedPrizeLabel}`,
          questions: cleanQuestions
        }
      },
      { new: true }
    );

    await syncUpdatedJackpotLobbyRoom(
      io,
      existing.gamePin,
      {
        playerLimit: parsedLimit,
        autoNext: parsedAutoNext,
        autoNextDelaySeconds: parsedAutoNextDelay,
        randomizedQuestions,
        jackpotPatch: {
          title: title.trim(),
          isPrivate: parsedIsPrivate,
          prizeType: requestedPrizeType,
          prizeLabel: resolvedPrizeLabel,
          winnerCount: parsedWinnerCount,
          prizeBreakdown: cleanBreakdown,
          prizePoolEscrowNaira: newPrizePoolEscrowNaira,
          platformFeeEscrowNaira: newPlatformFeeEscrowNaira,
          escrowStatus: newEscrowStatus,
          entryCostCoins: parsedEntryCost,
          defaultTimeLimit: parsedTimer,
          scheduledAt: parsedScheduledAt || undefined
        }
      },
      updatedQuiz
    );

    if (updatedHostBalance !== undefined) {
      emitWalletUpdate(io, hostIdStr, { balance: updatedHostBalance });
    }
    if (!existing.jackpot.isPrivate || !parsedIsPrivate) {
      emitJackpotLiveUpdate(io);
    }

    // Notify all reserved (paid) seat-holders via BOTH PWA Push and Email when room settings changed
    if (joinedCount > 0) {
      const changes: string[] = [];
      if (existing.jackpot.title !== title.trim()) {
        changes.push(`Title updated to "${title.trim()}"`);
      }
      if (existing.jackpot.prizeLabel !== resolvedPrizeLabel) {
        changes.push(`Prize updated to ${resolvedPrizeLabel}`);
      }
      if ((existing.jackpot.winnerCount || 1) !== parsedWinnerCount) {
        changes.push(`Qualifying winners updated to Top ${parsedWinnerCount}`);
      }
      if (existing.playerLimit !== parsedLimit) {
        changes.push(`Max seats updated to ${parsedLimit}`);
      }
      if (oldSchedMs !== newSchedMs) {
        const schedText = parsedScheduledAt
          ? new Date(parsedScheduledAt).toLocaleString('en-NG', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })
          : 'Live Now (Immediate Start)';
        changes.push(`Start time updated to ${schedText}`);
      }
      if (existing.jackpot.defaultTimeLimit !== parsedTimer) {
        changes.push(`Question timer updated to ${parsedTimer}s`);
      }
      if (Boolean(existing.autoNext) !== parsedAutoNext) {
        changes.push(`Progression set to ${parsedAutoNext ? `Auto-Next (${parsedAutoNextDelay}s)` : 'Manual Next'}`);
      }
      const oldQCount = Array.isArray(existing.randomizedQuestions) ? existing.randomizedQuestions.length : 0;
      if (oldQCount !== cleanQuestions.length) {
        changes.push(`Questions updated (${cleanQuestions.length} questions)`);
      } else if (changes.length === 0) {
        changes.push('Quiz questions were updated by the host');
      }

      if (changes.length > 0) {
        void notifyJackpotRoomUpdated({
          sessionId: String(existing._id),
          gamePin: existing.gamePin,
          roomCategory: existing.jackpot.roomCategory === 'creator' ? 'creator' : 'jackpot',
          roomTitle: title.trim(),
          prizeLabel: resolvedPrizeLabel,
          changes
        }).catch((nErr) => console.error('[JackpotEditNotify] Notification error:', nErr));
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Room updated! Your live card, lobby, and promo flyer now reflect the latest changes.',
      ...(updatedHostBalance !== undefined ? { remainingBalance: updatedHostBalance } : {}),
      room: {
        id: String(updatedSession._id),
        gamePin: updatedSession.gamePin,
        title: updatedSession.jackpot!.title,
        isPrivate: parsedIsPrivate,
        prizeType: requestedPrizeType,
        prizeLabel: updatedSession.jackpot!.prizeLabel,
        roomCategory: updatedSession.jackpot!.roomCategory || 'jackpot',
        hostHandle: updatedSession.jackpot!.hostHandle || null,
        hostSocialPlatform: updatedSession.jackpot!.hostSocialPlatform || null,
        hostSocialUrl: updatedSession.jackpot!.hostSocialUrl || null,
        winnerCount: parsedWinnerCount,
        prizeBreakdown: cleanBreakdown,
        prizePoolEscrowNaira: newPrizePoolEscrowNaira,
        platformFeeEscrowNaira: newPlatformFeeEscrowNaira,
        escrowStatus: newEscrowStatus,
        entryCostCoins: parsedEntryCost,
        playerLimit: parsedLimit,
        totalQuestions: randomizedQuestions.length,
        defaultTimeLimit: parsedTimer,
        autoNext: parsedAutoNext,
        autoNextDelaySeconds: parsedAutoNextDelay,
        scheduledAt: parsedScheduledAt || null,
        state: updatedSession.state,
        chatEnabled: updatedSession.chatEnabled
      }
    });
  } catch (error: any) {
    return sendServerError(res, error, 'adminUpdateJackpotRoom');
  }
};
