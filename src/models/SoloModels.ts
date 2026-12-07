import { Schema, model, Document } from 'mongoose';

export interface ISoloQuestion {
  question: string;
  options: string[];
  correctOption: string;
  explanation?: string;
  timeLimit: number;
}

const SoloQuestionSchema = new Schema<ISoloQuestion>(
  {
    question: { type: String, required: true, maxlength: 500 },
    options: { type: [String], required: true },
    correctOption: { type: String, required: true, maxlength: 200 },
    explanation: { type: String, maxlength: 300 },
    timeLimit: { type: Number, required: true, default: 15 }
  },
  { _id: false }
);

// Up to 10 distinct AI-generated Daily Challenge quizzes per calendar day (Africa/Lagos).
// Players randomly receive one of today's 10 daily packs they haven't played yet.
export interface IDailyChallengePack extends Document {
  dateKey: string; // YYYY-MM-DD in Africa/Lagos
  slot: number; // 1..10
  topic: string;
  category: string;
  difficulty: 'easy' | 'medium' | 'hard';
  questions: ISoloQuestion[];
  createdAt: Date;
}

const DailyChallengePackSchema = new Schema<IDailyChallengePack>(
  {
    dateKey: { type: String, required: true, index: true },
    slot: { type: Number, required: true, min: 1, max: 10 },
    topic: { type: String, required: true, maxlength: 160 },
    category: { type: String, required: true, maxlength: 80 },
    difficulty: { type: String, enum: ['easy', 'medium', 'hard'], default: 'medium' },
    questions: { type: [SoloQuestionSchema], required: true }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

DailyChallengePackSchema.index({ dateKey: 1, slot: 1 }, { unique: true });

export const DailyChallengePack = model<IDailyChallengePack>('DailyChallengePack', DailyChallengePackSchema);

// 24-hour cache of custom Solo AI topic packs so popular repeat topics serve instantly at $0 API cost.
export interface ISoloTopicCache extends Document {
  cacheKey: string;
  topic: string;
  difficulty: 'easy' | 'medium' | 'hard';
  questionCount: number;
  questions: ISoloQuestion[];
  expiresAt: Date;
  createdAt: Date;
}

const SoloTopicCacheSchema = new Schema<ISoloTopicCache>(
  {
    cacheKey: { type: String, required: true, unique: true },
    topic: { type: String, required: true, maxlength: 160 },
    difficulty: { type: String, enum: ['easy', 'medium', 'hard'], required: true },
    questionCount: { type: Number, required: true },
    questions: { type: [SoloQuestionSchema], required: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const SoloTopicCache = model<ISoloTopicCache>('SoloTopicCache', SoloTopicCacheSchema);

// Completed Solo / vs-AI Practice / Daily Challenge runs (completely isolated from prize rooms!)
export interface ISoloAttempt extends Document {
  user?: Schema.Types.ObjectId;
  guestId?: string;
  nickname: string;
  avatar: string;
  mode: 'solo' | 'vs_ai' | 'daily_challenge';
  dateKey?: string;
  dailySlot?: number;
  topic: string;
  difficulty: 'easy' | 'medium' | 'hard';
  questionCount: number;
  correctCount: number;
  score: number;
  maxStreak: number;
  totalAnswerTimeMs: number;
  botCount: number;
  botSkill?: 'casual' | 'competitive' | 'pro';
  playerRank: number;
  beatAllBots: boolean;
  createdAt: Date;
}

const SoloAttemptSchema = new Schema<ISoloAttempt>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    guestId: { type: String, maxlength: 80, index: true },
    nickname: { type: String, required: true, maxlength: 32 },
    avatar: { type: String, default: '' },
    mode: { type: String, enum: ['solo', 'vs_ai', 'daily_challenge'], required: true, index: true },
    dateKey: { type: String, maxlength: 16, index: true },
    dailySlot: { type: Number, min: 1, max: 10 },
    topic: { type: String, required: true, maxlength: 160 },
    difficulty: { type: String, enum: ['easy', 'medium', 'hard'], required: true },
    questionCount: { type: Number, required: true, min: 1, max: 25 },
    correctCount: { type: Number, required: true, min: 0 },
    score: { type: Number, required: true, min: 0 },
    maxStreak: { type: Number, required: true, min: 0, default: 0 },
    totalAnswerTimeMs: { type: Number, required: true, min: 0, default: 0 },
    botCount: { type: Number, default: 0, min: 0, max: 10 },
    botSkill: { type: String, enum: ['casual', 'competitive', 'pro'] },
    playerRank: { type: Number, default: 1, min: 1 },
    beatAllBots: { type: Boolean, default: false }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

SoloAttemptSchema.index({ user: 1, createdAt: -1 });
SoloAttemptSchema.index({ user: 1, mode: 1, dateKey: 1 });
SoloAttemptSchema.index({ guestId: 1, mode: 1 });
SoloAttemptSchema.index({ mode: 1, dateKey: 1, score: -1, totalAnswerTimeMs: 1 });

export const SoloAttempt = model<ISoloAttempt>('SoloAttempt', SoloAttemptSchema);
