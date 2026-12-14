import { describe, expect, it } from 'vitest';

import type { DocumentIntegrityReport } from '@office-document-viewer/core';

import {
  academicIntegrityTable,
  integrityGateFailures,
  isAcademicLabel,
  type LabeledIntegrity,
} from '../src/coverage/runCoverage.js';
import {
  GLOBAL_RECALL_FLOOR,
  RECALL_FLOORS,
  recallFloorFailures,
  type OracleRow,
} from '../src/oracle/runOracle.js';

function report(grade: DocumentIntegrityReport['grade'], overrides: Partial<DocumentIntegrityReport> = {}): DocumentIntegrityReport {
  return {
    grade,
    wordCount: 10,
    characterCount: 50,
    readingTimeMinutes: 1,
    counts: {
      sections: 1,
      paragraphs: 2,
      headings: 1,
      tables: 0,
      figures: 0,
      equations: 0,
      footnotes: 1,
      endnotes: 2,
      comments: 3,
      trackedInsertions: 0,
      trackedDeletions: 0,
      hyperlinks: 0,
      slides: 0,
    },
    warningCount: grade === 'advisory' ? 2 : 0,
    errorCount: grade === 'degraded' ? 1 : 0,
    infoCount: 0,
    irViolationCount: 0,
    fonts: { total: 0, embedded: 0 },
    ...overrides,
  };
}

function row(label: string, tokenRecallPct: number | null): OracleRow {
  return { label, tokenRecallPct, structure: { headings: 0, links: 0, tables: 0, images: 0, slides: 0 }, fromCache: true };
}

describe('integrityGateFailures', () => {
  it('passes when every document is verified', () => {
    const reports: LabeledIntegrity[] = [
      { label: 'corpus/academic/ucl-thesis-template.docx', integrity: report('verified') },
      { label: 'corpus/test1.docx', integrity: report('verified') },
    ];
    expect(integrityGateFailures(reports)).toEqual([]);
  });

  it('fails any degraded document, academic or not', () => {
    const failures = integrityGateFailures([{ label: 'synthetic/broken', integrity: report('degraded') }]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^synthetic\/broken: integrity grade is degraded/);
  });

  it('fails an advisory academic document (zero tolerance for warnings)', () => {
    const failures = integrityGateFailures([{ label: 'corpus/academic/pandoc-notes.docx', integrity: report('advisory') }]);
    expect(failures).toEqual([
      'corpus/academic/pandoc-notes.docx: academic document must be verified but is advisory (warnings 2)',
    ]);
  });

  it('tolerates an advisory non-academic document', () => {
    expect(integrityGateFailures([{ label: 'torture/unsafe-href', integrity: report('advisory') }])).toEqual([]);
  });
});

describe('isAcademicLabel', () => {
  it('matches only the corpus/academic prefix', () => {
    expect(isAcademicLabel('corpus/academic/libreoffice-thesis.odt')).toBe(true);
    expect(isAcademicLabel('corpus/english-en.docx')).toBe(false);
    expect(isAcademicLabel('synthetic/academic-like')).toBe(false);
  });
});

describe('academicIntegrityTable', () => {
  it('lists only academic documents, with a header row and the required columns', () => {
    const table = academicIntegrityTable([
      { label: 'corpus/academic/pandoc-notes.docx', integrity: report('verified') },
      { label: 'corpus/test1.docx', integrity: report('verified') },
    ]);
    const lines = table.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/document\s+grade\s+words\s+headings\s+tables\s+figures\s+equations\s+notes\s+comments\s+warnings/);
    expect(lines[1]).toMatch(/^pandoc-notes\.docx\s+verified\s+10\s+1\s+0\s+0\s+0\s+3\s+3\s+0$/);
    expect(table).not.toContain('test1.docx');
  });
});

describe('RECALL_FLOORS and recallFloorFailures', () => {
  it('pins the flagship recall floors', () => {
    expect(RECALL_FLOORS).toEqual({
      'academic/bme-engineering-thesis.docx': 95,
      'academic/libreoffice-thesis.odt': 92,
      'academic/ucl-thesis-template.docx': 90,
      'academic/ieee-transactions-two-column.docx': 92,
      'academic/plos-one-template.docx': 85,
      'academic/oxpt-hebrew-01.docx': 95,
      'academic/oxpt-hebrew-02.docx': 95,
      'academic/utokyo-master-thesis-ja.docx': 82,
      'academic/officer-complex-table.docx': 25,
      'academic/pandoc-formula.odt': 95,
      'academic/pandoc-zotero-citations.docx': 95,
      'academic/pandoc-mendeley-citations.docx': 95,
      'academic/pandoc-sdt-in-footnote.docx': 92,
      'academic/pandoc-comments.docx': 95,
      'academic/lo-equation-captions.docx': 90,
      'english-en.docx': 95,
      'test1.docx': 92,
      'test1.odt': 95,
    });
  });

  it('fails test1.odt below its page-sheet floor (the reflow-era 63.6% would now fail)', () => {
    expect(recallFloorFailures([row('test1.odt', 63.6)])).toEqual([
      'test1.odt: token recall 63.6% is below its per-thesis floor of 95%',
    ]);
  });

  it('passes flagship documents at or above their floor', () => {
    expect(recallFloorFailures([row('academic/ucl-thesis-template.docx', 90), row('test1.docx', 96.8)])).toEqual([]);
  });

  it('fails a flagship document just below its own floor, with a diagnostic naming the floor', () => {
    const failures = recallFloorFailures([row('academic/ucl-thesis-template.docx', 87.9)]);
    expect(failures).toEqual([
      'academic/ucl-thesis-template.docx: token recall 87.9% is below its per-thesis floor of 90%',
    ]);
  });

  it('fails a flagship document that could not be measured', () => {
    expect(recallFloorFailures([row('english-en.docx', null)])).toEqual([
      'english-en.docx: flagship document could not be measured (floor 95%)',
    ]);
  });

  it('applies only the global floor to documents without a per-thesis entry', () => {
    expect(GLOBAL_RECALL_FLOOR).toBe(50);
    // 60% would fail a flagship-style floor but is fine for an unlisted document.
    expect(recallFloorFailures([row('academic/pandoc-track-changes-move.docx', 69.6), row('pandoc-endnote.odt', 63.6)])).toEqual([]);
    expect(recallFloorFailures([row('pandoc-endnote.odt', 49.9)])).toEqual([
      'pandoc-endnote.odt: token recall 49.9% is below the global floor of 50%',
    ]);
  });

  it('ignores unmeasured non-flagship documents (e.g. .pptx without Impress)', () => {
    expect(recallFloorFailures([row('sample-deck.pptx', null)])).toEqual([]);
  });
});
