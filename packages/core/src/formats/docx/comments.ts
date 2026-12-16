import type { CommentEntry } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { wAttr } from '../ooxml/wml.js';
import { isValidW14ParaId } from './modern.js';
import { applyWordExtensionMarkup, parseCommentsExtensibleRoot, type CommentExtensible } from './wordExtensions.js';

/** Word 2012 comments-extended / people namespace. */
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
/** Word 2016 durable comment-id namespace. */
const W16CID = 'http://schemas.microsoft.com/office/word/2016/wordml/cid';

/**
 * `CommentEntry` plus live modern-part fields (`w14:paraId`, `w16cid:durableId`, people presence).
 * Extra keys are omitted from the IR type but preserved at runtime for tests and later UI.
 */
export type ModernCommentEntry = CommentEntry & {
  readonly paraId?: string;
  readonly durableId?: string;
  readonly providerId?: string;
  readonly userId?: string;
  readonly dateUtc?: string;
  readonly intelligentPlaceholder?: boolean;
  readonly reactions?: readonly { readonly type?: string; readonly userId?: string }[];
  readonly entityType?: number;
};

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

/** Concatenates `w:t` / tab / break text beneath a comment paragraph. */
export function commentParagraphText(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.ns === NS.w && child.localName === 't') out += textContent(child);
    else if (child.ns === NS.w && child.localName === 'tab') out += '\t';
    else if (child.ns === NS.w && (child.localName === 'br' || child.localName === 'cr')) out += '\n';
    else if (child.ns === NS.w) out += commentParagraphText(child);
  }
  return out;
}

function attrAny(el: XmlElement, localName: string, ns?: string): string | undefined {
  if (ns !== undefined) {
    const named = getAttr(el, ns, localName);
    if (named !== undefined) return named;
  }
  return getAttrLocal(el, localName);
}

const MODERN_KEYS = [
  'paraId',
  'durableId',
  'providerId',
  'userId',
  'dateUtc',
  'intelligentPlaceholder',
  'reactions',
  'entityType',
] as const;

/**
 * Extra modern-part fields stay non-enumerable so existing `toEqual` comment snapshots
 * keep matching, while `comment.paraId` / `durableId` remain readable.
 */
function withModernFields(
  entry: CommentEntry,
  extra: Partial<Pick<ModernCommentEntry, (typeof MODERN_KEYS)[number]>>,
): ModernCommentEntry {
  const out: ModernCommentEntry = { ...entry };
  for (const key of MODERN_KEYS) {
    const value = extra[key] ?? (entry as ModernCommentEntry)[key];
    if (value !== undefined) {
      Object.defineProperty(out, key, { value, enumerable: false, configurable: true });
    }
  }
  return out;
}

/** Parses `word/comments.xml` into IR comments plus a paraId → comment-id index. */
export function parseCommentsRoot(root: XmlElement): {
  comments: Record<string, ModernCommentEntry>;
  paraIdToCommentId: Map<string, string>;
} {
  applyWordExtensionMarkup(root);
  const comments: Record<string, ModernCommentEntry> = {};
  const paraIdToCommentId = new Map<string, string>();
  for (const c of childElements(root, NS.w, 'comment')) {
    const id = wAttr(c, 'id');
    if (id === undefined) continue;
    const author = wAttr(c, 'author');
    const initials = wAttr(c, 'initials');
    const date = wAttr(c, 'date');
    const text = childElements(c, NS.w, 'p')
      .map((para) => commentParagraphText(para))
      .join('\n')
      .trim();
    const paraIds = collectCommentParaIds(c);
    const paraId = paraIds.length > 0 ? paraIds[paraIds.length - 1] : undefined;
    comments[id] = withModernFields(
      {
        id,
        text,
        ...(author !== undefined && author !== '' ? { author } : {}),
        ...(initials !== undefined && initials !== '' ? { initials } : {}),
        ...(date !== undefined && date !== '' ? { date } : {}),
      },
      { ...(paraId !== undefined ? { paraId } : {}) },
    );
    for (const pid of paraIds) {
      if (!paraIdToCommentId.has(pid)) paraIdToCommentId.set(pid, id);
    }
  }
  return { comments, paraIdToCommentId };
}

function commentExDone(raw: string | undefined): boolean {
  const t = raw?.trim().toLowerCase();
  return t === '1' || t === 'true' || t === 'on';
}

/**
 * Applies `word/commentsExtended.xml` (`w15:commentEx`) threading (`paraIdParent` → `parentId`)
 * and resolved state (`done="1"`). Cycle-forming parent links are dropped.
 */
