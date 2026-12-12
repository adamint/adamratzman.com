import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

type FixtureColorMode = 'light' | 'dark';

const desktopProject = 'desktop-chromium';
const mobileProject = 'mobile-chromium';
const wcagTags = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22aa',
];

type RuntimeIssues = {
  consoleErrors: string[];
  expectedConsoleErrors: RegExp[];
  pageErrors: string[];
  unexpectedAppRequests: string[];
};

type PublicRoute = {
  expectedPath?: string;
  name: string;
  path: string;
  settle?: (page: Page) => Promise<void>;
};

const runtimeIssuesByPage = new WeakMap<Page, RuntimeIssues>();

const publicRoutes: PublicRoute[] = [
  {
    name: 'home',
    path: '/',
    settle: async page => {
      await expect(page.getByText('Activity by week', { exact: false })).toBeVisible();
      await expect(page.getByText('So far this month', { exact: false })).toBeVisible();
    },
  },
  { name: 'academics index', path: '/academics' },
  { name: 'academics bachelors', path: '/academics/bachelors' },
  { name: 'academics masters', path: '/academics/masters' },
  { name: 'academics mba', path: '/academics/mba' },
  { name: 'contact', path: '/contact' },
  { name: 'portfolio', path: '/portfolio' },
  { name: 'projects', path: '/projects' },
  { name: 'calculator', path: '/projects/calculator' },
  { name: 'character counter', path: '/projects/character-counter' },
  { name: 'base converter', path: '/projects/conversion/base-converter' },
  {
    name: 'missing page',
    path: '/accessibility-matrix-missing-page',
    settle: async page => {
      await expect(page.locator('iframe[title="Rick Astley"]')).toBeVisible();
    },
  },
];

test('explicit matrix covers every public route shape', () => {
  expect(
    publicRoutes.map(route => normalizeRouterPath(route.path)).sort(),
  ).toEqual(readPublicRouterPaths().sort());
});

test.beforeEach(({ page }) => {
  const runtimeIssues: RuntimeIssues = {
    consoleErrors: [],
    expectedConsoleErrors: [],
    pageErrors: [],
    unexpectedAppRequests: [],
  };
  runtimeIssuesByPage.set(page, runtimeIssues);

  page.on('console', message => {
    if (message.type() === 'error') {
      const text = message.text();
      const expectedIndex = runtimeIssues.expectedConsoleErrors.findIndex(
        pattern => pattern.test(text),
      );
      if (expectedIndex >= 0) {
        runtimeIssues.expectedConsoleErrors.splice(expectedIndex, 1);
      } else {
        runtimeIssues.consoleErrors.push(text);
      }
    }
  });
  page.on('pageerror', error => {
    runtimeIssues.pageErrors.push(error.stack ?? error.message);
  });
});

test.afterEach(({ page }) => {
  const runtimeIssues = runtimeIssuesByPage.get(page);
  expect(
    runtimeIssues?.pageErrors ?? [],
    'The page raised an uncaught error.',
  ).toEqual([]);
  expect(
    runtimeIssues?.consoleErrors ?? [],
    'The page logged an unexpected console error.',
  ).toEqual([]);
  expect(
    runtimeIssues?.expectedConsoleErrors.map(pattern => pattern.toString()) ?? [],
    'An explicitly expected console error did not occur.',
  ).toEqual([]);
  expect(
    runtimeIssues?.unexpectedAppRequests ?? [],
    'The app made an unexpected deterministic fixture request.',
  ).toEqual([]);
});

test.describe('public route accessibility matrix', () => {
  for (const colorMode of ['light', 'dark'] as const) {
    for (const route of publicRoutes) {
      test(`${colorMode}: ${route.name}`, async ({ page }) => {
        await preparePage(page, colorMode);

        await visitRoute(page, route);
        await assertRequestedColorMode(page, colorMode);

        const main = page.getByRole('main', { name: 'Main content' });
        await expect(main).toBeVisible();
        const headings = main.getByRole('heading', { level: 1 });
        await expect(headings).toHaveCount(1);
        const headingText = (await headings.textContent())?.trim() ?? '';
        expect(
          headingText.length,
          `Expected a useful h1 for ${route.path}, received "${headingText}".`,
        ).toBeGreaterThan(2);

        await assertNoSeriousAxeViolations(
          page,
          `${colorMode} ${route.path}`,
        );
      });
    }
  }
});

