import webpush from 'web-push';
import { Server } from 'socket.io';
import mongoose from 'mongoose';
import { User, IPushPreferences } from '../models/User';
import { GameSession } from '../models/GameSession';
import { JackpotEntry } from '../models/JackpotEntry';
import { SoloAttempt } from '../models/SoloModels';
import { ScheduledBroadcast } from '../models/ScheduledBroadcast';
import { getGlobalConfig } from '../models/AppConfig';
import { env } from '../config/env';
import {
  sendJackpotReminderEmail,
  sendJackpotRoomUpdatedEmail,
  sendPlatformAnnouncementEmail
} from './emailService';
import { settleYesterdayDailyChallengeWinner } from './dailyChallengeService';

const VAPID_PUBLIC_KEY = env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL = env.VAPID_EMAIL;

const pushConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

// Initialize web-push if keys are provided
if (pushConfigured) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  console.log('Web Push service configured successfully!');
} else {
  console.warn(
    'WARNING: VAPID keys missing in env. Web Push notifications will be inactive. Generate them with: npx web-push generate-vapid-keys'
  );
}

export type PushCategory = 'dailyChallenge' | 'jackpotAlerts' | 'announcements';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  renotify?: boolean;
  requireInteraction?: boolean;
}

export const isPushConfigured = (): boolean => pushConfigured;

const normalizePrefs = (prefs?: Partial<IPushPreferences> | null): IPushPreferences => ({
  dailyChallenge: prefs?.dailyChallenge !== false,
  jackpotAlerts: prefs?.jackpotAlerts !== false,
  announcements: prefs?.announcements !== false
});

const getLagosClock = (date = new Date()): { dateKey: string; yesterdayKey: string; hour: number } => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour) % 24;

  const yDate = new Date(`${dateKey}T12:00:00Z`);
  yDate.setUTCDate(yDate.getUTCDate() - 1);
  const yesterdayKey = yDate.toISOString().slice(0, 10);

  return { dateKey, yesterdayKey, hour };
};

// Register / upsert a Web Push subscription for a user
export const registerSubscription = async (
  userId: string,
  subscription: any,
  preferences?: Partial<IPushPreferences>
) => {
  if (!subscription || !subscription.endpoint || !subscription.keys?.auth || !subscription.keys?.p256dh) {
    throw new Error('Invalid push subscription payload');
  }

  const user = await User.findById(userId);
  if (!user) throw new Error('User not found');

  const existingIdx = user.pushSubscriptions.findIndex((sub) => sub.endpoint === subscription.endpoint);
  const cleanSub = {
    endpoint: String(subscription.endpoint),
    expirationTime: subscription.expirationTime ?? null,
    keys: {
      auth: String(subscription.keys.auth),
      p256dh: String(subscription.keys.p256dh)
    }
  };

  if (existingIdx >= 0) {
    user.pushSubscriptions[existingIdx] = cleanSub;
  } else {
    // Keep at most 8 most recent devices per account
    if (user.pushSubscriptions.length >= 8) {
      user.pushSubscriptions.shift();
    }
    user.pushSubscriptions.push(cleanSub);
  }

  if (preferences) {
    const current = normalizePrefs(user.pushPreferences);
    user.pushPreferences = {
      dailyChallenge: preferences.dailyChallenge !== undefined ? Boolean(preferences.dailyChallenge) : current.dailyChallenge,
      jackpotAlerts: preferences.jackpotAlerts !== undefined ? Boolean(preferences.jackpotAlerts) : current.jackpotAlerts,
      announcements: preferences.announcements !== undefined ? Boolean(preferences.announcements) : current.announcements
    };
  } else if (!user.pushPreferences) {
    user.pushPreferences = normalizePrefs();
  }

  await user.save();
  return {
    success: true,
    deviceCount: user.pushSubscriptions.length,
    preferences: normalizePrefs(user.pushPreferences)
  };
};

// Unregister a specific device endpoint (or all devices if endpoint omitted)
export const unregisterSubscription = async (userId: string, endpoint?: string) => {
  if (endpoint) {
    await User.updateOne(
      { _id: userId },
      { $pull: { pushSubscriptions: { endpoint } } }
    );
  } else {
    await User.updateOne(
      { _id: userId },
      { $set: { pushSubscriptions: [] } }
    );
  }
  const user = await User.findById(userId).select('pushSubscriptions pushPreferences').lean();
  return {
    success: true,
    deviceCount: user?.pushSubscriptions?.length || 0,
    preferences: normalizePrefs(user?.pushPreferences)
  };
};

