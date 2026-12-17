import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { collectIRViolations } from '../src/ir/validate.js';
import type { BlockNode, PresentationIR, SlideElement } from '../src/ir/types.js';
import { parseKeynote } from '../src/formats/iwork/keynote.js';

const MINIMAL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function encodeVarint(val: bigint | number): number[] {
  let n = typeof val === 'bigint' ? val : BigInt(val >>> 0);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function fVarint(fieldNumber: number, val: bigint | number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(val)];
}

function fFloat(fieldNumber: number, val: number): number[] {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setFloat32(0, val, true);
  return [...encodeVarint((fieldNumber << 3) | 5), ...buf];
}

function fDouble(fieldNumber: number, val: number): number[] {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, val, true);
  return [...encodeVarint((fieldNumber << 3) | 1), ...buf];
}

function fBytes(fieldNumber: number, data: Uint8Array | number[]): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(data.length), ...data];
}

function fString(fieldNumber: number, text: string): number[] {
  return fBytes(fieldNumber, strToU8(text));
}

function fRef(fieldNumber: number, id: number): number[] {
  return fBytes(fieldNumber, fVarint(1, id));
}

function concatBytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function encodeSnappyLiteralBlock(payload: Uint8Array): Uint8Array {
  const header = encodeVarint(payload.length);
  if (payload.length === 0) return new Uint8Array(header);
  const lenMinusOne = payload.length - 1;
  if (lenMinusOne < 60) return concatBytes(header, [(lenMinusOne << 2) | 0], payload);
  const extra: number[] = [];
  let rem = lenMinusOne;
  while (rem > 0) {
    extra.push(rem & 0xff);
    rem >>>= 8;
  }
  return concatBytes(header, [((59 + extra.length) << 2) | 0], extra, payload);
}

function encodeIwaArchiveFrame(identifier: number, type: number, bytes: Uint8Array): Uint8Array {
  const messageInfo = [...fVarint(1, type), ...fVarint(2, 1), ...fVarint(3, bytes.length)];
  const archiveInfo = new Uint8Array([...fVarint(1, identifier), ...fBytes(2, messageInfo)]);
  return concatBytes(encodeVarint(archiveInfo.length), archiveInfo, bytes);
}

function wrapIwaSnappyChunk(uncompressed: Uint8Array): Uint8Array {
  const block = encodeSnappyLiteralBlock(uncompressed);
  const len = block.length;
  return concatBytes([0x00, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff], block);
}

function geometryMessage(x: number, y: number, w: number, h: number): number[] {
  return [...fBytes(1, [...fFloat(1, x), ...fFloat(2, y)]), ...fBytes(2, [...fFloat(1, w), ...fFloat(2, h)])];
}

function drawableMessage(x: number, y: number, w: number, h: number): number[] {
  return fBytes(1, geometryMessage(x, y, w, h));
}

function shapeArchiveMessage(x: number, y: number, w: number, h: number, styleId?: number): number[] {
  return [...fBytes(1, drawableMessage(x, y, w, h)), ...(styleId === undefined ? [] : fRef(2, styleId))];
}

function placeholderMessage(x: number, y: number, w: number, h: number, storageId: number, kind: number, styleId?: number): number[] {
  const shapeInfo = [...fBytes(1, shapeArchiveMessage(x, y, w, h, styleId)), ...fRef(2, storageId), ...fRef(4, storageId)];
  return [...fBytes(1, shapeInfo), ...fVarint(2, kind)];
}

function shapeInfoMessage(x: number, y: number, w: number, h: number, storageId: number, styleId?: number): number[] {
  return [...fBytes(1, shapeArchiveMessage(x, y, w, h, styleId)), ...fRef(4, storageId)];
}

function colorFillStyle(r: number, g: number, b: number): number[] {
  const color = [...fFloat(3, r), ...fFloat(4, g), ...fFloat(5, b), ...fFloat(6, 1)];
  const fill = fBytes(1, color);
  return fBytes(11, fBytes(1, fill));
}

function refEntry(index: number, id: number): number[] {
  return fBytes(1, [...fVarint(1, index), ...fBytes(2, fVarint(1, id))]);
}

function storageMessage(text: string, paraStyleId: number, listStyleId?: number): number[] {
  const second = text.indexOf('\n');
  const paraData =
    second === -1
      ? fBytes(1, [...fVarint(1, 0), ...fVarint(2, 0), ...fVarint(3, 0)])
      : [
          ...fBytes(1, [...fVarint(1, 0), ...fVarint(2, 0), ...fVarint(3, 0)]),
          ...fBytes(1, [...fVarint(1, second + 1), ...fVarint(2, 0), ...fVarint(3, 0)]),
        ];
  return [
    ...fString(3, text),
    ...fBytes(5, refEntry(0, paraStyleId)),
    ...fBytes(6, paraData),
    ...(listStyleId === undefined ? [] : fBytes(7, refEntry(0, listStyleId))),
  ];
}

