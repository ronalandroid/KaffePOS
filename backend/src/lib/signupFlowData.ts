/**
 * Sign-up data of the confirmed verification flow.
 *
 * Register creates the profile, store, trial and referral of an email only on its first sign-up;
 * a later sign-up for the same (still unverified) email only starts its own flow. Whoever signed
 * up first may not be the owner of the inbox, so when a sign-up flow is confirmed the account is
 * reset to that flow's data: name, username, store name, trial start and referral. Nothing an
 * earlier, unconfirmed sign-up chose survives on the confirmed account.
 *
 * An unverified owner login cannot log in, so nothing else was built on that account yet.
 */
import type { PoolClient } from 'pg';
import { resolveUniqueUsername } from '../core/helpers';
import { restartSecangkirTrial } from '../core/billing';
import type { VerificationFlow } from './emailVerificationFlow';

export async function applySignupFlowData(client: PoolClient, userId: string, flow: VerificationFlow) {
  const displayName = flow.display_name?.trim();
  if (!flow.password_hash || !displayName) {
    // A flow started from the login screen carries no sign-up data; the login stays as it is.
    return { applied: false as const, referralCode: null };
  }

  const username = await resolveUniqueUsername(client, displayName, userId);
  await client.query(
    `
      update public.profiles
      set username = $2,
          display_name = $3,
          updated_at = now()
      where id = $1
    `,
    [userId, username, displayName],
  );

  const stores = await client.query(
    `
      update public.stores
      set store_name = $2,
          updated_at = now()
      where owner_id = $1
      returning id
    `,
    [userId, `Kedai ${displayName}`],
  );

  await restartSecangkirTrial(client, {
    userId,
    storeId: (stores.rows[0]?.id as string | null) ?? null,
    startedAt: new Date(flow.created_at).toISOString(),
  });

  // The referral of an earlier sign-up is removed; the confirmed flow's referral code (if any)
  // is recorded after the transaction commits (handleReferralRegistration).
  await client.query(
    `
      delete from public.referral_registrations
      where referred_user_id = $1
        and first_payment_at is null
    `,
    [userId],
  );

  return { applied: true as const, referralCode: flow.referral_code ?? null };
}
