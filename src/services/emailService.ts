import { env } from '../config/env';

export const isEmailConfigured = (): boolean => {
  return Boolean(env.ZEPTO_MAIL_API_KEY && env.ZEPTO_MAIL_FROM_EMAIL);
};

const escapeHtml = (value: string): string =>
  String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatZeptoAuthHeader = (rawKey: string): string => {
  const trimmed = rawKey.trim();
  if (/^Zoho-enczapikey\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Zoho-enczapikey ${trimmed}`;
};

const wrapEmailLayout = (title: string, bodyHtml: string): string => `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background:#0c081e;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#e2e8f0;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0c081e;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#16102b;border:1px solid #2d2350;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px;background:linear-gradient(135deg,#0070f3 0%,#7928ca 100%);text-align:center;">
              <h1 style="margin:0;font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.3px;">Quiz Hopper</h1>
              <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,0.88);">${escapeHtml(title)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;font-size:15px;line-height:1.6;color:#e2e8f0;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px;border-top:1px solid #261e44;text-align:center;font-size:12px;color:#718096;">
              Quiz Hopper &bull; A product of Mayacode Technologies<br/>
              Need help? Email <a href="mailto:${escapeHtml(env.ZEPTO_MAIL_SUPPORT_EMAIL)}" style="color:#90cdf4;text-decoration:none;">${escapeHtml(env.ZEPTO_MAIL_SUPPORT_EMAIL)}</a><br/>
              If you did not expect this email, you can safely ignore it.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

export interface SendEmailInput {
  to: string;
  toName?: string;
  subject: string;
  html: string;
  /** Send from support@quizhopper.online (for payouts, refunds, security help) instead of noreply@ */
  useSupportSender?: boolean;
  /** Attach support@quizhopper.online as Reply-To (default: true) */
  replyToSupport?: boolean;
}

export const sendEmail = async ({
  to,
  toName,
  subject,
  html,
  useSupportSender = false,
  replyToSupport = true
}: SendEmailInput): Promise<{ sent: boolean; error?: string }> => {
  if (!to || !to.includes('@')) {
    return { sent: false, error: 'Invalid recipient email' };
  }

  if (!isEmailConfigured()) {
    console.warn(`[ZeptoMail] API key not configured — skipping live send to ${to} (Subject: "${subject}")`);
    return { sent: false, error: 'Email service not configured' };
  }

  const fromAddress = useSupportSender ? env.ZEPTO_MAIL_SUPPORT_EMAIL : env.ZEPTO_MAIL_FROM_EMAIL;
  const fromName = useSupportSender ? env.ZEPTO_MAIL_SUPPORT_NAME : env.ZEPTO_MAIL_FROM_NAME;

  const payload: Record<string, any> = {
    from: {
      address: fromAddress,
      name: fromName
    },
    to: [
      {
        email_address: {
          address: to,
          name: toName || to.split('@')[0]
        }
      }
    ],
    subject,
    htmlbody: html
  };

  if (replyToSupport && env.ZEPTO_MAIL_SUPPORT_EMAIL) {
    payload.reply_to = [
      {
        address: env.ZEPTO_MAIL_SUPPORT_EMAIL,
        name: env.ZEPTO_MAIL_SUPPORT_NAME
      }
    ];
  }

  try {
    const response = await fetch(env.ZEPTO_MAIL_API_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: formatZeptoAuthHeader(env.ZEPTO_MAIL_API_KEY)
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`[ZeptoMail] Failed (${response.status}) sending to ${to}:`, errBody);
      return { sent: false, error: `ZeptoMail error ${response.status}` };
    }

    return { sent: true };
  } catch (err: any) {
    console.error(`[ZeptoMail] Network error sending to ${to}:`, err?.message || err);
    return { sent: false, error: err?.message || 'Network error' };
  }
};

