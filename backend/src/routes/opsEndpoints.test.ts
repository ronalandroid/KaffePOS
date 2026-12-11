import { once } from 'node:events';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../core';
import { errorHandler } from '../core/errorHandler';
import healthRouter from './health';
import metricsRouter from './metrics';

let server: http.Server | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

async function startApp() {
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.use(healthRouter);
  app.use(metricsRouter);
  app.post('/echo', (req, res) => {
    res.json(req.body);
  });
  app.use(errorHandler);
  server = app.listen(0);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('operational endpoints', () => {
  it.each(['/metrics', '/health/services', '/api/architecture/topology'])(
    'rejects anonymous GET %s',
    async (path) => {
      const base = await startApp();
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).not.toContain('app_auth_credentials');
      expect(body).not.toContain('api.latency_ms');
    },
  );

  it('keeps /health/db public but never returns the database error', async () => {
    const failure = Object.assign(new Error('password authentication failed for user "kaffepos_admin"'), {
      code: '28P01',
    });
    vi.spyOn(pool, 'query').mockRejectedValue(failure as never);
    const base = await startApp();

    const response = await fetch(`${base}/health/db`);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(typeof body.latencyMs).toBe('number');
    expect(JSON.stringify(body)).not.toContain('kaffepos_admin');
    expect(body.error).toBeUndefined();
  });
});

describe('request body errors', () => {
  it('answers malformed JSON with 400 instead of a server error', async () => {
    const base = await startApp();
    const response = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"email":',
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(body.error.message).not.toContain('gangguan pada server');
  });

  it('answers an oversized body with 413 and tells the user what to do', async () => {
    const base = await startApp();
    const response = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(4_096) }),
    });
    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body.error.message).toContain('terlalu besar');
  });
});
