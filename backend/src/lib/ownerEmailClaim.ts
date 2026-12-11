/**
 * Owner sign-up for an email held by an unverified cashier login.
 *
 * An owner can type any email when creating a cashier. That cashier can log in and work right
 * away, but the login stays email-unverified, so it never blocks the person who really owns the
 * address. Register does not touch the cashier login: it stores the sign-up here and emails an
 * 'owner_claim' code (its own email wording, bound to the sign-up screen by a flow token). Only
 * confirming that code (proof of the inbox) moves the email from the cashier login to a new
 * owner account, and the outlet owner is told so they can give the cashier another email.
 * A third party who only knows the email cannot knock out a cashier this way.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../core/errors';
import { addMinutes, insertNotification, resolveUniqueUsername } from '../core/helpers';
import { log, serializeError } from '../core/errors';
import { activateSecangkirTrial } from '../core/billing';
import { createEmailCode } from '../core/email';
import { revokeUserSessions } from '../core/session';

export const OWNER_CLAIM_PURPOSE = 'owner_claim';
/** How long a pending owner sign-up waits for its code (codes themselves expire sooner). */
export const OWNER_CLAIM_TTL_MINUTES = 24 * 60;

export const EMAIL_ALREADY_VERIFIED_MESSAGE =
  'Email ini sudah terverifikasi di akun KaffePOS lain. Masuk dengan email ini atau pakai menu lupa password.';

type Queryable = Pick<PoolClient, 'query'>;

async function consumeCodes(client: Queryable, email: string, purposes: string[]) {
  await client.query(
    `
      update public.email_verification_codes
      set consumed_at = now()
      where email = $1
        and purpose = any($2::text[])
        and consumed_at is null
    `,
    [email, purposes],
  );
}

/** Stores (or replaces) the pending owner sign-up and returns a fresh 'owner_claim' code. */
export async function startOwnerEmailClaim(client: PoolClient, payload: {
  email: string;
  passwordHash: string;
  displayName: string;
}) {
  await client.query(
    `
      insert into public.pending_owner_email_claims (email, password_hash, display_name, created_at, expires_at)
      values ($1, $2, $3, now(), $4)
      on conflict (email) do update set
        password_hash = excluded.password_hash,
        display_name = excluded.display_name,
        created_at = now(),
        expires_at = excluded.expires_at
    `,
    [payload.email, payload.passwordHash, payload.displayName, addMinutes(new Date(), OWNER_CLAIM_TTL_MINUTES).toISOString()],
  );
  await consumeCodes(client, payload.email, [OWNER_CLAIM_PURPOSE]);
  return createEmailCode(client, payload.email, OWNER_CLAIM_PURPOSE);
}

/** The live pending owner sign-up for this email, if any. */
export async function findPendingOwnerEmailClaim(client: Queryable, email: string) {
  const result = await client.query(
    `
      select email, display_name
      from public.pending_owner_email_claims
      where email = $1 and expires_at > now()
      limit 1
    `,
    [email],
  );
  return (result.rows[0] as { email: string; display_name: string } | undefined) ?? null;
}

/** Sends a new 'owner_claim' code for an existing pending sign-up. */
export async function reissueOwnerEmailClaimCode(client: PoolClient, email: string) {
  await consumeCodes(client, email, [OWNER_CLAIM_PURPOSE]);
  return createEmailCode(client, email, OWNER_CLAIM_PURPOSE);
}

export async function discardOwnerEmailClaim(client: Queryable, email: string) {
  await client.query('delete from public.pending_owner_email_claims where email = $1', [email]);
}

export const CASHIER_EMAIL_CLAIMED_TITLE = 'Email kasir dipakai pemiliknya';

export function cashierEmailClaimedMessage(cashierName: string) {
  return `Pemilik email kasir ${cashierName} mendaftar KaffePOS dengan email itu, jadi login kasir ini berhenti. `
    + 'Buka Pengaturan, Kasir, isi email dan password baru untuk kasir ini, lalu aktifkan lagi.';
}