// Read push subscription status & preferences for current user
export const getPushStatus = async (userId: string) => {
  const user = await User.findById(userId).select('pushSubscriptions pushPreferences').lean();
  const deviceCount = user?.pushSubscriptions?.length || 0;
  return {
    configured: pushConfigured,
    subscribed: deviceCount > 0,
    deviceCount,
    preferences: normalizePrefs(user?.pushPreferences)
  };
};

// Update notification topic preferences
export const updatePushPreferences = async (userId: string, partial: Partial<IPushPreferences>) => {
  const user = await User.findById(userId).select('pushSubscriptions pushPreferences');
  if (!user) throw new Error('User not found');

  const current = normalizePrefs(user.pushPreferences);
  user.pushPreferences = {
    dailyChallenge: partial.dailyChallenge !== undefined ? Boolean(partial.dailyChallenge) : current.dailyChallenge,
    jackpotAlerts: partial.jackpotAlerts !== undefined ? Boolean(partial.jackpotAlerts) : current.jackpotAlerts,
    announcements: partial.announcements !== undefined ? Boolean(partial.announcements) : current.announcements
  };
  await user.save();

  return {
    configured: pushConfigured,
    subscribed: user.pushSubscriptions.length > 0,
    deviceCount: user.pushSubscriptions.length,
    preferences: normalizePrefs(user.pushPreferences)
  };
};

// Send a push notification to a specific user across all their registered browser/PWA devices
export const sendPushNotification = async (
  userId: string,
  payload: PushPayload,
  category?: PushCategory,
  options?: { allowSuspended?: boolean }
): Promise<{ sent: number; failed: number }> => {
  if (!pushConfigured) return { sent: 0, failed: 0 };

  try {
    const user = await User.findById(userId)
      .select('pushSubscriptions pushPreferences status')
      .lean();

    if (!user || (!options?.allowSuspended && user.status === 'suspended') || !user.pushSubscriptions?.length) {
      return { sent: 0, failed: 0 };
    }

    if (category) {
      const prefs = normalizePrefs(user.pushPreferences);
      if (!prefs[category]) {
        return { sent: 0, failed: 0 };
      }
    }

    const notificationPayload = JSON.stringify({
      notification: {
        title: payload.title,
        body: payload.body,
        icon: '/images/icon-192-any.png',
        badge: '/images/icon-192-any.png',
        tag: payload.tag || 'quizhopper-alert',
        renotify: Boolean(payload.renotify),
        requireInteraction: Boolean(payload.requireInteraction),
        data: {
          url: payload.url || '/'
        }
      }
    });

    const deadEndpoints: string[] = [];
    let sent = 0;
    let failed = 0;

    await Promise.all(
      user.pushSubscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                auth: sub.keys.auth,
                p256dh: sub.keys.p256dh
              }
            },
            notificationPayload,
            {
              TTL: 60 * 60 * 6, // 6-hour delivery window for offline phones
              urgency: 'high' // Wake sleeping Android Doze / iOS APNs immediately
            }
          );
          sent += 1;
        } catch (err: any) {
          failed += 1;
          if (err?.statusCode === 410 || err?.statusCode === 404) {
            deadEndpoints.push(sub.endpoint);
          } else {
            console.error('[Push] Delivery failed for endpoint:', sub.endpoint?.slice(0, 60), err?.statusCode || err?.message);
          }
        }
      })
    );

    if (deadEndpoints.length > 0) {
      await User.updateOne(
        { _id: userId },
        { $pull: { pushSubscriptions: { endpoint: { $in: deadEndpoints } } } }
      ).catch(() => {});
    }

    return { sent, failed };
  } catch (err) {
    console.error('[Push] Error in sendPushNotification:', err);
    return { sent: 0, failed: 1 };
  }
};

