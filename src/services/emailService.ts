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

const getPublicAppUrl = (): string => {
  const raw = (env.CLIENT_URL || 'https://www.quizhopper.online').trim().replace(/\/+$/, '');
  return raw || 'https://www.quizhopper.online';
};

// Always resolve a public HTTPS logo URL so Gmail/Apple Mail/Outlook image proxies load it reliably
const getBrandLogoUrl = (): string => {
  const appUrl = getPublicAppUrl();
  if (/^https:\/\//i.test(appUrl) && !/localhost|127\.0\.0\.1/i.test(appUrl)) {
    return `${appUrl}/images/icon-192-any.png`;
  }
  return 'https://www.quizhopper.online/images/icon-192-any.png';
};

type EmailAccent = 'indigo' | 'emerald' | 'amber' | 'rose';

interface AccentTheme {
  stripe: string;
  pillBg: string;
  pillBorder: string;
  pillText: string;
  heroBg: string;
  heroBorder: string;
  heroLabel: string;
  heroValue: string;
  btnBg: string;
}

const ACCENT_THEMES: Record<EmailAccent, AccentTheme> = {
  indigo: {
    stripe: '#4f46e5',
    pillBg: '#eef2ff',
    pillBorder: '#c7d2fe',
    pillText: '#3730a3',
    heroBg: '#eef2ff',
    heroBorder: '#c7d2fe',
    heroLabel: '#4338ca',
    heroValue: '#1e1b4b',
    btnBg: '#4f46e5'
  },
  emerald: {
    stripe: '#059669',
    pillBg: '#ecfdf5',
    pillBorder: '#a7f3d0',
    pillText: '#065f46',
    heroBg: '#ecfdf5',
    heroBorder: '#a7f3d0',
    heroLabel: '#047857',
    heroValue: '#064e3b',
    btnBg: '#059669'
  },
  amber: {
    stripe: '#d97706',
    pillBg: '#fffbeb',
    pillBorder: '#fde68a',
    pillText: '#92400e',
    heroBg: '#fffbeb',
    heroBorder: '#fde68a',
    heroLabel: '#b45309',
    heroValue: '#78350f',
    btnBg: '#4f46e5'
  },
  rose: {
    stripe: '#dc2626',
    pillBg: '#fef2f2',
    pillBorder: '#fecaca',
    pillText: '#991b1b',
    heroBg: '#fef2f2',
    heroBorder: '#fecaca',
    heroLabel: '#b91c1c',
    heroValue: '#7f1d1d',
    btnBg: '#dc2626'
  }
};

interface DetailRow {
  label: string;
  value: string;
  highlight?: 'emerald' | 'indigo' | 'amber' | 'rose';
}

const renderDetailsTable = (rows: DetailRow[]): string => {
  const valueColor = (highlight?: DetailRow['highlight']): string => {
    switch (highlight) {
      case 'emerald':
        return '#047857';
      case 'indigo':
        return '#4338ca';
      case 'amber':
        return '#b45309';
      case 'rose':
        return '#b91c1c';
      default:
        return '#0f172a';
    }
  };

  const rowsHtml = rows
    .map((row, idx) => {
      const borderBottom = idx < rows.length - 1 ? 'border-bottom:1px solid #e2e8f0;' : '';
      return `
        <tr>
          <td style="padding:11px 16px;font-size:13px;font-weight:600;color:#64748b;${borderBottom}vertical-align:top;width:42%;">
            ${escapeHtml(row.label)}
          </td>
          <td align="right" style="padding:11px 16px;font-size:14px;font-weight:700;color:${valueColor(row.highlight)};${borderBottom}vertical-align:top;text-align:right;word-break:break-word;">
            ${escapeHtml(row.value)}
          </td>
        </tr>`;
    })
    .join('');

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;margin:0 0 20px;border-collapse:separate;">
      ${rowsHtml}
    </table>`;
};

const renderHeroCallout = (label: string, value: string, accent: EmailAccent, subtext?: string): string => {
  const t = ACCENT_THEMES[accent];
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:${t.heroBg};border:1px solid ${t.heroBorder};border-radius:14px;margin:0 0 20px;border-collapse:separate;">
      <tr>
        <td align="center" style="padding:18px 20px;text-align:center;">
          <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.08em;color:${t.heroLabel};margin:0 0 6px;">
            ${escapeHtml(label)}
          </div>
          <div style="font-size:28px;font-weight:900;letter-spacing:-0.02em;color:${t.heroValue};line-height:1.2;">
            ${escapeHtml(value)}
          </div>
          ${
            subtext
              ? `<div style="font-size:13px;font-weight:600;color:${t.heroLabel};margin:6px 0 0;">${escapeHtml(subtext)}</div>`
              : ''
          }
        </td>
      </tr>
    </table>`;
};

const renderCodeBox = (code: string): string => `
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#eef2ff;border:1.5px dashed #818cf8;border-radius:14px;margin:0 0 22px;border-collapse:separate;">
    <tr>
      <td align="center" style="padding:18px 16px;text-align:center;">
        <span style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:32px;font-weight:900;letter-spacing:10px;color:#312e81;display:inline-block;">
          ${escapeHtml(code)}
        </span>
      </td>
    </tr>
  </table>`;

