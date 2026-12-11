import { afterEach, describe, expect, it } from 'vitest';
import { routeLabel, UNMATCHED_ROUTE_LABEL } from '../middleware/apm';
import { monitoring } from './monitoring';

afterEach(() => monitoring.clear());

describe('metric label cardinality', () => {
  it('labels unmatched requests with one fixed value instead of the raw path', () => {
    expect(routeLabel({ route: undefined, baseUrl: '' })).toBe(UNMATCHED_ROUTE_LABEL);
    expect(routeLabel({ route: { path: '/api/stores/:id' }, baseUrl: '' })).toBe('/api/stores/:id');
  });

  it('caps the number of distinct series and folds the rest into one overflow series', () => {
    for (let index = 0; index < 5_000; index += 1) {
      monitoring.observe('api.latency_ms', 1, { method: 'GET', route: `/probe-${index}` });
      monitoring.increment('api.errors.total', 1, { path: `/probe-${index}` });
    }
    const snapshot = monitoring.snapshot();
    expect(snapshot.timings.length).toBeLessThanOrEqual(1_001);
    expect(snapshot.counters.length).toBeLessThanOrEqual(1_001);
    const overflow = snapshot.counters.find((counter) => counter.labels?.overflow === true);
    expect(overflow?.count).toBe(4_000);
  });

  it('keeps recording into series that already exist after the cap is reached', () => {
    monitoring.increment('known', 1, { route: 'a' });
    for (let index = 0; index < 2_000; index += 1) monitoring.increment('noise', 1, { route: `r${index}` });
    monitoring.increment('known', 1, { route: 'a' });
    const known = monitoring.snapshot().counters.find((counter) => counter.name === 'known');
    expect(known?.count).toBe(2);
  });
});
