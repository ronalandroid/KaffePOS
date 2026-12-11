import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import {
  VERIFICATION_TOKEN_MISSING_MESSAGE,
  readVerificationFlowToken,
  saveVerificationFlowToken,
} from '@/lib/verificationFlow';

const backendMocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  getProfileMe: vi.fn(),
  logoutRequest: vi.fn(),
  registerRequest: vi.fn(),
  resendVerificationRequest: vi.fn(),
  verifyEmailCodeRequest: vi.fn(),
}));

vi.mock('@/lib/backendApi', async () => {
  const actual = await vi.importActual<typeof import('@/lib/backendApi')>('@/lib/backendApi');
  return { ...actual, ...backendMocks };
});

let lastResult: { error: string | null } | null = null;

function Probe() {
  const auth = useAuth();
  return (
    <div>
      <button type="button" onClick={() => void auth.signUp('Pemilik@Kedai.id', 'PasswordKuat1', 'kedai_pemilik')}>daftar</button>
      <button type="button" onClick={() => void auth.resendVerification('pemilik@kedai.id', 'login')}>kirim ulang</button>
      <button type="button" onClick={() => void auth.verifyEmailCode('pemilik@kedai.id', '123456', 'register').then((r) => { lastResult = r; })}>
        verifikasi
      </button>
    </div>
  );
}

describe('email code flow token', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    lastResult = null;
    backendMocks.getAuthSession.mockRejectedValue(new Error('no session'));
    backendMocks.getProfileMe.mockRejectedValue(new Error('no profile'));
    backendMocks.logoutRequest.mockResolvedValue({ success: true });
  });

  it('sends the token from register back with the code, then forgets it', async () => {
    backendMocks.registerRequest.mockResolvedValue({
      success: true,
      needsVerification: true,
      verificationToken: 'token-dari-daftar-0000',
      verificationExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      message: 'ok',
    });
    backendMocks.verifyEmailCodeRequest.mockResolvedValue({ success: true, message: 'ok' });
    render(<AuthProvider><Probe /></AuthProvider>);

    fireEvent.click(await screen.findByText('daftar'));
    await waitFor(() => expect(readVerificationFlowToken('pemilik@kedai.id')).toBe('token-dari-daftar-0000'));

    fireEvent.click(screen.getByText('verifikasi'));
    await waitFor(() => expect(backendMocks.verifyEmailCodeRequest).toHaveBeenCalledWith({
      email: 'pemilik@kedai.id',
      code: '123456',
      flowToken: 'token-dari-daftar-0000',
      intent: 'register',
    }));
    await waitFor(() => expect(readVerificationFlowToken('pemilik@kedai.id')).toBeNull());
  });

  it('replaces the token when a new code is sent', async () => {
    saveVerificationFlowToken('pemilik@kedai.id', 'token-lama-000000000000');
    backendMocks.resendVerificationRequest.mockResolvedValue({ success: true, verificationToken: 'token-baru-000000000000', message: 'ok' });
    render(<AuthProvider><Probe /></AuthProvider>);

    fireEvent.click(await screen.findByText('kirim ulang'));
    await waitFor(() => expect(readVerificationFlowToken('pemilik@kedai.id')).toBe('token-baru-000000000000'));
  });

  it('asks for the new code with the token of this flow', async () => {
    saveVerificationFlowToken('pemilik@kedai.id', 'token-lama-000000000000');
    backendMocks.resendVerificationRequest.mockResolvedValue({ success: true, verificationToken: 'token-lama-000000000000', message: 'ok' });
    render(<AuthProvider><Probe /></AuthProvider>);

    fireEvent.click(await screen.findByText('kirim ulang'));
    await waitFor(() => expect(backendMocks.resendVerificationRequest).toHaveBeenCalledWith({
      email: 'pemilik@kedai.id',
      intent: 'login',
      flowToken: 'token-lama-000000000000',
    }));
  });

  it('keeps the token for another tab or a reopened browser until the flow expires', () => {
    const inOneHour = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    saveVerificationFlowToken('Pemilik@Kedai.id', 'token-dari-daftar-0000', inOneHour);
    // A new tab or a reopened browser starts with empty sessionStorage.
    sessionStorage.clear();
    expect(readVerificationFlowToken('pemilik@kedai.id')).toBe('token-dari-daftar-0000');
    expect(readVerificationFlowToken('orang-lain@kedai.id')).toBeNull();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      expect(readVerificationFlowToken('pemilik@kedai.id')).toBeNull();
      expect(localStorage.getItem('kaffepos_verification_flow')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for a new code instead of sending a code without a token', async () => {
    saveVerificationFlowToken('orang-lain@kedai.id', 'token-email-lain-000000');
    render(<AuthProvider><Probe /></AuthProvider>);

    fireEvent.click(await screen.findByText('verifikasi'));
    await waitFor(() => expect(lastResult).toEqual({ error: VERIFICATION_TOKEN_MISSING_MESSAGE }));
    expect(backendMocks.verifyEmailCodeRequest).not.toHaveBeenCalled();
    expect(VERIFICATION_TOKEN_MISSING_MESSAGE).not.toMatch(/[!—]/);
  });
});
