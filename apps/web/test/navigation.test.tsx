import { ChakraProvider } from '@chakra-ui/react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  existsSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { type ComponentType } from 'react';
import { HelmetProvider } from 'react-helmet-async';
import {
  Link,
  Outlet,
} from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Navbar } from '../src/components/nav/Navbar';
import { ChakraRouterLink } from '../src/components/utils/ChakraRouterLink';
import { theme } from '../src/theme';
import { renderWithRouter } from './render';

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function PersistentNavbarLayout() {
  return (
    <ChakraProvider theme={theme}>
      <Navbar />
      <Outlet />
    </ChakraProvider>
  );
}

describe('navigation primitives', () => {
  it('uses React Router navigation for internal Chakra links', async () => {
    const user = userEvent.setup();

    const { router } = renderWithRouter([
      {
        path: '/',
        Component: () => (
          <ChakraProvider theme={theme}>
            <ChakraRouterLink href="/destination">Destination</ChakraRouterLink>
          </ChakraProvider>
        ),
      },
      {
        path: '/destination',
        Component: () => <h1>Destination page</h1>,
      },
    ]);

    await user.click(screen.getByRole('link', { name: 'Destination' }));

    expect(router.state.location.pathname).toBe('/destination');
    expect(await screen.findByRole('heading', { name: 'Destination page' })).toBeVisible();
  });

  it('inherits the semantic link color in Chakra router links', () => {
    renderWithRouter([
      {
        path: '/',
        Component: () => (
          <ChakraProvider theme={theme}>
            <ChakraRouterLink href="/destination">Destination</ChakraRouterLink>
          </ChakraProvider>
        ),
      },
    ]);

    expect(getComputedStyle(screen.getByRole('link', {
      name: 'Destination',
    })).color).toBe('var(--chakra-colors-link)');
  });

  it('merges and de-duplicates rel tokens for internal links opened in a new tab', () => {
    renderWithRouter([
      {
        path: '/',
        Component: () => (
          <ChakraProvider theme={theme}>
            <ChakraRouterLink
              href="/destination"
              rel="nofollow NOOPENER nofollow"
              target="_blank"
            >
              Internal with rel
            </ChakraRouterLink>
          </ChakraProvider>
        ),
      },
    ]);

    expect(screen.getByRole('link', { name: 'Internal with rel' })).toHaveAttribute(
      'rel',
      'nofollow NOOPENER noreferrer',
    );
  });

  it('renders protocol-relative Chakra links as normal anchors', () => {
    render(
      <ChakraProvider theme={theme}>
        <ChakraRouterLink href="//example.com/path" target="_blank">
          External destination
        </ChakraRouterLink>
      </ChakraProvider>,
    );

    expect(screen.getByRole('link', { name: 'External destination' })).toHaveAttribute(
      'href',
      '//example.com/path',
    );
    expect(screen.getByRole('link', { name: 'External destination' })).toHaveAttribute(
      'target',
      '_blank',
    );
    expect(screen.getByRole('link', { name: 'External destination' })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    expect(screen.getByRole('link', { name: 'External destination' })).not.toHaveAttribute(
      'data-discover',
    );
  });

  it('merges and de-duplicates explicit external link rel tokens', () => {
    render(
      <ChakraProvider theme={theme}>
        <ChakraRouterLink
          href="https://example.com/path"
          rel="nofollow noopener nofollow"
          target="_blank"
        >
          External with rel
        </ChakraRouterLink>
      </ChakraProvider>,
    );

    expect(screen.getByRole('link', { name: 'External with rel' })).toHaveAttribute(
      'rel',
      'nofollow noopener noreferrer',
    );
  });

  it('gives the mobile menu control an accessible name', async () => {
    renderWithRouter([
      {
        path: '/',
        Component: () => (
          <ChakraProvider theme={theme}>
            <Navbar />
          </ChakraProvider>
        ),
      },
    ]);

    expect(await screen.findByRole('button', {
      name: 'Open navigation menu',
    })).toBeVisible();
  });

  it('renders mobile internal navigation as real links and preserves modifier clicks', async () => {
    const user = userEvent.setup();
    const { router } = renderWithRouter([
      {
        path: '/',
        Component: PersistentNavbarLayout,
        children: [
          { index: true, Component: () => null },
          {
            path: 'projects',
            Component: () => <h1>Projects page</h1>,
          },
        ],
      },
    ]);

    await user.click(await screen.findByRole('button', {
      name: 'Open navigation menu',
    }));
    const projectsLink = screen.getByRole('menuitem', {
      name: 'Online Projects',
    });

    expect(projectsLink).toHaveProperty('tagName', 'A');
    expect(projectsLink).toHaveAttribute('href', '/projects');

    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      button: 1,
      cancelable: true,
    });
    fireEvent(projectsLink, clickEvent);

    expect(clickEvent.defaultPrevented).toBe(false);
    expect(router.state.location.pathname).toBe('/');
  });

  it('closes the mobile menu and navigates when a link is activated with the keyboard', async () => {
    const user = userEvent.setup();
    const { router } = renderWithRouter([
      {
        path: '/',
        Component: PersistentNavbarLayout,
        children: [
          { index: true, Component: () => null },
          {
            path: 'projects',
            Component: () => <h1>Projects page</h1>,
          },
        ],
      },
    ]);

    const menuButton = await screen.findByRole('button', {
      name: 'Open navigation menu',
    });
    await user.click(menuButton);
    const projectsLink = screen.getByRole('menuitem', {
      name: 'Online Projects',
    });
    projectsLink.focus();
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('heading', { name: 'Projects page' })).toBeVisible();
    expect(router.state.location.pathname).toBe('/projects');
    expect(screen.getByRole('button', {
      name: 'Open navigation menu',
    })).toBe(menuButton);
  });

  it('uses exact active matching for mobile internal navigation', async () => {
    const user = userEvent.setup();
    const { router } = renderWithRouter([
      {
        path: '*',
        Component: () => (
          <ChakraProvider theme={theme}>
            <Navbar />
          </ChakraProvider>
        ),
      },
    ], {
      initialEntries: ['/projects'],
    });

    await user.click(await screen.findByRole('button', {
      name: 'Open navigation menu',
    }));
    expect(screen.getByRole('menuitem', {
      name: 'Online Projects',
    })).toHaveAttribute('aria-current', 'page');

    await act(async () => {
      await router.navigate('/projects/calculator');
    });

    expect(screen.getByRole('menuitem', {
      name: 'Online Projects',
    })).not.toHaveAttribute('aria-current');
  });

  it('uses exact active matching for desktop internal navigation', async () => {
    vi.stubGlobal('matchMedia', (query: string): MediaQueryList => ({
      addEventListener: () => undefined,
      addListener: () => undefined,
      dispatchEvent: () => false,
      matches: query.includes('min-width: 48em'),
      media: query,
      onchange: null,
      removeEventListener: () => undefined,
      removeListener: () => undefined,
    }));

    const { router } = renderWithRouter([
      {
        path: '*',
        Component: () => (
          <ChakraProvider theme={theme}>
            <Navbar />
          </ChakraProvider>
        ),
      },
    ], {
      initialEntries: ['/projects'],
    });

    expect(await screen.findByRole('link', {
      name: 'Online Projects',
    })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('navigation', {
      name: 'Primary navigation',
    })).toBeVisible();
    expect(screen.queryByRole('heading', {
      name: 'Adam Ratzman',
    })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', {
      name: 'Online Projects',
    })).not.toBeInTheDocument();
    expect(screen.getByRole('link', {
      name: 'GitHub',
    })).toHaveAttribute('rel', 'noopener noreferrer');

    await act(async () => {
      await router.navigate('/projects/calculator');
    });

    expect(screen.getByRole('link', {
      name: 'Online Projects',
    })).not.toHaveAttribute('aria-current');
  });

  it('restores desktop navbar labels and navigation link treatment', () => {
    vi.stubGlobal('matchMedia', (query: string): MediaQueryList => ({
      addEventListener: () => undefined,
      addListener: () => undefined,
      dispatchEvent: () => false,
      matches: query.includes('min-width: 48em'),
      media: query,
      onchange: null,
      removeEventListener: () => undefined,
      removeListener: () => undefined,
    }));

    renderWithRouter([{
      path: '*',
      Component: () => (
        <ChakraProvider theme={theme}>
          <Navbar />
        </ChakraProvider>
      ),
    }]);

    for (const linkName of ['Adam Ratzman', 'Online Projects']) {
      const link = screen.getByRole('link', {
        name: linkName,
      });
      const label = link.querySelector('span');

      expect(label).not.toBeNull();
      expect(getComputedStyle(label as HTMLSpanElement).fontSize).toBe('var(--chakra-fontSizes-md)');
      expect(getComputedStyle(label as HTMLSpanElement).lineHeight).toBe('1.2');
      expect(getComputedStyle(link).textDecoration).toBe('none');
    }
  });

  it('sets the document title through PageTitle', async () => {
    const modulePath = '../src/components/meta/PageTitle.tsx';
    const { PageTitle } = await import(/* @vite-ignore */ modulePath) as {
      PageTitle: ComponentType<{ title: string }>;
    };

    render(
      <HelmetProvider>
        <PageTitle title="Contact Me" />
      </HelmetProvider>,
    );

    await waitFor(() => {
      expect(document.title).toBe('Contact Me | Adam Ratzman');
    });
  });

  it('does not focus main content on initial render', async () => {
    const modulePath = '../src/components/routing/RouteFocusManager.tsx';
    const { RouteFocusManager } = await import(/* @vite-ignore */ modulePath) as {
      RouteFocusManager: ComponentType;
    };

    renderWithRouter([
      {
        path: '/',
        Component: () => (
          <>
            <RouteFocusManager />
            <main id="main-content" tabIndex={-1}>
              Initial page
            </main>
          </>
        ),
      },
    ]);

    expect(document.querySelector('#main-content')).not.toHaveFocus();
  });

  it('focuses main content after pathname changes', async () => {
    const modulePath = '../src/components/routing/RouteFocusManager.tsx';
    const { RouteFocusManager } = await import(/* @vite-ignore */ modulePath) as {
      RouteFocusManager: ComponentType;
    };
    const user = userEvent.setup();

    function RoutedLayout() {
      return (
        <>
          <RouteFocusManager />
          <Link to="/second">Second page</Link>
          <main id="main-content" tabIndex={-1}>
            <Outlet />
          </main>
        </>
      );
    }

    renderWithRouter([
      {
        path: '/',
        Component: RoutedLayout,
        children: [
          { index: true, Component: () => <h1>First page</h1> },
          { path: 'second', Component: () => <h1>Second page</h1> },
        ],
      },
    ]);

    await user.click(screen.getByRole('link', { name: 'Second page' }));

    expect(await screen.findByRole('heading', { name: 'Second page' })).toBeVisible();
    await waitFor(() => {
      expect(document.querySelector('#main-content')).toHaveFocus();
    });
  });

  it('does not focus main content after search-only or hash-only changes', async () => {
    const modulePath = '../src/components/routing/RouteFocusManager.tsx';
    const { RouteFocusManager } = await import(/* @vite-ignore */ modulePath) as {
      RouteFocusManager: ComponentType;
    };

    function RoutedLayout() {
      return (
        <>
          <RouteFocusManager />
          <button type="button">Focus sentinel</button>
          <main id="main-content" tabIndex={-1}>
            Route content
          </main>
        </>
      );
    }

    const { router } = renderWithRouter([
      {
        path: '/',
        Component: RoutedLayout,
      },
    ], {
      initialEntries: ['/?view=first#top'],
    });
    const focusSentinel = screen.getByRole('button', {
      name: 'Focus sentinel',
    });
    focusSentinel.focus();

    await act(async () => {
      await router.navigate('/?view=second#top');
    });
    expect(focusSentinel).toHaveFocus();

    await act(async () => {
      await router.navigate('/?view=second#bottom');
    });
    expect(focusSentinel).toHaveFocus();
  });

});

