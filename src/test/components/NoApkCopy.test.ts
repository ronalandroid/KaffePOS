import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { authPreviewCards } from '@/components/auth/authContent';
import { FEATURES } from '@/pages/landing/content';

// The Android app is not available yet (see the landing dialog "Aplikasi Android belum tersedia"),
// so visible copy must not promise a downloadable APK.
const FILES = [
  'src/components/auth/AuthPreviewPanels.tsx',
  'src/components/auth/authContent.ts',
  'src/components/subscription/PricingPage.tsx',
  'src/pages/PlanConfirmation.tsx',
  'src/pages/landing/content.ts',
];

describe('copy about the Android app', () => {
  it.each(FILES)('%s does not mention an APK', (file) => {
    const source = readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(source).not.toMatch(/\bAPK\b/);
  });

  it('auth preview cards describe browser access', () => {
    expect(authPreviewCards.map((card) => card.label)).not.toContain('Web & APK');
  });

  it('printer bullets no longer depend on an Android APK', () => {
    const bullets = FEATURES.flatMap((feature) => feature.bullets ?? []);
    expect(bullets.join(' ')).not.toMatch(/APK/);
  });
});
