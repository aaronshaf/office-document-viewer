import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  formatNumber,
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type ImageNode,
  type OfficeDocumentIR,
} from '../../src/index.js';

const ACADEMIC_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

function loadFlow(name: string): FlowDocumentIR {
  const doc: OfficeDocumentIR = parseDocument(new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, name))));
  if (doc.kind !== 'flow') throw new Error(`${name} did not parse as a flow document`);
  return doc;
}

function markers(blocks: readonly BlockNode[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph' && b.list !== undefined) out.push(b.list.markerText);
    else if (b.kind === 'table') for (const row of b.rows) for (const cell of row.cells) out.push(...markers(cell.blocks));
  }
  return out;
}

const listMarkers = (doc: FlowDocumentIR): string[] => doc.sections.flatMap((s) => markers(s.blocks));

const table = (fmt: string, rows: ReadonlyArray<readonly [number, string]>): void => {
  for (const [n, expected] of rows) expect(formatNumber(n, fmt), `${fmt}(${n})`).toBe(expected);
};

describe('ECMA-376 §17.18.59 international number formats', () => {
  it('hebrew1: gematria with 15 = טו and 16 = טז, up to 999', () => {
    table('hebrew1', [
      [1, 'א'], [2, 'ב'], [9, 'ט'], [10, 'י'], [11, 'יא'], [14, 'יד'], [15, 'טו'], [16, 'טז'], [17, 'יז'], [19, 'יט'],
      [20, 'כ'], [30, 'ל'], [40, 'מ'], [50, 'נ'], [60, 'ס'], [70, 'ע'], [80, 'פ'], [90, 'צ'], [99, 'צט'],
      [100, 'ק'], [115, 'קטו'], [116, 'קטז'], [200, 'ר'], [300, 'ש'], [400, 'ת'], [401, 'תא'],
      [500, 'תק'], [600, 'תר'], [700, 'תש'], [800, 'תת'], [900, 'תתק'], [999, 'תתקצט'],
      [1000, '1000'], [12345, '12345'], [0, '0'], [-1, '-1'],
    ]);
  });

  it('hebrew2: the 22-letter alphabet, repeating like Latin letter lists', () => {
    table('hebrew2', [[1, 'א'], [2, 'ב'], [11, 'כ'], [22, 'ת'], [23, 'אא'], [44, 'תת'], [45, 'אאא'], [0, '0'], [-3, '-3']]);
  });

  it('arabicAbjad: the 28-letter Abjad order', () => {
    table('arabicAbjad', [[1, 'أ'], [2, 'ب'], [3, 'ج'], [4, 'د'], [5, 'ه'], [10, 'ي'], [11, 'ك'], [20, 'ر'], [22, 'ت'], [28, 'غ'], [29, 'أأ'], [56, 'غغ'], [0, '0']]);
  });

  it('arabicAlpha: the 28-letter Hijaiyah order', () => {
    table('arabicAlpha', [[1, 'أ'], [2, 'ب'], [3, 'ت'], [4, 'ث'], [5, 'ج'], [8, 'د'], [27, 'و'], [28, 'ي'], [29, 'أأ'], [57, 'أأأ'], [-1, '-1']]);
  });

  it('aiueo / aiueoFullWidth: the 46 kana in a-i-u-e-o order', () => {
    for (const fmt of ['aiueo', 'aiueoFullWidth']) {
      table(fmt, [[1, 'ア'], [2, 'イ'], [3, 'ウ'], [4, 'エ'], [5, 'オ'], [6, 'カ'], [10, 'コ'], [11, 'サ'], [38, 'ヨ'], [43, 'ロ'], [44, 'ワ'], [45, 'ヲ'], [46, 'ン'], [47, 'アア'], [92, 'ンン'], [0, '0']]);
    }
  });

  it('iroha / irohaFullWidth: the 47 kana of the Iroha poem', () => {
    for (const fmt of ['iroha', 'irohaFullWidth']) {
      table(fmt, [[1, 'イ'], [2, 'ロ'], [3, 'ハ'], [4, 'ニ'], [5, 'ホ'], [6, 'ヘ'], [7, 'ト'], [8, 'チ'], [9, 'リ'], [10, 'ヌ'], [11, 'ル'], [12, 'ヲ'], [13, 'ワ'], [47, 'ス'], [48, 'イイ'], [94, 'スス'], [95, 'イイイ'], [-2, '-2']]);
    }
  });

  it('japaneseCounting / chineseCounting / chineseCountingThousand / ideographDigital: 一 … 九千九百九十九', () => {
    for (const fmt of ['japaneseCounting', 'chineseCounting', 'chineseCountingThousand', 'ideographDigital']) {
      table(fmt, [
        [1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [7, '七'], [8, '八'], [9, '九'],
        [10, '十'], [11, '十一'], [15, '十五'], [19, '十九'], [20, '二十'], [21, '二十一'], [45, '四十五'], [99, '九十九'],
        [100, '百'], [101, '百零一'], [110, '百一十'], [111, '百一十一'], [200, '二百'], [305, '三百零五'], [999, '九百九十九'],
        [1000, '千'], [1001, '千零一'], [1010, '千零一十'], [1100, '千一百'], [2000, '二千'], [2024, '二千零二十四'], [9999, '九千九百九十九'],
        [10000, '10000'], [0, '0'], [-5, '-5'],
      ]);
    }
  });

  it('ideographTraditional: the ten Heavenly Stems', () => {
    table('ideographTraditional', [[1, '甲'], [2, '乙'], [3, '丙'], [4, '丁'], [5, '戊'], [6, '己'], [7, '庚'], [8, '辛'], [9, '壬'], [10, '癸'], [11, '甲甲'], [0, '0']]);
  });

  it('ideographZodiac: the twelve Earthly Branches', () => {
    table('ideographZodiac', [[1, '子'], [2, '丑'], [3, '寅'], [4, '卯'], [5, '辰'], [6, '巳'], [7, '午'], [8, '未'], [9, '申'], [10, '酉'], [11, '戌'], [12, '亥'], [13, '子子'], [-1, '-1']]);
  });

  it('ganada: the fourteen Korean syllables', () => {
    table('ganada', [[1, '가'], [2, '나'], [3, '다'], [4, '라'], [5, '마'], [6, '바'], [7, '사'], [8, '아'], [9, '자'], [10, '차'], [11, '카'], [12, '타'], [13, '파'], [14, '하'], [15, '가가'], [0, '0']]);
  });

  it('chosung: the fourteen Korean consonants', () => {
    table('chosung', [[1, 'ㄱ'], [2, 'ㄴ'], [3, 'ㄷ'], [4, 'ㄹ'], [5, 'ㅁ'], [6, 'ㅂ'], [7, 'ㅅ'], [8, 'ㅇ'], [9, 'ㅈ'], [10, 'ㅊ'], [11, 'ㅋ'], [12, 'ㅌ'], [13, 'ㅍ'], [14, 'ㅎ'], [15, 'ㄱㄱ'], [-9, '-9']]);
  });

  it('leaves the existing formats untouched', () => {
    table('decimal', [[7, '7']]);
    table('lowerLetter', [[27, 'aa']]);
    table('upperRoman', [[14, 'XIV']]);
    table('hebrew3', [[3, '3']]);
  });
});

describe('real documents using international numbering', () => {
  it('docling-east-asian-lists.docx: chineseCounting, ideographTraditional and CJK script detection', () => {
    const doc = loadFlow('docling-east-asian-lists.docx');
    const m = listMarkers(doc);
    expect(m).toEqual(expect.arrayContaining(['甲.', '乙.', '丙.']));
    expect(m).toEqual(expect.arrayContaining(['第九条', '第十条', '第十一条']));
    expect(doc.detectedScripts).toContain('CJK');
  });

  it('lo-hebrew-rtl-list.docx: hebrew1 markers א. ב. ג.', () => {
    const doc = loadFlow('lo-hebrew-rtl-list.docx');
    expect(listMarkers(doc)).toEqual(['א.', 'ב.', 'ג.']);
  });

  it('docx4j-arabic-numbering.docx: Arabic script is detected', () => {
    const doc = loadFlow('docx4j-arabic-numbering.docx');
    expect(doc.detectedScripts).toContain('Arabic');
    expect(doc.detectedScripts).toContain('Latin');
  });

  it('ntu-dissertation-bilingual.docx: CJK is detected (charts and images contribute text)', () => {
    const doc = loadFlow('ntu-dissertation-bilingual.docx');
    expect(doc.detectedScripts).toEqual(expect.arrayContaining(['Latin', 'Greek', 'CJK']));
  });
});

// ---------------------------------------------------------------------------
// Script detection from image alt text / title
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function imageDoc(docPrAttrs: string): FlowDocumentIR {
  const body =
    `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" ${docPrAttrs}/>` +
    `<a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="pic.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId5" Type="${R}/image" Target="media/pic.png"/></Relationships>`),
    'word/media/pic.png': PNG_1X1,
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}"><w:body>${body}</w:body></w:document>`,
    ),
  });
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected a flow document');
  return doc;
}

function firstImage(doc: FlowDocumentIR): ImageNode | undefined {
  for (const s of doc.sections) {
    for (const b of s.blocks) {
      if (b.kind !== 'paragraph') continue;
      for (const n of b.children) if (n.kind === 'image') return n;
    }
  }
  return undefined;
}

describe('detectedScripts from non-text inline content', () => {
  it('collects image alt text', () => {
    const doc = imageDoc('name="" descr="図表 of results"');
    expect(firstImage(doc)?.alt).toBe('図表 of results');
    expect(doc.detectedScripts).toEqual(['Latin', 'CJK']);
  });

  it('collects image titles (the alt text is Latin, so Hebrew can only come from the title)', () => {
    const doc = imageDoc('name="" descr="Figure" title="שלום"');
    expect(firstImage(doc)?.alt).toBe('Figure');
    expect(firstImage(doc)?.title).toBe('שלום');
    expect(doc.detectedScripts).toContain('Hebrew');
  });

  it('reports no script for an image without alt text or title', () => {
    expect(imageDoc('name=""').detectedScripts).toEqual([]);
  });
});
