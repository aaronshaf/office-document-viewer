import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
  type PdfDocumentIR,
  type PresentationIR,
} from '@office-document-viewer/core';
import { exportAccessibleEpub, renderAccessibleHtmlDocument } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const loadDoc = (name: string) => parseDocument(new Uint8Array(readFileSync(resolve(TEST_DOCS, name))));

function para(children: InlineNode[], extra: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children, ...extra };
}
const text = (t: string, style: Record<string, unknown> = {}): InlineNode => ({
  kind: 'text',
  text: t,
  style: style as never,
});
const heading = (level: 1 | 2 | 3 | 4 | 5 | 6, t: string): ParagraphBlock =>
  para([text(t)], { headingLevel: level });

const PNG_1x1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')
    .split('')
    .map((c) => c.charCodeAt(0)),
);

function flowDoc(blocks: BlockNode[], overrides: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: { title: 'Quarterly <Report> & "Notes"', author: 'Ada Lovelace', language: 'en-US' },
    fonts: [],
    detectedScripts: ['Latin'],
    assets: { img1: { id: 'img1', mimeType: 'image/png', bytes: PNG_1x1 } },
    diagnostics: [],
    sections: [{ id: 's1', pageSetup: {} as never, blocks }],
    footnotes: {},
    ...overrides,
  };
}

const MATHML =
  '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><mi>x</mi><mo>=</mo><mfrac><mn>1</mn><mn>2</mn></mfrac></math>';

function richFlowDoc(): FlowDocumentIR {
  return flowDoc(
    [
      heading(1, 'Introduction'),
      para([text('Hello '), text('bold', { bold: true }), text(' world'), { kind: 'footnoteRef', noteId: '7', noteKind: 'footnote', marker: '1' }]),
      heading(2, 'Methodology'),
      para([text('Item one')], { list: { listId: 'l', level: 0, ordered: false, markerText: '•' } }),
      para([text('Nested')], { list: { listId: 'l', level: 1, ordered: true, markerText: '1.', start: 1 } }),
      para([text('Item two')], { list: { listId: 'l', level: 0, ordered: false, markerText: '•' } }),
      {
        kind: 'table',
        caption: 'Results',
        description: 'Scores per group',
        columnWidthsPt: [100, 100],
        rows: [
          { isHeader: true, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('')])] }, { colSpan: 1, rowSpan: 1, blocks: [para([text('Score')])] }] },
          { isHeader: false, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('Group A')])] }, { colSpan: 1, rowSpan: 1, blocks: [para([text('42')])] }] },
        ],
      },
      para([{ kind: 'image', assetId: 'img1', alt: 'A tiny red dot', widthPt: 1, heightPt: 1 }]),
      para([text('Figure 1: the dot')], { styleId: 'Caption' }),
      para([{ kind: 'math', display: 'block', mathml: MATHML, fallbackText: 'x = 1/2' }]),
      para([text('See '), { kind: 'hyperlink', href: 'https://example.com/a?b=1&c=2', external: true, children: [text('link')] }, text(' and '), { kind: 'hyperlink', href: 'javascript:alert(1)', external: true, children: [text('evil')] }]),
      heading(3, 'Deep <script>alert(1)</script>'),
    ],
    {
      footnotes: { '7': { id: '7', kind: 'footnote', blocks: [para([text('A footnote body.')])] } },
    },
  );
}

/** Minimal strict XML well-formedness check (balanced tags, quoted attributes, legal entities). */
function assertWellFormedXml(xml: string): void {
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '').replace(/<!doctype[^>]*>/i, '');
  const stack: string[] = [];
  const tagRe = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+(?:="[^"]*")?)*)\s*(\/?)>/g;
  let last = 0;
  for (const m of body.matchAll(tagRe)) {
    const between = body.slice(last, m.index);
    expect(between, `stray '<' in text near ${between.slice(-40)}`).not.toContain('<');
    expect(between.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '')).not.toMatch(/&/);
    last = (m.index ?? 0) + m[0].length;
    const [, closing, name, , selfClose] = m;
    if (closing === '/') {
      expect(stack.pop(), `unbalanced </${name}>`).toBe(name);
    } else if (selfClose !== '/') {
      stack.push(name as string);
    }
  }
  expect(stack, 'unclosed tags').toEqual([]);
  expect(body.slice(last).trim()).toBe('');
}

