import { describe, expect, it } from 'vitest';

import { main } from '../src/a11y/evalSynthA11y.js';

/**
 * Optional live eval of the heuristic pipeline on generated PDFs.
 * Run: ODV_EVAL_SYNTH=1 pnpm exec vitest run tools/validation/tests/evalSynthHeuristics.test.ts
 */
const dir = process.env.ODV_SYNTH_DIR ?? `${process.env.HOME}/odv-ml-work/synth`;
const enabled = process.env.ODV_EVAL_SYNTH === '1';

describe.skipIf(!enabled)('synthetic heuristic F1', () => {
  it(
    'scores N synthetic PDFs against exact GT',
    async () => {
      const n = process.env.ODV_EVAL_N ?? '20';
      const code = await main(['--dir', dir, '--n', n]);
      expect(code).toBe(0);
    },
    180_000,
  );
});
