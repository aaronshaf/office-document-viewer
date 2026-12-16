import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryHistory } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { createViewerRouter, ELEMENT_PLAYGROUND_PATH } from '../../router';

const publicDir = resolve(fileURLToPath(import.meta.url), '../../../../public');

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function readPngDimensions(fileName: string): { width: number; height: number } {
  const bytes = new Uint8Array(readFileSync(resolve(publicDir, fileName)));
  expect(bytes.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  const ihdrLength =
    (bytes[8]! << 24) | (bytes[9]! << 16) | (bytes[10]! << 8) | bytes[11]!;
  expect(ihdrLength).toBe(13);
  const type = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  expect(type).toBe('IHDR');
  const width = (bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!;
  const height = (bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!;
  return { width, height };
}

describe('PWA assets', () => {
  it('ships valid 192×192 and 512×512 PNG icons', () => {
    expect(readPngDimensions('icon-192.png')).toEqual({ width: 192, height: 192 });
    expect(readPngDimensions('icon-512.png')).toEqual({ width: 512, height: 512 });
  });

  it('declares raster and maskable icons in manifest.webmanifest', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
    ) as {
      icons: readonly { src: string; sizes: string; type: string; purpose: string }[];
    };
    const icon192 = manifest.icons.find((icon) => icon.src === 'icon-192.png');
    const icon512Any = manifest.icons.find(
      (icon) => icon.src === 'icon-512.png' && icon.purpose === 'any',
    );
    const icon512Maskable = manifest.icons.find(
      (icon) => icon.src === 'icon-512.png' && icon.purpose === 'maskable',
    );
    expect(icon192).toMatchObject({ sizes: '192x192', type: 'image/png', purpose: 'any' });
    expect(icon512Any).toMatchObject({ sizes: '512x512', type: 'image/png', purpose: 'any' });
    expect(icon512Maskable).toMatchObject({
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    });
  });
});

describe('element playground route', () => {
  it('registers /element on the viewer router', async () => {
    const history = createMemoryHistory({
      initialEntries: [ELEMENT_PLAYGROUND_PATH],
    });
    const router = createViewerRouter(history);
    await router.load();
    const match = router.state.matches.find((m) => m.routeId === ELEMENT_PLAYGROUND_PATH);
    expect(match).toBeDefined();
    expect(match?.pathname).toBe(ELEMENT_PLAYGROUND_PATH);
  });
});