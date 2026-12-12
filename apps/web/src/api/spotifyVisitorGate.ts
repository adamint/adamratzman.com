import { replace } from 'react-router-dom';

// Crawlers render each Spotify URL in a fresh page and never click anything, so a
// detail page opened straight from a link waits for one click before it calls the API.
// Navigating inside the app (or confirming once) skips the prompt for the session.

const storageKey = 'spotify-explorer:visitor';
const continuePath = '/projects/spotify/continue';
let navigatedInApp = false;

export function setInAppNavigation(value: boolean) {
  navigatedInApp = value;
}

export function confirmSpotifyVisitor() {
  try {
    sessionStorage.setItem(storageKey, '1');
  } catch {
    // Storage can be unavailable; the prompt just shows again next time.
  }
}

function isConfirmedVisitor() {
  try {
    return sessionStorage.getItem(storageKey) === '1';
  } catch {
    return false;
  }
}

export function requireSpotifyVisitor(request: Request) {
  if (isConfirmedVisitor()) {
    return;
  }

  if (navigatedInApp) {
    confirmSpotifyVisitor();
    return;
  }

  const url = new URL(request.url);
  // React Router replaces are intentionally thrown responses.
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw replace(`${continuePath}?to=${encodeURIComponent(url.pathname + url.search)}`);
}

export function safeSpotifyContinuePath(value: string | null) {
  return value?.startsWith('/projects/spotify/') && !value.startsWith(continuePath)
    ? value
    : '/projects/spotify/categories';
}
