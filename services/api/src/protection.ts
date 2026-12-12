import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorResponse } from './errors.js';
import { createBlobSharedCache, type SharedCache, type SharedCacheEntry } from './sharedCache.js';

// The Spotify explorer used to be crawled at millions of requests a month, much of it
// from a scraper with browser user agents spread over thousands of IPs, so user agent
// and per-IP limits alone barely touch it. The layers here, in order:
//
// 1. Known crawlers and HTTP libraries are refused outright.
// 2. Each IP and the replica as a whole get a request budget.
// 3. Successful GETs are cached in memory, then in Blob Storage for days, so the same
//    URL never reaches Spotify twice in a week no matter how many IPs ask for it.
// 4. Requests that would reach Spotify spend a hard per-minute and per-day budget. Once
//    it's gone, cached entries are served however old they are, and everything else
//    gets a 503 until the budget refills.

export type ProtectionOptions = {
  allowedOrigins: string[];
  // Header holding the real client IP, set when the only way in is a proxy that
  // overwrites it (Cloudflare's cf-connecting-ip, with api ingress limited to
  // Cloudflare's ranges). Otherwise every visitor behind one edge shares a bucket.
  clientIpHeader: string | undefined;
  perIpLimit: number;
  globalLimit: number;
  windowMs: number;
  cacheTtlMs: number;
  cacheMaxEntries: number;
  sharedCache: SharedCache | undefined;
  sharedCacheTtlMs: number;
  upstreamPerMinute: number;
  upstreamPerDay: number;
  now: () => number;
};

type CacheEntry = {
  expiresAt: number;
  contentType: string;
  payload: string;
};

const blockedUserAgentPattern =
  /bot\b|bot\/|crawl|spider|slurp|scrap|headless|python-requests|python-urllib|aiohttp|httpx|go-http-client|okhttp|java\/|libwww|wget|curl\/|node-fetch|axios\/|undici|phantomjs|facebookexternalhit|bytespider|petalbot|reflection/iu;

const spotifyPrefix = '/api/spotify/';
const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;

export function readProtectionOptions(environment = process.env): ProtectionOptions {
  const sharedCacheUrl = environment.SPOTIFY_CACHE_BLOB_URL?.trim();
  const clientIpHeader = environment.CLIENT_IP_HEADER?.trim().toLowerCase();
  return {
    allowedOrigins: (environment.CORS_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map(origin => origin.trim().replace(/\/+$/u, ''))
      .filter(Boolean),
    clientIpHeader: clientIpHeader && clientIpHeader !== 'none' ? clientIpHeader : undefined,
    perIpLimit: 120,
    globalLimit: 1200,
    windowMs: minuteMs,
    cacheTtlMs: 10 * minuteMs,
    cacheMaxEntries: 500,
    sharedCache: sharedCacheUrl ? createBlobSharedCache(sharedCacheUrl) : undefined,
    sharedCacheTtlMs: 7 * dayMs,
    upstreamPerMinute: 60,
    upstreamPerDay: 3000,
    now: Date.now,
  };
}

export function registerProtection(app: FastifyInstance, options: ProtectionOptions) {
  const allowedOrigins = new Set(options.allowedOrigins);
  const cache = new Map<string, CacheEntry>();
  let windowStart = options.now();
  let globalCount = 0;
  const perIpCounts = new Map<string, number>();
  const upstream = {
    minuteStart: options.now(),
    minuteCount: 0,
    dayStart: options.now(),
    dayCount: 0,
  };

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
      return secondsUntil(windowStart + options.windowMs, now);
    }

    return undefined;
  }

  function takeUpstreamSlot() {
    const now = options.now();
    if (now - upstream.minuteStart >= minuteMs) {
      upstream.minuteStart = now;
      upstream.minuteCount = 0;
    }
    if (now - upstream.dayStart >= dayMs) {
      upstream.dayStart = now;
      upstream.dayCount = 0;
    }

    if (upstream.dayCount >= options.upstreamPerDay) {
      return secondsUntil(upstream.dayStart + dayMs, now);
    }
    if (upstream.minuteCount >= options.upstreamPerMinute) {
      return secondsUntil(upstream.minuteStart + minuteMs, now);
    }

    upstream.minuteCount += 1;
    upstream.dayCount += 1;
    return undefined;
  }

  function remember(url: string, entry: Omit<CacheEntry, 'expiresAt'>, expiresAt: number) {
    cache.delete(url);
    cache.set(url, { ...entry, expiresAt });
    while (cache.size > options.cacheMaxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  function sendCached(reply: FastifyReply, entry: Omit<CacheEntry, 'expiresAt'>, source: string) {
    reply.header('content-type', entry.contentType);
    reply.header('cache-control', cacheControl(options));
    reply.header('x-cache', source);
    return reply.code(200).send(entry.payload);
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

    const forwardedIp = options.clientIpHeader ? request.headers[options.clientIpHeader] : undefined;
    const clientIp = typeof forwardedIp === 'string' && forwardedIp.trim() ? forwardedIp.trim() : request.ip;
    const retryAfterSeconds = takeRateLimitSlot(clientIp);
    if (retryAfterSeconds !== undefined) {
      reply.header('retry-after', String(retryAfterSeconds));
      return reply.code(429).send(errorResponse('too_many_requests', 'Too many requests.'));
    }

    let stale: SharedCacheEntry | undefined;
    if (request.method === 'GET') {
      const now = options.now();
      const cached = cache.get(request.url);
      if (cached !== undefined && cached.expiresAt > now) {
        return sendCached(reply, cached, 'HIT');
      }

      const shared = await options.sharedCache?.get(request.url);
      if (shared !== undefined) {
        if (shared.storedAt + options.sharedCacheTtlMs > now) {
          remember(request.url, shared, now + options.cacheTtlMs);
          return sendCached(reply, shared, 'HIT');
        }
        stale = shared;
      }
    }

    const upstreamRetryAfter = takeUpstreamSlot();
    if (upstreamRetryAfter === undefined) {
      return;
    }

    if (stale !== undefined) {
      return sendCached(reply, stale, 'STALE');
    }

    request.log.warn('Spotify upstream budget exhausted');
    reply.header('retry-after', String(upstreamRetryAfter));
    return reply.code(503).send(errorResponse('busy', 'The Spotify explorer is busy. Try again later.'));
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (
      request.method !== 'GET'
      || !request.url.startsWith(spotifyPrefix)
      || reply.statusCode !== 200
      || reply.getHeader('x-cache') !== undefined
      || typeof payload !== 'string'
    ) {
      return payload;
    }

    const entry = {
      contentType: String(reply.getHeader('content-type') ?? 'application/json; charset=utf-8'),
      payload,
    };
    reply.header('cache-control', cacheControl(options));
    remember(request.url, entry, options.now() + options.cacheTtlMs);
    void options.sharedCache?.set(request.url, entry);
    return payload;
  });
}

function secondsUntil(time: number, now: number) {
  return Math.max(1, Math.ceil((time - now) / 1000));
}

function cacheControl(options: ProtectionOptions) {
  return `public, max-age=${Math.floor(options.cacheTtlMs / 1000)}`;
}