export const sendPasswordResetEmail = async (params: {
  to: string;
  name: string;
  resetLink: string;
  code: string;
  isGoogleSetup?: boolean;
}) => {
  const heading = params.isGoogleSetup
    ? 'Set Your Quiz Hopper Password'
    : 'Reset Your Quiz Hopper Password';

  const intro = params.isGoogleSetup
    ? `Hi ${escapeHtml(params.name)}, you requested to set an email &amp; password for your Quiz Hopper account. Your Google sign-in will continue to work alongside your new password.`
    : `Hi ${escapeHtml(params.name)}, we received a request to reset your Quiz Hopper password.`;

  const bodyHtml = `
    <p style="margin:0 0 16px;">${intro}</p>
    <p style="margin:0 0 12px;font-weight:700;color:#ffffff;">Option 1 — Enter this 6-digit verification code:</p>
    <div style="margin:0 0 22px;padding:16px;background:#0e0920;border:1.5px solid #4c3a8a;border-radius:12px;text-align:center;font-size:30px;font-weight:900;letter-spacing:8px;color:#fbd38d;">
      ${escapeHtml(params.code)}
    </div>
    <p style="margin:0 0 14px;font-weight:700;color:#ffffff;">Option 2 — Click the verification link:</p>
    <div style="text-align:center;margin:0 0 22px;">
      <a href="${escapeHtml(params.resetLink)}" style="display:inline-block;padding:13px 26px;background:linear-gradient(135deg,#0070f3 0%,#7928ca 100%);color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;">
        ${params.isGoogleSetup ? 'Set My Password' : 'Reset My Password'}
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">
      This code and link expire in <strong>15 minutes</strong> and can only be used once. If you did not request this, ignore this email — your account remains secure.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `${heading} — Code: ${params.code}`,
    html: wrapEmailLayout(heading, bodyHtml)
  });
};

export const sendPasswordChangedEmail = async (params: { to: string; name: string }) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi ${escapeHtml(params.name)},</p>
    <p style="margin:0 0 14px;">Your Quiz Hopper password was just updated. For your security, any previous active sessions on other devices have been signed out.</p>
    <p style="margin:0;font-size:13px;color:#feb2b2;">If you did not make this change, reset your password immediately or reply directly to this email (<a href="mailto:${escapeHtml(env.ZEPTO_MAIL_SUPPORT_EMAIL)}" style="color:#feb2b2;">${escapeHtml(env.ZEPTO_MAIL_SUPPORT_EMAIL)}</a>).</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Security Alert: Your Quiz Hopper password was updated',
    html: wrapEmailLayout('Account Security Notice', bodyHtml),
    useSupportSender: true
  });
};

export const sendJackpotWinnerEmail = async (params: {
  to: string;
  name: string;
  rank: number;
  roomTitle: string;
  prizeLabel: string;
  score: number;
  totalAnswerTimeMs: number;
}) => {
  const timeSec = ((params.totalAnswerTimeMs || 0) / 1000).toFixed(2);
  const bodyHtml = `
    <p style="margin:0 0 14px;">Congratulations, <strong>${escapeHtml(params.name)}</strong>! 🏆</p>
    <p style="margin:0 0 18px;">You finished in the <strong>Top 5</strong> of the Quiz Hopper Jackpot Room!</p>
    <div style="background:#0e0920;border:1.5px solid #d69e2e;border-radius:12px;padding:18px;margin:0 0 18px;">
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Room:</strong> ${escapeHtml(params.roomTitle)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Jackpot Prize:</strong> ${escapeHtml(params.prizeLabel)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Your Final Rank:</strong> #${params.rank}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Score:</strong> ${params.score} pts</p>
      <p style="margin:0;"><strong style="color:#fbd38d;">Total Answer Time:</strong> ${timeSec}s</p>
    </div>
    <p style="margin:0;font-size:14px;color:#cbd5e0;">
      Prizes are paid manually by the Quiz Hopper Admin outside the app. Keep an eye on your email and phone — our admin team will reach out shortly using your profile contact details!
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 You Won #${params.rank} in "${params.roomTitle}" (${params.prizeLabel})!`,
    html: wrapEmailLayout('Jackpot Winner Notification', bodyHtml),
    useSupportSender: true
  });
};

