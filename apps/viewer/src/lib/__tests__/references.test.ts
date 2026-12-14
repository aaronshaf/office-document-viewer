import { describe, expect, it } from 'vitest';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import {
  extractDocumentReferences,
  referencesToBibTeX,
  referencesToCslJson,
  referencesToRIS,
  type ExtractedReference,
} from '../references';

const text = (value: string) => ({ kind: 'text', text: value, style: {} });
const link = (href: string, label: string, external = true) => ({
  kind: 'hyperlink',
  href,
  external,
  children: [text(label)],
});
const para = (...children: unknown[]) => ({ kind: 'paragraph', children });

function flowDoc(
  blocks: unknown[],
  footnotes: Record<string, unknown[]> = {},
): OfficeDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    sections: [{ id: 's1', blocks }],
    footnotes: Object.fromEntries(
      Object.entries(footnotes).map(([id, noteBlocks]) => [
        id,
        { id, kind: 'footnote', blocks: noteBlocks },
      ]),
    ),
  } as unknown as OfficeDocumentIR;
}

describe('extractDocumentReferences', () => {
  it('extracts academic hyperlinks and ignores unrelated or internal links', () => {
    const doc = flowDoc([
      para(link('https://arxiv.org/abs/1706.03762', 'Attention Is All You Need')),
      para(link('https://example.com/blog', 'A blog post')),
      para(link('#bookmark', 'Internal', false)),
      para(link('https://www.nature.com/articles/nature14539', 'Deep learning')),
    ]);
    const refs = extractDocumentReferences(doc);
    expect(refs.map((r) => r.url)).toEqual([
      'https://arxiv.org/abs/1706.03762',
      'https://www.nature.com/articles/nature14539',
    ]);
    expect(refs[0]?.title).toBe('Attention Is All You Need');
  });

  it('extracts DOIs from visible text, trimming trailing punctuation', () => {
    const doc = flowDoc([
      para(text('Smith, J. (2020). A study of things. Nature, 5, 1-9. doi:10.1038/nature12373.')),
      para(text('See also (10.1000/xyz(123)) and 10.1371/journal.pone.0123456, which agrees.')),
    ]);
    const refs = extractDocumentReferences(doc);
    expect(refs.map((r) => r.doi)).toEqual([
      '10.1038/nature12373',
      '10.1000/xyz(123)',
      '10.1371/journal.pone.0123456',
    ]);
    expect(refs[0]?.url).toBe('https://doi.org/10.1038/nature12373');
    expect(refs[0]?.title).toContain('A study of things');
  });

  it('extracts DOIs embedded in hrefs even on non-listed hosts', () => {
    const doc = flowDoc([
      para(link('https://dx.example.org/10.5555/12345678', 'Resolver link')),
    ]);
    const refs = extractDocumentReferences(doc);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.doi).toBe('10.5555/12345678');
    expect(refs[0]?.title).toBe('Resolver link');
  });

  it('deduplicates the same DOI across links, text, case, and footnotes', () => {
    const doc = flowDoc(
      [
        para(link('https://doi.org/10.1038/NATURE12373', 'https://doi.org/10.1038/NATURE12373')),
        para(text('Smith (2020), Real Title. 10.1038/nature12373')),
      ],
      { '1': [para(text('Also https://doi.org/10.1038/nature12373'))] },
    );
    const refs = extractDocumentReferences(doc);
    expect(refs).toHaveLength(1);
    // The bare-identifier title is upgraded to the descriptive citation text.
    expect(refs[0]?.title).toContain('Real Title');
  });

  it('deduplicates URLs that differ only by scheme, www and trailing slash', () => {
    const doc = flowDoc([
      para(link('http://www.jstor.org/stable/123/', 'JSTOR')),
      para(link('https://jstor.org/stable/123', 'JSTOR again')),
    ]);
    expect(extractDocumentReferences(doc)).toHaveLength(1);
  });

  it('walks footnotes, table cells, and presentation slides', () => {
    const table = {
      kind: 'table',
      rows: [{ cells: [{ blocks: [para(link('https://orcid.org/0000-0002-1825-0097', 'ORCID'))] }] }],
    };
    const flow = flowDoc([table], {
      '2': [para(link('https://pubmed.ncbi.nlm.nih.gov/12345/', 'PubMed entry'))],
    });
    expect(extractDocumentReferences(flow).map((r) => r.source)).toEqual(['body', 'footnote']);

    const deck = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      slides: [
        {
          index: 0,
          elements: [
            {
              id: 'e1',
              content: { type: 'text', blocks: [para(text('Ref: 10.1145/3292500.3330701'))] },
            },
          ],
          speakerNotes: [para(link('https://arxiv.org/abs/2005.14165', 'GPT-3'))],
        },
      ],
    } as unknown as OfficeDocumentIR;
    const refs = extractDocumentReferences(deck);
    expect(refs.map((r) => r.id)).toEqual(['doi:10.1145/3292500.3330701', 'url:arxiv.org/abs/2005.14165']);
    expect(refs.every((r) => r.source === 'slide')).toBe(true);
  });

  it('returns nothing when the document has no citations', () => {
    expect(extractDocumentReferences(flowDoc([para(text('Plain prose, no refs.'))]))).toEqual([]);
  });
});

