/**
 * The backend binds each email code to the flow that requested it: register and resend return a
 * verificationToken, and confirming the code (or asking for a new one) needs that token back.
 *
 * It is kept in localStorage for this email only, until the flow expires on the server
 * (verificationExpiresAt), so the code screen restored after a reload, in another tab, or after
 * the browser was reopened can still confirm. It never leaves this browser, and it is removed as
 * soon as the code is confirmed or the code screen is cancelled.
 */
const STORAGE_KEY = 'kaffepos_verification_flow';
/** Used when the server does not say when the flow ends (matches the server's flow lifetime). */
const DEFAULT_FLOW_TTL_MS = 24 * 60 * 60 * 1000;

export const VERIFICATION_TOKEN_MISSING_MESSAGE =
  'Kode untuk layar ini belum ada. Tekan Kirim Ulang, lalu masukkan kode terbaru dari email.';

function normalize(email: string) {
  return email.trim().toLowerCase();
}

function removeStored() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    // Older builds kept the token for this tab only.
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function saveVerificationFlowToken(
  email: string,
  token: string | null | undefined,
  expiresAt?: string | null,
) {
  try {
    if (!token) {
      removeStored();
      return;
    }
    const parsedExpiry = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + DEFAULT_FLOW_TTL_MS;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ email: normalize(email), token, expiresAt: expiresAtMs }));
  } catch {
    // Storage can be unavailable (private mode); the screen then asks for a new code.
  }
}

export function readVerificationFlowToken(email: string): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { email?: unknown; token?: unknown; expiresAt?: unknown };
    if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= Date.now()) {
      removeStored();
      return null;
    }
    if (parsed.email !== normalize(email) || typeof parsed.token !== 'string') return null;
    return parsed.token;
  } catch {
    return null;
  }
}

export function clearVerificationFlowToken() {
  removeStored();
}