export const sendJackpotRefundEmail = async (params: {
  to: string;
  name: string;
  roomTitle: string;
  coinsRefunded: number;
  reason: string;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi ${escapeHtml(params.name)},</p>
    <p style="margin:0 0 16px;">Your entry coins for the Jackpot Room <strong>"${escapeHtml(params.roomTitle)}"</strong> have been automatically refunded to your Quiz Hopper wallet.</p>
    <div style="background:#0e0920;border:1px solid #38a169;border-radius:12px;padding:16px;margin:0 0 16px;">
      <p style="margin:0 0 6px;"><strong style="color:#68d391;">Refunded:</strong> +${params.coinsRefunded} Coins</p>
      <p style="margin:0;"><strong style="color:#68d391;">Reason:</strong> ${escapeHtml(params.reason)}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">Your updated coin balance is already live in your dashboard. Reply directly to this email if you need any help.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Refund Processed: +${params.coinsRefunded} Coins from "${params.roomTitle}"`,
    html: wrapEmailLayout('Jackpot Coin Refund', bodyHtml),
    useSupportSender: true
  });
};

export const sendJackpotEntryEmail = async (params: {
  to: string;
  name: string;
  roomTitle: string;
  prizeLabel: string;
  coinsPaid: number;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi ${escapeHtml(params.name)},</p>
    <p style="margin:0 0 16px;">Your seat is confirmed for the live Jackpot Room!</p>
    <div style="background:#0e0920;border:1px solid #4c3a8a;border-radius:12px;padding:16px;margin:0 0 16px;">
      <p style="margin:0 0 6px;"><strong style="color:#fbd38d;">Room:</strong> ${escapeHtml(params.roomTitle)}</p>
      <p style="margin:0 0 6px;"><strong style="color:#fbd38d;">Jackpot Prize:</strong> ${escapeHtml(params.prizeLabel)}</p>
      <p style="margin:0;"><strong style="color:#fbd38d;">Entry Deducted:</strong> ${params.coinsPaid} Coins</p>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">Good luck! Remember: if the room is cancelled or does not start, your entry coins are refunded automatically.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Seat Confirmed: "${params.roomTitle}" (${params.prizeLabel})`,
    html: wrapEmailLayout('Jackpot Room Entry Confirmed', bodyHtml)
  });
};

