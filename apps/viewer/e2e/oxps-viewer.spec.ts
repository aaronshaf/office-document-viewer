import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const STAGE = '[data-testid="document-stage"]';
const OXPS_NS = 'http://schemas.microsoft.com/xps/2005/06';
const XPS_NS = 'http://schemas.microsoft.com/xps/2005/06';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';

/** CRC-32 (PKZIP) for uncompressed ZIP entries. */
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i]!;
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoreZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(content, 'utf8');
    const checksum = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, dataBuf);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const centralOffset = offset;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, end]);
}

function buildMinimalOxpsPackage(): Buffer {
  const fontUri = '../../../Resources/Fonts/sans.odttf';
  const rawFont = Buffer.from([0, 1, 0, 0, 0, 0, 0, 0]);
  const files: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
  <Default Extension="struct" ContentType="application/vnd.ms-package.xps-documentstructure+xml"/>
  <Default Extension="odttf" ContentType="application/vnd.ms-opentype"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="utf-8"?>
<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
</Relationships>`,
    'FixedDocSeq.fdseq': `<FixedDocumentSequence xmlns="${OXPS_NS}"><DocumentReference Source="Documents/1/FixedDoc.fdoc"/></FixedDocumentSequence>`,
    'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${OXPS_NS}">
  <PageContent Source="Pages/1.fpage" Width="612" Height="792"><PageContent.LinkTargets><LinkTarget Name="P1"/></PageContent.LinkTargets></PageContent>
  <PageContent Source="Pages/2.fpage" Width="612" Height="792"><PageContent.LinkTargets><LinkTarget Name="P2"/></PageContent.LinkTargets></PageContent>
</FixedDocument>`,
    'Documents/1/_rels/FixedDoc.fdoc.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="ds1" Type="${OXPS_NS}/documentstructure" Target="Structure/DocStructure.struct"/>
</Relationships>`,
    'Documents/1/Structure/DocStructure.struct': `<DocumentStructure xmlns="${OXPS_NS}/documentstructure">
  <DocumentStructure.Outline>
    <DocumentOutline>
      <OutlineEntry Description="Page One Heading" OutlineLevel="1" OutlineTarget="../FixedDoc.fdoc#P1"/>
      <OutlineEntry Description="Page Two Heading" OutlineLevel="1" OutlineTarget="../FixedDoc.fdoc#P2"/>
    </DocumentOutline>
  </DocumentStructure.Outline>
</DocumentStructure>`,
    'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${OXPS_NS}" Width="612" Height="792" xml:lang="en-US">
  <Glyphs OriginX="72" OriginY="96" FontRenderingEmSize="20" FontUri="${fontUri}" UnicodeString="E2E OXPS Page One" Fill="#FF000000"/>
</FixedPage>`,
    'Documents/1/Pages/2.fpage': `<FixedPage xmlns="${OXPS_NS}" Width="612" Height="792" xml:lang="en-US">
  <Glyphs OriginX="72" OriginY="96" FontRenderingEmSize="20" FontUri="${fontUri}" UnicodeString="E2E OXPS Page Two" Fill="#FF000000"/>
</FixedPage>`,
  };

  const zipEntries: Record<string, string> = { ...files };
  zipEntries[`Resources/Fonts/sans.odttf`] = rawFont.toString('binary');
  const parts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(zipEntries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = name.endsWith('.odttf') ? Buffer.from(content, 'binary') : Buffer.from(content, 'utf8');
    const checksum = crc32(dataBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, dataBuf);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(zipEntries).length, 8);
  end.writeUInt16LE(Object.keys(zipEntries).length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDir, end]);
}

