import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import cors from 'cors';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorHandler } from './core/errorHandler';

const indexSource = readFileSync(join(process.cwd(), 'backend/src/index.ts'), 'utf8');
const ORIGIN = 'https://app.kaffepos.test';

describe('body parser and CORS order in index.ts', () => {
  it('mounts cors() before express.json and express.urlencoded', () => {
    const corsAt = indexSource.indexOf('app.use(\n  cors(');
    const jsonAt = indexSource.indexOf('app.use(express.json(');
    const urlencodedAt = indexSource.indexOf('app.use(express.urlencoded(');
    expect(corsAt).toBeGreaterThan(-1);
    expect(jsonAt).toBeGreaterThan(corsAt);
    expect(urlencodedAt).toBeGreaterThan(corsAt);
  });

  it('keeps the origin rule and credentials unchanged', () => {
    expect(indexSource).toContain('isOriginAllowed(origin, allowedOrigins)');
    expect(indexSource).toContain('credentials: true');
  });
});

describe('body parser errors with cors mounted first', () => {
  let baseUrl = '';
  let close: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    const app = express();
    app.use(cors({ origin: (_origin, callback) => callback(null, true), credentials: true }));
    app.use(express.json({ limit: '1mb' }));
    app.post('/api/echo', (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => close());

  it('returns 413 with Access-Control-Allow-Origin for a body over the limit', async () => {
    const response = await fetch(`${baseUrl}/api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ data: 'x'.repeat(1_100_000) }),
    });
    expect(response.status).toBe(413);
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('returns 400 with Access-Control-Allow-Origin for malformed JSON', async () => {
    const response = await fetch(`${baseUrl}/api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: '{not json',
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });
});
