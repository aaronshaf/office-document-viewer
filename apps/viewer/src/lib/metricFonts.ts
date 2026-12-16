import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  OfficeDocumentIR,
  PresentationIR,
} from '@office-document-viewer/core';

export type MetricTwinId =
  | 'arimo'
  | 'caladea'
  | 'carlito'
  | 'cousine'
  | 'crimson-pro'
  | 'eb-garamond'
  | 'fira-sans'
  | 'gelasio'
  | 'inconsolata'
  | 'inter'
  | 'libre-baskerville'
  | 'open-sans'
  | 'stix-two-math'
  | 'stix-two-text'
  | 'tinos';

const METRIC_TWIN_IDS: readonly MetricTwinId[] = [
  'arimo',
  'caladea',
  'carlito',
  'cousine',
  'crimson-pro',
  'eb-garamond',
  'fira-sans',
  'gelasio',
  'inconsolata',
  'inter',
  'libre-baskerville',
  'open-sans',
  'stix-two-math',
  'stix-two-text',
  'tinos',
] as const;

function normalizeFontFamilyName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return '';
  }
  const primary = trimmed.split(',')[0]?.trim() ?? trimmed;
  return primary.replace(/^['"]|['"]$/g, '').toLowerCase();
}

function mapFamilyToMetricTwin(normalized: string): MetricTwinId | null {
  switch (normalized) {
    case 'calibri':
    case 'calibri light':
    case 'carlito':
      return 'carlito';
    case 'cambria':
    case 'caladea':
      return 'caladea';
    case 'times new roman':
    case 'times':
    case 'times-roman':
    case 'timesnewroman':
    case 'timesnewromanpsmt':
    case 'liberation serif':
    case 'freeserif':
    case 'deja vu serif':
    case 'tinos':
      return 'tinos';
    case 'arial':
    case 'arialmt':
    case 'helvetica':
    case 'liberation sans':
    case 'freesans':
    case 'arial narrow':
    case 'arial black':
    case 'deja vu sans':
    case 'dejavu sans':
    case 'tahoma':
    case 'lucida sans':
    case 'lucida sans unicode':
    case 'lucida grande':
    case 'arimo':
      return 'arimo';
    case 'dejavu serif':
      return 'tinos';
    case 'dejavu sans mono':
      return 'cousine';
    case 'source sans pro light':
    case 'source sans pro semibold':
    case 'source sans pro bold':
      return 'inter';
    case 'symbol':
    case 'segoe ui symbol':
      return 'stix-two-math';
    case 'courier new':
    case 'couriernewpsmt':
    case 'courier':
    case 'liberation mono':
    case 'freemono':
    case 'cousine':
      return 'cousine';
    case 'open sans':
    case 'open-sans':
      return 'open-sans';
    case 'consolas':
    case 'inconsolata':
      return 'inconsolata';
    case 'palatino':
    case 'palatino linotype':
    case 'book antiqua':
    case 'crimson pro':
      return 'crimson-pro';
    case 'trebuchet ms':
    case 'fira sans':
      return 'fira-sans';
    case 'baskerville':
    case 'libre baskerville':
      return 'libre-baskerville';
    case 'georgia':
    case 'gelasio':
      return 'gelasio';
    case 'garamond':
    case 'eb garamond':
    case 'eb-garamond':
      return 'eb-garamond';
    case 'aptos':
    case 'aptos display':
    case 'segoe ui':
    case 'inter':
      return 'inter';
    case 'cambria math':
    case 'stix two math':
    case 'stix-two-math':
      return 'stix-two-math';
    case 'stix two text':
    case 'stix-two-text':
    case 'computer modern':
    case 'cmu serif':
    case 'latin modern roman':
    case 'century schoolbook':
    case 'linux libertine g':
    case 'linux libertine':
    case 'source serif pro':
    case 'source serif 4':
      return 'stix-two-text';
    default:
      return null;
  }
}

function collectFromFontFamily(raw: string | undefined, out: Set<MetricTwinId>): void {
  if (raw === undefined || raw.trim() === '') {
    return;
  }
  const twin = mapFamilyToMetricTwin(normalizeFontFamilyName(raw));
  if (twin !== null) {
    out.add(twin);
  }
}

function visitInline(node: InlineNode, out: Set<MetricTwinId>): void {
  switch (node.kind) {
    case 'text':
      collectFromFontFamily(node.style.fontFamily, out);
      return;
    case 'field':
      collectFromFontFamily(node.style.fontFamily, out);
      return;
    case 'hyperlink':
      for (const child of node.children) {
        visitInline(child, out);
      }
      return;
    case 'ruby':
      for (const child of node.base) {
        visitInline(child, out);
      }
      return;
    default:
      return;
  }
}

function visitBlocks(blocks: readonly BlockNode[] | undefined, out: Set<MetricTwinId>): void {
  if (blocks === undefined) {
    return;
  }
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      if (block.list?.markerStyle?.fontFamily !== undefined) {
        collectFromFontFamily(block.list.markerStyle.fontFamily, out);
      }
      for (const child of block.children) {
        visitInline(child, out);
      }
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          visitBlocks(cell.blocks, out);
        }
      }
    }
  }
}

