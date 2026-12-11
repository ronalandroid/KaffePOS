import { describe, expect, it } from 'vitest';
import { STORE_LOGO_INVALID_MESSAGE, assertValidStoreLogoFields } from './storeLogo';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('store logo validation', () => {
  it('accepts http(s) links, uploaded images and clearing the logo', () => {
    expect(assertValidStoreLogoFields({ logo_url: ' https://cdn.kedai.id/logo.png ' })).toEqual({ logo_url: 'https://cdn.kedai.id/logo.png' });
    expect(assertValidStoreLogoFields({ logo_url: 'http://kedai.id/logo.jpg' }).logo_url).toBe('http://kedai.id/logo.jpg');
    expect(assertValidStoreLogoFields({ logo_url: PNG, logo_base64: PNG })).toEqual({ logo_url: PNG, logo_base64: PNG });
    expect(assertValidStoreLogoFields({ logo_url: '', logo_base64: null })).toEqual({ logo_url: '', logo_base64: null });
  });

  it('refuses script links, other data types and markup', () => {
    for (const logo_url of [
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'https://kedai.id/logo.png" onerror="alert(1)',
      'ftp://kedai.id/logo.png',
      'logo.png',
    ]) {
      expect(() => assertValidStoreLogoFields({ logo_url }), logo_url).toThrow(STORE_LOGO_INVALID_MESSAGE);
    }
    expect(() => assertValidStoreLogoFields({ logo_base64: 'https://kedai.id/logo.png' })).toThrow(STORE_LOGO_INVALID_MESSAGE);
    expect(() => assertValidStoreLogoFields({ logo_url: 42 })).toThrow(STORE_LOGO_INVALID_MESSAGE);
  });
});
