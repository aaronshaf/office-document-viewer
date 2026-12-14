import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type TableBlock,
} from '../src/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../tools/validation/corpus');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const V = 'urn:schemas-microsoft-com:vml';

function makeDocx(bodyXml: string): Uint8Array {
  const ctXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"/>`;
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:v="${V}"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`;

  return zipSync({
    '[Content_Types].xml': strToU8(ctXml),
    '_rels/.rels': strToU8(relsXml),
    'word/_rels/document.xml.rels': strToU8(docRelsXml),
    'word/document.xml': strToU8(docXml),
  });
}

function collectInlineText(nodes: readonly InlineNode[], out: string[]): void {
  for (const n of nodes) {
    if (n.kind === 'text') out.push(n.text);
    else if (n.kind === 'hyperlink') collectInlineText(n.children, out);
    else if (n.kind === 'ruby') {
      collectInlineText(n.base, out);
      if (n.annotation) out.push(n.annotation);
    } else if (n.kind === 'field' && n.fallbackText) out.push(n.fallbackText);
  }
}

function collectBlockText(blocks: readonly BlockNode[], out: string[]): void {
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      collectInlineText(b.children, out);
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        for (const cell of row.cells) {
          collectBlockText(cell.blocks, out);
        }
      }
    }
  }
}

function extractIrText(doc: FlowDocumentIR): string {
  const out: string[] = [];
  for (const s of doc.sections) {
    collectBlockText(s.blocks, out);
    for (const hf of [s.header, s.footer]) {
      if (hf?.defaultBlocks) collectBlockText(hf.defaultBlocks, out);
      if (hf?.firstBlocks) collectBlockText(hf.firstBlocks, out);
      if (hf?.evenBlocks) collectBlockText(hf.evenBlocks, out);
    }
  }
  for (const fn of Object.values(doc.footnotes)) {
    collectBlockText(fn.blocks, out);
  }
  return out.join(' ');
}

function extractXmlVisibleWords(docxBytes: Uint8Array): string[] {
  const entries = unzipSync(docxBytes);
  const words: string[] = [];
  const partPattern = /^word\/(document|header\d+|footer\d+|footnotes|endnotes)\.xml$/;
  for (const [name, data] of Object.entries(entries)) {
    if (!partPattern.test(name)) continue;
    const xml = strFromU8(data);
    for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)) {
      const tokens = m[1]!
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      words.push(...tokens);
    }
  }
  return words;
}

function wordRecallPct(expectedWords: readonly string[], actualText: string): number {
  if (expectedWords.length === 0) return 100;
  const actualTokens = actualText
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const counts = new Map<string, number>();
  for (const t of actualTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  let matched = 0;
  for (const w of expectedWords) {
    const n = counts.get(w) ?? 0;
    if (n > 0) {
      matched += 1;
      counts.set(w, n - 1);
    }
  }
  return (matched / expectedWords.length) * 100;
}

describe('LibreOffice oracle recall fixes', () => {
  it('achieves >= 95% visible word recall on lo-exotic-rotated-textframe.docx', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'academic/lo-exotic-rotated-textframe.docx')));
    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const extracted = extractIrText(doc);
    expect(extracted).toContain('33333');
    const expectedWords = extractXmlVisibleWords(bytes);
    expect(wordRecallPct(expectedWords, extracted)).toBeGreaterThanOrEqual(95);
  });

  it('achieves >= 95% visible word recall on officer-complex-table.docx', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'academic/officer-complex-table.docx')));
    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const extracted = extractIrText(doc);
    const expectedWords = extractXmlVisibleWords(bytes);
    expect(wordRecallPct(expectedWords, extracted)).toBeGreaterThanOrEqual(95);
  });

  it('hoists w:txbxContent from all VML shape elements including oval, group, and line', () => {
    const bytes = makeDocx(`
      <w:p>
        <w:r>
          <w:pict>
            <v:oval fillcolor="#ffeeaa" strokecolor="#333333" strokeweight="1pt">
              <v:textbox inset="4pt,2pt,4pt,2pt">
                <w:txbxContent><w:p><w:r><w:t>Oval Text</w:t></w:r></w:p></w:txbxContent>
              </v:textbox>
            </v:oval>
          </w:pict>
        </w:r>
      </w:p>
      <w:p>
        <w:r>
          <w:pict>
            <v:group>
              <v:rect fillcolor="#ccffcc">
                <v:textbox><w:txbxContent><w:p><w:r><w:t>Group One</w:t></w:r></w:p></w:txbxContent></v:textbox>
              </v:rect>
              <v:roundrect fillcolor="#ccccff">
                <v:textbox><w:txbxContent><w:p><w:r><w:t>Group Two</w:t></w:r></w:p></w:txbxContent></v:textbox>
              </v:roundrect>
            </v:group>
          </w:pict>
        </w:r>
      </w:p>
      <w:p>
        <w:r>
          <w:pict>
            <v:line strokecolor="#ff0000">
              <v:textbox><w:txbxContent><w:p><w:r><w:t>Line Text</w:t></w:r></w:p></w:txbxContent></v:textbox>
            </v:line>
          </w:pict>
        </w:r>
      </w:p>
    `);

    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const text = extractIrText(doc);
    expect(text).toContain('Oval Text');
    expect(text).toContain('Group One');
    expect(text).toContain('Group Two');
    expect(text).toContain('Line Text');

    const paras = doc.sections[0]!.blocks.filter((b) => b.kind === 'paragraph');
    const ovalPara = paras.find((p) => p.children.some((c) => c.kind === 'text' && c.text === 'Oval Text'));
    expect(ovalPara?.textboxFrame?.backgroundColor).toBe('#ffeeaa');
    expect(ovalPara?.textboxFrame?.paddingPt).toEqual({ top: 2, right: 4, bottom: 2, left: 4 });
  });

  it('preserves non-empty text in w:vMerge continuation cells while keeping rowSpan', () => {
    const bytes = makeDocx(`
      <w:tbl>
        <w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>
        <w:tr>
          <w:tc>
            <w:tcPr><w:vMerge w:val="restart"/></w:tcPr>
            <w:p><w:r><w:t>Anchor text</w:t></w:r></w:p>
          </w:tc>
          <w:tc><w:p><w:r><w:t>Row 1 Col 2</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc>
            <w:tcPr><w:vMerge/></w:tcPr>
            <w:p><w:r><w:t>Continued non-empty text</w:t></w:r></w:p>
          </w:tc>
          <w:tc><w:p><w:r><w:t>Row 2 Col 2</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc>
            <w:tcPr><w:vMerge w:val="continue"/></w:tcPr>
            <w:p/>
          </w:tc>
          <w:tc><w:p><w:r><w:t>Row 3 Col 2</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>
    `);

    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const tbl = doc.sections[0]!.blocks.find((b): b is TableBlock => b.kind === 'table');
    expect(tbl).toBeDefined();
    const anchor = tbl!.rows[0]!.cells[0]!;
    expect(anchor.rowSpan).toBe(3);

    const anchorText: string[] = [];
    collectBlockText(anchor.blocks, anchorText);
    expect(anchorText.join(' ')).toContain('Anchor text');
    expect(anchorText.join(' ')).toContain('Continued non-empty text');
    // Empty continuation cell (Row 3) must not add a third empty paragraph.
    expect(anchor.blocks.length).toBe(2);
  });
});
