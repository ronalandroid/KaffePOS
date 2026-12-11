import { describe, expect, it } from 'vitest';
import { envSchema, parseEnvFlag } from './env';

describe('lenient env on/off flags', () => {
  it.each(['true', 'TRUE', ' True ', '1', 'yes', 'YES', 'on', 'On '])('reads %j as on', (value) => {
    expect(parseEnvFlag(value)).toBe('true');
  });

  it.each(['false', 'false ', 'FALSE', '0', 'no', 'off', '', 'enabled', 'tru'])('reads %j as off', (value) => {
    expect(parseEnvFlag(value)).toBe('false');
  });

  it('treats a missing value as off', () => {
    expect(parseEnvFlag(undefined)).toBe('false');
  });

  it('does not stop the backend when POS_QRIS_ENABLED or STAGING_REPAIR_ENABLED is written loosely', () => {
    const parsed = envSchema.parse({ POS_QRIS_ENABLED: '1', STAGING_REPAIR_ENABLED: 'false ' });
    expect(parsed.POS_QRIS_ENABLED).toBe('true');
    expect(parsed.STAGING_REPAIR_ENABLED).toBe('false');

    const upper = envSchema.parse({ POS_QRIS_ENABLED: 'TRUE', STAGING_REPAIR_ENABLED: 'nope' });
    expect(upper.POS_QRIS_ENABLED).toBe('true');
    expect(upper.STAGING_REPAIR_ENABLED).toBe('false');

    const unset = envSchema.parse({});
    expect(unset.POS_QRIS_ENABLED).toBe('false');
    expect(unset.STAGING_REPAIR_ENABLED).toBe('false');
  });
});
