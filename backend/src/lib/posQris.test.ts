import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from '../core/env';
import { ApiError } from '../core/errors';
import { POS_QRIS_DISABLED_MESSAGE, isPosQrisEnabled, requirePosQrisEnabled } from './posQris';

describe('POS QRIS flag', () => {
  const original = env.POS_QRIS_ENABLED;
  afterEach(() => {
    env.POS_QRIS_ENABLED = original;
  });

  it('is off by default', () => {
    expect(isPosQrisEnabled({})).toBe(false);
    expect(isPosQrisEnabled({ POS_QRIS_ENABLED: 'false' })).toBe(false);
    expect(isPosQrisEnabled({ POS_QRIS_ENABLED: 'true' })).toBe(true);
  });

  it('rejects POS QRIS creation with a 409 the cashier can read when the flag is off', () => {
    env.POS_QRIS_ENABLED = 'false';
    const next = vi.fn();
    requirePosQrisEnabled({} as never, {} as never, next);
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(409);
    expect(error.message).toBe(POS_QRIS_DISABLED_MESSAGE);
  });

  it('lets the request through when the flag is on', () => {
    env.POS_QRIS_ENABLED = 'true';
    const next = vi.fn();
    requirePosQrisEnabled({} as never, {} as never, next);
    expect(next).toHaveBeenCalledWith();
  });
});

describe('POS QRIS routes', () => {
  it('blocks create-transaction and create before the payment service runs', async () => {
    vi.resetModules();
    const createTransaction = vi.fn();
    vi.doMock('../core', async () => ({
      ...(await vi.importActual<object>('../core')),
      requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
      paymentCreateRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
    }));
    vi.doMock('../services/PaymentService', () => ({
      PaymentService: { createTransaction, logAttempt: vi.fn(), getOrderStatus: vi.fn() },
      paymentCreateSchema: { parse: (data: unknown) => data },
    }));
    const { default: router } = await import('../routes/payment');
    const { errorHandler } = await import('../core/errorHandler');
    const app = express();
    app.use(express.json());
    app.use(router);
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      for (const path of ['/api/payment/create-transaction', '/api/payment/create']) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ store_id: 'store-1', items: [] }),
        });
        expect(response.status).toBe(409);
        expect(JSON.stringify(await response.json())).toContain(POS_QRIS_DISABLED_MESSAGE);
      }
      expect(createTransaction).not.toHaveBeenCalled();
    } finally {
      server.close();
      vi.doUnmock('../core');
      vi.doUnmock('../services/PaymentService');
    }
  });
});
