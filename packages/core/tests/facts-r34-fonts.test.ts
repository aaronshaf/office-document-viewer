import { describe, expect, it } from 'vitest';
import { deobfuscateOdttf } from '../src/formats/ooxml/fonts.js';
import { mergeRunProps, parseRunProps } from '../src/formats/docx/styles.js';
import { resolveDmlTypeface } from '../src/formats/pptx/text.js';
import type { Theme } from '../src/formats/ooxml/theme.js';
import { parseXml } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const theme: Theme = {
  colors: {},
  majorFont: { latin: 'MajLat', ea: 'MajEa', cs: 'MajCs' },
  minorFont: { latin: 'MinLat', ea: 'MinEa', cs: 'MinCs' },
};
const rPr = (inner: string) => parseXml(`<w:rPr xmlns:w="${W}">${inner}</w:rPr>`, 't.xml');

describe('w:rFonts cascade', () => {
  it('child literal ascii overrides parent theme-resolved font', () => {
    const parent = parseRunProps(rPr('<w:rFonts w:asciiTheme="majorHAnsi"/>'), theme);
    expect(parent.fontFamily).toBe('MajLat');
    const child = parseRunProps(rPr('<w:rFonts w:ascii="Literal"/>'), theme);
    expect(mergeRunProps(parent, child).fontFamily).toBe('Literal');
  });
  it('child literal eastAsia/cs override parent theme fonts', () => {
    const parent = parseRunProps(rPr('<w:rFonts w:eastAsiaTheme="minorEastAsia" w:cstheme="minorBidi"/>'), theme);
    const child = parseRunProps(rPr('<w:rFonts w:eastAsia="EA" w:cs="CS"/>'), theme);
    const m = mergeRunProps(parent, child);
    expect(m.eastAsiaFont).toBe('EA');
    expect(m.csFont).toBe('CS');
  });
});

describe('DrawingML theme font tokens', () => {
  it.each([
    ['+mj-lt', 'MajLat'], ['+mn-lt', 'MinLat'], ['+mj-ea', 'MajEa'],
    ['+mn-ea', 'MinEa'], ['+mj-cs', 'MajCs'], ['+mn-cs', 'MinCs'],
  ])('%s -> %s', (tok, out) => expect(resolveDmlTypeface(tok, theme)).toBe(out));
  it('passes literals through and drops unknown tokens', () => {
    expect(resolveDmlTypeface('Arial', theme)).toBe('Arial');
    expect(resolveDmlTypeface('+zz-lt', theme)).toBeUndefined();
    expect(resolveDmlTypeface('+mj-lt', undefined)).toBeUndefined();
  });
});

describe('odttf deobfuscation', () => {
  it('XORs bytes 0..31 with reversed GUID key and leaves 32+ unchanged', () => {
    const guid = '{00112233-4455-6677-8899-AABBCCDDEEFF}';
    const key = [0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00];
    const input = new Uint8Array(40).fill(0xa5);
    const out = deobfuscateOdttf(input, guid);
    for (let i = 0; i < 32; i++) expect(out[i]).toBe(0xa5 ^ key[i % 16]!);
    for (let i = 32; i < 40; i++) expect(out[i]).toBe(0xa5);
    expect(input[0]).toBe(0xa5);
  });
});

describe('w:kern parsing', () => {
  it('converts half-points to pt; 0 kept', () => {
    expect(parseRunProps(rPr('<w:kern w:val="24"/>'), undefined).kerningPt).toBe(12);
    expect(parseRunProps(rPr('<w:kern w:val="0"/>'), undefined).kerningPt).toBe(0);
  });
});
