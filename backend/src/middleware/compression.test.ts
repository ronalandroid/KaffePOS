import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { compression } from './compression';

let server: http.Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

async function start(app: express.Express) {
  server = app.listen(0);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function get(port: number, path: string) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ port, path, headers: { 'accept-encoding': 'gzip' } }, resolve).on('error', reject);
  });
}

describe('compression middleware', () => {
  it('streams Server-Sent Events immediately even when gzip is accepted', async () => {
    const app = express();
    app.use(compression);
    app.get('/events', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.flushHeaders();
      res.write('data: hello\n\n');
      // Never ends, like the kitchen stream.
    });
    const port = await start(app);

    const response = await get(port, '/events');
    expect(response.headers['content-encoding']).toBeUndefined();
    const [first] = (await once(response, 'data')) as [Buffer];
    expect(first.toString()).toBe('data: hello\n\n');
    response.destroy();
  });

  it('still gzips large JSON responses', async () => {
    const app = express();
    app.use(compression);
    const payload = { items: Array.from({ length: 200 }, (_, index) => ({ index, name: 'Kopi susu' })) };
    app.get('/json', (_req, res) => {
      res.json(payload);
    });
    const port = await start(app);

    const response = await get(port, '/json');
    expect(response.headers['content-encoding']).toBe('gzip');
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    expect(JSON.parse(gunzipSync(Buffer.concat(chunks)).toString())).toEqual(payload);
  });
});