const renderButton = (href: string, label: string, accent: EmailAccent = 'indigo'): string => {
  const t = ACCENT_THEMES[accent];
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 22px;">
      <tr>
        <td align="center">
          <a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 28px;background-color:${t.btnBg};color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;border-radius:10px;line-height:1.2;">
            ${escapeHtml(label)}
          </a>
        </td>
      </tr>
    </table>`;
};

interface WrapLayoutOptions {
  title: string;
  bodyHtml: string;
  accent?: EmailAccent;
  preheader?: string;
}

// Clean Neutral Light + Royal Indigo email shell with high-contrast brand logo lockup.
// Uses solid light/white header & card surfaces (never CSS linear-gradients with white text)
// so iOS Gmail Dark Mode, Android Gmail, Apple Mail, and Outlook invert cleanly without ever
// turning "Quiz Hopper" black on a dark background.
const wrapEmailLayout = ({
  title,
  bodyHtml,
  accent = 'indigo',
  preheader = ''
}: WrapLayoutOptions): string => {
  const t = ACCENT_THEMES[accent];
  const logoUrl = getBrandLogoUrl();
  const appUrl = getPublicAppUrl();
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${escapeHtml(title)} — Quiz Hopper</title>
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    @media only screen and (max-width: 600px) {
      .qh-outer { padding: 16px 10px !important; }
      .qh-body { padding: 22px 18px !important; }
      .qh-header { padding: 22px 18px 18px !important; }
      .qh-footer { padding: 18px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;-webkit-font-smoothing:antialiased;">
  ${
    preheader
      ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:#f1f5f9;">${escapeHtml(preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>`
      : ''
  }
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="qh-outer" style="background-color:#f1f5f9;padding:32px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;box-shadow:0 4px 16px rgba(15,23,42,0.06);">
          <!-- Top Brand Accent Stripe -->
          <tr>
            <td style="height:5px;line-height:5px;font-size:0;background-color:${t.stripe};">&nbsp;</td>
          </tr>

          <!-- Clean Brand Header with Logo + High-Contrast Wordmark -->
          <tr>
            <td class="qh-header" align="center" style="padding:26px 28px 20px;background-color:#ffffff;border-bottom:1px solid #e2e8f0;text-align:center;">
              <a href="${escapeHtml(appUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-block;">
                <table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:0 auto;">
                  <tr>
                    <td style="vertical-align:middle;padding-right:10px;">
                      <img src="${escapeHtml(logoUrl)}" width="40" height="40" alt="Quiz Hopper Logo" style="display:block;width:40px;height:40px;border:0;outline:none;text-decoration:none;border-radius:10px;" />
                    </td>
                    <td style="vertical-align:middle;text-align:left;">
                      <span style="font-size:23px;font-weight:900;letter-spacing:-0.4px;color:#0f172a;line-height:1;">Quiz</span><span style="font-size:23px;font-weight:900;letter-spacing:-0.4px;color:#4f46e5;line-height:1;"> Hopper</span>
                    </td>
                  </tr>
                </table>
              </a>
              <div style="margin-top:14px;">
                <span style="display:inline-block;padding:5px 14px;background-color:${t.pillBg};border:1px solid ${t.pillBorder};border-radius:999px;font-size:12px;font-weight:700;letter-spacing:0.03em;color:${t.pillText};">
                  ${escapeHtml(title)}
                </span>
              </div>
            </td>
          </tr>

          <!-- Main Email Body -->
          <tr>
            <td class="qh-body" style="padding:28px 28px 24px;font-size:15px;line-height:1.65;color:#334155;background-color:#ffffff;">
              ${bodyHtml}
            </td>
          </tr>

          <!-- Clean Footer -->
          <tr>
            <td class="qh-footer" align="center" style="padding:20px 28px;background-color:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;font-size:12px;line-height:1.6;color:#64748b;">
              <strong style="color:#0f172a;">Quiz Hopper</strong> &bull; A product of Mayacode Technologies<br />
              Need help? Email <a href="mailto:${escapeHtml(supportEmail)}" style="color:#4f46e5;font-weight:600;text-decoration:none;">${escapeHtml(supportEmail)}</a> &bull;
              <a href="${escapeHtml(appUrl)}" target="_blank" rel="noopener noreferrer" style="color:#4f46e5;font-weight:600;text-decoration:none;">Visit Quiz Hopper</a><br />
              <span style="color:#94a3b8;">If you did not expect this email, you can safely ignore it.</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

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
    ? `Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>, you requested to add an email &amp; password to your Quiz Hopper account. Your Google sign-in will continue to work alongside your new password.`
    : `Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>, we received a request to reset the password on your Quiz Hopper account.`;

  const bodyHtml = `
    <p style="margin:0 0 18px;">${intro}</p>
    <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#0f172a;">Option 1 — Enter this 6-digit verification code:</p>
    ${renderCodeBox(params.code)}
    <p style="margin:0 0 12px;font-size:13px;font-weight:700;color:#0f172a;">Option 2 — Click the secure button below:</p>
    ${renderButton(params.resetLink, params.isGoogleSetup ? 'Set My Password' : 'Reset My Password', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      This code and link expire in <strong style="color:#0f172a;">15 minutes</strong> and can only be used once. If you did not request this, simply ignore this email — your account stays protected.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `${heading} — Code: ${params.code}`,
    html: wrapEmailLayout({
      title: heading,
      bodyHtml,
      accent: 'indigo',
      preheader: `Your Quiz Hopper verification code is ${params.code}. Expires in 15 minutes.`
    })
  });
};

export const sendPasswordChangedEmail = async (params: { to: string; name: string }) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your Quiz Hopper account password was just updated. For your security, any previous active sessions on other devices have been signed out automatically.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#fef2f2;border:1px solid #fecaca;border-radius:12px;margin:0;">
      <tr>
        <td style="padding:14px 16px;font-size:13px;line-height:1.55;color:#991b1b;">
          <strong>Didn’t make this change?</strong> Reset your password immediately or reply directly to <a href="mailto:${escapeHtml(supportEmail)}" style="color:#b91c1c;font-weight:700;">${escapeHtml(supportEmail)}</a>.
        </td>
      </tr>
    </table>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Security Alert: Your Quiz Hopper password was updated',
    html: wrapEmailLayout({
      title: 'Account Security Notice',
      bodyHtml,
      accent: 'rose',
      preheader: 'Your Quiz Hopper password was just changed. Review this security notice.'
    }),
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
  const walletUrl = `${getPublicAppUrl()}/host/wallet`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Congratulations, <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>! 🏆</p>
    <p style="margin:0 0 18px;">You finished <strong style="color:#047857;">#${params.rank}</strong> in the Quiz Hopper Jackpot Room!</p>
    ${renderHeroCallout(`Final Rank #${params.rank}`, params.prizeLabel, 'emerald', params.roomTitle)}
    ${renderDetailsTable([
      { label: 'Jackpot Room', value: params.roomTitle },
      { label: 'Prize Pool', value: params.prizeLabel, highlight: 'emerald' },
      { label: 'Your Rank', value: `#${params.rank}`, highlight: 'indigo' },
      { label: 'Final Score', value: `${params.score.toLocaleString()} pts` },
      { label: 'Total Answer Time', value: `${timeSec}s` }
    ])}
    ${renderButton(walletUrl, 'Open Wallet & Ledger', 'emerald')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Check your Quiz Hopper Wallet anytime to view your winnings and withdraw straight to your Nigerian bank account.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 You Won #${params.rank} in "${params.roomTitle}" (${params.prizeLabel})!`,
    html: wrapEmailLayout({
      title: 'Jackpot Winner Notification',
      bodyHtml,
      accent: 'emerald',
      preheader: `Congratulations! You finished #${params.rank} in "${params.roomTitle}".`
    }),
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
  const walletUrl = `${getPublicAppUrl()}/host/wallet`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your entry coins for <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong> have been automatically refunded to your Quiz Hopper balance.</p>
    ${renderHeroCallout('Coins Refunded', `+${params.coinsRefunded} Coins`, 'emerald', 'Available immediately in your balance')}
    ${renderDetailsTable([
      { label: 'Room', value: params.roomTitle },
      { label: 'Amount Refunded', value: `+${params.coinsRefunded} Coins`, highlight: 'emerald' },
      { label: 'Reason', value: params.reason }
    ])}
    ${renderButton(walletUrl, 'View Wallet & Ledger', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Your updated coin balance is already live on your dashboard. Reply directly to this email if you need any help.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Refund Processed: +${params.coinsRefunded} Coins from "${params.roomTitle}"`,
    html: wrapEmailLayout({
      title: 'Jackpot Coin Refund',
      bodyHtml,
      accent: 'emerald',
      preheader: `+${params.coinsRefunded} coins have been automatically refunded to your Quiz Hopper wallet.`
    }),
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
  const dashboardUrl = `${getPublicAppUrl()}/host/dashboard`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your seat is officially confirmed for the live Jackpot Room — get ready to play!</p>
    ${renderDetailsTable([
      { label: 'Event Room', value: params.roomTitle },
      { label: 'Verified Prize Pool', value: params.prizeLabel, highlight: 'emerald' },
      { label: 'Entry Deducted', value: params.coinsPaid > 0 ? `${params.coinsPaid} Coins` : 'FREE', highlight: 'indigo' }
    ])}
    ${renderButton(dashboardUrl, 'Open Quiz Hopper Dashboard', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Good luck! Remember: if the room is ever cancelled or does not start, your entry coins are refunded automatically. Winners have their cash prizes credited straight to their in-app wallet.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Seat Confirmed: "${params.roomTitle}" (${params.prizeLabel})`,
    html: wrapEmailLayout({
      title: 'Jackpot Seat Confirmed',
      bodyHtml,
      accent: 'indigo',
      preheader: `Your seat is reserved for "${params.roomTitle}" (${params.prizeLabel}).`
    })
  });
};

