import { strToU8, zipSync } from 'fflate';

/** Minimal 1×1 PNG (red pixel). */
export const TINY_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14 wp14"';

export interface RunSpec {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly color?: string;
  readonly themeColor?: string;
  readonly themeTint?: string;
  readonly themeShade?: string;
  readonly underline?: boolean;
  readonly fontSizeHalfPts?: number;
}

export interface HyperlinkInline {
  readonly kind: 'hyperlink';
  readonly href: string;
  readonly runs: readonly RunSpec[];
}

export interface ImageInline {
  readonly kind: 'image';
  readonly mediaName: string;
  readonly widthEmu?: number;
  readonly heightEmu?: number;
  readonly alt?: string;
  readonly title?: string;
}

export interface FootnoteRefInline {
  readonly kind: 'footnoteRef';
  readonly id: number;
}

export interface BookmarkInline {
  readonly kind: 'bookmark';
  readonly name: string;
  readonly runs: readonly RunSpec[];
}

export type InlineSpec = RunSpec | HyperlinkInline | ImageInline | FootnoteRefInline | BookmarkInline;

export interface ParagraphSpec {
  readonly styleId?: string;
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly alignment?: 'left' | 'center' | 'right' | 'justify';
  readonly numId?: number;
  readonly ilvl?: number;
  readonly pageBreakBefore?: boolean;
  readonly children: readonly InlineSpec[];
}

export interface TableCellSpec {
  readonly paragraphs: readonly ParagraphSpec[];
  readonly gridSpan?: number;
  readonly vMerge?: 'restart' | 'continue';
}

export interface TableRowSpec {
  readonly cells: readonly TableCellSpec[];
  readonly header?: boolean;
  readonly cantSplit?: boolean;
}

export interface TableSpec {
  readonly kind: 'table';
  readonly colWidthsDxa?: readonly number[];
  readonly rows: readonly TableRowSpec[];
}

export type BlockSpec = ParagraphSpec | TableSpec | { readonly kind: 'pageBreak' };

export interface FootnoteSpec {
  readonly id: number;
  readonly paragraphs: readonly ParagraphSpec[];
}

export interface DocxSpec {
  readonly title?: string;
  readonly author?: string;
  readonly body: readonly BlockSpec[];
  readonly footnotes?: readonly FootnoteSpec[];
  readonly headerParagraphs?: readonly ParagraphSpec[];
  readonly footerParagraphs?: readonly ParagraphSpec[];
  readonly marginsTwips?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly media?: Readonly<Record<string, Uint8Array>>;
  readonly includeTheme?: boolean;
  readonly includeNumbering?: boolean;
  readonly docDefaultsHalfPts?: number;
}

