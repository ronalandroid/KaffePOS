/**
 * Store logo fields end up in receipts, the POS and printed HTML. Only accept what the app
 * actually produces: an http(s) link typed by the owner, or an uploaded PNG/JPG/WEBP/GIF image
 * stored as a base64 data URL. Anything else (javascript:, other data: types, text with quotes
 * or markup) is refused before it is saved, for every store.
 */
import { ApiError } from '../core/errors';

export const STORE_LOGO_INVALID_MESSAGE =
  'Alamat logo harus diawali http:// atau https://. Periksa alamat logo lalu simpan lagi.';

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_LOGO_URL_LENGTH = 2048;

export function isAllowedLogoHttpUrl(value: string) {
  if (value.length > MAX_LOGO_URL_LENGTH || /[\s"'<>`\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function isAllowedLogoDataUrl(value: string) {
  return IMAGE_DATA_URL_RE.test(value);
}

function normalizeLogoValue(value: unknown, allowHttp: boolean) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'string') throw new ApiError(400, STORE_LOGO_INVALID_MESSAGE);
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (isAllowedLogoDataUrl(trimmed)) return trimmed;
  if (allowHttp && isAllowedLogoHttpUrl(trimmed)) return trimmed;
  throw new ApiError(400, STORE_LOGO_INVALID_MESSAGE);
}

/** Validates logo_url and logo_base64 in a store update payload, in place. */
export function assertValidStoreLogoFields(payload: Record<string, unknown>) {
  if ('logo_url' in payload) payload.logo_url = normalizeLogoValue(payload.logo_url, true);
  if ('logo_base64' in payload) payload.logo_base64 = normalizeLogoValue(payload.logo_base64, false);
  return payload;
}
