import { createMemoryHistory } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import {
  createViewerRouter,
  resolveSamplePath,
  validateStatusSearch,
  validateViewerSearch,
} from '../../router';

describe('validateViewerSearch', () => {
  it('keeps a non-empty trimmed file param', () => {
    expect(validateViewerSearch({ file: '  samples/test.docx  ' })).toEqual({
      file: 'samples/test.docx',
    });
  });

  it('drops a blank file param', () => {
    expect(validateViewerSearch({ file: '   ' })).toEqual({});
  });

  it('accepts known mode values and drops invalid ones', () => {
    expect(validateViewerSearch({ mode: 'reflow' })).toEqual({ mode: 'reflow' });
    expect(validateViewerSearch({ mode: 'paginated', file: '/a.odt' })).toEqual({
      mode: 'paginated',
      file: '/a.odt',
    });
    expect(validateViewerSearch({ mode: 'fullscreen' })).toEqual({});
  });

  it('accepts known landing type and query params and drops invalid ones', () => {
    expect(validateViewerSearch({ type: 'pdf' })).toEqual({ type: 'pdf' });
    expect(validateViewerSearch({ type: 'SLIDES', q: 'themes' })).toEqual({
      type: 'slides',
      q: 'themes',
    });
    expect(validateViewerSearch({ type: 'documents' })).toEqual({ type: 'documents' });
    expect(validateViewerSearch({ type: 'xlsx', q: '   ' })).toEqual({});
  });

  it('accepts zoom as a percentage in 50..200 or the fit keyword', () => {
    expect(validateViewerSearch({ zoom: '125' })).toEqual({ zoom: 125 });
    expect(validateViewerSearch({ zoom: 75 })).toEqual({ zoom: 75 });
    expect(validateViewerSearch({ zoom: '50' })).toEqual({ zoom: 50 });
    expect(validateViewerSearch({ zoom: '200' })).toEqual({ zoom: 200 });
    expect(validateViewerSearch({ zoom: '124.6' })).toEqual({ zoom: 125 });
    expect(validateViewerSearch({ zoom: 'fit' })).toEqual({ zoom: 'fit' });
    expect(validateViewerSearch({ zoom: 'FIT' })).toEqual({ zoom: 'fit' });
  });

  it('rejects out-of-range, non-numeric and non-finite zoom values', () => {
    expect(validateViewerSearch({ zoom: '49' })).toEqual({});
    expect(validateViewerSearch({ zoom: 201 })).toEqual({});
    expect(validateViewerSearch({ zoom: '0' })).toEqual({});
    expect(validateViewerSearch({ zoom: 'huge' })).toEqual({});
    expect(validateViewerSearch({ zoom: '   ' })).toEqual({});
    expect(validateViewerSearch({ zoom: Number.NaN })).toEqual({});
    expect(validateViewerSearch({ zoom: Number.POSITIVE_INFINITY })).toEqual({});
    expect(validateViewerSearch({ zoom: '1e400' })).toEqual({});
  });

  it('accepts only positive integers for page and slide', () => {
    expect(validateViewerSearch({ page: '1' })).toEqual({ page: 1 });
    expect(validateViewerSearch({ page: 12 })).toEqual({ page: 12 });
    expect(validateViewerSearch({ slide: '3' })).toEqual({ slide: 3 });
    expect(validateViewerSearch({ page: '0' })).toEqual({});
    expect(validateViewerSearch({ page: '-2' })).toEqual({});
    expect(validateViewerSearch({ page: '2.5' })).toEqual({});
    expect(validateViewerSearch({ page: 'two' })).toEqual({});
    expect(validateViewerSearch({ page: Number.NaN })).toEqual({});
    expect(validateViewerSearch({ slide: 0 })).toEqual({});
    expect(validateViewerSearch({ slide: '1.5' })).toEqual({});
    expect(validateViewerSearch({ slide: Number.POSITIVE_INFINITY })).toEqual({});
  });

  it('accepts pos in [0, 1] rounded to three decimals', () => {
    expect(validateViewerSearch({ pos: '0.35' })).toEqual({ pos: 0.35 });
    expect(validateViewerSearch({ pos: '0' })).toEqual({ pos: 0 });
    expect(validateViewerSearch({ pos: 1 })).toEqual({ pos: 1 });
    expect(validateViewerSearch({ pos: '0.123456' })).toEqual({ pos: 0.123 });
    expect(validateViewerSearch({ pos: 0.9996 })).toEqual({ pos: 1 });
  });

  it('rejects pos outside [0, 1] or non-finite', () => {
    expect(validateViewerSearch({ pos: '-0.01' })).toEqual({});
    expect(validateViewerSearch({ pos: '1.01' })).toEqual({});
    expect(validateViewerSearch({ pos: Number.NaN })).toEqual({});
    expect(validateViewerSearch({ pos: Number.NEGATIVE_INFINITY })).toEqual({});
    expect(validateViewerSearch({ pos: 'middle' })).toEqual({});
  });

  it('keeps view state alongside document params', () => {
    expect(
      validateViewerSearch({
        file: '/test-documents/hart-natural-law-thesis.docx',
        mode: 'reflow',
        zoom: '125',
        pos: '0.35',
      }),
    ).toEqual({
      file: '/test-documents/hart-natural-law-thesis.docx',
      mode: 'reflow',
      zoom: 125,
      pos: 0.35,
    });
  });

  it('strips unknown search keys', () => {
    expect(validateViewerSearch({ file: 'x', extra: 'nope' } as Record<string, unknown>)).toEqual({
      file: 'x',
    });
  });
});

