import type { ChartNode, FieldNode, FormControlState, ImageNode, InlineNode, RunRevision, RunStyle } from '../../ir/types.js';
import { findDescendant, getAttr, textContent, type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import { wAttr, wChild, wChildren } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
import { parseDrawing, parseOleObject, parseVmlPicture } from './drawing.js';
import type { FieldFrame } from './context.js';
import {
  resolveFormCheckbox,
  resolveFormDropdown,
  resolveFormTextValue,
} from '../ooxml/formControls.js';
import { addInstruction, beginField, emitInline, endField, separateField, textOfNodes } from './fields.js';
import { formatNumber, normalizeBullet } from './numbering.js';
import { applyComplexScriptStyle, type ComplexScriptOverrides, parseRunProps, resolveRunStyle } from './styles.js';
import { applyW14TextEffectsToStyle, decodeSymExChar, parseW14TextEffects } from './wordExtensions.js';

/** Per-paragraph state shared with runs. */
export interface ParagraphState {
  readonly styleId: string | undefined;
  /** Active tracked change (`w:ins` / `w:del`) while its children are parsed. */
  revision?: RunRevision | undefined;
}

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u{20000}-\u{2FFFF}]/u;
const CS_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/** OOXML namespace prefixes understood by ODV when evaluating `mc:Choice/@Requires` (ECMA-376 Part 3 §10.2.1). */
const SUPPORTED_MCE_PREFIXES: ReadonlySet<string> = new Set([
  'w',
  'w14',
  'w15',
  'w16',
  'w16se',
  'w16cid',
  'w16cex',
  'w16sdtdh',
  'w16du',
  'w16sdtfl',
  'w16cei',
  'a',
  'a14',
  'pic',
  'wp',
  'wp14',
  'r',
  'm',
  'c',
  'dgm',
  'v',
  'o',
  'w10',
  'wps',
  'wpg',
  'asvg',
  'mc',
]);

/** Picks the branch of `mc:AlternateContent` to render: the first Choice whose Requires prefixes are all supported, else the first Fallback. */
export function pickAlternateContent(el: XmlElement): XmlElement | undefined {
  const choices: XmlElement[] = [];
  let fallback: XmlElement | undefined;
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== NS.mc) continue;
    if (child.localName === 'Choice') choices.push(child);
    else if (child.localName === 'Fallback' && fallback === undefined) fallback = child;
  }
  for (const choice of choices) {
    const requires = (getAttr(choice, null, 'Requires') ?? '').trim();
    const tokens = requires === '' ? [] : requires.split(/\s+/);
    if (!tokens.every((t) => SUPPORTED_MCE_PREFIXES.has(t))) continue;
    // Prefer VML fallback for vector-only DrawingML shapes (`wps:wsp` without `wps:txbx`) when a Fallback exists.
    if (
      fallback !== undefined &&
      tokens.includes('wps') &&
      !tokens.includes('wpg') &&
      findDescendant(choice, NS.wps, 'wsp') !== undefined &&
      findDescendant(choice, NS.wps, 'txbx') === undefined
    ) {
      continue;
    }
    if (
      fallback !== undefined &&
      tokens.includes('wpg') &&
      findDescendant(choice, NS.wpg, 'wgp') === undefined &&
      findDescendant(choice, NS.w, 'r') === undefined &&
      findDescendant(choice, NS.w, 'p') === undefined
    ) {
      continue;
    }
    return choice;
  }
  return fallback;
}

function styleForText(
  base: RunStyle,
  text: string,
  eastAsia: string | undefined,
  cs: string | undefined,
  csOverrides?: ComplexScriptOverrides,
  languageCs?: string,
  languageEa?: string,
): RunStyle {
  if (eastAsia !== undefined && CJK_RE.test(text)) {
    return { ...base, fontFamily: eastAsia, ...(languageEa !== undefined ? { language: languageEa } : {}) };
  }
  if (languageEa !== undefined && CJK_RE.test(text)) return { ...base, language: languageEa };
  if (CS_RE.test(text)) {
    // §17.3.2: complex-script characters take `bCs` / `iCs` / `szCs` (an RTL run already has them applied).
    const styled = base.direction === 'rtl' ? base : applyComplexScriptStyle(base, csOverrides);
    const langStyled = languageCs !== undefined ? { ...styled, language: languageCs } : styled;
    return cs !== undefined ? { ...langStyled, fontFamily: cs } : langStyled;
  }
  return base;
}

