/**
 * Auth routes — register, login, verification, password reset, session, logout.
 * Extracted from monolith index.ts — exact same behavior.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import {
  pool,
  withTransaction,
  ApiError,
  authenticate,
  hashToken,
  authLoginRateLimiter,
  authEmailRateLimiter,
  authVerifyRateLimiter,
  requirePermission,
  normalizeEmail,
  ensureProfile,
  insertNotification,
  log,
  serializeError,
  resolveUniqueUsername,
  addMinutes,
  profileColumns,
  serializeProfileWithAssignment,
  getCashierAssignment,
  syncProfileSubscriptionState,
  activateSecangkirTrial,
  pickDefined,
  buildUpdateClause,
  env,
} from '../core';
import { createOpaqueToken } from '../core/middleware';
import { createSession, revokeUserSessions } from '../core/session';
import {
  getResetLink,
  hashEmailCodeFlowToken,
  sendOwnerClaimOtpEmail,
  sendSignupOtpEmail,
  sendPasswordResetEmail,
  sendWelcomeEmail,
} from '../core/email';
import { handleReferralRegistration } from '../lib/affiliateWebhookHelper';
import { writeAuditLog } from '../lib/auditLog';
import { applySignupFlowData } from '../lib/signupFlowData';
import { assertLoginNotLocked, clearFailedLogin, recordFailedLogin } from '../lib/loginLockout';
import { getClientIp } from '../lib/clientIp';
import {
  OWNER_CLAIM_PURPOSE,
  completeOwnerEmailClaim,
  startOwnerEmailClaim,
} from '../lib/ownerEmailClaim';
import {
  closeVerificationFlows,
  countRecentLoginFlows,
  findVerificationFlow,
  LOGIN_FLOW_LIMIT,
  reissueVerificationFlowCode,
  startVerificationFlow,
  VERIFICATION_FLOW_TTL_MINUTES,
} from '../lib/emailVerificationFlow';
import {
  getPermissionsForRole,
  normalizeUserRole,
} from '../lib/accessControl';
import {
  canCashierLogin,
  normalizeCashierStatus,
} from '../lib/cashierManagement';
import {
  ensureDemoAccountsSeeded,
  isDemoAccountEmail,
  DEMO_OWNER_EMAIL,
  DEMO_CASHIER_EMAIL,
  DEMO_DEFAULT_PASSWORD,
} from '../services/DemoAccountService';


// Helper function untuk detect database connection errors
function isDatabaseConnectionError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  
  return (
    lower.includes('econnrefused') ||
    lower.includes('connection refused') ||
    lower.includes('connect econnrefused') ||
    lower.includes('connection terminated') ||
    lower.includes('connection timeout') ||
    (lower.includes('database') && lower.includes('connect')) ||
    lower.includes('pool') && lower.includes('timeout') ||
    lower.includes('ssl') && lower.includes('connection') ||
    lower.includes('etimedout')
  );
}

// Helper function untuk user-friendly error messages
function getAuthErrorMessage(error: unknown, context: string): string | null {
  log('error', `auth.${context}.error`, {
    error: error instanceof Error ? {
      message: error.message,
      name: error.name,
      stack: error.stack?.split('\n').slice(0, 3).join('\n'),
    } : String(error),
  });

  if (isDatabaseConnectionError(error)) {
    return 'Server sedang mengalami gangguan koneksi database. Coba lagi dalam beberapa menit atau hubungi support jika masalah berlanjut.';
  }
  
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    
    if (message.includes('too many') || message.includes('rate limit')) {
      return 'Terlalu banyak percobaan login. Tunggu 15 menit lalu coba lagi.';
    }
    
    if (message.includes('timeout') || message.includes('timed out')) {
      return 'Koneksi ke server terlalu lama. Periksa koneksi internet dan coba lagi.';
    }
  }
  
  return null;
}

const router = Router();

// ── Schemas ────────────────────────────────────────────────────

const authRegisterSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(10),
  username: z.string().trim().min(3).max(30),
});

const authLoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

const emailOnlySchema = z.object({
  email: z.string().trim().email(),
});

const resendVerificationSchema = emailOnlySchema.extend({
  /** 'register' when the code screen follows a sign-up; 'login' when it follows a login attempt. */
  intent: z.enum(['register', 'login']).optional(),
  /** The token of the flow to send a new code for. Without it, a sign-up code is never resent. */
  flowToken: z.string().trim().min(20).max(200).optional(),
});

