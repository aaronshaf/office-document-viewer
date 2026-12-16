/**
 * PowerPoint modern comments (MS-PPTX §2.16), zoom / revision tracks, and
 * DrawingML 2012 chart style, color style, and c15 extension metadata.
 */
import { hasPart, getPartText, type Archive } from '../../archive/zip.js';
import { readRelationships, type RelationshipSet } from '../../archive/opc.js';
import { DocumentParseError } from '../../errors.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';

/** MS-PPTX §2.16 `p188` (office/powerpoint/2018/8/main). */
const P188_NS = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';

const SECTION_ZOOM = new Set(['sectionZoom', 'sectionZm']);
const SLIDE_ZOOM = new Set(['slideZoom', 'sldZm']);
const SUMMARY_ZOOM = new Set(['summaryZoom', 'summaryZm']);
const STYLE_SLOTS = ['axisTitle', 'dataPoint', 'gridlineMajor', 'legend', 'plotArea'] as const;
const COLOR_METHODS = ['cycle', 'withinLinear', 'acrossLinear', 'withinLinearReversed', 'acrossLinearReversed'] as const;

export type PmlCommentStatus = 'active' | 'resolved' | 'closed';
export type ChartStyleSlot = (typeof STYLE_SLOTS)[number];
export type ChartColorMethod = (typeof COLOR_METHODS)[number];

export interface PmlReaction {
  readonly emoji: string;
  readonly count: number;
}

export interface PmlTaskAssignment {
  readonly assignedTo: readonly string[];
  readonly title?: string;
  /** 0–100. Values above 100 are treated as ST_PositiveFixedPercentage (100000 = 100%). */
  readonly completePercent?: number;
  readonly startDate?: string;
  readonly dueDate?: string;
}

export interface PmlModernReply {
  readonly id?: string;
  readonly authorId?: string;
  readonly author?: string;
  readonly initials?: string;
  readonly created?: string;
  readonly status: PmlCommentStatus;
  readonly text: string;
  readonly reactions: readonly PmlReaction[];
  readonly task?: PmlTaskAssignment;
}

export interface PmlModernComment extends PmlModernReply {
  readonly xEmu?: number;
  readonly yEmu?: number;
  readonly replies: readonly PmlModernReply[];
}

export interface PmlSectionZoom {
  readonly sectionId?: string;
  readonly id?: string;
}

export interface PmlSlideZoom {
  readonly slideId?: string;
  readonly creationId?: string;
  readonly id?: string;
}

export interface PmlSummaryTile {
  readonly sectionId?: string;
  readonly title?: string;
  readonly id?: string;
}

export interface PmlSummaryZoom {
  readonly layout?: 'grid' | 'fixed';
  readonly tiles: readonly PmlSummaryTile[];
}

export interface PmlCommentRelationship {
  readonly relId: string;
}

export interface PmlRevisionTrack {
  readonly kind: 'caption' | 'revision';
  readonly id?: string;
  readonly label?: string;
  readonly lang?: string;
  readonly displayLoc?: string;
  readonly embedId?: string;
  readonly linkId?: string;
  readonly revision?: string;
  readonly wetRevision?: string;
  readonly date?: string;
}

export interface PmlZoomAndTracks {
  readonly sectionZooms: readonly PmlSectionZoom[];
  readonly slideZooms: readonly PmlSlideZoom[];
  readonly summaryZooms: readonly PmlSummaryZoom[];
  readonly commentRelationships: readonly PmlCommentRelationship[];
  readonly revisionTracks: readonly PmlRevisionTrack[];
}

export interface ChartStyleEntry {
  readonly lnRef?: string;
  readonly fillRef?: string;
  readonly effectRef?: string;
  readonly fontRef?: string;
  readonly lineWidthScale?: number;
  readonly mods?: string;
}

export interface ChartColorToken {
  readonly kind: 'srgb' | 'scheme' | 'prst' | 'sys' | 'hsl' | 'scrgb' | 'style';
  readonly value: string;
}

export interface ChartDatalabelsRange {
  readonly formula?: string;
  readonly cacheValues: readonly string[];
}

export interface Chart2012Extensions {
  readonly datalabelsRanges: readonly ChartDatalabelsRange[];
  readonly filteredSeriesTitles: readonly string[];
  readonly showLeaderLines?: boolean;
}