describe('reference export formatters', () => {
  const refs: ExtractedReference[] = [
    {
      id: 'doi:10.1038/nature12373',
      title: 'Smith & Jones: 100% of {things}',
      url: 'https://doi.org/10.1038/nature12373',
      doi: '10.1038/nature12373',
      source: 'body',
    },
    {
      id: 'url:arxiv.org/abs/1706.03762',
      title: 'Attention Is All You Need',
      url: 'https://arxiv.org/abs/1706.03762',
      source: 'body',
    },
  ];

  it('emits BibTeX with @article for DOIs and @misc for plain URLs, escaping specials', () => {
    const bib = referencesToBibTeX(refs);
    expect(bib).toContain('@article{ref1,');
    expect(bib).toContain('doi = {10.1038/nature12373}');
    expect(bib).toContain('title = {Smith \\& Jones: 100\\% of \\{things\\}}');
    expect(bib).toContain('@misc{ref2,');
    expect(bib).toContain('url = {https://arxiv.org/abs/1706.03762}');
    expect(bib.match(/^@/gm)).toHaveLength(2);
    const braceBalance = [...bib.replace(/\\[{}]/g, '')].reduce(
      (n, c) => n + (c === '{' ? 1 : c === '}' ? -1 : 0),
      0,
    );
    expect(braceBalance).toBe(0);
  });

  it('emits RIS records terminated by ER', () => {
    const ris = referencesToRIS(refs);
    const records = ris.split('\n\n');
    expect(records).toHaveLength(2);
    expect(records[0]).toBe(
      [
        'TY  - ELEC',
        'TI  - Smith & Jones: 100% of {things}',
        'DO  - 10.1038/nature12373',
        'UR  - https://doi.org/10.1038/nature12373',
        'ER  - ',
      ].join('\n'),
    );
    expect(records[1]).not.toContain('DO  -');
    expect(records[1]?.endsWith('ER  - ')).toBe(true);
  });

  it('emits parseable CSL-JSON', () => {
    const parsed = JSON.parse(referencesToCslJson(refs)) as Record<string, unknown>[];
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      id: 'ref1',
      type: 'article-journal',
      DOI: '10.1038/nature12373',
      URL: 'https://doi.org/10.1038/nature12373',
    });
    expect(parsed[1]).toMatchObject({ type: 'webpage', title: 'Attention Is All You Need' });
    expect(parsed[1]).not.toHaveProperty('DOI');
  });

  it('formats an empty list as empty output', () => {
    expect(referencesToBibTeX([])).toBe('');
    expect(referencesToRIS([])).toBe('');
    expect(referencesToCslJson([])).toBe('[]');
  });
});
