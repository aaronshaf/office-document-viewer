import fc from 'fast-check';
import type {
  BlockNode,
  BorderEdge,
  BoxBorders,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
  PresentationIR,
  TableBlock,
  TextAlignment,
} from '@office-document-viewer/core';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { describe, expect, it } from 'vitest';
import { renderDocumentToHtml } from '../../src/html.js';
import {
  alignmentToCss,
  borderEdgeCss,
  borderSpacePt,
  bordersToCss,
  cellDiagonalBackground,
  cssDeclAttr,
  cssDeclToRecord,
  diagonalCellGradient,
  dirAttr,
  escapeAttr,
  escapeHtml,
  hexRelativeLuminance,
  isDarkTheme,
  isLightHexColor,
  isPureWhitePageBackground,
  isVeryDarkHexColor,
  langAttr,
  neutralizeDangerousEscapes,
  parseHexRgb,
  pt,
  roundPt,
  spacingToCssPadding,
  splitStylePair,
  srgbRelativeLuminance,
  styleAttr,
} from '../../src/html/escape.js';

/** Runs production and turns a thrown error into data, so a crash is an observation the law judges. */
function attempt<T>(fn: () => T): { value: T } | { threw: string } {
  try {
    return { value: fn() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : 'non-error throw' };
  }
}

/** The recorded observations as one record keyed by checkpoint. */
function recorded(observations: ReadonlyArray<Observation>): Record<string, unknown> {
  return Object.fromEntries(observations.map((o) => [o.checkpoint, o.value]));
}

/** Wraps a model result the way `attempt` wraps a production result. */
function ok<T>(value: T): { value: T } {
  return { value };
}

function agree(law: string, observations: ReadonlyArray<Observation>, expected: unknown): Verdict {
  return differs('result', law, recorded(observations), expected) ?? pass;
}

/** Reference HTML escaping: the five specials, then the three neutralized attribute-injection spellings. */
const ENTITY: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function modelNeutralize(text: string): string {
  return text
    .replace(/onerror\s*=/gi, 'onerror&#61;')
    .replace(/onload\s*=/gi, 'onload&#61;')
    .replace(/javascript\s*:/gi, 'javascript&#58;');
}

function modelEscape(text: unknown): string {
  const source = text === undefined || text === null ? '' : String(text);
  return modelNeutralize(Array.from(source, (ch) => ENTITY[ch] ?? ch).join(''));
}

/** Reference sRGB parse: `#rgb` or `#rrggbb`, case-insensitive, surrounding whitespace ignored. */
function modelRgb(color: unknown): [number, number, number] | undefined {
  if (typeof color !== 'string') {
    return undefined;
  }
  const t = color.trim().toLowerCase();
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(t)) {
    return undefined;
  }
  const digits = t.slice(1);
  const pairs =
    digits.length === 3
      ? [digits[0] + digits[0], digits[1] + digits[1], digits[2] + digits[2]]
      : [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 6)];
  return [Number.parseInt(pairs[0] as string, 16), Number.parseInt(pairs[1] as string, 16), Number.parseInt(pairs[2] as string, 16)];
}

function modelLuminance(r: number, g: number, b: number): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const LUMINANCE_TOLERANCE = 1e-12;

function closeTo(actual: unknown, expected: number | undefined): boolean {
  if (expected === undefined) {
    return actual === undefined;
  }
  return typeof actual === 'number' && Math.abs(actual - expected) <= LUMINANCE_TOLERANCE;
}

const HEX_DIGIT = fc.constantFrom(...'0123456789abcdefABCDEF'.split(''));

const HOSTILE_PAYLOADS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  'javascript:alert(1)',
  '</style><script>',
  'url(javascript:alert(1))',
  'expression(alert(1))',
] as const;

function htmlLooksXssSafe(html: string): string | undefined {
  if (/<script/i.test(html)) {
    return 'unescaped <script';
  }
  if (/\sonerror=/i.test(html)) {
    return 'onerror= handler';
  }
  if (/\sonload=/i.test(html)) {
    return 'onload= handler';
  }
  if (/<\/style>/i.test(html)) {
    return 'raw </style>';
  }
  if (/\b(href|src)\s*=\s*"[^"]*javascript:/i.test(html)) {
    return 'javascript: in href/src';
  }
  return undefined;
}

const emptyStyle = {} as const;

function para(text: string, children?: InlineNode[]): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: emptyStyle,
    pagination: {},
    children: children ?? [{ kind: 'text', text, style: emptyStyle }],
  };
}

