import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DocumentParseError, parseDocument, type BlockNode, type ChartNode, type FlowDocumentIR, type InlineNode } from '../src/index.js';
import { parseChartPart } from '../src/formats/docx/chart.js';

const VENDOR = resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../../tools/validation/vendor/office-format-facts/corpus',
);

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';

const ODF_NS_DECL = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
].join(' ');

function makeDocx(body: string, settingsInner = ''): Uint8Array {
  const settingsXml =
    settingsInner === ''
      ? ''
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="${W}">${settingsInner}</w:settings>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${settingsXml !== '' ? '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' : ''}
</Types>`;
  const docRels =
    settingsXml === ''
      ? ''
      : `<Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:w14="${W14}"><w:body>${body}<w:sectPr/></w:body></w:document>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="document.xml"/>${docRels}</Relationships>`,
    ),
    ...(settingsXml !== '' ? { 'word/settings.xml': strToU8(settingsXml) } : {}),
  });
}

function makeOdt(body: string, extra: Record<string, Uint8Array> = {}): Uint8Array {
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS_DECL} office:version="1.3"><office:body><office:text>${body}</office:text></office:body></office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(content),
    ...extra,
  });
}

function flow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow');
  return doc;
}

function flattenInlines(blocks: readonly BlockNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph') out.push(...b.children);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) out.push(...flattenInlines(cell.blocks));
    }
  }
  return out;
}

function blocksText(blocks: readonly BlockNode[] | undefined): string {
  if (!blocks) return '';
  return blocks
    .map((b) => {
      if (b.kind !== 'paragraph') return '';
      let s = '';
      for (const n of b.children) {
        if (n.kind === 'text') s += n.text;
        else if (n.kind === 'field') s += n.fallbackText;
        else if (n.kind === 'hyperlink') s += blocksText([{ kind: 'paragraph', style: {}, pagination: {}, children: n.children }]);
      }
      return s;
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fields(doc: FlowDocumentIR) {
  return flattenInlines(doc.sections[0]?.blocks ?? []).filter((n) => n.kind === 'field');
}

describe('Round 26–28: DOCX w:ffData form controls', () => {
  it('parses legacy checkbox, dropdown, and textInput ffData into FieldNode formControl metadata', () => {
    const checkboxBody = `<w:p>
      <w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:default w:val="0"/><w:checked w:val="1"/></w:checkBox></w:ffData></w:fldChar></w:r>
      <w:r><w:instrText> FORMCHECKBOX </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>`;
    const cb = fields(flow(makeDocx(checkboxBody)))[0];
    expect(cb?.formControl).toEqual({ kind: 'checkbox', checked: true });

    const dropdownBody = `<w:p>
      <w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:ddList>
        <w:listEntry w:val="Alpha"/><w:listEntry w:val="Beta"/>
        <w:result w:val="1"/><w:default w:val="0"/>
      </w:ddList></w:ffData></w:fldChar></w:r>
      <w:r><w:instrText> FORMDROPDOWN </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>Beta</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>`;
    const dd = fields(flow(makeDocx(dropdownBody)))[0];
    expect(dd?.fallbackText).toBe('Beta');
    expect(dd?.formControl).toMatchObject({ kind: 'dropdown', selectedText: 'Beta', options: ['Alpha', 'Beta'] });

    const textBody = `<w:p>
      <w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:textInput><w:default w:val="Fallback"/><w:maxLength w:val="4"/></w:textInput></w:ffData></w:fldChar></w:r>
      <w:r><w:instrText> FORMTEXT </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>Al</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>`;
    const tx = fields(flow(makeDocx(textBody)))[0];
    expect(tx?.fallbackText).toBe('Al');
    expect(tx?.formControl).toEqual({ kind: 'text', maxLength: 4 });
  });
});

describe('Round 26–28: DOCX SDT form metadata', () => {
  it('attaches lock permissions on text SDT fields', () => {
    const body = `<w:p><w:sdt>
      <w:sdtPr><w:lock w:val="sdtLocked"/><w:text/></w:sdtPr>
      <w:sdtContent><w:r><w:t>Locked field</w:t></w:r></w:sdtContent>
    </w:sdt></w:p>`;
    const field = fields(flow(makeDocx(body)))[0];
    expect(field?.fallbackText).toBe('Locked field');
    expect(field?.formControl).toEqual({ kind: 'text', canEdit: true, canDelete: false });
  });
});

describe('Round 26–28: ODT office:forms and draw:control', () => {
  it('resolves inline draw:control via office:forms without duplicating adjacent label text', () => {
    const body = `
      <office:forms><form:form>
        <form:checkbox form:id="c1" xml:id="c1" form:current-state="checked" form:label="Agree"/>
      </form:form></office:forms>
      <text:p><draw:control draw:control="c1" svg:width="0.2cm" svg:height="0.2cm"/>Agree</text:p>`;
    const doc = flow(makeOdt(body));
    expect(blocksText(doc.sections[0]?.blocks)).toBe('Agree');
    const field = fields(doc)[0];
    expect(field?.formControl?.kind).toBe('checkbox');
    expect(field?.fallbackText).toBe('');
  });

  it('throws ENCRYPTED_DOCUMENT when META-INF/manifest.xml has encryption-data', () => {
    const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:media-type="application/vnd.oasis.opendocument.text" manifest:full-path="/"/>
  <manifest:encryption-data/>
</manifest:manifest>`;
    expect(() =>
      flow(
        makeOdt('<text:p>x</text:p>', {
          'META-INF/manifest.xml': strToU8(manifest),
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        name: 'DocumentParseError',
        code: 'ENCRYPTED_DOCUMENT',
      } satisfies Partial<DocumentParseError>),
    );
  });
});

