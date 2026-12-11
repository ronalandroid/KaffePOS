import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' },
  registerPlugin: () => ({}),
}));

import { printReceiptBrowser, type PrintData } from '@/utils/thermalPrinter';

const baseData: PrintData = {
  storeName: 'Kedai Demo',
  transaction: {
    id: 'trx-1',
    date: '2026-12-11T08:00:00.000Z',
    cashier: 'Rina',
    method: 'Tunai',
    items: [{ name: 'Kopi Susu', qty: 1, price: 20000, subtotal: 20000 }],
    subtotal: 20000,
    discount: 0,
    tax: 0,
    total: 20000,
    paid: 20000,
    change: 0,
  },
};

describe('browser receipt print', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escapes the store logo URL and position so settings cannot inject markup', async () => {
    let written = '';
    vi.spyOn(window, 'open').mockReturnValue({
      document: { write: (html: string) => { written += html; }, close: () => {} },
    } as unknown as Window);

    await printReceiptBrowser({
      ...baseData,
      logoUrl: 'https://x.test/a.png" onerror="alert(document.cookie)',
      logoPosition: 'center"><script>alert(1)</script>' as NonNullable<PrintData['logoPosition']>,
    });

    expect(written).not.toContain('onerror="alert');
    expect(written).not.toContain('<script>alert(1)</script>');
    expect(written).toContain('<div class="logo center"><img src="https://x.test/a.png&quot; onerror=&quot;alert(document.cookie)"');
  });
});