function flowDoc(blocks: BlockNode[], extra: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: {
      widthPt: 612,
      heightPt: 792,
      orientation: 'portrait',
      marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
      headerDistancePt: 36,
      footerDistancePt: 36,
      columns: 1,
      differentFirstPage: false,
      evenAndOddHeaders: false,
    }, blocks }],
    footnotes: {},
    ...extra,
  };
}


const ESCAPE_TOKENS = [
  '&', '<', '>', '"', "'", 'a', 'Z', '0', ' ', '\n', '\t', 'é', '=', ':', '&amp;', '&#39;',
  'onerror', 'OnError', 'ONLOAD', 'onload', 'javascript', 'JavaScript', 'JAVASCRIPT',
] as const;

const escapeInput = fc.oneof(
  { weight: 6, arbitrary: fc.array(fc.constantFrom(...ESCAPE_TOKENS), { minLength: 0, maxLength: 10 }).map((t) => t.join('')) },
  { weight: 1, arbitrary: fc.string({ maxLength: 24 }) },
  { weight: 1, arbitrary: fc.constantFrom('', 'onerror=', 'onerror  =x', 'onload\t=', 'javascript:', 'javascript \n:', '<script>alert(1)</script>') },
  { weight: 1, arbitrary: fc.constantFrom(undefined as unknown as string, null as unknown as string) },
);

oracleProperty({
  id: 'renderer.escape-html-contract',
  owns: [
    'packages/renderer/src/html/escape.ts#escapeHtml',
    'packages/renderer/src/html/escape.ts#escapeAttr',
    'packages/renderer/src/html/escape.ts#neutralizeDangerousEscapes',
  ],
  law: {
    statement:
      'escapeHtml replaces & < > " \' with their entities, treats undefined and null as the empty string, and rewrites onerror=, onload= and javascript: (any case, optional whitespace before = or :) to numeric-entity spellings; escapeAttr equals escapeHtml; neutralizeDangerousEscapes applies only the rewrite.',
    authority: 'src/html/escape.ts',
    limits: 'Strings of up to 10 tokens mixing specials, handler words and whitespace, short random strings, undefined and null.',
  },
  histories: { arbitrary: escapeInput, runs: 300, fixedSeeds: [1, 2, 3] },
  work: { ratio: 1 },
  model(input: string) {
    const out: Record<string, unknown> = {
      html: ok(modelEscape(input)),
      attr: ok(modelEscape(input)),
    };
    if (typeof input === 'string') {
      out.neutral = ok(modelNeutralize(input));
    }
    return out;
  },
  driver(input, observe) {
    observe('html', attempt(() => escapeHtml(input)));
    observe('attr', attempt(() => escapeAttr(input)));
    if (typeof input === 'string') {
      observe('neutral', attempt(() => neutralizeDangerousEscapes(input)));
    }
  },
  check(_input, observations, expected): Verdict {
    return agree('escape contract', observations, expected);
  },
});

const hexColorInput = fc.oneof(
  { weight: 4, arbitrary: fc.array(HEX_DIGIT, { minLength: 3, maxLength: 3 }).map((d) => `#${d.join('')}`) },
  { weight: 6, arbitrary: fc.array(HEX_DIGIT, { minLength: 6, maxLength: 6 }).map((d) => `#${d.join('')}`) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fc.constantFrom('', ' ', '\t', '\n'), fc.array(HEX_DIGIT, { minLength: 3, maxLength: 6 }), fc.constantFrom('', ' ', '\n'))
      .map(([pre, d, post]) => `${pre}#${d.join('')}${post}`),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      '#000', '#fff', '#FFF', '#000000', '#ffffff', '#FFFFFF', '#808080', '#777', '#7f7f7f', '#0a0a0a', '#101010',
      '#1c1c1c', '#202020', '#bcbcbc', '#c0c0c0', '#ff0000', '#00ff00', '#0000ff', '#f00', '#0f0', '#00f',
      '', '#', '#ab', '#abcd', '#abcde', '#abcdefa', 'abc', 'abcdef', '#ggg', '#12345g', 'red', 'rgb(0,0,0)',
      '##abc', '#a b', 'transparent',
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom(undefined, null, 12, true) as fc.Arbitrary<unknown> },
) as fc.Arbitrary<unknown>;

