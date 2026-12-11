import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/pages/AdminPanel.tsx'), 'utf8');

describe('AdminPanel billing tools', () => {
  it('does not send admins to test POS QRIS, which is off for launch', () => {
    expect(source).not.toMatch(/pilih QRIS/i);
    expect(source).not.toContain('tab=pos');
    expect(source).toContain('QRIS di kasir tidak aktif saat peluncuran');
  });

  it('only the Perpanjang action asks the server to extend from the current expiry', () => {
    const renew = source.slice(source.indexOf('const handleRenew'), source.indexOf('const handleCancel'));
    expect(renew).toMatch(/'Perpanjangan dari panel admin',\s*true,/);
    const activate = source.slice(source.indexOf('const handleActivate'), source.indexOf('const handleRenew'));
    expect(activate).not.toMatch(/,\s*true,\s*\)/);
    expect(source).toContain('extendFromCurrentExpiry = false');
  });
});