export const sendEmailVerificationEmail = async (params: {
  to: string;
  name: string;
  verifyLink: string;
  code: string;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Welcome to Quiz Hopper, <strong>${escapeHtml(params.name)}</strong>!</p>
    <p style="margin:0 0 18px;">Please verify your email address to activate your account and start playing or hosting live quizzes.</p>
    <p style="margin:0 0 10px;font-weight:700;color:#ffffff;">Option 1 — Enter this 6-digit verification code:</p>
    <div style="margin:0 0 22px;padding:16px;background:#0e0920;border:1.5px solid #4c3a8a;border-radius:12px;text-align:center;font-size:30px;font-weight:900;letter-spacing:8px;color:#fbd38d;">
      ${escapeHtml(params.code)}
    </div>
    <p style="margin:0 0 14px;font-weight:700;color:#ffffff;">Option 2 — Click the button below:</p>
    <div style="text-align:center;margin:0 0 22px;">
      <a href="${escapeHtml(params.verifyLink)}" style="display:inline-block;padding:13px 28px;background:linear-gradient(135deg,#0070f3 0%,#7928ca 100%);color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;">
        Verify My Email
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">
      This verification code and link expire in <strong>24 hours</strong>. If you did not create a Quiz Hopper account, you can safely ignore this email.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Verify your Quiz Hopper account — Code: ${params.code}`,
    html: wrapEmailLayout('Verify Your Email Address', bodyHtml)
  });
};

export const sendJackpotEventAnnouncementEmail = async (params: {
  to: string;
  name: string;
  roomTitle: string;
  prizeLabel: string;
  entryCostCoins: number;
  playerLimit: number;
  scheduledAt?: Date | string | null;
  joinUrl: string;
}) => {
  const scheduleText = params.scheduledAt
    ? new Date(params.scheduledAt).toLocaleString('en-NG', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : 'Live Right Now!';

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>, 🏆</p>
    <p style="margin:0 0 18px;">A new <strong>Quiz Hopper Jackpot Event</strong> has just been announced — reserve your seat before spots fill up!</p>
    <div style="background:#0e0920;border:1.5px solid #d69e2e;border-radius:14px;padding:18px;margin:0 0 22px;">
      <p style="margin:0 0 8px;font-size:17px;font-weight:800;color:#ffffff;">${escapeHtml(params.roomTitle)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Jackpot Prize:</strong> <span style="color:#fefcbf;font-weight:800;">${escapeHtml(params.prizeLabel)}</span></p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Event Date &amp; Time:</strong> ${escapeHtml(scheduleText)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Entry Fee:</strong> ${params.entryCostCoins} Coins</p>
      <p style="margin:0;"><strong style="color:#fbd38d;">Max Seats:</strong> ${params.playerLimit} Players &bull; Top 5 Winners Qualify</p>
    </div>
    <div style="text-align:center;margin:0 0 20px;">
      <a href="${escapeHtml(params.joinUrl)}" style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg,#ecc94b 0%,#ed8936 100%);color:#160c24;text-decoration:none;font-weight:900;border-radius:10px;">
        Reserve Your Seat Now
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">
      Make sure your phone number is saved on your Quiz Hopper profile before joining so our team can reach you if you finish in the Top 5.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 New Jackpot Event: "${params.roomTitle}" — Win ${params.prizeLabel}!`,
    html: wrapEmailLayout('New Jackpot Event Announced', bodyHtml)
  });
};

export const sendJackpotSuperAdminAlertEmail = async (params: {
  to: string;
  superAdminName: string;
  hostName: string;
  hostEmail: string;
  roomTitle: string;
  gamePin: string;
  prizeLabel: string;
  entryCostCoins: number;
  playerLimit: number;
  scheduledAt?: Date | string | null;
  adminUrl: string;
}) => {
  const scheduleText = params.scheduledAt
    ? new Date(params.scheduledAt).toLocaleString('en-NG', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : 'Immediate (Live Lobby)';

  const maxCoinPool = params.entryCostCoins * params.playerLimit;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.superAdminName)}</strong>,</p>
    <p style="margin:0 0 18px;">A <strong>Jackpot Admin</strong> just created a new Jackpot Event on Quiz Hopper. Here are the control-room details:</p>
    <div style="background:#0e0920;border:1.5px solid #4c3a8a;border-radius:14px;padding:18px;margin:0 0 22px;">
      <p style="margin:0 0 8px;"><strong style="color:#90cdf4;">Created By:</strong> ${escapeHtml(params.hostName)} (${escapeHtml(params.hostEmail)})</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Event Title:</strong> ${escapeHtml(params.roomTitle)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Room PIN:</strong> ${escapeHtml(params.gamePin)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Prize Label:</strong> ${escapeHtml(params.prizeLabel)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Schedule:</strong> ${escapeHtml(scheduleText)}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Capacity &amp; Entry:</strong> ${params.playerLimit} players &times; ${params.entryCostCoins} coins (Max pool: ${maxCoinPool} coins)</p>
    </div>
    <div style="text-align:center;margin:0 0 18px;">
      <a href="${escapeHtml(params.adminUrl)}" style="display:inline-block;padding:13px 26px;background:linear-gradient(135deg,#0070f3 0%,#7928ca 100%);color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;">
        Inspect in Super Admin Control Room
      </a>
    </div>
    <p style="margin:0;font-size:12px;color:#a0aec0;">
      You received this oversight notification because a Jackpot Admin published a new Jackpot event.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.superAdminName,
    subject: `[Control Room] Jackpot Admin Created "${params.roomTitle}" (${params.prizeLabel})`,
    html: wrapEmailLayout('Super Admin Jackpot Oversight Alert', bodyHtml)
  });
};