export const sendEmailVerificationEmail = async (params: {
  to: string;
  name: string;
  verifyLink: string;
  code: string;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Welcome to Quiz Hopper, <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>! 🎉</p>
    <p style="margin:0 0 18px;">Verify your email address below to activate your account and start playing or hosting live quizzes.</p>
    <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#0f172a;">Option 1 — Enter this 6-digit verification code:</p>
    ${renderCodeBox(params.code)}
    <p style="margin:0 0 12px;font-size:13px;font-weight:700;color:#0f172a;">Option 2 — Verify in one tap:</p>
    ${renderButton(params.verifyLink, 'Verify My Email', 'indigo')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;margin:0 0 16px;border-collapse:separate;">
      <tr>
        <td style="padding:12px 14px;font-size:13px;line-height:1.55;color:#312e81;">
          📱 <strong>Tip for the Best Experience:</strong> After verifying, tap <strong>“Install App”</strong> in your Quiz Hopper menu (or <strong>Add to Home Screen</strong> in your browser) to launch full-screen with instant match &amp; prize alerts.
        </td>
      </tr>
    </table>
    <p style="margin:0;font-size:13px;color:#64748b;">
      This verification code and link expire in <strong style="color:#0f172a;">24 hours</strong>. If you did not create a Quiz Hopper account, you can safely ignore this email.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Verify your Quiz Hopper account — Code: ${params.code}`,
    html: wrapEmailLayout({
      title: 'Verify Your Email Address',
      bodyHtml,
      accent: 'indigo',
      preheader: `Welcome to Quiz Hopper! Your verification code is ${params.code}.`
    })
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
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>, 🏆</p>
    <p style="margin:0 0 18px;">A new <strong style="color:#0f172a;">Quiz Hopper Jackpot Event</strong> is open — reserve your seat before spots fill up!</p>
    ${renderHeroCallout('Escrow-Verified Prize Pool', params.prizeLabel, 'amber', params.roomTitle)}
    ${renderDetailsTable([
      { label: 'Event Title', value: params.roomTitle },
      { label: 'Event Date & Time', value: scheduleText, highlight: 'indigo' },
      { label: 'Entry Fee', value: params.entryCostCoins === 0 ? 'FREE' : `${params.entryCostCoins} Coins` },
      { label: 'Max Seats', value: `${params.playerLimit} Players` },
      { label: 'Payout Method', value: 'Instant In-App Wallet Credit', highlight: 'emerald' }
    ])}
    ${renderButton(params.joinUrl, 'Reserve Your Seat Now', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Prizes are locked in escrow and credited directly to winners’ wallets as soon as the final question ends — withdraw straight to your Nigerian bank account anytime.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 New Jackpot Event: "${params.roomTitle}" — Win ${params.prizeLabel}!`,
    html: wrapEmailLayout({
      title: 'New Jackpot Event Live',
      bodyHtml,
      accent: 'amber',
      preheader: `${params.roomTitle} — ${params.prizeLabel} prize pool locked in escrow! Reserve your seat.`
    })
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
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.superAdminName)}</strong>,</p>
    <p style="margin:0 0 18px;">A new live prize room was just published on Quiz Hopper. Here are the control-room details:</p>
    ${renderDetailsTable([
      { label: 'Hosted By', value: `${params.hostName} (${params.hostEmail})` },
      { label: 'Event Title', value: params.roomTitle },
      { label: 'Room PIN', value: params.gamePin, highlight: 'indigo' },
      { label: 'Prize Pool', value: params.prizeLabel, highlight: 'emerald' },
      { label: 'Schedule', value: scheduleText },
      { label: 'Capacity & Entry', value: `${params.playerLimit} players × ${params.entryCostCoins} coins (Max ${maxCoinPool} coins)` }
    ])}
    ${renderButton(params.adminUrl, 'Inspect in Control Room', 'indigo')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      You received this oversight alert as a Super Admin on Quiz Hopper.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.superAdminName,
    subject: `[Control Room] New Event Created: "${params.roomTitle}" (${params.prizeLabel})`,
    html: wrapEmailLayout({
      title: 'Super Admin Oversight Alert',
      bodyHtml,
      accent: 'indigo',
      preheader: `${params.hostName} created "${params.roomTitle}" (PIN ${params.gamePin}).`
    })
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
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Enter this 6-digit verification code to ${params.isReset ? 'reset' : 'set up'} your 4-digit Quiz Hopper Withdrawal Transaction PIN:</p>
    ${renderCodeBox(params.code)}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#fffbeb;border:1px solid #fde68a;border-radius:12px;margin:0;">
      <tr>
        <td style="padding:13px 16px;font-size:13px;line-height:1.55;color:#92400e;">
          This code expires in <strong>15 minutes</strong>. Never share your OTP or Transaction PIN with anyone — Quiz Hopper staff will never ask for it.
        </td>
      </tr>
    </table>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `${heading} — Code: ${params.code}`,
    html: wrapEmailLayout({
      title: heading,
      bodyHtml,
      accent: 'indigo',
      preheader: `Your Transaction PIN OTP is ${params.code}. Valid for 15 minutes.`
    })
  });
};

