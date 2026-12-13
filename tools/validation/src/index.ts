/**
 * Validation tooling for the Office Document Viewer.
 *
 * Phase 1 only establishes the package shell. Phase 2 validation scripts
 * (corpus round-trips, IR invariants, render smoke checks) will be exported from here.
 */

export const VALIDATION_PACKAGE_VERSION = '2.0.0-alpha.0';

export type ValidationSuite = 'precommit' | 'nightly';

export function describeSuite(suite: ValidationSuite): string {
  return suite === 'precommit'
    ? 'Fast checks run before each local commit'
    : 'Full checks run by the nightly CI workflow';
}
