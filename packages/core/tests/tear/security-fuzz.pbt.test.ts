import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import { DocumentParseError, parseDocument, parseXml, readArchive, sanitizeHref } from '../../src/index.js';

/** Runs `fn`; anything thrown must be a typed DocumentParseError (never a raw crash). */
function expectOnlyParseError(label: string, fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof DocumentParseError) {
      expect(typeof error.code).toBe('string');
      return;
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(`${label} threw an untyped error: ${detail}`);
  }
}

const bytesGen = gen
  .array(gen.int({ min: 0, max: 255 }), { maxLength: 64 })
  .map((a) => Uint8Array.from(a));

/** Bytes that start like a ZIP so the archive reader goes past the signature check. */
const zipishGen = gen
  .array(gen.int({ min: 0, max: 255 }), { maxLength: 96 })
  .map((a) => Uint8Array.from([0x50, 0x4b, 0x03, 0x04, ...a]));

const ENTRY_NAMES = [
  '[Content_Types].xml',
  '_rels/.rels',
  'word/document.xml',
  'word/_rels/document.xml.rels',
  '../evil.xml',
  '..\\evil.xml',
  'word/../../evil.xml',
  '/abs/evil.xml',
  'C:/evil.xml',
  'c:evil.xml',
  'a\0b.xml',
  'word//document.xml',
  'WORD/DOCUMENT.XML',
  'word/media/image1.png',
  'dir/',
  '',
] as const;

const XML_SNIPPETS = [
  '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
  '<a><b></a></b>',
  '<a',
  '<a b="1" b="2"/>',
  '<a><![CDATA[x</a>',
  '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>',
  '<a>&#xFFFFFFFF;&#0;&bogus;</a>',
  '<x:a/>',
  '<a xmlns:x="">&amp;<x:b/></a>',
  '',
  '\ufeff<a/>',
  '<a>\u0000</a>',
] as const;

const entryGen = gen.record({
  name: gen.constantFrom(...ENTRY_NAMES),
  data: gen.oneOf(
    gen.constantFrom(...XML_SNIPPETS).map((s) => new TextEncoder().encode(s)),
    bytesGen,
  ),
});

/** Real, well-formed ZIPs with adversarial entry names, optionally corrupted afterwards. */
const zipGen = gen
  .tuple(
    gen.array(entryGen, { maxLength: 5 }),
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 0, max: 400 }),
    gen.int({ min: 0, max: 255 }),
  )
  .map(([entries, mode, pos, val]) => {
    const files: Record<string, Uint8Array> = {};
    for (const e of entries) files[e.name] = e.data;
    let zip: Uint8Array;
    try {
      zip = zipSync(files);
    } catch {
      return Uint8Array.of(0x50, 0x4b);
    }
    if (mode === 1 && zip.length > 0) return zip.slice(0, pos % zip.length); // truncation
    if (mode === 2 && zip.length > 0) {
      const c = zip.slice(); // single byte flip
      c[pos % c.length] = val;
      return c;
    }
    if (mode === 3 && zip.length > 4) {
      const c = zip.slice(); // corrupt the tail (end-of-central-directory area)
      c[c.length - 1 - (pos % Math.min(c.length, 24))] = val;
      return c;
    }
    return zip;
  });

const nestedXmlGen = gen
  .tuple(
    gen.int({ min: 0, max: 400 }),
    gen.constantFrom('a', 'w:p', 'x:y', 'p:q'),
    gen.bool(),
    gen.bool(),
  )
  .map(([depth, tag, closeAll, withText]) => {
    const open = `<${tag}>`.repeat(depth);
    const close = closeAll ? `</${tag}>`.repeat(depth) : `</${tag}>`.repeat(Math.max(0, depth - 1));
    return `${open}${withText ? 'text&amp;' : ''}${close}`;
  });

const deepXml = gen.int({ min: 1000, max: 20000 }).map((n) => `${'<a>'.repeat(n)}${'</a>'.repeat(n)}`);