oracleProperty({
  id: 'renderer.hex-luminance-contract',
  owns: [
    'packages/renderer/src/html/escape.ts#parseHexRgb',
    'packages/renderer/src/html/escape.ts#hexRelativeLuminance',
    'packages/renderer/src/html/escape.ts#isVeryDarkHexColor',
    'packages/renderer/src/html/escape.ts#isLightHexColor',
    'packages/renderer/src/html/escape.ts#isPureWhitePageBackground',
  ],
  law: {
    statement:
      'parseHexRgb reads #rgb / #rrggbb (case-insensitive, trimmed) into 0-255 channels and is undefined for anything else; hexRelativeLuminance is the WCAG relative luminance of that color; isVeryDarkHexColor is luminance < 0.08, isLightHexColor is luminance > 0.5, both false for non-colors; isPureWhitePageBackground is exactly #fff or #ffffff after trim and lowercasing.',
    authority: 'WCAG 2.x relative luminance / src/html/escape.ts',
    limits: 'Generated 3 and 6 digit colors, padded colors, malformed colors and non-string values.',
  },
  histories: { arbitrary: hexColorInput, runs: 300, fixedSeeds: [5, 6, 7] },
  work: { ratio: 1 },
  model(color: unknown) {
    const rgb = modelRgb(color);
    const lum = rgb === undefined ? undefined : modelLuminance(rgb[0], rgb[1], rgb[2]);
    const out: Record<string, unknown> = {
      rgb: ok(rgb),
      veryDark: ok(lum !== undefined && lum < 0.08),
      light: ok(lum !== undefined && lum > 0.5),
    };
    if (typeof color === 'string') {
      out.white = ok(['#ffffff', '#fff'].includes(color.trim().toLowerCase()));
    } else if (color === undefined) {
      out.white = ok(false);
    }
    return { fields: out, lum };
  },
  driver(color, observe) {
    observe('rgb', attempt(() => parseHexRgb(color as string)));
    observe('veryDark', attempt(() => isVeryDarkHexColor(color as string)));
    observe('light', attempt(() => isLightHexColor(color as string)));
    if (typeof color === 'string' || color === undefined) {
      observe('white', attempt(() => isPureWhitePageBackground(color)));
    }
    const lum = attempt(() => hexRelativeLuminance(color as string));
    observe('lum', 'value' in lum ? lum.value : lum);
  },
  check(_input, observations, expected): Verdict {
    const { fields, lum } = expected as { fields: Record<string, unknown>; lum: number | undefined };
    const seen = recorded(observations);
    const { lum: seenLum, ...rest } = seen;
    return (
      differs('result', 'hex color contract', rest, fields) ??
      (closeTo(seenLum, lum)
        ? pass
        : violation('lum', 'hexRelativeLuminance is the WCAG relative luminance', lum, { actual: seenLum }))
    );
  },
});

const channelInput = fc.oneof(
  fc.integer({ min: 0, max: 255 }),
  fc.constantFrom(0, 255, 0.03928 * 255, 0.03928 * 255 + 1e-6, 0.03928 * 255 - 1e-6, 10, 11, 127.5),
  fc.double({ min: 0, max: 255, noNaN: true }),
);

oracleProperty({
  id: 'renderer.srgb-luminance-contract',
  owns: ['packages/renderer/src/html/escape.ts#srgbRelativeLuminance'],
  law: {
    statement:
      'srgbRelativeLuminance(r, g, b) is 0.2126 R + 0.7152 G + 0.0722 B over the linearized channels, where a channel s = c/255 is s/12.92 up to and including 0.03928 and ((s + 0.055)/1.055)^2.4 above it.',
    authority: 'WCAG 2.x relative luminance definition (sRGB)',
    limits: 'Channel values in 0..255, including the 0.03928 knee and fractional channels; comparison tolerance 1e-12.',
  },
  histories: { arbitrary: fc.tuple(channelInput, channelInput, channelInput), runs: 300, fixedSeeds: [8, 9] },
  work: { ratio: 1 },
  model([r, g, b]: [number, number, number]) {
    return modelLuminance(r, g, b);
  },
  driver([r, g, b], observe) {
    const result = attempt(() => srgbRelativeLuminance(r, g, b));
    observe('lum', 'value' in result ? result.value : result);
  },
  check(_input, observations, expected): Verdict {
    const seen = recorded(observations).lum;
    return closeTo(seen, expected as number)
      ? pass
      : violation('lum', 'srgbRelativeLuminance matches the sRGB definition', expected, { actual: seen });
  },
});

const THEMES = [undefined, 'light', 'dark', 'high-contrast', 'high-contrast-light', 'high-contrast-dark'] as const;