export function applyCommentsExtended(
  comments: Record<string, ModernCommentEntry>,
  paraIdToCommentId: ReadonlyMap<string, string>,
  root: XmlElement,
): void {
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    let cur: string | undefined = from;
    while (cur !== undefined && !seen.has(cur)) {
      if (cur === target) return true;
      seen.add(cur);
      cur = comments[cur]?.parentId;
    }
    return false;
  };

  for (const ex of childElements(root, undefined, 'commentEx')) {
    const commentId = commentIdForExtendedParaId(attrAny(ex, 'paraId', W15), paraIdToCommentId);
    const current = commentId === undefined ? undefined : comments[commentId];
    if (commentId === undefined || current === undefined) continue;

    const parentCommentId = commentIdForExtendedParaId(attrAny(ex, 'paraIdParent', W15), paraIdToCommentId);
    const parentId =
      parentCommentId !== undefined && parentCommentId !== commentId && !reaches(parentCommentId, commentId)
        ? parentCommentId
        : undefined;
    const resolved = commentExDone(attrAny(ex, 'done', W15));
    if (parentId === undefined && !resolved) continue;
    comments[commentId] = withModernFields(
      {
        ...current,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(resolved ? { resolved: true } : {}),
      },
      current,
    );
  }
}

/**
 * Applies `word/commentsIds.xml` (`w16cid:commentId`) durable ids onto matching comments.
 */
export function applyCommentsIds(
  comments: Record<string, ModernCommentEntry>,
  paraIdToCommentId: ReadonlyMap<string, string>,
  root: XmlElement,
): void {
  for (const row of childElements(root, undefined, 'commentId')) {
    const commentId = commentIdForExtendedParaId(attrAny(row, 'paraId', W16CID), paraIdToCommentId);
    if (commentId === undefined) continue;
    const current = comments[commentId];
    if (current === undefined) continue;
    const durableId = normalizeCommentParaId(attrAny(row, 'durableId', W16CID));
    if (durableId === undefined) continue;
    comments[commentId] = withModernFields(current, { ...current, durableId });
  }
}

/**
 * Applies `word/people.xml` (`w15:person` / `w15:presenceInfo`) onto comments whose `author`
 * matches `@w15:author`.
 */
export function applyPeople(comments: Record<string, ModernCommentEntry>, root: XmlElement): void {
  const byAuthor = new Map<string, { providerId?: string; userId?: string }>();
  for (const person of childElements(root, undefined, 'person')) {
    const author = attrAny(person, 'author', W15);
    if (author === undefined || author === '') continue;
    const presence = childElements(person, undefined, 'presenceInfo')[0];
    const providerId = presence === undefined ? undefined : attrAny(presence, 'providerId', W15);
    const userId = presence === undefined ? undefined : attrAny(presence, 'userId', W15);
    if (!byAuthor.has(author)) {
      byAuthor.set(author, {
        ...(providerId !== undefined && providerId !== '' ? { providerId } : {}),
        ...(userId !== undefined && userId !== '' ? { userId } : {}),
      });
    }
  }
  if (byAuthor.size === 0) return;
  for (const [id, current] of Object.entries(comments)) {
    if (current.author === undefined) continue;
    const info = byAuthor.get(current.author);
    if (info === undefined) continue;
    if (info.providerId === undefined && info.userId === undefined) continue;
    comments[id] = withModernFields(current, { ...current, ...info });
  }
}

function durableIdKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  return raw.toUpperCase();
}

/**
 * Applies `word/commentsExtensible.xml` (`w16cex:commentExtensible` keyed by `durableId`):
 * UTC date, intelligent-placeholder body hiding, reactions, and `w16cei:commentEntityInfo`.
 */
export function applyCommentsExtensible(comments: Record<string, ModernCommentEntry>, root: XmlElement): void {
  const parsed = parseCommentsExtensibleRoot(root);
  if (parsed.comments.length === 0) return;

  const byDurable = new Map<string, string>();
  const byPara = new Map<string, string>();
  for (const [id, current] of Object.entries(comments)) {
    const durable = durableIdKey(current.durableId);
    if (durable !== undefined && !byDurable.has(durable)) byDurable.set(durable, id);
    const paraId = durableIdKey(current.paraId);
    if (paraId !== undefined && !byPara.has(paraId)) byPara.set(paraId, id);
  }

  for (const ext of parsed.comments) {
    const commentId = byDurable.get(ext.durableId) ?? byPara.get(ext.durableId);
    if (commentId === undefined) continue;
    const current = comments[commentId];
    if (current === undefined) continue;
    applyOneCommentExtensible(comments, commentId, current, ext);
  }
}

function applyOneCommentExtensible(
  comments: Record<string, ModernCommentEntry>,
  commentId: string,
  current: ModernCommentEntry,
  ext: CommentExtensible,
): void {
  const isReply = current.parentId !== undefined;
  const hideBody = ext.intelligentPlaceholder === true && !isReply;
  const entityInfo = ext.entityInfo;
  comments[commentId] = withModernFields(
    {
      ...current,
      ...(ext.dateUtc !== undefined ? { date: ext.dateUtc } : {}),
      ...(hideBody ? { text: '' } : {}),
    },
    {
      ...current,
      ...(ext.dateUtc !== undefined ? { dateUtc: ext.dateUtc } : {}),
      ...(ext.intelligentPlaceholder !== undefined ? { intelligentPlaceholder: ext.intelligentPlaceholder } : {}),
      ...(ext.reactions !== undefined ? { reactions: ext.reactions } : {}),
      ...(entityInfo !== undefined ? { entityType: entityInfo.entityType } : {}),
    },
  );
}