function frame(id: number, type: number, bytes: number[]): Uint8Array {
  return encodeIwaArchiveFrame(id, type, new Uint8Array(bytes));
}

function syntheticModernKey(): Uint8Array {
  const transition = fBytes(4, fBytes(2, [...fString(2, 'dissolve'), ...fDouble(3, 0.5), ...fVarint(6, 0)]));
  const objects = [
    frame(2, 11006, fBytes(4, [...fVarint(1, 50), ...fString(3, 'photo.jpg'), ...fString(4, 'photo.jpg')])),
    frame(1, 1, fRef(2, 10)),
    frame(10, 2, [...fBytes(3, [...fRef(2, 20), ...fRef(2, 21)]), ...fBytes(4, [...fFloat(1, 1024), ...fFloat(2, 768)])]),
    frame(20, 4, fRef(2, 30)),
    frame(21, 4, [...fRef(2, 31), ...fVarint(4, 1)]),
    frame(40, 9, colorFillStyle(1, 0, 0)),
    frame(41, 2025, colorFillStyle(0, 0, 1)),
    frame(110, 2021, [...fBytes(11, [...fVarint(1, 1), ...fFloat(3, 32), ...fString(5, 'Helvetica')]), ...fBytes(12, fVarint(1, 2))]),
    frame(111, 2021, fBytes(11, [...fFloat(3, 18), ...fString(5, 'Georgia')])),
    frame(120, 2023, [...fVarint(11, 2), ...fString(16, '•')]),
    frame(100, 2001, storageMessage('Hello Keynote', 110)),
    frame(101, 2001, storageMessage('Bullet A\nBullet B', 111, 120)),
    frame(102, 2001, storageMessage('Hidden slide', 111)),
    frame(103, 2001, storageMessage('Grouped', 111)),
    frame(104, 2001, storageMessage('Speaker note here', 111)),
    frame(70, 7, placeholderMessage(40, 30, 600, 80, 100, 2)),
    frame(71, 7, placeholderMessage(40, 140, 600, 300, 101, 3)),
    frame(72, 7, placeholderMessage(48, 36, 500, 70, 102, 2)),
    frame(60, 3005, [...fBytes(1, drawableMessage(400, 300, 120, 80)), ...fRef(11, 50)]),
    frame(81, 2011, shapeInfoMessage(10, 20, 80, 40, 103, 41)),
    frame(80, 3008, [...fBytes(1, drawableMessage(100, 50, 220, 120)), ...fRef(2, 81)]),
    frame(90, 15, fRef(1, 104)),
    frame(95, 16, [...fRef(1, 70), ...fString(2, 'by-bullet')]),
    frame(30, 5, [
      ...fRef(1, 40),
      ...fRef(5, 70),
      ...fRef(6, 71),
      ...fRef(7, 60),
      ...fRef(7, 80),
      ...fRef(42, 60),
      ...fRef(42, 80),
      ...fRef(42, 70),
      ...fRef(42, 71),
      ...fRef(27, 90),
      ...fRef(2, 95),
      ...transition,
    ]),
    frame(31, 5, [...fRef(1, 40), ...fRef(5, 72), ...fRef(42, 72)]),
  ];
  const iwa = wrapIwaSnappyChunk(concatBytes(...objects));
  return new Uint8Array(zipSync({ 'Index/Document.iwa': iwa, 'Data/photo.jpg': MINIMAL_JPEG }));
}