/**
 * `toRunStyle` omits `underline: 'none'` so a cascaded off-switch is indistinguishable from
 * "never specified". Explicit `w:u/@w:val="none"` on the run must survive so a hyperlink
 * wrapper (`<a>` / Hyperlink character style) does not re-underline the run.
 *
 * Character-style cascades that already resolved to `undefined` (`w:rStyle` + `w:u val="none"`)
 * keep the omitted form so existing underline-off tests stay stable; a run with no `w:rStyle`
 * and an explicit none is the hyperlink-inner case that must be distinguishable.
 */
function withExplicitUnderlineNone(style: RunStyle, directUnderline: RunStyle['underline'] | undefined, characterStyleId: string | undefined): RunStyle {
  if (directUnderline !== 'none' || characterStyleId !== undefined || style.underline === 'none') return style;
  return { ...style, underline: 'none' };
}

/**
 * Visible `w:t` / `w:delText` payload. XML parsers keep every character (including the
 * leading/trailing spaces Word marks with `xml:space="preserve"`); never trim here — those
 * spaces are the only gap between `Page`/`PAGE`/`of`/`NUMPAGES` and before `w:hyperlink`.
 */
function runText(el: XmlElement): string {
  return textContent(el);
}

/** Clean Unicode equivalents for common Symbol-font glyphs (keyed by code with the 0xF000 offset removed). */
const SYMBOL_MAP: Readonly<Record<number, string>> = {
  0xb7: '\u2022', 0xa7: '\u2663', 0xa8: '\u2666', 0xa9: '\u2665', 0xaa: '\u2660',
  0xa3: '\u2264', 0xb3: '\u2265', 0xb1: '\u00B1', 0xb4: '\u00D7', 0xb8: '\u00F7', 0xb9: '\u2260', 0xbb: '\u2248',
  0xa5: '\u221E', 0xb6: '\u2202', 0xd1: '\u2207', 0xd6: '\u221A', 0xe5: '\u2211', 0xd5: '\u220F', 0xf2: '\u222B',
  0xac: '\u2190', 0xad: '\u2191', 0xae: '\u2192', 0xaf: '\u2193', 0xab: '\u2194', 0xde: '\u21D2', 0xdb: '\u21D4',
  0x61: '\u03B1', 0x62: '\u03B2', 0x63: '\u03C7', 0x64: '\u03B4', 0x65: '\u03B5', 0x66: '\u03C6', 0x67: '\u03B3',
  0x68: '\u03B7', 0x69: '\u03B9', 0x6b: '\u03BA', 0x6c: '\u03BB', 0x6d: '\u03BC', 0x6e: '\u03BD', 0x6f: '\u03BF',
  0x70: '\u03C0', 0x71: '\u03B8', 0x72: '\u03C1', 0x73: '\u03C3', 0x74: '\u03C4', 0x75: '\u03C5', 0x77: '\u03C9',
  0x78: '\u03BE', 0x79: '\u03C8', 0x7a: '\u03B6',
  0x41: '\u0391', 0x42: '\u0392', 0x43: '\u03A7', 0x44: '\u0394', 0x45: '\u0395', 0x46: '\u03A6', 0x47: '\u0393',
  0x48: '\u0397', 0x49: '\u0399', 0x4b: '\u039A', 0x4c: '\u039B', 0x4d: '\u039C', 0x4e: '\u039D', 0x4f: '\u039F',
  0x50: '\u03A0', 0x51: '\u0398', 0x52: '\u03A1', 0x53: '\u03A3', 0x54: '\u03A4', 0x55: '\u03A5', 0x57: '\u03A9',
  0x58: '\u039E', 0x59: '\u03A8', 0x5a: '\u0396',
};

/** Clean Unicode equivalents for common Wingdings glyphs. */
const WINGDINGS_MAP: Readonly<Record<number, string>> = {
  0xfc: '\u2713', 0xfb: '\u2717', 0xfd: '\u2612', 0xfe: '\u2611', 0xa8: '\u25A1', 0x6f: '\u25A1', 0x71: '\u2751',
  0xa7: '\u25AA', 0x6e: '\u25A0', 0x6c: '\u25CF', 0x76: '\u2756', 0xd8: '\u27A2', 0xe8: '\u2794', 0xf0: '\u27A4',
  0x46: '\u2690', 0x4a: '\u263A', 0x4c: '\u2639', 0x58: '\u2620', 0x2a: '\u2709', 0x28: '\u260E', 0xab: '\u2605',
  0xe0: '\u2192', 0xdf: '\u2190', 0xe1: '\u2191', 0xe2: '\u2193',
};