export interface ChartStyleAndColorStyle {
  readonly entries: Readonly<Partial<Record<ChartStyleSlot, ChartStyleEntry>>>;
  readonly styleId?: number;
  readonly method?: ChartColorMethod;
  readonly colors: readonly ChartColorToken[];
  readonly colorStyleId?: number;
  readonly extensions: Chart2012Extensions;
}

interface AuthorRec {
  readonly name: string;
  readonly initials?: string;
}

function attr(el: XmlElement | undefined, name: string): string | undefined {
  if (el === undefined) return undefined;
  return getAttr(el, null, name) ?? getAttrLocal(el, name);
}

function nonempty(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  return value.trim();
}

function tryParseText(xml: string, part: string): XmlElement | undefined {
  try {
    return parseXml(xml, part);
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
}

function tryParsePart(archive: Archive, path: string): XmlElement | undefined {
  if (!hasPart(archive, path)) return undefined;
  try {
    return parseXml(getPartText(archive, path), path);
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
}

function authorKeys(id: string): string[] {
  const lower = id.trim().toLowerCase();
  if (lower === '') return [];
  const bare = lower.startsWith('{') && lower.endsWith('}') ? lower.slice(1, -1) : lower;
  const braced = `{${bare}}`;
  const keys = [lower];
  if (!keys.includes(bare)) keys.push(bare);
  if (!keys.includes(braced)) keys.push(braced);
  return keys;
}

function rememberAuthor(map: Map<string, AuthorRec>, id: string, rec: AuthorRec): void {
  const keys = authorKeys(id);
  const existing = keys.map((key) => map.get(key)).find((row) => row !== undefined);
  if (existing !== undefined && existing.name !== '' && rec.name === '') return;
  if (existing !== undefined && existing.name !== '' && rec.name !== '' && existing.name !== rec.name) return;
  for (const key of keys) map.set(key, rec);
}

function lookupAuthor(map: ReadonlyMap<string, AuthorRec>, id: string | undefined): AuthorRec | undefined {
  if (id === undefined) return undefined;
  return map.get(id.trim().toLowerCase());
}

function ingestAuthors(root: XmlElement, map: Map<string, AuthorRec>): void {
  const visit = (el: XmlElement, parent: XmlElement | undefined): void => {
    if (el.localName === 'author' && (parent?.localName === 'authorLst' || attr(el, 'name') !== undefined || attr(el, 'userId') !== undefined)) {
      const id = nonempty(attr(el, 'id'));
      if (id !== undefined) {
        const initials = nonempty(attr(el, 'initials'));
        rememberAuthor(map, id, {
          name: attr(el, 'name') ?? '',
          ...(initials !== undefined ? { initials } : {}),
        });
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child, el);
    }
  };
  visit(root, undefined);
}

function isModernCommentRelType(type: string): boolean {
  const t = type.toLowerCase();
  return t.endsWith('/comments') || t.endsWith('/comment') || t.endsWith('/commentrel');
}

function commentStatus(raw: string | undefined): PmlCommentStatus {
  const v = raw?.trim().toLowerCase();
  if (v === 'active' || v === 'resolved' || v === 'closed') return v;
  return 'active';
}

function txBodyText(el: XmlElement | undefined): string {
  if (el === undefined) return '';
  const paras = childElements(el, NS.a, 'p');
  if (paras.length === 0) return textContent(el).trim();
  return paras
    .map((para) => {
      let line = '';
      for (const child of childElements(para, NS.a)) {
        if (child.localName === 'br') line += '\n';
        else if (child.localName === 'r' || child.localName === 'fld') {
          const text = findDescendant(child, NS.a, 't');
          line += text === undefined ? '' : textContent(text);
        }
      }
      return line;
    })
    .join('\n');
}

function completePercent(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/%$/, '');
  if (trimmed === '') return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const percent = n > 100 ? n / 1000 : n;
  return Math.max(0, Math.min(100, percent));
}

function taskFrom(el: XmlElement | undefined): PmlTaskAssignment | undefined {
  if (el === undefined) return undefined;
  const assignedRaw = nonempty(attr(el, 'assignedTo'));
  const assignedTo = assignedRaw === undefined ? [] : assignedRaw.split(/\s+/);
  const title = nonempty(attr(el, 'title'));
  const percent = completePercent(attr(el, 'complete') ?? attr(el, 'pctComplete'));
  const startDate = nonempty(attr(el, 'startDate') ?? attr(el, 'stDt'));
  const dueDate = nonempty(attr(el, 'dueDate') ?? attr(el, 'endDt'));
  if (assignedTo.length === 0 && title === undefined && percent === undefined && startDate === undefined && dueDate === undefined) {
    return undefined;
  }
  return {
    assignedTo,
    ...(title !== undefined ? { title } : {}),
    ...(percent !== undefined ? { completePercent: percent } : {}),
    ...(startDate !== undefined ? { startDate } : {}),
    ...(dueDate !== undefined ? { dueDate } : {}),
  };
}

function mergeTask(base: PmlTaskAssignment | undefined, extra: PmlTaskAssignment | undefined): PmlTaskAssignment | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  const assignedTo = extra.assignedTo.length > 0 ? extra.assignedTo : base.assignedTo;
  const title = extra.title ?? base.title;
  const percent = extra.completePercent ?? base.completePercent;
  const startDate = extra.startDate ?? base.startDate;
  const dueDate = extra.dueDate ?? base.dueDate;
  if (assignedTo.length === 0 && title === undefined && percent === undefined && startDate === undefined && dueDate === undefined) {
    return undefined;
  }
  return {
    assignedTo,
    ...(title !== undefined ? { title } : {}),
    ...(percent !== undefined ? { completePercent: percent } : {}),
    ...(startDate !== undefined ? { startDate } : {}),
    ...(dueDate !== undefined ? { dueDate } : {}),
  };
}