// Send push notifications in controlled batches to a list of user IDs
export const sendPushToUsers = async (
  userIds: string[],
  payload: PushPayload,
  category?: PushCategory
): Promise<{ sent: number; failed: number }> => {
  if (!pushConfigured || userIds.length === 0) return { sent: 0, failed: 0 };

  const uniqueIds = Array.from(new Set(userIds.map(String).filter(Boolean)));
  let totalSent = 0;
  let totalFailed = 0;
  const BATCH_SIZE = 20;

  for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((uid) => sendPushNotification(uid, payload, category))
    );
    for (const r of results) {
      if (r.status === 'fulfilled') {
        totalSent += r.value.sent;
        totalFailed += r.value.failed;
      }
    }
  }

  return { sent: totalSent, failed: totalFailed };
};

// Broadcast a push notification to all subscribed active users opted into a category
export const sendPushToAllSubscribed = async (
  payload: PushPayload,
  category: PushCategory,
  options?: { excludeAdmins?: boolean }
): Promise<{ recipientUsers: number; sent: number }> => {
  if (!pushConfigured) return { recipientUsers: 0, sent: 0 };

  const filter: any = {
    status: 'active',
    'pushSubscriptions.0': { $exists: true },
    [`pushPreferences.${category}`]: { $ne: false }
  };

  if (options?.excludeAdmins) {
    filter.isAdmin = { $ne: true };
    filter.isSuperAdmin = { $ne: true };
  }

  const users = await User.find(filter).select('_id').lean();
  const ids = users.map((u) => String(u._id));
  if (ids.length === 0) return { recipientUsers: 0, sent: 0 };

  const { sent } = await sendPushToUsers(ids, payload, category);
  return { recipientUsers: ids.length, sent };
};

// Notify all paid seat-holders of a Jackpot or Creator room via BOTH PWA Push and Email
export const notifyJackpotSeatHolders = async (
  sessionId: string,
  payload: PushPayload,
  emailOptions?: {
    stage: '30m' | '10m' | 'start' | 'live';
    roomCategory?: 'jackpot' | 'creator';
    roomTitle: string;
    prizeLabel: string;
    gamePin: string;
    scheduledAt?: Date | string | null;
  }
): Promise<{ seatHolders: number; sent: number; emailsSent: number }> => {
  const entries = await JackpotEntry.find({
    gameSession: new mongoose.Types.ObjectId(sessionId),
    status: 'paid'
  })
    .populate('user', 'displayName email status')
    .lean();

  if (entries.length === 0) return { seatHolders: 0, sent: 0, emailsSent: 0 };

  const userIds = entries.map((e: any) => String(e.user?._id || e.user));

  let sent = 0;
  if (pushConfigured) {
    const pushRes = await sendPushToUsers(userIds, payload, 'jackpotAlerts');
    sent = pushRes.sent;
  }

  let emailsSent = 0;
  if (emailOptions) {
    const joinUrl = `${env.CLIENT_URL.replace(/\/+$/, '')}/join/jackpot/${emailOptions.gamePin}`;
    const recipients = entries
      .map((e: any) => ({
        email: e.user?.email as string | undefined,
        name: (e.user?.displayName || e.nickname || 'Player') as string,
        status: (e.user?.status || 'active') as string
      }))
      .filter((r) => Boolean(r.email) && r.status === 'active');

    const BATCH_SIZE = 15;
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((r) =>
          sendJackpotReminderEmail({
            to: r.email!,
            name: r.name,
            stage: emailOptions.stage,
            roomCategory: emailOptions.roomCategory,
            roomTitle: emailOptions.roomTitle,
            prizeLabel: emailOptions.prizeLabel,
            gamePin: emailOptions.gamePin,
            scheduledAt: emailOptions.scheduledAt,
            joinUrl
          })
        )
      );
      emailsSent += results.filter((res) => res.status === 'fulfilled' && res.value?.sent).length;
      if (i + BATCH_SIZE < recipients.length) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  return { seatHolders: userIds.length, sent, emailsSent };
};