function visitFlowDocument(doc: FlowDocumentIR, out: Set<MetricTwinId>): void {
  for (const section of doc.sections) {
    visitBlocks(section.blocks, out);
    const header = section.header;
    if (header !== undefined) {
      visitBlocks(header.defaultBlocks, out);
      visitBlocks(header.firstBlocks, out);
      visitBlocks(header.evenBlocks, out);
    }
    const footer = section.footer;
    if (footer !== undefined) {
      visitBlocks(footer.defaultBlocks, out);
      visitBlocks(footer.firstBlocks, out);
      visitBlocks(footer.evenBlocks, out);
    }
  }
  for (const note of Object.values(doc.footnotes)) {
    visitBlocks(note.blocks, out);
  }
}

function visitPresentation(doc: PresentationIR, out: Set<MetricTwinId>): void {
  for (const slide of doc.slides) {
    for (const element of slide.elements) {
      if (element.content.type === 'text') {
        visitBlocks(element.content.blocks, out);
      } else if (element.content.type === 'table') {
        visitBlocks([element.content.table], out);
      }
    }
    visitBlocks(slide.speakerNotes, out);
  }
}

export function detectMetricTwinFamilies(doc: OfficeDocumentIR): MetricTwinId[] {
  const found = new Set<MetricTwinId>();

  const fontTable = doc.fonts ?? [];
  for (const font of fontTable) {
    collectFromFontFamily(font.name, found);
    if (font.altNames !== undefined) {
      for (const alt of font.altNames) {
        collectFromFontFamily(alt, found);
      }
    }
  }

  if (doc.kind === 'flow') {
    visitFlowDocument(doc, found);
  } else if (doc.kind === 'pdf') {
    for (const page of doc.pages) {
      for (const span of page.textSpans) {
        if (span.fontFamily !== undefined) {
          collectFromFontFamily(span.fontFamily, found);
        }
      }
    }
  } else {
    visitPresentation(doc, found);
  }

  return METRIC_TWIN_IDS.filter((id) => found.has(id));
}

/**
 * Lazy per-family loaders. Each import is a separate CSS chunk, pulled in only when a
 * document references the family. The full (not `latin-*`) CSS files carry every subset
 * (latin-ext, greek, cyrillic, hebrew, vietnamese…) behind `unicode-range`, so browsers fetch
 * a subset's woff2 only when a glyph in that range is actually rendered.
 */
