import { Schema, model, Document } from 'mongoose';

export interface IQuestion {
  question: string;
  options: string[];
  correctOption: string; // The correct answer text (matching one of the options)
  timeLimit: number;     // Time limit in seconds (defaults to 10)
}

export interface IQuiz extends Document {
  title: string;
  description?: string;
  creator?: Schema.Types.ObjectId | string; // Reference to User. If null, it's a default system quiz
  questions: IQuestion[];
  isDefault: boolean;                       // True for Current Affairs, Software Dev testing quizzes
  isJackpot?: boolean;                      // True for backing quizzes created exclusively for Jackpot Rooms
  createdAt: Date;
}

const QuestionSchema = new Schema<IQuestion>({
  question: { type: String, required: true, maxlength: 500 },
  options: [{ type: String, required: true, maxlength: 200 }],
  correctOption: { type: String, required: true, maxlength: 200 },
  timeLimit: { type: Number, default: 10 }
});

const QuizSchema = new Schema<IQuiz>({
  title: { type: String, required: true, maxlength: 120 },
  description: { type: String, maxlength: 1000 },
  creator: { type: Schema.Types.ObjectId, ref: 'User' },
  questions: [QuestionSchema],
  isDefault: { type: Boolean, default: false },
  isJackpot: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});

// Covers getUserLibrary's {creator: userId} lookups —
// every host's dashboard load touches this.
QuizSchema.index({ creator: 1 });

export const Quiz = model<IQuiz>('Quiz', QuizSchema);