interface ZipFile {
  readonly name: string;
  readonly method: number;
  readonly extraLen: number;
  readonly offset: number;
  readonly data: Uint8Array;
}

function readZip(bytes: Uint8Array): ZipFile[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: ZipFile[] = [];
  for (let i = 0; i < count; i += 1) {
    expect(dv.getUint32(p, true)).toBe(0x02014b50);
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    expect(dv.getUint32(localOff, true)).toBe(0x04034b50);
    const lNameLen = dv.getUint16(localOff + 26, true);
    const extraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + extraLen;
    out.push({ name, method, extraLen, offset: localOff, data: bytes.subarray(dataStart, dataStart + size) });
    p += 46 + nameLen;
  }
  return out;
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

describe('renderAccessibleHtmlDocument — Flow', () => {
  const html = renderAccessibleHtmlDocument(richFlowDoc());

  it('emits the accessible document shell (lang/dir, skip link, banner, TOC nav, main landmark)', () => {
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<html lang="en-US" dir="ltr">');
    expect(html).toContain('<a class="skip-link" href="#main">Skip to main content</a>');
    expect(html).toContain('<header class="doc-header">');
    expect(html).toContain('<nav aria-label="Table of contents" id="toc">');
    expect(html).toContain('<main id="main" tabindex="-1">');
    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).toContain('prefers-reduced-motion');
    // Metadata is escaped, never injected.
    expect(html).toContain('<title>Quarterly &lt;Report&gt; &amp; &quot;Notes&quot;</title>');
    expect(html).toContain('Ada Lovelace');
  });

  it('is self-contained: no scripts, no external URLs, strict CSP', () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/(?:src|href)="https?:\/\/(?!example\.com)/);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('<link');
    // The malicious heading text is escaped, the javascript: link is dropped.
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('Deep &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('https://example.com/a?b=1&amp;c=2');
  });

  it('keeps semantic headings and builds a nested TOC that links to them', () => {
    expect(html).toMatch(/<h1 id="h-1">Introduction<\/h1>/);
    expect(html).toMatch(/<h2 id="h-2">Methodology<\/h2>/);
    expect(html).toMatch(/<h3 id="h-3">Deep/);
    const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
    expect(nav).toContain('href="#h-1"');
    expect(nav).toContain('href="#h-2"');
    expect(nav).toContain('href="#h-3"');
    // h2 nests inside the h1 entry's sub-list.
    expect(nav).toMatch(/<li><a href="#h-1">Introduction<\/a><ol><li><a href="#h-2">Methodology<\/a><ol><li><a href="#h-3">/);
    // The document title is a <p> because the body already owns the single <h1>.
    expect(html.match(/<h1\b/g)?.length).toBe(1);
    expect(html).toContain('role="doc-title"');
  });

  it('renders inline formatting and nested lists', () => {
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toMatch(/<ul><li>Item one<ol><li>Nested<\/li><\/ol><\/li><li>Item two<\/li><\/ul>/);
  });

  it('renders tables with caption, description and header scopes', () => {
    expect(html).toContain('<table role="table" aria-describedby="tbl-desc-1">');
    expect(html).toContain('<caption>Results</caption>');
    expect(html).toContain('<th scope="col">Score</th>');
    expect(html).toContain('<th scope="row">Group A</th>');
    expect(html).toContain('<td>42</td>');
    expect(html).toContain('<p id="tbl-desc-1" class="table-desc">Scores per group</p>');
  });

  it('renders figure/figcaption with inline base64 image and folds Caption paragraphs', () => {
    expect(html).toMatch(/<figure><img src="data:image\/png;base64,iVBOR[^"]+" alt="A tiny red dot" \/><figcaption>Figure 1: the dot<\/figcaption><\/figure>/);
  });

  it('renders MathML with an accessible alttext', () => {
    expect(html).toMatch(/<math alttext="[^"]+" xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block">/);
    expect(html).toContain('<mfrac>');
  });

  it('wires bidirectional footnote links with DPUB-ARIA roles', () => {
    expect(html).toMatch(/<a href="#fn-7" id="fnref-7" role="doc-noteref" aria-label="Footnote 1"><sup>1<\/sup><\/a>/);
    expect(html).toContain('<section role="doc-endnotes"');
    expect(html).toMatch(/<li id="fn-7" role="doc-footnote">/);
    expect(html).toMatch(/<a href="#fnref-7" role="doc-backlink"/);
    expect(html).toContain('A footnote body.');
    // The notes heading is navigable from the TOC.
    expect(html.slice(html.indexOf('<nav'), html.indexOf('</nav>'))).toContain('Notes');
  });

  it('honours lang/title options and RTL languages', () => {
    const rtl = renderAccessibleHtmlDocument(richFlowDoc(), { title: 'مستند', lang: 'ar' });
    expect(rtl).toContain('<html lang="ar" dir="rtl">');
    expect(rtl).toContain('<title>مستند</title>');
  });

  it('accepts localized labels', () => {
    const fr = renderAccessibleHtmlDocument(richFlowDoc(), {
      lang: 'fr',
      labels: { skipToMain: 'Aller au contenu', tableOfContents: 'Sommaire' },
    });
    expect(fr).toContain('Aller au contenu');
    expect(fr).toContain('aria-label="Sommaire"');
  });

  it('is deterministic', () => {
    expect(renderAccessibleHtmlDocument(richFlowDoc())).toBe(html);
  });

  it('never emits empty headings and drops blank paragraphs', () => {
    const out = renderAccessibleHtmlDocument(flowDoc([heading(2, '   '), para([text(' ')]), para([text('Body')])]));
    expect(out).not.toMatch(/<h2[^>]*>\s*<\/h2>/);
    expect(out).toContain('<p>Body</p>');
  });
});

