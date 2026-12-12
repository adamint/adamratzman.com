// Aspire TypeScript AppHost
// For more information, see: https://aspire.dev

import { createBuilder, ProbeType } from './.aspire/modules/aspire.mjs';

const builder = await createBuilder();
const isPublishMode = await builder.executionContext().isPublishMode();

const spotifyClientId = await builder.addParameter(
  'spotify-client-id',
  {
    value: process.env.VITE_SPOTIFY_CLIENT_ID
      ?? process.env.SPOTIFY_CLIENT_ID,
  },
);
const spotifyClientSecret = await builder.addParameter(
  'spotify-client-secret',
  {
    secret: true,
    value: process.env.SPOTIFY_CLIENT_SECRET,
  },
);
const komootEmail = await builder.addParameter(
  'komoot-email',
  {
    secret: true,
    value: process.env.KOMOOT_EMAIL,
  },
);
const komootPassword = await builder.addParameter(
  'komoot-password',
  {
    secret: true,
    value: process.env.KOMOOT_PASSWORD,
  },
);

// Replaces the standalone Kotlin App Service at adamratzmancombackend.azurewebsites.net.
// Deployed with no external ingress: only `api` talks to it, over the Container Apps
// environment's internal network.
const activity = await builder.addProject(
  'activity',
  'services/activity/AdamRatzman.Activity/AdamRatzman.Activity.csproj',
);
await activity.withEnvironment('Activity__KomootEmail', komootEmail);
await activity.withEnvironment('Activity__KomootPassword', komootPassword);

// Startup watches /ready, which only returns 200 once the first Komoot crawl has produced
// a snapshot, so Container Apps holds traffic off the revision for the whole ~50s cold
// start. There is deliberately no readiness probe: IsReady is a monotonic latch, so a
// readiness probe on /ready could never fail once startup passed, and Aspire rejects two
// probes sharing a path anyway. Liveness watches /health, which is process-alive only -
// pointing liveness at /ready would kill the container mid-crawl and it would never boot.
await activity.withHttpProbe(ProbeType.Startup, {
  path: '/ready',
  initialDelaySeconds: 5,
  periodSeconds: 5,
  timeoutSeconds: 5,
  failureThreshold: 60,
});
await activity.withHttpProbe(ProbeType.Liveness, {
  path: '/health',
  initialDelaySeconds: 10,
  periodSeconds: 30,
  timeoutSeconds: 5,
  failureThreshold: 5,
});

// Deliberately no `api.waitFor(activity)`. It has no effect on the Container Apps
// rollout (which is why the cutover is two deploys), and in run mode it would block
// the whole site's API on a ~50s Komoot crawl - and fail outright for anyone without
// Komoot credentials. A cold `activity` just 503s the /activity route instead.
const api = await builder.addJavaScriptApp(
  'api',
  '.',
  { runScriptName: 'dev:api' },
);
await api.withBuildScript('build:api');
await api.withHttpEndpoint({ env: 'PORT', name: 'http' });
await api.withHttpHealthCheck({ path: '/api/health' });
await api.withEnvironment('HOST', '0.0.0.0');
await api.withEnvironment('SPOTIFY_CLIENT_ID', spotifyClientId);
await api.withEnvironment('SPOTIFY_CLIENT_SECRET', spotifyClientSecret);
// Points at the in-cluster activity service rather than an external hostname, so the
// upstream is now part of the app model instead of an environment variable someone has
// to remember to set. Resolves to https://activity.internal.${environment-domain}.
await api.withEnvironment('BACKEND_SITE_ORIGIN', activity.getEndpoint('http'));
await api.publishAsPackageScript({ scriptName: 'start:api' });
if (isPublishMode) {
  // The site itself is on Azure Static Web Apps (free tier), which can't proxy `/api`
  // to a container, so the browser calls this app's own hostname directly. CORS limits
  // which sites can use it, and services/api/src/protection.ts handles crawlers, rate
  // limits, and caching now that it's internet-facing.
  const corsAllowedOrigins = await builder.addParameter(
    'cors-allowed-origins',
    {
      value: process.env.CORS_ALLOWED_ORIGINS
        ?? 'https://adamratzman.com,https://www.adamratzman.com',
    },
  );
  await api.withEnvironment('CORS_ALLOWED_ORIGINS', corsAllowedOrigins);
  // `cf-connecting-ip` once api is behind Cloudflare and its ingress only accepts
  // Cloudflare's ranges (deploy/deploy.sh does both), so per-IP limits see real visitors.
  const clientIpHeader = await builder.addParameter(
    'client-ip-header',
    { value: process.env.CLIENT_IP_HEADER ?? 'none' },
  );
  await api.withEnvironment('CLIENT_IP_HEADER', clientIpHeader);
  // Container SAS URL for the Blob Storage response cache that survives scale-to-zero.
  // deploy/deploy.sh creates the storage account and mints the SAS on every deploy.
  const spotifyCacheBlobUrl = await builder.addParameter(
    'spotify-cache-blob-url',
    {
      secret: true,
      value: process.env.SPOTIFY_CACHE_BLOB_URL,
    },
  );
  await api.withEnvironment('SPOTIFY_CACHE_BLOB_URL', spotifyCacheBlobUrl);
  await api.withExternalHttpEndpoints();

  await api.publishAsDockerFile(async (container) => {
    await container
      .withBuildArg('TARGET', 'api-runtime')
      .withEntrypoint('node')
      .withArgs(['--enable-source-maps', 'dist/server.js']);
  });

  // Scale to zero when nobody's using it. The 13.5 TypeScript surface only exposes
  // minReplicas, so the replica ceiling is set with `az containerapp update
  // --max-replicas` after each deploy (see README).
  await api.publishAsAzureContainerApp(async (_infrastructure, containerApp) => {
    await containerApp.configureScale({ minReplicas: 0 });
  });
}

// The site is only an Aspire resource in run mode. In production it's a static build
// on Azure Static Web Apps, deployed outside the AppHost because Aspire has no Static
// Web Apps publisher (see README). The Vite dev server proxies `/api` to `api`.
if (!isPublishMode) {
  const web = await builder.addViteApp(
    'web',
    '.',
    { runScriptName: 'dev:web' },
  );
  web.withEnvironment('API_HTTP', api.getEndpoint('http'));
  web.withEnvironment('BROWSER', 'none');
  web.withEnvironment('VITE_SPOTIFY_CLIENT_ID', spotifyClientId);
  web.withExternalHttpEndpoints();
  web.waitFor(api);
}

if (isPublishMode) {
  const appInsights = await builder.addAzureApplicationInsights('appinsights');
  const existingAppInsightsName = process.env.AZURE_APPLICATION_INSIGHTS_NAME;
  if (existingAppInsightsName) {
    await appInsights.publishAsExisting(
      existingAppInsightsName,
      { resourceGroup: process.env.Azure__ResourceGroup },
    );
  }
  await api.withReference(appInsights);
  await activity.withReference(appInsights);

  const containerApps = await builder.addAzureContainerAppEnvironment('aca');
  await containerApps.withDashboard({ enable: false });

  const existingRegistryName = process.env.AZURE_CONTAINER_REGISTRY_NAME;
  if (existingRegistryName) {
    const registry = await builder.addAzureContainerRegistry('registry');
    await registry.publishAsExisting(
      existingRegistryName,
      { resourceGroup: process.env.Azure__ResourceGroup },
    );
    await containerApps.withAzureContainerRegistry(registry);
  }
}

await builder.build().run();