test.describe('keyboard and interaction proof', () => {
  test('skip navigation is first and moves focus to main', async ({
    page,
  }, testInfo) => {
    requireProject(testInfo, desktopProject);
    await preparePage(page, 'light');
    await visitRoute(page, publicRoutes[0]);

    const skipLink = page.getByRole('link', {
      name: 'Skip to main content',
    });
    await page.keyboard.press('Tab');
    await expect(skipLink).toBeFocused();
    await skipLink.press('Enter');
    await expect(page.getByRole('main', { name: 'Main content' })).toBeFocused();
  });

  test('mobile navigation opens by keyboard and keeps exact active state', async ({
    page,
  }, testInfo) => {
    requireProject(testInfo, mobileProject);
    await preparePage(page, 'dark');
    await visitRoute(page, findPublicRoute('projects'));

    const openMenu = page.getByRole('button', {
      name: 'Open navigation menu',
    });
    await openMenu.focus();
    await openMenu.press('Enter');

    const projectsLink = page.getByRole('menuitem', {
      name: 'Online Projects',
    });
    const portfolioLink = page.getByRole('menuitem', {
      name: 'Portfolio',
    });
    await expect(projectsLink).toHaveAttribute('aria-current', 'page');
    await expect(portfolioLink).not.toHaveAttribute('aria-current', 'page');

    await portfolioLink.focus();
    await portfolioLink.press('Enter');
    await expect(page).toHaveURL(/\/portfolio$/u);
    const reopenedMenuButton = page.getByRole('button', {
      name: 'Open navigation menu',
    });
    await expect(reopenedMenuButton).toBeVisible();
    await expect(page.getByRole('menu')).toBeHidden();

    await reopenedMenuButton.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitem', {
      name: 'Portfolio',
    })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('menuitem', {
      name: 'Online Projects',
    })).not.toHaveAttribute('aria-current', 'page');
  });

  test('tooltip and popover dismiss with Escape and return focus', async ({
    page,
  }, testInfo) => {
    requireProject(testInfo, desktopProject);
    await preparePage(page, 'light');
    await visitRoute(page, publicRoutes[0]);

    const tooltipTrigger = page.getByRole('button', { name: 'Adam Ratzman' });
    await tooltipTrigger.focus();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible();
    await tooltipTrigger.press('Escape');
    await expect(tooltip).toBeHidden();
    await expect(tooltipTrigger).toBeFocused();

    const popoverTrigger = page.getByRole('button', { name: 'puppy' });
    await popoverTrigger.focus();
    await popoverTrigger.press('Enter');
    await expect(page.getByRole('dialog', {
      name: 'Ben the labradoodle',
    })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', {
      name: 'Ben the labradoodle',
    })).toBeHidden();
    await expect(popoverTrigger).toBeFocused();
  });

  test('interactive console announces output and exit restores focus', async ({
    page,
  }, testInfo) => {
    requireProject(testInfo, desktopProject);
    await preparePage(page, 'dark');
    await visitRoute(page, findPublicRoute('projects'));

    const openConsole = page.getByRole('button', {
      name: 'Open interactive site console',
    });
    await openConsole.focus();
    await openConsole.press('Enter');

    const consoleRegion = page.getByRole('region', {
      name: 'Interactive site console',
    });
    const command = page.getByRole('textbox', { name: 'Console command' });
    const output = page.getByRole('log', { name: 'Console output' });
    await expect(consoleRegion).toBeVisible();
    await expect(command).toBeFocused();
    await expect(output).toHaveAttribute('aria-live', 'polite');

    await command.fill('help');
    await page.getByRole('button', { name: 'Run command' }).click();
    await expect(output).toContainText('Available commands:');
    await expect(command).toHaveValue('');

    await command.fill('exit');
    await command.press('Enter');
    await expect(consoleRegion).toBeHidden();
    await expect(page.getByRole('button', {
      name: 'Open interactive site console',
    })).toBeFocused();
  });

});