export const sendPinLockoutAlertEmail = async (params: { to: string; name: string }) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Withdrawals on your Quiz Hopper account have been temporarily locked for <strong style="color:#b91c1c;">30 minutes</strong> after 5 consecutive incorrect Transaction PIN attempts.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#fef2f2;border:1px solid #fecaca;border-radius:12px;margin:0;">
      <tr>
        <td style="padding:14px 16px;font-size:13px;line-height:1.55;color:#991b1b;">
          <strong>Wasn’t you?</strong> Reset your account password immediately and reply to <a href="mailto:${escapeHtml(supportEmail)}" style="color:#b91c1c;font-weight:700;">${escapeHtml(supportEmail)}</a> so our team can help secure your wallet.
        </td>
      </tr>
    </table>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Security Alert: Withdrawal PIN Temporarily Locked',
    html: wrapEmailLayout({
      title: 'Withdrawal Security Alert',
      bodyHtml,
      accent: 'rose',
      preheader: 'Withdrawals were paused for 30 minutes after 5 failed Transaction PIN attempts.'
    }),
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
  const walletUrl = `${getPublicAppUrl()}/host/wallet`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your bank withdrawal from Quiz Hopper has been <strong style="color:#047857;">completed</strong>!</p>
    ${renderHeroCallout(
      'Amount Sent to Bank',
      `₦${params.netAmount.toLocaleString('en-NG')}`,
      'emerald',
      `${params.bankName} (${maskedAcct})`
    )}
    ${renderDetailsTable([
      { label: 'Gross Requested', value: `₦${params.amountRequested.toLocaleString('en-NG')}` },
      { label: `System Fee (${params.feePercent}%)`, value: `- ₦${params.feeAmount.toLocaleString('en-NG')}` },
      { label: 'Net Sent to Bank', value: `₦${params.netAmount.toLocaleString('en-NG')}`, highlight: 'emerald' },
      { label: 'Destination Bank', value: params.bankName },
      { label: 'Account Details', value: `${params.accountName} (${maskedAcct})` },
      { label: 'Reference', value: params.reference }
    ])}
    ${renderButton(walletUrl, 'View Wallet & Ledger', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Funds typically arrive in your Nigerian bank account within seconds to a few minutes. Reply directly to this email with your reference if you need assistance.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Withdrawal Completed: ₦${params.netAmount.toLocaleString('en-NG')} sent to ${params.bankName}`,
    html: wrapEmailLayout({
      title: 'Withdrawal Receipt',
      bodyHtml,
      accent: 'emerald',
      preheader: `₦${params.netAmount.toLocaleString('en-NG')} has been sent to ${params.bankName} (${maskedAcct}).`
    }),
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
  const walletUrl = `${getPublicAppUrl()}/host/wallet`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">Your withdrawal to <strong style="color:#0f172a;">${escapeHtml(params.bankName)}</strong> could not be completed, so the full amount has been <strong style="color:#047857;">automatically refunded</strong> to your Quiz Hopper wallet.</p>
    ${renderHeroCallout(
      'Refunded to Your Wallet',
      `+₦${params.amountRefunded.toLocaleString('en-NG')}`,
      'amber',
      '100% returned — ready to retry anytime'
    )}
    ${renderDetailsTable([
      { label: 'Amount Returned', value: `+₦${params.amountRefunded.toLocaleString('en-NG')}`, highlight: 'emerald' },
      { label: 'Bank Attempted', value: params.bankName },
      { label: 'Reference', value: params.reference },
      { label: 'Reason', value: params.reason }
    ])}
    ${renderButton(walletUrl, 'Open Wallet & Retry', 'indigo')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      You can retry your withdrawal anytime from your Wallet &amp; Ledger page.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `Withdrawal Refunded: +₦${params.amountRefunded.toLocaleString('en-NG')} returned to your wallet`,
    html: wrapEmailLayout({
      title: 'Withdrawal Refund Notice',
      bodyHtml,
      accent: 'amber',
      preheader: `+₦${params.amountRefunded.toLocaleString('en-NG')} was returned to your Quiz Hopper wallet.`
    }),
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
  const walletUrl = `${getPublicAppUrl()}/host/wallet`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Congratulations, <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>! 🏆</p>
    <p style="margin:0 0 18px;">You finished <strong style="color:#047857;">#${params.rank}</strong> in the ${label} <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong> and your winnings have been credited straight to your Quiz Hopper wallet!</p>
    ${renderHeroCallout(
      'Winnings Credited to Wallet',
      `+₦${params.prizeNaira.toLocaleString('en-NG')}`,
      'emerald',
      `Rank #${params.rank} • ${params.roomTitle}`
    )}
    ${renderDetailsTable([
      { label: 'Prize Credited', value: `+₦${params.prizeNaira.toLocaleString('en-NG')}`, highlight: 'emerald' },
      { label: 'Final Rank', value: `#${params.rank}`, highlight: 'indigo' },
      { label: 'Final Score', value: `${params.score.toLocaleString()} pts` },
      { label: 'Total Answer Time', value: `${timeSec}s` }
    ])}
    ${renderButton(walletUrl, 'Withdraw to Bank Account', 'emerald')}
    <p style="margin:0;font-size:13px;color:#64748b;">
      Open your <strong style="color:#0f172a;">Wallet &amp; Ledger</strong> anytime to withdraw your winnings straight to your Nigerian bank account or purchase coins.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 +₦${params.prizeNaira.toLocaleString('en-NG')} Credited! You won #${params.rank} in "${params.roomTitle}"`,
    html: wrapEmailLayout({
      title: 'Winnings Credited to Wallet',
      bodyHtml,
      accent: 'emerald',
      preheader: `Congratulations! +₦${params.prizeNaira.toLocaleString('en-NG')} has been credited to your Quiz Hopper wallet.`
    }),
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
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Here is an important update from the <strong style="color:#0f172a;">Quiz Hopper</strong> team:</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-left:4px solid #4f46e5;border-radius:12px;margin:0 0 22px;border-collapse:separate;">
      <tr>
        <td style="padding:18px 20px;font-size:15px;line-height:1.65;color:#1e293b;">
          ${safeMessageHtml}
        </td>
      </tr>
    </table>
    ${renderButton(params.appUrl || getPublicAppUrl(), 'Open Quiz Hopper', 'indigo')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Need help? Reply or write to <a href="mailto:${escapeHtml(supportEmail)}" style="color:#4f46e5;font-weight:600;text-decoration:none;">${escapeHtml(supportEmail)}</a>.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: '📢 Quiz Hopper Announcement',
    html: wrapEmailLayout({
      title: 'Platform Announcement',
      bodyHtml,
      accent: 'indigo',
      preheader: params.message.slice(0, 110)
    })
  });
};

