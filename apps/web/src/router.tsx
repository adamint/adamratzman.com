import { type ComponentType } from 'react';
import {
  createBrowserRouter,
  type RouteObject,
} from 'react-router-dom';
import { AppShell } from './AppShell';

type LazyPageModule = {
  default: ComponentType;
};

type AppRouteSpec = Omit<RouteObject, 'children' | 'index' | 'path'> & {
  publicPath: string;
};

function lazyPage(loadPage: () => Promise<LazyPageModule>) {
  return async () => {
    const module = await loadPage();

    return {
      Component: module.default,
    };
  };
}

function createChildRoute({
  publicPath,
  ...route
}: AppRouteSpec): RouteObject {
  if (publicPath === '/') {
    return {
      ...route,
      index: true,
    } as RouteObject;
  }

  return {
    ...route,
    path: publicPath === '*' ? '*' : publicPath.slice(1),
  } as RouteObject;
}

const appRouteSpecs: AppRouteSpec[] = [
  { publicPath: '/', lazy: lazyPage(() => import('./routes/index')) },
  { publicPath: '/academics', lazy: lazyPage(() => import('./routes/academics')) },
  { publicPath: '/academics/bachelors', lazy: lazyPage(() => import('./routes/academics/bachelors')) },
  { publicPath: '/academics/masters', lazy: lazyPage(() => import('./routes/academics/masters')) },
  { publicPath: '/academics/mba', lazy: lazyPage(() => import('./routes/academics/mba')) },
  { publicPath: '/contact', lazy: lazyPage(() => import('./routes/contact')) },
  { publicPath: '/portfolio', lazy: lazyPage(() => import('./routes/portfolio')) },
  { publicPath: '/projects', lazy: lazyPage(() => import('./routes/projects')) },
  { publicPath: '/projects/calculator', lazy: lazyPage(() => import('./routes/projects/calculator')) },
  { publicPath: '/projects/character-counter', lazy: lazyPage(() => import('./routes/projects/character-counter')) },
  { publicPath: '/projects/conversion/base-converter', lazy: lazyPage(() => import('./routes/projects/conversion/base-converter')) },
  { publicPath: '*', lazy: lazyPage(() => import('./routes/404')) },
];

export function RouterLoadingFallback() {
  return (
    <div
      role="status"
      style={{
        alignItems: 'center',
        display: 'flex',
        justifyContent: 'center',
        minHeight: '100vh',
      }}
    >
      Loading…
    </div>
  );
}

export function RootRouteErrorBoundary() {
  return (
    <main
      style={{
        margin: '4rem auto',
        maxWidth: '48rem',
        padding: '0 1.5rem',
      }}
    >
      <h1>Sorry, this page could not be loaded.</h1>
      <p>Please try again, or return to the home page.</p>
      <a href="/">Return home</a>
    </main>
  );
}

export const routePaths = appRouteSpecs.map(({ publicPath }) => publicPath);

export const routes: RouteObject[] = [
  {
    path: '/',
    Component: AppShell,
    ErrorBoundary: RootRouteErrorBoundary,
    HydrateFallback: RouterLoadingFallback,
    children: appRouteSpecs.map(createChildRoute),
  },
];

export function createAppRouter() {
  return createBrowserRouter(routes);
}
