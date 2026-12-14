import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { FootnoteRefNode, ParagraphBlock, TableBlock } from '../src/ir/types.js';
import { parseDocx } from '../src/formats/docx/index.js';
import { parseOdt } from '../src/formats/odf/odt.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const R_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';

function zip(parts: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) files[name] = strToU8(body);
  return zipSync(files);
}

function makeDocx(documentBodyXml: string, footnotesXml?: string): Uint8Array {
  const rels = [
    `<Relationship Id="rId1" Type="${R_DOC}/officeDocument" Target="word/document.xml"/>`,
  ];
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
<Relationships xmlns="${REL}">${rels.join('')}</Relationships>`,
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

function makeOdt(bodyXml: string): Uint8Array {
  return zip({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'META-INF/manifest.xml': `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`,
    'content.xml': `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="${OFFICE}" xmlns:text="${TEXT}">
  <office:body><office:text>${bodyXml}</office:text></office:body>
</office:document-content>`,
  });
}

describe('weird & exotic footnotes in core parsers', () => {
  it('captures short custom marks (*, †) for w:customMarkFollows="1" without duplicate text runs', async () => {
    const bytes = makeDocx(
      `<w:p>
        <w:r><w:t>Alpha</w:t></w:r>
        <w:r><w:footnoteReference w:id="1" w:customMarkFollows="1"/><w:t>*</w:t></w:r>
        <w:r><w:t> Beta</w:t></w:r>
        <w:r><w:footnoteReference w:id="2" w:customMarkFollows="1"/><w:t>†</w:t></w:r>
        <w:r><w:footnoteReference w:id="3"/></w:r>
      </w:p>`,
      `<w:footnote w:id="1"><w:p><w:r><w:t>Star note</w:t></w:r></w:p></w:footnote>
       <w:footnote w:id="2"><w:p><w:r><w:t>Dagger note</w:t></w:r></w:p></w:footnote>
       <w:footnote w:id="3"><w:p><w:r><w:t>Numbered note</w:t></w:r></w:p></w:footnote>`,
    );

    const ir = await parseDocx(bytes);
    const para = ir.sections[0]!.blocks[0] as ParagraphBlock;
    const refs = para.children.filter((c): c is FootnoteRefNode => c.kind === 'footnoteRef');
    const texts = para.children
      .filter((c) => c.kind === 'text')
      .map((c) => (c.kind === 'text' ? c.text : ''));

    expect(refs).toHaveLength(3);
    expect(refs[0]).toMatchObject({ noteId: 'fn1', marker: '*', customMark: true });
    expect(refs[1]).toMatchObject({ noteId: 'fn2', marker: '†', customMark: true });
    expect(refs[2]).toMatchObject({ noteId: 'fn3', marker: '1' });
    expect(refs[2]?.customMark).toBeUndefined();
    expect(texts.join('')).toBe('Alpha Beta');
  });

  it('keeps marker empty and sets customMark: true for unmarked w:customMarkFollows="1" notes', async () => {
    const bytes = makeDocx(
      `<w:p>
        <w:r><w:t>Author Name</w:t></w:r>
        <w:r><w:footnoteReference w:id="1" w:customMarkFollows="1"/></w:r>
      </w:p>`,
      `<w:footnote w:id="1"><w:p><w:r><w:t>Author affiliation.</w:t></w:r></w:p></w:footnote>`,
    );

    const ir = await parseDocx(bytes);
    const para = ir.sections[0]!.blocks[0] as ParagraphBlock;
    const refs = para.children.filter((c): c is FootnoteRefNode => c.kind === 'footnoteRef');
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ noteId: 'fn1', marker: '', customMark: true });
  });

  it('sets customMark: true for non-numeric ODF text:note-citation text:label', async () => {
    const bytes = makeOdt(
      `<text:p>Hello<text:note text:id="ftn1" text:note-class="footnote">
        <text:note-citation text:label="*">*</text:note-citation>
        <text:note-body><text:p>ODT star note</text:p></text:note-body>
      </text:note> world<text:note text:id="ftn2" text:note-class="footnote">
        <text:note-citation>1</text:note-citation>
        <text:note-body><text:p>ODT numbered note</text:p></text:note-body>
      </text:note></text:p>`,
    );

    const ir = await parseOdt(bytes);
    const para = ir.sections[0]!.blocks[0] as ParagraphBlock;
    const refs = para.children.filter((c): c is FootnoteRefNode => c.kind === 'footnoteRef');
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ marker: '*', customMark: true });
    expect(refs[1]).toMatchObject({ marker: '1' });
    expect(refs[1]?.customMark).toBeUndefined();
  });

  it('strips leading w:tab (and leading whitespace + w:tab) from footnote bodies', async () => {
    const bytes = makeDocx(
      `<w:p><w:r><w:t>Ref</w:t><w:footnoteReference w:id="1"/><w:footnoteReference w:id="2"/></w:r></w:p>`,
      `<w:footnote w:id="1">
        <w:p><w:r><w:footnoteRef/></w:r><w:r><w:tab/></w:r><w:r><w:t>Citation one.</w:t></w:r></w:p>
      </w:footnote>
      <w:footnote w:id="2">
        <w:p><w:r><w:t xml:space="preserve"> </w:t><w:tab/></w:r><w:r><w:t>Citation two.</w:t></w:r></w:p>
      </w:footnote>`,
    );

    const ir = await parseDocx(bytes);
    const fn1 = ir.footnotes['fn1']!.blocks[0] as ParagraphBlock;
    const fn2 = ir.footnotes['fn2']!.blocks[0] as ParagraphBlock;
    expect(fn1.children.some((c) => c.kind === 'tab')).toBe(false);
    expect(fn1.children[0]).toMatchObject({ kind: 'text', text: 'Citation one.' });
    expect(fn2.children.some((c) => c.kind === 'tab')).toBe(false);
    expect(fn2.children[0]).toMatchObject({ kind: 'text', text: 'Citation two.' });
  });

  it('parses footnotes inside ruby annotations and nested tables, and tolerates dangling refs', async () => {
    const bytes = makeDocx(
      `<w:p>
        <w:r>
          <w:ruby>
            <w:rt><w:r><w:t>kanji</w:t></w:r></w:rt>
            <w:rubyBase><w:r><w:t>漢字</w:t><w:footnoteReference w:id="1"/></w:r></w:rubyBase>
          </w:ruby>
        </w:r>
        <w:r><w:footnoteReference w:id="999"/></w:r>
      </w:p>
      <w:tbl>
        <w:tr><w:tc>
          <w:tbl><w:tr><w:tc>
            <w:p><w:r><w:t>Nested</w:t><w:footnoteReference w:id="2"/></w:r></w:p>
          </w:tc></w:tr></w:tbl>
        </w:tc></w:tr>
      </w:tbl>`,
      `<w:footnote w:id="1"><w:p><w:r><w:t>Ruby note</w:t></w:r></w:p></w:footnote>
       <w:footnote w:id="2"><w:p><w:r><w:t>Nested table note</w:t></w:r></w:p></w:footnote>`,
    );

    const ir = await parseDocx(bytes);
    const p = ir.sections[0]!.blocks[0] as ParagraphBlock;
    const ruby = p.children.find((c) => c.kind === 'ruby');
    expect(ruby?.kind).toBe('ruby');
    if (ruby?.kind === 'ruby') {
      const rubyRef = ruby.base.find((c): c is FootnoteRefNode => c.kind === 'footnoteRef');
      expect(rubyRef?.noteId).toBe('fn1');
    }
    const dangling = p.children.find(
      (c): c is FootnoteRefNode => c.kind === 'footnoteRef' && c.noteId === 'fn999',
    );
    expect(dangling).toBeDefined();
    expect(ir.footnotes['fn999']).toBeUndefined();

    const outerTbl = ir.sections[0]!.blocks[1] as TableBlock;
    const nestedTbl = outerTbl.rows[0]!.cells[0]!.blocks[0] as TableBlock;
    const nestedPara = nestedTbl.rows[0]!.cells[0]!.blocks[0] as ParagraphBlock;
    const nestedRef = nestedPara.children.find((c): c is FootnoteRefNode => c.kind === 'footnoteRef');
    expect(nestedRef?.noteId).toBe('fn2');
  });
});
