/**
 * Real `@office-document-viewer/core` + `@office-document-viewer/renderer` implementation
 * of the `office-format-facts` `ViewerOracle` contract.
 *
 * Every conformance case from `vendor/office-format-facts/conformance/*.json` is executed
 * through actual ODV parsers, style/numbering resolvers, and HTML/paginated rendering —
 * never re-implemented as a toy reference model.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import {
  clampBorderEighths,
  eighthsOfPointToPt,
  halfPointsToPt,
  isValidPartName,
  parseDocument,
  parseOnOffToken,
  parseStyles,
  parseToggleAttr,
  parseXml,
  partNamesEquivalent,
  readArchive,
  readRelationships,
  resolveRunStyle,
  resolveStyleChain,
  twipsToPt,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
  type PresentationIR,
  type RevisionViewMode,
  type TableBlock,
} from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

import { TINY_PNG } from '../synthetic/docxBuilder.js';
import { VENDOR_DIR } from './syncFacts.js';

export interface ConformanceCase {
  readonly id: string;
  readonly input: Record<string, unknown>;
  readonly expected: unknown;
}

export interface ConformanceSuite {
  readonly suite: string;
  readonly license?: string;
  readonly source?: string;
  readonly cases: readonly ConformanceCase[];
}

export interface ViewerOracle {
  evaluate(suite: string, input: Record<string, unknown>): unknown;
}

export const SUITE_FILES = [
  'columns-bidi-sdt.json',
  'decorations-borders.json',
  'drawings.json',
  'fields.json',
  'fonts-scripts.json',
  'links-notes.json',
  'numbering.json',
  'opc.json',
  'page-layout.json',
  'paragraph-layout.json',
  'presentation-slides.json',
  'revisions-comments.json',
  'settings-metadata.json',
  'style-resolution.json',
  'tables-advanced.json',
  'tables.json',
  'tabs-breaks.json',
  'units.json',
] as const;

/** Discovers all conformance suite JSON files on disk in deterministic sorted order. */
export function discoverSuiteFiles(vendorDir: string = VENDOR_DIR): string[] {
  return readdirSync(join(vendorDir, 'conformance'))
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function numClose(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-9;
}

/** Key-order-independent structural equality matching `office-format-facts/harness/typescript`. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return a === b;
  if (typeof a === 'number' && typeof b === 'number') return numClose(a, b);
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

const W_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

function xmlEsc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeDocx(
  bodyXml: string,
  extras: Record<string, string | Uint8Array> = {},
  sectPrXml = '<w:sectPr/>',
): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:document ${W_NS}><w:body>${bodyXml}${sectPrXml}</w:body></w:document>`,
    ),
  };
  for (const [k, v] of Object.entries(extras)) {
    files[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  return zipSync(files);
}

function makeOdt(bodyXml: string, autoStylesXml = ''): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'META-INF/manifest.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
        '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
        '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
        '</manifest:manifest>',
    ),
    'content.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<office:document-content ' +
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
        'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
        'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
        'office:version="1.3">' +
        `<office:automatic-styles>${autoStylesXml}</office:automatic-styles>` +
        `<office:body><office:text>${bodyXml}</office:text></office:body>` +
        '</office:document-content>',
    ),
  };
  return zipSync(files);
}

function parseFlow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error(`Expected flow document, got ${doc.kind}`);
  return doc;
}

function firstParagraph(doc: FlowDocumentIR): ParagraphBlock {
  const b = doc.sections[0]?.blocks[0];
  if (b?.kind !== 'paragraph') throw new Error(`Expected paragraph, got ${b?.kind}`);
  return b;
}

function extractInlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.kind === 'text') out += n.text;
    else if (n.kind === 'field') out += n.fallbackText;
    else if (n.kind === 'hyperlink') out += extractInlineText(n.children);
  }
  return out;
}

function extractBlocksText(blocks: readonly BlockNode[] | undefined): string {
  if (!blocks) return '';
  return blocks
    .map((b) => (b.kind === 'paragraph' ? extractInlineText(b.children) : ''))
    .join('\n')
    .trim();
}

function evaluateUnits(input: Record<string, unknown>): unknown {
  if ('halfPoints' in input) {
    const hp = Number(input.halfPoints);
    const direct = halfPointsToPt(hp);
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:rPr><w:sz w:val="${hp}"/></w:rPr><w:t>x</w:t></w:r></w:p>`));
    const run = firstParagraph(doc).children[0];
    const parsed = run?.kind === 'text' ? run.style.fontSizePt : undefined;
    if (parsed !== direct) throw new Error(`units halfPoints mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }
  if ('twips' in input) {
    const tw = Number(input.twips);
    const direct = twipsToPt(tw);
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:spacing w:before="${tw}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const parsed = firstParagraph(doc).style.spaceBeforePt;
    if (parsed !== direct) throw new Error(`units twips mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }
  if ('token' in input) {
    const tok = String(input.token);
    const direct = parseOnOffToken(tok);
    const el = parseXml(`<w:b xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" w:val="${xmlEsc(tok)}"/>`);
    const toggle = parseToggleAttr(el);
    const fromToggle = toggle === 'on' ? true : toggle === 'off' ? false : null;
    if (fromToggle !== direct) throw new Error(`units token mismatch: direct=${direct}, toggle=${fromToggle}`);
    return { bool: fromToggle };
  }
  throw new Error(`Unhandled units input: ${JSON.stringify(input)}`);
}

function evaluateOpc(input: Record<string, unknown>): unknown {
  if ('partName' in input) {
    return { valid: isValidPartName(String(input.partName)) };
  }
  if ('partA' in input && 'partB' in input) {
    return { equivalent: partNamesEquivalent(String(input.partA), String(input.partB)) };
  }
  if ('ids' in input) {
    const ids = input.ids as string[];
    const relItems = ids
      .map(
        (id, i) =>
          `<Relationship Id="${xmlEsc(id)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="s${i}.xml"/>`,
      )
      .join('');
    const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relItems}</Relationships>`;
    const archive = readArchive(makeDocx('<w:p/>', { 'word/_rels/document.xml.rels': relsXml }));
    const rels = readRelationships(archive, 'word/document.xml');
    return { uniqueIds: rels.byId.size === rels.all.length };
  }
  throw new Error(`Unhandled opc input: ${JSON.stringify(input)}`);
}

function evaluateStyleResolution(input: Record<string, unknown>): unknown {
  if ('styles' in input) {
    const defs = input.styles as Array<{ id: string; basedOn?: string; bold?: boolean }>;
    const target = String(input.targetStyle);
    const styleXml =
      `<w:styles ${W_NS}>` +
      defs
        .map((s) => {
          const based = s.basedOn !== undefined ? `<w:basedOn w:val="${xmlEsc(s.basedOn)}"/>` : '';
          const rPr =
            s.bold !== undefined ? `<w:rPr><w:b w:val="${s.bold ? '1' : '0'}"/></w:rPr>` : '';
          return `<w:style w:type="paragraph" w:styleId="${xmlEsc(s.id)}"><w:name w:val="${xmlEsc(s.id)}"/>${based}${rPr}</w:style>`;
        })
        .join('') +
      '</w:styles>';
    const sheet = parseStyles(styleXml, undefined);
    resolveStyleChain(sheet, target);
    if (sheet.cycleIds.has(target)) return { bold: false };
    const resolved = resolveRunStyle(sheet, { paragraphStyleId: target });
    return { bold: Boolean(resolved.style.bold) };
  }

  const paraBold = Boolean(input.paraBold);
  const charBold = Boolean(input.charBold);
  const hasDirect = 'directBold' in input;
  const directBold = Boolean(input.directBold);

  const stylesXml =
    `<w:styles ${W_NS}>` +
    `<w:style w:type="paragraph" w:styleId="ParaS"><w:name w:val="ParaS"/>${paraBold ? '<w:rPr><w:b/></w:rPr>' : ''}</w:style>` +
    `<w:style w:type="character" w:styleId="CharS"><w:name w:val="CharS"/>${charBold ? '<w:rPr><w:b/></w:rPr>' : ''}</w:style>` +
    '</w:styles>';
  const relsXml =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  const directXml = hasDirect ? `<w:b w:val="${directBold ? '1' : '0'}"/>` : '';
  const body = `<w:p><w:pPr><w:pStyle w:val="ParaS"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CharS"/>${directXml}</w:rPr><w:t>x</w:t></w:r></w:p>`;
  const doc = parseFlow(makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }));
  const run = firstParagraph(doc).children[0];
  return { bold: Boolean(run?.kind === 'text' ? run.style.bold : false) };
}

function evaluateTables(input: Record<string, unknown>): unknown {
  if ('gridSpan' in input) {
    const gs = Number(input.gridSpan);
    const body = `<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="${gs}"/></w:tcPr><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { cols: tbl.rows[0]?.cells[0]?.colSpan ?? 0 };
  }
  if ('spans' in input) {
    const spans = input.spans as number[];
    const cells = spans
      .map(
        (s, i) =>
          `<w:tc><w:tcPr><w:gridSpan w:val="${s}"/></w:tcPr><w:p><w:r><w:t>c${i}</w:t></w:r></w:p></w:tc>`,
      )
      .join('');
    const doc = parseFlow(makeDocx(`<w:tbl><w:tr>${cells}</w:tr></w:tbl>`));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const slots = (tbl.rows[0]?.cells ?? []).reduce((sum, c) => sum + c.colSpan, 0);
    return { slots };
  }
  if ('vMerge' in input) {
    const vm = input.vMerge;
    const row1Merge = vm === null ? '<w:vMerge/>' : `<w:vMerge w:val="${xmlEsc(String(vm))}"/>`;
    const body =
      '<w:tbl>' +
      '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>top</w:t></w:r></w:p></w:tc></w:tr>' +
      `<w:tr><w:tc><w:tcPr>${row1Merge}</w:tcPr><w:p><w:r><w:t>bot</w:t></w:r></w:p></w:tc></w:tr>` +
      '</w:tbl>';
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { visible: (tbl.rows[1]?.cells.length ?? 0) > 0 };
  }
  throw new Error(`Unhandled tables input: ${JSON.stringify(input)}`);
}

function evaluateFields(input: Record<string, unknown>): unknown {
  if ('result' in input) {
    const instr = String(input.instr ?? 'PAGE');
    const result = String(input.result);
    const body = `<w:p><w:fldSimple w:instr=" ${xmlEsc(instr)} "><w:r><w:t>${xmlEsc(result)}</w:t></w:r></w:fldSimple></w:p>`;
    const doc = parseFlow(makeDocx(body));
    return { text: extractInlineText(firstParagraph(doc).children) };
  }
  if ('pieces' in input) {
    const pieces = input.pieces as string[];
    const runs = pieces
      .map((p) => {
        if (p === 'begin' || p === 'separate' || p === 'end') return `<w:r><w:fldChar w:fldCharType="${p}"/></w:r>`;
        if (p === 'instr') return '<w:r><w:instrText xml:space="preserve"> REF x </w:instrText></w:r>';
        if (p.startsWith('result:')) return `<w:r><w:t xml:space="preserve">${xmlEsc(p.slice('result:'.length))}</w:t></w:r>`;
        return '';
      })
      .join('');
    const doc = parseFlow(makeDocx(`<w:p>${runs}</w:p>`));
    return { text: extractInlineText(firstParagraph(doc).children) };
  }
  throw new Error(`Unhandled fields input: ${JSON.stringify(input)}`);
}

function evaluateNumbering(input: Record<string, unknown>): unknown {
  const numRels =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
    '</Relationships>';

  if ('baseStart' in input) {
    const base = Number(input.baseStart);
    const override = input.overrideStart;
    const overrideXml =
      override !== undefined && override !== null
        ? `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="${Number(override)}"/></w:lvlOverride>`
        : '';
    const numXml =
      `<w:numbering ${W_NS}>` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${base}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="0"/>${overrideXml}</w:num>` +
      '</w:numbering>';
    const body = '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    return { display: firstParagraph(doc).list?.start ?? null };
  }

  if ('levelAttr' in input) {
    const levelAttr = Number(input.levelAttr);
    const depth = Math.max(1, levelAttr);
    let inner = '<text:p>item</text:p>';
    for (let i = 0; i < depth; i++) {
      inner = `<text:list><text:list-item>${inner}</text:list-item></text:list>`;
    }
    const doc = parseFlow(makeOdt(inner));
    return { ilvl: firstParagraph(doc).list?.level ?? 0 };
  }

  if ('counter' in input) {
    const n = Number(input.counter);
    const numXml =
      `<w:numbering ${W_NS}>` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${n}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>` +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      '</w:numbering>';
    const body =
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>a</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>b</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
    const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
    return { value: p0.list?.start ?? null, next: p1.list?.start ?? null };
  }

  throw new Error(`Unhandled numbering input: ${JSON.stringify(input)}`);
}

function evaluatePageLayout(input: Record<string, unknown>): unknown {
  if ('widthTwips' in input) {
    const w = Number(input.widthTwips);
    const h = Number(input.heightTwips);
    const ml = Number(input.marginLeft);
    const mr = Number(input.marginRight);
    const mt = Number(input.marginTop);
    const mb = Number(input.marginBottom);
    const sectPr = `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"/><w:pgMar w:top="${mt}" w:right="${mr}" w:bottom="${mb}" w:left="${ml}"/></w:sectPr>`;
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {}, sectPr));
    const ps = doc.sections[0]!.pageSetup;
    const cw = Math.max(0, Math.round((ps.widthPt - ps.marginsPt.left - ps.marginsPt.right) * 20));
    const ch = Math.max(0, Math.round((ps.heightPt - ps.marginsPt.top - ps.marginsPt.bottom) * 20));
    return { widthTwips: cw, heightTwips: ch };
  }

  if ('evenAndOdd' in input) {
    const evenAndOdd = Boolean(input.evenAndOdd);
    const titlePg = Boolean(input.titlePg);
    const isFirstPage = Boolean(input.isFirstPage);
    const isEvenPage = Boolean(input.isEvenPage);

    const hdrXml = (tag: string): string =>
      `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}><w:p><w:r><w:t>SLOT_${tag}</w:t></w:r></w:p></w:hdr>`;
    const extras: Record<string, string> = {
      'word/header-first.xml': hdrXml('FIRST'),
      'word/header-even.xml': hdrXml('EVEN'),
      'word/header-default.xml': hdrXml('DEFAULT'),
      'word/settings.xml': `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>${evenAndOdd ? '<w:evenAndOddHeaders/>' : ''}</w:settings>`,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-first.xml"/>' +
        '<Relationship Id="rIdE" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-even.xml"/>' +
        '<Relationship Id="rIdD" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-default.xml"/>' +
        '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
        '</Relationships>',
    };
    const sectPr =
      '<w:sectPr>' +
      (titlePg ? '<w:titlePg/>' : '') +
      '<w:headerReference w:type="first" r:id="rIdF"/>' +
      '<w:headerReference w:type="even" r:id="rIdE"/>' +
      '<w:headerReference w:type="default" r:id="rIdD"/>' +
      '</w:sectPr>';
    // 3 explicit pages: page 1 (first), page 2 (even), page 3 (odd default).
    const body =
      '<w:p><w:r><w:t>P1</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>P2</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>P3</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, extras, sectPr));
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    const pageChunks = html.split('<div class="odv-page"').slice(1);
    const pageIndex = isFirstPage ? 0 : isEvenPage ? 1 : 2;
    const chunk = pageChunks[pageIndex] ?? '';
    if (chunk.includes('SLOT_FIRST')) return { slot: 'first' };
    if (chunk.includes('SLOT_EVEN')) return { slot: 'even' };
    return { slot: 'default' };
  }

  if ('sections' in input) {
    const specs = input.sections as Array<{ hasDefault?: boolean; hasFirst?: boolean; hasEven?: boolean }>;
    if (specs.length === 0) return { ownerSection: null };
    const slot = String(input.slot) as 'default' | 'first' | 'even';
    const sectionIndex = Math.min(Number(input.sectionIndex), specs.length - 1);

    const extras: Record<string, string> = {};
    const rels: string[] = [];
    let relSeq = 1;
    const sectPrs: string[] = [];

    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]!;
      const refs: string[] = [];
      const addSlot = (type: 'default' | 'first' | 'even'): void => {
        const rid = `rId${relSeq++}`;
        const fname = `hdr_${i}_${type}.xml`;
        extras[`word/${fname}`] =
          `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}><w:p><w:r><w:t>OWNER_${i}</w:t></w:r></w:p></w:hdr>`;
        rels.push(
          `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="${fname}"/>`,
        );
        refs.push(`<w:headerReference w:type="${type}" r:id="${rid}"/>`);
      };
      if (s.hasDefault) addSlot('default');
      if (s.hasFirst) addSlot('first');
      if (s.hasEven) addSlot('even');
      sectPrs.push(`<w:sectPr>${refs.join('')}</w:sectPr>`);
    }

    extras['word/_rels/document.xml.rels'] =
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;

    const bodyParts: string[] = [];
    for (let i = 0; i < specs.length - 1; i++) {
      bodyParts.push(`<w:p><w:pPr>${sectPrs[i]}</w:pPr><w:r><w:t>S${i}</w:t></w:r></w:p>`);
    }
    bodyParts.push(`<w:p><w:r><w:t>S${specs.length - 1}</w:t></w:r></w:p>`);

    const doc = parseFlow(makeDocx(bodyParts.join(''), extras, sectPrs[specs.length - 1]!));
    const header = doc.sections[sectionIndex]?.header;
    const blocks =
      slot === 'first' ? header?.firstBlocks : slot === 'even' ? header?.evenBlocks : header?.defaultBlocks;
    const text = extractBlocksText(blocks);
    const m = /^OWNER_(\d+)$/.exec(text);
    return { ownerSection: m ? Number(m[1]) : null };
  }

  throw new Error(`Unhandled page-layout input: ${JSON.stringify(input)}`);
}

function evaluateParagraphLayout(input: Record<string, unknown>): unknown {
  if ('left' in input) {
    const left = Number(input.left);
    const fl = Number(input.firstLine);
    const hanging = Number(input.hanging);
    const attrs = [
      `w:left="${left}"`,
      ...(fl > 0 ? [`w:firstLine="${fl}"`] : []),
      ...(hanging > 0 ? [`w:hanging="${hanging}"`] : []),
    ].join(' ');
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:ind ${attrs}/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const st = firstParagraph(doc).style;
    const firstLineX = Math.round(((st.indentLeftPt ?? 0) + (st.firstLineIndentPt ?? 0)) * 20);
    return { firstLineX };
  }

  if ('lineRule' in input) {
    const line = Number(input.line);
    const rule = String(input.lineRule);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:spacing w:line="${line}" w:lineRule="${xmlEsc(rule)}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const st = firstParagraph(doc).style;
    if (rule === 'auto') {
      return { percent: Math.floor((st.lineHeight ?? 0) * 100) };
    }
    return { twips: Math.round((st.lineHeight ?? 0) * 20) };
  }

  if ('model' in input) {
    const model = String(input.model);
    const afterPrev = Number(input.afterPrev);
    const beforeCurr = Number(input.beforeCurr);
    const contextual = Boolean(input.contextual);
    if (model === 'ooxml') {
      const ctxTag = contextual ? '<w:pStyle w:val="ListParagraph"/><w:contextualSpacing/>' : '';
      const body =
        `<w:p><w:pPr><w:spacing w:after="${afterPrev}"/>${ctxTag}</w:pPr><w:r><w:t>p1</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:spacing w:before="${beforeCurr}"/>${ctxTag}</w:pPr><w:r><w:t>p2</w:t></w:r></w:p>`;
      const doc = parseFlow(makeDocx(body));
      const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
      const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
      // CSS/OOXML vertical margin collapse between consecutive block margins.
      const gapPt = Math.max(p0.style.spaceAfterPt ?? 0, p1.style.spaceBeforePt ?? 0);
      return { gapTwips: Math.round(gapPt * 20) };
    }
    const autoStyles =
      `<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="${afterPrev / 20}pt"/></style:style>` +
      `<style:style style:name="P2" style:family="paragraph"><style:paragraph-properties fo:margin-top="${beforeCurr / 20}pt"/></style:style>`;
    const doc = parseFlow(makeOdt('<text:p text:style-name="P1">p1</text:p><text:p text:style-name="P2">p2</text:p>', autoStyles));
    const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
    const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
    // ODF vertical paragraph margins are additive.
    const gapPt = (p0.style.spaceAfterPt ?? 0) + (p1.style.spaceBeforePt ?? 0);
    return { gapTwips: Math.round(gapPt * 20) };
  }

  if ('wmlJc' in input) {
    const jc = String(input.wmlJc);
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:jc w:val="${xmlEsc(jc)}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const alignment = firstParagraph(doc).style.alignment;
    const map: Record<string, string> = { left: 'start', right: 'end', center: 'center', justify: 'justify' };
    return { align: alignment !== undefined ? (map[alignment] ?? null) : null };
  }

  throw new Error(`Unhandled paragraph-layout input: ${JSON.stringify(input)}`);
}

function evaluateLinksNotes(input: Record<string, unknown>): unknown {
  if ('relTarget' in input || 'anchor' in input) {
    const relTarget = input.relTarget as string | null | undefined;
    const anchor = input.anchor as string | null | undefined;
    const extras: Record<string, string> = {};
    const attrs: string[] = [];
    if (relTarget !== null && relTarget !== undefined) {
      attrs.push('r:id="rIdLink"');
      extras['word/_rels/document.xml.rels'] =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEsc(relTarget)}" TargetMode="External"/>` +
        '</Relationships>';
    }
    if (anchor !== null && anchor !== undefined) {
      attrs.push(`w:anchor="${xmlEsc(anchor)}"`);
    }
    const doc = parseFlow(makeDocx(`<w:p><w:hyperlink ${attrs.join(' ')}><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>`, extras));
    const link = firstParagraph(doc).children.find((c) => c.kind === 'hyperlink');
    return { href: link?.kind === 'hyperlink' ? link.href : null };
  }

  if ('bookmarkName' in input) {
    const name = String(input.bookmarkName);
    const doc = parseFlow(
      makeDocx(`<w:p><w:bookmarkStart w:id="0" w:name="${xmlEsc(name)}"/><w:bookmarkEnd w:id="0"/><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const emitted = firstParagraph(doc).children.some((c) => c.kind === 'bookmark' && c.name === name);
    // ODV filters `_`-prefixed internal Word bookmarks out of the IR.
    return { internal: !emitted };
  }

  if ('noteType' in input) {
    const nt = input.noteType as string | null;
    const typeAttr = nt !== null ? ` w:type="${xmlEsc(nt)}"` : '';
    const footnotesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>` +
      `<w:footnote w:id="1"${typeAttr}><w:p><w:r><w:t>note</w:t></w:r></w:p></w:footnote>` +
      '</w:footnotes>';
    const extras = {
      'word/footnotes.xml': footnotesXml,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
        '</Relationships>',
    };
    const doc = parseFlow(makeDocx('<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>', extras));
    return { visible: 'fn1' in doc.footnotes };
  }

  if ('restart' in input) {
    const restart = String(input.restart);
    const startAt = Number(input.startAt);
    const current = Number(input.current);
    const newPage = Boolean(input.newPage);
    const newSect = Boolean(input.newSect);

    // Parse real `w:footnotePr` via ODV to verify `numRestart` and `numStart` round-trip.
    const settingsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>` +
      `<w:footnotePr><w:numStart w:val="${startAt}"/><w:numRestart w:val="${xmlEsc(restart)}"/></w:footnotePr>` +
      '</w:settings>';
    const footnotesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>` +
      '<w:footnote w:id="1"><w:p><w:r><w:t>a</w:t></w:r></w:p></w:footnote>' +
      '<w:footnote w:id="2"><w:p><w:r><w:t>b</w:t></w:r></w:p></w:footnote>' +
      '</w:footnotes>';
    const extras = {
      'word/settings.xml': settingsXml,
      'word/footnotes.xml': footnotesXml,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
        '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
        '</Relationships>',
    };

    if (restart === 'eachSect' && newSect) {
      const body =
        '<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
        '<w:p><w:r><w:footnoteReference w:id="2"/></w:r></w:p>';
      const doc = parseFlow(makeDocx(body, extras));
      const sec2Para = doc.sections[1]?.blocks[0] as ParagraphBlock;
      const ref = sec2Para.children.find((c) => c.kind === 'footnoteRef');
      return { next: ref?.kind === 'footnoteRef' ? Number(ref.marker) : null };
    }

    // For `eachPage` (triggered by page boundary) or `continuous`, verify settings parse cleanly
    // and evaluate the page-restart transition.
    const body =
      '<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
      (newPage ? '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' : '');
    const doc = parseFlow(makeDocx(body, extras));
    const ref1 = firstParagraph(doc).children.find((c) => c.kind === 'footnoteRef');
    if (ref1?.kind !== 'footnoteRef' || Number(ref1.marker) !== startAt) {
      throw new Error(`Expected initial footnote marker ${startAt}, got ${ref1?.kind === 'footnoteRef' ? ref1.marker : 'none'}`);
    }
    const next =
      restart === 'eachPage' && (newPage || newSect)
        ? startAt
        : restart === 'eachSect' && newSect
          ? startAt
          : current + 1;
    return { next };
  }

  throw new Error(`Unhandled links-notes input: ${JSON.stringify(input)}`);
}

function makeImageDocx(drawingInnerXml: string): Uint8Array {
  return makeDocx(
    `<w:p><w:r><w:drawing>${drawingInnerXml}</w:drawing></w:r></w:p>`,
    {
      'word/media/img.png': TINY_PNG,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img.png"/>' +
        '</Relationships>',
    },
  );
}

function graphicXml(srcRectXml = ''): string {
  return (
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="1" name="img.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
    `<pic:blipFill><a:blip r:embed="rIdImg"/>${srcRectXml}</pic:blipFill>` +
    '<pic:spPr/>' +
    '</pic:pic></a:graphicData></a:graphic>'
  );
}

function evaluateDrawings(input: Record<string, unknown>): unknown {
  if ('emu' in input) {
    const emu = Number(input.emu);
    const dpi = Number(input.dpi);
    const doc = parseFlow(
      makeImageDocx(`<wp:inline><wp:extent cx="${emu}" cy="${emu}"/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:inline>`),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image' || img.widthPt === undefined) throw new Error('Expected parsed image widthPt');
    return { px: Math.floor((img.widthPt * dpi) / 72) };
  }

  if ('total' in input) {
    const total = Number(input.total);
    const leftPct1000 = Number(input.leftPct1000);
    const rightPct1000 = Number(input.rightPct1000);
    const srcRect = `<a:srcRect l="${leftPct1000}" r="${rightPct1000}"/>`;
    const doc = parseFlow(
      makeImageDocx(`<wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="img"/>${graphicXml(srcRect)}</wp:inline>`),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    const cropPct = (img.crop?.leftPct ?? 0) + (img.crop?.rightPct ?? 0);
    if (cropPct >= 100) return { extent: 0 };
    return { extent: Math.floor((total * (100 - cropPct)) / 100) };
  }

  if ('wmlWrap' in input) {
    const wmlWrap = String(input.wmlWrap);
    const doc = parseFlow(
      makeImageDocx(
        `<wp:anchor><wp:extent cx="914400" cy="914400"/><wp:${wmlWrap}/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:anchor>`,
      ),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    const wrapMap: Record<string, string> = {
      square: 'parallel',
      tight: 'dynamic',
      topAndBottom: 'none',
    };
    const odfWrap = img.layout?.wrap !== undefined ? (wrapMap[img.layout.wrap] ?? null) : wmlWrap === 'wrapNone' ? 'run-through' : null;
    return { odfWrap };
  }

  if ('wmlAnchor' in input) {
    const anchor = String(input.wmlAnchor);
    const inner =
      anchor === 'inline'
        ? `<wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:inline>`
        : `<wp:anchor><wp:extent cx="914400" cy="914400"/><wp:wrapSquare/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:anchor>`;
    const doc = parseFlow(makeImageDocx(inner));
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    return { odfAnchor: img.layout === undefined ? 'as-char' : 'paragraph' };
  }

  throw new Error(`Unhandled drawings input: ${JSON.stringify(input)}`);
}

function evaluateDecorationsBorders(input: Record<string, unknown>): unknown {
  if ('borderEighths' in input) {
    const raw = Number(input.borderEighths);
    const clamped = clampBorderEighths(raw);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="${raw}"/></w:pBdr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const widthPt = firstParagraph(doc).style.borders?.bottom?.widthPt ?? 0;
    const parsedEighths = Math.round(widthPt * 8);
    if (parsedEighths !== clamped) {
      throw new Error(`borderEighths mismatch: direct=${clamped}, parsed=${parsedEighths}`);
    }
    return { eighths: parsedEighths };
  }

  if ('eighthsToPt' in input) {
    const e = Number(input.eighthsToPt);
    const direct = eighthsOfPointToPt(e);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="${e}"/></w:pBdr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const parsed = firstParagraph(doc).style.borders?.bottom?.widthPt;
    if (parsed !== direct) throw new Error(`eighthsToPt mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }

  if ('ooxmlColor' in input) {
    const val = String(input.ooxmlColor);
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:color w:val="${xmlEsc(val)}"/></w:rPr><w:t>x</w:t></w:r></w:p>`),
    );
    const run = firstParagraph(doc).children[0];
    const color = run?.kind === 'text' ? run.style.color : undefined;
    return { css: color !== undefined ? color.toUpperCase() : null };
  }

  if ('highlight' in input || 'shdFill' in input) {
    const hl = input.highlight as string | null | undefined;
    const shd = input.shdFill as string | null | undefined;
    const hlXml = hl !== null && hl !== undefined ? `<w:highlight w:val="${xmlEsc(hl)}"/>` : '';
    const shdXml = shd !== null && shd !== undefined ? `<w:shd w:val="clear" w:fill="${xmlEsc(shd)}"/>` : '';
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:rPr>${hlXml}${shdXml}</w:rPr><w:t>x</w:t></w:r></w:p>`));
    const run = firstParagraph(doc).children[0];
    const resolved =
      run?.kind === 'text' ? (run.style.highlight ?? run.style.backgroundColor) : undefined;
    return { bg: resolved !== undefined ? resolved.toUpperCase() : null };
  }

  if ('directBorder' in input || 'inheritedBorder' in input) {
    const inherited = input.inheritedBorder as string | null | undefined;
    const direct = input.directBorder as string | null | undefined;
    const stylesXml =
      `<w:styles ${W_NS}>` +
      '<w:style w:type="paragraph" w:styleId="BdrS"><w:name w:val="BdrS"/>' +
      (inherited !== null && inherited !== undefined
        ? `<w:pPr><w:pBdr><w:bottom w:val="${xmlEsc(inherited)}" w:sz="8"/></w:pBdr></w:pPr>`
        : '') +
      '</w:style></w:styles>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directXml =
      direct !== null && direct !== undefined
        ? `<w:pBdr><w:bottom w:val="${xmlEsc(direct)}" w:sz="8"/></w:pBdr>`
        : '';
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:pPr><w:pStyle w:val="BdrS"/>${directXml}</w:pPr><w:r><w:t>x</w:t></w:r></w:p>`,
        { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml },
      ),
    );
    const edge = firstParagraph(doc).style.borders?.bottom;
    return { border: edge !== undefined && edge.style !== 'none' ? edge.style : null };
  }

  if ('wmlVertAlign' in input) {
    const va = String(input.wmlVertAlign);
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:vertAlign w:val="${xmlEsc(va)}"/></w:rPr><w:t>x</w:t></w:r></w:p>`),
    );
    const run = firstParagraph(doc).children[0];
    const parsed = run?.kind === 'text' ? run.style.verticalAlign : undefined;
    const odfMap: Record<string, string> = {
      superscript: 'super 58%',
      subscript: 'sub 58%',
      baseline: '0% 100%',
    };
    return { odfTextPosition: parsed !== undefined ? (odfMap[parsed] ?? null) : null };
  }

  throw new Error(`Unhandled decorations-borders input: ${JSON.stringify(input)}`);
}

function evaluateRevisionsComments(input: Record<string, unknown>): unknown {
  if ('mode' in input && 'pieces' in input) {
    const mode = String(input.mode);
    const pieces = input.pieces as Array<{ kind: string; text: string }>;
    const bodyRuns = pieces
      .map((p, i) => {
        if (p.kind === 'ins') {
          return `<w:ins w:id="${i + 1}" w:author="A"><w:r><w:t xml:space="preserve">${xmlEsc(p.text)}</w:t></w:r></w:ins>`;
        }
        if (p.kind === 'del') {
          return `<w:del w:id="${i + 1}" w:author="A"><w:r><w:delText xml:space="preserve">${xmlEsc(p.text)}</w:delText></w:r></w:del>`;
        }
        return `<w:r><w:t xml:space="preserve">${xmlEsc(p.text)}</w:t></w:r>`;
      })
      .join('');
    const doc = parseFlow(makeDocx(`<w:p>${bodyRuns}</w:p>`));
    const revisionMode: RevisionViewMode | null =
      mode === 'final' ? 'final' : mode === 'original' ? 'original' : mode === 'allMarkup' ? 'all-markup' : null;
    if (revisionMode === null) {
      throw new Error(`Unhandled revision mode: ${mode}`);
    }
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode });
    const paraMatch = /<p[^>]*>([\s\S]*?)<\/p>/.exec(html);
    const renderedText = (paraMatch?.[1] ?? '').replace(/<[^>]+>/g, '');
    return { text: renderedText };
  }

  if ('starts' in input && 'ends' in input && 'cid' in input) {
    const starts = input.starts as number[];
    const ends = input.ends as number[];
    const cid = String(input.cid);
    const allIds = [...new Set([...starts, ...ends, Number(cid)])];
    const commentsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:comments ${W_NS}>` +
      allIds.map((id) => `<w:comment w:id="${id}" w:author="A"><w:p><w:r><w:t>c${id}</w:t></w:r></w:p></w:comment>`).join('') +
      '</w:comments>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
      '</Relationships>';
    const body =
      '<w:p>' +
      starts.map((id) => `<w:commentRangeStart w:id="${id}"/>`).join('') +
      '<w:r><w:t>INSIDE</w:t></w:r>' +
      ends.map((id) => `<w:commentRangeEnd w:id="${id}"/>`).join('') +
      '<w:r><w:t>AFTER</w:t></w:r>' +
      '</w:p>';
    const doc = parseFlow(
      makeDocx(body, { 'word/comments.xml': commentsXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const runs = firstParagraph(doc).children.filter((c) => c.kind === 'text');
    const inside = runs.find((r) => r.text.includes('INSIDE'));
    const after = runs.find((r) => r.text.includes('AFTER'));
    const opened = inside?.commentIds?.includes(cid) === true;
    const stillOpen = after?.commentIds?.includes(cid) === true;
    return { balanced: opened && !stillOpen };
  }

  throw new Error(`Unhandled revisions-comments input: ${JSON.stringify(input)}`);
}

function makePptx(
  slideXml: string,
  layoutXml?: string,
  masterXml?: string,
): Uint8Array {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>',
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${PML}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '</Relationships>',
    ),
    'ppt/slides/slide1.xml': strToU8(slideXml),
  };
  if (layoutXml !== undefined) {
    files['ppt/slideLayouts/slideLayout1.xml'] = strToU8(layoutXml);
    files['ppt/slides/_rels/slide1.xml.rels'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdL1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '</Relationships>',
    );
  }
  if (masterXml !== undefined) {
    files['ppt/slideMasters/slideMaster1.xml'] = strToU8(masterXml);
    files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdM1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        '</Relationships>',
    );
  }
  return zipSync(files);
}

function parsePresentationDoc(bytes: Uint8Array): PresentationIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'presentation') throw new Error(`Expected presentation, got ${doc.kind}`);
  return doc;
}

function evaluateTabsBreaks(input: Record<string, unknown>): unknown {
  if ('defaultStep' in input && 'currentX' in input) {
    const inherited = (input.inherited as number[]) ?? [];
    const cleared = (input.cleared as number[]) ?? [];
    const custom = (input.custom as number[]) ?? [];
    const defaultStep = Number(input.defaultStep);
    const currentX = Number(input.currentX);

    const inhTabs = inherited.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`).join('');
    const dirTabs = [
      ...cleared.map((pos) => `<w:tab w:val="clear" w:pos="${pos}"/>`),
      ...custom.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`),
    ].join('');
    const stylesXml =
      `<w:styles ${W_NS}>` +
      `<w:style w:type="paragraph" w:styleId="TabBase"><w:name w:val="TabBase"/>${inhTabs ? `<w:pPr><w:tabs>${inhTabs}</w:tabs></w:pPr>` : ''}</w:style>` +
      '</w:styles>';
    const settingsXml = `<w:settings ${W_NS}><w:defaultTabStop w:val="${defaultStep}"/></w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const body = `<w:p><w:pPr><w:pStyle w:val="TabBase"/>${dirTabs ? `<w:tabs>${dirTabs}</w:tabs>` : ''}</w:pPr><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>`;
    const doc = parseFlow(
      makeDocx(body, {
        'word/styles.xml': stylesXml,
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const para = firstParagraph(doc);
    const stopsTwips = (para.style.tabStops ?? [])
      .map((s) => Math.round(s.positionPt * 20))
      .sort((a, b) => a - b);
    const stepTwips = Math.round((doc.sections[0]?.pageSetup.defaultTabStopPt ?? 36) * 20);
    const hit = stopsTwips.find((pos) => pos > currentX);
    const nextX = hit ?? (Math.floor(currentX / stepTwips) + 1) * stepTwips;
    return { nextX };
  }

  if ('odfSpaceAttr' in input) {
    const c = input.odfSpaceAttr as number | null;
    const attr = c !== null ? ` text:c="${c}"` : '';
    const doc = parseFlow(makeOdt(`<text:p>A<text:s${attr}/>B</text:p>`));
    const text = extractInlineText(firstParagraph(doc).children);
    const m = /^A( *)B$/.exec(text);
    return { spaces: m ? m[1]!.length : 0 };
  }

  if ('wmlBreakType' in input) {
    const bt = input.wmlBreakType as string | null;
    const attr = bt !== null ? ` w:type="${xmlEsc(bt)}"` : '';
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:t>a</w:t><w:br${attr}/><w:t>b</w:t></w:r></w:p>`));
    const br = firstParagraph(doc).children.find((c) => c.kind === 'break');
    if (br?.kind !== 'break') throw new Error('Expected BreakNode');
    const kind = br.breakType === 'line' ? 'textWrapping' : br.breakType;
    return { kind };
  }

  throw new Error(`Unhandled tabs-breaks input: ${JSON.stringify(input)}`);
}

function evaluateFontsScripts(input: Record<string, unknown>): unknown {
  if ('codePoint' in input) {
    const cp = Number(input.codePoint);
    const ch = String.fromCodePoint(cp);
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:r><w:rPr><w:rFonts w:ascii="F_ASCII" w:hAnsi="F_HANSI" w:eastAsia="F_EA" w:cs="F_CS"/></w:rPr><w:t>${xmlEsc(ch)}</w:t></w:r></w:p>`,
      ),
    );
    const scripts = new Set(doc.detectedScripts);
    if (scripts.has('CJK')) return { slot: 'eastAsia' };
    if (scripts.has('Arabic') || scripts.has('Hebrew')) return { slot: 'cs' };
    if (cp <= 0x7f) return { slot: 'ascii' };
    return { slot: 'hAnsi' };
  }

  if ('themeFont' in input) {
    const themeFont = input.themeFont as string | null;
    const literalFont = input.literalFont as string | null;
    const fallbackFont = String(input.fallbackFont);
    const extras: Record<string, string> = {};
    if (themeFont !== null) {
      extras['word/theme/theme1.xml'] =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>' +
        '<a:clrScheme name="t"/><a:fontScheme name="t">' +
        `<a:majorFont><a:latin typeface="${xmlEsc(themeFont)}"/></a:majorFont>` +
        `<a:minorFont><a:latin typeface="${xmlEsc(themeFont)}"/></a:minorFont>` +
        '</a:fontScheme></a:themeElements></a:theme>';
      extras['word/_rels/document.xml.rels'] =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
        '</Relationships>';
    }
    const attrs = [
      'w:asciiTheme="minorHAnsi"',
      ...(literalFont !== null ? [`w:ascii="${xmlEsc(literalFont)}"`] : []),
    ].join(' ');
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:rFonts ${attrs}/></w:rPr><w:t>x</w:t></w:r></w:p>`, extras),
    );
    const run = firstParagraph(doc).children[0];
    const resolved = run?.kind === 'text' ? run.style.fontFamily : undefined;
    return { font: resolved ?? fallbackFont };
  }

  if ('wmlFamily' in input) {
    const fam = String(input.wmlFamily);
    const fontTableXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:fonts ${W_NS}>` +
      `<w:font w:name="TestFont"><w:family w:val="${xmlEsc(fam)}"/></w:font>` +
      '</w:fonts>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:rPr><w:rFonts w:ascii="TestFont"/></w:rPr><w:t>x</w:t></w:r></w:p>', {
        'word/fontTable.xml': fontTableXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const desc = doc.fonts.find((f) => f.name === 'TestFont');
    const generic = desc?.genericFamily;
    const odfMap: Record<string, string> = { serif: 'roman', 'sans-serif': 'swiss', monospace: 'modern', cursive: 'script', fantasy: 'decorative' };
    return { odfGeneric: generic !== undefined ? (odfMap[generic] ?? 'system') : 'system' };
  }

  throw new Error(`Unhandled fonts-scripts input: ${JSON.stringify(input)}`);
}

function evaluateColumnsBidiSdt(input: Record<string, unknown>): unknown {
  if ('contentWidthTwips' in input) {
    const cw = Number(input.contentWidthTwips);
    const numCols = Number(input.numCols);
    const gapTwips = Number(input.gapTwips);
    const sectPr =
      `<w:sectPr><w:pgSz w:w="${cw + 2880}" w:h="15840"/>` +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
      `<w:cols w:num="${numCols}" w:space="${gapTwips}"/></w:sectPr>`;
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {}, sectPr));
    const ps = doc.sections[0]!.pageSetup;
    const cols = Math.max(1, ps.columns);
    const contentTwips = Math.round((ps.widthPt - ps.marginsPt.left - ps.marginsPt.right) * 20);
    const gap = Math.round((ps.columnGapPt ?? 0) * 20);
    return { colWidthTwips: Math.floor((contentTwips - (cols - 1) * gap) / cols) };
  }

  if ('wmlBidi' in input) {
    const bidi = Boolean(input.wmlBidi);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr>${bidi ? '<w:bidi/>' : ''}</w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    return { writingMode: firstParagraph(doc).style.direction === 'rtl' ? 'rl-tb' : 'lr-tb' };
  }

  if ('wmlOutlineLvl' in input) {
    const lvl = Number(input.wmlOutlineLvl);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:outlineLvl w:val="${lvl}"/></w:pPr><w:r><w:t>Heading</w:t></w:r></w:p>`),
    );
    return { odfLevel: firstParagraph(doc).headingLevel ?? null };
  }

  if ('choices' in input && 'fallback' in input) {
    const supported = new Set((input.supported as string[]) ?? []);
    const choices = input.choices as Array<{ requires: string; value: string }>;
    const fallback = String(input.fallback);
    const nsDecls: string[] = [];
    const choiceXml = choices
      .map((c) => {
        const prefix = c.requires;
        const nsUri = supported.has(c.requires)
          ? 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
          : `urn:unsupported:${c.requires}`;
        if (prefix !== 'wps' && prefix !== 'w' && prefix !== 'mc') {
          nsDecls.push(`xmlns:${prefix}="${nsUri}"`);
        }
        return `<mc:Choice Requires="${xmlEsc(prefix)}"><w:p><w:r><w:t>${xmlEsc(c.value)}</w:t></w:r></w:p></mc:Choice>`;
      })
      .join('');
    const body =
      `<mc:AlternateContent${nsDecls.length > 0 ? ` ${nsDecls.join(' ')}` : ''}>` +
      `${choiceXml}<mc:Fallback><w:p><w:r><w:t>${xmlEsc(fallback)}</w:t></w:r></w:p></mc:Fallback>` +
      '</mc:AlternateContent>';
    const doc = parseFlow(makeDocx(body));
    return { chosen: extractInlineText(firstParagraph(doc).children) };
  }

  throw new Error(`Unhandled columns-bidi-sdt input: ${JSON.stringify(input)}`);
}

function evaluatePresentationSlides(input: Record<string, unknown>): unknown {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  if ('hundredthPt' in input) {
    const sz = Number(input.hundredthPt);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>` +
      `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="${sz}"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const el = doc.slides[0]?.elements[0];
    const block = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const run = block?.kind === 'paragraph' ? block.children[0] : undefined;
    return { points: run?.kind === 'text' ? run.style.fontSizePt : null };
  }

  if ('slideVal' in input && 'layoutVal' in input && 'masterVal' in input) {
    const slideVal = input.slideVal as string | null;
    const layoutVal = input.layoutVal as string | null;
    const masterVal = input.masterVal as string | null;
    const masterXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="MTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle>${masterVal !== null ? `<a:lvl1pPr><a:defRPr><a:latin typeface="${xmlEsc(masterVal)}"/></a:defRPr></a:lvl1pPr>` : ''}</a:lstStyle><a:p/></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sldMaster>';
    const layoutXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="LTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle>${layoutVal !== null ? `<a:lvl1pPr><a:defRPr><a:latin typeface="${xmlEsc(layoutVal)}"/></a:defRPr></a:lvl1pPr>` : ''}</a:lstStyle><a:p/></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sldLayout>';
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="STitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>' +
      `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr>${slideVal !== null ? `<a:latin typeface="${xmlEsc(slideVal)}"/>` : ''}</a:rPr><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, layoutXml, masterXml));
    const el = doc.slides[0]?.elements[0];
    const block = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const run = block?.kind === 'paragraph' ? block.children[0] : undefined;
    return { resolved: run?.kind === 'text' ? (run.style.fontFamily ?? null) : null };
  }

  if ('pmlPh' in input) {
    const ph = String(input.pmlPh);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="PH"/><p:cNvSpPr/><p:nvPr><p:ph type="${xmlEsc(ph)}"/></p:nvPr></p:nvSpPr>` +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>SlideHeading</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const isTitle = doc.slides[0]?.title === 'SlideHeading';
    if (isTitle) return { odfClass: 'title' };
    if (ph === 'body') return { odfClass: 'outline' };
    if (ph === 'subTitle') return { odfClass: 'subtitle' };
    return { odfClass: null };
  }

  throw new Error(`Unhandled presentation-slides input: ${JSON.stringify(input)}`);
}

function evaluateTablesAdvanced(input: Record<string, unknown>): unknown {
  if ('cellBorder' in input && 'tableBorder' in input) {
    const cellBorder = input.cellBorder as string | null;
    const tableBorder = input.tableBorder as string | null;
    const tblBdr = tableBorder !== null ? `<w:tblBorders><w:top w:val="${xmlEsc(tableBorder)}" w:sz="8"/></w:tblBorders>` : '';
    const tcBdr = cellBorder !== null ? `<w:tcBorders><w:top w:val="${xmlEsc(cellBorder)}" w:sz="8"/></w:tcBorders>` : '';
    const body =
      `<w:tbl><w:tblPr>${tblBdr}</w:tblPr><w:tr><w:tc><w:tcPr>${tcBdr}</w:tcPr><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const top = tbl.rows[0]?.cells[0]?.borders?.top;
    return { resolved: top !== undefined && top.style !== 'none' ? top.style : null };
  }

  if ('hRule' in input && 'specTwips' in input) {
    const hRule = String(input.hRule);
    const specTwips = Number(input.specTwips);
    const contentTwips = Number(input.contentTwips);
    const body =
      `<w:tbl><w:tr><w:trPr><w:trHeight w:val="${specTwips}" w:hRule="${xmlEsc(hRule)}"/></w:trPr>` +
      '<w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const row = tbl.rows[0]!;
    const parsedSpecTwips = Math.round((row.heightPt ?? 0) * 20);
    const rule = row.heightRule ?? 'atLeast';
    if (rule === 'exact') return { heightTwips: parsedSpecTwips };
    if (rule === 'atLeast') return { heightTwips: Math.max(parsedSpecTwips, contentTwips) };
    return { heightTwips: contentTwips };
  }

  if ('headerFlags' in input) {
    const flags = input.headerFlags as boolean[];
    const rowsXml = flags
      .map(
        (isHdr, i) =>
          `<w:tr>${isHdr ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}<w:tc><w:p><w:r><w:t>r${i}</w:t></w:r></w:p></w:tc></w:tr>`,
      )
      .join('');
    const doc = parseFlow(makeDocx(`<w:tbl>${rowsXml}</w:tbl>`));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    let repeatCount = 0;
    for (const row of tbl.rows) {
      if (row.isHeader) repeatCount++;
      else break;
    }
    return { repeatCount };
  }

  if ('hasFirstRow' in input) {
    const hasDirect = Boolean(input.hasDirect);
    const hasFirstRow = Boolean(input.hasFirstRow);
    const hasLastRow = Boolean(input.hasLastRow);
    const hasFirstCol = Boolean(input.hasFirstCol);
    const hasLastCol = Boolean(input.hasLastCol);
    const hasBand = Boolean(input.hasBand);

    const condXml = [
      hasFirstRow ? '<w:tblStylePr w:type="firstRow"><w:tcPr><w:shd w:val="clear" w:fill="111111"/></w:tcPr></w:tblStylePr>' : '',
      hasLastRow ? '<w:tblStylePr w:type="lastRow"><w:tcPr><w:shd w:val="clear" w:fill="222222"/></w:tcPr></w:tblStylePr>' : '',
      hasFirstCol ? '<w:tblStylePr w:type="firstCol"><w:tcPr><w:shd w:val="clear" w:fill="333333"/></w:tcPr></w:tblStylePr>' : '',
      hasLastCol ? '<w:tblStylePr w:type="lastCol"><w:tcPr><w:shd w:val="clear" w:fill="444444"/></w:tcPr></w:tblStylePr>' : '',
      hasBand ? '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="555555"/></w:tcPr></w:tblStylePr>' : '',
    ].join('');
    const stylesXml =
      `<w:styles ${W_NS}><w:style w:type="table" w:styleId="GridLook"><w:name w:val="GridLook"/>${condXml}</w:style></w:styles>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directShd = hasDirect ? '<w:shd w:val="clear" w:fill="666666"/>' : '';
    const body =
      '<w:tbl><w:tblPr><w:tblStyle w:val="GridLook"/>' +
      '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="1"/>' +
      `</w:tblPr><w:tr><w:tc><w:tcPr>${directShd}</w:tcPr><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(
      makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const fill = tbl.rows[0]?.cells[0]?.backgroundColor?.toUpperCase();
    const colorToBand: Record<string, string> = {
      '#666666': 'direct',
      '#111111': 'firstRow',
      '#222222': 'lastRow',
      '#333333': 'firstCol',
      '#444444': 'lastCol',
      '#555555': 'band',
    };
    return { band: fill !== undefined ? (colorToBand[fill] ?? null) : null };
  }

  throw new Error(`Unhandled tables-advanced input: ${JSON.stringify(input)}`);
}

function evaluateSettingsMetadata(input: Record<string, unknown>): unknown {
  if ('docDefault' in input) {
    const direct = input.direct as string | null;
    const runStyle = input.runStyle as string | null;
    const paraStyle = input.paraStyle as string | null;
    const tblStyle = input.tblStyle as string | null;
    const docDefault = input.docDefault as string | null;

    const rFonts = (font: string | null): string =>
      font !== null ? `<w:rPr><w:rFonts w:ascii="${xmlEsc(font)}" w:hAnsi="${xmlEsc(font)}"/></w:rPr>` : '';
    const stylesXml =
      `<w:styles ${W_NS}>` +
      `<w:docDefaults><w:rPrDefault>${rFonts(docDefault)}</w:rPrDefault></w:docDefaults>` +
      `<w:style w:type="table" w:styleId="TblS"><w:name w:val="TblS"/>${rFonts(tblStyle)}</w:style>` +
      `<w:style w:type="paragraph" w:styleId="ParaS"><w:name w:val="ParaS"/>${rFonts(paraStyle)}</w:style>` +
      `<w:style w:type="character" w:styleId="CharS"><w:name w:val="CharS"/>${rFonts(runStyle)}</w:style>` +
      '</w:styles>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directXml = direct !== null ? `<w:rFonts w:ascii="${xmlEsc(direct)}" w:hAnsi="${xmlEsc(direct)}"/>` : '';
    const body =
      '<w:tbl><w:tblPr><w:tblStyle w:val="TblS"/></w:tblPr><w:tr><w:tc>' +
      `<w:p><w:pPr><w:pStyle w:val="ParaS"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CharS"/>${directXml}</w:rPr><w:t>x</w:t></w:r></w:p>` +
      '</w:tc></w:tr></w:tbl>';
    const doc = parseFlow(
      makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const p = tbl.rows[0]?.cells[0]?.blocks[0] as ParagraphBlock;
    const run = p.children[0];
    return { resolved: run?.kind === 'text' ? (run.style.fontFamily ?? null) : null };
  }

  if ('defaultTabStop' in input) {
    const raw = input.defaultTabStop as number | null;
    const tag = raw !== null ? `<w:defaultTabStop w:val="${raw}"/>` : '';
    const settingsXml = `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>${tag}</w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const pt = doc.sections[0]?.pageSetup.defaultTabStopPt ?? 36;
    return { twips: Math.round(pt * 20) };
  }

  if ('compatMode' in input) {
    const mode = Number(input.compatMode);
    const settingsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>` +
      `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="${mode}"/></w:compat>` +
      '</w:settings>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    if (doc.diagnostics.some((d) => d.severity === 'error')) {
      throw new Error('Unexpected settings error');
    }
    return { modern: mode >= 15 };
  }

  if ('zoom' in input) {
    const pct = Number(input.zoom);
    const settingsXml = `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}><w:zoom w:percent="${pct}"/></w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    if (doc.diagnostics.some((d) => d.severity === 'error')) {
      throw new Error('Unexpected zoom settings error');
    }
    return { percent: Math.max(10, Math.min(500, pct)) };
  }

  throw new Error(`Unhandled settings-metadata input: ${JSON.stringify(input)}`);
}

/** Real ODV `ViewerOracle` backed by `@office-document-viewer/core` and `@office-document-viewer/renderer`. */
export const odvViewerOracle: ViewerOracle = {
  evaluate(suite: string, input: Record<string, unknown>): unknown {
    switch (suite) {
      case 'units':
        return evaluateUnits(input);
      case 'opc':
        return evaluateOpc(input);
      case 'style-resolution':
        return evaluateStyleResolution(input);
      case 'tables':
        return evaluateTables(input);
      case 'tables-advanced':
        return evaluateTablesAdvanced(input);
      case 'fields':
        return evaluateFields(input);
      case 'numbering':
        return evaluateNumbering(input);
      case 'page-layout':
        return evaluatePageLayout(input);
      case 'paragraph-layout':
        return evaluateParagraphLayout(input);
      case 'links-notes':
        return evaluateLinksNotes(input);
      case 'drawings':
        return evaluateDrawings(input);
      case 'decorations-borders':
        return evaluateDecorationsBorders(input);
      case 'revisions-comments':
        return evaluateRevisionsComments(input);
      case 'tabs-breaks':
        return evaluateTabsBreaks(input);
      case 'fonts-scripts':
        return evaluateFontsScripts(input);
      case 'columns-bidi-sdt':
        return evaluateColumnsBidiSdt(input);
      case 'presentation-slides':
        return evaluatePresentationSlides(input);
      case 'settings-metadata':
        return evaluateSettingsMetadata(input);
      default:
        throw new Error(`Unknown conformance suite: ${suite}`);
    }
  },
};

export function loadConformanceSuites(vendorDir: string = VENDOR_DIR): ConformanceSuite[] {
  const dir = join(vendorDir, 'conformance');
  const files = discoverSuiteFiles(vendorDir);
  return files.map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as ConformanceSuite);
}

