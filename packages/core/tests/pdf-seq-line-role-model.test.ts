import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertUsableSeqModel,
  loadSeqModel,
  parseSeqContainer,
} from '@office-document-viewer/pdf-a11y';
import { parsePdf, setPdfLineRoleModel, setPdfSeqLineRoleModel, type PdfDocumentIR } from '../src/index.js';
import { tinySeqContainer } from '../../pdf-a11y/tests/helpers/tinySeqModel.js';

const TRACEMONKEY = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents/pdfjs-tracemonkey.pdf');
const INFO = { modelVersion: '2026-01-01-deadbeef', releaseTag: 'model-line-role-seq-test', sha256: 'd'.repeat(64) };

function seqUsable(budgetMs?: number) {
  const c = parseSeqContainer(tinySeqContainer({ weights: 'body' }));
  return assertUsableSeqModel(loadSeqModel(c.manifest, c.weights), budgetMs);
}
const headingCount = (doc: PdfDocumentIR) =>
  doc.pages.flatMap((p) => p.blocks).filter((b) => b.kind === 'paragraph' && b.headingLevel !== undefined).length;
const load = () => parsePdf(readFileSync(TRACEMONKEY)) as PdfDocumentIR;

afterEach(() => {
  setPdfLineRoleModel(null);
  setPdfSeqLineRoleModel(null);
});

describe('opt-in sequence model in the PDF parse path', () => {
  it('default (nothing registered): heuristics only, no model summary', () => {
    const doc = load();
    expect(doc.a11yInference?.lineRoleModel).toBeUndefined();
    expect(headingCount(doc)).toBeGreaterThan(0);
  });

  it('registered sequence model is applied and labelled kind=sequence', () => {
    const base = headingCount(load());
    setPdfSeqLineRoleModel(seqUsable(), INFO);
    const doc = load();
    const m = doc.a11yInference?.lineRoleModel;
    expect(m?.kind).toBe('sequence');
    expect(m?.releaseTag).toBe('model-line-role-seq-test');
    expect(m?.scoringMs).toBeGreaterThanOrEqual(0);
    // a constant-body model demotes everything except headings carrying a structural cue (Abstract, numbered, ...)
    expect(headingCount(doc)).toBeLessThan(base);
    expect(m?.headingsDemoted).toBeGreaterThan(0);
  });

  it('time-budget overrun falls back to heuristics (no GBDT registered): no model summary, heuristic headings intact', () => {
    const base = headingCount(load());
    setPdfSeqLineRoleModel(seqUsable(-1), INFO);
    const doc = load();
    expect(doc.a11yInference?.lineRoleModel).toBeUndefined();
    expect(headingCount(doc)).toBe(base);
  });

  it('clearing the slot restores the default behaviour', () => {
    setPdfSeqLineRoleModel(seqUsable(), INFO);
    setPdfSeqLineRoleModel(null);
    expect(load().a11yInference?.lineRoleModel).toBeUndefined();
  });
});
