import {
  Link,
  Navigate,
  Outlet,
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  notFound,
  useParams,
} from '@tanstack/react-router';
import type { RouterHistory } from '@tanstack/react-router';
import {
  ACADEMIC_SAMPLE_DOCUMENTS,
  SAMPLE_DOCUMENTS,
  STRESS_SAMPLE_DOCUMENTS,
} from './components/Landing';
import { App } from './App';

const VIEWER_MODES = ['page-sheet', 'paginated', 'reflow'] as const;
const LANDING_FILTER_TYPES = ['docx', 'odt', 'pdf', 'slides', 'documents'] as const;

export type ViewerSearchMode = (typeof VIEWER_MODES)[number];
export type LandingFilterType = (typeof LANDING_FILTER_TYPES)[number];

export interface ViewerSearch {
  readonly file?: string;
  readonly mode?: ViewerSearchMode;
  readonly type?: LandingFilterType;
  readonly q?: string;
}

export function normalizeViewerBasepath(baseUrl: string): string {
  if (baseUrl === '' || baseUrl === '/') {
    return '/';
  }
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
}

export function validateViewerSearch(raw: Record<string, unknown>): ViewerSearch {
  const file =
    typeof raw.file === 'string' && raw.file.trim() !== ''
      ? raw.file.trim()
      : undefined;
  const mode =
    typeof raw.mode === 'string' &&
    (VIEWER_MODES as readonly string[]).includes(raw.mode)
      ? (raw.mode as ViewerSearchMode)
      : undefined;
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : undefined;
  const type =
    rawType !== undefined && (LANDING_FILTER_TYPES as readonly string[]).includes(rawType)
      ? (rawType as LandingFilterType)
      : undefined;
  const q =
    typeof raw.q === 'string' && raw.q.trim() !== ''
      ? raw.q
      : undefined;
  return {
    ...(file !== undefined ? { file } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(q !== undefined ? { q } : {}),
  };
}

function buildSamplePathById(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const sample of [
    ...ACADEMIC_SAMPLE_DOCUMENTS,
    ...STRESS_SAMPLE_DOCUMENTS,
    ...SAMPLE_DOCUMENTS,
  ]) {
    const id = sample.path.split('/').pop();
    if (id !== undefined && id !== '') {
      map.set(id, sample.path);
    }
  }
  return map;
}

const SAMPLE_PATH_BY_ID = buildSamplePathById();

export function resolveSamplePath(sampleId: string): string | undefined {
  return SAMPLE_PATH_BY_ID.get(sampleId);
}

function ViewerNotFound() {
  return (
    <div style={{ padding: '2rem', fontFamily: 'system-ui, sans-serif' }}>
      <h1>Page not found</h1>
      <p>
        <Link to="/">Return to the document viewer</Link>
      </p>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: validateViewerSearch,
  component: App,
});

function SampleEntry() {
  const { sampleId } = useParams({ from: '/sample/$sampleId' });
  const file = resolveSamplePath(sampleId);
  if (file === undefined) {
    throw notFound();
  }
  return <Navigate to="/" search={{ file }} replace />;
}

const sampleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sample/$sampleId',
  component: SampleEntry,
});

const routeTree = rootRoute.addChildren([indexRoute, sampleRoute]);

export function createViewerRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    history: history ?? createBrowserHistory(),
    basepath: normalizeViewerBasepath(import.meta.env.BASE_URL),
    defaultNotFoundComponent: ViewerNotFound,
  });
}

export type ViewerAppRouter = ReturnType<typeof createViewerRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: ViewerAppRouter;
  }
}