export const sendJackpotReminderEmail = async (params: {
  to: string;
  name: string;
  stage: '30m' | '10m' | 'start' | 'live';
  roomCategory?: 'jackpot' | 'creator';
  roomTitle: string;
  prizeLabel: string;
  gamePin: string;
  scheduledAt?: Date | string | null;
  joinUrl: string;
}) => {
  const isCreator = params.roomCategory === 'creator';
  const eventLabel = isCreator ? 'Creator Prize Room' : 'Jackpot Arena';
  const scheduleText = params.scheduledAt
    ? new Date(params.scheduledAt).toLocaleString('en-NG', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : 'Now';

  let subject = '';
  let badgeTitle = '';
  let leadText = '';
  let calloutTop = '';
  let calloutMain = '';
  let accent: EmailAccent = 'amber';
  let ctaLabel = 'Enter Waiting Room';

  if (params.stage === '30m') {
    subject = `⏰ 30 mins left: "${params.roomTitle}" starts soon!`;
    badgeTitle = '30-Minute Event Reminder';
    leadText = `Your reserved seat in the ${eventLabel} <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong> kicks off in <strong style="color:#b45309;">~30 minutes</strong>.`;
    calloutTop = 'Starts In';
    calloutMain = '30 Minutes';
    accent = 'amber';
  } else if (params.stage === '10m') {
    subject = `⚡ 10 mins to kickoff: "${params.roomTitle}" (${params.gamePin})`;
    badgeTitle = '10-Minute Final Call';
    leadText = `Get ready! Your reserved ${eventLabel} <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong> starts in <strong style="color:#b45309;">~10 minutes</strong>. Enter the lobby early so you don’t miss Question #1!`;
    calloutTop = 'Starting Very Soon';
    calloutMain = '10 Minutes Left';
    accent = 'amber';
  } else if (params.stage === 'start') {
    subject = `🎯 It's Time! "${params.roomTitle}" starts now (PIN: ${params.gamePin})`;
    badgeTitle = 'Event Kickoff Time';
    leadText = `It is kickoff time for <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong>! Join your waiting room right now — the host can start the quiz at any moment.`;
    calloutTop = 'Kickoff Window Open';
    calloutMain = 'Join Lobby Now';
    accent = 'emerald';
    ctaLabel = 'Join Lobby Now';
  } else {
    subject = `🚀 LIVE NOW: "${params.roomTitle}" just started — Join PIN ${params.gamePin}!`;
    badgeTitle = 'Quiz Started Live';
    leadText = `The host just started <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong>! Tap below immediately to jump into your live seat.`;
    calloutTop = 'Quiz Live Now';
    calloutMain = `PIN: ${params.gamePin}`;
    accent = 'emerald';
    ctaLabel = 'Jump Into Live Quiz →';
  }

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">${leadText}</p>
    ${renderHeroCallout(calloutTop, calloutMain, accent, `${params.roomTitle} • ${params.prizeLabel}`)}
    ${renderDetailsTable([
      { label: eventLabel, value: params.roomTitle },
      { label: 'Prize Pool', value: params.prizeLabel, highlight: 'emerald' },
      { label: 'Room PIN', value: params.gamePin, highlight: 'indigo' },
      { label: 'Scheduled Time', value: scheduleText }
    ])}
    ${renderButton(params.joinUrl, ctaLabel, accent === 'emerald' ? 'emerald' : 'indigo')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      You received this reminder because you reserved a seat in "${escapeHtml(params.roomTitle)}" on Quiz Hopper.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject,
    html: wrapEmailLayout({
      title: badgeTitle,
      bodyHtml,
      accent,
      preheader: `${params.roomTitle} (${params.prizeLabel}) — PIN ${params.gamePin}`
    })
  });
};