const LEGACY_XML = `<?xml version="1.0"?>
<key:presentation xmlns:sfa="http://developer.apple.com/namespaces/sfa" xmlns:sf="http://developer.apple.com/namespaces/sf" xmlns:key="http://developer.apple.com/namespaces/keynote2" key:play-mode="interactive">
  <key:size sfa:w="800" sfa:h="600"/>
  <sf:paragraphstyle sfa:ID="P1" sf:ident="titleStyle">
    <sf:property-map>
      <sf:fontSize><sf:number sfa:number="28" sfa:type="f"/></sf:fontSize>
      <sf:bold><sf:number sfa:number="1" sfa:type="i"/></sf:bold>
      <sf:fontName><sf:string sfa:string="Georgia"/></sf:fontName>
      <sf:alignment><sf:number sfa:number="2" sfa:type="i"/></sf:alignment>
      <sf:fontColor><sf:color sfa:r="0.1" sfa:g="0.2" sfa:b="0.3" sfa:a="1"/></sf:fontColor>
    </sf:property-map>
  </sf:paragraphstyle>
  <key:slide-list>
    <key:slide sfa:ID="BGSlide-0">
      <key:title-placeholder sfa:ID="Title">
        <sf:geometry>
          <sf:size sfa:w="400" sfa:h="80"/>
          <sf:position sfa:x="40" sfa:y="30"/>
        </sf:geometry>
        <key:text>
          <sf:text-storage>
            <sf:text-body>
              <sf:p sf:style="P1">Legacy Title</sf:p>
            </sf:text-body>
          </sf:text-storage>
        </key:text>
      </key:title-placeholder>
      <key:body-placeholder>
        <sf:geometry>
          <sf:size sfa:w="500" sfa:h="200"/>
          <sf:position sfa:x="40" sfa:y="120"/>
        </sf:geometry>
        <key:text>
          <sf:text-body>
            <sf:p sf:list-level="1">Bullet one</sf:p>
            <sf:p sf:list-level="1">Bullet two</sf:p>
          </sf:text-body>
        </key:text>
      </key:body-placeholder>
      <sf:media>
        <sf:geometry>
          <sf:size sfa:w="100" sfa:h="80"/>
          <sf:position sfa:x="12" sfa:y="16"/>
        </sf:geometry>
        <sf:image-media>
          <sf:filtered-image>
            <sf:unfiltered>
              <sf:data sf:path="photo.jpg"/>
            </sf:unfiltered>
          </sf:filtered-image>
        </sf:image-media>
      </sf:media>
      <sf:tabular-info>
        <sf:geometry>
          <sf:size sfa:w="200" sfa:h="80"/>
          <sf:position sfa:x="20" sfa:y="400"/>
        </sf:geometry>
        <sf:tabular-model sf:name="Scores" sf:num-header-rows="1">
          <sf:grid sf:numcols="2" sf:numrows="2">
            <sf:columns>
              <sf:grid-column sf:width="100"/>
              <sf:grid-column sf:width="100"/>
            </sf:columns>
            <sf:datasource>
              <sf:t><sf:ct sfa:s="Name"/></sf:t>
              <sf:t><sf:ct sfa:s="Score"/></sf:t>
              <sf:t><sf:ct sfa:s="Ada"/></sf:t>
              <sf:n sf:v="10"/>
            </sf:datasource>
          </sf:grid>
        </sf:tabular-model>
      </sf:tabular-info>
      <key:notes>
        <sf:text-body><sf:p>Speaker says hello</sf:p></sf:text-body>
      </key:notes>
    </key:slide>
    <key:slide sfa:ID="BGSlide-1" key:hidden="true">
      <key:title-placeholder>
        <sf:geometry>
          <sf:size sfa:w="300" sfa:h="60"/>
          <sf:position sfa:x="10" sfa:y="10"/>
        </sf:geometry>
        <key:text><sf:text-body><sf:p>Hidden legacy</sf:p></sf:text-body></key:text>
      </key:title-placeholder>
    </key:slide>
  </key:slide-list>
</key:presentation>
`;

function syntheticLegacyKey(gzipped: boolean): Uint8Array {
  const xml = strToU8(LEGACY_XML);
  return new Uint8Array(
    zipSync(
      gzipped
        ? { 'index.apxl.gz': gzipSync(xml), 'photo.jpg': MINIMAL_JPEG }
        : { 'index.apxl': xml, 'photo.jpg': MINIMAL_JPEG },
    ),
  );
}

function blockText(blocks: readonly BlockNode[] | undefined): string {
  if (blocks === undefined) return '';
  return blocks
    .map((block) => {
      if (block.kind !== 'paragraph') return '';
      return block.children
        .map((child) => {
          if (child.kind === 'text') return child.text;
          if (child.kind === 'hyperlink') return child.children.map((node) => (node.kind === 'text' ? node.text : '')).join('');
          return '';
        })
        .join('');
    })
    .join('\n');
}

function allText(doc: PresentationIR): string {
  return doc.slides
    .map((slide) => {
      const body = slide.elements
        .map((element) => (element.content.type === 'text' ? blockText(element.content.blocks) : element.content.type === 'table' ? blockText([element.content.table]) : ''))
        .join('\n');
      return `${body}\n${blockText(slide.speakerNotes)}`;
    })
    .join('\n');
}

function textElements(doc: PresentationIR): SlideElement[] {
  return doc.slides.flatMap((slide) => slide.elements.filter((element) => element.content.type === 'text'));
}

