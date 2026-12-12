import { createHash } from 'node:crypto';

// A response cache that outlives the replica. `api` scales to zero, so an in-memory
// cache starts empty on every cold start; this one sits in Blob Storage and is reached
// through a container SAS URL with plain REST calls, which keeps the SDK out of the image.

export type SharedCacheEntry = {
  contentType: string;
  payload: string;
  storedAt: number;
};

export type SharedCache = {
  get(key: string): Promise<SharedCacheEntry | undefined>;
  set(key: string, entry: Omit<SharedCacheEntry, 'storedAt'>): Promise<void>;
};

const requestTimeoutMs = 2_000;

export function createBlobSharedCache(containerSasUrl: string, fetchImpl: typeof fetch = fetch): SharedCache {
  const container = new URL(containerSasUrl);
  const basePath = container.pathname.replace(/\/+$/u, '');

  function blobUrl(key: string) {
    const name = createHash('sha256').update(key).digest('hex');
    return `${container.origin}${basePath}/${name}${container.search}`;
  }

  return {
    async get(key) {
      try {
        const response = await fetchImpl(blobUrl(key), { signal: AbortSignal.timeout(requestTimeoutMs) });
        if (!response.ok) {
          return undefined;
        }

        const storedAt = Date.parse(response.headers.get('last-modified') ?? '');
        return {
          contentType: response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          payload: await response.text(),
          storedAt: Number.isNaN(storedAt) ? 0 : storedAt,
        };
      } catch {
        return undefined;
      }
    },
    async set(key, entry) {
      try {
        await fetchImpl(blobUrl(key), {
          method: 'PUT',
          headers: { 'content-type': entry.contentType, 'x-ms-blob-type': 'BlockBlob' },
          body: entry.payload,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch {
        // A failed write only costs a future cache miss.
      }
    },
  };
}