describe('Round 26–28: chart axis & slice settings', () => {
  it('parses reverseAxis and firstSliceAngleDeg', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="${C}">
  <c:chart>
    <c:plotArea>
      <c:pieChart><c:firstSliceAng val="450"/><c:ser><c:idx val="0"/><c:order val="0"/>
        <c:cat><c:strLit><c:pt idx="0"><c:v>A</c:v></c:pt></c:strLit></c:cat>
        <c:val><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val>
      </c:ser></c:pieChart>
      <c:valAx><c:scaling><c:orientation val="maxMin"/></c:scaling></c:valAx>
    </c:plotArea>
  </c:chart>
</c:chartSpace>`;
    const node = parseChartPart(xml, undefined, { partPath: 'chart1.xml', alt: 'Chart' }) as ChartNode;
    expect(node.reverseAxis).toBe(true);
    expect(node.firstSliceAngleDeg).toBe(90);
  });
});

describe('Round 26–28: word/settings compatibility and zoom', () => {
  it('maps compatibilityMode and clamps zoomPercent to [10, 500]', () => {
    const doc = flow(
      makeDocx(
        '<w:p><w:r><w:t>x</w:t></w:r></w:p>',
        `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>
         <w:zoom w:percent="800"/>`,
      ),
    );
    expect(doc.compatibilityMode).toBe(15);
    expect(doc.zoomPercent).toBe(500);
  });
});

describe('Round 26–28: t29-form-controls corpus parity', () => {
  it('keeps DOCX and ODT text parity with zero diagnostics', () => {
    const docx = flow(new Uint8Array(readFileSync(resolve(VENDOR, 'docx/t29-form-controls.docx'))));
    const odt = flow(new Uint8Array(readFileSync(resolve(VENDOR, 'odt/t29-form-controls.odt'))));
    const expected = 'Applicant: Jane Doe Status: Approved Terms accepted';
    expect(blocksText(docx.sections[0]?.blocks)).toBe(expected);
    expect(blocksText(odt.sections[0]?.blocks)).toBe(expected);
    expect(docx.diagnostics).toEqual([]);
    expect(odt.diagnostics).toEqual([]);
  });
});