import { strToU8, zipSync } from 'fflate';

/** Namespace prelude shared by the raw WordprocessingML parts built in this package. */
export const WML_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
  'xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" ' +
  'xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" ' +
  'xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"';

export const REL_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const CONTENT_TYPE_OVERRIDES: Readonly<Record<string, string>> = {
  'word/document.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  'word/styles.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
  'word/settings.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
  'word/fontTable.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml',
  'word/numbering.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
  'word/footnotes.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
  'word/endnotes.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml',
  'word/comments.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
  'word/header1.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
  'word/footer1.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
  'word/theme/theme1.xml': 'application/vnd.openxmlformats-officedocument.theme+xml',
  'word/charts/chart1.xml': 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  'word/charts/chart2.xml': 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  'word/charts/chart3.xml': 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  'word/diagrams/data1.xml': 'application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml',
  'docProps/core.xml': 'application/vnd.openxmlformats-package.core-properties+xml',
};

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  rels: 'application/vnd.openxmlformats-package.relationships+xml',
  xml: 'application/xml',
  png: 'image/png',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  odttf: 'application/vnd.openxmlformats-officedocument.obfuscatedFont',
};

export type PackagePart = string | Uint8Array;

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function contentTypesXml(parts: readonly string[]): string {
  const defaults = new Set<string>(['rels', 'xml']);
  const overrides: string[] = [];
  for (const name of parts) {
    if (name === '[Content_Types].xml') continue;
    const ext = extensionOf(name);
    const override = CONTENT_TYPE_OVERRIDES[name];
    if (override !== undefined) {
      overrides.push(`<Override PartName="/${name}" ContentType="${override}"/>`);
    } else if (ext !== 'rels' && ext !== 'xml' && EXTENSION_TYPES[ext] !== undefined) {
      defaults.add(ext);
    }
  }
  const defaultXml = [...defaults]
    .map((ext) => `<Default Extension="${ext}" ContentType="${EXTENSION_TYPES[ext] ?? 'application/xml'}"/>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaultXml}${overrides.join('')}</Types>`;
}

/**
 * Packages raw OPC parts into a `.docx` ZIP. `[Content_Types].xml` is generated from the part
 * names (unless supplied) and `_rels/.rels` points at `word/document.xml` (unless supplied).
 */
export function buildOpcPackage(parts: Readonly<Record<string, PackagePart>>): Uint8Array {
  const names = Object.keys(parts);
  const files: Record<string, Uint8Array> = {};
  for (const [name, value] of Object.entries(parts)) {
    files[name] = typeof value === 'string' ? strToU8(value) : value;
  }
  if (!('[Content_Types].xml' in parts)) {
    files['[Content_Types].xml'] = strToU8(contentTypesXml(names));
  }
  if (!('_rels/.rels' in parts)) {
    files['_rels/.rels'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_BASE}/officeDocument" Target="word/document.xml"/></Relationships>`);
  }
  return zipSync(files, { level: 6 });
}

/** Serialises a `<Relationships>` part from `[id, type, target, targetMode?]` tuples. */
export function relationshipsXml(
  rels: readonly (readonly [id: string, type: string, target: string, mode?: 'External'])[],
): string {
  const body = rels
    .map(([id, type, target, mode]) => {
      const modeAttr = mode !== undefined ? ` TargetMode="${mode}"` : '';
      return `<Relationship Id="${id}" Type="${type}" Target="${escapeXml(target)}"${modeAttr}/>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
}

/** Wraps body XML in a complete `w:document` part. */
export function documentXml(bodyInner: string, extraDocumentAttrs = ''): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS}${extraDocumentAttrs}><w:body>${bodyInner}</w:body></w:document>`;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** A `w:p` with one plain run per string, or raw inner XML when `raw` is set. */
export function paragraph(text: string, pPr = '', runPr = ''): string {
  const rPr = runPr !== '' ? `<w:rPr>${runPr}</w:rPr>` : '';
  return `<w:p>${pPr !== '' ? `<w:pPr>${pPr}</w:pPr>` : ''}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

export const STANDARD_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${WML_NS}>
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="160"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
</w:styles>`;

export const STANDARD_SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:defaultTabStop w:val="720"/></w:settings>`;

/** Document-level relationships every fixture needs (styles and settings). */
export const BASE_DOCUMENT_RELS: readonly (readonly [string, string, string])[] = [
  ['rIdStyles', `${REL_BASE}/styles`, 'styles.xml'],
  ['rIdSettings', `${REL_BASE}/settings`, 'settings.xml'],
];

/**
 * Minimal valid package for a body fragment: styles + settings + document, with any extra parts
 * and relationships the fixture needs.
 */
export function buildDocxFixture(
  bodyInner: string,
  extraParts: Readonly<Record<string, PackagePart>> = {},
  extraDocRels: readonly (readonly [string, string, string, ('External' | undefined)?])[] = [],
  extraDocumentAttrs = '',
): Uint8Array {
  const rels = [
    ...BASE_DOCUMENT_RELS,
    ...extraDocRels.map(([id, type, target, mode]) =>
      mode !== undefined ? ([id, type, target, mode] as const) : ([id, type, target] as const),
    ),
  ];
  return buildOpcPackage({
    'word/document.xml': documentXml(bodyInner, extraDocumentAttrs),
    'word/_rels/document.xml.rels': relationshipsXml(rels),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
    ...extraParts,
  });
}
