import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { ParagraphBlock } from '../src/ir/types.js';
import { parseDocx } from '../src/formats/docx/index.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const R_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const HART_DOCX = resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../../apps/viewer/public/test-documents/hart-natural-law-thesis.docx',
);

function zip(parts: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) files[name] = strToU8(body);
  return zipSync(files);
}

function makeDocx(documentBodyXml: string, footnotesXml?: string): Uint8Array {
  const docRels = footnotesXml
    ? `<Relationship Id="rIdFn" Type="${R_DOC}/footnotes" Target="footnotes.xml"/>`
    : '';
  const parts: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${footnotesXml ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R_DOC}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${docRels}</Relationships>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}"><w:body>${documentBodyXml}</w:body></w:document>`,
  };
  if (footnotesXml !== undefined) {
    parts['word/footnotes.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="${W}">${footnotesXml}</w:footnotes>`;
  }
  return zip(parts);
}

function notePara(ir: ReturnType<typeof parseDocx>, id: string): ParagraphBlock {
  const block = ir.footnotes[id]?.blocks[0];
  expect(block?.kind).toBe('paragraph');
  return block as ParagraphBlock;
}

function noteText(para: ParagraphBlock): string {
  return para.children.map((c) => (c.kind === 'text' ? c.text : '')).join('');
}

describe('round34: pre-marker footnote space padding → firstLineIndentPt', () => {
  it('converts 35 preserved spaces before w:footnoteRef into ~77pt first-line indent and strips them', () => {
    const pad = ' '.repeat(35);
    const bytes = makeDocx(
      `<w:p><w:r><w:t>Ref</w:t><w:footnoteReference w:id="1"/></w:r></w:p>`,
      `<w:footnote w:id="1">
        <w:p>
          <w:r><w:t xml:space="preserve">${pad}</w:t></w:r>
          <w:r><w:footnoteRef/></w:r>
          <w:r><w:t>Citation body.</w:t></w:r>
        </w:p>
      </w:footnote>`,
    );

    const para = notePara(parseDocx(bytes), 'fn1');
    expect(para.style.firstLineIndentPt).toBe(77);
    expect(noteText(para)).toBe('Citation body.');
    expect(noteText(para).startsWith(' ')).toBe(false);
  });

  it('does not add firstLineIndentPt for a single incidental space before w:footnoteRef', () => {
    const bytes = makeDocx(
      `<w:p><w:r><w:t>Ref</w:t><w:footnoteReference w:id="1"/></w:r></w:p>`,
      `<w:footnote w:id="1">
        <w:p>
          <w:r><w:t xml:space="preserve"> </w:t></w:r>
          <w:r><w:footnoteRef/></w:r>
          <w:r><w:t>Citation body.</w:t></w:r>
        </w:p>
      </w:footnote>`,
    );

    const para = notePara(parseDocx(bytes), 'fn1');
    expect(para.style.firstLineIndentPt).toBeUndefined();
  });

  it('still strips a post-marker tab and does not invent firstLineIndentPt', () => {
    const bytes = makeDocx(
      `<w:p><w:r><w:t>Ref</w:t><w:footnoteReference w:id="1"/></w:r></w:p>`,
      `<w:footnote w:id="1">
        <w:p><w:r><w:footnoteRef/></w:r><w:r><w:tab/></w:r><w:r><w:t>Citation one.</w:t></w:r></w:p>
      </w:footnote>`,
    );

    const para = notePara(parseDocx(bytes), 'fn1');
    expect(para.children.some((c) => c.kind === 'tab')).toBe(false);
    expect(para.children[0]).toMatchObject({ kind: 'text', text: 'Citation one.' });
    expect(para.style.firstLineIndentPt).toBeUndefined();
  });

  it('aligns Hart thesis space-padded footnotes (fn14/fn15/fn17) near the 72pt first-line start', () => {
    expect(existsSync(HART_DOCX)).toBe(true);
    const ir = parseDocx(new Uint8Array(readFileSync(HART_DOCX)));
    const fn13 = notePara(ir, 'fn13');
    expect((fn13.style.indentLeftPt ?? 0) + (fn13.style.firstLineIndentPt ?? 0)).toBe(72);

    for (const id of ['fn14', 'fn15', 'fn17'] as const) {
      const para = notePara(ir, id);
      expect(para.style.firstLineIndentPt).toBeGreaterThanOrEqual(65);
      expect(para.style.firstLineIndentPt).toBeLessThanOrEqual(90);
      const text = noteText(para);
      expect(text).not.toMatch(/^ {2,}/);
      expect(text.trim().length).toBeGreaterThan(0);
    }
  });
});