describe('Next compatibility removal', () => {
  it('contains no Next imports, environment aliases, or compatibility directory', () => {
    const webRoot = `${process.cwd()}/`;
    const frameworkName = ['ne', 'xt'].join('');
    const legacyEnvironmentPrefix = ['NEXT', 'PUBLIC', ''].join('_');
    const compatibilityDirectory = `${webRoot}src/compat/${frameworkName}`;
    const importPattern = new RegExp(
      String.raw`(?:from\s+['"]${frameworkName}(?:/|['"])|import\(\s*['"]${frameworkName}(?:/|['"])|${frameworkName}/)`,
      'u',
    );
    const filesToScan = [
      ...collectSourceFiles(`${webRoot}src`),
      ...collectSourceFiles(`${webRoot}test`),
      `${webRoot}tsconfig.json`,
      `${webRoot}vite.config.ts`,
    ];
    const matches = filesToScan.flatMap((filePath) => {
      const relativePath = filePath.slice(webRoot.length);
      const lines = readFileSync(filePath, 'utf8').split('\n');

      return lines.flatMap((line, index) => (
        importPattern.test(line) || line.includes(legacyEnvironmentPrefix)
          ? [`${relativePath}:${index + 1}: ${line.trim()}`]
          : []
      ));
    });

    expect({
      compatibilityDirectoryExists: existsSync(compatibilityDirectory),
      matches,
    }).toEqual({
      compatibilityDirectoryExists: false,
      matches: [],
    });
  });
});

describe('web dependency scope', () => {
  it('removes randomcolor from the web package and source', () => {
    const webPackage = JSON.parse(
      readFileSync(`${process.cwd()}/package.json`, 'utf8'),
    ) as PackageManifest;
    const sourceMatches = collectSourceFiles(`${process.cwd()}/src`).filter(
      filePath => readFileSync(filePath, 'utf8').includes('randomcolor'),
    );

    expect(webPackage.dependencies).not.toHaveProperty('randomcolor');
    expect(webPackage.devDependencies).not.toHaveProperty('@types/randomcolor');
    expect(sourceMatches).toEqual([]);
  });
});

type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function collectSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;

    if (entry.isDirectory()) {
      return collectSourceFiles(path);
    }

    return /\.(?:[cm]?[jt]sx?|json)$/u.test(entry.name) ? [path] : [];
  });
}
