import crypto from 'crypto';
import { Response } from 'express';
import { Quiz } from '../models/Quiz';
import { AiDraftSession } from '../models/AiDraftSession';
import { GameSession } from '../models/GameSession';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';
import { getGlobalConfig } from '../models/AppConfig';
import { AuthRequest } from '../middlewares/authMiddleware';
import { generateQuizQuestions, isAiGenerationConfigured, QuizDifficulty } from '../services/aiQuizService';
import { sendServerError } from '../middlewares/errorHandler';
import { emitWalletUpdate } from '../utils/adminEvents';
import { deductUserCoinsAtomic, refundUserCoinsAtomic } from '../utils/coinHelpers';

const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 1000;
const MAX_QUESTIONS = 100;
const MAX_QUESTION_TEXT_LENGTH = 500;
const MAX_OPTIONS_PER_QUESTION = 8;
const MAX_OPTION_TEXT_LENGTH = 200;

// Shared structural + size validation for quiz question payloads, used by
// both create and edit so free-text fields can't be used to bloat storage
// or (if ever rendered unescaped on the frontend) carry oversized payloads.
const validateQuestions = (questions: any): string | null => {
  if (!Array.isArray(questions) || questions.length === 0) {
    return 'At least one question is required';
  }
  if (questions.length > MAX_QUESTIONS) {
    return `A quiz cannot have more than ${MAX_QUESTIONS} questions`;
  }
  for (const q of questions) {
    if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > MAX_QUESTION_TEXT_LENGTH) {
      return `Each question must have text under ${MAX_QUESTION_TEXT_LENGTH} characters`;
    }
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > MAX_OPTIONS_PER_QUESTION) {
      return `Each question must have between 2 and ${MAX_OPTIONS_PER_QUESTION} options`;
    }
    if (q.options.some((opt: any) => typeof opt !== 'string' || !opt.trim() || opt.length > MAX_OPTION_TEXT_LENGTH)) {
      return `Each option must be under ${MAX_OPTION_TEXT_LENGTH} characters`;
    }
    if (!q.correctOption || !q.options.includes(q.correctOption)) {
      return `The correct option must be one of the provided choices`;
    }
  }
  return null;
};

// Create a custom quiz
export const createQuiz = async (req: AuthRequest, res: Response) => {
  try {
    const { title, description, questions, aiDraftToken } = req.body;

    if (!title || typeof title !== 'string' || !title.trim() || title.length > MAX_TITLE_LENGTH) {
      return res.status(400).json({ success: false, message: `Title is required and must be under ${MAX_TITLE_LENGTH} characters` });
    }

    if (description !== undefined && (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH)) {
      return res.status(400).json({ success: false, message: `Description must be under ${MAX_DESCRIPTION_LENGTH} characters` });
    }

    const questionsError = validateQuestions(questions);
    if (questionsError) {
      return res.status(400).json({ success: false, message: questionsError });
    }

    const quiz = await Quiz.create({
      title,
      description,
      creator: req.userId,
      questions,
      isDefault: false
    });

    if (typeof aiDraftToken === 'string' && aiDraftToken.trim()) {
      AiDraftSession.deleteOne({
        draftToken: aiDraftToken.trim().slice(0, 80),
        user: req.userId
      }).catch(() => {});
    }

    return res.status(201).json({ success: true, quiz });
  } catch (error: any) {
    return sendServerError(res, error, 'createQuiz');
  }
};

// Edit a custom quiz
export const editQuiz = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { title, description, questions } = req.body;
    const userId = req.userId;

    const quiz = await Quiz.findById(id);
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    // Guard: Only creator can edit
    if (quiz.creator?.toString() !== userId) {
      return res.status(403).json({ success: false, message: 'Access Denied: You are not the creator of this quiz' });
    }

    // If quiz is default or a Jackpot backing quiz, block normal editing
    if (quiz.isDefault) {
      return res.status(400).json({ success: false, message: 'Cannot edit system default quizzes' });
    }
    if (quiz.isJackpot) {
      return res.status(400).json({ success: false, message: 'Jackpot quizzes are managed in Jackpot Rooms and cannot be edited here.' });
    }

    // Apply updates
    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim() || title.length > MAX_TITLE_LENGTH) {
        return res.status(400).json({ success: false, message: `Title must be non-empty and under ${MAX_TITLE_LENGTH} characters` });
      }
      quiz.title = title;
    }
    if (description !== undefined) {
      if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
        return res.status(400).json({ success: false, message: `Description must be under ${MAX_DESCRIPTION_LENGTH} characters` });
      }
      quiz.description = description;
    }

    if (questions !== undefined) {
      const questionsError = validateQuestions(questions);
      if (questionsError) {
        return res.status(400).json({ success: false, message: questionsError });
      }
      quiz.questions = questions;
    }

    await quiz.save();
    return res.status(200).json({ success: true, message: 'Quiz updated successfully', quiz });
  } catch (error: any) {
    return sendServerError(res, error, 'editQuiz');
  }
};

