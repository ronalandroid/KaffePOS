/**
 * Owner sign-up for an email held by an unverified cashier login.
 *
 * An owner can type any email when creating a cashier. That cashier can log in and work right
 * away, but the login stays email-unverified, so it never blocks the person who really owns the
 * address. Register does not touch the cashier login: it starts an owner sign-up flow (the
 * password and store name are kept on that flow, see emailVerificationFlow.ts) and emails an
 * 'owner_claim' code (its own email wording, bound to the sign-up screen by a flow token). Only
 * confirming that code (proof of the inbox) moves the email from the cashier login to a new
 * owner account, and the outlet owner is told so they can give the cashier another email.
 * A third party who only knows the email cannot knock out a cashier this way.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../core/errors';
import { insertNotification, resolveUniqueUsername } from '../core/helpers';
import { log, serializeError } from '../core/errors';
import { activateSecangkirTrial } from '../core/billing';
import { closeVerificationFlows, startVerificationFlow } from './emailVerificationFlow';
import { revokeUserSessions } from '../core/session';

export const OWNER_CLAIM_PURPOSE = 'owner_claim' as const;

export const EMAIL_ALREADY_VERIFIED_MESSAGE =
  'Email ini sudah terverifikasi di akun KaffePOS lain. Masuk dengan email ini atau pakai menu lupa password.';

/** Starts a separate owner sign-up flow with its own password and a fresh 'owner_claim' code. */
export async function startOwnerEmailClaim(client: PoolClient, payload: {
  email: string;
  passwordHash: string;
  displayName: string;
  referralCode?: string | null;
}) {
  return startVerificationFlow(client, {
    email: payload.email,
    purpose: OWNER_CLAIM_PURPOSE,
    passwordHash: payload.passwordHash,
    displayName: payload.displayName,
    referralCode: payload.referralCode ?? null,
  });
}

export const CASHIER_EMAIL_CLAIMED_TITLE = 'Email kasir dipakai pemiliknya';

export function cashierEmailClaimedMessage(cashierName: string) {
  return `Pemilik email kasir ${cashierName} mendaftar KaffePOS dengan email itu, jadi login kasir ini berhenti. `
    + 'Buka Pengaturan, Kasir, isi email dan password baru untuk kasir ini, lalu aktifkan lagi.';
}

/**
 * Called after a valid 'owner_claim' code: detaches the email from an unverified cashier login
 * (its credential is removed, its sessions end, the profile and assignment are turned off, and
 * the outlet owner gets a notification) and creates the owner account, already verified, with the
 * password and store name stored on the confirmed flow (never another sign-up's).
 */
export async function completeOwnerEmailClaim(client: PoolClient, email: string, flow: {
  password_hash: string | null;
  display_name: string | null;
  referral_code?: string | null;
}) {
  if (!flow.password_hash || !flow.display_name) {
    throw new ApiError(400, 'Pendaftaran untuk email ini sudah kedaluwarsa. Daftar lagi untuk menerima kode baru.');
  }
  const pending = { password_hash: flow.password_hash, display_name: flow.display_name };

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
      await closeVerificationFlows(client, email);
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

  await closeVerificationFlows(client, email);

  return { userId, storeName: displayName, referralCode: flow.referral_code ?? null };
}
