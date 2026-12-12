import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

describe('CORS', () => {
  const apps: Array<ReturnType<typeof buildApp>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(app => app.close()));
  });

  it('answers preflight and GETs with CORS headers only for allowed origins', async () => {
    const app = buildApp({ allowedOrigins: ['https://adamratzman.com'] });
    apps.push(app);

    const preflight = (origin: string) => app.inject({
      method: 'OPTIONS',
      url: '/api/komoot/activity-stats-by-week',
      headers: { origin, 'access-control-request-method': 'GET' },
    });
    const allowed = await preflight('https://adamratzman.com');
    const denied = await preflight('https://evil.example');
    const get = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'https://adamratzman.com' },
    });

    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://adamratzman.com');
    expect(allowed.headers['access-control-allow-methods']).toBe('GET');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    expect(get.headers['access-control-allow-origin']).toBe('https://adamratzman.com');
  });
});
