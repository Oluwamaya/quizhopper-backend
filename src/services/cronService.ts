import { Server } from 'socket.io';
import { GameSession } from '../models/GameSession';
import { delRoomCache } from './redisService';
import { clearRoomMemory, forceCloseActiveRoom } from '../sockets/gameSocket';
import { cancelAndRefundJackpotRoom } from './jackpotService';
import { reconcilePendingWithdrawals } from './withdrawalService';

// Jackpot lobbies that sit unstarted for 60 minutes are auto-cancelled and
// every paid player's entry coins are refunded automatically.
const JACKPOT_LOBBY_TIMEOUT_MINUTES = 60;

export const startSessionCleanupCron = (io: Server) => {
  console.log('[Cron] Session cleanup scheduler initialized. Scanning every 5 minutes.');

  // Run cleanup routine every 5 minutes (300,000 milliseconds)
  setInterval(async () => {
    try {
      const now = new Date();
      
      // Find all sessions that are not marked as finished or cancelled
      const activeSessions = await GameSession.find({ state: { $nin: ['FINISHED', 'CANCELLED'] } });

      for (const session of activeSessions) {
        const ageMs = now.getTime() - session.createdAt.getTime();
        const ageMinutes = ageMs / (1000 * 60);

        // Jackpot rooms: auto-cancel & refund all paid players if never started
        // within 60 minutes of its scheduled start time (or creation time if
        // unscheduled), or if abandoned mid-game for over 2 hours.
        if (session.isJackpot) {
          const scheduledMs = session.jackpot?.scheduledAt
            ? new Date(session.jackpot.scheduledAt).getTime()
            : 0;
          const anchorMs = Math.max(session.createdAt.getTime(), Number.isFinite(scheduledMs) ? scheduledMs : 0);
          const minutesPastAnchor = (now.getTime() - anchorMs) / (1000 * 60);

          let jackpotReason = '';
          if (session.state === 'LOBBY' && minutesPastAnchor >= JACKPOT_LOBBY_TIMEOUT_MINUTES) {
            jackpotReason = `Jackpot room did not start within ${JACKPOT_LOBBY_TIMEOUT_MINUTES} minutes`;
          } else if (session.state !== 'LOBBY') {
            const activeAnchorMs = Math.max(
              anchorMs,
              session.questionActiveSince ? new Date(session.questionActiveSince).getTime() : 0
            );
            const activeAgeMinutes = (now.getTime() - activeAnchorMs) / (1000 * 60);
            if (activeAgeMinutes >= 120) {
              jackpotReason = 'Active Jackpot room remained open for over 2 hours without finishing';
            }
          }

          if (jackpotReason) {
            const refundResult = await cancelAndRefundJackpotRoom(
              io,
              { sessionId: String(session._id) },
              jackpotReason
            );
            await forceCloseActiveRoom(
              io,
              session.gamePin,
              'This Jackpot Room did not complete and was automatically cancelled. Any entry coins have been refunded to your wallet.'
            );
            console.log(
              `[Cron] Auto-cancelled Jackpot room:${session.gamePin} (${jackpotReason}). Refunded ${refundResult.totalCoinsRefunded} coins across ${refundResult.refundedCount} player(s).`
            );
          }
          continue;
        }

        let shouldClose = false;
        let reason = '';

        const scheduledMs = session.scheduledAt ? new Date(session.scheduledAt).getTime() : 0;
        const standardAnchorMs = Math.max(
          session.createdAt.getTime(),
          Number.isFinite(scheduledMs) ? scheduledMs : 0
        );
        const minutesPastAnchor = (now.getTime() - standardAnchorMs) / (1000 * 60);

        // Case 1: Lobby created (or scheduled window passed) but empty for over 30 minutes
        if (session.state === 'LOBBY' && session.players.length === 0 && minutesPastAnchor >= 30) {
          shouldClose = true;
          reason = 'Lobby remained empty for over 30 minutes past open time';
        }
        
        // Case 2: Abandoned live room open for over 2 hours (host forgot to end it)
        if (session.state !== 'LOBBY' && minutesPastAnchor >= 120) {
          shouldClose = true;
          reason = 'Active match remained open for over 2 hours';
        }

        if (shouldClose) {
          session.state = 'FINISHED';
          session.finishedAt = now;
          await session.save();

          // Delete from Redis cache and this process's in-memory room caches —
          // without this, every abandoned lobby/match the cron force-closes
          // would leave its quiz + session data sitting in memory forever.
          await delRoomCache(session.gamePin);
          clearRoomMemory(session.gamePin);

          // Evict all sockets in that room
          io.to(`room:${session.gamePin}`).emit('room_closed', {
            message: 'This session has been closed due to inactivity.'
          });

          // Force clients to leave the channel room
          const roomName = `room:${session.gamePin}`;
          const activeSockets = io.sockets.adapter.rooms.get(roomName);
          if (activeSockets) {
            for (const socketId of activeSockets) {
              const clientSocket = io.sockets.sockets.get(socketId);
              if (clientSocket) {
                clientSocket.leave(roomName);
              }
            }
          }

          console.log(`[Cron] Automatically closed inactive session room:${session.gamePin}. Reason: ${reason}`);
        }
      }

      // Reconcile any withdrawals stuck in 'processing' > 10 mins against Paystack
      await reconcilePendingWithdrawals(io).catch((wErr) =>
        console.error('[Cron] Withdrawal reconciliation error:', wErr)
      );
    } catch (err) {
      console.error('[Cron] Error running session cleanup:', err);
    }
  }, 300000); // 5 minutes
};
