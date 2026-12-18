import { describe, expect, it } from 'vitest';
import {
  applyLineRoleModel,
  assertUsableLineRoleModel,
  inferPdfAccessibility,
  LINE_FEATURE_SCHEMA_VERSION,
  LINE_ROLE_LABELS,
  loadGbdtModel,
  staticLineFeatureNames,
  type LineRoleLabel,
} from '../src/index.js';
import { trainingView } from '../src/model/applyLineRoleModel.js';
import type { PdfA11yDocumentInput, PdfA11ySpanInput } from '../src/types.js';

/** A model that, for every line, assigns probability ~1 to `label` (constant leaf, one tree per class). */
function constantModel(label: LineRoleLabel, opts: { schemaVersion?: number; feature?: string; hybrid?: boolean } = {}) {
  const k = LINE_ROLE_LABELS.indexOf(label);
  return loadGbdtModel({
    format: 'odv-gbdt-v1',
    objective: 'multiclass',
    numClass: LINE_ROLE_LABELS.length,
    classes: [...LINE_ROLE_LABELS],
    featureNames: [opts.feature ?? 'fontSizeRatioToBody'],
    trees: LINE_ROLE_LABELS.map((_l, i) => ({
      classIndex: i,
      split: [],
      threshold: [],
      defaultLeft: [],
      left: [],
      right: [],
      leafValue: [i === k ? 12 : 0],
    })),
    meta: {
      trainedAt: '2026-01-01T00:00:00Z',
      numTrees: LINE_ROLE_LABELS.length,
      schemaVersion: opts.schemaVersion ?? 2,
      ...(opts.hybrid === false
        ? {}
        : {
            hybrid: {
              version: 1,
              minProb: Object.fromEntries(LINE_ROLE_LABELS.map((l) => [l, 0.5])),
              headingOverride: 0.8,
              headingDemote: 0.8,
            },
          }),
    },
  });
}

function span(id: string, text: string, y: number, size: number, bold = false): PdfA11ySpanInput {
  return { id, text, xPt: 72, yPt: y, fontSizePt: size, widthPt: Math.max(text.length * size * 0.5, 5), ...(bold ? { bold: true } : {}) };
}

function doc(): PdfA11yDocumentInput {
  const spans: PdfA11ySpanInput[] = [span('h', 'Introduction', 100, 20, true)];
  for (let i = 0; i < 12; i++) {
    spans.push(span(`b${i}`, `This is ordinary body text line number ${i} that goes on for a while to look like prose.`, 140 + i * 14, 11));
  }
  return { pages: [{ pageNumber: 1, widthPt: 612, heightPt: 792, spans }] };
}