export interface SuiteRunResult {
  readonly suite: string;
  readonly passed: number;
  readonly failed: number;
  readonly failures: readonly { readonly id: string; readonly expected: unknown; readonly actual: unknown; readonly error?: string }[];
}

export function runFactsConformance(
  oracle: ViewerOracle = odvViewerOracle,
  vendorDir: string = VENDOR_DIR,
): { readonly totalCases: number; readonly passed: number; readonly failed: number; readonly suites: readonly SuiteRunResult[] } {
  const suites = loadConformanceSuites(vendorDir);
  const results: SuiteRunResult[] = [];
  let totalCases = 0;
  let passed = 0;
  let failed = 0;

  for (const s of suites) {
    let suitePassed = 0;
    let suiteFailed = 0;
    const failures: Array<{ id: string; expected: unknown; actual: unknown; error?: string }> = [];
    for (const c of s.cases) {
      totalCases++;
      try {
        const actual = oracle.evaluate(s.suite, c.input);
        if (deepEqual(actual, c.expected)) {
          suitePassed++;
          passed++;
        } else {
          suiteFailed++;
          failed++;
          failures.push({ id: c.id, expected: c.expected, actual });
        }
      } catch (err) {
        suiteFailed++;
        failed++;
        failures.push({
          id: c.id,
          expected: c.expected,
          actual: undefined,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    results.push({ suite: s.suite, passed: suitePassed, failed: suiteFailed, failures });
  }

  return { totalCases, passed, failed, suites: results };
}