// Notify all paid seat-holders via BOTH PWA Push and Email when an Admin or Creator updates room details
export const notifyJackpotRoomUpdated = async (params: {
  sessionId: string;
  gamePin: string;
  roomCategory?: 'jackpot' | 'creator';
  roomTitle: string;
  prizeLabel: string;
  changes: string[];
}): Promise<{ seatHolders: number; pushSent: number; emailsSent: number }> => {
  if (!params.changes.length) return { seatHolders: 0, pushSent: 0, emailsSent: 0 };

  const entries = await JackpotEntry.find({
    gameSession: new mongoose.Types.ObjectId(params.sessionId),
    status: 'paid'
  })
    .populate('user', 'displayName email status')
    .lean();

  if (entries.length === 0) return { seatHolders: 0, pushSent: 0, emailsSent: 0 };

  const userIds = entries.map((e: any) => String(e.user?._id || e.user));
  const summaryBody = params.changes.slice(0, 2).join(' • ');

  let pushSent = 0;
  if (pushConfigured) {
    const pushRes = await sendPushToUsers(
      userIds,
      {
        title: `📝 Event Updated: ${params.roomTitle}`,
        body: `${summaryBody}. Tap to review updated room settings.`,
        url: `/join/jackpot/${params.gamePin}`,
        tag: `jackpot-edit-${params.gamePin}`,
        renotify: true,
        requireInteraction: true
      },
      'jackpotAlerts'
    );
    pushSent = pushRes.sent;
  }

  let emailsSent = 0;
  const joinUrl = `${env.CLIENT_URL.replace(/\/+$/, '')}/join/jackpot/${params.gamePin}`;
  const recipients = entries
    .map((e: any) => ({
      email: e.user?.email as string | undefined,
      name: (e.user?.displayName || e.nickname || 'Player') as string,
      status: (e.user?.status || 'active') as string
    }))
    .filter((r) => Boolean(r.email) && r.status === 'active');

  const BATCH_SIZE = 15;
  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const batch = recipients.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((r) =>
        sendJackpotRoomUpdatedEmail({
          to: r.email!,
          name: r.name,
          roomCategory: params.roomCategory,
          roomTitle: params.roomTitle,
          prizeLabel: params.prizeLabel,
          gamePin: params.gamePin,
          changes: params.changes,
          joinUrl
        })
      )
    );
    emailsSent += results.filter((res) => res.status === 'fulfilled' && res.value?.sent).length;
    if (i + BATCH_SIZE < recipients.length) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  return { seatHolders: userIds.length, pushSent, emailsSent };
};

// ============================================================================
// Automated Background Notification Scheduler (30s tick)
//   1) Reserved Jackpot & Creator Seat Reminders: 30-min, 10-min, and Kickoff Time (PWA Push + Email)
//   2) Daily Challenge & Streak-Saver Reminder (6:00 PM Africa/Lagos)
// ============================================================================
let pushSchedulerStarted = false;
let pushTickRunning = false;

