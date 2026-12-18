import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { normalizeForTextModel, parseTextModel, scoreTextModel, textModelFeatures, type TextModelJson } from '../src/model/textModel.js';

const FX = resolve(__dirname, '../../../tools/validation/ml/fixtures/textlr-fixture.json');

describe('odv-textlr-v1 scorer', () => {
  const fx = JSON.parse(readFileSync(FX, 'utf8')) as { model: TextModelJson; texts: string[]; expected: number[][] };
  const model = parseTextModel(fx.model);

  it('normalises like the Python mirror', () => {
    expect(normalizeForTextModel(' a1 b ').slice(1, -1)).toEqual([97, 48, 32, 98]);
    expect(normalizeForTextModel('x'.repeat(200)).length).toBe(64 + 2);
  });

  it('reproduces the Python reference probabilities', () => {
    fx.texts.forEach((t, i) => {
      const p = scoreTextModel(model, t);
      expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
      p.forEach((v, c) => expect(v, `${JSON.stringify(t)} class ${c}`).toBeCloseTo(fx.expected[i]![c]!, 5));
    });
  });

  it('emits one txt_p_ column per label', () => {
    const f = textModelFeatures(model, 'Figure 1: x');
    expect(Object.keys(f)).toHaveLength(15);
    expect(Object.keys(f)[0]).toBe('txt_p_body');
  });

  it('rejects malformed models', () => {
    expect(() => parseTextModel({ ...fx.model, buckets: 63 })).toThrow();
  });
});
