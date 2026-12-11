import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('/metrics documentation matches the route', () => {
  const route = read('backend/src/routes/metrics.ts');
  const apiDoc = read('docs/architecture/API.md');

  it('the route still requires an admin session', () => {
    expect(route).toContain("router.get('/metrics', authenticate, requireAdmin, metricsHandler)");
  });

  it('API.md no longer lists /metrics as unauthenticated and shows how to scrape it', () => {
    const row = apiDoc.split('\n').find((line) => line.startsWith('| `/metrics`'));
    expect(row).toBeDefined();
    expect(row).not.toMatch(/\|\s*No\s*\|/);
    expect(row).toContain('Admin + MFA');
    expect(apiDoc).toContain('Authorization: Bearer');
    expect(apiDoc).toContain('credentials_file');
  });

  it('MONITORING.md curl examples send a bearer token', () => {
    const monitoring = read('docs/MONITORING.md');
    expect(monitoring).not.toMatch(/curl http:\/\/localhost:8787\/metrics/);
    expect(monitoring).toContain('Authorization: Bearer $KAFFE_ADMIN_TOKEN');
  });
});