const runJackpotCountdownPushes = async () => {
  const now = new Date();
  const minWindow30End = new Date(now.getTime() + 31 * 60 * 1000);
  const minWindow30Start = new Date(now.getTime() + 11 * 60 * 1000);
  const minWindow10End = new Date(now.getTime() + 11 * 60 * 1000);
  const minWindow10Start = new Date(now.getTime() + 30 * 1000);
  const startWindowEnd = new Date(now.getTime() + 25 * 1000);
  const startWindowStart = new Date(now.getTime() - 5 * 60 * 1000);

  // 1) 30-Minute Kickoff Reminder (PWA Push + Email)
  const sessions30m = await GameSession.find({
    isJackpot: true,
    state: 'LOBBY',
    'jackpot.scheduledAt': { $gt: minWindow30Start, $lte: minWindow30End },
    'jackpot.reminder30mSent': { $ne: true }
  })
    .select('_id gamePin jackpot.title jackpot.prizeLabel jackpot.scheduledAt jackpot.roomCategory')
    .lean();

  for (const session of sessions30m) {
    const claimed = await GameSession.findOneAndUpdate(
      { _id: session._id, 'jackpot.reminder30mSent': { $ne: true } },
      { $set: { 'jackpot.reminder30mSent': true } },
      { new: true }
    ).lean();
    if (!claimed) continue;

    const scheduledMs = session.jackpot?.scheduledAt ? new Date(session.jackpot.scheduledAt).getTime() : now.getTime();
    const minsLeft = Math.max(11, Math.round((scheduledMs - now.getTime()) / 60000));
    const title = session.jackpot?.title || 'Live Prize Arena';
    const roomCategory = session.jackpot?.roomCategory === 'creator' ? 'creator' : 'jackpot';

    const result = await notifyJackpotSeatHolders(
      String(session._id),
      {
        title: `⏰ ${minsLeft} min to Kickoff — ${title}`,
        body: `Your reserved seat starts in ~${minsLeft} mins! Get ready for PIN ${session.gamePin}.`,
        url: `/join/jackpot/${session.gamePin}`,
        tag: `jackpot-30m-${session.gamePin}`,
        renotify: true,
        requireInteraction: true
      },
      {
        stage: '30m',
        roomCategory,
        roomTitle: title,
        prizeLabel: session.jackpot?.prizeLabel || '',
        gamePin: session.gamePin,
        scheduledAt: session.jackpot?.scheduledAt
      }
    );
    if (result.seatHolders > 0) {
      console.log(
        `[PushScheduler] 30-min reminder for PIN ${session.gamePin}: push=${result.sent}, emails=${result.emailsSent} across ${result.seatHolders} seat holder(s).`
      );
    }
  }

  // 2) 10-Minute Final Call Reminder (PWA Push + Email)
  const sessions10m = await GameSession.find({
    isJackpot: true,
    state: 'LOBBY',
    'jackpot.scheduledAt': { $gt: minWindow10Start, $lte: minWindow10End },
    'jackpot.reminder10mSent': { $ne: true }
  })
    .select('_id gamePin jackpot.title jackpot.prizeLabel jackpot.scheduledAt jackpot.roomCategory')
    .lean();

  for (const session of sessions10m) {
    const claimed = await GameSession.findOneAndUpdate(
      { _id: session._id, 'jackpot.reminder10mSent': { $ne: true } },
      { $set: { 'jackpot.reminder10mSent': true, 'jackpot.reminder15mPushSent': true } },
      { new: true }
    ).lean();
    if (!claimed) continue;

    const scheduledMs = session.jackpot?.scheduledAt ? new Date(session.jackpot.scheduledAt).getTime() : now.getTime();
    const minsLeft = Math.max(1, Math.round((scheduledMs - now.getTime()) / 60000));
    const title = session.jackpot?.title || 'Live Prize Arena';
    const roomCategory = session.jackpot?.roomCategory === 'creator' ? 'creator' : 'jackpot';

    const result = await notifyJackpotSeatHolders(
      String(session._id),
      {
        title: `⚡ ${minsLeft} min to Kickoff — ${title}`,
        body: `Almost time! Tap now to enter lobby PIN ${session.gamePin} before Question #1.`,
        url: `/join/jackpot/${session.gamePin}`,
        tag: `jackpot-10m-${session.gamePin}`,
        renotify: true,
        requireInteraction: true
      },
      {
        stage: '10m',
        roomCategory,
        roomTitle: title,
        prizeLabel: session.jackpot?.prizeLabel || '',
        gamePin: session.gamePin,
        scheduledAt: session.jackpot?.scheduledAt
      }
    );
    if (result.seatHolders > 0) {
      console.log(
        `[PushScheduler] 10-min reminder for PIN ${session.gamePin}: push=${result.sent}, emails=${result.emailsSent} across ${result.seatHolders} seat holder(s).`
      );
    }
  }

  // 3) Scheduled Start Time Reached Alert (PWA Push + Email) while waiting in LOBBY
  const sessionsStart = await GameSession.find({
    isJackpot: true,
    state: 'LOBBY',
    'jackpot.scheduledAt': { $gte: startWindowStart, $lte: startWindowEnd },
    'jackpot.scheduledStartAlertSent': { $ne: true },
    'jackpot.livePushSent': { $ne: true }
  })
    .select('_id gamePin jackpot.title jackpot.prizeLabel jackpot.scheduledAt jackpot.roomCategory')
    .lean();

  for (const session of sessionsStart) {
    const claimed = await GameSession.findOneAndUpdate(
      { _id: session._id, 'jackpot.scheduledStartAlertSent': { $ne: true } },
      { $set: { 'jackpot.scheduledStartAlertSent': true } },
      { new: true }
    ).lean();
    if (!claimed) continue;

    const title = session.jackpot?.title || 'Live Prize Arena';
    const roomCategory = session.jackpot?.roomCategory === 'creator' ? 'creator' : 'jackpot';

    const result = await notifyJackpotSeatHolders(
      String(session._id),
      {
        title: `🎯 Kickoff Time! — ${title}`,
        body: `It's start time! Join lobby PIN ${session.gamePin} now so you don't miss Question #1.`,
        url: `/join/jackpot/${session.gamePin}`,
        tag: `jackpot-start-${session.gamePin}`,
        renotify: true,
        requireInteraction: true
      },
      {
        stage: 'start',
        roomCategory,
        roomTitle: title,
        prizeLabel: session.jackpot?.prizeLabel || '',
        gamePin: session.gamePin,
        scheduledAt: session.jackpot?.scheduledAt
      }
    );
    if (result.seatHolders > 0) {
      console.log(
        `[PushScheduler] Kickoff-time alert for PIN ${session.gamePin}: push=${result.sent}, emails=${result.emailsSent} across ${result.seatHolders} seat holder(s).`
      );
    }
  }
};

