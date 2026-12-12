import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
import { setInAppNavigation } from '../src/api/spotifyVisitorGate';

// The first render of a lazy route under a full parallel run sometimes takes just over
// the 1s default for findBy/waitFor (seen on main too). Stay under vitest's 5s test
// timeout so a real failure still reports the query error.
configure({ asyncUtilTimeout: 4000 });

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
