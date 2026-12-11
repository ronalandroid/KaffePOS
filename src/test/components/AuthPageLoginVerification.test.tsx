import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AuthPage from '@/components/auth/AuthPage';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  auth: {
    isAuthenticated: false,
    signIn: vi.fn(),
    signUp: vi.fn(),
    resetPassword: vi.fn(),
    updatePassword: vi.fn(),
    resendVerification: vi.fn(),
    verifyEmailCode: vi.fn(),
  },
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mocks.navigate };
});

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mocks.auth,
}));

describe('AuthPage unverified login', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.values(mocks.auth).forEach((value) => {
      if (typeof value === 'function' && 'mockReset' in value) (value as ReturnType<typeof vi.fn>).mockReset();
    });
    mocks.navigate.mockReset();
  });

  it('lets an unverified owner confirm the email code from the login form, then signs in', async () => {
    mocks.auth.signIn
      .mockResolvedValueOnce({ error: 'email_not_confirmed' })
      .mockResolvedValueOnce({ error: null });
    mocks.auth.resendVerification.mockResolvedValue({ error: null });
    mocks.auth.verifyEmailCode.mockResolvedValue({ error: null });

    render(
      <MemoryRouter initialEntries={['/login']}>
        <AuthPage />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByLabelText(/Email atau No. HP/i), { target: { value: 'pemilik@kedai.id' } });
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: 'password-pemilik-1' } });
    fireEvent.click(screen.getByRole('button', { name: /^Masuk$/i }));

    fireEvent.click(await screen.findByRole('button', { name: /Kirim Ulang OTP/i }));
    await waitFor(() => expect(mocks.auth.resendVerification).toHaveBeenCalledWith('pemilik@kedai.id', 'login'));

    const otp = await screen.findByLabelText(/Kode verifikasi OTP 6 digit/i);
    fireEvent.change(otp, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /Verifikasi Akun/i }));
    await waitFor(() => expect(mocks.auth.verifyEmailCode).toHaveBeenCalledWith('pemilik@kedai.id', '123456', 'login'));
    await waitFor(() => expect(mocks.auth.signIn).toHaveBeenLastCalledWith('pemilik@kedai.id', 'password-pemilik-1'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
  });
});