async function defaultMetricFontLoader(id: MetricTwinId): Promise<void> {
  switch (id) {
    case 'carlito':
      await Promise.all([
        import('@fontsource/carlito/400.css'),
        import('@fontsource/carlito/400-italic.css'),
        import('@fontsource/carlito/700.css'),
        import('@fontsource/carlito/700-italic.css'),
      ]);
      break;
    case 'caladea':
      await Promise.all([
        import('@fontsource/caladea/400.css'),
        import('@fontsource/caladea/400-italic.css'),
        import('@fontsource/caladea/700.css'),
        import('@fontsource/caladea/700-italic.css'),
      ]);
      break;
    case 'tinos':
      await Promise.all([
        import('@fontsource/tinos/400.css'),
        import('@fontsource/tinos/400-italic.css'),
        import('@fontsource/tinos/700.css'),
        import('@fontsource/tinos/700-italic.css'),
      ]);
      break;
    case 'arimo':
      await Promise.all([
        import('@fontsource/arimo/400.css'),
        import('@fontsource/arimo/400-italic.css'),
        import('@fontsource/arimo/700.css'),
        import('@fontsource/arimo/700-italic.css'),
      ]);
      break;
    case 'cousine':
      await Promise.all([
        import('@fontsource/cousine/400.css'),
        import('@fontsource/cousine/400-italic.css'),
        import('@fontsource/cousine/700.css'),
        import('@fontsource/cousine/700-italic.css'),
      ]);
      break;
    case 'gelasio':
      await Promise.all([
        import('@fontsource/gelasio/400.css'),
        import('@fontsource/gelasio/400-italic.css'),
        import('@fontsource/gelasio/700.css'),
        import('@fontsource/gelasio/700-italic.css'),
      ]);
      break;
    case 'inter':
      await Promise.all([
        import('@fontsource/inter/400.css'),
        import('@fontsource/inter/400-italic.css'),
        import('@fontsource/inter/700.css'),
        import('@fontsource/inter/700-italic.css'),
      ]);
      break;
    case 'eb-garamond':
      await Promise.all([
        import('@fontsource/eb-garamond/400.css'),
        import('@fontsource/eb-garamond/400-italic.css'),
        import('@fontsource/eb-garamond/700.css'),
        import('@fontsource/eb-garamond/700-italic.css'),
      ]);
      break;
    case 'stix-two-text':
      await Promise.all([
        import('@fontsource/stix-two-text/400.css'),
        import('@fontsource/stix-two-text/400-italic.css'),
        import('@fontsource/stix-two-text/700.css'),
        import('@fontsource/stix-two-text/700-italic.css'),
      ]);
      break;
    case 'crimson-pro':
      await Promise.all([
        import('@fontsource/crimson-pro/400.css'),
        import('@fontsource/crimson-pro/400-italic.css'),
        import('@fontsource/crimson-pro/700.css'),
        import('@fontsource/crimson-pro/700-italic.css'),
      ]);
      break;
    case 'fira-sans':
      await Promise.all([
        import('@fontsource/fira-sans/400.css'),
        import('@fontsource/fira-sans/400-italic.css'),
        import('@fontsource/fira-sans/700.css'),
        import('@fontsource/fira-sans/700-italic.css'),
      ]);
      break;
    case 'libre-baskerville':
      await Promise.all([
        import('@fontsource/libre-baskerville/400.css'),
        import('@fontsource/libre-baskerville/400-italic.css'),
        import('@fontsource/libre-baskerville/700.css'),
        import('@fontsource/libre-baskerville/700-italic.css'),
      ]);
      break;
    case 'open-sans':
      await Promise.all([
        import('@fontsource/open-sans/400.css'),
        import('@fontsource/open-sans/400-italic.css'),
        import('@fontsource/open-sans/700.css'),
        import('@fontsource/open-sans/700-italic.css'),
      ]);
      break;
    case 'inconsolata':
      await Promise.all([
        import('@fontsource/inconsolata/400.css'),
        import('@fontsource/inconsolata/700.css'),
      ]);
      break;
    case 'stix-two-math':
      await import('@fontsource/stix-two-math/400.css');
      break;
    default: {
      const _exhaustive: never = id;
      throw new Error(`Unknown metric font twin: ${String(_exhaustive)}`);
    }
  }
}

const loadCache = new Map<MetricTwinId, Promise<void>>();

/** Clears the default-loader dedupe cache (unit tests only). */
export function resetMetricFontLoadCacheForTests(): void {
  loadCache.clear();
}

export async function ensureMetricFontsForDocument(
  doc: OfficeDocumentIR,
  loader?: (id: MetricTwinId) => Promise<void>,
): Promise<MetricTwinId[]> {
  const families = detectMetricTwinFamilies(doc);
  if (families.length === 0) {
    return families;
  }

  const loadFont = loader ?? defaultMetricFontLoader;
  await Promise.all(
    families.map((id) => {
      let pending = loadCache.get(id);
      if (pending === undefined) {
        pending = loadFont(id);
        loadCache.set(id, pending);
      }
      return pending;
    }),
  );
  return families;
}