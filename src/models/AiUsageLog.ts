import { Schema, model, Document } from 'mongoose';

export type AiUsageFeature = 'host_quiz' | 'jackpot_quiz' | 'solo_custom' | 'daily_challenge';

export interface IAiUsageLog extends Document {
  feature: AiUsageFeature;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  topic?: string;
  user?: Schema.Types.ObjectId;
  createdAt: Date;
}

const AiUsageLogSchema = new Schema<IAiUsageLog>(
  {
    feature: {
      type: String,
      enum: ['host_quiz', 'jackpot_quiz', 'solo_custom', 'daily_challenge'],
      required: true,
      index: true
    },
    modelName: { type: String, required: true, maxlength: 80 },
    inputTokens: { type: Number, required: true, min: 0 },
    outputTokens: { type: Number, required: true, min: 0 },
    estimatedCostUsd: { type: Number, required: true, min: 0 },
    topic: { type: String, maxlength: 200 },
    user: { type: Schema.Types.ObjectId, ref: 'User' }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AiUsageLogSchema.index({ createdAt: -1 });
AiUsageLogSchema.index({ feature: 1, createdAt: -1 });

export const AiUsageLog = model<IAiUsageLog>('AiUsageLog', AiUsageLogSchema);