export const sendTransactionPinOtpEmail = async (params: {
  to: string;
  name: string;
  code: string;
  isReset?: boolean;
}) => {
  const heading = params.isReset ? 'Reset Your Transaction PIN' : 'Set Your Transaction PIN';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Use this 6-digit verification code to ${params.isReset ? 'reset' : 'set up'} your 4-digit Quiz Hopper Withdrawal Transaction PIN:</p>
    <div style="margin:0 0 20px;padding:16px;background:#0e0920;border:1.5px solid #4c3a8a;border-radius:12px;text-align:center;font-size:30px;font-weight:900;letter-spacing:8px;color:#fbd38d;">
      ${escapeHtml(params.code)}
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">This code expires in <strong>15 minutes</strong>. Never share your OTP or Transaction PIN with anyone.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `${heading} — Code: ${params.code}`,
    html: wrapEmailLayout(heading, bodyHtml)
  });
};

export const sendPinLockoutAlertEmail = async (params: { to: string; name: string }) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 14px;">Withdrawals on your Quiz Hopper account have been temporarily locked for <strong>30 minutes</strong> after 5 consecutive incorrect Transaction PIN attempts.</p>
    <p style="margin:0;font-size:13px;color:#feb2b2;">If this was not you, reset your password immediately or reply to this email (${escapeHtml(env.ZEPTO_MAIL_SUPPORT_EMAIL)}).</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Security Alert: Withdrawal PIN Temporarily Locked',
    html: wrapEmailLayout('Withdrawal Security Alert', bodyHtml),
    useSupportSender: true
  });
};

export const sendWithdrawalReceiptEmail = async (params: {
  to: string;
  name: string;
  amountRequested: number;
  feePercent: number;
  feeAmount: number;
  netAmount: number;
  bankName: string;
  accountNumber: string;
  accountName: string;
  reference: string;
}) => {
  const maskedAcct = params.accountNumber.length >= 4
    ? `••••••${params.accountNumber.slice(-4)}`
    : params.accountNumber;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your bank withdrawal from Quiz Hopper has been <strong>completed</strong>!</p>
    <div style="background:#0e0920;border:1.5px solid #38a169;border-radius:12px;padding:18px;margin:0 0 18px;">
      <p style="margin:0 0 8px;"><strong style="color:#68d391;">Amount Sent to Bank:</strong> ₦${params.netAmount.toLocaleString()}</p>
      <p style="margin:0 0 8px;"><strong style="color:#cbd5e0;">Gross Requested:</strong> ₦${params.amountRequested.toLocaleString()}</p>
      <p style="margin:0 0 8px;"><strong style="color:#cbd5e0;">System Fee (${params.feePercent}%):</strong> ₦${params.feeAmount.toLocaleString()}</p>
      <p style="margin:0 0 8px;"><strong style="color:#cbd5e0;">Destination:</strong> ${escapeHtml(params.bankName)} (${escapeHtml(maskedAcct)}) — ${escapeHtml(params.accountName)}</p>
      <p style="margin:0;"><strong style="color:#cbd5e0;">Reference:</strong> ${escapeHtml(params.reference)}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">Funds typically arrive in your bank account within seconds to a few minutes. Reply directly to this email if you need assistance.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Withdrawal Completed: ₦${params.netAmount.toLocaleString()} sent to ${params.bankName}`,
    html: wrapEmailLayout('Withdrawal Receipt', bodyHtml),
    useSupportSender: true
  });
};

