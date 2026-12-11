/**
 * Email verification flows.
 *
 * Every code belongs to one flow, identified by an opaque flow token that only the screen which
 * started the flow holds (only its sha256 hash is stored). Data chosen at sign-up (the password
 * hash and the store name) is stored on the flow, not on the login, so a second sign-up for the
 * same email starts a separate flow and cannot change what the first one confirms. Sending a new
 * code needs the flow token and keeps the same flow; other flows for the email are left alone.
 */
import type { PoolClient } from 'pg';
import { addMinutes } from '../core/helpers';
import { createEmailCode, hashEmailCodeFlowToken, type EmailCodePurpose } from '../core/email';

/** How long a flow can still get new codes (each code itself expires sooner). */
export const VERIFICATION_FLOW_TTL_MINUTES = 24 * 60;

/** At most this many expired flow rows (of any email) are deleted each time a flow starts. */
export const EXPIRED_FLOW_CLEANUP_BATCH = 200;

/**
 * A code requested from the login screen without a flow token starts a flow with no sign-up data.
 * Only this many such flows are started per email within LOGIN_FLOW_WINDOW_MINUTES; after that the
 * login screen gets the same answer but no new flow or email.
 */
export const LOGIN_FLOW_LIMIT = 3;
export const LOGIN_FLOW_WINDOW_MINUTES = 60;

export type VerificationFlowPurpose = Exclude<EmailCodePurpose, 'reset_password'>;

type Queryable = Pick<PoolClient, 'query'>;

export type VerificationFlow = {
  email: string;
  purpose: VerificationFlowPurpose;
  password_hash: string | null;
  display_name: string | null;
  referral_code: string | null;
  created_at: string;
  expires_at: string;
};

/**
 * Deletes expired flows: every expired flow of this email, plus a bounded batch of expired flows
 * of other emails, so the table does not grow with sign-ups that were never confirmed.
 */
export async function deleteExpiredVerificationFlows(client: Queryable, email: string) {
  await client.query(
    'delete from public.email_verification_flows where email = $1 and expires_at <= now()',
    [email],
  );
  await client.query(
    `
      delete from public.email_verification_flows
      where flow_token_hash in (
        select flow_token_hash
        from public.email_verification_flows
        where expires_at <= now()
        order by expires_at
        limit $1
        -- Rows another sign-up is already deleting are skipped instead of waited on.
        for update skip locked
      )
    `,
    [EXPIRED_FLOW_CLEANUP_BATCH],
  );
}

/** Live flows started from the login screen (no sign-up data) for this email in the recent window. */
export async function countRecentLoginFlows(client: Queryable, email: string) {
  const result = await client.query(
    `
      select count(*)::int as count
      from public.email_verification_flows
      where email = $1
        and purpose = 'signup'
        and password_hash is null
        and expires_at > now()
        and created_at > now() - make_interval(mins => $2)
    `,
    [email, LOGIN_FLOW_WINDOW_MINUTES],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Starts a new flow and creates its first code. Other flows for the email are not touched. */
export async function startVerificationFlow(client: PoolClient, payload: {
  email: string;
  purpose: VerificationFlowPurpose;
  passwordHash?: string | null;
  displayName?: string | null;
  referralCode?: string | null;
}) {
  await deleteExpiredVerificationFlows(client, payload.email);
  const code = await createEmailCode(client, payload.email, payload.purpose);
  const flowExpiresAt = addMinutes(new Date(), VERIFICATION_FLOW_TTL_MINUTES).toISOString();
  await client.query(
    `
      insert into public.email_verification_flows (
        flow_token_hash, email, purpose, password_hash, display_name, referral_code, created_at, expires_at
      ) values ($1, $2, $3, $4, $5, $6, now(), $7)
    `,
    [
      hashEmailCodeFlowToken(code.flowToken),
      payload.email,
      payload.purpose,
      payload.passwordHash ?? null,
      payload.displayName ?? null,
      payload.referralCode ?? null,
      flowExpiresAt,
    ],
  );
  return { ...code, flowExpiresAt };
}

/** The live flow for this email and token, or null. Locks the row for the transaction. */
export async function findVerificationFlow(client: Queryable, email: string, flowToken: string) {
  const result = await client.query(
    `
      select email, purpose, password_hash, display_name, referral_code, created_at, expires_at
      from public.email_verification_flows
      where flow_token_hash = $1
        and email = $2
        and expires_at > now()
      limit 1
      for update
    `,
    [hashEmailCodeFlowToken(flowToken), email],
  );
  return (result.rows[0] as VerificationFlow | undefined) ?? null;
}

/** Replaces the open code of one flow with a new code for that same flow (same token). */
export async function reissueVerificationFlowCode(client: PoolClient, flow: VerificationFlow, flowToken: string) {
  await client.query(
    `
      update public.email_verification_codes
      set consumed_at = now()
      where email = $1
        and flow_token_hash = $2
        and consumed_at is null
    `,
    [flow.email, hashEmailCodeFlowToken(flowToken)],
  );
  const code = await createEmailCode(client, flow.email, flow.purpose, flowToken);
  return { ...code, flowExpiresAt: new Date(flow.expires_at).toISOString() };
}

/** Once the email is confirmed, every other open flow and code for it is closed. */
export async function closeVerificationFlows(client: Queryable, email: string) {
  await client.query('delete from public.email_verification_flows where email = $1', [email]);
  await client.query(
    `
      update public.email_verification_codes
      set consumed_at = now()
      where email = $1
        and purpose = any($2::text[])
        and consumed_at is null
    `,
    [email, ['signup', 'owner_claim']],
  );
}
