import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { computeLexicalFeatures, LEX_FEATURE_NAMES, LINE_FEATURE_SCHEMA_VERSION, staticLineFeatureNames } from '../src/model/lineFeatures.js';

const ML = resolve(__dirname, '../../../tools/validation/ml/fixtures');

describe('lexical features', () => {
  const lex = computeLexicalFeatures;

  it('registers every column once and bumps the schema', () => {
    expect(new Set(LEX_FEATURE_NAMES).size).toBe(LEX_FEATURE_NAMES.length);
    expect(LEX_FEATURE_NAMES.length).toBeLessThanOrEqual(32);
    expect(LINE_FEATURE_SCHEMA_VERSION).toBe(4);
    const names = staticLineFeatureNames();
    for (const n of LEX_FEATURE_NAMES) expect(names).toContain(n);
    expect(Object.keys(lex('x')).sort()).toEqual([...LEX_FEATURE_NAMES].sort());
  });

  it('flags captions in several languages', () => {
    expect(lex('Figure 3: Overview').lex_captionFigure).toBe(2);
    expect(lex('Figure 4 shows the results.').lex_captionFigure).toBe(1);
    expect(lex('Abbildung 5: Aufbau').lex_captionFigure).toBe(2);
    expect(lex('Рис. 3. Схема').lex_captionFigure).toBe(2);
    expect(lex('图1 系统结构').lex_captionFigure).toBe(1);
    expect(lex('Table 2. Summary').lex_captionTable).toBe(2);
    expect(lex('Tabelle 4: Ergebnisse').lex_captionTable).toBe(2);
    expect(lex('Table of contents').lex_captionTable).toBe(0);
    expect(lex('Figure 3: Overview').lex_captionTable).toBe(0);
  });

  it('flags section keywords and chapter numbering', () => {
    expect(lex('Abstract—We propose').lex_kwAbstract).toBe(1);
    expect(lex('摘要').lex_kwAbstract).toBe(1);
    expect(lex('1. Introduction').lex_kwAbstract).toBe(0);
    expect(lex('REFERENCES').lex_kwReferences).toBe(1);
    expect(lex('Список литературы').lex_kwReferences).toBe(1);
    expect(lex('References to the literature are given in a long sentence here').lex_kwReferences).toBe(0);
    expect(lex('Anhang').lex_kwBackmatter).toBe(1);
    expect(lex('Acknowledgments').lex_kwBackmatter).toBe(1);
    expect(lex('Chapter 4: Results').lex_kwChapter).toBe(1);
    expect(lex('Kapitel 3 Ergebnisse').lex_kwChapter).toBe(1);
    expect(lex('Chapters of the book').lex_kwChapter).toBe(0);
    expect(lex('第3章 方法').lex_leadCJKNum).toBe(1);
  });

  it('reads markers, endings and code cues', () => {
    expect(lex('[1] A. Smith. Nature, 2015.').lex_leadBracketRef).toBe(1);
    expect(lex('• bullet').lex_leadSymbol).toBe(1);
    expect(lex('¹ See Smith.').lex_leadSuper).toBe(1);
    expect(lex('iv. item').lex_leadAlphaNum).toBe(1);
    expect(lex('the quick brown fox').lex_startsLower).toBe(1);
    expect(lex('The end.').lex_endsSentence).toBe(1);
    expect(lex('He said "stop."').lex_endsSentence).toBe(1);
    expect(lex('end of line-').lex_endsHyphen).toBe(1);
    expect(lex('E = mc2 (3.1)').lex_endsParenNum).toBe(1);
    expect(lex('x = 5;').lex_endsCodeTerm).toBe(1);
    expect(lex('x = 5;').lex_hasAssign).toBe(1);
    expect(lex('#include <stdio.h>').lex_codeStart).toBe(1);
    expect(lex('see https://example.com').lex_hasUrl).toBe(1);
    expect(lex('1.1 Overview ........ 12').lex_dotLeader).toBe(1);
    expect(lex('日本語の文章です。').lex_cjkFrac).toBeGreaterThan(0.8);
    expect(lex('ΑΒΓ α β γ').lex_mathFrac).toBeGreaterThan(0.5);
    expect(lex('INTRODUCTION OF X').lex_upperWordFrac).toBe(1);
    expect(lex('Related Work Here').lex_titleCaseWordRatio).toBe(1);
    expect(lex('')).toEqual(Object.fromEntries(LEX_FEATURE_NAMES.map((n) => [n, 0])));
  });

  it('matches the pinned fixture shared with the Python mirror', () => {
    const fx = JSON.parse(readFileSync(resolve(ML, 'lex-parity-fixture.json'), 'utf8')) as {
      names: string[];
      rows: { text: string; expected: Record<string, number> }[];
    };
    expect(fx.names).toEqual([...LEX_FEATURE_NAMES]);
    expect(fx.rows.length).toBeGreaterThan(100);
    for (const r of fx.rows) {
      const got = lex(r.text);
      for (const n of LEX_FEATURE_NAMES) expect(got[n], `${JSON.stringify(r.text)} ${n}`).toBeCloseTo(r.expected[n]!, 12);
    }
  });
});