oracleProperty({
  id: 'renderer.dark-theme-contract',
  owns: ['packages/renderer/src/html/escape.ts#isDarkTheme'],
  law: {
    statement: 'isDarkTheme is true exactly for the dark, high-contrast and high-contrast-dark themes.',
    authority: 'src/html/escape.ts',
    limits: 'Every OdvTheme value and undefined.',
  },
  histories: { arbitrary: fc.constantFrom(...THEMES), runs: 30, fixedSeeds: [10] },
  work: { ratio: 1 },
  model(theme: (typeof THEMES)[number]) {
    return { dark: ok(theme === 'dark' || theme === 'high-contrast' || theme === 'high-contrast-dark') };
  },
  driver(theme, observe) {
    observe('dark', attempt(() => isDarkTheme(theme)));
  },
  check(_input, observations, expected): Verdict {
    return agree('dark theme contract', observations, expected);
  },
});

const tagLetters = fc.stringMatching(/^[A-Za-z]{1,4}$/);
const tagSubtag = fc.stringMatching(/^[A-Za-z0-9]{1,9}$/);
const langInput = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(undefined, '', 'en', 'EN', 'eng', 'e', 'engl', 'en-US', 'zh-Hans', 'en-', '-en', 'en--US', 'en-a', 'en-abcdefgh', 'en-abcdefghi', 'en_US', 'en US', '12bad', 'e1', 'en-1234', 'x-klingon', '"><x', 'en"onerror=', 'e\n', 'en\n', 'en-US\n', 'ab-cd-ef', 'ab-c', 'ab-cd-e') },
  {
    weight: 6,
    arbitrary: fc
      .tuple(tagLetters, fc.array(tagSubtag, { minLength: 0, maxLength: 3 }))
      .map(([head, rest]) => [head, ...rest].join('-')),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 8 }) },
);
const dirInput = fc.constantFrom('ltr', 'rtl', undefined);

oracleProperty({
  id: 'renderer.lang-dir-attr-contract',
  owns: ['packages/renderer/src/html/escape.ts#langAttr', 'packages/renderer/src/html/escape.ts#dirAttr'],
  law: {
    statement:
      'langAttr emits \' lang="<tag>"\' for a BCP-47 tag (2-3 letter language subtag followed by any number of 2-8 alphanumeric subtags joined by "-") and nothing otherwise; dirAttr emits \' dir="ltr"\' or \' dir="rtl"\' for those directions and nothing for undefined.',
    authority: 'WCAG 3.1.2 / ECMA-376 §17.3.2.20 / src/html/escape.ts',
    limits: 'Fixed boundary tags, generated tags with 0-3 subtags of 1-9 characters, short random strings.',
  },
  histories: { arbitrary: fc.record({ tag: langInput, dir: dirInput }), runs: 300, fixedSeeds: [4, 13] },
  work: { ratio: 1 },
  model({ tag, dir }: { tag: string | undefined; dir: 'ltr' | 'rtl' | undefined }) {
    let valid = false;
    if (tag !== undefined) {
      const parts = tag.split('-');
      valid =
        /^[A-Za-z]{2,3}$/.test(parts[0] as string) &&
        parts.slice(1).every((p) => /^[A-Za-z0-9]{2,8}$/.test(p));
    }
    return {
      lang: ok(valid ? ` lang="${modelEscape(tag)}"` : ''),
      dir: ok(dir === undefined ? '' : ` dir="${dir}"`),
    };
  },
  driver({ tag, dir }, observe) {
    observe('lang', attempt(() => langAttr(tag)));
    observe('dir', attempt(() => dirAttr(dir)));
  },
  check(_input, observations, expected): Verdict {
    return agree('lang and dir contract', observations, expected);
  },
});

const ALIGNMENTS = [undefined, 'left', 'center', 'right', 'justify', 'start', 'end'] as const;
const numberInput = fc.oneof(
  fc.constantFrom(0, -0, 1, -1, 0.5, 1.005, 2.675, 1.234, 1.235, 12, 100.456, 1e21, 1e-7, Number.NaN),
  fc.double({ min: -50, max: 400 }),
  fc.integer({ min: -20, max: 200 }),
);
const spaceInput = fc.oneof(
  fc.constantFrom(undefined, 0, -0, -1, 0.004, 0.005, 1.005, 2, 2.345, 31, Number.NaN),
  fc.double({ min: -5, max: 40, noNaN: true }),
);

