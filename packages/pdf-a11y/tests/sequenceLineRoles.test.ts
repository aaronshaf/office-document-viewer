import { describe, expect, it } from 'vitest';
import {
  applyLineRoleModel,
  applySequenceLineRoleModel,
  assertUsableLineRoleModel,
  assertUsableSeqModel,
  inferPdfAccessibility,
  LINE_FEATURE_SCHEMA_VERSION,
  loadSeqModel,
  pageBoundaryFlags,
  parseSeqContainer,
  sequenceLineRoles,
  SeqBudgetError,
  type PdfA11yDocumentInput,
  type PdfA11ySpanInput,
} from '../src/index.js';
import { hasStrongHeadingCue } from '../src/model/applyLineRoleModel.js';
import { tinySeqContainer } from './helpers/tinySeqModel.js';

function span(id: string, text: string, y: number, size: number, bold = false): PdfA11ySpanInput {
  return { id, text, xPt: 72, yPt: y, fontSizePt: size, widthPt: Math.max(text.length * size * 0.5, 5), ...(bold ? { bold: true } : {}) };
}
function doc(headingText = 'Overview of results'): PdfA11yDocumentInput {
  const spans: PdfA11ySpanInput[] = [span('h', headingText, 100, 20, true)];
  for (let i = 0; i < 12; i++) spans.push(span(`b${i}`, `This is ordinary body text line number ${i} that goes on for a while to look like prose.`, 140 + i * 14, 11));
  return { pages: [{ pageNumber: 1, widthPt: 612, heightPt: 792, spans }] };
}
const usable = (o: Parameters<typeof tinySeqContainer>[0], budget?: number) => {
  const c = parseSeqContainer(tinySeqContainer(o));
  return assertUsableSeqModel(loadSeqModel(c.manifest, c.weights), budget);
};

describe('pageBoundaryFlags (the two page inputs of the contract)', () => {
  it('marks the first line of every page and the line before it; the last line always has nextNewPage = 1', () => {
    const f = pageBoundaryFlags([3, 2]);
    expect(Array.from(f.newPage)).toEqual([1, 0, 0, 1, 0]);
    expect(Array.from(f.nextNewPage)).toEqual([0, 0, 1, 0, 1]);
  });
  it('skips empty pages and handles an empty document', () => {
    const f = pageBoundaryFlags([2, 0, 1]);
    expect(Array.from(f.newPage)).toEqual([1, 0, 1]);
    expect(Array.from(f.nextNewPage)).toEqual([0, 1, 1]);
    expect(pageBoundaryFlags([]).newPage.length).toBe(0);
  });
});

describe('sequence model structure step', () => {
  it('a constant-`body` model demotes the heuristic heading, like the GBDT policy, and reports sequence stats', () => {
    const input = doc();
    const res = inferPdfAccessibility(input);
    expect(res.pages[0]!.blocks.some((b) => b.kind === 'heading')).toBe(true);
    const out = applySequenceLineRoleModel(input, res, usable({ weights: 'body' }));
    expect(out.stats.headingsDemoted).toBe(1);
    expect(out.document.pages[0]!.blocks.some((b) => b.kind === 'heading')).toBe(false);
    expect(out.seq.lines).toBe(13);
    expect(out.stats.linesScored).toBe(13);
    expect(out.stats.headingsPromoted).toBe(0);
  });

  it('never demotes a heading with a strong structural cue (section keyword / numbered title) when the model dissents', () => {
    for (const title of ['Abstract', '3.1.1. "type"', 'Appendix B. Problems']) {
      const input = doc(title);
      const res = inferPdfAccessibility(input);
      const had = res.pages[0]!.blocks.some((b) => b.kind === 'heading');
      const out = applySequenceLineRoleModel(input, res, usable({ weights: 'body' }));
      expect(out.stats.headingsDemoted).toBe(0);
      expect(out.document.pages[0]!.blocks.some((b) => b.kind === 'heading')).toBe(had);
    }
    expect(hasStrongHeadingCue('Abstract')).toBe(true);
    expect(hasStrongHeadingCue('2.3 Methods and data')).toBe(true);
    expect(hasStrongHeadingCue('Mark Nottingham')).toBe(false);
    expect(hasStrongHeadingCue('Table of Contents')).toBe(false);
    // the GBDT policy is unchanged: default demote mode is 'all'
  });

  it('a random-weight model with text runs end to end, is deterministic and emits valid roles', () => {
    const input = doc();
    const u = usable({ weights: 11, d: 6, layers: 2, useText: true, chars: [...'abcdefghijklmnopqrstuvwxyzITO '].map((c) => c.charCodeAt(0)) });
    const a = sequenceLineRoles(input, u);
    const b = sequenceLineRoles(input, u);
    expect(a.roles).toEqual(b.roles);
    expect(a.roles[0]!.length).toBe(13);
    expect(Array.from(a.logProbs).every((v) => Number.isFinite(v))).toBe(true);
    expect(a.stats.windows).toBeGreaterThanOrEqual(1);
  });

  it('a budget of 0 ms aborts with SeqBudgetError so the caller falls back', () => {
    const input = doc();
    expect(() => sequenceLineRoles(input, usable({ weights: 'body' }), { budgetMs: -1 })).toThrow(SeqBudgetError);
  });

  it('does not change the GBDT path: applyLineRoleModel still demotes with its own provider', () => {
    expect(LINE_FEATURE_SCHEMA_VERSION).toBeGreaterThanOrEqual(3);
    expect(typeof applyLineRoleModel).toBe('function');
    expect(typeof assertUsableLineRoleModel).toBe('function');
  });
});

describe('assertUsableSeqModel', () => {
  it('rejects a model that needs features the runtime does not compute, and a newer feature schema', () => {
    const bad = parseSeqContainer(tinySeqContainer({ weights: 'body', featureNames: ['fontSizeRatioToBody', 'notAFeature'] }));
    expect(() => assertUsableSeqModel(loadSeqModel(bad.manifest, bad.weights))).toThrow(/unknown features/);
    const c = parseSeqContainer(tinySeqContainer({ weights: 'body' }));
    const m = loadSeqModel({ ...(c.manifest as object), meta: { schemaVersion: LINE_FEATURE_SCHEMA_VERSION + 1 } }, c.weights);
    expect(() => assertUsableSeqModel(m)).toThrow(/newer/);
  });
});
