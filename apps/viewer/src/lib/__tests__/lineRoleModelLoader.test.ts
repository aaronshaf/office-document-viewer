import { describe, expect, it } from 'vitest';

import { isLineRoleModelEnabled, maybeLoadLineRoleModel } from '../lineRoleModelLoader';
import { releaseUrl, shortSha } from '../../components/status/lineRoleModelHelpers';

describe('line-role model flag', () => {
  it('is OFF by default', () => {
    expect(isLineRoleModelEnabled('')).toBe(false);
    expect(isLineRoleModelEnabled('?x=1', undefined)).toBe(false);
    expect(isLineRoleModelEnabled('?lineRoleModel=0', '1')).toBe(false);
  });
  it('turns on via query or build env', () => {
    expect(isLineRoleModelEnabled('?lineRoleModel=1')).toBe(true);
    expect(isLineRoleModelEnabled('', '1')).toBe(true);
  });
  it('does no network when off', async () => {
    let called = false;
    const out = await maybeLoadLineRoleModel('/', '', undefined, async () => {
      called = true;
      throw new Error('should not fetch');
    });
    expect(out).toBeNull();
    expect(called).toBe(false);
  });
  it('returns null when enabled but no model was deployed (404)', async () => {
    const out = await maybeLoadLineRoleModel('/', '?lineRoleModel=1', undefined, async () => ({ ok: false, status: 404 }) as Response);
    expect(out).toBeNull();
  });
});

describe('release helpers', () => {
  it('formats release link and short sha', () => {
    const r = { repository: 'o/r', modelVersion: 'v', releaseTag: 'model-line-role-v1', assetName: 'a', sha256: 'a'.repeat(64), sizeBytes: 1 };
    expect(releaseUrl(r)).toBe('https://github.com/o/r/releases/tag/model-line-role-v1');
    expect(shortSha(r.sha256)).toBe('aaaaaaaaaaaa');
  });
});
