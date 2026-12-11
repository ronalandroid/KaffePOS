import { describe, expect, it } from 'vitest';
import { assertStagingSmokeAccount, isStagingRepairEnabled } from './staging';

describe('staging smoke-data repair gate', () => {
  it('is off in production even when the flag and profile are set', () => {
    expect(isStagingRepairEnabled({ NODE_ENV: 'production', STAGING_PROFILE: 'payment', STAGING_REPAIR_ENABLED: 'true' })).toBe(false);
  });

  it('is off on staging unless STAGING_REPAIR_ENABLED is explicitly true', () => {
    expect(isStagingRepairEnabled({ NODE_ENV: 'staging', STAGING_PROFILE: 'payment', STAGING_REPAIR_ENABLED: 'false' })).toBe(false);
    expect(isStagingRepairEnabled({ NODE_ENV: 'staging', STAGING_PROFILE: 'minimal', STAGING_REPAIR_ENABLED: 'false' })).toBe(false);
  });

  it('is off in development and test', () => {
    expect(isStagingRepairEnabled({ NODE_ENV: 'development', STAGING_PROFILE: 'minimal', STAGING_REPAIR_ENABLED: 'true' })).toBe(false);
    expect(isStagingRepairEnabled({ NODE_ENV: 'test', STAGING_PROFILE: 'minimal', STAGING_REPAIR_ENABLED: 'true' })).toBe(false);
  });

  it('is on only for a staging smoke profile with the flag set', () => {
    expect(isStagingRepairEnabled({ NODE_ENV: 'staging', STAGING_PROFILE: 'minimal', STAGING_REPAIR_ENABLED: 'true' })).toBe(true);
    expect(isStagingRepairEnabled({ NODE_ENV: 'staging', STAGING_PROFILE: 'full', STAGING_REPAIR_ENABLED: 'true' })).toBe(false);
  });

  it('defaults to off with the process env used by tests', () => {
    expect(isStagingRepairEnabled()).toBe(false);
  });
});

describe('assertStagingSmokeAccount', () => {
  it('allows a new email or an account the repair endpoint created', () => {
    expect(() => assertStagingSmokeAccount(undefined, 'Staging Smoke Owner')).not.toThrow();
    expect(() => assertStagingSmokeAccount({ display_name: 'Staging Smoke Owner' }, 'Staging Smoke Owner')).not.toThrow();
  });

  it('refuses to reset the password of a real merchant account', () => {
    expect(() => assertStagingSmokeAccount({ display_name: 'Kedai Kopi Senja' }, 'Staging Smoke Owner'))
      .toThrow(expect.objectContaining({ status: 409 }));
  });
});