const runDailyChallengeReminderPushes = async () => {
  const { dateKey, yesterdayKey, hour } = getLagosClock();

  // Send once daily starting at 6:00 PM Africa/Lagos (18:00–21:59 WAT)
  if (hour < 18 || hour >= 22) return;

  const candidates = await User.find({
    status: 'active',
    'pushSubscriptions.0': { $exists: true },
    'pushPreferences.dailyChallenge': { $ne: false },
    lastDailyPushDateKey: { $ne: dateKey }
  })
    .select('_id displayName')
    .limit(100)
    .lean();

  if (candidates.length === 0) return;

  const candidateIds = candidates.map((u) => u._id);

  // Atomically mark this batch as processed for today so overlapping ticks never double-send
  await User.updateMany(
    { _id: { $in: candidateIds }, lastDailyPushDateKey: { $ne: dateKey } },
    { $set: { lastDailyPushDateKey: dateKey } }
  );

  // Check who already played today's Daily Challenge (skip them!) & who has an active streak from yesterday
  const [playedTodayIds, playedYesterdayIds] = await Promise.all([
    SoloAttempt.distinct('user', {
      user: { $in: candidateIds },
      mode: 'daily_challenge',
      dateKey
    }),
    SoloAttempt.distinct('user', {
      user: { $in: candidateIds },
      mode: 'daily_challenge',
      dateKey: yesterdayKey
    })
  ]);

  const playedTodaySet = new Set(playedTodayIds.map(String));
  const streakAtRiskSet = new Set(playedYesterdayIds.map(String));

  const streakUsers: string[] = [];
  const regularUsers: string[] = [];

  for (const u of candidates) {
    const uid = String(u._id);
    if (playedTodaySet.has(uid)) continue;
    if (streakAtRiskSet.has(uid)) {
      streakUsers.push(uid);
    } else {
      regularUsers.push(uid);
    }
  }

  let dailyWinnerCoins = 2;
  try {
    const cfg = await getGlobalConfig();
    dailyWinnerCoins = Math.max(0, Math.round(Number(cfg.dailyChallengeWinnerCoins ?? 2)));
  } catch {}
  const prizeLine = dailyWinnerCoins > 0
    ? ` #1 on Today’s Top Players wins ${dailyWinnerCoins} Coin${dailyWinnerCoins === 1 ? '' : 's'}!`
    : '';

  if (streakUsers.length > 0) {
    await sendPushToUsers(
      streakUsers,
      {
        title: '🔥 Protect Your Daily Streak!',
        body: `You haven’t played today’s Daily Challenge yet — play 1 of today’s 10 fresh quizzes!${prizeLine}`,
        url: '/solo',
        tag: `daily-challenge-${dateKey}`,
        renotify: false
      },
      'dailyChallenge'
    );
  }

  if (regularUsers.length > 0) {
    await sendPushToUsers(
      regularUsers,
      {
        title: '✨ Today’s 10 Daily AI Quizzes Are Live!',
        body: `Test your speed solo or race AI Opponents & climb Today’s Top Players.${prizeLine}`,
        url: '/solo',
        tag: `daily-challenge-${dateKey}`,
        renotify: false
      },
      'dailyChallenge'
    );
  }

  const totalNotified = streakUsers.length + regularUsers.length;
  if (totalNotified > 0) {
    console.log(
      `[PushScheduler] Daily Challenge reminder (${dateKey}): ${streakUsers.length} streak-saver + ${regularUsers.length} regular.`
    );
  }
};

export interface BroadcastDeliveryResult {
  emailRecipientCount: number;
  pushDispatched: boolean;
}

const NAME_TOKEN_REGEX = /\{\{\s*(?:name|first[_ ]?name)\s*\}\}|\{\s*(?:name|first[_ ]?name)\s*\}/gi;