test.describe('open widget axe proof', () => {
  for (const colorMode of ['light', 'dark'] as const) {
    test(`${colorMode}: transient widgets`, async ({ page }, testInfo) => {
      requireProject(testInfo, desktopProject);
      await preparePage(page, colorMode);
      await visitRoute(page, publicRoutes[0]);

      const tooltipTrigger = page.getByRole('button', { name: 'Adam Ratzman' });
      await tooltipTrigger.focus();
      const tooltip = page.getByRole('tooltip');
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toHaveCSS('opacity', '1');
      await assertNoSeriousAxeViolations(page, `${colorMode} open tooltip`);
      await tooltipTrigger.press('Escape');
      await expect(tooltip).toBeHidden();

      const puppy = page.getByRole('button', { name: 'puppy' });
      await puppy.press('Enter');
      const puppyDialog = page.getByRole('dialog', {
        name: 'Ben the labradoodle',
      });
      await expect(puppyDialog).toBeVisible();
      await expect(puppyDialog).toHaveCSS('opacity', '1');
      await assertNoSeriousAxeViolations(page, `${colorMode} open popover`);
      await page.keyboard.press('Escape');
      await expect(puppyDialog).toBeHidden();

      await page.getByRole('button', {
        name: 'Open interactive site console',
      }).click();
      await expect(page.getByRole('region', {
        name: 'Interactive site console',
      })).toBeVisible();
      await assertNoSeriousAxeViolations(page, `${colorMode} open console`);
      await page.getByRole('button', {
        name: 'Close interactive site console',
      }).click();

    });
  }

});

test.describe('320px reflow proof', () => {
  const reflowRoutes: Array<{
    colorMode: FixtureColorMode;
    focus: (page: Page) => Locator;
    routeName: string;
  }> = [
    {
      colorMode: 'light',
      focus: page => page.getByRole('button', { name: 'Adam Ratzman' }),
      routeName: 'home',
    },
    {
      colorMode: 'dark',
      focus: page => page.getByRole('link', { name: 'Academic record' }),
      routeName: 'projects',
    },
    {
      colorMode: 'light',
      focus: page => page.getByRole('textbox', { name: 'Text to analyze' }),
      routeName: 'character counter',
    },
    {
      colorMode: 'dark',
      focus: page => page.getByRole('textbox', { name: 'Number to convert' }),
      routeName: 'base converter',
    },
  ];

  for (const reflowRoute of reflowRoutes) {
    test(reflowRoute.routeName, async ({ page }, testInfo) => {
      requireProject(testInfo, desktopProject);
      await page.setViewportSize({ height: 900, width: 320 });
      await preparePage(page, reflowRoute.colorMode);
      await visitRoute(page, findPublicRoute(reflowRoute.routeName));

      const control = reflowRoute.focus(page);
      await assertFocusedControlIsNotClipped(page, control);
      await assertNoHorizontalOverflow(page);
    });
  }

});

async function preparePage(
  page: Page,
  colorMode: FixtureColorMode,
) {
  await page.emulateMedia({
    colorScheme: colorMode,
    reducedMotion: 'reduce',
  });
  await page.addInitScript((mode) => {
    localStorage.setItem('chakra-ui-color-mode', mode);
    localStorage.setItem('show_console', 'false');
  }, colorMode);

  await page.route('**/api/komoot/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') {
      failUnexpectedAppRequest(page, route.request(), 'expected GET');
      await fulfillJson(route, { error: 'Unexpected method' }, 501);
      return;
    }

    if (url.pathname === '/api/komoot/activity-stats-by-week') {
      await fulfillJson(route, {
        data: Array.from({ length: 6 }, (_, index) => ({
          first: {
            weekEndDay: 7 + index,
            weekEndMonth: 8,
            weekStartDay: 1 + index,
            weekStartMonth: 8,
            year: 2026,
          },
          second: {
            Biking: 32_000 + index * 1_000,
            EBiking: 0,
            Hiking: 0,
            Other: 0,
            Running: 8_000 + index * 500,
          },
        })),
        next: { limit: 6, offset: 1 },
        previous: null,
        total: 12,
      });
      return;
    }

    if (url.pathname === '/api/komoot/latest-komoot-tours-by-month') {
      await fulfillJson(route, {
        data: [{
          distanceBySportType: {
            Biking: 160_000,
            EBiking: 0,
            Hiking: 0,
            Other: 0,
            Running: 42_000,
          },
          monthYearPair: {
            month: 'August',
            year: 2026,
          },
          tours: [],
        }],
        next: null,
        previous: null,
        total: 1,
      });
      return;
    }

    failUnexpectedAppRequest(
      page,
      route.request(),
      'unknown Komoot fixture endpoint',
    );
    await fulfillJson(route, { error: 'Unexpected endpoint' }, 501);
  });

  await page.route('https://fonts.googleapis.com/**', async route => {
    await route.fulfill({
      body: '',
      contentType: 'text/css',
      status: 200,
    });
  });
  await page.route('https://fonts.gstatic.com/**', async route => {
    await route.fulfill({ body: '', status: 204 });
  });
  await page.route('https://www.youtube.com/embed/**', async route => {
    await route.fulfill({
      body: '<!doctype html><html lang="en"><title>Video preview</title><body>Video preview</body></html>',
      contentType: 'text/html',
      status: 200,
    });
  });
}

