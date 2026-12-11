import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppDependencies } from '../src/app.js';
import type { SpotifyClient } from '../src/spotify/client.js';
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
});