oracleProperty({
  id: 'renderer.css-number-helpers-contract',
  owns: [
    'packages/renderer/src/html/escape.ts#pt',
    'packages/renderer/src/html/escape.ts#roundPt',
    'packages/renderer/src/html/escape.ts#borderSpacePt',
    'packages/renderer/src/html/escape.ts#alignmentToCss',
    'packages/renderer/src/html/escape.ts#spacingToCssPadding',
  ],
  law: {
    statement:
      'pt(n) is "<n>pt"; roundPt rounds to two decimals; borderSpacePt is the two-decimal rounding of a strictly positive spacePt and 0 for an absent edge, absent, zero, negative or NaN spacePt; alignmentToCss is the identity on alignments and undefined for undefined; spacingToCssPadding is "padding: <top>pt <right>pt <bottom>pt <left>pt".',
    authority: 'src/html/escape.ts',
    limits: 'Finite doubles, -0, NaN, 1e21, rounding ties, all six alignments.',
  },
  histories: {
    arbitrary: fc.record({
      n: numberInput,
      sides: fc.tuple(numberInput, numberInput, numberInput, numberInput),
      space: spaceInput,
      noEdge: fc.boolean(),
      align: fc.constantFrom(...ALIGNMENTS),
    }),
    runs: 300,
    fixedSeeds: [14, 15],
  },
  work: { ratio: 1 },
  model({ n, sides, space, noEdge, align }) {
    const rounded = (v: number) => Math.round(v * 100) / 100;
    const [top, right, bottom, left] = sides as [number, number, number, number];
    return {
      pt: ok(`${n}pt`),
      round: ok(rounded(n)),
      space: ok(noEdge ? 0 : space !== undefined && space > 0 ? rounded(space) : 0),
      align: ok(align),
      padding: ok(`padding: ${top}pt ${right}pt ${bottom}pt ${left}pt`),
    };
  },
  driver({ n, sides, space, noEdge, align }, observe) {
    observe('pt', attempt(() => pt(n)));
    observe('round', attempt(() => roundPt(n)));
    const edge: BorderEdge | undefined = noEdge
      ? undefined
      : { style: 'single', widthPt: 1, ...(space === undefined ? {} : { spacePt: space }) };
    observe('space', attempt(() => borderSpacePt(edge)));
    observe('align', attempt(() => alignmentToCss(align as TextAlignment | undefined)));
    observe('padding', attempt(() => spacingToCssPadding({ top: sides[0], right: sides[1], bottom: sides[2], left: sides[3] })));
  },
  check(_input, observations, expected): Verdict {
    return agree('css number helpers contract', observations, expected);
  },
});

const BORDER_STYLES = ['none', 'single', 'double', 'dotted', 'dashed', 'thick'] as const;
const edgeInput: fc.Arbitrary<BorderEdge> = fc
  .record({
    style: fc.constantFrom(...BORDER_STYLES),
    widthPt: fc.constantFrom(0, 0.5, 1, 1.5, 1.99, 2, 2.01, 3, 6, 0.25),
    color: fc.constantFrom(undefined, '#abc', '#112233', 'red'),
  })
  .map(({ style, widthPt, color }) => (color === undefined ? { style, widthPt } : { style, widthPt, color }));
const maybeEdge = fc.option(edgeInput, { nil: undefined });

function modelEdge(edge: BorderEdge): string {
  if (edge.style === 'none') {
    return 'none';
  }
  const style = edge.style === 'single' || edge.style === 'thick' ? 'solid' : edge.style;
  const width =
    edge.style === 'thick' ? (edge.widthPt < 2 ? 2 : edge.widthPt) : edge.widthPt > 0 && edge.widthPt < 0.5 ? 0.5 : edge.widthPt;
  return `${width}pt ${style} ${edge.color === undefined ? 'currentColor' : edge.color}`;
}

function modelGradient(edge: BorderEdge, kind: 'down' | 'up'): string {
  const color = edge.color === undefined ? 'currentColor' : edge.color;
  const half = `${Math.max(edge.widthPt, 0.5) / 2}pt`;
  const direction = kind === 'down' ? 'to bottom right' : 'to top right';
  return `linear-gradient(${direction}, transparent calc(50% - ${half}), ${color} calc(50% - ${half}), ${color} calc(50% + ${half}), transparent calc(50% + ${half}))`;
}

