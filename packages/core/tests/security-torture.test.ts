import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import {
  loadWasmCrypto,
  WasmCryptoError,
  type WasmCryptoModule,
} from '@office-document-viewer/wasm-crypto';
import {
  collectIRViolations,
  DocumentParseError,
  parseDocument,
  parseXml,
  preprocessMce,
  readArchive,
} from '../src/index.js';

const enc = new TextEncoder();

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const CFBF = Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
].join(' ');

const FUZZ_RUNS = Math.max(100, Number.parseInt(process.env.SECURITY_FUZZ_RUNS ?? '120', 10) || 120);
const FUZZ_SEED = process.env.SECURITY_FUZZ_SEED ? Number.parseInt(process.env.SECURITY_FUZZ_SEED, 10) : undefined;

const XSS_NEEDLES = ['<script', 'javascript:', 'onerror=', 'onload=', 'expression(', 'url(http'] as const;

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function expectTypedParseError(label: string, fn: () => unknown, code?: DocumentParseError['code']): DocumentParseError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `${label} did not throw`).toBeInstanceOf(DocumentParseError);
  const err = caught as DocumentParseError;
  if (code !== undefined) expect(err.code, `${label} code`).toBe(code);
  return err;
}

function expectParseSafe(label: string, bytes: Uint8Array): void {
  try {
    const doc = parseDocument(bytes);
    expect(collectIRViolations(doc), `${label} produced IR violations`).toEqual([]);
  } catch (error) {
    if (error instanceof DocumentParseError) {
      expect(typeof error.code).toBe('string');
      return;
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(`${label} threw an untyped error: ${detail}`);
  }
}

function assertNoXss(html: string, css = ''): void {
  const blob = `${html}\n${css}`;
  for (const needle of XSS_NEEDLES) {
    expect(blob.includes(needle), `rendered output contained ${JSON.stringify(needle)}`).toBe(false);
  }
}

function makeDocx(opts: {
  readonly body: string;
  readonly rootAttrs?: string;
  readonly docRels?: string;
  readonly extraParts?: Record<string, string | Uint8Array>;
  readonly extraOverrides?: string;
}): Uint8Array {
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${opts.extraOverrides ?? ''}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:a="${A}" xmlns:wp="${WP}" xmlns:c="${C}" xmlns:m="${M}" xmlns:mc="${MC}" xmlns:pic="${PIC}" ${opts.rootAttrs ?? ''}><w:body>${opts.body}<w:sectPr/></w:body></w:document>`,
    ),
  };
  if (opts.docRels !== undefined) {
    parts['word/_rels/document.xml.rels'] = strToU8(
      `<?xml version="1.0"?><Relationships xmlns="${REL}">${opts.docRels}</Relationships>`,
    );
  }
  for (const [name, content] of Object.entries(opts.extraParts ?? {})) {
    parts[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(parts);
}

function makeOdt(body: string, extra: Record<string, string | Uint8Array> = {}): Uint8Array {
  const parts: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(
      `<?xml version="1.0"?><office:document-content ${ODF_NS}><office:automatic-styles/><office:body><office:text>${body}</office:text></office:body></office:document-content>`,
    ),
  };
  for (const [name, content] of Object.entries(extra)) {
    parts[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(parts);
}

function makeOdp(pageInner: string): Uint8Array {
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(
      `<?xml version="1.0"?><office:document-content ${ODF_NS}><office:automatic-styles/><office:body><office:presentation><draw:page draw:name="p1">${pageInner}</draw:page></office:presentation></office:body></office:document-content>`,
    ),
  });
}

function makePptx(slideInner: string, slideRels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8(
      `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${slideInner}</p:spTree></p:cSld></p:sld>`,
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(slideRels),
  });
}

function mutateBytes(bytes: Uint8Array, mode: number, pos: number, val: number): Uint8Array {
  if (bytes.length === 0) return bytes;
  if (mode === 0) return bytes.slice(0, Math.max(1, pos % bytes.length));
  const copy = bytes.slice();
  copy[pos % copy.length] = val;
  if (mode === 2 && copy.length > 8) copy[copy.length - 1 - (pos % 8)] ^= 0xff;
  return copy;
}

function pbtOptions(): { numRuns: number; seed?: number } {
  return FUZZ_SEED === undefined || Number.isNaN(FUZZ_SEED) ? { numRuns: FUZZ_RUNS } : { numRuns: FUZZ_RUNS, seed: FUZZ_SEED };
}

describe('ZIP / archive bombs and traversal', () => {
  it('rejects excessive entry counts with ZIP_LIMIT_EXCEEDED', () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 12; i++) entries[`part${i}.xml`] = strToU8('<a/>');
    expectTypedParseError('maxEntries', () => readArchive(zipSync(entries), { maxEntries: 8 }), 'ZIP_LIMIT_EXCEEDED');
  });

  it('enforces maxTotalBytes (uncompressed) before returning parts', () => {
    const zip = zipSync({ 'word/document.xml': strToU8('x'.repeat(400)), 'other.bin': strToU8('y'.repeat(400)) });
    expectTypedParseError('maxTotalBytes', () => readArchive(zip, { maxTotalBytes: 200 }), 'ZIP_LIMIT_EXCEEDED');
  });

  it('rejects extreme compression-ratio zip bombs', () => {
    const zeros = new Uint8Array(1.5 * 1024 * 1024);
    const bomb = zipSync({ 'bomb.bin': zeros }, { level: 9 });
    expect(zeros.length / bomb.length).toBeGreaterThan(100);
    expectTypedParseError('zip bomb', () => readArchive(bomb), 'ZIP_LIMIT_EXCEEDED');
  });

  it.each([
    '../../etc/passwd',
    '..\\windows\\system32',
    'word/../../etc/passwd',
    'a\0b.xml',
  ])('rejects path traversal / NUL name %j', (name) => {
    let zip: Uint8Array | undefined;
    try {
      zip = zipSync({ [name]: strToU8('x') });
    } catch {
      return;
    }
    expectTypedParseError(`path ${name}`, () => readArchive(zip), 'UNSAFE_PATH');
  });

  it('accepts case-colliding duplicate entries without unsafe paths or a crash', () => {
    const zip = zipSync({
      'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>'),
      'WORD/DOCUMENT.XML': strToU8('<evil/>'),
      '[Content_Types].xml': strToU8(`<Types xmlns="${CT}"/>`),
      '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"/>`),
    });
    const archive = readArchive(zip);
    for (const part of archive.parts.keys()) {
      expect(part.includes('\0')).toBe(false);
      expect(part.split('/').includes('..')).toBe(false);
    }
  });

  it('throws a typed INVALID_ZIP for truncated / corrupt central directories', () => {
    const zip = zipSync({ 'a.xml': strToU8('<a/>') });
    expectTypedParseError('truncated zip', () => readArchive(zip.slice(0, 12)), 'INVALID_ZIP');
    const corrupt = zip.slice();
    corrupt[corrupt.length - 1] ^= 0xff;
    corrupt[Math.max(0, corrupt.length - 4)] ^= 0xaa;
    try {
      readArchive(corrupt);
    } catch (error) {
      expect(error).toBeInstanceOf(DocumentParseError);
    }
  });
});

