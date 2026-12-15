import { describe, expect, it } from 'vitest';
import {
  childElements,
  decodeXmlEntities,
  parseXml,
  textContent,
} from '../src/xml/parser.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const LEGACY_ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g;
const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Pre-optimization regex decoder kept as the timing baseline. */
function decodeXmlEntitiesBefore(value: string): string {
  return value.replace(LEGACY_ENTITY_RE, (match: string, body: string) => {
    if (body.charCodeAt(0) === 35) {
      const code =
        body.charCodeAt(1) === 120 ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(code);
    }
    return NAMED[body] ?? match;
  });
}

function buildLargeOoxml(paragraphs: number, payload: string): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<w:document xmlns:w="${W_NS}">`,
    '<w:body>',
  ];
  for (let i = 0; i < paragraphs; i++) {
    parts.push(`<w:p><w:r><w:t>P${i} ${payload}</w:t></w:r></w:p>`);
  }
  parts.push('</w:body></w:document>');
  return parts.join('');
}

function countLocal(el: ReturnType<typeof parseXml>, localName: string): number {
  let n = el.localName === localName ? 1 : 0;
  for (const child of childElements(el)) {
    n += countLocal(child, localName);
  }
  return n;
}

describe('xml large-document parser performance', () => {
  it('preserves entity, namespace, DOCTYPE, and error semantics on a mixed fixture', () => {
    const xml = [
      '\uFEFF<?xml version="1.0"?>',
      '<!DOCTYPE doc [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> <!ENTITY laugh "&laugh;&laugh;"> ]>',
      '<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main" xml:space="preserve">',
      '<w:p><!-- comment --><w:r><w:t>A &amp; B &#65; C</w:t></w:r></w:p>',
      '<w:p><w:r><w:t><![CDATA[raw <&>]]></w:t></w:r></w:p>',
      '<empty/>',
      '</w:document>',
    ].join('');

    const root = parseXml(xml, 'word/document.xml');
    expect(root.ns).toBe(W_NS);
    expect(root.localName).toBe('document');
    const paragraphs = childElements(root, W_NS, 'p');
    expect(paragraphs).toHaveLength(2);
    expect(textContent(paragraphs[0]!)).toBe('A & B A C');
    expect(textContent(paragraphs[1]!)).toBe('raw <&>');
    expect(xml).toContain('ENTITY xxe');
    expect(textContent(root)).not.toContain('passwd');
    expect(textContent(root)).not.toContain('&laugh;');

    expect(() => parseXml('<a></b>')).toThrow(/Mismatched closing tag/);
    expect(() => parseXml('<a><b><c>' + '<d>'.repeat(260) + '</d>'.repeat(260))).toThrow(/maximum depth/);
  });

  it('decodeXmlEntities matches the legacy regex decoder and is faster on entity-free text', () => {
    const corpus = [
      '',
      'plain text',
      'A &amp; B &#65; &#x42; &lt; &gt; &quot; &apos; &unknown; &#0; &#xD800;',
      'tail &',
      '&amp;lt;',
    ];
    for (const sample of corpus) {
      expect(decodeXmlEntities(sample)).toBe(decodeXmlEntitiesBefore(sample));
    }

    const plain = 'The quick brown fox jumps over the lazy dog. '.repeat(80_000);
    expect(plain.includes('&')).toBe(false);
    expect(plain.length).toBeGreaterThan(3_000_000);

    const warmupAfter = decodeXmlEntities(plain);
    const warmupBefore = decodeXmlEntitiesBefore(plain);
    expect(warmupAfter).toBe(plain);
    expect(warmupBefore).toBe(plain);

    const t0 = performance.now();
    const before = decodeXmlEntitiesBefore(plain);
    const beforeMs = performance.now() - t0;

    const t1 = performance.now();
    const after = decodeXmlEntities(plain);
    const afterMs = performance.now() - t1;

    expect(before).toBe(plain);
    expect(after).toBe(plain);
    // eslint-disable-next-line no-console
    console.log(
      `decodeXmlEntities entity-free  ~${(plain.length / 1024 / 1024).toFixed(2)} MiB: before ${beforeMs.toFixed(2)}ms, after ${afterMs.toFixed(2)}ms`,
    );
    expect(afterMs).toBeLessThan(beforeMs * 0.85 + 2);
  });

  it('parses a synthetic ~5 MiB OOXML document (~15,000 paragraphs) with identical structure', () => {
    const payload = 'x'.repeat(340);
    const xml = buildLargeOoxml(15_000, payload);
    expect(xml.length).toBeGreaterThan(4_500_000);

    const t0 = performance.now();
    const root = parseXml(xml, 'word/document.xml');
    const parseMs = performance.now() - t0;

    expect(root.localName).toBe('document');
    expect(root.ns).toBe(W_NS);
    const body = childElements(root, W_NS, 'body')[0];
    expect(body).toBeDefined();
    const paragraphs = childElements(body!, W_NS, 'p');
    expect(paragraphs).toHaveLength(15_000);
    expect(countLocal(root, 'p')).toBe(15_000);
    expect(textContent(paragraphs[0]!)).toBe(`P0 ${payload}`);
    expect(textContent(paragraphs[14_999]!)).toBe(`P14999 ${payload}`);

    const t1 = performance.now();
    const again = parseXml(xml, 'word/document.xml');
    const secondMs = performance.now() - t1;
    expect(childElements(childElements(again, W_NS, 'body')[0]!, W_NS, 'p')).toHaveLength(15_000);

    // eslint-disable-next-line no-console
    console.log(
      `parseXml ${xml.length} bytes / 15000 paragraphs: first ${parseMs.toFixed(2)}ms, second ${secondMs.toFixed(2)}ms`,
    );
    expect(parseMs).toBeLessThan(8_000);
    expect(secondMs).toBeLessThan(8_000);
  });
});
