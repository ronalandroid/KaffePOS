import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LandingPage from '@/pages/LandingPage';
import { SAFE_CONTENT } from '@/pages/landing/content';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  auth: { isAuthenticated: true },
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mocks.navigate };
});

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mocks.auth,
}));

describe('Landing Android app button', () => {
  beforeEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('no longer ships the stale debug APK in public/', () => {
    expect(existsSync(resolve(process.cwd(), 'public/downloads/kaffepos-latest.apk'))).toBe(false);
  });

  it.each([true, false])('tells the user the Android app is not available yet (logged in: %s)', (loggedIn) => {
    mocks.auth.isAuthenticated = loggedIn;
    const appendSpy = vi.spyOn(document.body, 'appendChild');
    render(
      <MemoryRouter initialEntries={['/welcome']}>
        <LandingPage />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /Aplikasi Android/i }));

    expect(screen.getByRole('heading', { name: 'Aplikasi Android belum tersedia' })).toBeInTheDocument();
    const appendedApkLinks = appendSpy.mock.calls.filter(
      ([node]) => node instanceof HTMLAnchorElement && node.href.includes('.apk'),
    );
    expect(appendedApkLinks).toHaveLength(0);
    appendSpy.mockRestore();
  });
});

describe('Landing Android dialog primary button', () => {
  beforeEach(() => {
    mocks.navigate.mockReset();
  });

  it.each([
    [true, 'Buka Dashboard', '/'],
    [false, 'Mulai Trial 14 Hari', '/register'],
  ])('logged in: %s shows "%s" and goes to %s', (loggedIn, label, target) => {
    mocks.auth.isAuthenticated = loggedIn;
    render(
      <MemoryRouter initialEntries={['/welcome']}>
        <LandingPage />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /Aplikasi Android/i }));
    const dialog = screen.getByRole('heading', { name: 'Aplikasi Android belum tersedia' }).closest('[aria-labelledby]') as HTMLElement;
    const primary = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === label);
    expect(primary).toBeDefined();
    fireEvent.click(primary!);

    expect(mocks.navigate).toHaveBeenCalledWith(target);
    expect(mocks.navigate).not.toHaveBeenCalledWith(loggedIn ? '/register' : '/');
  });
});

describe('Landing privacy summary', () => {
  it('describes how outlet data is separated without the retired InsForge RLS claim', () => {
    const text = SAFE_CONTENT.PRIVACY.points.map((point) => `${point.title} ${point.detail}`).join(' ');
    expect(text).not.toMatch(/InsForge|Row-Level Security|RLS/);
    expect(text).toMatch(/pemilik outlet itu dan kasir yang ditugaskan/);
  });
});