async function visitRoute(
  page: Page,
  route: PublicRoute,
) {
  await page.goto(route.path, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => new URL(page.url()).pathname).toBe(
    route.expectedPath ?? route.path.split('?')[0],
  );
  await route.settle?.(page);
  await expect(page.locator('main h1')).toHaveCount(1);
}

async function assertRequestedColorMode(
  page: Page,
  colorMode: FixtureColorMode,
) {
  await expect.poll(() => page.evaluate(() => (
    document.documentElement.dataset['theme']
  ))).toBe(colorMode);
}

async function assertNoSeriousAxeViolations(page: Page, label: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const results = await new AxeBuilder({ page })
    .withTags(wcagTags)
    .analyze();
  const violations = results.violations.filter(violation => (
    violation.impact === 'critical' || violation.impact === 'serious'
  ));

  expect(
    violations,
    `${label} has critical or serious axe violations:\n${JSON.stringify(
      violations,
      null,
      2,
    )}`,
  ).toEqual([]);
}

async function assertNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(
    dimensions.scrollWidth,
    `The page overflowed horizontally at 320px: ${JSON.stringify(dimensions)}`,
  ).toBeLessThanOrEqual(dimensions.clientWidth);
}

async function assertFocusedControlIsNotClipped(
  page: Page,
  control: Locator,
) {
  await control.focus();
  await expect(control).toBeFocused();
  const geometry = await control.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return {
      bottom: rect.bottom,
      height: rect.height,
      left: rect.left,
      opacity: style.opacity,
      right: rect.right,
      top: rect.top,
      visibility: style.visibility,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      width: rect.width,
    };
  });

  expect(geometry.visibility).toBe('visible');
  expect(Number(geometry.opacity)).toBeGreaterThan(0);
  expect(geometry.width).toBeGreaterThan(0);
  expect(geometry.height).toBeGreaterThan(0);
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.top).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight);
}

function findPublicRoute(name: string) {
  const route = publicRoutes.find(candidate => candidate.name === name);
  if (!route) throw new Error(`Unknown public route fixture: ${name}`);
  return route;
}

function normalizeRouterPath(path: string) {
  const pathname = new URL(path, 'http://accessibility.test').pathname;
  if (pathname === '/accessibility-matrix-missing-page') return '*';

  return pathname;
}

function readPublicRouterPaths() {
  const sourceFile = ts.createSourceFile(
    'router.tsx',
    readFileSync(resolve('apps/web/src/router.tsx'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const paths: string[] = [];

  function visit(node: ts.Node) {
    if (
      ts.isPropertyAssignment(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'publicPath'
    ) {
      if (!ts.isStringLiteral(node.initializer)) {
        throw new Error(
          'Router publicPath values must remain literals for accessibility coverage.',
        );
      }
      paths.push(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return paths;
}

function requireProject(testInfo: TestInfo, projectName: string) {
  test.skip(
    testInfo.project.name !== projectName,
    `This proof targets ${projectName}.`,
  );
}

function failUnexpectedAppRequest(
  page: Page,
  request: {
    method: () => string;
    url: () => string;
  },
  reason: string,
) {
  runtimeIssuesByPage.get(page)?.unexpectedAppRequests.push(
    `${request.method()} ${request.url()} (${reason})`,
  );
}

async function fulfillJson(
  route: {
    fulfill: (options: {
      body: string;
      contentType: string;
      status: number;
    }) => Promise<void>;
  },
  value: unknown,
  status = 200,
) {
  await route.fulfill({
    body: JSON.stringify(value),
    contentType: 'application/json',
    status,
  });
}