function buildMinimalXpsPackage(): Buffer {
  return buildStoreZip({
    '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
</Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${XPS_NS}/fixedrepresentation" Target="/FixedDocSeq.fdseq"/>
</Relationships>`,
    'FixedDocSeq.fdseq': `<FixedDocumentSequence xmlns="${XPS_NS}"><DocumentReference Source="/Documents/1/FixedDoc.fdoc"/></FixedDocumentSequence>`,
    'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${XPS_NS}"><PageContent Source="/Documents/1/Pages/1.fpage"/></FixedDocument>`,
    'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${XPS_NS}" Width="612" Height="792" xml:lang="en-US">
  <Glyphs OriginX="72" OriginY="96" FontRenderingEmSize="18" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="E2E XPS Ten" Fill="#FF000000"/>
</FixedPage>`,
  });
}

type Theme = 'light' | 'dark';

async function setDisplay(page: Page, theme: Theme) {
  await page.addInitScript(({ t }: { t: string }) => {
    window.localStorage.setItem('odv:theme:v1', t);
    window.localStorage.setItem('odv:contrast:v1', 'normal');
  }, { t: theme });
}

async function expectNoSeriousAxe(page: Page, context: string): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const shell = await new AxeBuilder({ page })
    .disableRules(['scrollable-region-focusable'])
    .exclude(STAGE)
    .analyze();
  const doc = await new AxeBuilder({ page })
    .include(STAGE)
    .disableRules(['color-contrast', 'scrollable-region-focusable'])
    .analyze();
  const bad = [...shell.violations, ...doc.violations].filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(bad.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), context).toEqual([]);
}

async function uploadToViewer(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  await page.goto('/');
  await page.locator('#document-file-input').setInputFiles(file);
  await expect(page.getByTestId('document-stage')).toHaveAttribute('data-doc-loaded', 'true', {
    timeout: 45_000,
  });
}

test.describe('OXPS / XPS viewer uploads', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('synthetic .oxps: badge, pages, outline, reader, zoom, print, axe (light & dark)', async ({
    page,
  }) => {
    for (const theme of ['light', 'dark'] as const) {
      await setDisplay(page, theme);
      const consoleErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(err.message));

      await uploadToViewer(page, {
        name: 'e2e-fixture.oxps',
        mimeType: 'application/oxps',
        buffer: buildMinimalOxpsPackage(),
      });

      const stage = page.getByTestId('document-stage');
      await expect(page.getByRole('contentinfo', { name: 'Document status' })).toContainText('OXPS');
      await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
      await expect(stage.locator('#odv-pdf-page-2')).toBeAttached();
      await expect(stage).toContainText('E2E OXPS Page One');
      await expect(
        page.getByRole('group', { name: 'Page navigation' }).getByText('Page 1 of 2', { exact: true }),
      ).toBeVisible();

      await page.getByRole('button', { name: 'Outline', exact: true }).click();
      const outline = page.getByRole('complementary', { name: 'Document outline' });
      await expect(outline.getByRole('button', { name: 'Page One Heading' })).toBeVisible();
      await outline.getByRole('button', { name: 'Page Two Heading' }).click();
      await expect(
        page.getByRole('group', { name: 'Page navigation' }).getByText('Page 2 of 2', { exact: true }),
      ).toBeVisible({ timeout: 10_000 });

      const layout = page.getByRole('group', { name: 'Layout' });
      await layout.getByRole('button', { name: 'Reader' }).click();
      await expect(layout.getByRole('button', { name: 'Reader' })).toHaveAttribute('aria-pressed', 'true');
      await expect(stage).toContainText('Page Two');
      await layout.getByRole('button', { name: 'Pages' }).click();

      await expect(page.getByRole('group', { name: 'Zoom' }).getByText('100%', { exact: true })).toBeVisible();
      await page.emulateMedia({ media: 'print' });
      const printStyles = await stage.locator('.odv-pdf-page').first().evaluate((el) => {
        const cs = window.getComputedStyle(el);
        return { boxShadow: cs.boxShadow, borderTopStyle: cs.borderTopStyle };
      });
      expect(printStyles.boxShadow).toBe('none');
      expect(printStyles.borderTopStyle).toBe('none');

      await page.emulateMedia({ media: 'screen' });
      await expectNoSeriousAxe(page, `synthetic OXPS (${theme})`);
      expect(consoleErrors, `console errors (${theme})`).toEqual([]);
    }
  });

  test('synthetic .xps uploads cleanly with zero console errors', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await uploadToViewer(page, {
      name: 'e2e-fixture.xps',
      mimeType: 'application/vnd.ms-xpsdocument',
      buffer: buildMinimalXpsPackage(),
    });

    const stage = page.getByTestId('document-stage');
    await expect(stage).toContainText('E2E XPS Ten');
    await expect(stage.locator('#odv-pdf-page-1')).toBeAttached();
    expect(consoleErrors).toEqual([]);
  });
});