/**
 * The cleanup migration has to clear exactly what lib/storeLogo.ts refuses today. There is no
 * Postgres in the test run, so the migration's patterns are checked against the same values the
 * runtime check uses (Postgres ARE and JS agree on these simple classes).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAllowedLogoDataUrl, isAllowedLogoHttpUrl } from './storeLogo';

const sql = readFileSync(resolve(process.cwd(), 'backend/migrations/20261213_0301_clean_invalid_store_logos.sql'), 'utf8');
const code = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');

const DATA_RE = /\^data:image\/\(png\|jpe\?g\|webp\|gif\);base64,\[A-Za-z0-9\+\/\]\+=\{0,2\}\$/;

// JS equivalents of the migration's patterns (POSIX [:space:] -> \s, '' -> ').
const sqlDataUrl = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const sqlHttpStart = /^https?:\/\/[^/?#\s]+/i;
const sqlForbidden = /[\s"'<>`\\]/;
const keptBySql = (value: string) => {
  const v = value.trim();
  return v === '' || sqlDataUrl.test(v) || (v.length <= 2048 && sqlHttpStart.test(v) && !sqlForbidden.test(v));
};

describe('20261213_0301 store logo cleanup', () => {
  it('only nulls logo columns, never deletes rows, and is safe to re-run', () => {
    expect(code).not.toMatch(/\b(delete from|drop table|drop column|truncate|insert into)\b/i);
    expect(code).toContain('set logo_url = null');
    expect(code).toContain('set logo_base64 = null');
    expect(code.match(DATA_RE)).not.toBeNull();
    expect(code).toContain("btrim(logo_url) ~* '^https?://[^/?#[:space:]]+'");
    expect(code).toContain(`btrim(logo_url) !~ '[[:space:]"''<>\`\\\\]'`);
    expect(sql).not.toContain('—');
  });

  it('keeps what the app accepts and clears what it refuses', () => {
    const kept = ['https://cdn.kedai.id/logo.png', 'http://kedai.id/a.jpg?v=2', 'data:image/png;base64,iVBORw0KGgo=', ''];
    const cleared = [
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      '"><img src=x onerror=alert(1)>',
      'https://kedai.id/"onerror="x',
      'https://kedai.id/<script>',
      'ftp://kedai.id/logo.png',
      'https://kedai.id/a b.png',
      'https://',
      `https://kedai.id/${'a'.repeat(2050)}`,
    ];
    for (const value of kept) {
      expect(keptBySql(value), value).toBe(true);
      if (value) expect(isAllowedLogoHttpUrl(value) || isAllowedLogoDataUrl(value), value).toBe(true);
    }
    for (const value of cleared) {
      expect(keptBySql(value), value).toBe(false);
      expect(isAllowedLogoHttpUrl(value) || isAllowedLogoDataUrl(value), value).toBe(false);
    }
  });
});
