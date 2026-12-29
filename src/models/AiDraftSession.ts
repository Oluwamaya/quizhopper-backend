import { Schema, model, Document } from 'mongoose';

// Tracks temporary unsaved AI quiz drafts so hosts get up to 2 free regenerations
// per 5-coin payment while refining their quiz before saving.
export interface IAiDraftSession extends Document {
  draftToken: string;
  user: Schema.Types.ObjectId;
  freeRetriesRemaining: number;
  inFlight: boolean;
  expiresAt: Date;
}

const AiDraftSessionSchema = new Schema<IAiDraftSession>(
  {
    draftToken: { type: String, required: true, unique: true, maxlength: 80 },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    freeRetriesRemaining: { type: Number, required: true, default: 2, min: 0, max: 5 },
    inFlight: { type: Boolean, required: true, default: false },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const AiDraftSession = model<IAiDraftSession>('AiDraftSession', AiDraftSessionSchema);
