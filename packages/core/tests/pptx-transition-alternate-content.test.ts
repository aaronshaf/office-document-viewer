import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { parsePptx } from '../src/formats/pptx/index.js';

/** MS-PPTX §3.1: `mc:AlternateContent` selects a `p14:ripple` transition, with a `p:fade` fallback for down-level readers. */
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" xmlns:pX="urn:example:unknown"';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const EMPTY_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

function rels(entries: ReadonlyArray<readonly [string, string, string]>): string {
  return `${XML_HEAD}<Relationships xmlns="${REL_NS}">${entries.map(([id, t, target]) => `<Relationship Id="${id}" Type="${RT}/${t}" Target="${target}"/>`).join('')}</Relationships>`;
}

function deck(slideTail: string): Uint8Array {
  const parts: Record<string, string> = {
    '_rels/.rels': rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    'ppt/_rels/presentation.xml.rels': rels([
      ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
      ['rId2', 'slide', 'slides/slide1.xml'],
    ]),
    'ppt/presentation.xml': `${XML_HEAD}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([]),
    'ppt/slideMasters/slideMaster1.xml': `${XML_HEAD}<p:sldMaster ${NS}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld></p:sldMaster>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': `${XML_HEAD}<p:sldLayout ${NS}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld></p:sldLayout>`,
    'ppt/slides/_rels/slide1.xml.rels': rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]),
    'ppt/slides/slide1.xml': `${XML_HEAD}<p:sld ${NS}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>${slideTail}</p:sld>`,
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, strToU8(v)])));
}

const RIPPLE_AC =
  '<mc:AlternateContent><mc:Choice Requires="p14"><p:transition spd="slow" p14:dur="2000"><p14:ripple dir="ld"/></p:transition></mc:Choice><mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>';

describe('PPTX transitions inside mc:AlternateContent (MS-PPTX §3.1)', () => {
  it('selects the p14 extension branch when its Requires prefix is understood, honouring p14:dur over spd', () => {
    const ir = parsePptx(deck(RIPPLE_AC));
    expect(ir.slides[0]?.transition).toEqual({ kind: 'ripple', speed: 'slow', durationMs: 2000 });
  });

  it('falls back to the ISO transition when the Choice requires a namespace the viewer does not understand', () => {
    const ir = parsePptx(deck(RIPPLE_AC.replace('Requires="p14"', 'Requires="pX"')));
    expect(ir.slides[0]?.transition).toEqual({ kind: 'fade', speed: 'slow', durationMs: 1000 });
  });

  it('never merges the Choice and Fallback branches into one effect', () => {
    const ir = parsePptx(deck(RIPPLE_AC));
    expect(ir.slides[0]?.transition?.kind).toBe('ripple');
  });

  it('keeps a plain top-level p:transition unaffected and ignores AlternateContent that holds no transition', () => {
    const plain = parsePptx(deck('<p:transition spd="fast"><p:wipe/></p:transition>'));
    expect(plain.slides[0]?.transition).toEqual({ kind: 'wipe', speed: 'fast', durationMs: 500 });
    const other = parsePptx(deck('<mc:AlternateContent><mc:Choice Requires="p14"><p:timing/></mc:Choice><mc:Fallback><p:timing/></mc:Fallback></mc:AlternateContent>'));
    expect(other.slides[0]?.transition).toBeUndefined();
  });

  it('ignores a malformed p14:dur and uses the speed preset', () => {
    const ir = parsePptx(deck(RIPPLE_AC.replace('p14:dur="2000"', 'p14:dur="soon"')));
    expect(ir.slides[0]?.transition).toEqual({ kind: 'ripple', speed: 'slow', durationMs: 1000 });
  });
});
