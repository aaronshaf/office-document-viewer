import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectCorpusFiles } from '../src/corpus/collectCorpusFiles.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'odv-corpus-discovery-'));
  writeFileSync(join(root, 'test1.docx'), 'a');
  writeFileSync(join(root, 'test1.odt'), 'b');
  writeFileSync(join(root, 'notes.md'), 'ignored');
  mkdirSync(join(root, 'academic'));
  writeFileSync(join(root, 'academic', 'ucl-thesis-template.docx'), 'c');
  writeFileSync(join(root, 'academic', 'pandoc-lecture-speaker-notes.pptx'), 'd');
  writeFileSync(join(root, 'academic', 'SOURCES.md'), 'ignored');
  mkdirSync(join(root, 'academic', 'deeper'));
  writeFileSync(join(root, 'academic', 'deeper', 'nested.odt'), 'e');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('collectCorpusFiles', () => {
  it('recurses into subdirectories and labels files with the prefix', () => {
    const labels = collectCorpusFiles(root, 'corpus').map((f) => f.label);
    expect(labels).toEqual([
      'corpus/academic/deeper/nested.odt',
      'corpus/academic/pandoc-lecture-speaker-notes.pptx',
      'corpus/academic/ucl-thesis-template.docx',
      'corpus/test1.docx',
      'corpus/test1.odt',
    ]);
  });

  it('returns bare relative paths when the prefix is empty', () => {
    const labels = collectCorpusFiles(root, '').map((f) => f.label);
    expect(labels).toContain('academic/ucl-thesis-template.docx');
    expect(labels).toContain('test1.docx');
  });

  it('ignores non-corpus extensions', () => {
    const labels = collectCorpusFiles(root, 'corpus').map((f) => f.label);
    expect(labels.some((l) => l.endsWith('.md'))).toBe(false);
  });

  it('is deterministic regardless of filesystem enumeration order', () => {
    const first = collectCorpusFiles(root, 'corpus').map((f) => f.label);
    const second = collectCorpusFiles(root, 'corpus').map((f) => f.label);
    expect(second).toEqual(first);
    expect(first).toEqual([...first].sort());
  });

  it('carries the file bytes', () => {
    const file = collectCorpusFiles(root, 'corpus').find((f) => f.label === 'corpus/test1.docx');
    expect(new TextDecoder().decode(file?.bytes)).toBe('a');
  });
});
