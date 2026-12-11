import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const backendMocks = vi.hoisted(() => ({
  getAdminSubscriptionOverview: vi.fn(),
  verifyAdminMfa: vi.fn(),
}));

vi.mock('@/lib/backendApi', async () => {
  const actual = await vi.importActual<typeof import('@/lib/backendApi')>('@/lib/backendApi');
  return {
    ...actual,
    getAdminSubscriptionOverview: backendMocks.getAdminSubscriptionOverview,
    verifyAdminMfa: backendMocks.verifyAdminMfa,
  };
});

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'admin-1', email: 'kaffeposapp@gmail.com' } }),
}));

import AdminPanel from '@/pages/AdminPanel';
import { ADMIN_MFA_SESSION_REQUIRED_MESSAGE } from '@/lib/backendApi';

describe('AdminPanel MFA per session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for the MFA code when the session is not verified, then loads the panel', async () => {
    backendMocks.getAdminSubscriptionOverview
      .mockRejectedValueOnce(new Error(ADMIN_MFA_SESSION_REQUIRED_MESSAGE))
      .mockResolvedValue({ profiles: [], subscriptions: [], paymentHistory: [] });
    backendMocks.verifyAdminMfa.mockResolvedValue({ verified: true, usedBackupCode: false });

    render(
      <MemoryRouter>
        <AdminPanel />
      </MemoryRouter>,
    );

    const input = await screen.findByLabelText('Kode MFA');
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verifikasi kode' }));

    await waitFor(() => expect(backendMocks.verifyAdminMfa).toHaveBeenCalledWith('123456'));
    await waitFor(() => expect(screen.queryByLabelText('Kode MFA')).toBeNull());
    expect(backendMocks.getAdminSubscriptionOverview).toHaveBeenCalledTimes(2);
  });
});