/** Decodes a `w:sym` (`w:font` + hex `w:char`) to portable Unicode text. */
export function symbolText(char: string, font?: string): string {
  const code = Number.parseInt(char, 16);
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
  const inPua = code >= 0xf000 && code <= 0xf0ff;
  const low = inPua ? code - 0xf000 : code;
  const f = (font ?? '').trim().toLowerCase();
  if (f === 'symbol') {
    const m = SYMBOL_MAP[low];
    if (m !== undefined) return m;
  } else if (f.startsWith('wingdings')) {
    const m = WINGDINGS_MAP[low];
    if (m !== undefined) return m;
  }
  if (inPua) {
    // Unknown PUA glyph: the low byte as Latin-1 is a safe fallback for printable codes, else a bullet.
    return low >= 0x20 && low !== 0x7f && (f === '' || f === 'symbol') ? String.fromCharCode(low) : normalizeBullet(String.fromCharCode(code));
  }
  return String.fromCodePoint(code);
}

function pushImage(ctx: DocxContext, out: InlineNode[], image: ImageNode | ChartNode | undefined): void {
  if (image) emitInline(ctx, out, image);
}

/** `commentIds` property for a text run created while one or more comment ranges are open. */
function commentAnchor(ctx: DocxContext): { commentIds?: readonly string[] } {
  return ctx.activeCommentIds.size > 0 ? { commentIds: [...ctx.activeCommentIds] } : {};
}

/** Concatenated `w:t` text beneath `el` (e.g. a ruby `w:rt`). */
function plainText(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== NS.w) continue;
    if (child.localName === 't') out += textContent(child);
    else out += plainText(child);
  }
  return out;
}

function ptabAlignment(v: string | undefined): 'left' | 'center' | 'right' | undefined {
  return v === 'left' || v === 'center' || v === 'right' ? v : undefined;
}

type FfDataKind = 'checkbox' | 'dropdown' | 'textInput';

interface FfDataSpec {
  readonly kind: FfDataKind;
  readonly checkedAttr?: boolean | null | undefined;
  readonly defaultChecked?: boolean | null | undefined;
  readonly entries?: readonly string[];
  readonly resultIdx?: number | null | undefined;
  readonly defaultIdx?: number | null | undefined;
  readonly defaultText?: string | null | undefined;
  readonly maxLength?: number | null | undefined;
}

type FieldFrameWithFf = FieldFrame & { ffData?: FfDataSpec };

function ffToggle(el: XmlElement | undefined): boolean | null | undefined {
  if (el === undefined) return undefined;
  const val = wAttr(el, 'val');
  if (val === undefined) return true;
  const norm = val.trim().toLowerCase();
  if (norm === '0' || norm === 'false' || norm === 'off') return false;
  return true;
}

function ffIndex(el: XmlElement | undefined): number | null | undefined {
  if (el === undefined) return undefined;
  const n = Number.parseInt(wAttr(el, 'val') ?? '', 10);
  return Number.isInteger(n) ? n : null;
}

/** Legacy `w:ffData` block inside a field-begin `w:fldChar`. */
function parseFfData(ffData: XmlElement): FfDataSpec | undefined {
  const checkBox = wChild(ffData, 'checkBox');
  if (checkBox !== undefined) {
    return {
      kind: 'checkbox',
      checkedAttr: ffToggle(wChild(checkBox, 'checked')),
      defaultChecked: ffToggle(wChild(checkBox, 'default')),
    };
  }
  const ddList = wChild(ffData, 'ddList');
  if (ddList !== undefined) {
    const entries = wChildren(ddList, 'listEntry')
      .map((e) => wAttr(e, 'val') ?? '')
      .filter((s) => s !== '');
    return {
      kind: 'dropdown',
      entries,
      resultIdx: ffIndex(wChild(ddList, 'result')),
      defaultIdx: ffIndex(wChild(ddList, 'default')),
    };
  }
  const textInput = wChild(ffData, 'textInput');
  if (textInput !== undefined) {
    const maxRaw = wAttr(wChild(textInput, 'maxLength'), 'val');
    const maxLength = maxRaw === undefined ? undefined : Number.parseInt(maxRaw, 10);
    return {
      kind: 'textInput',
      defaultText: wAttr(wChild(textInput, 'default'), 'val') ?? null,
      maxLength: Number.isInteger(maxLength) ? maxLength : null,
    };
  }
  return undefined;
}