const arbitraryXmlGen = gen.oneOf(
  gen.constantFrom(...XML_SNIPPETS),
  gen.string({ maxLength: 80 }),
  gen
    .array(gen.constantFrom('<', '>', '/', '"', "'", '=', ' ', 'a', ':', '&', ';', '!', '-', '?', '[', ']'), {
      maxLength: 60,
    })
    .map((a) => a.join('')),
  nestedXmlGen,
);

const SCHEMES = ['javascript', 'JaVaScRiPt', 'data', 'vbscript', 'file', 'blob', 'https', 'HTTP', 'mailto', 'tel', 'ftp', 'about', 'x'] as const;
const NOISE = ['', ' ', '\t', '\n', '\r', '\0', '\u0001', '\u200b', '\ufeff', '\u2028', '\u00a0', '%0a', '&#x6A;', '\\', '//', '/', '#'] as const;

const hrefGen = gen
  .tuple(
    gen.constantFrom(...NOISE),
    gen.constantFrom(...SCHEMES),
    gen.constantFrom(...NOISE),
    gen.constantFrom(...NOISE),
    gen.constantFrom(':', ':', '', ';', '\u0589'),
    gen.constantFrom(...NOISE),
    gen.string({ maxLength: 12 }),
  )
  .map(([pre, scheme, mid1, mid2, colon, mid3, tail]) => {
    const half = Math.max(1, Math.floor(scheme.length / 2));
    return `${pre}${scheme.slice(0, half)}${mid1}${mid2}${scheme.slice(half)}${colon}${mid3}${tail}`;
  });

const ALLOWED = new Set(['https:', 'http:', 'mailto:', 'tel:']);

/**
 * Independent oracle: the scheme a browser would navigate with. Browsers drop tab/CR/LF anywhere and
 * leading C0/space; anything left that is not a valid scheme resolves as a relative URL (inert,
 * reported as the base's `https:`).
 */