const hasNamePlaceholder = (template: string): boolean => {
  NAME_TOKEN_REGEX.lastIndex = 0;
  return NAME_TOKEN_REGEX.test(template);
};

const personalizeBroadcastText = (template: string, recipientName?: string): string => {
  const cleanName = (recipientName || '').trim() || 'Hopper';
  return template.replace(NAME_TOKEN_REGEX, cleanName);
};

const sendPersonalizedAnnouncementPushes = async (
  templateMessage: string,
  broadcastTag?: string
): Promise<{ recipientUsers: number; sent: number }> => {
  if (!pushConfigured) return { recipientUsers: 0, sent: 0 };

  const subscribers = await User.find({
    status: 'active',
    'pushSubscriptions.0': { $exists: true },
    'pushPreferences.announcements': { $ne: false }
  })
    .select('_id displayName pushSubscriptions')
    .lean();

  if (subscribers.length === 0) return { recipientUsers: 0, sent: 0 };

  const hasToken = hasNamePlaceholder(templateMessage);
  const tag = broadcastTag || 'quizhopper-broadcast';
  let totalSent = 0;
  const BATCH_SIZE = 20;

  for (let i = 0; i < subscribers.length; i += BATCH_SIZE) {
    const batch = subscribers.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (subUser: any) => {
        const cleanName = (subUser.displayName || '').trim() || 'Player';
        const personalizedBody = personalizeBroadcastText(templateMessage, cleanName);
        const title = hasToken
          ? `📣 Quiz Hopper · For ${cleanName}`
          : `📣 Hey ${cleanName} — Quiz Hopper`;

        const payloadString = JSON.stringify({
          notification: {
            title,
            body: personalizedBody,
            icon: '/images/icon-192-any.png',
            badge: '/images/icon-192-any.png',
            tag,
            renotify: true,
            requireInteraction: false,
            data: { url: '/host/dashboard' }
          }
        });

        const deadEndpoints: string[] = [];
        for (const sub of subUser.pushSubscriptions || []) {
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: {
                  auth: sub.keys.auth,
                  p256dh: sub.keys.p256dh
                }
              },
              payloadString,
              {
                TTL: 60 * 60 * 6,
                urgency: 'high'
              }
            );
            totalSent += 1;
          } catch (err: any) {
            if (err?.statusCode === 410 || err?.statusCode === 404) {
              deadEndpoints.push(sub.endpoint);
            } else {
              console.error('[BroadcastPush] Delivery failed:', err?.statusCode || err?.message);
            }
          }
        }

        if (deadEndpoints.length > 0) {
          await User.updateOne(
            { _id: subUser._id },
            { $pull: { pushSubscriptions: { endpoint: { $in: deadEndpoints } } } }
          ).catch(() => {});
        }
      })
    );
  }

  return { recipientUsers: subscribers.length, sent: totalSent };
};

/**
 * Dispatches a platform-wide announcement across live sockets, PWA push, and
 * active verified user emails. Replaces `{name}` / `{{name}}` per user so
 * push notifications and emails address every recipient personally.
 */
