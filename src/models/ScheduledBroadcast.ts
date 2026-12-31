import mongoose, { Document, Schema } from 'mongoose';

export type ScheduledBroadcastStatus =
  | 'scheduled'
  | 'processing'
  | 'sent'
  | 'failed'
  | 'cancelled';

export interface IScheduledBroadcast extends Document {
  message: string;
  sendPush: boolean;
  sendEmail: boolean;
  scheduledFor: Date;
  status: ScheduledBroadcastStatus;
  createdBy?: mongoose.Types.ObjectId;
  sentAt?: Date;
  cancelledAt?: Date;
  emailRecipientCount: number;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ScheduledBroadcastSchema: Schema = new Schema(
  {
    message: { type: String, required: true, trim: true, maxlength: 750 },
    sendPush: { type: Boolean, default: true },
    sendEmail: { type: Boolean, default: true },
    scheduledFor: { type: Date, required: true },
    status: {
      type: String,
      enum: ['scheduled', 'processing', 'sent', 'failed', 'cancelled'],
      default: 'scheduled'
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentAt: { type: Date },
    cancelledAt: { type: Date },
    emailRecipientCount: { type: Number, default: 0 },
    errorMessage: { type: String, maxlength: 300 }
  },
  { timestamps: true }
);

ScheduledBroadcastSchema.index({ status: 1, scheduledFor: 1 });
ScheduledBroadcastSchema.index({ createdAt: -1 });

export const ScheduledBroadcast = mongoose.model<IScheduledBroadcast>(
  'ScheduledBroadcast',
  ScheduledBroadcastSchema
);
