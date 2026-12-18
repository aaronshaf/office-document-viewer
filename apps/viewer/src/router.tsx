import { lazy, Suspense } from 'react';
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
import { squash } from './lib/viewAnchor';
import { StatusPage } from './components/StatusPage';

/** `page-sheet` (PDF Pages) and `paginated` (flow Pages) both mean Pages; `structure` is the accessibility tree view. */
const VIEWER_MODES = ['page-sheet', 'paginated', 'reflow', 'structure'] as const;
const LANDING_FILTER_TYPES = ['docx', 'odt', 'pdf', 'slides', 'documents'] as const;

export type ViewerSearchMode = (typeof VIEWER_MODES)[number];
export type LandingFilterType = (typeof LANDING_FILTER_TYPES)[number];

export type StatusTab = 'visual' | 'a11y';
export type StatusFormatFilter = 'docx' | 'odt' | 'pages' | 'pptx' | 'odp' | 'key' | 'pdf';
export type StatusSortCol =
  | 'title'
  | 'pages'
  | 'ssim'
  | 'file'
  | 'bodyPreservation'
  | 'readingOrderTau'
  | 'headingF1'
  | 'tableF1'
  | 'footnoteF1';
export type StatusSortDir = 'asc' | 'desc';

export interface StatusSearch {
  readonly tab?: StatusTab;
  readonly format?: StatusFormatFilter;
  readonly sort?: StatusSortCol;
  readonly dir?: StatusSortDir;
}

export const ELEMENT_PLAYGROUND_PATH = '/element' as const;

const ElementPlaygroundLazy = lazy(async () => {
  const mod = await import('./components/ElementPlayground');
  return { default: mod.ElementPlayground };
});

function ElementPlaygroundRoute() {
  return (
    <Suspense fallback={<div style={{ padding: '2rem' }}>Loading playground…</div>}>
      <ElementPlaygroundLazy />
    </Suspense>
  );
}

const STATUS_FORMATS = ['docx', 'odt', 'pages', 'pptx', 'odp', 'key', 'pdf'] as const;
const STATUS_SORT_COLS = [
  'title',
  'pages',
  'ssim',
  'file',
  'bodyPreservation',
  'readingOrderTau',
  'headingF1',
  'tableF1',
  'footnoteF1',
] as const;
const STATUS_SORT_DIRS = ['asc', 'desc'] as const;

export function validateStatusSearch(raw: Record<string, unknown>): StatusSearch {
  const tabRaw = typeof raw.tab === 'string' ? raw.tab.trim().toLowerCase() : undefined;
  const tab =
    tabRaw === 'a11y' || tabRaw === 'accessibility' ? ('a11y' as const) : undefined;

  const formatRaw = typeof raw.format === 'string' ? raw.format.trim().toLowerCase() : undefined;
  const format =
    formatRaw !== undefined &&
    formatRaw !== 'all' &&
    (STATUS_FORMATS as readonly string[]).includes(formatRaw)
      ? (formatRaw as StatusFormatFilter)
      : undefined;

  const sortRaw = typeof raw.sort === 'string' ? raw.sort.trim().toLowerCase() : undefined;
  const sort =
    sortRaw !== undefined && (STATUS_SORT_COLS as readonly string[]).includes(sortRaw)
      ? (sortRaw as StatusSortCol)
      : undefined;

  const dirRaw = typeof raw.dir === 'string' ? raw.dir.trim().toLowerCase() : undefined;
  const dir =
    dirRaw !== undefined && (STATUS_SORT_DIRS as readonly string[]).includes(dirRaw)
      ? (dirRaw as StatusSortDir)
      : undefined;

  return {
    ...(tab === 'a11y' ? { tab } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(dir !== undefined && sort !== undefined ? { dir } : {}),
  };
}

export interface ViewerSearch {
  readonly file?: string;
  readonly mode?: ViewerSearchMode;
  readonly type?: LandingFilterType;
  readonly q?: string;
  /** Percentage zoom (50–200) or `'fit'` for Fit-to-Width. */
  readonly zoom?: number | 'fit';
  /** 1-based page number for fixed-page documents (Pages mode). */
  readonly page?: number;
  /** 1-based slide number for presentations. */
  readonly slide?: number;
  /** Vertical scroll position as a 0–1 ratio of the scrollable range. */
  readonly pos?: number;
  /**
   * Reading-position anchor: squashed text (letters and digits, lower-case) that starts at the top of the
   * viewport. Mode independent, so the same link lands on the same text in Pages and Reader. `page` and `pos`
   * stay as fallbacks (and keep older links working).
   */
  readonly b?: string;
}

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;

/** Reads a URL search value that may arrive as a number or a numeric string. */
function finiteNumberFrom(raw: unknown): number | undefined {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

function parseZoom(raw: unknown): number | 'fit' | undefined {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'fit') {
    return 'fit';
  }
  const value = finiteNumberFrom(raw);
  if (value === undefined) {
    return undefined;
  }
  const rounded = Math.round(value);
  return rounded >= ZOOM_MIN && rounded <= ZOOM_MAX ? rounded : undefined;
}

function parsePositiveInteger(raw: unknown): number | undefined {
  const value = finiteNumberFrom(raw);
  return value !== undefined && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function parseAnchorParam(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const snippet = squash(raw).slice(0, 40);
  return snippet.length >= 4 ? snippet : undefined;
}

function parsePos(raw: unknown): number | undefined {
  const value = finiteNumberFrom(raw);
  if (value === undefined || value < 0 || value > 1) {
    return undefined;
  }
  return Math.round(value * 1000) / 1000;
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
  const zoom = parseZoom(raw.zoom);
  const page = parsePositiveInteger(raw.page);
  const slide = parsePositiveInteger(raw.slide);
  const pos = parsePos(raw.pos);
  const b = parseAnchorParam(raw.b);
  return {
    ...(file !== undefined ? { file } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(q !== undefined ? { q } : {}),
    ...(zoom !== undefined ? { zoom } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(slide !== undefined ? { slide } : {}),
    ...(pos !== undefined ? { pos } : {}),
    ...(b !== undefined ? { b } : {}),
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

const statusRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/status',
  validateSearch: validateStatusSearch,
  component: StatusPage,
});

const elementRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ELEMENT_PLAYGROUND_PATH,
  component: ElementPlaygroundRoute,
});

const routeTree = rootRoute.addChildren([indexRoute, sampleRoute, statusRoute, elementRoute]);

export function createViewerRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    history: history ?? createBrowserHistory(),
    basepath: normalizeViewerBasepath(import.meta.env.BASE_URL),
    trailingSlash: 'preserve',
    defaultNotFoundComponent: ViewerNotFound,
  });
}

export type ViewerAppRouter = ReturnType<typeof createViewerRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: ViewerAppRouter;
  }
}