function imageAssets(doc: PresentationIR): number {
  return Object.values(doc.assets).filter((asset) => asset.mimeType.startsWith('image/') && asset.bytes.length >= 8).length;
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CACHE = path.join(REPO, 'tools/validation/.cache/iwork-candidates');
const SAMPLES = path.resolve(REPO, '../office-format-facts/spec-cache/iwork-samples');

function readIfPresent(filePath: string): Uint8Array | undefined {
  return existsSync(filePath) ? new Uint8Array(readFileSync(filePath)) : undefined;
}

describe('Keynote parser', () => {
  it('parses a synthetic modern IWA deck with text, fill, image, notes, builds, and a hidden slide', () => {
    const doc = parseKeynote(syntheticModernKey());
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.format).toBe('key');
    expect(doc.kind).toBe('presentation');
    expect(doc.slideWidthPt).toBe(1024);
    expect(doc.slideHeightPt).toBe(768);
    expect(doc.slides).toHaveLength(2);
    expect(doc.slides[0]?.hidden).toBeUndefined();
    expect(doc.slides[0]?.title).toBe('Hello Keynote');
    expect(doc.slides[0]?.backgroundColor).toBe('#ff0000');
    expect(doc.slides[0]?.transition?.kind).toBe('dissolve');
    expect(doc.slides[0]?.transition?.durationMs).toBe(500);
    expect(doc.slides[0]?.animationSteps?.length).toBeGreaterThan(0);
    expect(blockText(doc.slides[0]?.speakerNotes)).toContain('Speaker note here');
    expect(doc.slides[1]?.hidden).toBe(true);
    expect(doc.slides[1]?.title).toBe('Hidden slide');

    const text = allText(doc);
    expect(text).toContain('Hello Keynote');
    expect(text).toContain('Bullet A');
    expect(text).toContain('Bullet B');
    expect(text).toContain('Grouped');

    const titleRun = textElements(doc)
      .flatMap((element) => (element.content.type === 'text' ? element.content.blocks : []))
      .find((block) => block.kind === 'paragraph' && blockText([block]).includes('Hello Keynote'));
    expect(titleRun?.kind).toBe('paragraph');
    if (titleRun?.kind === 'paragraph') {
      const run = titleRun.children.find((child) => child.kind === 'text');
      expect(run?.kind).toBe('text');
      if (run?.kind === 'text') {
        expect(run.style.bold).toBe(true);
        expect(run.style.fontSizePt).toBe(32);
        expect(run.style.fontFamily).toBe('Helvetica');
      }
      expect(titleRun.style.alignment).toBe('center');
    }

    const bullet = textElements(doc)
      .flatMap((element) => (element.content.type === 'text' ? element.content.blocks : []))
      .find((block) => block.kind === 'paragraph' && blockText([block]).includes('Bullet A'));
    expect(bullet?.kind).toBe('paragraph');
    if (bullet?.kind === 'paragraph') {
      expect(bullet.list?.ordered).toBe(false);
      expect(bullet.list?.markerText).toBe('•');
    }

    const grouped = doc.slides[0]?.elements.find((element) => element.content.type === 'text' && blockText(element.content.type === 'text' ? element.content.blocks : []).includes('Grouped'));
    expect(grouped?.xPt).toBeCloseTo(110);
    expect(grouped?.yPt).toBeCloseTo(70);
    const shape = doc.slides[0]?.elements.find((element) => element.content.type === 'shape');
    expect(shape?.content.type === 'shape' ? shape.content.fill : undefined).toBe('#0000ff');

    const image = doc.slides[0]?.elements.find((element) => element.content.type === 'image');
    expect(image?.content.type).toBe('image');
    if (image?.content.type === 'image') {
      expect(doc.assets[image.content.image.assetId]?.mimeType).toBe('image/jpeg');
    }
    expect(imageAssets(doc)).toBeGreaterThan(0);
    expect(doc.fonts.some((font) => font.name === 'Helvetica')).toBe(true);
    expect(doc.detectedScripts).toContain('Latin');
  });

  it('parses a synthetic legacy index.apxl deck, including a gzipped index', () => {
    for (const bytes of [syntheticLegacyKey(false), syntheticLegacyKey(true)]) {
      const doc = parseKeynote(bytes);
      expect(collectIRViolations(doc)).toEqual([]);
      expect(doc.slideWidthPt).toBe(800);
      expect(doc.slideHeightPt).toBe(600);
      expect(doc.slides).toHaveLength(2);
      expect(doc.slides[0]?.title).toBe('Legacy Title');
      expect(allText(doc)).toContain('Bullet one');
      expect(allText(doc)).toContain('Speaker says hello');
      expect(doc.slides[1]?.hidden).toBe(true);
      expect(doc.slides[1]?.title).toBe('Hidden legacy');

      const title = textElements(doc)
        .flatMap((element) => (element.content.type === 'text' ? element.content.blocks : []))
        .find((block) => block.kind === 'paragraph' && blockText([block]) === 'Legacy Title');
      if (title?.kind === 'paragraph') {
        const run = title.children.find((child) => child.kind === 'text');
        if (run?.kind === 'text') {
          expect(run.style.bold).toBe(true);
          expect(run.style.fontSizePt).toBe(28);
          expect(run.style.fontFamily).toBe('Georgia');
          expect(run.style.color).toBe('#1a334d');
        }
        expect(title.style.alignment).toBe('center');
        expect(title.list).toBeUndefined();
      }
      const bullet = textElements(doc)
        .flatMap((element) => (element.content.type === 'text' ? element.content.blocks : []))
        .find((block) => block.kind === 'paragraph' && blockText([block]) === 'Bullet one');
      expect(bullet?.kind === 'paragraph' ? bullet.list?.markerText : undefined).toBe('•');

      const image = doc.slides[0]?.elements.find((element) => element.content.type === 'image');
      expect(image?.xPt).toBe(12);
      expect(image?.content.type === 'image' ? doc.assets[image.content.image.assetId]?.bytes.length : 0).toBeGreaterThan(8);

      const table = doc.slides[0]?.elements.find((element) => element.content.type === 'table');
      expect(table?.content.type === 'table' ? table.content.table.rows : []).toHaveLength(2);
      if (table?.content.type === 'table') {
        const header = blockText(table.content.table.rows[0]?.cells[0]?.blocks);
        const score = blockText(table.content.table.rows[1]?.cells[1]?.blocks);
        expect(header).toBe('Name');
        expect(score).toBe('10');
        expect(table.content.table.caption).toBe('Scores');
      }
    }
  });

  it('parses cached real Keynote decks with no IR violations', () => {
    const cases: { file: string; slides: number; text: string; images: boolean }[] = [
      { file: path.join(CACHE, 'key-python-packaging.key'), slides: 9, text: 'Python Packaging', images: true },
      { file: path.join(CACHE, 'key-pybind11-basics.key'), slides: 22, text: 'pybind11', images: true },
      { file: path.join(CACHE, 'key-docker-compose-lecture.key'), slides: 6, text: 'docker-compose', images: true },
      { file: path.join(SAMPLES, 'apache__tika/testKeynote.key'), slides: 3, text: 'Apache Tika', images: false },
      { file: path.join(SAMPLES, 'apache__tika/testKeynote2013.key'), slides: 3, text: 'sample presentation', images: true },
      { file: path.join(SAMPLES, 'apache__tika/testKeynote2018.key'), slides: 2, text: 'Libreoffice', images: false },
      { file: path.join(SAMPLES, 'psobot__keynote-parser/table.key'), slides: 1, text: '', images: true },
    ];
    const present = cases.filter((item) => existsSync(item.file));
    if (present.length === 0) return; // corpus caches are optional (CI / machines without iWork samples)

    for (const item of present) {
      const doc = parseKeynote(readIfPresent(item.file)!);
      const violations = collectIRViolations(doc);
      expect(violations, item.file).toEqual([]);
      expect(doc.slides, item.file).toHaveLength(item.slides);
      expect(doc.slideWidthPt, item.file).toBeGreaterThan(0);
      expect(doc.slideHeightPt, item.file).toBeGreaterThan(0);
      const text = allText(doc);
      if (item.text !== '') expect(text, item.file).toContain(item.text);
      if (item.images) expect(imageAssets(doc), item.file).toBeGreaterThan(0);
    }

    const tableBytes = readIfPresent(path.join(SAMPLES, 'psobot__keynote-parser/table.key'));
    if (tableBytes !== undefined) {
      const doc = parseKeynote(tableBytes);
      const table = doc.slides.flatMap((slide) => slide.elements).find((element) => element.content.type === 'table');
      expect(table?.content.type).toBe('table');
      if (table?.content.type === 'table') expect(table.content.table.rows.length).toBeGreaterThan(0);
    }

    const notesBytes = readIfPresent(path.join(SAMPLES, 'apache__tika/testKeynote2013.key'));
    if (notesBytes !== undefined) {
      const doc = parseKeynote(notesBytes);
      expect(doc.slides.some((slide) => blockText(slide.speakerNotes).includes('nice note'))).toBe(true);
    }
  });
});