describe('validateStatusSearch', () => {
  it('accepts a11y tab and format filters; drops all/visual defaults', () => {
    expect(validateStatusSearch({ tab: 'a11y' })).toEqual({ tab: 'a11y' });
    expect(validateStatusSearch({ tab: 'ACCESSIBILITY' })).toEqual({ tab: 'a11y' });
    expect(validateStatusSearch({ tab: 'visual' })).toEqual({});
    expect(validateStatusSearch({ format: 'docx' })).toEqual({ format: 'docx' });
    expect(validateStatusSearch({ format: 'ALL' })).toEqual({});
    expect(validateStatusSearch({ format: 'xlsx' })).toEqual({});
  });

  it('accepts sort/dir only when sort is valid; normalizes case', () => {
    expect(validateStatusSearch({ sort: 'ssim', dir: 'asc' })).toEqual({
      sort: 'ssim',
      dir: 'asc',
    });
    expect(validateStatusSearch({ sort: 'TITLE', dir: 'DESC' })).toEqual({
      sort: 'title',
      dir: 'desc',
    });
    expect(validateStatusSearch({ dir: 'asc' })).toEqual({});
    expect(validateStatusSearch({ sort: 'nope' })).toEqual({});
  });
});

describe('createViewerRouter', () => {
  it('resolves index search and updates via navigate', async () => {
    const history = createMemoryHistory({
      initialEntries: ['/?file=samples/test.docx'],
    });
    const router = createViewerRouter(history);
    await router.load();
    const match = router.state.matches.find((m) => m.routeId === '/');
    expect(match?.search.file).toBe('samples/test.docx');

    history.push('/?file=samples/other.odt&mode=reflow');
    await router.load();
    const updated = router.state.matches.find((m) => m.routeId === '/');
    expect(updated?.search).toEqual({ file: 'samples/other.odt', mode: 'reflow' });
  });

  it('matches the sample route and resolves showcase ids', async () => {
    expect(resolveSamplePath('test1.docx')).toBe('/test-documents/test1.docx');

    const history = createMemoryHistory({
      initialEntries: ['/sample/test1.docx'],
    });
    const router = createViewerRouter(history);
    await router.load();
    const sampleMatch = router.state.matches.find((m) => m.routeId === '/sample/$sampleId');
    expect(sampleMatch?.params.sampleId).toBe('test1.docx');
    expect(resolveSamplePath(sampleMatch?.params.sampleId ?? '')).toBe(
      '/test-documents/test1.docx',
    );
  });

  it('matches /status and /status/ with validated search', async () => {
    const history = createMemoryHistory({
      initialEntries: ['/status?format=docx&sort=ssim&dir=asc'],
    });
    const router = createViewerRouter(history);
    await router.load();
    const match = router.state.matches.find((m) => m.routeId === '/status');
    expect(match?.search).toEqual({ format: 'docx', sort: 'ssim', dir: 'asc' });

    history.push('/status/?tab=a11y');
    await router.load();
    const slash = router.state.matches.find((m) => m.routeId === '/status');
    expect(slash?.search).toEqual({ tab: 'a11y' });

    history.push('/status?sort=ssim&dir=desc');
    await router.load();
    const sorted = router.state.matches.find((m) => m.routeId === '/status');
    expect(sorted?.search).toEqual({ sort: 'ssim', dir: 'desc' });
  });

  it('registers a default not-found fallback and rejects unknown sample ids', async () => {
    const router = createViewerRouter(
      createMemoryHistory({
        initialEntries: ['/'],
      }),
    );
    expect(router.options.defaultNotFoundComponent).toBeTypeOf('function');
    expect(resolveSamplePath('not-a-real-sample.docx')).toBeUndefined();
  });
});