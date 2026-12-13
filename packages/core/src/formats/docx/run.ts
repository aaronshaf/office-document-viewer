import type { ImageNode, InlineNode, RunRevision, RunStyle } from '../../ir/types.js';
import { findDescendant, getAttr, textContent, type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
import { parseDrawing, parseVmlPicture } from './drawing.js';
import { addInstruction, beginField, emitInline, endField, separateField } from './fields.js';
import { formatNumber, normalizeBullet } from './numbering.js';
import { parseRunProps, resolveRunStyle } from './styles.js';

/** Per-paragraph state shared with runs. */
export interface ParagraphState {
  readonly styleId: string | undefined;
  /** Active tracked change (`w:ins` / `w:del`) while its children are parsed. */
  revision?: RunRevision | undefined;
}

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u{20000}-\u{2FFFF}]/u;
const CS_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/** Picks the branch of `mc:AlternateContent` to render: a Choice we can handle, else the Fallback. */
export function pickAlternateContent(el: XmlElement): XmlElement | undefined {
  const choices: XmlElement[] = [];
  let fallback: XmlElement | undefined;
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== NS.mc) continue;
    if (child.localName === 'Choice') choices.push(child);
    else if (child.localName === 'Fallback') fallback = child;
  }
  const hardUnsupported = /\b(wpg|wpc|wpi|cx\d?|c14)\b/;
  for (const choice of choices) {
    const requires = getAttr(choice, null, 'Requires') ?? '';
    if (hardUnsupported.test(requires)) continue;
    if (/\bwps\b/.test(requires) && findDescendant(choice, NS.wps, 'txbx') === undefined) continue;
    return choice;
  }
  return fallback ?? choices[0];
}

function styleForText(base: RunStyle, text: string, eastAsia: string | undefined, cs: string | undefined): RunStyle {
  if (eastAsia !== undefined && CJK_RE.test(text)) return { ...base, fontFamily: eastAsia };
  if (cs !== undefined && CS_RE.test(text)) return { ...base, fontFamily: cs };
  return base;
}

function symbolText(char: string): string {
  const code = Number.parseInt(char, 16);
  if (!Number.isFinite(code) || code <= 0) return '';
  const ch = String.fromCharCode(code);
  return code >= 0xf000 && code <= 0xf0ff ? normalizeBullet(ch) : ch;
}

function pushImage(ctx: DocxContext, out: InlineNode[], image: ImageNode | undefined): void {
  if (image) emitInline(ctx, out, image);
}

/** Parses a `w:r` element, emitting inline nodes through the field router. */
export function parseRun(run: XmlElement, ctx: DocxContext, ps: ParagraphState, out: InlineNode[]): void {
  const direct = parseRunProps(wChild(run, 'rPr'), ctx.theme);
  const resolved = resolveRunStyle(ctx.styles, {
    paragraphStyleId: ps.styleId,
    characterStyleId: direct.styleId,
    table: ctx.table,
    direct,
  });

  let buffer = '';
  const flush = (): void => {
    if (buffer === '') return;
    const text = buffer;
    buffer = '';
    if (resolved.hidden) return;
    emitInline(ctx, out, {
      kind: 'text',
      text,
      style: styleForText(resolved.style, text, resolved.eastAsiaFont, resolved.csFont),
      ...(ps.revision !== undefined ? { revision: ps.revision } : {}),
    });
  };

  const walk = (container: XmlElement): void => {
    for (const child of container.children) {
      if (child.type !== 'element') continue;

      if (child.ns === NS.mc && child.localName === 'AlternateContent') {
        const branch = pickAlternateContent(child);
        if (branch) walk(branch);
        continue;
      }
      if (child.ns !== NS.w) continue;

      switch (child.localName) {
        case 't':
        case 'delText':
          buffer += textContent(child);
          break;
        case 'tab':
        case 'ptab':
          flush();
          if (!resolved.hidden) emitInline(ctx, out, { kind: 'tab' });
          break;
        case 'br': {
          flush();
          const type = wAttr(child, 'type');
          const breakType = type === 'page' ? 'page' : type === 'column' ? 'column' : 'line';
          if (!resolved.hidden) emitInline(ctx, out, { kind: 'break', breakType });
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
          if (ch !== undefined) buffer += symbolText(ch);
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
          ctx.diagnostics.warn('UNSUPPORTED_OBJECT', ctx.partPath, 'Embedded OLE objects are not rendered', 'w:object');
          break;
        case 'footnoteReference':
        case 'endnoteReference': {
          flush();
          const id = wAttr(child, 'id');
          if (id === undefined) break;
          const isFoot = child.localName === 'footnoteReference';
          const n = isFoot ? ++ctx.counters.footnote : ++ctx.counters.endnote;
          emitInline(ctx, out, {
            kind: 'footnoteRef',
            noteId: `${isFoot ? 'fn' : 'en'}${id}`,
            noteKind: isFoot ? 'footnote' : 'endnote',
            marker: isFoot ? String(n) : formatNumber(n, 'lowerRoman'),
          });
          break;
        }
        case 'fldChar': {
          flush();
          const type = wAttr(child, 'fldCharType');
          if (type === 'begin') beginField(ctx);
          else if (type === 'separate') separateField(ctx);
          else if (type === 'end') endField(ctx, out);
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