oracleProperty({
  id: 'renderer.border-css-contract',
  owns: [
    'packages/renderer/src/html/escape.ts#borderEdgeCss',
    'packages/renderer/src/html/escape.ts#bordersToCss',
    'packages/renderer/src/html/escape.ts#diagonalCellGradient',
    'packages/renderer/src/html/escape.ts#cellDiagonalBackground',
  ],
  law: {
    statement:
      'borderEdgeCss is "<width>pt <style> <color>" with single and thick drawn as solid, none rendered as "none", positive widths floored at 0.5pt, thick at least 2pt wide and a missing color as currentColor; bordersToCss joins the present edges as "border-top/right/bottom/left: <edge>" with "; " in that order and is empty without borders; diagonalCellGradient is a 50% gradient line half the border width either side, to bottom right for down and to top right for up; cellDiagonalBackground joins the down then up gradients of diagonals whose style is not none with ", " and is undefined when there are none.',
    authority: 'src/html/escape.ts',
    limits: 'All six border styles, widths around the 2pt thick minimum, absent/present colors, every present/absent combination of edges and diagonals.',
  },
  histories: {
    arbitrary: fc.record({
      edge: edgeInput,
      top: maybeEdge,
      right: maybeEdge,
      bottom: maybeEdge,
      left: maybeEdge,
      noBorders: fc.boolean(),
      down: maybeEdge,
      up: maybeEdge,
    }),
    runs: 400,
    fixedSeeds: [16, 17, 18],
  },
  work: { ratio: 1 },
  model({ edge, top, right, bottom, left, noBorders, down, up }) {
    const sides: ReadonlyArray<readonly [string, BorderEdge | undefined]> = [
      ['top', top],
      ['right', right],
      ['bottom', bottom],
      ['left', left],
    ];
    const parts = sides.flatMap(([name, e]) => (e === undefined ? [] : [`border-${name}: ${modelEdge(e)}`]));
    const layers: string[] = [];
    if (down !== undefined && down.style !== 'none') {
      layers.push(modelGradient(down, 'down'));
    }
    if (up !== undefined && up.style !== 'none') {
      layers.push(modelGradient(up, 'up'));
    }
    return {
      edge: ok(modelEdge(edge)),
      borders: ok(noBorders ? '' : parts.join('; ')),
      gradDown: ok(modelGradient(edge, 'down')),
      gradUp: ok(modelGradient(edge, 'up')),
      diagonal: ok(layers.length === 0 ? undefined : layers.join(', ')),
    };
  },
  driver({ edge, top, right, bottom, left, noBorders, down, up }, observe) {
    observe('edge', attempt(() => borderEdgeCss(edge)));
    const borders: BoxBorders | undefined = noBorders
      ? undefined
      : {
          ...(top === undefined ? {} : { top }),
          ...(right === undefined ? {} : { right }),
          ...(bottom === undefined ? {} : { bottom }),
          ...(left === undefined ? {} : { left }),
        };
    observe('borders', attempt(() => bordersToCss(borders)));
    observe('gradDown', attempt(() => diagonalCellGradient(edge, 'down')));
    observe('gradUp', attempt(() => diagonalCellGradient(edge, 'up')));
    observe(
      'diagonal',
      attempt(() =>
        cellDiagonalBackground({
          ...(down === undefined ? {} : { diagonalDown: down }),
          ...(up === undefined ? {} : { diagonalUp: up }),
        }),
      ),
    );
  },
  check(_input, observations, expected): Verdict {
    return agree('border css contract', observations, expected);
  },
});

const STYLE_KEYS = ['color', 'width', 'content', '--x', 'font-family'] as const;
const STYLE_VALUES = [
  undefined, '', 'red', '10pt', '"><script>alert(1)</script>', 'a & b', "it's", 'onerror=1', 'javascript:x', 'url("x")', '0',
] as const;
const styleRecord = fc.dictionary(fc.constantFrom(...STYLE_KEYS), fc.constantFrom(...STYLE_VALUES), { maxKeys: 5 });
const declString = fc.oneof(
  fc.constantFrom('', 'color: red', 'width: 10pt', 'content: "<bad>"', 'a: b; c: d', '"><script>', "x: it's", 'onerror=1', 'javascript:alert(1)'),
  fc.array(fc.constantFrom('a: 1', 'b:2', 'c : "x"', '&', "'", '<'), { minLength: 0, maxLength: 4 }).map((p) => p.join('; ')),
);

oracleProperty({
  id: 'renderer.style-attr-contract',
  owns: ['packages/renderer/src/html/escape.ts#styleAttr', 'packages/renderer/src/html/escape.ts#cssDeclAttr'],
  law: {
    statement:
      'styleAttr drops undefined and empty values, joins the rest as "key: value" with "; " and returns \' style="<escaped css>"\', or nothing when no entry is left; cssDeclAttr returns \' style="<escaped css>"\' for a non-empty declaration string and nothing for the empty string; the css is attribute-escaped.',
    authority: 'src/html/escape.ts',
    limits: 'Style maps of up to five keys with hostile, empty and undefined values; short declaration strings with specials.',
  },
  histories: { arbitrary: fc.record({ styles: styleRecord, decl: declString }), runs: 300, fixedSeeds: [19, 20] },
  work: { ratio: 1 },
  model({ styles, decl }: { styles: Record<string, string | undefined>; decl: string }) {
    const entries = Object.entries(styles).filter(([, v]) => v !== undefined && v !== '');
    return {
      styleAttr: ok(entries.length === 0 ? '' : ` style="${modelEscape(entries.map(([k, v]) => `${k}: ${v}`).join('; '))}"`),
      cssDeclAttr: ok(decl === '' ? '' : ` style="${modelEscape(decl)}"`),
    };
  },
  driver({ styles, decl }, observe) {
    observe('styleAttr', attempt(() => styleAttr(styles)));
    observe('cssDeclAttr', attempt(() => cssDeclAttr(decl)));
  },
  check(_input, observations, expected): Verdict {
    return agree('style attribute contract', observations, expected);
  },
});

