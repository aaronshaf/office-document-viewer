import { NS } from '../../xml/namespaces.js';
import { getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { isValidW14ParaId } from './modern.js';

/** Uppercases and validates an optional `w14:paraId` before using it for comment linking. */
export function normalizeCommentParaId(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const upper = raw.toUpperCase();
  return isValidW14ParaId(upper) ? upper : undefined;
}

/**
 * Normalized valid `w14:paraId` values of every paragraph beneath a `w:comment`.
 * Invalid ids are skipped so `commentsExtended.xml` keys never map to garbage.
 */
export function collectCommentParaIds(comment: XmlElement): string[] {
  const out: string[] = [];
  const visit = (el: XmlElement): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.localName === 'p') {
        const raw = getAttr(child, NS.w14, 'paraId') ?? getAttrLocal(child, 'paraId');
        const paraId = normalizeCommentParaId(raw);
        if (paraId !== undefined) out.push(paraId);
      }
      visit(child);
    }
  };
  visit(comment);
  return out;
}

/** Resolves a `w15:commentEx/@w15:paraId` to a comment id via the paraId → id map. */
export function commentIdForExtendedParaId(
  paraIdRaw: string | undefined,
  paraIdToCommentId: ReadonlyMap<string, string>,
): string | undefined {
  const paraId = normalizeCommentParaId(paraIdRaw);
  if (paraId === undefined) return undefined;
  return paraIdToCommentId.get(paraId);
}