export const sendJackpotRoomUpdatedEmail = async (params: {
  to: string;
  name: string;
  roomCategory?: 'jackpot' | 'creator';
  roomTitle: string;
  prizeLabel: string;
  gamePin: string;
  changes: string[];
  joinUrl: string;
}) => {
  const eventLabel = params.roomCategory === 'creator' ? 'Creator Prize Room' : 'Jackpot Room';
  const changeRowsHtml = params.changes
    .map(
      (c) =>
        `<li style="margin:0 0 8px;color:#1e293b;font-size:14px;line-height:1.5;">• ${escapeHtml(c)}</li>`
    )
    .join('');

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 18px;">The host updated settings for <strong style="color:#0f172a;">"${escapeHtml(params.roomTitle)}"</strong> — your reserved ${eventLabel} seat remains confirmed with all updates below:</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#eef2ff;border:1px solid #c7d2fe;border-radius:12px;margin:0 0 20px;border-collapse:separate;">
      <tr>
        <td style="padding:16px 18px;">
          <p style="margin:0 0 10px;font-size:12px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;color:#3730a3;">What Changed</p>
          <ul style="margin:0;padding:0;list-style:none;">
            ${changeRowsHtml}
          </ul>
        </td>
      </tr>
    </table>
    ${renderDetailsTable([
      { label: eventLabel, value: params.roomTitle },
      { label: 'Prize Pool', value: params.prizeLabel, highlight: 'emerald' },
      { label: 'Room PIN', value: params.gamePin, highlight: 'indigo' }
    ])}
    ${renderButton(params.joinUrl, 'View Updated Event Card', 'indigo')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Your entry coins and reserved seat stay untouched. Open the link above anytime to review the updated schedule or enter the lobby.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `📝 Event Updated: "${params.roomTitle}" (Your seat is still confirmed)`,
    html: wrapEmailLayout({
      title: 'Event Details Updated',
      bodyHtml,
      accent: 'indigo',
      preheader: `Updated details for "${params.roomTitle}": ${params.changes[0] || 'Review changes'}`
    })
  });
};

