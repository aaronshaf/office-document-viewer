/**
 * Applies a released line-role GBDT to an inferred document (hybrid policy: the heuristic role stands unless the
 * model clears the per-class thresholds shipped in `meta.hybrid`, see {@link combineRoles}).
 *
 * Scope (deliberately narrow, matching what is validated): only HEADING structure is changed —
 *  - a heading block whose lines the hybrid demotes to non-heading becomes a paragraph;
 *  - a heading block whose lines the hybrid assigns another heading level is re-levelled;
 *  - a short paragraph block whose every line the hybrid calls the same heading level is promoted to a heading.
 * Other classes (lists, captions, tables, ...) are scored but never restructured here. Blocks that come from the
 * author's struct tree (`provenance.source === 'author'`) are never touched.
 *
 * Everything is synchronous and pure; any thrown error is the caller's cue to fall back to the heuristic output.
 */
import { featuresToVector, predictProba, type GbdtModel } from './gbdt.js';
import { combineRoles, hybridThresholdsFromMeta, isHeadingRole, type HybridThresholds } from './hybrid.js';
import {
  buildTextKeyPageCounts,
  SECTION_START_RE,
  computeLineFeatures,
  LINE_FEATURE_SCHEMA_VERSION,
  staticLineFeatureNames,
} from './lineFeatures.js';
import { analyzeDocumentLineRoles } from './lineRoleInference.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from './lineRoleLabels.js';
import type {
  PdfA11yBlockNode,
  PdfA11yDocument,
  PdfA11yDocumentInput,
  PdfA11yOptions,
  PdfA11yPageResult,
} from '../types.js';

/** A model the runtime can drive: compatible features/classes plus its hybrid thresholds. */
export interface UsableLineRoleModel {
  readonly model: GbdtModel;
  readonly thresholds: HybridThresholds;
}

/** Max lines of a paragraph block that may be promoted to a heading (headings are short). */
const PROMOTE_MAX_LINES = 3;
/** Same shape limits the heuristic applies to heading candidates (see `lineFeatures.ts`). */
const PROMOTE_MAX_WORDS = 16;
const SENTENCE_END_RE = /[.!?。,;:]$/;
/** Promoted headings may not be set smaller than this share of the body size (running headers/footers are). */
const PROMOTE_MIN_SIZE_RATIO = 0.95;

export interface ApplyLineRoleModelOptions {
  /**
   * `'off'` (default): never promote paragraphs to headings. On the round-trip benchmark every model-introduced
   * heading was a false positive (running page headers, RTL prose), so the shipped policy only demotes and
   * re-levels headings the heuristics already found. `'guarded'`: promote only when the call passes plain
   * sanity checks (short, no sentence punctuation, not smaller than body text). `'all'`: trust the hybrid as is.
   */
  readonly promote?: 'guarded' | 'off' | 'all';
  /**
   * `'all'` (default, the GBDT policy): a heading block whose lines the model calls non-heading is demoted.
   * `'guarded'` (the sequence model): never demote a block that carries a strong structural cue the heuristics already
   * trust - a section keyword (`Abstract`, `References`, `Appendix`, `Chapter`, ...) or a numbered title (`3.1.1. Foo`).
   * The sequence model is confidently wrong on some of those (tracemonkey `Abstract` / `References`), so the model
   * may only re-level them.
   */
  readonly demote?: 'all' | 'guarded';
}