/**
 * Called after a valid 'owner_claim' code: detaches the email from an unverified cashier login
 * (its credential is removed, its sessions end, the profile and assignment are turned off, and
 * the outlet owner gets a notification) and creates the owner account with the password chosen
 * at sign-up, already verified.
 */
export async function completeOwnerEmailClaim(client: PoolClient, email: string) {
  const pendingResult = await client.query(
    `
      select email, password_hash, display_name
      from public.pending_owner_email_claims
      where email = $1 and expires_at > now()
      limit 1
      for update
    `,
    [email],
  );
  const pending = pendingResult.rows[0] as { password_hash: string; display_name: string } | undefined;
  if (!pending) {
    throw new ApiError(400, 'Pendaftaran untuk email ini sudah kedaluwarsa. Daftar lagi untuk menerima kode baru.');
  }

  const credentialResult = await client.query(
    `
      select c.user_id, c.email_verified_at, p.role, p.display_name
      from public.app_auth_credentials c
      join public.profiles p on p.id = c.user_id
      where c.email = $1
      limit 1
      for update of c
    `,
    [email],
  );
  const credential = credentialResult.rows[0] as {
    user_id: string;
    email_verified_at: string | null;
    role: string | null;
    display_name: string | null;
  } | undefined;

  if (credential) {
    if (credential.email_verified_at || credential.role !== 'cashier') {
      await discardOwnerEmailClaim(client, email);
      throw new ApiError(409, EMAIL_ALREADY_VERIFIED_MESSAGE);
    }

    // Release the unverified cashier login so the email can belong to the owner account.
    await client.query('delete from public.app_auth_credentials where user_id = $1', [credential.user_id]);
    await client.query(
      `update public.profiles set email = null, account_status = 'inactive', updated_at = now() where id = $1 and role = 'cashier'`,
      [credential.user_id],
    );
    const assignments = await client.query(
      `
        update public.cashier_outlet_assignments
        set status = 'inactive', updated_at = now()
        where cashier_id = $1
        returning owner_id, store_id
      `,
      [credential.user_id],
    );
    await revokeUserSessions(client, credential.user_id);

    const cashierName = credential.display_name?.trim() || email;
    const notified = new Set<string>();
    for (const row of assignments.rows as Array<{ owner_id: string | null; store_id: string | null }>) {
      if (!row.owner_id || notified.has(row.owner_id)) continue;
      notified.add(row.owner_id);
      try {
        await client.query('savepoint owner_claim_notify');
        await insertNotification(
          client,
          row.owner_id,
          CASHIER_EMAIL_CLAIMED_TITLE,
          cashierEmailClaimedMessage(cashierName),
          'warning',
          { cashier_id: credential.user_id, reason: 'cashier_email_claimed' },
          row.store_id,
        );
        await client.query('release savepoint owner_claim_notify');
      } catch (error) {
        // The email move must not fail because a notification could not be written.
        await client.query('rollback to savepoint owner_claim_notify');
        log('warn', 'owner_claim.notify_failed', { ownerId: row.owner_id, error: serializeError(error) });
      }
    }
  }

  const userId = randomUUID();
  const displayName = pending.display_name;
  const username = await resolveUniqueUsername(client, displayName);

  await client.query(
    `
      insert into public.profiles (id, username, display_name, email, role, account_status)
      values ($1, $2, $3, $4, 'owner_admin', 'active')
    `,
    [userId, username, displayName, email],
  );
  const storeResult = await client.query(
    `
      insert into public.stores (owner_id, store_name)
      values ($1, $2)
      returning id
    `,
    [userId, `Kedai ${displayName}`],
  );
  await client.query(
    `
      insert into public.app_auth_credentials (user_id, email, password_hash, email_verified_at, updated_at)
      values ($1, $2, $3, now(), now())
    `,
    [userId, email, pending.password_hash],
  );
  await activateSecangkirTrial(client, {
    userId,
    storeId: (storeResult.rows[0]?.id as string | null) ?? null,
  });

  await discardOwnerEmailClaim(client, email);
  await consumeCodes(client, email, ['signup', OWNER_CLAIM_PURPOSE]);

  return { userId, storeName: displayName };
}