export const deliverBroadcastNow = async ({
  io,
  message,
  sendPush = true,
  sendEmail = true,
  broadcastTag
}: {
  io?: Server;
  message: string;
  sendPush?: boolean;
  sendEmail?: boolean;
  broadcastTag?: string;
}): Promise<BroadcastDeliveryResult> => {
  const trimmedMessage = message.trim();

  if (io) {
    io.emit('system_announcement', {
      message: trimmedMessage,
      date: new Date()
    });
  }

  let emailRecipientCount = 0;

  if (sendPush) {
    void sendPersonalizedAnnouncementPushes(trimmedMessage, broadcastTag).catch((pushErr) =>
      console.error('[BroadcastPush] Background push dispatch failed:', pushErr)
    );
  }

  if (sendEmail) {
    const recipients = await User.find({
      status: 'active',
      emailVerified: { $ne: false },
      email: { $exists: true, $ne: '' }
    }).select('displayName email');

    emailRecipientCount = recipients.length;
    const appUrl = env.CLIENT_URL.replace(/\/+$/, '');

    void (async () => {
      try {
        const BATCH_SIZE = 15;
        for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
          const batch = recipients.slice(i, i + BATCH_SIZE);
          await Promise.allSettled(
            batch.map((u) => {
              const personalName = (u.displayName || '').trim() || 'Player';
              return sendPlatformAnnouncementEmail({
                to: u.email,
                name: personalName,
                message: personalizeBroadcastText(trimmedMessage, personalName),
                appUrl
              });
            })
          );
          if (i + BATCH_SIZE < recipients.length) {
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
      } catch (emailErr) {
        console.error('[BroadcastEmail] Background announcement email dispatch failed:', emailErr);
      }
    })();
  }

  return {
    emailRecipientCount,
    pushDispatched: sendPush
  };
};

/**
 * Claims and dispatches every due scheduled broadcast in chronological order.
 * Atomic `findOneAndUpdate` ensures concurrent ticks never double-send, while
 * the loop handles multiple broadcasts scheduled for the exact same timestamp.
 */
const processDueScheduledBroadcasts = async (io?: Server) => {
  while (true) {
    const now = new Date();
    const job = await ScheduledBroadcast.findOneAndUpdate(
      { status: 'scheduled', scheduledFor: { $lte: now } },
      { $set: { status: 'processing' } },
      { sort: { scheduledFor: 1, createdAt: 1 }, new: true }
    );
    if (!job) break;

    try {
      const result = await deliverBroadcastNow({
        io,
        message: job.message,
        sendPush: job.sendPush !== false,
        sendEmail: job.sendEmail !== false,
        broadcastTag: `quizhopper-broadcast-${job._id.toString()}`
      });
      await ScheduledBroadcast.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'sent',
            sentAt: new Date(),
            emailRecipientCount: result.emailRecipientCount
          }
        }
      );
      console.log(
        `[PushScheduler] Dispatched scheduled broadcast ${job._id.toString()} (emails=${result.emailRecipientCount}, push=${result.pushDispatched}).`
      );
    } catch (err: any) {
      const errMsg = String(err?.message || err || 'Unknown dispatch error').slice(0, 300);
      await ScheduledBroadcast.updateOne(
        { _id: job._id },
        { $set: { status: 'failed', errorMessage: errMsg } }
      );
      console.error(`[PushScheduler] Failed scheduled broadcast ${job._id.toString()}:`, err);
    }
  }
};

let lastTickStartedAt = 0;
let activeIo: Server | undefined;

const executePushTick = async (io?: Server) => {
  if (pushTickRunning) return;
  pushTickRunning = true;
  lastTickStartedAt = Date.now();
  try {
    await processDueScheduledBroadcasts(io ?? activeIo);
    await runJackpotCountdownPushes();
    await settleYesterdayDailyChallengeWinner(io ?? activeIo);
    if (pushConfigured) {
      await runDailyChallengeReminderPushes();
    }
  } catch (err) {
    console.error('[PushScheduler] Tick error:', err);
  } finally {
    pushTickRunning = false;
  }
};

/**
 * Allows external cron/health monitors to nudge the scheduler on cold-sleeping
 * hosts without starving or overlapping the 30-second background interval.
 */
export const runPushSchedulerTickOnce = (io?: Server) => {
  if (Date.now() - lastTickStartedAt < 20 * 1000) return;
  void executePushTick(io);
};

export const startPushNotificationScheduler = (io?: Server) => {
  if (io) activeIo = io;
  if (pushSchedulerStarted) return;
  pushSchedulerStarted = true;

  console.log('[PushScheduler] Initialized (30s scan for Jackpot/Creator alerts, scheduled broadcasts, Daily Challenge #1 settlement & 6 PM WAT reminders).');

  // Run first scan 10s after boot, then every 30 seconds
  setTimeout(() => void executePushTick(activeIo), 10000).unref();
  setInterval(() => void executePushTick(activeIo), 30 * 1000).unref();

  // Best-effort public self-keepalive on Render/cloud hosts when an external
  // URL is configured so background timers survive low-traffic periods.
  const keepAliveBase = (process.env.RENDER_EXTERNAL_URL || env.BACKEND_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (env.isProduction && /^https:\/\//i.test(keepAliveBase) && !/localhost/i.test(keepAliveBase)) {
    const keepAliveUrl = `${keepAliveBase}/health`;
    setInterval(() => {
      fetch(keepAliveUrl, { method: 'GET' }).catch(() => {});
    }, 10 * 60 * 1000).unref();
  }
};
