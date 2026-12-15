import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectIRViolations, parsePdf, saveFilledPdf } from '../src/index.js';

const W9_PATH = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents/irs-form-w9.pdf');
const TEXT_WIDGET_PATH = resolve(
  import.meta.dirname,
  '../../../tools/validation/corpus/pdf-torture/pdfjs-text-widget.pdf',
);
const BUTTON_WIDGET_PATH = resolve(
  import.meta.dirname,
  '../../../tools/validation/corpus/pdf-torture/pdfjs-button-widget.pdf',
);

describe('saveFilledPdf (ISO 32000-1 §7.5.6 incremental AcroForm updates)', () => {
  it('fills text, checkbox, and comb fields on IRS Form W-9 (XRef-stream PDF) and round-trips cleanly', () => {
    const original = new Uint8Array(readFileSync(W9_PATH));
    const parsedBefore = parsePdf(original);
    const page1Widgets = parsedBefore.pages[0]!.annotations.filter((a) => a.kind === 'widget');
    const nameWidget = page1Widgets.find((a) => a.fieldType === 'text' && !a.readOnly && !a.comb);
    const combWidget = page1Widgets.find((a) => a.fieldType === 'text' && a.comb && a.maxLen === 3);
    const checkboxWidget = page1Widgets.find((a) => a.fieldType === 'checkbox' && !a.readOnly);

    expect(nameWidget?.objectNumber).toBeDefined();
    expect(combWidget?.objectNumber).toBeDefined();
    expect(checkboxWidget?.objectNumber).toBeDefined();
    expect(checkboxWidget?.onValue).toBeDefined();

    const filled = saveFilledPdf(original, {
      [`obj:${nameWidget!.objectNumber}`]: 'Ada Lovelace',
      [`obj:${combWidget!.objectNumber}`]: '123',
      [`obj:${checkboxWidget!.objectNumber}`]: true,
    });

    // Incremental update preserves original bytes verbatim as prefix.
    expect(filled.length).toBeGreaterThan(original.length);
    for (let i = 0; i < 64; i += 1) {
      expect(filled[i]).toBe(original[i]);
    }

    const parsedAfter = parsePdf(filled);
    expect(collectIRViolations(parsedAfter)).toEqual([]);
    expect(parsedAfter.pages.length).toBe(parsedBefore.pages.length);

    const afterWidgets = parsedAfter.pages[0]!.annotations.filter((a) => a.kind === 'widget');
    const afterName = afterWidgets.find((a) => a.objectNumber === nameWidget!.objectNumber);
    const afterComb = afterWidgets.find((a) => a.objectNumber === combWidget!.objectNumber);
    const afterCheck = afterWidgets.find((a) => a.objectNumber === checkboxWidget!.objectNumber);

    expect(afterName?.fieldValue).toBe('Ada Lovelace');
    expect(afterComb?.fieldValue).toBe('123');
    expect(afterCheck?.fieldValue).toBe(checkboxWidget!.onValue);
  });

  it('updates text fields on a classic-xref PDF (pdfjs-text-widget.pdf) and enforces /MaxLen clipping', () => {
    const original = new Uint8Array(readFileSync(TEXT_WIDGET_PATH));
    const before = parsePdf(original);
    const comb = before.pages
      .flatMap((p) => p.annotations)
      .find((a) => a.kind === 'widget' && a.comb && a.maxLen !== undefined);
    expect(comb?.objectNumber).toBeDefined();

    const filled = saveFilledPdf(original, {
      [`obj:${comb!.objectNumber}`]: 'ABCDEFGHIJKLMNOP',
    });

    const after = parsePdf(filled);
    expect(collectIRViolations(after)).toEqual([]);
    const updated = after.pages
      .flatMap((p) => p.annotations)
      .find((a) => a.objectNumber === comb!.objectNumber);
    expect(updated?.fieldValue).toBe('ABCDEFGHIJKLMNOP'.slice(0, comb!.maxLen!));
  });

  it('toggles checkboxes and switches radio selections on pdfjs-button-widget.pdf', () => {
    const original = new Uint8Array(readFileSync(BUTTON_WIDGET_PATH));
    const before = parsePdf(original);
    const widgets = before.pages.flatMap((p) => p.annotations).filter((a) => a.kind === 'widget');
    const uncheckedBox = widgets.find(
      (a) => a.fieldType === 'checkbox' && (a.fieldValue === undefined || a.fieldValue === 'Off'),
    );
    const checkedBox = widgets.find(
      (a) => a.fieldType === 'checkbox' && a.fieldValue !== undefined && a.fieldValue !== 'Off',
    );
    expect(uncheckedBox?.objectNumber).toBeDefined();
    expect(checkedBox?.objectNumber).toBeDefined();

    const filled = saveFilledPdf(original, {
      [`obj:${uncheckedBox!.objectNumber}`]: true,
      [`obj:${checkedBox!.objectNumber}`]: false,
    });

    const after = parsePdf(filled);
    expect(collectIRViolations(after)).toEqual([]);
    const afterWidgets = after.pages.flatMap((p) => p.annotations).filter((a) => a.kind === 'widget');
    expect(afterWidgets.find((a) => a.objectNumber === uncheckedBox!.objectNumber)?.fieldValue).toBe(
      uncheckedBox!.onValue,
    );
    expect(afterWidgets.find((a) => a.objectNumber === checkedBox!.objectNumber)?.fieldValue).toBe('Off');
  });

  it('never modifies read-only AcroForm fields', () => {
    const original = new Uint8Array(readFileSync(TEXT_WIDGET_PATH));
    const before = parsePdf(original);
    const ro = before.pages.flatMap((p) => p.annotations).find((a) => a.kind === 'widget' && a.readOnly);
    if (ro?.objectNumber !== undefined) {
      const saved = saveFilledPdf(original, { [`obj:${ro.objectNumber}`]: 'SHOULD_NOT_WRITE' });
      expect(saved.length).toBe(original.length);
    }
  });
});