function browserScheme(href: string): string {
  if (href.startsWith('#')) return '#';
  // eslint-disable-next-line no-control-regex
  const cleaned = href.replace(/^[\u0000-\u0020]+/, '').replace(/[\t\n\r]/g, '');
  try {
    return new URL(cleaned, 'https://base.invalid/').protocol;
  } catch {
    return 'https:';
  }
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const CT =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const RELS =
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

const BODY_FRAGMENTS = [
  '<w:p><w:r><w:t>hi</w:t></w:r></w:p>',
  '<w:p><w:hyperlink r:id="rId9"><w:r><w:t>x</w:t></w:r></w:hyperlink></w:p>',
  '<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
  '<w:tbl><w:tr><w:tc><w:tbl><w:tr/></w:tbl></w:tc></w:tr></w:tbl>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="99999999999"/><w:numId w:val="-1"/></w:numPr></w:pPr></w:p>',
  '<w:p><w:r><w:drawing/></w:r></w:p>',
  '<w:sectPr><w:pgSz w:w="-5" w:h="abc"/><w:pgMar w:top="1e9"/></w:sectPr>',
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/><w:instrText>HYPERLINK "javascript:alert(1)"</w:instrText></w:r></w:p>',
  '<w:p><w:r><w:t',
  '</w:p>',
] as const;

/** A structurally valid .docx whose document body is adversarial. */
const docxGen = gen
  .tuple(
    gen.array(gen.constantFrom(...BODY_FRAGMENTS), { maxLength: 6 }),
    gen.int({ min: 0, max: 60 }),
  )
  .map(([fragments, nest]) => {
    const body = `${'<w:p>'.repeat(nest)}${fragments.join('')}${'</w:p>'.repeat(nest)}`;
    const doc = `<w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}</w:body></w:document>`;
    const enc = new TextEncoder();
    return zipSync({
      '[Content_Types].xml': enc.encode(CT),
      '_rels/.rels': enc.encode(RELS),
      'word/document.xml': enc.encode(doc),
    });
  });

describe('security fuzzing', () => {
  propTest(
    'parseDocument throws only DocumentParseError for structurally valid docx with adversarial bodies',
    property(docxGen, (zip) => {
      expectOnlyParseError('parseDocument(docx)', () => parseDocument(zip));
    }),
  );

  propTest(
    'parseDocument throws only DocumentParseError for arbitrary bytes',
    property(gen.oneOf(bytesGen, zipishGen), (bytes) => {
      expectOnlyParseError('parseDocument', () => parseDocument(bytes));
    }),
  );

  propTest(
    'parseDocument throws only DocumentParseError for malformed / adversarial ZIPs',
    property(zipGen, (zip) => {
      expectOnlyParseError('parseDocument', () => parseDocument(zip));
    }),
  );

  propTest(
    'readArchive throws only DocumentParseError and never yields unsafe part names',
    property(gen.oneOf(bytesGen, zipishGen, zipGen), (bytes) => {
      try {
        const archive = readArchive(bytes);
        for (const name of archive.parts.keys()) {
          expect(name.startsWith('/')).toBe(false);
          expect(name.includes('\0')).toBe(false);
          expect(name.includes('\\')).toBe(false);
          expect(/^[a-zA-Z]:/.test(name)).toBe(false);
          expect(name.split('/').includes('..')).toBe(false);
        }
      } catch (error) {
        if (!(error instanceof DocumentParseError)) {
          throw new Error(`readArchive untyped error: ${String(error)}`);
        }
      }
    }),
  );

  propTest(
    'path-traversal entry names are always rejected with UNSAFE_PATH',
    property(
      gen.constantFrom('../x', '..\\x', 'a/../../x', '/x', '\\x', 'C:/x', 'z:x', 'a/..', 'x\0y'),
      gen.constantFrom('word/', '', 'a/b/'),
      (name, prefix) => {
        // A prefix only keeps the traversal meaningful for relative names (`word//x` is not absolute).
        const full = /^[\\/]|^[a-zA-Z]:/.test(name) ? name : `${prefix}${name}`;
        const zip = zipSync({ [full]: new Uint8Array([1, 2, 3]) });
        let thrown: unknown;
        try {
          readArchive(zip);
        } catch (error) {
          thrown = error;
        }
        // `zipSync` may refuse some names itself; when it produced an archive, it must be rejected.
        expect(thrown).toBeInstanceOf(DocumentParseError);
        expect((thrown as DocumentParseError).code).toBe('UNSAFE_PATH');
      },
    ),
  );

  propTest(
    'parseXml throws only DocumentParseError for arbitrary and nested XML',
    property(arbitraryXmlGen, (xml) => {
      expectOnlyParseError('parseXml', () => parseXml(xml));
    }),
  );

  propTest(
    'parseXml survives very deep nesting with a typed error or a result',
    { maxRuns: 15 },
    property(deepXml, (xml) => {
      expectOnlyParseError('parseXml(deep)', () => parseXml(xml));
    }),
  );

  propTest(
    'sanitizeHref never returns an unsafe href',
    property(gen.oneOf(hrefGen, gen.string({ maxLength: 40 })), (raw) => {
      const out = sanitizeHref(raw);
      if (out === null) return;
      const scheme = browserScheme(out);
      expect(scheme === '#' || ALLOWED.has(scheme), `unsafe scheme ${scheme} for ${JSON.stringify(out)}`).toBe(true);
      // no control characters survive that a browser could use to disguise a scheme
      // eslint-disable-next-line no-control-regex
      expect(/[\u0000-\u001f\u007f-\u009f]/.test(out)).toBe(false);
    }),
  );

  // Real finding (documented, not fixed here): zero-width characters inside an *allowed* scheme are
  // stripped for validation but the raw string is returned, so a browser sees a relative URL
  // instead of the `mailto:`/`https:` link the sanitizer approved. Inert for XSS, but it breaks
  // the "relative URLs are not allowed" contract. Flips to a failure when src is fixed.
  it('sanitizeHref rejects invisible characters inside an allowed scheme', () => {
    expect(sanitizeHref('mai\u200Blto:x@example.com')).toBeNull();
    expect(sanitizeHref('ht\u200Btps://example.com')).toBeNull();
  });
});