function findTaskElement(scope: XmlElement, skipReplies: boolean): XmlElement | undefined {
  let found: XmlElement | undefined;
  const visit = (el: XmlElement): void => {
    if (found !== undefined) return;
    if (skipReplies && (el.localName === 'reply' || el.localName === 'replyLst')) return;
    if (el !== scope && el.localName === 'task') {
      found = el;
      return;
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child);
    }
  };
  visit(scope);
  return found;
}

function isReactionList(name: string): boolean {
  return name === 'reactionLst' || name === 'reactions' || name === 'rxnLst';
}

function reactionEmoji(el: XmlElement): string | undefined {
  return nonempty(attr(el, 'emoji') ?? attr(el, 'type') ?? attr(el, 'val'));
}

function reactionCount(el: XmlElement): number {
  const raw = attr(el, 'count');
  if (raw !== undefined) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  let instances = 0;
  for (const child of el.children) {
    if (child.type === 'element' && child.localName === 'instance') instances += 1;
  }
  return instances > 0 ? instances : 1;
}

function parseReactions(scope: XmlElement, skipReplies: boolean): PmlReaction[] {
  const out: PmlReaction[] = [];
  const visit = (el: XmlElement, parent: XmlElement | undefined): void => {
    if (skipReplies && (el.localName === 'reply' || el.localName === 'replyLst')) return;
    if (parent !== undefined && (el.localName === 'reaction' || el.localName === 'rxn') && isReactionList(parent.localName)) {
      const emoji = reactionEmoji(el);
      if (emoji !== undefined) out.push({ emoji, count: reactionCount(el) });
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child, el);
    }
  };
  visit(scope, undefined);
  return out;
}

function listIsModern(list: XmlElement): boolean {
  if (list.ns === P188_NS) return true;
  for (const cm of childElements(list, undefined, 'cm')) {
    if (attr(cm, 'created') !== undefined || attr(cm, 'status') !== undefined) return true;
    if (childElements(cm, undefined, 'txBody').length > 0 || childElements(cm, undefined, 'replyLst').length > 0) return true;
  }
  return false;
}