// Delete a custom quiz
export const deleteQuiz = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const quiz = await Quiz.findById(id);
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    // Guard: Only creator can delete
    if (quiz.creator?.toString() !== userId) {
      return res.status(403).json({ success: false, message: 'Access Denied: You are not the creator of this quiz' });
    }

    // Guard: System default and Jackpot backing quizzes cannot be deleted from normal library
    if (quiz.isDefault) {
      return res.status(400).json({ success: false, message: 'Cannot delete system default quizzes' });
    }
    if (quiz.isJackpot) {
      return res.status(400).json({ success: false, message: 'Jackpot quizzes are managed inside Jackpot Rooms and cannot be deleted here.' });
    }

    await Quiz.findByIdAndDelete(id);
    return res.status(200).json({ success: true, message: 'Quiz deleted successfully' });
  } catch (error: any) {
    return sendServerError(res, error, 'deleteQuiz');
  }
};

// Get all quizzes available to the current user (Own creations + Completed Jackpot decks + Purchased + Defaults)
export const getUserLibrary = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;

    // Fetch all Jackpot-linked quiz IDs up front so unplayed, active, or cancelled/refunded
    // Jackpot quizzes can NEVER leak into normal My Quiz Library — even for legacy docs.
    const [allJackpotQuizIds, finishedJackpotQuizIds, unplayableJackpotQuizIds] = await Promise.all([
      GameSession.distinct('quiz', { isJackpot: true }),
      GameSession.distinct('quiz', {
        host: userId,
        isJackpot: true,
        state: 'FINISHED',
        'jackpot.refundProcessedAt': { $exists: false }
      }),
      GameSession.distinct('quiz', {
        host: userId,
        isJackpot: true,
        state: { $in: ['LOBBY', 'GET_READY', 'QUESTION_ACTIVE', 'SCOREBOARD', 'CANCELLED'] }
      })
    ]);

    const notJackpotFilter: any = {
      isJackpot: { $ne: true },
      description: { $not: /^Jackpot Room\s*[—-]\s*Prize:/i }
    };
    if (allJackpotQuizIds.length > 0) {
      notJackpotFilter._id = { $nin: allJackpotQuizIds };
    }

    const [myCreatedQuizzes, defaultQuizzes] = await Promise.all([
      Quiz.find({ creator: userId, ...notJackpotFilter }).sort({ createdAt: -1 }),
      Quiz.find({ isDefault: true, ...notJackpotFilter })
    ]);

    // Only Jackpot quizzes whose event was actually PLAYED & FINISHED (never LOBBY,
    // active, or CANCELLED/refunded) are returned to the hosting admin's normal
    // library so they can reuse the questions without showing the old Jackpot prize.
    const blockedIdSet = new Set(unplayableJackpotQuizIds.map((id: any) => String(id)));
    const reusableIds = finishedJackpotQuizIds.filter((id: any) => !blockedIdSet.has(String(id)));

    const completedJackpotQuizzes = reusableIds.length > 0
      ? (await Quiz.find({ _id: { $in: reusableIds }, creator: userId }).sort({ createdAt: -1 })).map((q) => {
          const obj: any = q.toObject();
          const rawDesc = typeof obj.description === 'string' ? obj.description : '';
          obj.description = /^Jackpot Room\s*[—-]\s*Prize:/i.test(rawDesc)
            ? 'Reusable trivia deck from a completed event'
            : rawDesc;
          obj.isJackpot = true;
          obj.fromCompletedJackpot = true;
          return obj;
        })
      : [];

    const library = [...myCreatedQuizzes, ...completedJackpotQuizzes, ...defaultQuizzes];
    
    // De-duplicate by ID
    const uniqueLibrary = Array.from(new Map(library.map((q: any) => [q._id.toString(), q])).values());

    return res.status(200).json({ success: true, count: uniqueLibrary.length, library: uniqueLibrary });
  } catch (error: any) {
    return sendServerError(res, error, 'getUserLibrary');
  }
};

