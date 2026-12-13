import { tryGetPartText } from '../../archive/zip.js';
import type { ParagraphBlock } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { DocxContext } from './context.js';

/** Text of one `a:p` (runs, fields and line breaks) as a single string. */
function dmlParagraphText(p: XmlElement): string {
  let out = '';
  for (const child of p.children) {
    if (child.type !== 'element' || child.ns !== NS.a) continue;
    if (child.localName === 'r' || child.localName === 'fld') {
      const t = childElements(child, NS.a, 't')[0];
      if (t !== undefined) out += textContent(t);
    } else if (child.localName === 'br') {
      out += ' ';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function plainParagraph(text: string): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: { spaceBeforePt: 0, spaceAfterPt: 0 },
    pagination: { widowControl: true },
    children: [{ kind: 'text', text, style: {} }],
  };
}

/**
 * Extracts the node text of a SmartArt diagram (`dgm:relIds` → `word/diagrams/dataN.xml`) as plain paragraphs,
 * in data-model order. Returns `undefined` when the data part cannot be located or parsed.
 */
export function extractSmartArtParagraphs(graphicData: XmlElement, ctx: DocxContext): ParagraphBlock[] | undefined {
  const relIds = findDescendant(graphicData, NS.dgm, 'relIds');
  const rid = getAttr(relIds, NS.r, 'dm');
  if (rid === undefined) return undefined;
  const rel = ctx.rels.byId.get(rid);
  if (rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined) return undefined;
  const xml = tryGetPartText(ctx.archive, rel.partPath);
  if (xml === undefined) return undefined;

  let root: XmlElement;
  try {
    root = parseXml(xml, rel.partPath);
  } catch {
    return undefined;
  }
  const ptLst = findDescendant(root, NS.dgm, 'ptLst');
  const out: ParagraphBlock[] = [];
  if (ptLst === undefined) return out;
  for (const pt of childElements(ptLst, NS.dgm, 'pt')) {
    const t = childElements(pt, NS.dgm, 't')[0];
    if (t === undefined) continue;
    for (const p of childElements(t, NS.a, 'p')) {
      const text = dmlParagraphText(p);
      if (text !== '') out.push(plainParagraph(text));
    }
  }
  return out;
}