describe('renderAccessibleHtmlDocument — Presentation', () => {
  const deck: PresentationIR = {
    kind: 'presentation',
    format: 'pptx',
    metadata: { title: 'Deck' },
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 720,
    slideHeightPt: 540,
    slides: [
      {
        index: 0,
        title: 'Kickoff',
        elements: [
          { id: 'a', xPt: 0, yPt: 0, widthPt: 1, heightPt: 1, zIndex: 0, content: { type: 'text', blocks: [para([text('Kickoff')])] } },
          { id: 'b', xPt: 0, yPt: 0, widthPt: 1, heightPt: 1, zIndex: 1, content: { type: 'text', blocks: [para([text('Agenda item')], { list: { listId: 'x', level: 0, ordered: false, markerText: '•' } })] } },
          {
            id: 'c', xPt: 0, yPt: 0, widthPt: 1, heightPt: 1, zIndex: 2,
            content: { type: 'chart', chart: { kind: 'chart', chartKind: 'column', title: 'Sales', categories: ['Q1', 'Q2'], series: [{ name: 'EU', values: [1, 2] }], alt: 'Sales by quarter' } },
          },
        ],
        speakerNotes: [para([text('Remember the demo')])],
      },
    ],
  };
  const html = renderAccessibleHtmlDocument(deck);

  it('turns slides into titled sections without duplicating the title placeholder', () => {
    expect(html).toContain('<section id="slide-1" aria-labelledby="slide-1-title">');
    expect(html).toContain('<h2 id="slide-1-title">Slide 1: Kickoff</h2>');
    expect(html).not.toContain('<p>Kickoff</p>');
    expect(html).toContain('<li>Agenda item</li>');
  });

  it('renders charts as data tables and speaker notes as an aside', () => {
    expect(html).toContain('<figure class="chart"><figcaption>Sales</figcaption>');
    expect(html).toContain('<th scope="col">EU</th>');
    expect(html).toContain('<th scope="row">Q2</th><td>2</td>');
    expect(html).toContain('<aside class="speaker-notes" aria-label="Speaker notes">');
    expect(html).toContain('Remember the demo');
  });
});

