/**
 * Email sending, templates, and OTP/reset code management.
 * Extracted from monolith index.ts — exact same logic.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { env } from './env';
import { generateOtpCode, addMinutes } from './helpers';
import { buildPasswordResetLink } from '../lib/emailLinks';
import { EmailService } from '../lib/email/EmailService';

// ── Core send ──────────────────────────────────────────────────

export async function sendEmail(payload: { to: string; subject: string; html: string; text: string }) {
  return EmailService.send(payload);
}

// ── Email code ─────────────────────────────────────────────────

export type EmailCodePurpose = 'signup' | 'reset_password' | 'owner_claim';

export function hashEmailCodeFlowToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Stores a new 6-digit code. Each code is bound to the flow that asked for it: the caller gets
 * an opaque flowToken (only its hash is stored) and confirming the code needs that token back.
 * A code typed into a different screen or browser than the one that requested it is refused.
 * Pass the token of an existing flow to send a new code for that same flow.
 */
export async function createEmailCode(
  client: PoolClient,
  email: string,
  purpose: EmailCodePurpose,
  flowToken: string = randomBytes(32).toString('base64url'),
) {
  const code = generateOtpCode();
  const expiresAt = addMinutes(new Date(), env.EMAIL_CODE_TTL_MINUTES).toISOString();

  await client.query(
    `
      insert into public.email_verification_codes (
        email,
        purpose,
        code,
        expires_at,
        flow_token_hash
      ) values ($1, $2, $3, $4, $5)
    `,
    [email, purpose, code, expiresAt, hashEmailCodeFlowToken(flowToken)],
  );

  return { code, expiresAt, flowToken };
}

export function getResetLink(email: string, token: string) {
  return buildPasswordResetLink({ webBaseUrl: env.WEB_BASE_URL, email, token });
}

// ── Specific email senders (all routed through EmailService for escaping) ──

export async function sendSignupOtpEmail(email: string, code: string, storeName: string) {
  await EmailService.sendSignupOtp({ to: email, code, storeName, ttlMinutes: env.EMAIL_CODE_TTL_MINUTES });
}

/** The owner sign-up code for an email that a cashier login uses. Worded apart from the login code. */
export async function sendOwnerClaimOtpEmail(email: string, code: string, storeName: string) {
  await EmailService.sendOwnerClaimOtp({ to: email, code, storeName, ttlMinutes: env.EMAIL_CODE_TTL_MINUTES });
}

export async function sendPasswordResetEmail(email: string, resetLink: string) {
  await EmailService.sendPasswordReset({ to: email, resetLink });
}

export async function sendWelcomeEmail(email: string, storeName: string) {
  await EmailService.sendWelcome({ to: email, storeName });
}

export async function sendPasswordChangedEmail(email: string) {
  await EmailService.sendPasswordChanged({ to: email });
}

export async function sendAccountLockoutEmail(email: string, lockedUntil: Date) {
  await EmailService.sendAccountLockout({ to: email, lockedUntil });
}

export async function sendPaymentSuccessEmail(email: string, storeName: string, planName: string, amount: number, orderId: string) {
  await EmailService.sendInvoiceReceipt({ to: email, storeName, planName, amount, orderId });
}

export async function sendTrialReminderEmail(email: string, storeName: string, daysUsed: 10 | 13, daysLeft: number, trialEndsAt?: string | null) {
  await EmailService.sendTrialReminder({ to: email, storeName, daysUsed, daysLeft, trialEndsAt });
}

export async function sendFeedbackThankYouEmail(email: string, category: string, storeName?: string | null) {
  await EmailService.sendFeedbackThankYou({ to: email, category, storeName });
}
