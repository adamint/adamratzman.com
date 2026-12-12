import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppDependencies } from '../src/app.js';
import type { SpotifyClient } from '../src/spotify/client.js';
import type { SharedCache, SharedCacheEntry } from '../src/sharedCache.js';
import { createFakeSpotifyClient } from './helpers.js';

const browserUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15';

describe('API protection', () => {
  const apps: Array<ReturnType<typeof buildApp>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(app => app.close()));
  });

  function createApp(protection: AppDependencies['protection'] = {}) {
    const spotify = createFakeSpotifyClient();
    spotify.getAvailableGenreSeeds.mockResolvedValue(
      { body: { genres: ['indie'] } } as Awaited<ReturnType<SpotifyClient['getAvailableGenreSeeds']>>,
    );
    const app = buildApp({
      spotifyFactory: vi.fn(async () => {
        await Promise.resolve();
        return spotify;
      }),
      protection,
    });
    apps.push(app);
    return { app, spotify };
  }

  function getGenres(app: ReturnType<typeof buildApp>, userAgent = browserUserAgent) {
    return app.inject({
      method: 'GET',
      url: '/api/spotify/getAvailableGenreSeeds',
      headers: { 'user-agent': userAgent },
    });
  }

  it('refuses crawler user agents before calling Spotify', async () => {
    const { app, spotify } = createApp();

    const response = await getGenres(
      app,
      'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) (Applebot/0.1; +http://www.apple.com/go/applebot)',
    );

    expect(response.statusCode).toBe(403);
    expect(spotify.getAvailableGenreSeeds).not.toHaveBeenCalled();
  });

  it('serves repeated GETs from the cache', async () => {
    const { app, spotify } = createApp();

    const first = await getGenres(app);
    const second = await getGenres(app);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.json()).toEqual(first.json());
    expect(spotify.getAvailableGenreSeeds).toHaveBeenCalledTimes(1);
  });

  it('rate limits each IP once it spends its budget', async () => {
    const { app } = createApp({ perIpLimit: 2 });

    const statuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      statuses.push((await getGenres(app)).statusCode);
    }

    expect(statuses).toEqual([200, 200, 429]);
  });

  it('counts per-IP budgets by the trusted client IP header', async () => {
    const { app } = createApp({ perIpLimit: 1, clientIpHeader: 'cf-connecting-ip' });
    const fromVisitor = (ip: string) => app.inject({
      method: 'GET',
      url: '/api/spotify/getAvailableGenreSeeds',
      headers: { 'user-agent': browserUserAgent, 'cf-connecting-ip': ip },
    });

    const statuses = [
      (await fromVisitor('203.0.113.1')).statusCode,
      (await fromVisitor('203.0.113.2')).statusCode,
      (await fromVisitor('203.0.113.1')).statusCode,
    ];

    expect(statuses).toEqual([200, 200, 429]);
  });

  it('answers CORS preflight only for allowed origins', async () => {
    const { app } = createApp({ allowedOrigins: ['https://adamratzman.com'] });

    const allowed = await app.inject({
      method: 'OPTIONS',
      url: '/api/spotify/searchTracks',
      headers: { origin: 'https://adamratzman.com', 'access-control-request-method': 'POST' },
    });
    const denied = await app.inject({
      method: 'OPTIONS',
      url: '/api/spotify/searchTracks',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });

    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://adamratzman.com');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  function createMemorySharedCache(now: () => number) {
    const entries = new Map<string, SharedCacheEntry>();
    const sharedCache: SharedCache = {
      get: async key => Promise.resolve(entries.get(key)),
      set: async (key, entry) => {
        entries.set(key, { ...entry, storedAt: now() });
        return Promise.resolve();
      },
    };
    return { entries, sharedCache };
  }

  it('serves from the shared cache after a cold start', async () => {
    const { sharedCache } = createMemorySharedCache(Date.now);
    const warm = createApp({ sharedCache });
    expect((await getGenres(warm.app)).statusCode).toBe(200);
    await new Promise(resolve => setImmediate(resolve));

    const cold = createApp({ sharedCache });
    const response = await getGenres(cold.app);

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-cache']).toBe('HIT');
    expect(cold.spotify.getAvailableGenreSeeds).not.toHaveBeenCalled();
  });

  it('serves stale entries, then 503s, once the upstream budget is spent', async () => {
    let now = 0;
    const { sharedCache } = createMemorySharedCache(() => now);
    const { app, spotify } = createApp({
      sharedCache,
      sharedCacheTtlMs: 1_000,
      cacheTtlMs: 1_000,
      upstreamPerMinute: 1,
      now: () => now,
    });

    expect((await getGenres(app)).statusCode).toBe(200);
    await new Promise(resolve => setImmediate(resolve));
    now = 5_000;
    const stale = await getGenres(app);
    const uncached = await app.inject({
      method: 'GET',
      url: '/api/spotify/genres',
      headers: { 'user-agent': browserUserAgent },
    });

    expect(stale.statusCode).toBe(200);
    expect(stale.headers['x-cache']).toBe('STALE');
    expect(uncached.statusCode).toBe(503);
    expect(uncached.headers['retry-after']).toBeDefined();
    expect(spotify.getAvailableGenreSeeds).toHaveBeenCalledTimes(1);
  });
});