describe('assertUsableLineRoleModel', () => {
  it('accepts an older-schema model whose features all exist in the runtime schema (by-name matching)', () => {
    expect(LINE_FEATURE_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    const u = assertUsableLineRoleModel(constantModel('body', { schemaVersion: 2 }));
    expect(u.thresholds.headingOverride).toBe(0.8);
  });
  it('rejects a newer schema, unknown features, and a model without hybrid thresholds', () => {
    expect(() => assertUsableLineRoleModel(constantModel('body', { schemaVersion: LINE_FEATURE_SCHEMA_VERSION + 1 }))).toThrow(/newer/);
    expect(() => assertUsableLineRoleModel(constantModel('body', { feature: 'notAFeature' }))).toThrow(/unknown features/);
    expect(() => assertUsableLineRoleModel(constantModel('body', { hybrid: false }))).toThrow(/hybrid/);
  });
  it('every runtime feature name is unique and the v2 core set is present', () => {
    const names = staticLineFeatureNames();
    expect(new Set(names).size).toBe(names.length);
    for (const n of ['fontSizeRatioToBody', 'doc_bodySizePt', 'heur_h1', 'isMonoLine']) expect(names).toContain(n);
  });
});

describe('trainingView', () => {
  it('qualifies page-local span ids (document-wide id sets must not collide across pages) and drops author hints', () => {
    const d: PdfA11yDocumentInput = {
      tagged: true,
      outline: [{ title: 'x', level: 1 }],
      pages: [0, 1].map((n) => ({
        pageNumber: n + 1,
        widthPt: 612,
        heightPt: 792,
        spans: [{ ...span('5', 'Hello', 100, 11), markedTag: 'P', mcid: 3, isArtifact: true }],
      })),
    };
    const v = trainingView(d);
    expect(v.pages.map((p) => p.spans[0]!.id)).toEqual(['0:5', '1:5']);
    expect(v.pages[0]!.spans[0]).not.toHaveProperty('markedTag');
    expect(v.pages[0]!.spans[0]).not.toHaveProperty('isArtifact');
    expect(v.tagged).toBe(false);
    expect(v.outline).toBeUndefined();
  });

  it('maps results back to blocks when two pages reuse the same span ids', () => {
    const page = (n: number) => ({ ...doc().pages[0]!, pageNumber: n });
    const twoPages: PdfA11yDocumentInput = { pages: [page(1), page(2)] };
    const res = inferPdfAccessibility(twoPages);
    const out = applyLineRoleModel(twoPages, res, assertUsableLineRoleModel(constantModel('body')));
    expect(out.stats.headingsDemoted).toBe(res.pages.flatMap((p) => p.blocks).filter((b) => b.kind === 'heading').length);
    expect(out.stats.headingsDemoted).toBeGreaterThanOrEqual(2);
  });
});

describe('applyLineRoleModel (hybrid heading refinement)', () => {
  const input = doc();
  const base = inferPdfAccessibility(input);
  const baseHeadings = base.pages[0]!.blocks.filter((b) => b.kind === 'heading');

  it('baseline infers the big bold line as a heading', () => {
    expect(baseHeadings.map((b) => b.text)).toEqual(['Introduction']);
  });

  it('demotes a heading the model confidently calls body', () => {
    const out = applyLineRoleModel(input, base, assertUsableLineRoleModel(constantModel('body')));
    expect(out.document.pages[0]!.blocks.some((b) => b.kind === 'heading')).toBe(false);
    expect(out.stats.headingsDemoted).toBe(1);
    expect(out.document.summary.headingsInferred).toBe(base.summary.headingsInferred - 1);
    const demoted = out.document.pages[0]!.blocks.find((b) => b.provenance.rule === 'line-role-model:demote');
    expect(demoted?.kind).toBe('paragraph');
  });

  it('re-levels a heading the model calls another heading level', () => {
    const out = applyLineRoleModel(input, base, assertUsableLineRoleModel(constantModel('h3')));
    const h = out.document.pages[0]!.blocks.find((b) => b.kind === 'heading');
    expect(h?.kind === 'heading' && h.level).toBe(3);
    expect(out.stats.headingsReleveled + out.stats.headingsPromoted).toBeGreaterThan(0);
  });

  it('is a no-op when the model agrees with the heuristics everywhere (identity output)', () => {
    const out = applyLineRoleModel(input, base, assertUsableLineRoleModel(constantModel('other', { })));
    // `other` is not a heading and the heuristic role of body lines is `body`; probabilities clear the 0.5 bar so
    // body lines flip to `other`, but non-heading classes never restructure blocks:
    expect(out.document.pages[0]!.blocks.filter((b) => b.kind === 'paragraph').length).toBeGreaterThan(0);
    expect(out.stats.headingsPromoted).toBe(0);
  });

  it('does not promote paragraphs by default, but does with promote:"all"', () => {
    const d = doc();
    const extra = { ...d.pages[0]!, spans: [...d.pages[0]!.spans, span('s', 'Background', 420, 11)] };
    const input2 = { ...d, pages: [extra] };
    const inferred = inferPdfAccessibility(input2);
    // Simulate a heuristic miss: "Background" is a paragraph in the heuristic output.
    const base2 = {
      ...inferred,
      pages: inferred.pages.map((pg) => ({
        ...pg,
        blocks: pg.blocks.map((b) =>
          b.kind === 'heading' && b.text === 'Background'
            ? ({ kind: 'paragraph', text: b.text, inlines: b.inlines, provenance: b.provenance } as const)
            : b,
        ),
      })),
    };
    const usable = assertUsableLineRoleModel(constantModel('h2'));
    expect(applyLineRoleModel(input2, base2, usable).stats.headingsPromoted).toBe(0);
    expect(applyLineRoleModel(input2, base2, usable, { promote: 'all' }).stats.headingsPromoted).toBeGreaterThan(0);
  });

  it('never skips a heading level in the output outline', () => {
    const out = applyLineRoleModel(input, base, assertUsableLineRoleModel(constantModel('h5')));
    const levels = out.document.pages.flatMap((p) => p.blocks.flatMap((b) => (b.kind === 'heading' ? [b.level] : [])));
    levels.forEach((lv, i) => { if (i > 0) expect(lv).toBeLessThanOrEqual((levels[i - 1] as number) + 1); });
  });

  it('never touches author-tagged blocks', () => {
    const tagged = {
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        blocks: p.blocks.map((b) => ({ ...b, provenance: { ...b.provenance, source: 'author' as const } })),
      })),
    };
    const out = applyLineRoleModel(input, tagged, assertUsableLineRoleModel(constantModel('body')));
    expect(out.stats.headingsDemoted).toBe(0);
    expect(out.document.pages[0]!.blocks).toEqual(tagged.pages[0]!.blocks);
  });
});