export const sendWithdrawalRefundEmail = async (params: {
  to: string;
  name: string;
  amountRefunded: number;
  bankName: string;
  reference: string;
  reason: string;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Your withdrawal to <strong>${escapeHtml(params.bankName)}</strong> could not be completed, so the full amount has been <strong>automatically refunded</strong> to your Quiz Hopper wallet.</p>
    <div style="background:#0e0920;border:1px solid #d69e2e;border-radius:12px;padding:16px;margin:0 0 16px;">
      <p style="margin:0 0 6px;"><strong style="color:#fbd38d;">Refunded to Wallet:</strong> +₦${params.amountRefunded.toLocaleString()}</p>
      <p style="margin:0 0 6px;"><strong style="color:#cbd5e0;">Reference:</strong> ${escapeHtml(params.reference)}</p>
      <p style="margin:0;"><strong style="color:#cbd5e0;">Reason:</strong> ${escapeHtml(params.reason)}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#a0aec0;">You can retry the withdrawal anytime from your Wallet &amp; Ledger tab.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Withdrawal Refunded: +₦${params.amountRefunded.toLocaleString()} returned to your wallet`,
    html: wrapEmailLayout('Withdrawal Refund Notice', bodyHtml),
    useSupportSender: true
  });
};

export const sendPrizeWalletPayoutEmail = async (params: {
  to: string;
  name: string;
  rank: number;
  roomTitle: string;
  prizeNaira: number;
  score: number;
  totalAnswerTimeMs: number;
  roomCategory: 'jackpot' | 'creator';
}) => {
  const timeSec = ((params.totalAnswerTimeMs || 0) / 1000).toFixed(2);
  const label = params.roomCategory === 'creator' ? 'Creator Prize Room' : 'Jackpot Room';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Congratulations, <strong>${escapeHtml(params.name)}</strong>! 🏆</p>
    <p style="margin:0 0 18px;">You finished <strong>#${params.rank}</strong> in the ${label} <strong>"${escapeHtml(params.roomTitle)}"</strong> and your winnings have been <strong>credited straight to your Quiz Hopper wallet</strong>!</p>
    <div style="background:#0e0920;border:1.5px solid #38a169;border-radius:12px;padding:18px;margin:0 0 18px;">
      <p style="margin:0 0 8px;"><strong style="color:#68d391;">Prize Credited:</strong> +₦${params.prizeNaira.toLocaleString()}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Final Rank:</strong> #${params.rank}</p>
      <p style="margin:0 0 8px;"><strong style="color:#fbd38d;">Score:</strong> ${params.score} pts</p>
      <p style="margin:0;"><strong style="color:#fbd38d;">Total Answer Time:</strong> ${timeSec}s</p>
    </div>
    <p style="margin:0;font-size:14px;color:#cbd5e0;">Open your <strong>Wallet &amp; Ledger</strong> tab anytime to withdraw your winnings straight to your bank account or buy coins.</p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 +₦${params.prizeNaira.toLocaleString()} Credited! You won #${params.rank} in "${params.roomTitle}"`,
    html: wrapEmailLayout('Winnings Credited to Wallet', bodyHtml),
    useSupportSender: true
  });
};

export const sendPlatformAnnouncementEmail = async (params: {
  to: string;
  name: string;
  message: string;
  appUrl: string;
}) => {
  const safeMessageHtml = escapeHtml(params.message).replace(/\r?\n/g, '<br />');
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong>${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Here is an important update from the <strong>Quiz Hopper</strong> team:</p>
    <div style="background:#0e0920;border:1.5px solid #4c3a8a;border-radius:14px;padding:18px 20px;margin:0 0 22px;color:#edf2f7;font-size:15px;line-height:1.65;">
      ${safeMessageHtml}
    </div>
    <div style="text-align:center;margin:0 0 18px;">
      <a href="${escapeHtml(params.appUrl)}" style="display:inline-block;padding:13px 26px;background:linear-gradient(135deg,#0070f3 0%,#7928ca 100%);color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;">
        Open Quiz Hopper
      </a>
    </div>
    <p style="margin:0;font-size:12px;color:#a0aec0;">
      Need help? Reply or write to <a href="mailto:support@quizhopper.online" style="color:#90cdf4;">support@quizhopper.online</a>.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: '📢 Quiz Hopper Announcement',
    html: wrapEmailLayout('Platform Announcement', bodyHtml)
  });
};