describe('renderAccessibleHtmlDocument — PDF (pdf-a11y inferred blocks)', () => {
  const pdf: PdfDocumentIR = {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: { title: 'Untagged scan' },
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        mediaBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        cropBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [],
        paths: [],
        images: [],
        annotations: [],
        blocks: [
          heading(1, 'Inferred Title'),
          para([text('Body text'), { kind: 'footnoteRef', noteId: 'pdf-fn-1', noteKind: 'footnote', marker: '1' }]),
          {
            kind: 'table',
            columnWidthsPt: [10, 10],
            rows: [
              { isHeader: true, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('A')])] }, { colSpan: 1, rowSpan: 1, blocks: [para([text('B')])] }] },
              { isHeader: false, cantSplit: false, cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([text('1')])] }, { colSpan: 1, rowSpan: 1, blocks: [para([text('2')])] }] },
            ],
          },
          para([text('1 The footnote text')], { styleId: 'FootnoteText' }),
        ],
        inferredFigures: [
          { id: 'f1', kind: 'chart', rect: { x0: 0, y0: 0, x1: 1, y1: 1 }, summary: 'Inferred bar chart: sales rise', caption: 'Figure 2', blockIndex: 2 },
        ],
      },
      {
        pageNumber: 2,
        widthPt: 612,
        heightPt: 792,
        mediaBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        cropBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [
          { text: 'Loose', xPt: 0, yPt: 10, fontSizePt: 10 },
          { text: 'words', xPt: 30, yPt: 10, fontSizePt: 10 },
        ],
        paths: [],
        images: [],
        annotations: [],
        blocks: [],
      },
    ],
  };
  const html = renderAccessibleHtmlDocument(pdf);

  it('uses reconstructed blocks: headings, tables, figures, footnotes and page-break markers', () => {
    expect(html).toContain('<h1 id="h-1">Inferred Title</h1>');
    expect(html).toContain('<th scope="col">A</th>');
    expect(html).toContain('<figure class="inferred-figure"><p>Inferred bar chart: sales rise</p><figcaption>Figure 2</figcaption></figure>');
    expect(html).toContain('role="doc-pagebreak"');
    expect(html).toContain('aria-label="Page 2"');
    expect(html).toMatch(/<a href="#fn-p1-1" id="fnref-p1-1" role="doc-noteref"/);
    expect(html).toMatch(/<aside id="fn-p1-1" role="doc-footnote"/);
    expect(html).toContain('href="#fnref-p1-1" role="doc-backlink"');
    // The figure is spliced at its reading-order slot (block 2): after the body paragraph, before the table.
    const figAt = html.indexOf('<figure class="inferred-figure"');
    expect(html.indexOf('Body text')).toBeLessThan(figAt);
    expect(figAt).toBeLessThan(html.indexOf('<table role="table">'));
  });

  it('falls back to ordered text spans for pages without blocks', () => {
    expect(html).toContain('<p>Loose words</p>');
  });
});

describe('renderAccessibleHtmlDocument — real fixtures', () => {
  it.each(['english-en.docx', 'lo-equation-captions.docx', 'pandoc-lecture-speaker-notes.pptx', 'oxpt-hebrew-01.docx'])(
    'exports %s as well-formed accessible HTML',
    (name) => {
      const html = renderAccessibleHtmlDocument(loadDoc(name));
      expect(html).toContain('<main id="main"');
      expect(html).not.toMatch(/<script/i);
      expect(html.length).toBeGreaterThan(2000);
    },
  );

  it('exports an untagged PDF with inferred structure (a11y pipeline output)', () => {
    const doc = loadDoc('arxiv-2411-12035-dns-parsing.pdf');
    expect(doc.kind).toBe('pdf');
    const html = renderAccessibleHtmlDocument(doc);
    expect(html).toMatch(/<h[1-6] id="h-1"/);
    expect(html).toContain('role="doc-pagebreak"');
    expect(html).toContain('<nav aria-label="Table of contents"');
  });
});