// Get single quiz by ID
export const getQuizById = async (req: AuthRequest, res: Response) => {
  try {
    const quiz = await Quiz.findById(req.params.id).populate('creator', 'displayName');
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    const userId = req.userId;
    const isCreator = quiz.creator && (quiz.creator as any)._id?.toString() === userId;

    // Only the creator, default/system quizzes, or admins get the answer key.
    let canSeeAnswers = !!quiz.isDefault || !!isCreator;
    if (!canSeeAnswers) {
      const user = await User.findById(userId);
      canSeeAnswers = !!user?.isAdmin;
    }

    if (canSeeAnswers) {
      return res.status(200).json({ success: true, quiz });
    }

    const sanitizedQuiz = quiz.toObject();
    sanitizedQuiz.questions = sanitizedQuiz.questions.map((q: any) => {
      const { correctOption, ...rest } = q;
      return rest;
    });

    return res.status(200).json({ success: true, quiz: sanitizedQuiz });
  } catch (error: any) {
    return sendServerError(res, error, 'getQuizById');
  }
};

const MAX_AI_TOPIC_LENGTH = 200;
const MAX_AI_DESCRIPTION_LENGTH = 1000;
const MAX_AI_QUESTIONS = 25;
const AI_DIFFICULTIES: QuizDifficulty[] = ['easy', 'medium', 'hard'];
const FREE_AI_REGENERATIONS_PER_PAID = 2;
const AI_DRAFT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

