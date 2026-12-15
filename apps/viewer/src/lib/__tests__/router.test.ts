import { createMemoryHistory } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import {
  createViewerRouter,
  resolveSamplePath,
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

  it('strips unknown search keys', () => {
    expect(validateViewerSearch({ file: 'x', extra: 'nope' } as Record<string, unknown>)).toEqual({
      file: 'x',
    });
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