import { createRootRoute, createRoute, createRouter, lazyRouteComponent } from "@tanstack/react-router";
import { PageRecovery, PendingPage } from "../components/page-feedback";
import { Layout } from "../components/layout";
import { FixesPage } from "../pages/fixes";
import { parseRuntimeSearch, parseProjectSearch, parseQueueSearch, parseWorkSearch, parseRepositorySearch, parseSettingsSearch } from "../lib/queue-search";

// A hard reload clears the in-memory administrator session. Offer recovery
// in the current shell instead of letting the router reload a stale chunk.
async function loadPage<T>(module: Promise<T>) {
  try {
    return await module;
  } catch {
    throw new Error("Page unavailable");
  }
}

const rootRoute = createRootRoute({
  component: Layout,
  notFoundComponent: () => <PageRecovery missing />,
});

const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: parseRuntimeSearch,
  component: FixesPage,
});

const fixesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/fixes",
  validateSearch: parseRuntimeSearch,
  component: FixesPage,
});

const configRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: parseSettingsSearch,
  component: lazyRouteComponent(() => loadPage(import("../pages/config")), "ConfigPage"),
});

const repositoryEventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/repository-events",
  validateSearch: parseRepositorySearch,
  component: lazyRouteComponent(() => loadPage(import("../pages/repository-events")), "RepositoryEventsPage"),
});

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects",
  validateSearch: parseProjectSearch,
  component: lazyRouteComponent(() => loadPage(import("../pages/projects")), "ProjectsPage"),
});

const workRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/work",
  validateSearch: parseQueueSearch,
  component: lazyRouteComponent(() => loadPage(import("../pages/work")), "WorkPage"),
});

const workDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/work/$workId",
  validateSearch: parseWorkSearch,
  component: lazyRouteComponent(() => loadPage(import("../pages/work")), "WorkPage"),
});

const routeTree = rootRoute.addChildren([inboxRoute, fixesRoute, configRoute, repositoryEventsRoute, projectsRoute, workRoute, workDetailRoute]);

export const router = createRouter({
  routeTree,
  defaultPendingMs: 300,
  defaultPendingComponent: PendingPage,
  defaultErrorComponent: () => <PageRecovery />,
});