const pairInput = fc.oneof(
  fc.constantFrom('a:1', ' a : b ', 'nocolon', '', ':x', 'a:', ':', 'a:b:c', 'url(x:y)', 'margin-top: 4pt', ' : ', '  spaced  '),
  fc.tuple(fc.stringMatching(/^[a-z -]{0,6}$/), fc.stringMatching(/^[a-z0-9 :]{0,6}$/), fc.boolean()).map(([k, v, colon]) => (colon ? `${k}:${v}` : `${k}${v}`)),
);
const recordCssInput = fc.oneof(
  fc.constantFrom('', 'a:1', 'a:1; b:2', ';', 'x', 'a:1; ; b:2', 'a:1; a:2', 'a: b:c; d: e', 'a:1;b:2', '; ', 'k: v; '),
  fc.array(pairInput, { minLength: 0, maxLength: 4 }).map((parts) => parts.join('; ')),
);

oracleProperty({
  id: 'renderer.style-parse-contract',
  owns: ['packages/renderer/src/html/escape.ts#splitStylePair', 'packages/renderer/src/html/escape.ts#cssDeclToRecord'],
  law: {
    statement:
      'splitStylePair splits at the first colon into trimmed [property, value] and is ["", ""] without a colon; cssDeclToRecord is {} for the empty string and otherwise maps each "; "-separated declaration through splitStylePair, later declarations replacing earlier ones.',
    authority: 'src/html/escape.ts',
    limits: 'Fixed boundary pairs (leading colon, no value, extra colons) and short generated declarations.',
  },
  histories: { arbitrary: fc.record({ pair: pairInput, css: recordCssInput }), runs: 300, fixedSeeds: [21, 22] },
  work: { ratio: 1 },
  model({ pair, css }: { pair: string; css: string }) {
    const split = (p: string): [string, string] => {
      const at = p.indexOf(':');
      return at === -1 ? ['', ''] : [p.slice(0, at).trim(), p.slice(at + 1).trim()];
    };
    const record: Record<string, string> = {};
    if (css !== '') {
      for (const declaration of css.split('; ')) {
        const [k, v] = split(declaration);
        record[k] = v;
      }
    }
    return { split: ok(split(pair)), record: ok(record) };
  },
  driver({ pair, css }, observe) {
    observe('split', attempt(() => splitStylePair(pair)));
    observe('record', attempt(() => cssDeclToRecord(css)));
  },
  check(_input, observations, expected): Verdict {
    return agree('style parse contract', observations, expected);
  },
});