/** Strong structural cue of a real section heading (see {@link ApplyLineRoleModelOptions.demote}). */
const NUMBERED_TITLE_RE = /^\d{1,2}(?:\.\d{1,2})*\.?\s+[\p{Lu}"“‘(]/u;
export function hasStrongHeadingCue(text: string): boolean {
  const t = text.trim();
  return SECTION_START_RE.test(t) || NUMBERED_TITLE_RE.test(t);
}

/**
 * Checks that `model` can be scored by THIS runtime's feature builder and returns it with its hybrid thresholds.
 * Models are matched to features BY NAME: the runtime schema may be newer than the model's (extra runtime
 * features are ignored) but every feature the model asks for must exist, the class order must be the runtime's
 * label order, and the model must ship hybrid thresholds. Throws a descriptive Error otherwise.
 */
export function assertUsableLineRoleModel(model: GbdtModel): UsableLineRoleModel {
  const schema = model.meta.schemaVersion;
  if (typeof schema !== 'number' || schema > LINE_FEATURE_SCHEMA_VERSION) {
    throw new Error(`line-role model schemaVersion ${String(schema)} is newer than runtime ${LINE_FEATURE_SCHEMA_VERSION}`);
  }
  const known = new Set(staticLineFeatureNames());
  const missing = model.featureNames.filter((n) => !known.has(n));
  if (missing.length > 0) {
    throw new Error(`line-role model needs unknown features: ${missing.slice(0, 5).join(', ')}`);
  }
  if (model.classes.length !== LINE_ROLE_LABELS.length || model.classes.some((c, i) => c !== LINE_ROLE_LABELS[i])) {
    throw new Error('line-role model class order differs from the runtime label order');
  }
  const thresholds = hybridThresholdsFromMeta(model.meta);
  if (thresholds === undefined) throw new Error('line-role model has no usable meta.hybrid thresholds');
  return { model, thresholds };
}

export interface LineRoleModelStats {
  readonly linesScored: number;
  /** Lines whose hybrid role differs from the heuristic role. */
  readonly linesChanged: number;
  readonly headingsPromoted: number;
  readonly headingsDemoted: number;
  readonly headingsReleveled: number;
}

export interface ApplyLineRoleModelResult {
  readonly document: PdfA11yDocument;
  readonly stats: LineRoleModelStats;
}

/**
 * The model was trained on input with every author hint removed (marked-content tags, artifact marks, actual-text,
 * struct roles, bookmarks) because round-trip PDFs leak those hints. Scoring must see the same view, or features
 * such as `heur_*` shift and the model misfires (on tracemonkey 1193 of 1317 lines flipped without this).
 */
export function trainingView(doc: PdfA11yDocumentInput): PdfA11yDocumentInput {
  const { tagged: _t, outline: _o, ...rest } = doc;
  return {
    ...rest,
    tagged: false,
    pages: doc.pages.map((page, pi) => {
      const { structRoles: _sr, ...pageRest } = page;
      return {
        ...pageRest,
        spans: page.spans.map((sp) => {
          const { mcid: _m, markedTag: _mt, isArtifact: _ia, actualText: _at, altText: _alt, ...spRest } = sp;
          // Span ids are only page-unique in the viewer, but the line analysis keeps document-wide id sets
          // (e.g. table spans): qualify them as the training dumps did (`<page>:<n>`), strip again in `lineBySpan`.
          return { ...spRest, id: `${pi}:${sp.id}` };
        }),
        ...(page.widgets !== undefined
          ? { widgets: page.widgets.map((w) => { const { tuLabel: _tu, contents: _c, ...wr } = w; return wr; }) }
          : {}),
        ...(page.images !== undefined
          ? { images: page.images.map((im) => { const { alt: _a, ...ir } = im; return ir; }) }
          : {}),
      };
    }),
  };
}

/** Hybrid role for every visual line (page-major, same order as `analyzeDocumentLineRoles`). */
export function hybridLineRoles(
  doc: PdfA11yDocumentInput,
  usable: UsableLineRoleModel,
  options: PdfA11yOptions = {},
): {
  readonly analysis: ReturnType<typeof analyzeDocumentLineRoles>;
  readonly roles: readonly (readonly LineRoleLabel[])[];
  readonly linesChanged: number;
} {
  const analysis = analyzeDocumentLineRoles(trainingView(doc), options);
  const textKeyCounts = buildTextKeyPageCounts(analysis);
  const vec = new Float64Array(usable.model.featureNames.length);
  const probs = new Float64Array(usable.model.numClass);
  let linesChanged = 0;
  const roles = analysis.pageLines.map((lines, p) =>
    lines.map((_line, i): LineRoleLabel => {
      const role = analysis.rolesByPage[p]?.[i] ?? { label: 'body' as const, confidence: 0.5 };
      const features = computeLineFeatures({ analysis, pageIndex: p, lineIndex: i, role, textKeyCounts });
      featuresToVector(usable.model, features, vec);
      predictProba(usable.model, vec, probs);
      const final = combineRoles(role.label, probs, usable.thresholds);
      if (final !== role.label) linesChanged += 1;
      return final;
    }),
  );
  return { analysis, roles, linesChanged };
}

function headingLevelOf(role: LineRoleLabel): 1 | 2 | 3 | 4 | 5 | 6 {
  return Number(role.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6;
}

/**
 * Re-applies hybrid line roles to the heading structure of `result` (see module doc). Pure: returns a new
 * document sharing unchanged blocks with the input.
 */
export function applyLineRoleModel(
  doc: PdfA11yDocumentInput,
  result: PdfA11yDocument,
  usable: UsableLineRoleModel,
  options: PdfA11yOptions & ApplyLineRoleModelOptions = {},
): ApplyLineRoleModelResult {
  const { analysis, roles, linesChanged } = hybridLineRoles(doc, usable, options);
  return applyLineRolesToStructure(analysis, roles, linesChanged, result, options);
}

/**
 * The structure step shared by every role provider (GBDT hybrid, sequence model): consumes per-line roles
 * (`roles[page][line]`, same order as `analysis.pageLines`) and demotes / re-levels / (optionally) promotes headings.
 */
export function applyLineRolesToStructure(
  analysis: ReturnType<typeof analyzeDocumentLineRoles>,
  roles: readonly (readonly LineRoleLabel[])[],
  linesChanged: number,
  result: PdfA11yDocument,
  options: ApplyLineRoleModelOptions = {},
): ApplyLineRoleModelResult {
  const promoteMode = options.promote ?? 'off';
  const demoteMode = options.demote ?? 'all';
  let promoted = 0;
  let demoted = 0;
  let releveled = 0;
  let linesScored = 0;

  const pages: PdfA11yPageResult[] = result.pages.map((page, p) => {
    const lines = analysis.pageLines[p] ?? [];
    const pageRoles = roles[p] ?? [];
    linesScored += lines.length;
    // span id -> index of the visual line carrying it
    const lineBySpan = new Map<string, number>();
    lines.forEach((line, i) => {
      const prefix = `${p}:`;
      for (const s of line.spans) lineBySpan.set(s.id.startsWith(prefix) ? s.id.slice(prefix.length) : s.id, i);
    });
    // line-level votes for a block: the roles of the distinct lines its spans sit on
    const lineIdxFor = (block: PdfA11yBlockNode): number[] => {
      const seenLine = new Set<number>();
      for (const sid of block.provenance.spanIds) {
        const idx = lineBySpan.get(sid);
        if (idx !== undefined) seenLine.add(idx);
      }
      return [...seenLine];
    };
    const votesFor = (block: PdfA11yBlockNode): LineRoleLabel[] =>
      lineIdxFor(block).flatMap((idx) => {
        const r = pageRoles[idx];
        return r === undefined ? [] : [r];
      });
    const looksLikeHeading = (block: PdfA11yBlockNode): boolean =>
      lineIdxFor(block).every((idx) => {
        const line = lines[idx];
        if (line === undefined) return false;
        const text = line.text.trim();
        const words = text.split(/\s+/).filter((w) => w.length > 0).length;
        return (
          words >= 1
          && words <= PROMOTE_MAX_WORDS
          && !SENTENCE_END_RE.test(text)
          && line.size >= analysis.bodySizePt * PROMOTE_MIN_SIZE_RATIO
        );
      });

    let changed = false;
    const blocks = page.blocks.map((block): PdfA11yBlockNode => {
      if (block.provenance.source === 'author') return block;
      if (block.kind === 'heading') {
        const votes = votesFor(block);
        if (votes.length === 0) return block;
        const headingVotes = votes.filter(isHeadingRole);
        if (headingVotes.length * 2 <= votes.length) {
          if (demoteMode === 'guarded' && lineIdxFor(block).some((idx) => hasStrongHeadingCue(lines[idx]?.text ?? ''))) {
            return block; // the model dissents but the heuristics' structural cue stands (never demote, no heading level to take)
          }
          demoted += 1;
          changed = true;
          const { level: _level, ...rest } = block;
          return {
            ...rest,
            kind: 'paragraph',
            provenance: { ...block.provenance, rule: 'line-role-model:demote' },
          } as PdfA11yBlockNode;
        }
        const counts = new Map<LineRoleLabel, number>();
        for (const v of headingVotes) counts.set(v, (counts.get(v) ?? 0) + 1);
        let top: LineRoleLabel = headingVotes[0] as LineRoleLabel;
        for (const [r, n] of counts) if (n > (counts.get(top) ?? 0)) top = r;
        const level = headingLevelOf(top);
        if (level !== block.level) {
          releveled += 1;
          changed = true;
          return { ...block, level, provenance: { ...block.provenance, rule: 'line-role-model:level' } };
        }
        return block;
      }
      if (block.kind === 'paragraph') {
        const votes = votesFor(block);
        if (votes.length === 0 || votes.length > PROMOTE_MAX_LINES) return block;
        const first = votes[0] as LineRoleLabel;
        if (!isHeadingRole(first) || votes.some((v) => v !== first)) return block;
        if (promoteMode === 'off' || (promoteMode === 'guarded' && !looksLikeHeading(block))) return block;
        promoted += 1;
        changed = true;
        const { continuedFromPrevPage: _c, ...rest } = block;
        return {
          ...rest,
          kind: 'heading',
          level: headingLevelOf(first),
          provenance: { ...block.provenance, source: 'inferred', rule: 'line-role-model:promote' },
        } as PdfA11yBlockNode;
      }
      return block;
    });
    return changed ? { ...page, blocks } : page;
  });

  // Well-formed outline: never skip a level (h1 -> h3). Clamp each heading to at most one deeper than its predecessor.
  let prevLevel = 0;
  const outPages = pages.map((page) => {
    let pageChanged = false;
    const blocks = page.blocks.map((block): PdfA11yBlockNode => {
      if (block.kind !== 'heading') return block;
      const prev = prevLevel;
      let level = block.level;
      if (prev > 0 && level > prev + 1 && block.provenance.source !== 'author') {
        level = (prev + 1) as typeof block.level;
        releveled += 1;
        pageChanged = true;
        prevLevel = level;
        return { ...block, level, provenance: { ...block.provenance, rule: 'line-role-model:level' } };
      }
      prevLevel = level;
      return block;
    });
    return pageChanged ? { ...page, blocks } : page;
  });

  const headingsInferred = Math.max(0, result.summary.headingsInferred + promoted - demoted);
  return {
    document: {
      ...result,
      pages: outPages,
      summary: { ...result.summary, headingsInferred },
    },
    stats: {
      linesScored,
      linesChanged,
      headingsPromoted: promoted,
      headingsDemoted: demoted,
      headingsReleveled: releveled,
    },
  };
}
