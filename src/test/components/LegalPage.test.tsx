import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import LegalPage from '@/pages/LegalPage';
import { SUPPORT_EMAIL } from '@/lib/support';

function renderLegal(kind: 'terms' | 'privacy') {
  return render(
    <MemoryRouter>
      <LegalPage kind={kind} />
    </MemoryRouter>
  );
}

describe('LegalPage', () => {
  it('states the refund, renewal, cancellation and governing law rules in the terms', () => {
    renderLegal('terms');

    expect(screen.getByRole('heading', { name: /Perpanjangan dan berhenti berlangganan/i })).toBeInTheDocument();
    expect(screen.getByText(/tidak menarik pembayaran secara otomatis/i)).toBeInTheDocument();
    expect(screen.getByText(/akun kembali ke paket Secangkir/i)).toBeInTheDocument();
    expect(screen.getByText(/sisa masa aktifnya tidak ditambahkan/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Pengembalian dana/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Hukum yang berlaku/i })).toBeInTheDocument();
    expect(screen.getByText(/tunduk pada hukum Republik Indonesia/i)).toBeInTheDocument();
    expect(screen.queryByText(/kebijakan komersial yang berlaku/i)).not.toBeInTheDocument();
  });

  it('names every third-party processor that receives data in the privacy policy', () => {
    renderLegal('privacy');

    for (const processor of [/^Mayar memproses/, /^Resend mengirim/, /^Sentry mencatat/, /^Cloudflare berada/, /VPS sewaan dari Contabo/]) {
      expect(screen.getByText(processor)).toBeInTheDocument();
    }
    expect(screen.getByText(/di luar Indonesia/i)).toBeInTheDocument();
    expect(screen.queryByText(/APK Android\./)).not.toBeInTheDocument();
  });

  it('shows the operator contact email and no invented identity while LEGAL_OPERATOR is empty', () => {
    renderLegal('terms');

    expect(screen.getByRole('heading', { name: /Pengelola layanan/i })).toBeInTheDocument();
    expect(screen.getByText(`Untuk urusan hukum, tagihan, dan privasi, hubungi ${SUPPORT_EMAIL}.`)).toBeInTheDocument();
    expect(screen.queryByText(/dikelola oleh/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/NIB/)).not.toBeInTheDocument();
  });

  it('follows the copy rules: no em dash or exclamation marks', () => {
    for (const kind of ['terms', 'privacy'] as const) {
      const { container, unmount } = renderLegal(kind);
      expect(container.textContent).not.toMatch(/[—!]/);
      unmount();
    }
  });
});