// Generate a set of quiz questions with AI, charging coins on initial generation
// and granting 2 free regenerations (via AiDraftSession) while refining before save.
export const generateQuizWithAI = async (req: AuthRequest, res: Response) => {
  try {
    const { topic, description, numQuestions, difficulty, draftToken } = req.body;
    const userId = req.userId;

    if (!topic || typeof topic !== 'string' || !topic.trim() || topic.length > MAX_AI_TOPIC_LENGTH) {
      return res.status(400).json({ success: false, message: `Topic is required and must be under ${MAX_AI_TOPIC_LENGTH} characters` });
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > MAX_AI_DESCRIPTION_LENGTH)) {
      return res.status(400).json({ success: false, message: `Description must be under ${MAX_AI_DESCRIPTION_LENGTH} characters` });
    }
    if (!Number.isInteger(numQuestions) || numQuestions < 1 || numQuestions > MAX_AI_QUESTIONS) {
      return res.status(400).json({ success: false, message: `Number of questions must be between 1 and ${MAX_AI_QUESTIONS}` });
    }
    if (typeof difficulty !== 'string' || !AI_DIFFICULTIES.includes(difficulty as QuizDifficulty)) {
      return res.status(400).json({ success: false, message: 'Difficulty must be easy, medium, or hard' });
    }

    if (!isAiGenerationConfigured()) {
      return res.status(503).json({ success: false, message: 'AI quiz generation is not configured. Please contact support.' });
    }

    const trimmedTopic = topic.trim();
    const trimmedDescription = typeof description === 'string' ? description.trim() : '';
    const cleanDraftToken = typeof draftToken === 'string' ? draftToken.trim().slice(0, 80) : '';

    // Check if an unsaved draft token has a free regeneration available (atomic claim)
    let claimedDraft: any = null;
    if (cleanDraftToken) {
      const now = new Date();
      claimedDraft = await AiDraftSession.findOneAndUpdate(
        {
          draftToken: cleanDraftToken,
          user: userId,
          freeRetriesRemaining: { $gt: 0 },
          inFlight: { $ne: true },
          expiresAt: { $gt: now }
        },
        {
          $inc: { freeRetriesRemaining: -1 },
          $set: { inFlight: true }
        },
        { new: true }
      );

      if (!claimedDraft) {
        const concurrent = await AiDraftSession.findOne({
          draftToken: cleanDraftToken,
          user: userId,
          inFlight: true,
          expiresAt: { $gt: now }
        }).lean();
        if (concurrent) {
          return res.status(409).json({
            success: false,
            message: 'A quiz regeneration is already in progress. Please wait a moment.'
          });
        }
      }
    }

    // Free retry path (0 coins charged)
    if (claimedDraft) {
      let questions;
      try {
        questions = await generateQuizQuestions({
          topic: trimmedTopic,
          description: trimmedDescription,
          numQuestions,
          difficulty: difficulty as QuizDifficulty,
          usageFeature: 'host_quiz',
          userId
        });
      } catch (genError: any) {
        // Restore the free retry so a failed AI call never consumes a free spin
        await AiDraftSession.updateOne(
          { _id: claimedDraft._id },
          { $inc: { freeRetriesRemaining: 1 }, $set: { inFlight: false } }
        ).catch(() => {});
        console.error('AI quiz free regeneration failed:', genError);
        return res.status(502).json({
          success: false,
          message: 'AI quiz generation failed. Your free regeneration was preserved — please try again.'
        });
      }

      await AiDraftSession.updateOne(
        { _id: claimedDraft._id },
        { $set: { inFlight: false, expiresAt: new Date(Date.now() + AI_DRAFT_TTL_MS) } }
      ).catch(() => {});

      const existingUser = await User.findById(userId).select('coins').lean();
      return res.status(200).json({
        success: true,
        message: 'Quiz regenerated for free!',
        topic: trimmedTopic,
        description: trimmedDescription,
        difficulty,
        numQuestions,
        questions,
        coinsCharged: 0,
        remainingCoins: existingUser?.coins ?? 0,
        draftToken: claimedDraft.draftToken,
        freeRetriesRemaining: claimedDraft.freeRetriesRemaining
      });
    }

    // Paid generation path (initial call or after 2 free retries are spent)
    const config = await getGlobalConfig();
    const cost = config.aiGenerationCoinCost;

    // Atomic conditional deduction keeping `coins === paidCoins + bonusCoins` in sync
    const deducted = await deductUserCoinsAtomic(userId!, cost, { paidOnly: false });

    if (!deducted) {
      const existing = await User.findById(userId).select('coins');
      if (!existing) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      return res.status(400).json({
        success: false,
        message: `Insufficient coins. You need ${cost} coins to generate a quiz with AI. Current coins: ${existing.coins}`
      });
    }

    let questions;
    try {
      questions = await generateQuizQuestions({
        topic: trimmedTopic,
        description: trimmedDescription,
        numQuestions,
        difficulty: difficulty as QuizDifficulty,
        usageFeature: 'host_quiz',
        userId
      });
    } catch (genError: any) {
      // Never charge for a failed generation — refund exact paid/bonus split immediately.
      const refunded = await refundUserCoinsAtomic(userId!, deducted.paidCoinsUsed, deducted.bonusCoinsUsed);
      if (refunded) {
        emitWalletUpdate(req.app.get('socketio'), userId, {
          coins: refunded.coins,
          paidCoins: refunded.paidCoins,
          bonusCoins: refunded.bonusCoins
        });
      }
      console.error('AI quiz generation failed:', genError);
      return res.status(502).json({
        success: false,
        message: 'AI quiz generation failed. Your coins have been refunded — please try again.'
      });
    }

    const newDraftToken = crypto.randomBytes(16).toString('hex');
    await AiDraftSession.create({
      draftToken: newDraftToken,
      user: userId,
      freeRetriesRemaining: FREE_AI_REGENERATIONS_PER_PAID,
      inFlight: false,
      expiresAt: new Date(Date.now() + AI_DRAFT_TTL_MS)
    });

    await WalletTransaction.create({
      user: userId,
      type: 'ai_quiz_generation',
      coinsChange: -cost,
      amountMoney: 0,
      description: `AI-generated quiz: "${trimmedTopic}" (${numQuestions} questions, ${difficulty})`,
      status: 'completed'
    });
    emitWalletUpdate(req.app.get('socketio'), userId, {
      coins: deducted.coins,
      paidCoins: deducted.paidCoins,
      bonusCoins: deducted.bonusCoins
    });

    return res.status(200).json({
      success: true,
      message: 'Quiz generated successfully!',
      topic: trimmedTopic,
      description: trimmedDescription,
      difficulty,
      numQuestions,
      questions,
      coinsCharged: cost,
      remainingCoins: deducted.coins,
      draftToken: newDraftToken,
      freeRetriesRemaining: FREE_AI_REGENERATIONS_PER_PAID
    });
  } catch (error: any) {
    return sendServerError(res, error, 'generateQuizWithAI');
  }
};