export const sendWelcomeEmail = async (params: {
  to: string;
  name: string;
  bonusCoins?: number;
  dailyWinnerCoins?: number;
}) => {
  const appUrl = getPublicAppUrl();
  const soloUrl = `${appUrl}/solo`;
  const bonus = Math.max(0, Math.round(params.bonusCoins ?? 10));
  const dailyCoins = Math.max(0, Math.round(params.dailyWinnerCoins ?? 2));

  const bodyHtml = `
    <p style="margin:0 0 14px;">Welcome aboard, <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>! 🎉</p>
    <p style="margin:0 0 16px;">Your Quiz Hopper account is verified and active. You’re ready to host interactive trivia lobbies, race AI opponents, and join live prize arenas.</p>
    ${bonus > 0 ? renderHeroCallout('Welcome Gift Credited', `+${bonus} Free Coins`, 'emerald', 'Ready to host extra seats, generate AI quizzes & enter Jackpot events') : ''}
    ${renderDetailsTable([
      ...(dailyCoins > 0 ? [{ label: 'Daily Challenge #1 Prize', value: `${dailyCoins} Coins Won Daily`, highlight: 'emerald' as const }] : []),
      { label: 'Free Lobby Hosting', value: 'Up to 10 players Free per room' },
      { label: 'Session Validity', value: 'Verified sign-in stays active for 30 days' }
    ])}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#eef2ff;border:1px solid #c7d2fe;border-left:4px solid #4f46e5;border-radius:12px;margin:0 0 20px;border-collapse:separate;">
      <tr>
        <td style="padding:16px 18px;">
          <p style="margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;color:#3730a3;">📱 Install the Quiz Hopper App for a Better Experience</p>
          <p style="margin:0 0 8px;font-size:14px;line-height:1.55;color:#1e293b;">
            For faster full-screen gameplay and instant push notifications when Daily Challenges or Jackpots kick off, install Quiz Hopper right onto your home screen (takes 2 seconds, zero Play Store download):
          </p>
          <p style="margin:0 0 4px;font-size:13px;color:#334155;">• <strong>Android / Chrome / Edge:</strong> Open Quiz Hopper &rarr; tap <strong>Install App</strong> in the menu (or browser <em>Add to Home screen</em>).</p>
          <p style="margin:0;font-size:13px;color:#334155;">• <strong>iPhone / iPad (Safari):</strong> Tap the <strong>Share</strong> icon &rarr; <strong>Add to Home Screen</strong>.</p>
        </td>
      </tr>
    </table>
    ${renderButton(soloUrl, 'Play Today’s Daily Challenge →', 'indigo')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Tip: Play today’s Daily Challenge — finishing #1 on Today’s Top Players earns free Coins!
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: '🎉 Welcome to Quiz Hopper — Install the App & Start Winning!',
    html: wrapEmailLayout({
      title: 'Welcome to Quiz Hopper',
      bodyHtml,
      accent: 'indigo',
      preheader: `Your account is verified${bonus > 0 ? ` (+${bonus} free coins)` : ''}! Install Quiz Hopper on your home screen for the best experience.`
    })
  });
};

export const sendDailyChallengeWinnerEmail = async (params: {
  to: string;
  name: string;
  dateKey: string;
  score: number;
  correctCount: number;
  questionCount: number;
  coinsAwarded: number;
  soloUrl: string;
}) => {
  const bodyHtml = `
    <p style="margin:0 0 14px;">Congratulations, <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>! 🏆</p>
    <p style="margin:0 0 18px;">You finished <strong style="color:#047857;">#1 on Today’s Top Players</strong> for the <strong>${escapeHtml(params.dateKey)}</strong> Daily Challenge!</p>
    ${renderHeroCallout(
      'Daily Challenge #1 Reward',
      `+${params.coinsAwarded} Coin${params.coinsAwarded === 1 ? '' : 's'}`,
      'emerald',
      'Credited directly to your Quiz Hopper Coins balance'
    )}
    ${renderDetailsTable([
      { label: 'Challenge Date (WAT)', value: params.dateKey },
      { label: 'Winning Score', value: `${params.score.toLocaleString()} pts`, highlight: 'indigo' },
      { label: 'Accuracy', value: `${params.correctCount} / ${params.questionCount} correct` },
      { label: 'Coins Credited', value: `+${params.coinsAwarded} Coins`, highlight: 'emerald' }
    ])}
    ${renderButton(params.soloUrl, 'Defend #1 in Today’s Challenge →', 'emerald')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Keep your streak alive — a fresh set of 10 Daily Challenge quizzes is ready today!
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `🏆 You won #1 in Daily Challenge (${params.dateKey}) — +${params.coinsAwarded} Coins Credited!`,
    html: wrapEmailLayout({
      title: 'Daily Challenge Champion',
      bodyHtml,
      accent: 'emerald',
      preheader: `You finished #1 on ${params.dateKey} (${params.score.toLocaleString()} pts) and earned +${params.coinsAwarded} Coins!`
    })
  });
};