/**
 * Resend after a sign-up without the token of that sign-up. The answer does not depend on the
 * email, so it does not tell whether an account or a pending sign-up exists.
 */
const RESEND_NEEDS_FLOW_MESSAGE =
  'Kode baru hanya bisa dikirim dari layar pendaftaran yang memintanya. Daftar lagi dengan email dan password kamu untuk menerima kode baru.';
const RESEND_LOGIN_MESSAGE = 'Kalau email ini punya akun yang belum terverifikasi, kode verifikasi baru sudah dikirim.';

const verifyEmailSchema = z.object({
  email: z.string().trim().email(),
  code: z.string().trim().length(6),
  /** The token returned with the code by register or resend; binds the code to this screen. */
  flowToken: z.string().trim().min(20).max(200),
  /** 'login' (code screen after a login attempt) only accepts the login code, never an owner sign-up code. */
  intent: z.enum(['register', 'login']).optional(),
});

/** The referral code of a sign-up request (cookie or ?ref=), or null. */
function readReferralCode(req: Request) {
  const raw: unknown = req.cookies?.kpos_ref || req.query?.ref;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 100 ? trimmed : null;
}

const CODE_INVALID_MESSAGE = 'Kode verifikasi salah atau sudah kedaluwarsa. Tekan Kirim Ulang, lalu masukkan kode terbaru dari email.';

async function sendVerificationCodeEmail(
  purpose: 'signup' | typeof OWNER_CLAIM_PURPOSE,
  email: string,
  code: string,
  storeName: string,
) {
  if (purpose === OWNER_CLAIM_PURPOSE) {
    await sendOwnerClaimOtpEmail(email, code, storeName);
    return;
  }
  await sendSignupOtpEmail(email, code, storeName);
}

const resetPasswordSchema = z.object({
  email: z.string().trim().email(),
  token: z.string().trim().min(20),
  password: z.string().min(10),
});


async function insertAuthNotification(
  client: Parameters<typeof insertNotification>[0],
  userId: string,
  title: string,
  message: string,
  type: string,
  metadata: Record<string, unknown> = {},
) {
  try {
    await insertNotification(client, userId, title, message, type, metadata);
  } catch (error) {
    log('warn', 'auth.notification_insert_failed', {
      userId,
      title,
      type,
      error: serializeError(error),
    });
  }
}

// ── Public auth routes (no authenticate middleware) ────────────