interface Rel {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly targetMode?: 'External';
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function runXml(r: RunSpec): string {
  const rPr: string[] = [];
  if (r.bold) rPr.push('<w:b/>');
  if (r.italic) rPr.push('<w:i/>');
  if (r.underline) rPr.push('<w:u w:val="single"/>');
  if (r.fontSizeHalfPts !== undefined) rPr.push(`<w:sz w:val="${r.fontSizeHalfPts}"/>`);
  if (r.color !== undefined) rPr.push(`<w:color w:val="${esc(r.color)}"/>`);
  if (r.themeColor !== undefined) {
    let color = `<w:color w:val="000000" w:themeColor="${esc(r.themeColor)}"`;
    if (r.themeTint !== undefined) color += ` w:themeTint="${esc(r.themeTint)}"`;
    if (r.themeShade !== undefined) color += ` w:themeShade="${esc(r.themeShade)}"`;
    color += '/>';
    rPr.push(color);
  }
  const rPrBlock = rPr.length > 0 ? `<w:rPr>${rPr.join('')}</w:rPr>` : '';
  const text = esc(r.text).replace(/\n/g, '</w:t><w:br/><w:t xml:space="preserve">');
  return `<w:r>${rPrBlock}<w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function buildInline(
  inline: InlineSpec,
  rels: Rel[],
  nextId: () => string,
  bookmarks: string[],
): string {
  if ('text' in inline) {
    return runXml(inline);
  }
  switch (inline.kind) {
    case 'hyperlink': {
      const isExternal = !inline.href.startsWith('#');
      let ridAttr = '';
      if (isExternal) {
        const id = nextId();
        rels.push({
          id,
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
          target: inline.href,
          targetMode: 'External',
        });
        ridAttr = ` r:id="${id}"`;
      } else {
        const anchor = inline.href.slice(1);
        ridAttr = ` w:anchor="${esc(anchor)}"`;
      }
      const inner = inline.runs.map((r) => runXml(r)).join('');
      return `<w:hyperlink${ridAttr}><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr></w:r>${inner}</w:hyperlink>`;
    }
    case 'image': {
      const id = nextId();
      const path = `media/${inline.mediaName}`;
      rels.push({
        id,
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
        target: path,
      });
      const cx = inline.widthEmu ?? 914400;
      const cy = inline.heightEmu ?? 914400;
      const descr = esc(inline.alt ?? '');
      const title = inline.title !== undefined ? ` title="${esc(inline.title)}"` : '';
      return `<w:r><w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0">
          <wp:extent cx="${cx}" cy="${cy}"/>
          <wp:docPr id="1" name="Image" descr="${descr}"${title}/>
          <a:graphic>
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic>
                <pic:nvPicPr><pic:cNvPr id="0" name="${esc(inline.mediaName)}"/><pic:cNvPicPr/></pic:nvPicPr>
                <pic:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
                <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
                  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing></w:r>`;
    }
    case 'footnoteRef':
      return `<w:r><w:footnoteReference w:id="${inline.id}"/></w:r>`;
    case 'bookmark': {
      const bmId = bookmarks.length;
      bookmarks.push(inline.name);
      const inner = inline.runs.map((r) => runXml(r)).join('');
      return `<w:bookmarkStart w:id="${bmId}" w:name="${esc(inline.name)}"/>${inner}<w:bookmarkEnd w:id="${bmId}"/>`;
    }
    default:
      return '';
  }
}

function paragraphXml(p: ParagraphSpec, rels: Rel[], nextId: () => string, bookmarks: string[]): string {
  const pPr: string[] = [];
  if (p.styleId !== undefined) pPr.push(`<w:pStyle w:val="${esc(p.styleId)}"/>`);
  if (p.headingLevel !== undefined) pPr.push(`<w:outlineLvl w:val="${p.headingLevel - 1}"/>`);
  if (p.alignment !== undefined) pPr.push(`<w:jc w:val="${p.alignment}"/>`);
  if (p.pageBreakBefore) pPr.push('<w:pageBreakBefore/>');
  if (p.numId !== undefined) {
    pPr.push(`<w:numPr><w:ilvl w:val="${p.ilvl ?? 0}"/><w:numId w:val="${p.numId}"/></w:numPr>`);
  }
  const pPrBlock = pPr.length > 0 ? `<w:pPr>${pPr.join('')}</w:pPr>` : '';
  const inlines = p.children.map((c) => buildInline(c, rels, nextId, bookmarks)).join('');
  return `<w:p>${pPrBlock}${inlines}</w:p>`;
}

function tableXml(t: TableSpec, rels: Rel[], nextId: () => string, bookmarks: string[]): string {
  const gridCols =
    t.colWidthsDxa !== undefined
      ? t.colWidthsDxa.map((w) => `<w:gridCol w:w="${w}"/>`).join('')
      : '<w:gridCol w:w="2880"/><w:gridCol w:w="2880"/>';
  const rows = t.rows
    .map((row) => {
      const trPr: string[] = [];
      if (row.header) trPr.push('<w:tblHeader/>');
      if (row.cantSplit) trPr.push('<w:cantSplit/>');
      const trPrBlock = trPr.length > 0 ? `<w:trPr>${trPr.join('')}</w:trPr>` : '';
      const cells = row.cells
        .map((cell) => {
          const tcPr: string[] = [];
          if (cell.gridSpan !== undefined && cell.gridSpan > 1) {
            tcPr.push(`<w:gridSpan w:val="${cell.gridSpan}"/>`);
          }
          if (cell.vMerge !== undefined) {
            tcPr.push(`<w:vMerge w:val="${cell.vMerge === 'restart' ? 'restart' : 'continue'}"/>`);
          }
          const tcPrBlock = tcPr.length > 0 ? `<w:tcPr>${tcPr.join('')}</w:tcPr>` : '';
          const paragraphs = cell.paragraphs.map((p) => paragraphXml(p, rels, nextId, bookmarks)).join('');
          return `<w:tc>${tcPrBlock}${paragraphs}</w:tc>`;
        })
        .join('');
      return `<w:tr>${trPrBlock}${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${rows}</w:tbl>`;
}

function blocksXml(blocks: readonly BlockSpec[], rels: Rel[], nextId: () => string, bookmarks: string[]): string {
  return blocks
    .map((b) => {
      if ('kind' in b && b.kind === 'table') return tableXml(b, rels, nextId, bookmarks);
      if ('kind' in b && b.kind === 'pageBreak') return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
      return paragraphXml(b as ParagraphSpec, rels, nextId, bookmarks);
    })
    .join('');
}

function relsXml(rels: readonly Rel[]): string {
  const body = rels
    .map((r) => {
      const mode = r.targetMode !== undefined ? ` TargetMode="${r.targetMode}"` : '';
      return `<Relationship Id="${r.id}" Type="${r.type}" Target="${esc(r.target)}"${mode}/>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
}

function stylesXml(docDefaultsHalfPts?: number): string {
  const sz = docDefaultsHalfPts ?? 24;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${W}>
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="160"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/><w:qFormat/>
    <w:rPr><w:sz w:val="${sz}"/></w:rPr>
  </w:style>
  <w:style w:type="character" w:styleId="Hyperlink">
    <w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1" w:themeColor="hyperlink"/><w:u w:val="single"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>
    <w:uiPriority w:val="9"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>
    <w:uiPriority w:val="9"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/></w:rPr>
  </w:style>
</w:styles>`;
}

function themeXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
      <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="44546A"/></a:dk2>
      <a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
      <a:accent1><a:srgbClr val="4472C4"/></a:accent1>
      <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
      <a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>
      <a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme>
  </a:themeElements>
</a:theme>`;
}

function numberingXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${W}>
  <w:abstractNum w:abstractNumId="0">
    <w:multiLevelType w:val="multilevel"/>
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%3."/><w:lvlJc w:val="left"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:multiLevelType w:val="singleLevel"/>
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;
}

function contentTypesXml(extraParts: readonly string[]): string {
  const overrides = [
    ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
    ['word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
    ['word/settings.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml'],
    ['word/fontTable.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml'],
    ['word/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml'],
    ['word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'],
    ['word/footnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml'],
    ['word/header1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'],
    ['word/footer1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'],
    ['docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
    ['docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
  ]
    .filter((row): row is [string, string] => row[0] !== undefined && extraParts.includes(row[0]))
    .map(([part, ct]) => `<Override PartName="/${part}" ContentType="${ct}"/>` as string)
    .join('');
  const pngDefault = extraParts.some((p) => p.startsWith('word/media/'))
    ? '<Default Extension="png" ContentType="image/png"/>'
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${pngDefault}
  ${overrides}
</Types>`;
}

/**
 * Builds a valid `.docx` package in memory from a declarative spec.
 */
export function createDocx(spec: DocxSpec): Uint8Array {
  let relCounter = 1;
  const nextId = (): string => `rId${relCounter++}`;
  const docRels: Rel[] = [
    { id: nextId(), type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles', target: 'styles.xml' },
    { id: nextId(), type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings', target: 'settings.xml' },
    { id: nextId(), type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable', target: 'fontTable.xml' },
  ];
  if (spec.includeTheme !== false) {
    docRels.push({
      id: nextId(),
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
      target: 'theme/theme1.xml',
    });
  }
  if (spec.includeNumbering) {
    docRels.push({
      id: nextId(),
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
      target: 'numbering.xml',
    });
  }

  const bookmarks: string[] = [];
  const bodyRels: Rel[] = [];
  const bodyContent = blocksXml(spec.body, bodyRels, nextId, bookmarks);

  const margins = spec.marginsTwips ?? { top: 1440, right: 1440, bottom: 1440, left: 1440 };
  const sectPrParts: string[] = [
    `<w:pgMar w:top="${margins.top}" w:right="${margins.right}" w:bottom="${margins.bottom}" w:left="${margins.left}" w:header="720" w:footer="720" w:gutter="0"/>`,
    '<w:pgSz w:w="12240" w:h="15840"/>',
  ];

  if (spec.headerParagraphs !== undefined && spec.headerParagraphs.length > 0) {
    const hdrId = nextId();
    docRels.push({
      id: hdrId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header',
      target: 'header1.xml',
    });
    sectPrParts.push(`<w:headerReference w:type="default" r:id="${hdrId}"/>`);
  }
  if (spec.footerParagraphs !== undefined && spec.footerParagraphs.length > 0) {
    const ftrId = nextId();
    docRels.push({
      id: ftrId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer',
      target: 'footer1.xml',
    });
    sectPrParts.push(`<w:footerReference w:type="default" r:id="${ftrId}"/>`);
  }

  let footnotesXml: string | undefined;
  if (spec.footnotes !== undefined && spec.footnotes.length > 0) {
    const fnId = nextId();
    docRels.push({
      id: fnId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes',
      target: 'footnotes.xml',
    });
    const fnBody = spec.footnotes
      .map((fn) => {
        const paras = fn.paragraphs.map((p) => paragraphXml(p, bodyRels, nextId, bookmarks)).join('');
        return `<w:footnote w:id="${fn.id}">${paras}</w:footnote>`;
      })
      .join('');
    footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${W}><w:footnote w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
<w:footnote w:type="continuationSeparator"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>
${fnBody}</w:footnotes>`;
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W}>
  <w:body>${bodyContent}<w:sectPr>${sectPrParts.join('')}</w:sectPr></w:body>
</w:document>`;

  const allDocRels = [...docRels, ...bodyRels];
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('placeholder'),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    ),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(relsXml(allDocRels)),
    'word/styles.xml': strToU8(stylesXml(spec.docDefaultsHalfPts)),
    'word/settings.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:settings ${W}></w:settings>`),
    'word/fontTable.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:fonts ${W}><w:font w:name="Calibri"><w:panose1 w:val="020F0502020204030204"/><w:charset w:val="00"/><w:family w:val="swiss"/><w:pitch w:val="variable"/></w:font></w:fonts>`,
    ),
    'docProps/core.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${esc(spec.title ?? 'Synthetic Document')}</dc:title>
  <dc:creator>${esc(spec.author ?? 'ODV Validation')}</dc:creator>
</cp:coreProperties>`,
    ),
    'docProps/app.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>ODV Synthetic</Application></Properties>`,
    ),
  };

  const partNames = ['word/document.xml', 'word/styles.xml', 'word/settings.xml', 'word/fontTable.xml'];
  if (spec.includeTheme !== false) {
    parts['word/theme/theme1.xml'] = strToU8(themeXml());
    partNames.push('word/theme/theme1.xml');
  }
  if (spec.includeNumbering) {
    parts['word/numbering.xml'] = strToU8(numberingXml());
    partNames.push('word/numbering.xml');
  }
  if (footnotesXml !== undefined) {
    parts['word/footnotes.xml'] = strToU8(footnotesXml);
    partNames.push('word/footnotes.xml');
  }
  if (spec.headerParagraphs !== undefined && spec.headerParagraphs.length > 0) {
    const hdrBookmarks: string[] = [];
    const hdr = spec.headerParagraphs
      .map((p) => paragraphXml(p, [], () => 'unused', hdrBookmarks))
      .join('');
    parts['word/header1.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}>${hdr}</w:hdr>`);
    partNames.push('word/header1.xml');
  }
  if (spec.footerParagraphs !== undefined && spec.footerParagraphs.length > 0) {
    const ftrBookmarks: string[] = [];
    const ftr = spec.footerParagraphs
      .map((p) => paragraphXml(p, [], () => 'unused', ftrBookmarks))
      .join('');
    parts['word/footer1.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}>${ftr}</w:ftr>`);
    partNames.push('word/footer1.xml');
  }

  const media = spec.media ?? {};
  for (const [name, bytes] of Object.entries(media)) {
    const path = `word/media/${name}`;
    parts[path] = bytes;
    partNames.push(path);
  }

  partNames.push('docProps/core.xml', 'docProps/app.xml');
  parts['[Content_Types].xml'] = strToU8(contentTypesXml(partNames));

  return zipSync(parts, { level: 6 });
}

export interface SyntheticFixture {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly description: string;
}

/** Atomic feature fixtures for parse/coverage regression. */
export function buildSyntheticMatrix(): SyntheticFixture[] {
  const fixtures: SyntheticFixture[] = [];

  fixtures.push({
    name: 'headings-outline',
    description: 'Heading1/2 styles and outline levels for sidebar extraction',
    bytes: createDocx({
      body: [
        { styleId: 'Heading1', children: [{ text: 'Chapter Alpha' }] },
        { styleId: 'Heading2', children: [{ text: 'Section Beta' }] },
        { children: [{ text: 'Body paragraph under headings.' }] },
      ],
    }),
  });

  fixtures.push({
    name: 'inline-formatting-toggles',
    description: 'Bold, italic, underline, and direct hex color on runs',
    bytes: createDocx({
      body: [
        {
          children: [
            { text: 'plain ' },
            { text: 'bold', bold: true },
            { text: ' ' },
            { text: 'italic', italic: true },
            { text: ' ' },
            { text: 'colored', color: 'FF0000' },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'theme-tint-shade',
    description: 'Theme accent color with tint and shade modifiers',
    bytes: createDocx({
      body: [
        {
          children: [
            { text: 'tinted ', themeColor: 'accent1', themeTint: '8000' },
            { text: 'shaded', themeColor: 'accent1', themeShade: '8000' },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'lists-multilevel',
    description: 'Decimal multilevel list via numbering.xml',
    bytes: createDocx({
      includeNumbering: true,
      body: [
        { numId: 1, ilvl: 0, children: [{ text: 'Level 0 item' }] },
        { numId: 1, ilvl: 1, children: [{ text: 'Level 1 item' }] },
        { numId: 1, ilvl: 2, children: [{ text: 'Level 2 item' }] },
      ],
    }),
  });

  fixtures.push({
    name: 'table-colspan-rowspan',
    description: 'gridSpan colspan and vMerge rowspan chains',
    bytes: createDocx({
      body: [
        {
          kind: 'table',
          colWidthsDxa: [2400, 2400, 2400],
          rows: [
            {
              cells: [
                { paragraphs: [{ children: [{ text: 'A1' }] }], gridSpan: 2 },
                { paragraphs: [{ children: [{ text: 'C1' }] }] },
              ],
            },
            {
              cells: [
                { paragraphs: [{ children: [{ text: 'A2' }] }], vMerge: 'restart' },
                { paragraphs: [{ children: [{ text: 'B2' }] }] },
                { paragraphs: [{ children: [{ text: 'C2' }] }] },
              ],
            },
            {
              cells: [
                { paragraphs: [{ children: [{ text: '' }] }], vMerge: 'continue' },
                { paragraphs: [{ children: [{ text: 'B3' }] }] },
                { paragraphs: [{ children: [{ text: 'C3' }] }] },
              ],
            },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'table-header-cantsplit',
    description: 'tblHeader repeat row and cantSplit row flag',
    bytes: createDocx({
      body: [
        {
          kind: 'table',
          rows: [
            {
              header: true,
              cantSplit: true,
              cells: [
                { paragraphs: [{ children: [{ text: 'Header Col' }] }] },
                { paragraphs: [{ children: [{ text: 'Header Col 2' }] }] },
              ],
            },
            {
              cells: [
                { paragraphs: [{ children: [{ text: 'Data' }] }] },
                { paragraphs: [{ children: [{ text: 'More' }] }] },
              ],
            },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'hyperlinks-and-xss',
    description: 'External URL, internal bookmark anchor, and javascript: URL (sanitized)',
    bytes: createDocx({
      body: [
        {
          children: [
            {
              kind: 'hyperlink',
              href: 'https://example.com/safe',
              runs: [{ text: 'safe link' }],
            },
            { text: ' ' },
            {
              kind: 'bookmark',
              name: 'target-anchor',
              runs: [{ text: 'anchor text' }],
            },
            { text: ' ' },
            {
              kind: 'hyperlink',
              href: '#target-anchor',
              runs: [{ text: 'internal' }],
            },
            { text: ' ' },
            {
              kind: 'hyperlink',
              href: 'javascript:alert(1)',
              runs: [{ text: 'xss attempt' }],
            },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'image-dimensions-alt',
    description: 'wp:inline drawing with EMU extents and descr alt text',
    bytes: createDocx({
      media: { 'tiny.png': TINY_PNG },
      body: [
        {
          children: [
            {
              kind: 'image',
              mediaName: 'tiny.png',
              widthEmu: 1828800,
              heightEmu: 1828800,
              alt: 'One red pixel',
              title: 'Pixel',
            },
          ],
        },
      ],
    }),
  });

  fixtures.push({
    name: 'headers-footers-margins',
    description: 'Default header/footer parts and custom page margins',
    bytes: createDocx({
      marginsTwips: { top: 1800, right: 1200, bottom: 1800, left: 1200 },
      headerParagraphs: [{ children: [{ text: 'Header running text' }] }],
      footerParagraphs: [{ children: [{ text: 'Footer page footer' }] }],
      body: [{ children: [{ text: 'Main body with header/footer refs.' }] }],
    }),
  });

  fixtures.push({
    name: 'footnotes-and-breaks',
    description: 'Footnote reference with separator part and explicit page break',
    bytes: createDocx({
      footnotes: [{ id: 1, paragraphs: [{ children: [{ text: 'Footnote body content.' }] }] }],
      body: [
        {
          children: [{ text: 'Text with footnote' }, { kind: 'footnoteRef', id: 1 }, { text: ' and more.' }],
        },
        { kind: 'pageBreak' },
        { children: [{ text: 'After page break.' }] },
      ],
    }),
  });

  return fixtures;
}