describe('CFBF / encrypted headers', () => {
  it('throws ENCRYPTED_DOCUMENT for any buffer that starts with CFBF magic, including random tails', () => {
    for (const extra of [0, 1, 16, 64, 512]) {
      const bytes = new Uint8Array(8 + extra);
      bytes.set(CFBF);
      if (extra > 0) bytes.set(randomBytes(extra), 8);
      expectTypedParseError(`cfbf+${extra}`, () => parseDocument(bytes), 'ENCRYPTED_DOCUMENT');
    }
  });

  it('truncated CFBF prefixes never crash (typed DocumentParseError)', () => {
    for (let n = 0; n < 8; n++) {
      const bytes = CFBF.slice(0, n);
      expectTypedParseError(`truncated cfbf ${n}`, () => parseDocument(bytes));
    }
  });
});

describe('XML / MCE attacks', () => {
  it('rejects DOCTYPE / XXE / billion-laughs expansion deterministically', () => {
    const xxe = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><a>&xxe;</a>`;
    const laughs = `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;">]><a>&lol3;</a>`;
    const xxeTree = parseXml(xxe);
    const laughsTree = parseXml(laughs);
    const xxeText = xxeTree.children.map((c) => (c.type === 'text' ? c.text : '')).join('');
    const laughsText = laughsTree.children.map((c) => (c.type === 'text' ? c.text : '')).join('');
    expect(xxeText).not.toMatch(/root:|passwd/);
    expect(xxeText).toBe('&xxe;');
    expect(laughsText).toBe('&lol3;');
    expect(laughsText.length).toBeLessThan(20);
  });

  it('bounds 500+ levels of nested XML without a stack overflow', () => {
    const depth = 520;
    const xml = `${'<a>'.repeat(depth)}${'</a>'.repeat(depth)}`;
    expectTypedParseError('deep xml', () => parseXml(xml), 'MALFORMED_XML');
  });

  it('hostile mc:MustUnderstand and unbound / wildcard Ignorable / ProcessContent stay typed', () => {
    const ns = `xmlns:w="${W}" xmlns:mc="${MC}" xmlns:zz="urn:example:unknown" xmlns:ext="urn:example:ext"`;
    expectTypedParseError('MustUnderstand unknown', () =>
      preprocessMce(parseXml(`<w:body ${ns}><w:p mc:MustUnderstand="zz">x</w:p></w:body>`)),
    );
    expectTypedParseError('MustUnderstand unbound', () =>
      preprocessMce(parseXml(`<w:body xmlns:w="${W}" xmlns:mc="${MC}"><w:p mc:MustUnderstand="ghost">x</w:p></w:body>`)),
    );
    expectTypedParseError('Ignorable unbound', () =>
      preprocessMce(parseXml(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" mc:Ignorable="ghost"><w:p/></w:body>`)),
    );
    expectTypedParseError('Ignorable names mc', () =>
      preprocessMce(parseXml(`<w:body ${ns} mc:Ignorable="mc"><w:p/></w:body>`)),
    );
    const cyclic = preprocessMce(
      parseXml(
        `<w:body ${ns} mc:Ignorable="ext zz" mc:ProcessContent="ext:* zz:* ghost:*"><ext:wrap><zz:inner><ext:wrap><w:p>ok</w:p></ext:wrap></zz:inner></ext:wrap></w:body>`,
      ),
    );
    expect(JSON.stringify(cyclic)).toContain('ok');
  });
});

describe('HTML / CSS / SVG / MathML XSS torture', () => {
  const hostileText = '<script>alert(1)</script><img src=x onerror=alert(1) onload=x>';
  const hrefs = [
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    'javascript\u0000:alert(1)',
    '  javascript:alert(1)',
  ];

  function renderSafe(bytes: Uint8Array): void {
    const doc = parseDocument(bytes);
    expect(collectIRViolations(doc)).toEqual([]);
    const reflow = renderDocumentToHtml(doc, { mode: 'reflow' });
    const sheet = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    assertNoXss(reflow.html, reflow.css);
    assertNoXss(sheet.html, sheet.css);
  }

  it('sanitizes hostile paragraph, hyperlink, bookmark, comment, author, tooltip, math, chart, and SVG payloads in DOCX', () => {
    const rels = hrefs
      .map((href, i) => `<Relationship Id="rIdH${i}" Type="${R}/hyperlink" Target="${xmlEscape(href)}" TargetMode="External"/>`)
      .join('');
    const hyperlinkParas = hrefs
      .map((href, i) => `<w:p><w:hyperlink r:id="rIdH${i}" w:tooltip="${xmlEscape(href)}"><w:r><w:t>${xmlEscape(href)}</w:t></w:r></w:hyperlink></w:p>`)
      .join('');
    const body = `
      <w:p><w:bookmarkStart w:id="1" w:name="${xmlEscape(hostileText)}"/><w:r><w:t>${xmlEscape(hostileText)}</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>
      ${hyperlinkParas}
      <w:p><w:commentRangeStart w:id="0"/><w:r><w:t>c</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>
      <w:p><m:oMath><m:r><m:t>${xmlEscape(hostileText)}</m:t></m:r></m:oMath></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="9" name="${xmlEscape(hostileText)}" descr="${xmlEscape(hostileText)}"/><a:graphic><a:graphicData uri="${C}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
    `;
    const chart = `<?xml version="1.0"?><c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${xmlEscape(hostileText)}</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>${xmlEscape(hostileText)}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>${xmlEscape('javascript:alert(1)')}</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
    const comments = `<?xml version="1.0"?><w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="${xmlEscape(hostileText)}" w:initials="xx"><w:p><w:r><w:t>${xmlEscape(hostileText)}</w:t></w:r></w:p></w:comment></w:comments>`;
    renderSafe(
      makeDocx({
        body,
        docRels: `${rels}<Relationship Id="rIdC" Type="${R}/comments" Target="comments.xml"/><Relationship Id="rIdChart" Type="${R}/chart" Target="charts/chart1.xml"/>`,
        extraOverrides:
          '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/><Override PartName="/word/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>',
        extraParts: { 'word/comments.xml': comments, 'word/charts/chart1.xml': chart },
      }),
    );
  });

  it('sanitizes ODF xlink:href, draw:gradient, SVG, MathML script/foreignObject/annotation-xml/on* payloads', () => {
    const math = `<math xmlns="http://www.w3.org/1998/Math/MathML" onload="alert(1)"><script>alert(1)</script><foreignObject><iframe src="javascript:alert(1)"/></foreignObject><annotation-xml encoding="text/html"><script>alert(1)</script></annotation-xml><mi>${xmlEscape(hostileText)}</mi></math>`;
    const body = `
      <text:p>${xmlEscape(hostileText)}<text:a xlink:href="javascript:alert(1)">x</text:a><text:a xlink:href="vbscript:x">y</text:a><text:a xlink:href="data:text/html,z">z</text:a><text:bookmark text:name="${xmlEscape(hostileText)}"/></text:p>
      <draw:frame svg:width="2cm" svg:height="2cm">
        <draw:image xlink:href="javascript:alert(1)"/>
        <svg:title>${xmlEscape(hostileText)}</svg:title>
      </draw:frame>
    `;
    const styles = `<?xml version="1.0"?><office:document-styles ${ODF_NS}><office:styles>
      <draw:gradient draw:name="Evil" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" xlink:href="javascript:alert(1)"/>
    </office:styles></office:document-styles>`;
    renderSafe(makeOdt(body + `<text:p>${math}</text:p>`, { 'styles.xml': styles }));
  });

  it('sanitizes PPTX / ODP hyperlinks and shape titles', () => {
    const pptx = makePptx(
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${xmlEscape(hostileText)}" descr="${xmlEscape(hostileText)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:hlinkClick r:id="rIdH"/></a:rPr><a:t>${xmlEscape(hostileText)}</a:t></a:r></a:p></p:txBody></p:sp>`,
      `<Relationships xmlns="${REL}"><Relationship Id="rIdH" Type="${R}/hyperlink" Target="javascript:alert(1)" TargetMode="External"/></Relationships>`,
    );
    renderSafe(pptx);
    renderSafe(
      makeOdp(
        `<draw:frame><draw:text-box><text:p><text:a xlink:href="javascript:alert(1)">${xmlEscape(hostileText)}</text:a></text:p></draw:text-box></draw:frame>`,
      ),
    );
  });
});

describe('property-based hostile DOCX/ODT/PPTX/ODP mutations', () => {
  const baseDocx = makeDocx({ body: '<w:p><w:r><w:t>ok</w:t></w:r></w:p>' });
  const baseOdt = makeOdt('<text:p>ok</text:p>');
  const basePptx = makePptx('<p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>ok</a:t></a:r></a:p></p:txBody></p:sp>');
  const baseOdp = makeOdp('<draw:frame><draw:text-box><text:p>ok</text:p></draw:text-box></draw:frame>');

  const xmlNoise = fc.constantFrom(
    '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]>',
    '<a><b></a></b>',
    `${'<x>'.repeat(300)}${'</x>'.repeat(300)}`,
    '<w:p mc:MustUnderstand="ghost"/>',
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>mut</w:t></w:r></w:p></w:body></w:document>',
    '',
    '<office:document-content><office:body>',
  );

  const packageArb = fc.tuple(
    fc.constantFrom(baseDocx, baseOdt, basePptx, baseOdp),
    fc.integer({ min: 0, max: 3 }),
    fc.integer({ min: 0, max: 10_000 }),
    fc.integer({ min: 0, max: 255 }),
    xmlNoise,
    fc.boolean(),
  );

  it(`never crashes on ${FUZZ_RUNS}+ hostile package mutations`, () => {
    fc.assert(
      fc.property(packageArb, ([base, mode, pos, val, noise, injectXml]) => {
        let bytes = mutateBytes(base, mode, pos, val);
        if (injectXml && bytes.length > 30) {
          const noiseBytes = enc.encode(noise);
          const out = new Uint8Array(bytes.length + noiseBytes.length);
          const at = pos % bytes.length;
          out.set(bytes.subarray(0, at), 0);
          out.set(noiseBytes, at);
          out.set(bytes.subarray(at), at + noiseBytes.length);
          bytes = out;
        }
        expectParseSafe('mutated package', bytes);
      }),
      pbtOptions(),
    );
  });
});

const wasmPath = fileURLToPath(new URL('../../wasm-crypto/wasm/odv_wasm_crypto.wasm', import.meta.url));
const wasmBytes = ((): Uint8Array | undefined => {
  try {
    return readFileSync(wasmPath);
  } catch {
    return undefined;
  }
})();

describe.skipIf(wasmBytes === undefined)('Rust WASM C-ABI boundary torture', () => {
  let mod: WasmCryptoModule;

  beforeAll(async () => {
    mod = await loadWasmCrypto(wasmBytes!);
    expect(mod.memory).toBeInstanceOf(WebAssembly.Memory);
  });

  function expectWasmError(label: string, fn: () => unknown): void {
    let caught: unknown;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    expect(caught, `${label} did not throw`).toBeInstanceOf(WasmCryptoError);
    const msg = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
    expect(msg.toLowerCase()).not.toMatch(/unreachable|memory access|out of bounds/);
  }

  it('invalid / zero / huge lengths, truncated ciphertext, bad IV/nonce, flipped GCM tags, and bad PKCS#7 stay typed', () => {
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const nonce = randomBytes(12);
    const plain = Buffer.from('pkcs7-padding-probe!!!!');
    const cbc = createCipheriv('aes-256-cbc', key, iv);
    const cbcCt = Buffer.concat([cbc.update(plain), cbc.final()]);
    const gcm = createCipheriv('aes-256-gcm', key, nonce);
    const gcmCt = Buffer.concat([gcm.update(Buffer.from('gcm')), gcm.final(), gcm.getAuthTag()]);

    expectWasmError('empty key cbc', () =>
      mod.decryptAes256Cbc({ key: new Uint8Array(), iv: new Uint8Array(iv), ciphertext: new Uint8Array(cbcCt) }),
    );
    expectWasmError('zero iv cbc', () =>
      mod.decryptAes256Cbc({ key: new Uint8Array(key), iv: new Uint8Array(), ciphertext: new Uint8Array(cbcCt) }),
    );
    expectWasmError('short iv', () =>
      mod.decryptAes256Cbc({ key: new Uint8Array(key), iv: new Uint8Array(7), ciphertext: new Uint8Array(cbcCt) }),
    );
    expectWasmError('truncated cbc', () =>
      mod.decryptAes256Cbc({ key: new Uint8Array(key), iv: new Uint8Array(iv), ciphertext: new Uint8Array(cbcCt.subarray(0, 7)) }),
    );
    const badPad = new Uint8Array(cbcCt);
    badPad[badPad.length - 1] ^= 0xff;
    expectWasmError('bad pkcs7', () =>
      mod.decryptAes256Cbc({ key: new Uint8Array(key), iv: new Uint8Array(iv), ciphertext: badPad, unpadPkcs7: true }),
    );
    expectWasmError('empty gcm', () =>
      mod.decryptAes256Gcm({ key: new Uint8Array(key), nonce: new Uint8Array(nonce), ciphertextWithTag: new Uint8Array() }),
    );
    expectWasmError('short gcm tag', () =>
      mod.decryptAes256Gcm({ key: new Uint8Array(key), nonce: new Uint8Array(nonce), ciphertextWithTag: new Uint8Array(15) }),
    );
    expectWasmError('bad nonce len', () =>
      mod.decryptAes256Gcm({ key: new Uint8Array(key), nonce: new Uint8Array(11), ciphertextWithTag: new Uint8Array(gcmCt) }),
    );
    const flipped = new Uint8Array(gcmCt);
    flipped[flipped.length - 1] ^= 0x01;
    expectWasmError('flipped gcm tag', () =>
      mod.decryptAes256Gcm({ key: new Uint8Array(key), nonce: new Uint8Array(nonce), ciphertextWithTag: flipped }),
    );
    expectWasmError('blowfish empty', () =>
      mod.decryptBlowfishCfb({ key: new Uint8Array(), iv: new Uint8Array(8), ciphertext: new Uint8Array(16) }),
    );
    expectWasmError('pbkdf2 zero key', () =>
      mod.derivePbkdf2({ password: new Uint8Array(), salt: new Uint8Array(), iterations: 0, keyLen: 0, hash: 'sha256' }),
    );
    expectWasmError('argon2 huge memory', () =>
      mod.deriveArgon2id({
        password: new Uint8Array(1),
        salt: new Uint8Array(8),
        iterations: 1,
        memoryKiB: 0,
        lanes: 0,
        keyLen: 32,
      }),
    );
    const huge = new Uint8Array(64 * 1024);
    expectWasmError('gcm huge truncated-looking ct with tiny nonce', () =>
      mod.decryptAes256Gcm({ key: new Uint8Array(key), nonce: new Uint8Array(1), ciphertextWithTag: huge }),
    );
  });

  it('property-fuzzes decrypt entry points without WASM traps', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }),
        fc.uint8Array({ minLength: 0, maxLength: 24 }),
        fc.uint8Array({ minLength: 0, maxLength: 80 }),
        fc.constantFrom('cbc', 'gcm', 'bf') as fc.Arbitrary<'cbc' | 'gcm' | 'bf'>,
        (key, iv, ct, kind) => {
          try {
            if (kind === 'cbc') mod.decryptAes256Cbc({ key, iv, ciphertext: ct, unpadPkcs7: true });
            else if (kind === 'gcm') mod.decryptAes256Gcm({ key, nonce: iv, ciphertextWithTag: ct });
            else mod.decryptBlowfishCfb({ key, iv, ciphertext: ct });
          } catch (error) {
            expect(error).toBeInstanceOf(WasmCryptoError);
            const msg = error instanceof Error ? error.message : String(error);
            expect(msg.toLowerCase()).not.toMatch(/unreachable/);
          }
        },
      ),
      pbtOptions(),
    );
  });
});
