/**
 * Frontend mirror of backend/src/lib/storeLogo.ts. The settings form only sends a logo value
 * the backend accepts, so typing a link does not trigger a refused save on every keystroke.
 */
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_LOGO_URL_LENGTH = 2048;

export const LOGO_URL_HINT =
  'Alamat logo harus diawali http:// atau https://, misalnya https://tokoku.com/logo.png. Logo ini belum disimpan.';

/** Same rule as the backend: an http(s) link with a host and no spaces, quotes or markup. */
export function isAllowedLogoHttpUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_LOGO_URL_LENGTH || /[\s"'<>`\\]/.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Stricter, for saving while the owner is still typing: the host also needs a dot (or is
 * localhost), so "https://tokoku" is not saved halfway through "https://tokoku.com".
 */
export function isCompleteLogoHttpUrl(value: string) {
  if (!isAllowedLogoHttpUrl(value)) return false;
  const host = new URL(value.trim()).hostname;
  return host === 'localhost' || (host.includes('.') && !host.endsWith('.'));
}

export function isAllowedLogoDataUrl(value: string) {
  return IMAGE_DATA_URL_RE.test(value.trim());
}

/** True for a value PATCH /api/stores accepts in logo_url ('' clears the logo). */
export function isSavableLogoUrl(value: unknown) {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  return value.trim() === '' || isAllowedLogoDataUrl(value) || isAllowedLogoHttpUrl(value);
}

/** True for a value PATCH /api/stores accepts in logo_base64 (only an uploaded image). */
export function isSavableLogoBase64(value: unknown) {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  return value.trim() === '' || isAllowedLogoDataUrl(value);
}
