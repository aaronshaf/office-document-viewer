/**
 * Validation tooling for the Office Document Viewer.
 */

export const VALIDATION_PACKAGE_VERSION = '2.0.0-alpha.0';

export {
  buildSyntheticMatrix,
  createDocx,
  TINY_PNG,
  type BlockSpec,
  type DocxSpec,
  type SyntheticFixture,
} from './synthetic/docxBuilder.js';

export {
  buildComplexDocx,
  buildSamplePptx,
  buildTortureSuite,
  writeShowcaseFiles,
} from './synthetic/tortureSuite.js';

export { runCoverage } from './coverage/runCoverage.js';
export { runOracle, tokenRecallPercent, type OracleRow } from './oracle/runOracle.js';

export type ValidationSuite = 'precommit' | 'nightly';

export function describeSuite(suite: ValidationSuite): string {
  return suite === 'precommit'
    ? 'Fast checks run before each local commit'
    : 'Full checks run by the nightly CI workflow';
}