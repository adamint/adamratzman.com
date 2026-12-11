// The production site is served from Azure Static Web Apps, which can't proxy to the
// `api` container on the free tier, so builds bake in the API origin. Dev leaves it
// unset and relies on the Vite proxy for same-origin `/api` requests.
export function apiUrl(path: string, baseUrl = readApiBaseUrl()) {
  if (!path.startsWith('/api/') || !baseUrl) {
    return path;
  }

  return `${baseUrl.replace(/\/+$/u, '')}${path}`;
}

function readApiBaseUrl() {
  const env = import.meta.env as { VITE_API_BASE_URL?: string };
  return env.VITE_API_BASE_URL;
}