oracleProperty({
  id: 'renderer.xss-invariance',
  owns: [
    'packages/renderer/src/html/escape.ts#escapeHtml',
    'packages/renderer/src/html/escape.ts#escapeAttr',
    'packages/renderer/src/html/escape.ts#neutralizeDangerousEscapes',
    'packages/renderer/src/html/escape.ts#pt',
    'packages/renderer/src/html/escape.ts#parseHexRgb',
    'packages/renderer/src/html/escape.ts#srgbRelativeLuminance',
    'packages/renderer/src/html/escape.ts#isVeryDarkHexColor',
    'packages/renderer/src/html/escape.ts#isDarkTheme',
    'packages/renderer/src/html/escape.ts#hexRelativeLuminance',
    'packages/renderer/src/html/escape.ts#isLightHexColor',
    'packages/renderer/src/html/escape.ts#isPureWhitePageBackground',
    'packages/renderer/src/html/escape.ts#alignmentToCss',
    'packages/renderer/src/html/escape.ts#borderEdgeCss',
    'packages/renderer/src/html/escape.ts#diagonalCellGradient',
    'packages/renderer/src/html/escape.ts#cellDiagonalBackground',
    'packages/renderer/src/html/escape.ts#bordersToCss',
    'packages/renderer/src/html/escape.ts#spacingToCssPadding',
    'packages/renderer/src/html/escape.ts#styleAttr',
    'packages/renderer/src/html/escape.ts#cssDeclAttr',
    'packages/renderer/src/html/escape.ts#splitStylePair',
    'packages/renderer/src/html/escape.ts#cssDeclToRecord',
    'packages/renderer/src/html/escape.ts#dirAttr',
    'packages/renderer/src/html/escape.ts#borderSpacePt',
    'packages/renderer/src/html/escape.ts#roundPt',
    'packages/renderer/src/html/escape.ts#langAttr',
  ],
  law: {
    statement:
      'Hostile strings injected into flow and presentation IR surfaces never produce active markup vectors (<script, onerror=/onload=, </style>, or javascript: in href/src) in renderDocumentToHtml output.',
    authority: 'src/html renderer XSS contract',
    limits: 'Combined hostile payloads in text, links, tables, charts, comments, footnotes, and slides.',
  },
  histories: {
    arbitrary: fc.record({
      payload: fc.constantFrom(...HOSTILE_PAYLOADS),
      slot: fc.constantFrom(
        'text',
        'heading',
        'hyperlink',
        'image',
        'footnote',
        'comment',
        'caption',
        'chart',
        'slideTitle',
        'speakerNotes',
      ),
    }),
    runs: 400,
    fixedSeeds: [7, 8, 9],
  },
  model({ payload }: { payload: string }) {
    return { payload };
  },
  driver({ payload, slot }, observe) {
    let doc: FlowDocumentIR | PresentationIR;
    if (slot === 'slideTitle' || slot === 'speakerNotes') {
      doc = {
        kind: 'presentation',
        format: 'pptx',
        metadata: {},
        fonts: [],
        detectedScripts: [],
        assets: {},
        diagnostics: [],
        slideWidthPt: 960,
        slideHeightPt: 540,
        slides: [
          {
            index: 0,
            title: slot === 'slideTitle' ? payload : 'Safe',
            elements: [],
            speakerNotes: slot === 'speakerNotes' ? [para(payload)] : undefined,
          },
        ],
      };
    } else {
      const table: TableBlock | undefined =
        slot === 'caption'
          ? {
              kind: 'table',
              columnWidthsPt: [100],
              rows: [
                {
                  isHeader: false,
                  cantSplit: false,
                  cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('cell')] }],
                },
              ],
              caption: payload,
              description: payload,
            }
          : undefined;

      const blocks: BlockNode[] = [];
      if (slot === 'heading') {
        blocks.push({ ...para(payload), headingLevel: 2 });
      } else if (slot === 'hyperlink') {
        blocks.push(
          para('x', [
            {
              kind: 'hyperlink',
              href: payload,
              external: true,
              tooltip: payload,
              children: [{ kind: 'text', text: payload, style: emptyStyle }],
            },
          ]),
        );
      } else if (slot === 'image') {
        blocks.push(
          para('x', [
            {
              kind: 'image',
              assetId: 'missing',
              alt: payload,
              title: payload,
            },
          ]),
        );
      } else if (slot === 'chart') {
        blocks.push(
          para('x', [
            {
              kind: 'chart',
              chartKind: 'bar',
              title: payload,
              alt: payload,
              categories: [payload],
              series: [{ name: payload, values: [1] }],
            },
          ]),
        );
      } else if (table) {
        blocks.push(table);
      } else {
        blocks.push(para(payload));
      }

      doc = flowDoc(blocks, {
        comments:
          slot === 'comment'
            ? {
                c1: { id: 'c1', text: payload, author: payload },
              }
            : undefined,
        footnotes:
          slot === 'footnote'
            ? {
                n1: {
                  id: 'n1',
                  kind: 'footnote',
                  blocks: [para(payload)],
                },
              }
            : {},
      });
    }

    const { html } = renderDocumentToHtml(doc, { showMarkup: slot === 'comment' });
    observe('html', html);
    observe('violation', htmlLooksXssSafe(html));
  },
  check(_input, observations: ReadonlyArray<Observation>): Verdict {
    const reason = observations.find((o) => o.checkpoint === 'violation')?.value;
    if (reason !== undefined) {
      return violation('violation', 'XSS vector in HTML', 'none', {
        actual: reason,
        html: String(observations.find((o) => o.checkpoint === 'html')?.value ?? '').slice(0, 200),
      });
    }
    return pass;
  },
});


describe('xss-escape oracle smoke', () => {
  it('flags known-bad HTML fixtures', () => {
    expect(htmlLooksXssSafe('<script>')).toBeDefined();
    expect(htmlLooksXssSafe('a onerror=b')).toBeDefined();
    expect(htmlLooksXssSafe('<a href="javascript:alert(1)">')).toBeDefined();
    expect(htmlLooksXssSafe(escapeHtml('safe'))).toBeUndefined();
  });
});
