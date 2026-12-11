/**
 * Centralized error handler with standardized error responses.
 * 
 * This module provides an enhanced error handler that returns structured
 * error responses with specific error codes while maintaining backward
 * compatibility with existing error handling.
 */
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { ApiError, log, serializeError, getSafeApiErrorMessage } from './errors';
import { KitchenStatusError } from '../lib/kitchenStatus';
import { redactUrlSecrets } from '../lib/redactUrl';
import { UNIQUE_CONFLICT_MESSAGE, isUniqueViolation } from '../lib/idempotentInsert';
import { captureBackendException } from './errorTracking';
import {
  createErrorResponse,
  formatZodErrors,
  getErrorCodeFromStatus,
  type ApiErrorCode,
} from '../lib/apiResponse';

/**
 * Enhanced ApiError class with error code support
 */
export class ApiErrorWithCode extends ApiError {
  code: ApiErrorCode;

  constructor(status: number, message: string, code?: ApiErrorCode) {
    super(status, message);
    this.code = code ?? getErrorCodeFromStatus(status);
  }
}

/**
 * body-parser (express.json / express.urlencoded) rejects malformed or oversized bodies with a
 * plain Error carrying `type` and a 4xx `status`. These are client mistakes, not server faults.
 */
function getBodyParserError(error: unknown): { status: number; message: string } | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { type?: unknown; status?: unknown; statusCode?: unknown };
  const status = Number(candidate.status ?? candidate.statusCode);
  if (typeof candidate.type !== 'string' || !Number.isInteger(status) || status < 400 || status >= 500) {
    return null;
  }
  if (candidate.type === 'entity.too.large') {
    return {
      status: 413,
      message: 'Data yang kamu kirim terlalu besar. Kirim sebagian dulu, lalu coba lagi.',
    };
  }
  if (candidate.type === 'entity.parse.failed') {
    return { status: 400, message: 'Format data tidak terbaca. Muat ulang halaman, lalu coba lagi.' };
  }
  return { status, message: 'Permintaan tidak bisa diproses. Muat ulang halaman, lalu coba lagi.' };
}

/**
 * Global error handler middleware with standardized error responses
 */
export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction) {
  // Handle Zod validation errors
  if (error instanceof z.ZodError) {
    log('warn', 'request.validation_error', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      issues: error.issues,
    });

    const response = createErrorResponse(
      'VALIDATION_ERROR',
      error.issues[0]?.message ?? 'Payload tidak valid.',
      formatZodErrors(error.issues as any),
    );

    res.status(400).json(response);
    return;
  }

  // Handle ApiErrorWithCode (new enhanced error class)
  if (error instanceof ApiErrorWithCode) {
    const clientMessage = getSafeApiErrorMessage(error);
    log('warn', 'request.api_error_with_code', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      statusCode: error.status,
      errorCode: error.code,
      message: error.message,
    });

    const response = createErrorResponse(error.code, clientMessage);
    res.status(error.status).json(response);
    return;
  }

  // Handle legacy ApiError (backward compatibility)
  if (error instanceof ApiError) {
    const clientMessage = getSafeApiErrorMessage(error);
    const errorCode = getErrorCodeFromStatus(error.status);

    log('warn', 'request.api_error', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      statusCode: error.status,
      errorCode,
      message: error.message,
    });

    const response = createErrorResponse(errorCode, clientMessage);
    res.status(error.status).json(response);
    return;
  }

  // Handle KitchenStatusError
  if (error instanceof KitchenStatusError) {
    const errorCode = getErrorCodeFromStatus(error.status);
    log('warn', 'request.kitchen_status_error', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      statusCode: error.status,
      errorCode,
      message: error.message,
    });

    const response = createErrorResponse(errorCode, error.message);
    res.status(error.status).json(response);
    return;
  }

  // Handle CORS errors
  if (error instanceof Error && error.message.includes('is not allowed')) {
    log('warn', 'request.cors_rejected', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      message: error.message,
    });

    const response = createErrorResponse('FORBIDDEN', 'Origin tidak diizinkan.');
    res.status(403).json(response);
    return;
  }

  const bodyParserError = getBodyParserError(error);
  if (bodyParserError) {
    log('warn', 'request.body_rejected', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      status: bodyParserError.status,
      type: (error as { type: string }).type,
    });

    res.status(bodyParserError.status).json(createErrorResponse('BAD_REQUEST', bodyParserError.message));
    return;
  }

  // A unique constraint the route did not resolve itself (insert routes return an identical
  // replay as success). The data clashes with a stored row; retrying will not change that,
  // so answer 409 instead of a 500 that offline sync would retry forever.
  if (isUniqueViolation(error)) {
    log('warn', 'request.unique_violation', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: redactUrlSecrets(req.originalUrl),
      constraint: (error as { constraint?: unknown }).constraint ?? null,
    });

    res.status(409).json(createErrorResponse('CONFLICT', UNIQUE_CONFLICT_MESSAGE));
    return;
  }

  // Handle unhandled errors
  log('error', 'request.unhandled_error', {
    requestId: req.requestId ?? null,
    method: req.method,
    path: redactUrlSecrets(req.originalUrl),
    error: serializeError(error),
  });

  captureBackendException(error, {
    source: 'global_error_handler',
    method: req.method,
    path: redactUrlSecrets(req.originalUrl),
    statusCode: 500,
    metadata: {
      requestId: req.requestId ?? null,
      userId: req.authUser?.id ?? null,
    },
  });

  const response = createErrorResponse(
    'INTERNAL_SERVER_ERROR',
    'Terjadi gangguan pada server. Coba lagi beberapa saat.',
  );

  res.status(500).json(response);
}

/**
 * Helper to throw common API errors with proper error codes
 */
export const throwApiError = {
  unauthorized: (message = 'Sesi tidak valid atau sudah kedaluwarsa.') => {
    throw new ApiErrorWithCode(401, message, 'UNAUTHORIZED');
  },
  forbidden: (message = 'Akses tidak diizinkan.') => {
    throw new ApiErrorWithCode(403, message, 'FORBIDDEN');
  },
  notFound: (message = 'Data tidak ditemukan.') => {
    throw new ApiErrorWithCode(404, message, 'NOT_FOUND');
  },
  conflict: (message = 'Data sudah ada atau konflik.') => {
    throw new ApiErrorWithCode(409, message, 'CONFLICT');
  },
  rateLimited: (message = 'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.') => {
    throw new ApiErrorWithCode(429, message, 'RATE_LIMITED');
  },
  paymentError: (message = 'Terjadi kesalahan pada pembayaran.') => {
    throw new ApiErrorWithCode(400, message, 'PAYMENT_ERROR');
  },
  webhookSignatureInvalid: (message = 'Signature webhook tidak valid.') => {
    throw new ApiErrorWithCode(401, message, 'WEBHOOK_SIGNATURE_INVALID');
  },
  featureDisabled: (message = 'Fitur ini sedang tidak tersedia.') => {
    throw new ApiErrorWithCode(403, message, 'FEATURE_DISABLED');
  },
  badRequest: (message = 'Permintaan tidak valid.') => {
    throw new ApiErrorWithCode(400, message, 'BAD_REQUEST');
  },
};