function firstInlineStyle(nodes: readonly InlineNode[]): RunStyle {
  for (const n of nodes) if (n.kind === 'text') return n.style;
  return {};
}

function fieldFromFfData(spec: FfDataSpec, swallowed: readonly InlineNode[], style: RunStyle): FieldNode {
  const resultText = textOfNodes(swallowed).trim();
  const base: Pick<FieldNode, 'kind' | 'fieldType' | 'style'> = { kind: 'field', fieldType: 'unknown', style };

  if (spec.kind === 'checkbox') {
    const checked = resolveFormCheckbox(spec.checkedAttr, spec.defaultChecked);
    const formControl: FormControlState = { kind: 'checkbox', checked };
    // Legacy FORMCHECKBOX fields usually show the label outside the field; omit empty-result glyphs for text parity.
    const fallbackText = resultText !== '' ? resultText : '';
    return { ...base, fallbackText, formControl };
  }

  if (spec.kind === 'dropdown') {
    const entries = spec.entries ?? [];
    const selected = resolveFormDropdown(entries, spec.resultIdx, spec.defaultIdx);
    const fallbackText = resultText !== '' ? resultText : (selected ?? '');
    const formControl: FormControlState = {
      kind: 'dropdown',
      ...(selected !== null ? { selectedText: selected } : {}),
      ...(entries.length > 0 ? { options: entries } : {}),
    };
    return { ...base, fallbackText, formControl };
  }

  const resolved = resolveFormTextValue(resultText || null, spec.defaultText, spec.maxLength);
  const formControl: FormControlState = {
    kind: 'text',
    ...(spec.maxLength !== null && spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
  };
  return { ...base, fallbackText: resolved, formControl };
}

function endFfDataField(ctx: DocxContext, out: InlineNode[]): void {
  const frame = ctx.fieldStack.pop() as FieldFrameWithFf | undefined;
  if (frame === undefined || frame.ffData === undefined) return;
  const node = fieldFromFfData(frame.ffData, frame.swallowed, frame.style ?? firstInlineStyle(frame.swallowed));
  emitInline(ctx, out, node);
}

function ptabLeader(v: string | undefined): 'none' | 'dot' | 'hyphen' | 'underscore' | undefined {
  switch (v) {
    case 'none':
    case 'dot':
    case 'hyphen':
    case 'underscore':
      return v;
    case 'middleDot':
      return 'dot';
    case 'heavy':
      return 'underscore';
    default:
      return undefined;
  }
}

/**
 * Marker text of the `ordinal`-th footnote/endnote reference: `w:numFmt` (default `decimal` for footnotes,
 * `lowerRoman` for endnotes), `w:numStart` and `w:numRestart="eachSect"`; section-level `w:footnotePr` /
 * `w:endnotePr` override the `word/settings.xml` ones.
 */
function noteMarker(ctx: DocxContext, kind: 'footnote' | 'endnote', global: number, inSection: number): string {
  const settings = ctx.noteSettings;
  const docLevel = settings?.document[kind];
  const sectionLevel = settings?.sections[ctx.counters.section]?.[kind];
  const numFmt = sectionLevel?.numFmt ?? docLevel?.numFmt ?? (kind === 'footnote' ? 'decimal' : 'lowerRoman');
  const numStart = sectionLevel?.numStart ?? docLevel?.numStart ?? 1;
  const restart = sectionLevel?.numRestart ?? docLevel?.numRestart ?? 'continuous';
  const ordinal = restart === 'eachSect' ? inSection : global;
  return formatNumber(numStart + ordinal - 1, numFmt);
}

/** Parses a `w:r` element, emitting inline nodes through the field router. */
export function parseRun(run: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  const rPr = wChild(run, 'rPr');
  const direct = parseRunProps(rPr, ctx.theme);
  const resolved = resolveRunStyle(ctx.styles, {
    paragraphStyleId: ps.styleId,
    characterStyleId: direct.styleId,
    table: ctx.table,
    direct,
  });
  const w14Effects = parseW14TextEffects(rPr);
  const effectStyle = applyW14TextEffectsToStyle(resolved.style, w14Effects);

  let buffer = '';
  const flush = (): void => {
    // Whitespace-only buffers are still visible text (e.g. `"Page "` before a PAGE field).
    if (buffer === '') return;
    const text = buffer;
    buffer = '';
    if (resolved.hidden) return;
    emitInline(ctx, out, {
      kind: 'text',
      text,
      style: withExplicitUnderlineNone(
        styleForText(effectStyle, text, resolved.eastAsiaFont, resolved.csFont, resolved.cs, resolved.languageCs, resolved.languageEa),
        direct.underline,
        direct.styleId,
      ),
      ...(ps.revision !== undefined ? { revision: ps.revision } : {}),
      ...commentAnchor(ctx),
    });
  };

  const walk = (container: XmlElement): void => {
    for (let ci = 0; ci < container.children.length; ci++) {
      const child = container.children[ci]!;
      if (child.type !== 'element') continue;

      if (child.ns === NS.mc && child.localName === 'AlternateContent') {
        const branch = pickAlternateContent(child);
        if (branch) walk(branch);
        continue;
      }
      if (child.ns === NS.w16se && child.localName === 'symEx') {
        const ch = getAttr(child, NS.w16se, 'char') ?? getAttr(child, null, 'char') ?? getAttr(child, NS.w, 'char');
        if (ch === undefined) continue;
        const font = getAttr(child, NS.w16se, 'font') ?? getAttr(child, null, 'font') ?? getAttr(child, NS.w, 'font');
        const mapped = symbolText(ch, font);
        const text = mapped !== '' ? mapped : decodeSymExChar(ch);
        if (text === '') continue;
        flush();
        if (!resolved.hidden) {
          emitInline(ctx, out, {
            kind: 'text',
            text,
            style: effectStyle,
            ...(ps.revision !== undefined ? { revision: ps.revision } : {}),
            ...commentAnchor(ctx),
          });
        }
        continue;
      }
      if (child.ns !== NS.w) continue;

      switch (child.localName) {
        case 't':
        case 'delText':
          buffer += runText(child);
          break;
        case 'tab':
          flush();
          if (!resolved.hidden) {
            emitInline(ctx, out, {
              kind: 'tab',
              ...(effectStyle.webHidden ? { webHidden: true } : {}),
            });
          }
          break;
        case 'ptab': {
          flush();
          if (resolved.hidden) break;
          const alignment = ptabAlignment(wAttr(child, 'alignment'));
          const leader = ptabLeader(wAttr(child, 'leader'));
          emitInline(ctx, out, {
            kind: 'tab',
            ...(alignment !== undefined ? { alignment } : {}),
            ...(leader !== undefined ? { leader } : {}),
            ...(effectStyle.webHidden ? { webHidden: true } : {}),
          });
          break;
        }
        case 'br': {
          flush();
          const type = wAttr(child, 'type');
          const breakType = type === 'page' ? 'page' : type === 'column' ? 'column' : 'line';
          // §17.3.3.1 `w:clear` only applies to text-wrapping (line) breaks; `none` is the default and is dropped.
          const clearRaw = wAttr(child, 'clear');
          const clear = breakType === 'line' && (clearRaw === 'left' || clearRaw === 'right' || clearRaw === 'all') ? clearRaw : undefined;
          if (!resolved.hidden) emitInline(ctx, out, { kind: 'break', breakType, ...(clear !== undefined ? { clear } : {}) });
          break;
        }
        case 'cr':
          flush();
          if (!resolved.hidden) emitInline(ctx, out, { kind: 'break', breakType: 'line' });
          break;
        case 'noBreakHyphen':
          buffer += '\u2011';
          break;
        case 'softHyphen':
          buffer += '\u00AD';
          break;
        case 'sym': {
          const ch = wAttr(child, 'char');
          if (ch === undefined) break;
          const text = symbolText(ch, wAttr(child, 'font'));
          if (text === '') break;
          flush();
          if (!resolved.hidden) {
            emitInline(ctx, out, {
              kind: 'text',
              text,
              style: effectStyle,
              ...(ps.revision !== undefined ? { revision: ps.revision } : {}),
              ...commentAnchor(ctx),
            });
          }
          break;
        }
        case 'ruby': {
          flush();
          if (resolved.hidden) break;
          const rt = wChild(child, 'rt');
          const rubyBase = wChild(child, 'rubyBase');
          const annotation = rt === undefined ? '' : plainText(rt);
          const base: InlineNode[] = [];
          if (rubyBase !== undefined) {
            for (const baseChild of rubyBase.children) {
              if (baseChild.type === 'element' && baseChild.ns === NS.w && baseChild.localName === 'r') {
                parseRun(baseChild, ctx, ps, base);
              }
            }
          }
          if (base.length > 0 || annotation !== '') emitInline(ctx, out, { kind: 'ruby', base, annotation });
          break;
        }
        case 'drawing':
          flush();
          pushImage(ctx, out, parseDrawing(child, ctx));
          break;
        case 'pict':
          flush();
          pushImage(ctx, out, parseVmlPicture(child, ctx));
          break;
        case 'object':
          flush();
          pushImage(ctx, out, parseOleObject(child, ctx));
          break;
        case 'footnoteReference':
        case 'endnoteReference': {
          flush();
          const id = wAttr(child, 'id');
          if (id === undefined) break;
          const isFoot = child.localName === 'footnoteReference';
          const customRaw = wAttr(child, 'customMarkFollows')?.trim().toLowerCase();
          const customMarkFollows = customRaw === '1' || customRaw === 'true' || customRaw === 'on';
          let marker: string;
          if (customMarkFollows) {
            marker = '';
            // Look ahead to the immediately following element child inside the same <w:r>.
            let nextEl: XmlElement | undefined;
            let nextIdx = -1;
            for (let j = ci + 1; j < container.children.length; j++) {
              const cand = container.children[j]!;
              if (cand.type === 'element') {
                nextEl = cand;
                nextIdx = j;
                break;
              }
            }
            if (nextEl !== undefined && nextEl.ns === NS.w && nextEl.localName === 't') {
              const trimmed = textContent(nextEl).trim();
              if (trimmed.length >= 1 && trimmed.length <= 4) {
                marker = trimmed;
                ci = nextIdx;
              }
            }
          } else {
            const global = isFoot ? ++ctx.counters.footnote : ++ctx.counters.endnote;
            const inSection = isFoot ? ++ctx.counters.footnoteInSection : ++ctx.counters.endnoteInSection;
            marker = noteMarker(ctx, isFoot ? 'footnote' : 'endnote', global, inSection);
          }
          emitInline(ctx, out, {
            kind: 'footnoteRef',
            noteId: `${isFoot ? 'fn' : 'en'}${id}`,
            noteKind: isFoot ? 'footnote' : 'endnote',
            marker,
            ...(customMarkFollows ? { customMark: true } : {}),
          });
          break;
        }
        case 'fldChar': {
          flush();
          const type = wAttr(child, 'fldCharType');
          if (type === 'begin') {
            beginField(ctx, effectStyle);
            const ffData = wChild(child, 'ffData');
            if (ffData !== undefined) {
              const spec = parseFfData(ffData);
              if (spec !== undefined) {
                const top = ctx.fieldStack[ctx.fieldStack.length - 1] as FieldFrameWithFf | undefined;
                if (top !== undefined) top.ffData = spec;
              }
            }
          } else if (type === 'separate') {
            separateField(ctx);
            const sepTop = ctx.fieldStack[ctx.fieldStack.length - 1] as FieldFrameWithFf | undefined;
            // Legacy `w:ffData` fields must capture their result runs; `kind: 'other'` would emit them early.
            if (sepTop?.ffData !== undefined) sepTop.kind = 'page';
          }
          else if (type === 'end') {
            const top = ctx.fieldStack[ctx.fieldStack.length - 1] as FieldFrameWithFf | undefined;
            if (top?.ffData !== undefined) endFfDataField(ctx, out);
            else endField(ctx, out);
          }
          break;
        }
        case 'instrText':
          addInstruction(ctx, textContent(child));
          break;
        // Properties and markers that carry no renderable content.
        case 'rPr':
        case 'delInstrText':
        case 'lastRenderedPageBreak':
        case 'footnoteRef':
        case 'endnoteRef':
        case 'separator':
        case 'continuationSeparator':
        case 'annotationRef':
        case 'commentReference':
        case 'pgNum':
          break;
        default:
          ctx.diagnostics.info('UNSUPPORTED_RUN_CHILD', ctx.partPath, 'Unsupported run content was skipped', child.qname);
      }
    }
  };

  walk(run);
  flush();
}
