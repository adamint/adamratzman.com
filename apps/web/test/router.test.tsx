import { cleanup, screen } from '@testing-library/react';
import { type ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../src/AppShell';
import {
  RootRouteErrorBoundary,
  RouterLoadingFallback,
  routePaths,
  routes,
} from '../src/router';
import { renderWithRouter } from './render';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('route table', () => {
  it('preserves the exact public path order', () => {
    expect(routePaths).toEqual([
      '/',
      '/academics',
      '/academics/bachelors',
      '/academics/masters',
      '/academics/mba',
      '/contact',
      '/portfolio',
      '/projects',
      '/projects/calculator',
      '/projects/character-counter',
      '/projects/conversion/base-converter',
      '*',
    ]);
  });

  it('wires the exported root route error and loading boundaries', () => {
    expect(routes).toHaveLength(1);

    const [rootRoute] = routes;
    expect(rootRoute?.Component).toBe(AppShell);
    expect(rootRoute?.ErrorBoundary).toBe(RootRouteErrorBoundary);
    expect(rootRoute?.HydrateFallback).toBe(RouterLoadingFallback);
  });
});

describe('memory router integration', () => {
  it('renders a static route inside AppShell', async () => {
    renderWithRouter(routes, {
      initialEntries: ['/projects/character-counter'],
    });

    expect(await screen.findByRole('heading', {
      name: 'Character Counter',
    })).toBeVisible();
    expect(document.querySelector('#main-content')).toBeInTheDocument();
    expect(screen.getByText('Adam Ratzman - © 2021')).toBeVisible();
  });

  it('renders the not-found route inside AppShell', async () => {
    renderWithRouter(routes, { initialEntries: ['/does-not-exist'] });

    expect(await screen.findByRole('heading', {
      name: /that page wasn't found/i,
    })).toBeVisible();
    expect(document.querySelector('#main-content')).toBeInTheDocument();
  });

  it('shows a visible fallback while an initial lazy route loads', async () => {
    let resolvePage: ((module: { Component: ComponentType }) => void) | undefined;
    const lazyPage = new Promise<{ Component: ComponentType }>((resolve) => {
      resolvePage = resolve;
    });

    renderWithRouter([
      {
        path: '/',
        children: [
          {
            index: true,
            lazy: () => lazyPage,
          },
        ],
      },
    ]);

    expect(screen.getByRole('status')).toHaveTextContent('Loading');

    resolvePage?.({ Component: () => <h1>Lazy route loaded</h1> });

    expect(await screen.findByRole('heading', { name: 'Lazy route loaded' })).toBeVisible();
  });

  it('replaces raw router failures with a user-safe root error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    renderWithRouter([
      {
        path: '/',
        Component: AppShell,
        ErrorBoundary: RootRouteErrorBoundary,
        children: [
          {
            path: 'broken',
            loader: () => {
              throw new Error('GET https://internal.example/api failed with status 500');
            },
            Component: () => <div>unreachable</div>,
          },
        ],
      },
    ], {
      initialEntries: ['/broken'],
    });

    expect(await screen.findByRole('heading', {
      name: 'Sorry, this page could not be loaded.',
    })).toBeVisible();
    expect(screen.queryByText(/Unexpected Application Error/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/internal\.example|status 500/i)).not.toBeInTheDocument();
  });
});
