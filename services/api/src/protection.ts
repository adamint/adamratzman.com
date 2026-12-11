import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorResponse } from './errors.js';

// The Spotify explorer used to be crawled at millions of requests a month, most of it
// from bots that ignore robots.txt. These guards keep that traffic from reaching
// Spotify or scaling the container out: known crawlers are refused outright, each IP
// and the replica as a whole get a request budget, and successful GETs are served
// from memory for a few minutes.

export type ProtectionOptions = {
  allowedOrigins: string[];
  perIpLimit: number;
  globalLimit: number;
  windowMs: number;
  cacheTtlMs: number;
  cacheMaxEntries: number;
  now: () => number;
};

const blockedUserAgentPattern =
  /bot\b|bot\/|crawl|spider|slurp|scrap|headless|python-requests|python-urllib|aiohttp|httpx|go-http-client|okhttp|java\/|libwww|wget|curl\/|node-fetch|axios\/|undici|phantomjs|facebookexternalhit|bytespider|petalbot|reflection/iu;

const spotifyPrefix = '/api/spotify/';

type CacheEntry = {
  expiresAt: number;
  contentType: string;
  payload: string;
};

export function readProtectionOptions(environment = process.env): ProtectionOptions {
  return {
    allowedOrigins: (environment.CORS_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map(origin => origin.trim().replace(/\/+$/u, ''))
      .filter(Boolean),
    perIpLimit: 120,
    globalLimit: 1200,
    windowMs: 60_000,
    cacheTtlMs: 10 * 60_000,
    cacheMaxEntries: 500,
    now: Date.now,
  };
}

export function registerProtection(app: FastifyInstance, options: ProtectionOptions) {
  const allowedOrigins = new Set(options.allowedOrigins);
  const cache = new Map<string, CacheEntry>();
  let windowStart = options.now();
  let globalCount = 0;
  const perIpCounts = new Map<string, number>();

  function takeRateLimitSlot(ip: string) {
    const now = options.now();
    if (now - windowStart >= options.windowMs) {
      windowStart = now;
      globalCount = 0;
      perIpCounts.clear();
    }

    const ipCount = (perIpCounts.get(ip) ?? 0) + 1;
    perIpCounts.set(ip, ipCount);
    globalCount += 1;

    if (ipCount > options.perIpLimit || globalCount > options.globalLimit) {
      return Math.max(1, Math.ceil((windowStart + options.windowMs - now) / 1000));
    }

    return undefined;
  }

  function applyCors(request: FastifyRequest, reply: FastifyReply) {
    const origin = request.headers.origin;
    reply.header('vary', 'Origin');
    if (origin !== undefined && allowedOrigins.has(origin)) {
      reply.header('access-control-allow-origin', origin);
      return true;
    }

    return false;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) {
      return;
    }

    const originAllowed = applyCors(request, reply);

    if (request.method === 'OPTIONS') {
      if (originAllowed) {
        reply.header('access-control-allow-methods', 'GET, POST');
        reply.header('access-control-allow-headers', 'accept, content-type');
        reply.header('access-control-max-age', '86400');
      }

      return reply.code(204).send();
    }

    if (!request.url.startsWith(spotifyPrefix)) {
      return;
    }

    const userAgent = request.headers['user-agent'] ?? '';
    if (userAgent === '' || blockedUserAgentPattern.test(userAgent)) {
      return reply.code(403).send(errorResponse('forbidden', 'The request is not allowed.'));
    }

    const retryAfterSeconds = takeRateLimitSlot(request.ip);
    if (retryAfterSeconds !== undefined) {
      reply.header('retry-after', String(retryAfterSeconds));
      return reply.code(429).send(errorResponse('too_many_requests', 'Too many requests.'));
    }

    if (request.method !== 'GET') {
      return;
    }

    const cached = cache.get(request.url);
    if (cached === undefined) {
      return;
    }

    if (cached.expiresAt <= options.now()) {
      cache.delete(request.url);
      return;
    }

    reply.header('content-type', cached.contentType);
    reply.header('cache-control', cacheControl(options));
    reply.header('x-cache', 'HIT');
    return reply.code(200).send(cached.payload);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (
      request.method !== 'GET'
      || !request.url.startsWith(spotifyPrefix)
      || reply.statusCode !== 200
      || reply.getHeader('x-cache') === 'HIT'
      || typeof payload !== 'string'
    ) {
      return payload;
    }

    reply.header('cache-control', cacheControl(options));
    cache.delete(request.url);
    cache.set(request.url, {
      expiresAt: options.now() + options.cacheTtlMs,
      contentType: String(reply.getHeader('content-type') ?? 'application/json; charset=utf-8'),
      payload,
    });

    while (cache.size > options.cacheMaxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }

    return payload;
  });
}

function cacheControl(options: ProtectionOptions) {
  return `public, max-age=${Math.floor(options.cacheTtlMs / 1000)}`;
}