router.post('/api/auth/register', authEmailRateLimiter, async (req, res, next) => {
  try {
    const payload = authRegisterSchema.parse(req.body);
    const email = normalizeEmail(payload.email);
    // Kept on this sign-up's flow too: a confirmed flow resets the referral to its own.
    const referralCode = readReferralCode(req);

    const result = await withTransaction(async (client) => {
      const existingCredential = await client.query(
        `
          select c.user_id, c.email_verified_at, p.username, p.display_name, p.role
          from public.app_auth_credentials c
          join public.profiles p on p.id = c.user_id
          where c.email = $1
          limit 1
        `,
        [email],
      );

      if (existingCredential.rows[0]?.email_verified_at) {
        throw new ApiError(409, 'Email sudah terdaftar. Silakan login atau kirim ulang email verifikasi.');
      }

      const displayName = payload.username.trim();
      const passwordHash = await bcrypt.hash(payload.password, 12);

      if (existingCredential.rows[0] && existingCredential.rows[0].role === 'cashier') {
        // An owner typed this email in as a cashier login that was never verified. Leave that
        // login alone; the email moves to this new owner account only after the code sent to
        // the inbox is confirmed.
        const claimCode = await startOwnerEmailClaim(client, { email, passwordHash, displayName, referralCode });
        return {
          userId: null,
          email,
          code: claimCode.code,
          flowToken: claimCode.flowToken,
          flowExpiresAt: claimCode.flowExpiresAt,
          purpose: OWNER_CLAIM_PURPOSE as typeof OWNER_CLAIM_PURPOSE,
          storeName: displayName,
        };
      }

      const userId = existingCredential.rows[0]?.user_id ?? randomUUID();
      const resolvedUsername = await resolveUniqueUsername(client, payload.username);

      let createdStoreId: string | null = null;

      if (!existingCredential.rows[0]) {
        await client.query(
          `
            insert into public.profiles (id, username, display_name, email, role, account_status)
            values ($1, $2, $3, $4, 'owner_admin', 'active')
          `,
          [userId, resolvedUsername, displayName, email],
        );

        const storeResult = await client.query(
          `
            insert into public.stores (owner_id, store_name)
            values ($1, $2)
            returning id
          `,
          [userId, `Kedai ${displayName}`],
        );
        createdStoreId = (storeResult.rows[0]?.id as string | null) ?? null;
      } else {
        await client.query(
          `
            update public.profiles
            set username = coalesce(username, $2),
                display_name = coalesce(display_name, $3),
                email = $4,
                role = coalesce(role, 'owner_admin'),
                account_status = coalesce(account_status, 'active'),
                updated_at = now()
            where id = $1
          `,
          [userId, resolvedUsername, displayName, email],
        );
      }

      if (!existingCredential.rows[0]) {
        await client.query(
          `
            insert into public.app_auth_credentials (
              user_id,
              email,
              password_hash,
              email_verified_at,
              updated_at
            ) values ($1, $2, $3, null, now())
          `,
          [userId, email, passwordHash],
        );

        await activateSecangkirTrial(client, {
          userId,
          storeId: createdStoreId,
        });
      }

      // The password belongs to this sign-up flow. An unverified login that already exists for
      // this email keeps its password and its other flows until a code is confirmed; then the
      // password of the confirmed flow is set (verification/confirm).
      const code = await startVerificationFlow(client, {
        email,
        purpose: 'signup',
        passwordHash,
        displayName,
        referralCode,
      });
      const profileResult = await client.query(
        `select display_name from public.profiles where id = $1 limit 1`,
        [userId],
      );

      return {
        userId,
        email,
        code: code.code,
        flowToken: code.flowToken,
        flowExpiresAt: code.flowExpiresAt,
        purpose: 'signup' as const,
        storeName: (profileResult.rows[0]?.display_name as string | null) ?? displayName,
      };
    });

    await sendVerificationCodeEmail(result.purpose, result.email, result.code, result.storeName);

    // Track referral registration if referral code exists
    if (referralCode && result.userId) {
      await handleReferralRegistration(pool, result.userId, referralCode);
    }

    res.status(201).json({
      success: true,
      needsVerification: true,
      verificationToken: result.flowToken,
      verificationExpiresAt: result.flowExpiresAt,
      message: 'Akun berhasil dibuat. Cek email untuk kode verifikasi.',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/api/auth/verification/resend', authEmailRateLimiter, async (req, res, next) => {
  try {
    const payload = resendVerificationSchema.parse(req.body);
    const email = normalizeEmail(payload.email);

    const result = await withTransaction(async (client) => {
      // A new code for an existing flow needs that flow's token; it keeps the same flow (and its
      // sign-up data) and leaves every other flow for this email alone.
      const flow = payload.flowToken ? await findVerificationFlow(client, email, payload.flowToken) : null;
      if (flow && payload.flowToken) {
        const credential = await client.query(
          `
            select c.email_verified_at, p.display_name
            from public.app_auth_credentials c
            join public.profiles p on p.id = c.user_id
            where c.email = $1
            limit 1
          `,
          [email],
        );
        const row = credential.rows[0];
        if (flow.purpose === 'signup' && (!row || row.email_verified_at)) {
          return null;
        }
        const code = await reissueVerificationFlowCode(client, flow, payload.flowToken);
        return {
          code: code.code,
          flowToken: code.flowToken,
          flowExpiresAt: code.flowExpiresAt,
          purpose: flow.purpose,
          storeName: flow.display_name ?? (row?.display_name as string | null) ?? email.split('@')[0],
          message: 'Kode verifikasi baru sudah dikirim.',
        };
      }

      // A sign-up code is only resent with the token of that sign-up. Anyone else who knows the
      // email gets the same answer whether or not an account or sign-up exists, and no code moves.
      if (payload.intent === 'register') {
        throw new ApiError(400, RESEND_NEEDS_FLOW_MESSAGE);
      }

      // From the login screen: a new flow for the existing unverified login. It carries no
      // password, so confirming it only verifies the email of that login.
      const credential = await client.query(
        `
          select c.user_id, c.email_verified_at, p.display_name
          from public.app_auth_credentials c
          join public.profiles p on p.id = c.user_id
          where c.email = $1
          limit 1
        `,
        [email],
      );

      const row = credential.rows[0];
      if (!row || row.email_verified_at) {
        return null;
      }

      // A screen that already has a login flow sends its token (handled above). Without one, only
      // a few new flows per email are started; after that the answer is the same, with no email.
      if (await countRecentLoginFlows(client, email) >= LOGIN_FLOW_LIMIT) {
        return null;
      }

      const code = await startVerificationFlow(client, { email, purpose: 'signup' });
      return {
        code: code.code,
        flowToken: code.flowToken,
        flowExpiresAt: code.flowExpiresAt,
        purpose: 'signup' as const,
        storeName: (row.display_name as string | null) ?? email.split('@')[0],
        message: RESEND_LOGIN_MESSAGE,
      };
    });

    if (!result) {
      if (payload.intent === 'register') {
        throw new ApiError(400, RESEND_NEEDS_FLOW_MESSAGE);
      }
      // Same shape as a real resend, so the answer does not tell whether the email has an
      // unverified account. This token belongs to no flow and never confirms anything.
      res.json({
        success: true,
        verificationToken: randomBytes(32).toString('base64url'),
        verificationExpiresAt: addMinutes(new Date(), VERIFICATION_FLOW_TTL_MINUTES).toISOString(),
        message: RESEND_LOGIN_MESSAGE,
      });
      return;
    }

    await sendVerificationCodeEmail(result.purpose, email, result.code, result.storeName);
    res.json({
      success: true,
      verificationToken: result.flowToken,
      verificationExpiresAt: result.flowExpiresAt,
      message: result.message,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/api/auth/verification/confirm', authVerifyRateLimiter, async (req, res, next) => {
  try {
    const payload = verifyEmailSchema.parse(req.body);
    const email = normalizeEmail(payload.email);

    // A code only counts on the screen that asked for it (flow token), and the login screen
    // only takes the login code. An owner sign-up code requested by someone else for this
    // email can therefore never be confirmed from a cashier's login code screen.
    const allowedPurposes = payload.intent === 'login' ? ['signup'] : ['signup', OWNER_CLAIM_PURPOSE];

    const verified = await withTransaction(async (client) => {
      const codeResult = await client.query(
        `
          select id, purpose
          from public.email_verification_codes
          where email = $1
            and purpose = any($3::text[])
            and code = $2
            and flow_token_hash = $4
            and consumed_at is null
            and expires_at > now()
          order by created_at desc
          limit 1
          for update
        `,
        [email, payload.code, allowedPurposes, hashEmailCodeFlowToken(payload.flowToken)],
      );

      if (!codeResult.rows[0]) {
        throw new ApiError(400, CODE_INVALID_MESSAGE);
      }

      // The sign-up data (password, store name) comes only from the flow whose token and code
      // were just matched, never from another sign-up for the same email.
      const flow = await findVerificationFlow(client, email, payload.flowToken);
      if (!flow || flow.purpose !== codeResult.rows[0].purpose) {
        throw new ApiError(400, CODE_INVALID_MESSAGE);
      }

      if (codeResult.rows[0].purpose === OWNER_CLAIM_PURPOSE) {
        const claimed = await completeOwnerEmailClaim(client, email, flow);
        await insertAuthNotification(
          client,
          claimed.userId,
          'Email terverifikasi',
          'Akun KaffePOS kamu sudah aktif dan siap dipakai.',
          'success',
        );
        return claimed;
      }

      // A sign-up flow sets the password chosen on that sign-up; a flow started from the login
      // screen carries no password and only verifies the email of the existing login.
      // A sign-up flow also resets name, username, store name, trial and referral to its own
      // (applySignupFlowData), so nothing an earlier sign-up for this email chose survives.
      const credentialResult = await client.query(
        `
          update public.app_auth_credentials
          set email_verified_at = now(),
              password_hash = coalesce($2, password_hash),
              updated_at = now()
          where email = $1
          returning user_id
        `,
        [email, flow.password_hash],
      );

      const credential = credentialResult.rows[0];
      if (!credential) {
        throw new ApiError(404, 'Akun tidak ditemukan.');
      }
      const signupData = await applySignupFlowData(client, credential.user_id as string, flow);

      // The email is verified: every other open flow and code for it (other sign-ups, a
      // pending owner sign-up) is closed and can no longer change this login.
      await closeVerificationFlows(client, email);

      const profileResult = await client.query(
        `
          select display_name, role
          from public.profiles
          where id = $1
          limit 1
        `,
        [credential.user_id],
      );

      await insertAuthNotification(
        client,
        credential.user_id as string,
        'Email terverifikasi',
        'Akun KaffePOS kamu sudah aktif dan siap dipakai.',
        'success',
      );

      return {
        userId: credential.user_id as string,
        storeName: (profileResult.rows[0]?.display_name as string | null) ?? email.split('@')[0],
        isCashier: profileResult.rows[0]?.role === 'cashier',
        referralCode: signupData.referralCode,
      };
    });

    if (verified.referralCode) {
      await handleReferralRegistration(pool, verified.userId, verified.referralCode);
    }

    // The welcome email walks an owner through setting up the store; a cashier has nothing to set up.
    if (!('isCashier' in verified && verified.isCashier)) {
      await sendWelcomeEmail(email, verified.storeName);
    }

    res.json({
      success: true,
      message: 'Email berhasil diverifikasi. Silakan login ke KaffePOS.',
    });
  } catch (error) {
    next(error);
  }
});

async function handleLogin(req: Request, res: any, next: any) {
  try {
    const payload = authLoginSchema.parse(req.body);
    const email = normalizeEmail(payload.email);
    const isDemo = isDemoAccountEmail(email);

    if (!isDemo) {
      await assertLoginNotLocked(email, req);
    }

    const authResult = await withTransaction(async (client) => {
      if (isDemo) {
        await ensureDemoAccountsSeeded(client);
      }

      const credentialResult = await client.query(
        `
          select
            c.user_id,
            c.email,
            c.password_hash,
            c.email_verified_at,
            p.username,
            p.display_name,
            p.avatar_url,
            p.tier,
            p.tier_expires_at,
            p.is_pro,
            p.pro_plan,
            p.pro_order_id,
            p.pro_activated_at,
            p.pro_expires_at,
            p.role,
            p.account_status,
            p.created_at,
            p.updated_at
          from public.app_auth_credentials c
          join public.profiles p on p.id = c.user_id
          where c.email = $1
          limit 1
        `,
        [email],
      );

      const credential = credentialResult.rows[0];
      if (!credential) {
        throw new ApiError(401, 'Email atau password salah.');
      }

      if (!credential?.password_hash) {
        throw new ApiError(401, 'Akun belum punya password aktif. Gunakan menu lupa password.');
      }

      const passwordOk = await bcrypt.compare(payload.password, credential.password_hash as string);
      if (!passwordOk) {
        await recordFailedLogin(email, credential.user_id as string, req);
        throw new ApiError(401, 'Email atau password salah.');
      }

      // A cashier login created by an owner works right away, unverified. That does not hold
      // the email hostage: the real inbox owner can still sign up and take the email over by
      // confirming a code sent to it (lib/ownerEmailClaim.ts). Owner accounts must verify first.
      // Compared strictly: normalizeUserRole falls back to 'cashier' for unknown roles.
      if (!credential.email_verified_at && credential.role !== 'cashier') {
        throw new ApiError(403, 'email_not_confirmed');
      }

      await clearFailedLogin(email, req, credential.user_id as string);
      if (!isDemo) {
        await revokeUserSessions(client, credential.user_id as string);
      }
      const session = await createSession(client, {
        id: credential.user_id as string,
      }, req);

      await client.query(
        `
          update public.app_auth_credentials
          set last_login_at = now(), updated_at = now()
          where user_id = $1
        `,
        [credential.user_id],
      );

      await insertAuthNotification(
        client,
        credential.user_id as string,
        'Login berhasil',
        'Sesi baru KaffePOS berhasil dibuat di perangkat kamu.',
        'info',
        { ip: getClientIp(req) },
      );

      await syncProfileSubscriptionState(client, credential.user_id as string);
      const refreshedProfileResult = await client.query(
        `
          select
            username,
            display_name,
            avatar_url,
            tier,
            tier_expires_at,
            is_pro,
            pro_plan,
            pro_order_id,
            pro_activated_at,
            pro_expires_at,
            role,
            account_status,
            created_at,
            updated_at
          from public.profiles
          where id = $1
          limit 1
        `,
        [credential.user_id],
      );
      const profileState = refreshedProfileResult.rows[0] ?? credential;

      const role = normalizeUserRole(profileState.role);
      const accountStatus = normalizeCashierStatus(profileState.account_status);
      if (role === 'cashier' && !canCashierLogin(accountStatus)) {
        throw new ApiError(403, 'Akun kasir nonaktif. Hubungi Owner/Admin.');
      }
      const permissions = getPermissionsForRole(role);
      const assignment = role === 'cashier' ? await getCashierAssignment(client, credential.user_id as string) : {};
      if (role === 'cashier' && (!assignment.assigned_store_id || assignment.assignment_status !== 'active')) {
        throw new ApiError(403, 'Akun kasir belum terhubung ke outlet aktif.');
      }

      return {
        session,
        user: {
          id: credential.user_id as string,
          email: (credential.email as string | null) ?? null,
          email_verified_at: (credential.email_verified_at as string | null) ?? null,
          user_metadata: {
            display_name: profileState.display_name ?? null,
            username: profileState.username ?? null,
            role,
          },
        },
        profile: {
          id: credential.user_id,
          username: profileState.username,
          display_name: profileState.display_name,
          email: credential.email,
          avatar_url: profileState.avatar_url,
          tier: profileState.tier,
          tier_expires_at: profileState.tier_expires_at,
          is_pro: profileState.is_pro,
          pro_plan: profileState.pro_plan,
          pro_order_id: profileState.pro_order_id,
          pro_activated_at: profileState.pro_activated_at,
          pro_expires_at: profileState.pro_expires_at,
          role,
          account_status: accountStatus,
          permissions,
          ...assignment,
          created_at: profileState.created_at,
          updated_at: profileState.updated_at,
        },
      };
    });

    res.json({
      accessToken: authResult.session.accessToken,
      expiresAt: authResult.session.expiresAt,
      user: authResult.user,
      profile: authResult.profile,
    });
  } catch (error) {
    // Log error dengan detail untuk debugging
    const errorMessage = getAuthErrorMessage(error, 'login');
    if (errorMessage) {
      // Jika ada custom error message, gunakan itu
      return next(new ApiError(500, errorMessage));
    }
    // Otherwise pass original error
    next(error);
  }
}

router.post('/api/auth/login', authLoginRateLimiter, handleLogin);

// Same limiter as /api/auth/login: each call bcrypt-hashes and reseeds the demo accounts, so an
// unthrottled public endpoint is an easy way to exhaust CPU and DB connections. The body has no
// email yet when the limiter runs, so it keys on the client IP.
router.post('/api/auth/demo-login', authLoginRateLimiter, async (req, res, next) => {
  const role = req.body?.role === 'cashier' ? 'cashier' : 'owner';
  req.body = {
    email: role === 'cashier' ? DEMO_CASHIER_EMAIL : DEMO_OWNER_EMAIL,
    password: DEMO_DEFAULT_PASSWORD,
  };
  return handleLogin(req, res, next);
});

router.post('/api/auth/password/forgot', authEmailRateLimiter, async (req, res, next) => {
  try {
    const payload = emailOnlySchema.parse(req.body);
    const email = normalizeEmail(payload.email);

    const resetData = await withTransaction(async (client) => {
      const credentialResult = await client.query(
        `
          select c.user_id, c.email, p.display_name
          from public.app_auth_credentials c
          join public.profiles p on p.id = c.user_id
          where c.email = $1
          limit 1
        `,
        [email],
      );

      const credential = credentialResult.rows[0];
      // The shared demo accounts are view-only: never issue reset links or emails for them.
      if (!credential || isDemoAccountEmail(email)) {
        return null;
      }

      await client.query(
        `
          update public.app_password_reset_tokens
          set consumed_at = now()
          where email = $1
            and consumed_at is null
        `,
        [email],
      );

      const rawToken = createOpaqueToken();
      const expiresAt = addMinutes(new Date(), env.PASSWORD_RESET_TTL_MINUTES).toISOString();
      await client.query(
        `
          insert into public.app_password_reset_tokens (
            user_id,
            email,
            token_hash,
            expires_at
          ) values ($1, $2, $3, $4)
        `,
        [credential.user_id, email, hashToken(rawToken), expiresAt],
      );

      return {
        email,
        token: rawToken,
        displayName: (credential.display_name as string | null) ?? email.split('@')[0],
      };
    });

    if (resetData) {
      await sendPasswordResetEmail(resetData.email, getResetLink(resetData.email, resetData.token));
    }

    res.json({
      success: true,
      message: 'Jika email terdaftar, tautan reset password sudah dikirim.',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/api/auth/password/reset', authEmailRateLimiter, async (req, res, next) => {
  try {
    const payload = resetPasswordSchema.parse(req.body);
    const email = normalizeEmail(payload.email);
    const passwordHash = await bcrypt.hash(payload.password, 12);

    const resetResult = await withTransaction(async (client) => {
      const tokenResult = await client.query(
        `
          select id, user_id
          from public.app_password_reset_tokens
          where email = $1
            and token_hash = $2
            and consumed_at is null
            and expires_at > now()
          order by created_at desc
          limit 1
          for update
        `,
        [email, hashToken(payload.token)],
      );

      const tokenRow = tokenResult.rows[0];
      if (!tokenRow) {
        throw new ApiError(400, 'Tautan reset password tidak valid atau sudah kedaluwarsa.');
      }

      await client.query(
        `
          update public.app_auth_credentials
          set password_hash = $2,
              email_verified_at = coalesce(email_verified_at, now()),
              updated_at = now()
          where user_id = $1
        `,
        [tokenRow.user_id, passwordHash],
      );

      await client.query(
        `
          update public.app_password_reset_tokens
          set consumed_at = now()
          where id = $1
        `,
        [tokenRow.id],
      );

      await revokeUserSessions(client, tokenRow.user_id as string);

      await insertAuthNotification(
        client,
        tokenRow.user_id as string,
        'Password diperbarui',
        'Password akun KaffePOS kamu baru saja diganti.',
        'warning',
      );

      return { userId: tokenRow.user_id as string };
    });

    await writeAuditLog({ userId: resetResult.userId, action: 'auth.password_change', ip: getClientIp(req), details: { email } });

    res.json({
      success: true,
      message: 'Password berhasil diperbarui. Silakan login kembali.',
    });
  } catch (error) {
    next(error);
  }
});

// ── Authenticated auth routes ──────────────────────────────────

router.get('/api/auth/session', authenticate, async (req, res, next) => {
  try {
    const profile = await withTransaction(async (client) => {
      const ensured = await ensureProfile(client, req.authUser!);
      await syncProfileSubscriptionState(client, req.authUser!.id);
      const refreshed = await client.query(`select ${profileColumns} from public.profiles where id = $1 limit 1`, [req.authUser!.id]);
      return serializeProfileWithAssignment(client, refreshed.rows[0] ?? ensured);
    });
    const profileRecord = profile as Record<string, unknown>;
    res.json({
      user: {
        ...req.authUser,
        user_metadata: {
          display_name: profileRecord.display_name ?? null,
          username: profileRecord.username ?? null,
          role: profileRecord.role ?? req.authUser?.role ?? null,
        },
      },
      profile,
      sessionExpiresAt: req.authSession?.expiresAt ?? null,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/api/auth/logout', authenticate, async (req, res, next) => {
  try {
    await pool.query(
      `
        update public.app_auth_sessions
        set revoked_at = now()
        where id = $1
      `,
      [req.authSession?.id ?? null],
    );
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// ── Profile routes ─────────────────────────────────────────────

router.get('/api/profile/me', authenticate, async (req, res, next) => {
  try {
    const profile = await withTransaction(async (client) => {
      const ensured = await ensureProfile(client, req.authUser!);
      await syncProfileSubscriptionState(client, req.authUser!.id);
      const refreshed = await client.query(`select ${profileColumns} from public.profiles where id = $1 limit 1`, [req.authUser!.id]);
      return serializeProfileWithAssignment(client, refreshed.rows[0] ?? ensured);
    });
    res.json(profile);
  } catch (error) {
    next(error);
  }
});

router.patch('/api/profile/me', requirePermission('can_manage_settings'), async (req, res, next) => {
  try {
    const payload = pickDefined(req.body as Record<string, unknown>, [
      'display_name',
      'username',
      'avatar_url',
      'email',
    ]);

    const { clause, values } = buildUpdateClause(payload);
    const result = await withTransaction(async (client) => {
      await ensureProfile(client, req.authUser!);
      return client.query(
        `
          update public.profiles
          set ${clause}, updated_at = now()
          where id = $${values.length + 1}
          returning ${profileColumns}
        `,
        [...values, req.authUser!.id],
      );
    });
    res.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

export default router;
