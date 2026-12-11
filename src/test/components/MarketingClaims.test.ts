import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURES } from '@/pages/landing/content';

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');

describe('marketing copy only claims what the web app does', () => {
  it('printer bullets do not promise an automatic Bluetooth reconnect', () => {
    // autoReconnectPrinter() in the web build is a stub that returns false.
    const printer = FEATURES.find((feature) => feature.title === 'Printer thermal');
    const bullets = (printer?.bullets ?? []).join(' ');
    expect(bullets).not.toMatch(/tersambung ulang|reconnect/i);
  });

  it('printer bullets promise no browser print fallback', () => {
    // Receipts are printed from PrintActionSheet (Bluetooth, USB, WhatsApp). Nothing there falls
    // back to browser printing, and usePrinter.print() is never called. The sheet does show a
    // preview of the receipt before any of those actions.
    const printer = FEATURES.find((feature) => feature.title === 'Printer thermal');
    const bullets = printer?.bullets ?? [];
    expect(bullets).toContain('Pratinjau struk di layar sebelum dibagikan');
    expect(bullets.join(' ')).not.toMatch(/lewat browser|printer Bluetooth gagal|cetak cadangan|fallback/i);

    const sheet = read('src/components/pos/PrintActionSheet.tsx');
    expect(sheet).toContain('aria-label="Preview struk"');
    expect(sheet).not.toMatch(/printReceiptBrowser|smartPrint|window\.print/);
  });

  it('auth preview shows no uptime or sync percentage', () => {
    const panels = read('src/components/auth/AuthPreviewPanels.tsx');
    expect(panels).not.toMatch(/\d+(\.\d+)?%/);
    expect(panels).not.toContain('Sync status');
  });

  it('register copy does not claim a customer count', () => {
    const auth = read('src/components/auth/AuthPage.tsx');
    expect(auth).not.toMatch(/ratusan|ribuan|puluhan/i);
  });
});