function finiteAttr(el: XmlElement | undefined, name: string): number | undefined {
  const raw = attr(el, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseReply(el: XmlElement, authors: ReadonlyMap<string, AuthorRec>): PmlModernReply {
  const authorId = nonempty(attr(el, 'authorId'));
  const info = lookupAuthor(authors, authorId);
  const id = nonempty(attr(el, 'id'));
  const created = nonempty(attr(el, 'created'));
  const body = childElements(el, undefined, 'txBody')[0];
  const task = mergeTask(taskFrom(el), taskFrom(findTaskElement(el, false)));
  return {
    ...(id !== undefined ? { id } : {}),
    ...(authorId !== undefined ? { authorId } : {}),
    ...(info !== undefined && info.name !== '' ? { author: info.name } : {}),
    ...(info?.initials !== undefined ? { initials: info.initials } : {}),
    ...(created !== undefined ? { created } : {}),
    status: commentStatus(attr(el, 'status')),
    text: txBodyText(body),
    reactions: parseReactions(el, false),
    ...(task !== undefined ? { task } : {}),
  };
}

function parseComment(el: XmlElement, authors: ReadonlyMap<string, AuthorRec>): PmlModernComment {
  const pos = childElements(el, undefined, 'pos')[0];
  const xEmu = finiteAttr(pos, 'x');
  const yEmu = finiteAttr(pos, 'y');
  const replyHost = childElements(el, undefined, 'replyLst')[0];
  const replyEls = replyHost === undefined ? childElements(el, undefined, 'reply') : childElements(replyHost, undefined, 'reply');
  const body = parseReply(el, authors);
  const task = mergeTask(taskFrom(el), taskFrom(findTaskElement(el, true)));
  return {
    ...(body.id !== undefined ? { id: body.id } : {}),
    ...(body.authorId !== undefined ? { authorId: body.authorId } : {}),
    ...(body.author !== undefined ? { author: body.author } : {}),
    ...(body.initials !== undefined ? { initials: body.initials } : {}),
    ...(body.created !== undefined ? { created: body.created } : {}),
    status: body.status,
    text: body.text,
    ...(xEmu !== undefined ? { xEmu } : {}),
    ...(yEmu !== undefined ? { yEmu } : {}),
    reactions: parseReactions(el, true),
    replies: replyEls.map((reply) => parseReply(reply, authors)),
    ...(task !== undefined ? { task } : {}),
  };
}

function slideRels(archive: Archive, slidePath: string): RelationshipSet | undefined {
  try {
    return readRelationships(archive, slidePath);
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
}

function addPart(paths: string[], seen: Set<string>, archive: Archive, part: string | undefined): void {
  if (part === undefined || part === '' || seen.has(part) || !hasPart(archive, part)) return;
  seen.add(part);
  paths.push(part);
}

function commentPartPaths(archive: Archive, slidePath: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const rels = slideRels(archive, slidePath);
  if (rels !== undefined) {
    for (const rel of rels.all) {
      if (isModernCommentRelType(rel.type)) addPart(paths, seen, archive, rel.partPath);
    }
  }
  const slide = tryParsePart(archive, slidePath);
  if (slide !== undefined && rels !== undefined) {
    const visit = (el: XmlElement): void => {
      if (el.localName === 'commentRel' || el.localName === 'commentRelationship') {
        const rid = getAttr(el, NS.r, 'id') ?? getAttr(el, null, 'id');
        if (rid !== undefined) addPart(paths, seen, archive, rels.byId.get(rid)?.partPath);
      }
      for (const child of el.children) {
        if (child.type === 'element') visit(child);
      }
    };
    visit(slide);
  }
  return paths;
}

function authorPartPaths(archive: Archive): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  addPart(paths, seen, archive, 'ppt/authors.xml');
  let presPath: string | undefined;
  const rootRels = slideRels(archive, '');
  if (rootRels !== undefined) {
    for (const rel of rootRels.all) {
      if (rel.type.endsWith('/officeDocument')) presPath = rel.partPath;
    }
  }
  if (presPath === undefined && hasPart(archive, 'ppt/presentation.xml')) presPath = 'ppt/presentation.xml';
  if (presPath !== undefined) {
    const presRels = slideRels(archive, presPath);
    if (presRels !== undefined) {
      for (const rel of presRels.all) {
        if (rel.type.toLowerCase().endsWith('/authors')) addPart(paths, seen, archive, rel.partPath);
      }
    }
  }
  return paths;
}

/**
 * MS-PPTX §2.16 modern threaded comments for one slide: `p188:cmLst` / `p188:cm`,
 * `p188:authorLst` (resolved `authorId`), `created`, `status`, replies, `p188:reactionLst`,
 * and `t:task` assignment metadata. Legacy `p:cmLst` parts are ignored.
 */
export function parsePmlModernComments(archive: Archive, slidePath: string): readonly PmlModernComment[] {
  const authors = new Map<string, AuthorRec>();
  for (const path of authorPartPaths(archive)) {
    const root = tryParsePart(archive, path);
    if (root !== undefined) ingestAuthors(root, authors);
  }
  const out: PmlModernComment[] = [];
  for (const path of commentPartPaths(archive, slidePath)) {
    const root = tryParsePart(archive, path);
    if (root === undefined) continue;
    ingestAuthors(root, authors);
    const visit = (el: XmlElement): void => {
      if (el.localName === 'cmLst' && listIsModern(el)) {
        for (const cm of childElements(el, undefined, 'cm')) out.push(parseComment(cm, authors));
      }
      for (const child of el.children) {
        if (child.type === 'element') visit(child);
      }
    };
    visit(root);
  }
  return out;
}

function deepAttr(el: XmlElement, name: string): string | undefined {
  const own = nonempty(attr(el, name));
  if (own !== undefined) return own;
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    const found = deepAttr(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function zoomObjectId(el: XmlElement): string | undefined {
  let objId: string | undefined;
  const visit = (node: XmlElement): void => {
    if (node.localName === 'zmPr') {
      const id = nonempty(attr(node, 'id'));
      if (id !== undefined) objId = id;
    } else if (objId === undefined && (node.localName.endsWith('Obj') || node.localName.endsWith('ZoomObj'))) {
      const id = nonempty(attr(node, 'id'));
      if (id !== undefined) objId = id;
    }
    for (const child of node.children) {
      if (child.type === 'element') visit(child);
    }
  };
  visit(el);
  return objId ?? nonempty(attr(el, 'id'));
}

function zoomLayout(el: XmlElement): 'grid' | 'fixed' | undefined {
  let layout: 'grid' | 'fixed' | undefined;
  const visit = (node: XmlElement): void => {
    if (node.localName === 'gridLayout') layout = 'grid';
    if (node.localName === 'fixedLayout') layout = 'fixed';
    for (const child of node.children) {
      if (child.type === 'element') visit(child);
    }
  };
  visit(el);
  return layout;
}

function summaryTiles(el: XmlElement): PmlSummaryTile[] {
  const tiles: PmlSummaryTile[] = [];
  const visit = (node: XmlElement, isRoot: boolean): void => {
    const tile = node.localName === 'summaryZmObj' || node.localName === 'summaryZoomObj';
    if (!isRoot && tile) {
      const sectionId = nonempty(attr(node, 'sectionId'));
      const title = nonempty(attr(node, 'title'));
      const id = nonempty(attr(node, 'id')) ?? zoomObjectId(node);
      tiles.push({
        ...(sectionId !== undefined ? { sectionId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(id !== undefined ? { id } : {}),
      });
      return;
    }
    for (const child of node.children) {
      if (child.type === 'element') visit(child, false);
    }
  };
  visit(el, true);
  if (tiles.length === 0) {
    const sectionId = deepAttr(el, 'sectionId');
    if (sectionId !== undefined) tiles.push({ sectionId });
  }
  return tiles;
}

/**
 * Section Zoom, Slide Zoom, and Summary Zoom (`p16:sectionZoom` / `sectionZm` and the slide and summary twins),
 * plus `p188:commentRelationship` and caption / revision track info found in the slide tree.
 */
export function parsePmlZoomAndTracks(slideXml: XmlElement): PmlZoomAndTracks {
  const sectionZooms: PmlSectionZoom[] = [];
  const slideZooms: PmlSlideZoom[] = [];
  const summaryZooms: PmlSummaryZoom[] = [];
  const commentRelationships: PmlCommentRelationship[] = [];
  const revisionTracks: PmlRevisionTrack[] = [];

  const visit = (el: XmlElement, displayLoc: string | undefined): void => {
    const loc = el.localName === 'tracksInfo' ? nonempty(attr(el, 'displayLoc')) ?? displayLoc : displayLoc;
    if (SECTION_ZOOM.has(el.localName)) {
      const sectionId = deepAttr(el, 'sectionId');
      const id = zoomObjectId(el);
      sectionZooms.push({
        ...(sectionId !== undefined ? { sectionId } : {}),
        ...(id !== undefined ? { id } : {}),
      });
    } else if (SLIDE_ZOOM.has(el.localName)) {
      const slideId = deepAttr(el, 'sldId');
      const creationId = deepAttr(el, 'cId');
      const id = zoomObjectId(el);
      slideZooms.push({
        ...(slideId !== undefined ? { slideId } : {}),
        ...(creationId !== undefined ? { creationId } : {}),
        ...(id !== undefined ? { id } : {}),
      });
    } else if (SUMMARY_ZOOM.has(el.localName)) {
      const layout = zoomLayout(el);
      summaryZooms.push({
        ...(layout !== undefined ? { layout } : {}),
        tiles: summaryTiles(el),
      });
    }
    if (el.localName === 'commentRel' || el.localName === 'commentRelationship') {
      const relId = nonempty(getAttr(el, NS.r, 'id') ?? getAttr(el, null, 'id'));
      if (relId !== undefined) commentRelationships.push({ relId });
    }
    if (el.localName === 'track') {
      const id = nonempty(attr(el, 'id'));
      const label = nonempty(attr(el, 'label'));
      const lang = nonempty(attr(el, 'lang'));
      const embedId = nonempty(getAttr(el, NS.r, 'embed'));
      const linkId = nonempty(getAttr(el, NS.r, 'link'));
      const ownLoc = nonempty(attr(el, 'displayLoc')) ?? loc;
      revisionTracks.push({
        kind: 'caption',
        ...(id !== undefined ? { id } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(lang !== undefined ? { lang } : {}),
        ...(ownLoc !== undefined ? { displayLoc: ownLoc } : {}),
        ...(embedId !== undefined ? { embedId } : {}),
        ...(linkId !== undefined ? { linkId } : {}),
      });
    }
    if (el.localName === 'client' && (attr(el, 'v') !== undefined || attr(el, 'dt') !== undefined || attr(el, 'vWet') !== undefined)) {
      const id = nonempty(attr(el, 'id'));
      const revision = nonempty(attr(el, 'v'));
      const wetRevision = nonempty(attr(el, 'vWet'));
      const date = nonempty(attr(el, 'dt'));
      revisionTracks.push({
        kind: 'revision',
        ...(id !== undefined ? { id } : {}),
        ...(revision !== undefined ? { revision } : {}),
        ...(wetRevision !== undefined ? { wetRevision } : {}),
        ...(date !== undefined ? { date } : {}),
      });
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child, loc);
    }
  };
  visit(slideXml, undefined);
  return { sectionZooms, slideZooms, summaryZooms, commentRelationships, revisionTracks };
}

const COLOR_KIND: Readonly<Record<string, ChartColorToken['kind']>> = {
  srgbClr: 'srgb',
  schemeClr: 'scheme',
  prstClr: 'prst',
  sysClr: 'sys',
  hslClr: 'hsl',
  scrgbClr: 'scrgb',
  styleClr: 'style',
};

function colorMethod(raw: string | undefined): ChartColorMethod | undefined {
  const v = nonempty(raw);
  if (v === undefined) return undefined;
  if ((COLOR_METHODS as readonly string[]).includes(v)) return v as ChartColorMethod;
  return 'cycle';
}

function ooxmlBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'off') return false;
  return undefined;
}

function refIdx(el: XmlElement, name: string): string | undefined {
  const child = childElements(el, undefined, name)[0];
  return nonempty(attr(child, 'idx'));
}

function parseStyleEntry(el: XmlElement): ChartStyleEntry {
  const lnRef = refIdx(el, 'lnRef');
  const fillRef = refIdx(el, 'fillRef');
  const effectRef = refIdx(el, 'effectRef');
  const fontRef = refIdx(el, 'fontRef');
  const scaleRaw = attr(el, 'lineWidthScale');
  const scale = scaleRaw === undefined ? undefined : Number(scaleRaw);
  const mods = nonempty(attr(el, 'mods'));
  return {
    ...(lnRef !== undefined ? { lnRef } : {}),
    ...(fillRef !== undefined ? { fillRef } : {}),
    ...(effectRef !== undefined ? { effectRef } : {}),
    ...(fontRef !== undefined ? { fontRef } : {}),
    ...(scale !== undefined && Number.isFinite(scale) ? { lineWidthScale: scale } : {}),
    ...(mods !== undefined ? { mods } : {}),
  };
}

function isStyleSlot(name: string): name is ChartStyleSlot {
  return (STYLE_SLOTS as readonly string[]).includes(name);
}

function descendantLocal(el: XmlElement, localName: string): XmlElement | undefined {
  if (el.localName === localName) return el;
  return findDescendant(el, undefined, localName);
}

function formulaOf(el: XmlElement): string | undefined {
  const f = descendantLocal(el, 'f');
  if (f === undefined) return undefined;
  return nonempty(textContent(f));
}

function cacheValuesOf(el: XmlElement): string[] {
  const out: string[] = [];
  const visit = (node: XmlElement): void => {
    if (node.localName === 'v') {
      const text = textContent(node).trim();
      if (text !== '') out.push(text);
      return;
    }
    for (const child of node.children) {
      if (child.type === 'element') visit(child);
    }
  };
  for (const child of el.children) {
    if (child.type === 'element') visit(child);
  }
  return out;
}

function filteredTitle(el: XmlElement): string | undefined {
  const values = cacheValuesOf(el);
  if (values.length > 0) return values.join('');
  return nonempty(textContent(el));
}

function unsignedId(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

/**
 * MS-ODRAWXML `cs:chartStyle` / `cs:colorStyle` plus `c15:` datalabel range, filtered series title,
 * and leader-line metadata. Either argument may carry any of those trees. Malformed XML is ignored.
 */
export function parseChartStyleAndColorStyle(styleXml?: string, colorStyleXml?: string): ChartStyleAndColorStyle {
  const entries: Partial<Record<ChartStyleSlot, ChartStyleEntry>> = {};
  let styleId: number | undefined;
  let method: ChartColorMethod | undefined;
  let colors: ChartColorToken[] = [];
  let colorStyleId: number | undefined;
  let sawColor = false;
  const datalabelsRanges: ChartDatalabelsRange[] = [];
  const filteredSeriesTitles: string[] = [];
  let showLeaderLines: boolean | undefined;

  const consume = (root: XmlElement): void => {
    const visit = (el: XmlElement): void => {
      if (el.localName === 'chartStyle') {
        if (styleId === undefined) styleId = unsignedId(attr(el, 'id'));
        for (const child of childElements(el)) {
          if (!isStyleSlot(child.localName) || entries[child.localName] !== undefined) continue;
          entries[child.localName] = parseStyleEntry(child);
        }
      }
      if (el.localName === 'colorStyle' && !sawColor) {
        sawColor = true;
        method = colorMethod(attr(el, 'meth'));
        colorStyleId = unsignedId(attr(el, 'id'));
        const next: ChartColorToken[] = [];
        for (const child of childElements(el)) {
          const kind = COLOR_KIND[child.localName];
          if (kind === undefined) continue;
          const value = nonempty(attr(child, 'val') ?? attr(child, 'lastClr'));
          if (value !== undefined) next.push({ kind, value });
        }
        colors = next;
      }
      if (el.localName === 'datalabelsRange') {
        const formula = formulaOf(el);
        datalabelsRanges.push({
          ...(formula !== undefined ? { formula } : {}),
          cacheValues: cacheValuesOf(el),
        });
      }
      if (el.localName === 'filteredSeriesTitle') {
        const title = filteredTitle(el);
        if (title !== undefined) filteredSeriesTitles.push(title);
      }
      if (el.localName === 'showLeaderLines') showLeaderLines = ooxmlBool(attr(el, 'val')) ?? true;
      for (const child of el.children) {
        if (child.type === 'element') visit(child);
      }
    };
    visit(root);
  };

  for (const xml of [styleXml, colorStyleXml]) {
    if (xml === undefined || xml.trim() === '') continue;
    const root = tryParseText(xml, 'chart-style.xml');
    if (root !== undefined) consume(root);
  }

  return {
    entries,
    ...(styleId !== undefined ? { styleId } : {}),
    ...(method !== undefined ? { method } : {}),
    colors,
    ...(colorStyleId !== undefined ? { colorStyleId } : {}),
    extensions: {
      datalabelsRanges,
      filteredSeriesTitles,
      ...(showLeaderLines !== undefined ? { showLeaderLines } : {}),
    },
  };
}
