import '@testing-library/jest-dom/vitest';
import { setInAppNavigation } from '../src/api/spotifyVisitorGate';

// Tests render routes directly; the first-load visitor gate has its own test.
setInAppNavigation(true);

HTMLElement.prototype.scrollTo = () => undefined;

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string): MediaQueryList => ({
    addEventListener: () => undefined,
    addListener: () => undefined,
    dispatchEvent: () => false,
    matches: false,
    media: query,
    onchange: null,
    removeEventListener: () => undefined,
    removeListener: () => undefined,
  }),
  writable: true,
});
