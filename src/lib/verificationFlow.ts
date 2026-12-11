/**
 * The backend binds each email code to the screen that requested it: register and resend
 * return a verificationToken, and confirming the code needs that token back. It is kept in
 * sessionStorage (this tab only) so a reload of the code screen still works.
 */
const STORAGE_KEY = 'kaffepos_verification_flow';

export const VERIFICATION_TOKEN_MISSING_MESSAGE =
  'Kode untuk layar ini belum ada. Tekan Kirim Ulang, lalu masukkan kode terbaru dari email.';

function normalize(email: string) {
  return email.trim().toLowerCase();
}

export function saveVerificationFlowToken(email: string, token: string | null | undefined) {
  try {
    if (!token) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ email: normalize(email), token }));
  } catch {
    // Storage can be unavailable (private mode); the screen then asks for a new code.
  }
}

export function readVerificationFlowToken(email: string): string | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { email?: unknown; token?: unknown };
    if (parsed.email !== normalize(email) || typeof parsed.token !== 'string') return null;
    return parsed.token;
  } catch {
    return null;
  }
}

export function clearVerificationFlowToken() {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
