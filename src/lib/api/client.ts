/**
 * Transport core for the KaffePOS backend API: base-URL resolution, the
 * authenticated fetch wrapper, and error shaping. Endpoint catalogs live in
 * src/lib/backendApi.ts and src/lib/api/* and build on this module only.
 */
import { Capacitor } from '@capacitor/core';
import { getStoredAccessToken } from '@/lib/authSession';
import { normalizeUserFacingError } from '@/lib/errorMessages';
import { resolveRuntimeApiBaseUrl } from '@/lib/releaseConfig';

const EXPLICIT_API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/$/, '');

export type RequestInitWithJson = RequestInit & {
  auth?: boolean;
  body?: BodyInit | null;
  json?: Record<string, unknown> | null;
};

export type ApiListResponse<T> = { items: T[] };
export type ApiRecord = Record<string, unknown>;

export class ApiError extends Error {
  status: number;
  /** Machine-readable code from the backend error body, for example PLAN_LIMIT_REACHED. */
  code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

// Error codes whose backend message is written for the user and must reach them as-is,
// even on a status (such as 403) that is otherwise replaced with a generic message.
const USER_FACING_ERROR_CODES = new Set(['PLAN_LIMIT_REACHED']);

export function resolveApiBaseUrl() {
  return resolveRuntimeApiBaseUrl({
    explicitApiBaseUrl: EXPLICIT_API_BASE_URL,
    hostname: typeof window === 'undefined' ? null : window.location.hostname,
    isNativePlatform: Capacitor.isNativePlatform(),
  });
}

export function buildApiUrl(path: string) {
  const apiBaseUrl = resolveApiBaseUrl();
  if (!apiBaseUrl) return path;
  return `${apiBaseUrl}${path}`;
}

async function getAccessToken() {
  return getStoredAccessToken();
}

export async function readErrorMessage(response: Response) {
  return (await readErrorDetails(response)).message;
}

export async function readErrorDetails(response: Response): Promise<{ message: string; code: string | null }> {
  try {
    // Accept both the flat `{ message }` shape and the structured `{ error: { code, message } }`
    // shape so the reader is robust to either backend error-handler format.
    const data = await readJsonResponse<{ message?: string; code?: string; error?: { message?: string; code?: string }; errors?: Array<{ message?: string }> }>(response);
    const rawMessage = data.message || data.error?.message || data.errors?.[0]?.message || `Request gagal (${response.status})`;
    const code = data.error?.code || data.code || null;
    if (code && USER_FACING_ERROR_CODES.has(code) && rawMessage.trim()) {
      return { message: rawMessage.trim(), code };
    }
    return {
      message: normalizeUserFacingError({ message: rawMessage, status: response.status }),
      code,
    };
  } catch {
    return {
      message: normalizeUserFacingError({ message: `Request gagal (${response.status})`, status: response.status }),
      code: null,
    };
  }
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const contentLength = response.headers.get('content-length');
  if (response.status === 204 || contentLength === '0') {
    return undefined as T;
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

export async function apiFetch<T>(path: string, init: RequestInitWithJson = {}): Promise<T> {
  const { auth = true, json = null, ...requestInit } = init;
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');

  if (json) {
    headers.set('Content-Type', 'application/json');
  }

  if (auth) {
    const token = await getAccessToken();
    if (!token) {
      throw new ApiError('Sesi login tidak ditemukan.', 401);
    }
    headers.set('Authorization', `Bearer ${token}`);
  }

  const body = json ? JSON.stringify(json) : (requestInit.body ?? null);

  let response: Response;
  try {
    response = await fetch(buildApiUrl(path), {
      ...requestInit,
      headers,
      body,
    });
  } catch (error) {
    throw new ApiError(normalizeUserFacingError(error, 'Tidak bisa terhubung ke server. Pastikan internet aktif atau coba lagi beberapa saat.'), 0);
  }

  if (!response.ok) {
    const { message, code } = await readErrorDetails(response);
    throw new ApiError(message, response.status, code);
  }

  return readJsonResponse<T>(response);
}