export const sendAccountSuspendedEmail = async (params: {
  to: string;
  name: string;
  reason: string;
}) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const safeReason = escapeHtml(params.reason.trim() || 'Account safety or policy violation review');
  const mailtoHref = `mailto:${supportEmail}?subject=${encodeURIComponent('Quiz Hopper Account Suspension Review')}`;

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Your Quiz Hopper account has been <strong style="color:#b91c1c;">suspended</strong> by an administrator, and all active sessions have been signed out.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#fef2f2;border:1px solid #fecaca;border-radius:12px;margin:0 0 18px;border-collapse:separate;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:#991b1b;margin:0 0 6px;">
            Reason for Suspension
          </div>
          <div style="font-size:14px;line-height:1.55;font-weight:600;color:#7f1d1d;">
            ${safeReason}
          </div>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 16px;">If you believe this was a mistake or would like to appeal or resolve this issue, please email our support team directly at <a href="mailto:${escapeHtml(supportEmail)}" style="color:#4f46e5;font-weight:700;">${escapeHtml(supportEmail)}</a>.</p>
    ${renderButton(mailtoHref, `Contact ${supportEmail}`, 'rose')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Include your registered display name or email address so our team can review your account promptly.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Important Notice: Your Quiz Hopper Account Has Been Suspended',
    html: wrapEmailLayout({
      title: 'Account Suspended',
      bodyHtml,
      accent: 'rose',
      preheader: `Your Quiz Hopper account was suspended. Reason: ${params.reason.trim()}`
    }),
    useSupportSender: true
  });
};

export const sendAccountReactivatedEmail = async (params: {
  to: string;
  name: string;
  note?: string;
}) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const loginUrl = `${getPublicAppUrl()}/login`;
  const cleanNote = typeof params.note === 'string' ? params.note.trim() : '';

  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Good news — your Quiz Hopper account has been <strong style="color:#047857;">reactivated</strong> and is now back in good standing.</p>
    ${
      cleanNote
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;margin:0 0 18px;border-collapse:separate;">
            <tr>
              <td style="padding:14px 16px;">
                <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:#065f46;margin:0 0 5px;">
                  Note from Support / Admin
                </div>
                <div style="font-size:14px;line-height:1.5;font-weight:600;color:#064e3b;">
                  ${escapeHtml(cleanNote)}
                </div>
              </td>
            </tr>
          </table>`
        : ''
    }
    ${renderButton(loginUrl, 'Sign In to Quiz Hopper →', 'emerald')}
    <p style="margin:0;font-size:12px;color:#64748b;">
      Questions or need assistance? Reach our team anytime at <a href="mailto:${escapeHtml(supportEmail)}" style="color:#4f46e5;font-weight:700;">${escapeHtml(supportEmail)}</a>.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Your Quiz Hopper Account Has Been Reactivated',
    html: wrapEmailLayout({
      title: 'Account Reactivated',
      bodyHtml,
      accent: 'emerald',
      preheader: 'Your Quiz Hopper account is active again. Sign in to continue playing!'
    }),
    useSupportSender: true
  });
};

export const sendAccountDeletionCodeEmail = async (params: {
  to: string;
  name: string;
  code: string;
}) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">You requested to permanently delete your Quiz Hopper account. Enter this 6-digit verification code on your Profile page to confirm deletion (expires in <strong>15 minutes</strong>):</p>
    ${renderCodeBox(params.code)}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#fef2f2;border:1px solid #fecaca;border-radius:12px;margin:0 0 16px;border-collapse:separate;">
      <tr>
        <td style="padding:14px 16px;font-size:13px;line-height:1.55;color:#991b1b;">
          <strong>Warning:</strong> Deleting your account permanently removes your profile, logs you out immediately, and forfeits any remaining coins. If you did not request this, ignore this email and secure your account or write to <a href="mailto:${escapeHtml(supportEmail)}" style="color:#b91c1c;font-weight:700;">${escapeHtml(supportEmail)}</a>.
        </td>
      </tr>
    </table>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: `${params.code} — Quiz Hopper Account Deletion Verification Code`,
    html: wrapEmailLayout({
      title: 'Confirm Account Deletion',
      bodyHtml,
      accent: 'rose',
      preheader: `Your 6-digit account deletion code is ${params.code}. Expires in 15 minutes.`
    }),
    useSupportSender: true
  });
};

export const sendAccountDeletedEmail = async (params: {
  to: string;
  name: string;
}) => {
  const supportEmail = env.ZEPTO_MAIL_SUPPORT_EMAIL || 'support@quizhopper.online';
  const bodyHtml = `
    <p style="margin:0 0 14px;">Hi <strong style="color:#0f172a;">${escapeHtml(params.name)}</strong>,</p>
    <p style="margin:0 0 16px;">Your Quiz Hopper account has been <strong>permanently deleted</strong> as requested. Your personal profile details, saved payout preferences, and push notification subscriptions have been removed, and all active sessions have been signed out.</p>
    <p style="margin:0;font-size:13px;line-height:1.55;color:#475569;">
      If you did not authorize this deletion or need help with past records, please contact our support team immediately at <a href="mailto:${escapeHtml(supportEmail)}" style="color:#4f46e5;font-weight:700;">${escapeHtml(supportEmail)}</a>.
    </p>`;

  return sendEmail({
    to: params.to,
    toName: params.name,
    subject: 'Your Quiz Hopper Account Has Been Deleted',
    html: wrapEmailLayout({
      title: 'Account Deleted',
      bodyHtml,
      accent: 'rose',
      preheader: 'Confirmation that your Quiz Hopper account and profile data were removed.'
    }),
    useSupportSender: true
  });
};
