import type { FastifyInstance } from 'fastify';

// The site is on Static Web Apps and calls api's own hostname, so only its origins get
// CORS headers.
export function readAllowedOrigins(environment = process.env) {
  return (environment.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/u, ''))
    .filter(Boolean);
}

export function registerCors(app: FastifyInstance, origins: string[]) {
  const allowedOrigins = new Set(origins);

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) {
      return;
    }

    const origin = request.headers.origin;
    reply.header('vary', 'Origin');
    const originAllowed = origin !== undefined && allowedOrigins.has(origin);
    if (originAllowed) {
      reply.header('access-control-allow-origin', origin);
    }

    if (request.method === 'OPTIONS') {
      if (originAllowed) {
        reply.header('access-control-allow-methods', 'GET');
        reply.header('access-control-allow-headers', 'accept');
        reply.header('access-control-max-age', '86400');
      }

      return reply.code(204).send();
    }
  });
}