describe('exportAccessibleEpub', () => {
  const bytes = exportAccessibleEpub(richFlowDoc(), { author: 'Ada Lovelace', modified: '2026-01-02T03:04:05Z' });
  const files = readZip(bytes);
  const byName = new Map(files.map((f) => [f.name, f]));

  it('writes a valid OCF container: stored mimetype first, no extra field, exact offsets', () => {
    expect(files[0]?.name).toBe('mimetype');
    expect(files[0]?.method).toBe(0);
    expect(files[0]?.extraLen).toBe(0);
    expect(files[0]?.offset).toBe(0);
    expect(decode(files[0]!.data)).toBe('application/epub+zip');
    // EPUB OCF §4.3: "PK\x03\x04" at 0, "mimetype" at 30, content at 38.
    expect(decode(bytes.subarray(30, 38))).toBe('mimetype');
    expect(decode(bytes.subarray(38, 58))).toBe('application/epub+zip');
    expect(files.every((f) => f.method === 0)).toBe(true);
    expect(files.map((f) => f.name)).toEqual([
      'mimetype',
      'META-INF/container.xml',
      'OEBPS/content.opf',
      'OEBPS/nav.xhtml',
      'OEBPS/content.xhtml',
      'OEBPS/style.css',
      'OEBPS/images/img-1.png',
    ]);
    expect(decode(byName.get('META-INF/container.xml')!.data)).toContain('full-path="OEBPS/content.opf"');
  });

  it('declares schema.org accessibility metadata and a manifest/spine', () => {
    const opf = decode(byName.get('OEBPS/content.opf')!.data);
    expect(opf).toContain('<package xmlns="http://www.idpf.org/2007/opf" version="3.0"');
    expect(opf).toContain('<meta property="schema:accessMode">textual</meta>');
    expect(opf).toContain('<meta property="schema:accessMode">visual</meta>');
    for (const feature of ['structuralNavigation', 'MathML', 'readingOrder', 'tableOfContents', 'alternativeText']) {
      expect(opf).toContain(`<meta property="schema:accessibilityFeature">${feature}</meta>`);
    }
    expect(opf).toContain('<meta property="schema:accessibilitySummary">');
    expect(opf).toContain('<meta property="dcterms:modified">2026-01-02T03:04:05Z</meta>');
    expect(opf).toContain('<dc:creator>Ada Lovelace</dc:creator>');
    expect(opf).toContain('<dc:language>en-US</dc:language>');
    expect(opf).toContain('properties="nav"');
    expect(opf).toContain('properties="mathml"');
    expect(opf).toContain('media-type="image/png"');
    expect(opf).toContain('<spine><itemref idref="content" /></spine>');
    expect(opf).toMatch(/<dc:identifier id="pub-id">urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}</);
  });

  it('ships a nav document with epub:type="toc" and a well-formed XHTML content document', () => {
    const nav = decode(byName.get('OEBPS/nav.xhtml')!.data);
    expect(nav).toContain('<nav epub:type="toc"');
    expect(nav).toContain('href="content.xhtml#h-2"');
    const content = decode(byName.get('OEBPS/content.xhtml')!.data);
    expect(content).toContain('xmlns="http://www.w3.org/1999/xhtml"');
    expect(content).toContain('xmlns:epub="http://www.idpf.org/2007/ops"');
    expect(content).toContain('epub:type="noteref"');
    expect(content).toContain('epub:type="footnote"');
    expect(content).toContain('src="images/img-1.png"');
    expect(content).not.toContain('data:image');
    expect(content).not.toMatch(/<script/i);
    assertWellFormedXml(content);
    assertWellFormedXml(nav);
    assertWellFormedXml(decode(byName.get('OEBPS/content.opf')!.data));
    assertWellFormedXml(decode(byName.get('META-INF/container.xml')!.data));
  });

  it('packages the image bytes unchanged', () => {
    expect(Array.from(byName.get('OEBPS/images/img-1.png')!.data)).toEqual(Array.from(PNG_1x1));
  });

  it('is deterministic when modified is supplied', () => {
    const again = exportAccessibleEpub(richFlowDoc(), { author: 'Ada Lovelace', modified: '2026-01-02T03:04:05Z' });
    expect(Buffer.from(again).equals(Buffer.from(bytes))).toBe(true);
  });

  it('exports a real DOCX and an untagged PDF as EPUB with a page list for PDFs', () => {
    const docx = readZip(exportAccessibleEpub(loadDoc('english-en.docx'), { modified: '2026-01-01T00:00:00Z' }));
    assertWellFormedXml(decode(docx.find((f) => f.name === 'OEBPS/content.xhtml')!.data));

    const pdfFiles = readZip(exportAccessibleEpub(loadDoc('arxiv-2411-12035-dns-parsing.pdf'), { modified: '2026-01-01T00:00:00Z' }));
    const nav = decode(pdfFiles.find((f) => f.name === 'OEBPS/nav.xhtml')!.data);
    const opf = decode(pdfFiles.find((f) => f.name === 'OEBPS/content.opf')!.data);
    expect(nav).toContain('epub:type="page-list"');
    expect(opf).toContain('pageBreakMarkers');
    const content = decode(pdfFiles.find((f) => f.name === 'OEBPS/content.xhtml')!.data);
    assertWellFormedXml(content);
  });

  it('keeps a valid TOC even when the document has no headings', () => {
    const plain = readZip(exportAccessibleEpub(flowDoc([para([text('Just text')])]), { modified: '2026-01-01T00:00:00Z' }));
    const nav = decode(plain.find((f) => f.name === 'OEBPS/nav.xhtml')!.data);
    expect(nav).toContain('href="content.xhtml#main"');
    assertWellFormedXml(nav);
  });
});
