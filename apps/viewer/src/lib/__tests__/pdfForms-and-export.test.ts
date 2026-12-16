// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PdfAnnotation, PdfDocumentIR } from '@office-document-viewer/core';
import {
  applyPdfFormChange,
  attachInteractivePdfForms,
  clearPdfFormValues,
  exportPdfFormValuesJson,
  hasFillablePdfFields,
  listPdfFormFields,
  loadPdfFormValues,
  pdfWidgetKey,
  recomputeCalculatedFormValues,
  sanitizePdfFormValues,
  savePdfFormValues,
  syncPdfFormDomForPrint,
  type PdfFormValues,
  type StorageLike,
} from '../pdfForms';
import {
  exportAnnotationsAsMarkdown,
  exportAnnotationsAsW3cJson,
  importAnnotationsFromW3cJson,
  looksLikeW3cAnnotations,
  parseW3cAnnotations,
  W3C_ANNOTATION_CONTEXT,
  W3C_IMPORT_LIMITS,
} from '../annotationsExport';
import type { DocumentAnnotation } from '../annotations';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function widget(partial: Partial<PdfAnnotation> & Pick<PdfAnnotation, 'fieldType'>): PdfAnnotation {
  return {
    kind: 'widget',
    rect: { x0: 0, y0: 0, x1: 100, y1: 20 },
    ...partial,
  } as PdfAnnotation;
}

function makePdf(annotations: PdfAnnotation[]): PdfDocumentIR {
  return {
    kind: 'pdf',
    format: 'pdf',
    metadata: { title: 'Tax Form' },
    pages: [{ pageNumber: 1, widthPt: 612, heightPt: 792, annotations, blocks: [], textSpans: [] }],
  } as unknown as PdfDocumentIR;
}

const FORM_ANNOTS: PdfAnnotation[] = [
  widget({ fieldType: 'text', fieldName: 'name', objectNumber: 10, tuLabel: 'Full name', fieldValue: 'Ada' }),
  widget({ fieldType: 'text', fieldName: 'zip', objectNumber: 11, comb: true, maxLen: 5 }),
  widget({ fieldType: 'checkbox', fieldName: 'agree', objectNumber: 12, onValue: 'Yes' }),
  widget({ fieldType: 'radio', fieldName: 'size', objectNumber: 13, onValue: 'S' }),
  widget({ fieldType: 'radio', fieldName: 'size', objectNumber: 14, onValue: 'M' }),
  widget({ fieldType: 'choice', fieldName: 'country', objectNumber: 15, options: ['US', 'CA'] }),
  widget({ fieldType: 'text', fieldName: 'locked', objectNumber: 16, readOnly: true, fieldValue: 'fixed' }),
  widget({ fieldType: 'signature', fieldName: 'sig', objectNumber: 17 }),
  widget({ fieldType: 'text', fieldName: 'ghost', objectNumber: 18, hidden: true }),
];

describe('pdfForms state', () => {
  const doc = makePdf(FORM_ANNOTS);
  const fields = listPdfFormFields(doc);

  it('lists visible fillable widgets keyed by object number', () => {
    expect(pdfWidgetKey({ objectNumber: 3, fieldName: 'x' })).toBe('obj:3');
    expect(pdfWidgetKey({ fieldName: 'x' })).toBe('x');
    expect(fields.map((f) => f.key)).toEqual([
      'obj:10', 'obj:11', 'obj:12', 'obj:13', 'obj:14', 'obj:15', 'obj:16',
    ]);
    expect(fields.find((f) => f.key === 'obj:10')?.label).toBe('Full name');
    expect(hasFillablePdfFields(doc)).toBe(true);
    expect(hasFillablePdfFields(makePdf([FORM_ANNOTS[6]!]))).toBe(false);
  });

  it('updates text values immutably and clamps to maxLen (comb)', () => {
    const base: PdfFormValues = {};
    const next = applyPdfFormChange(fields, base, 'obj:11', '1234567');
    expect(next['obj:11']).toBe('12345');
    expect(base).toEqual({});
    const edited = applyPdfFormChange(fields, next, 'obj:10', 'Grace');
    expect(edited).toEqual({ 'obj:11': '12345', 'obj:10': 'Grace' });
  });

  it('ignores edits to read-only fields and stores unknown keys verbatim', () => {
    expect(applyPdfFormChange(fields, {}, 'obj:16', 'hack')).toEqual({});
    expect(applyPdfFormChange(fields, {}, 'mystery', 'v')).toEqual({ mystery: 'v' });
  });

  it('keeps radio groups exclusive and toggles checkboxes', () => {
    let values = applyPdfFormChange(fields, {}, 'obj:13', 'S');
    expect(values).toEqual({ 'obj:13': 'S', 'obj:14': false });
    values = applyPdfFormChange(fields, values, 'obj:14', 'M');
    expect(values).toEqual({ 'obj:13': false, 'obj:14': 'M' });
    values = applyPdfFormChange(fields, values, 'obj:12', true);
    expect(values['obj:12']).toBe(true);
    values = applyPdfFormChange(fields, values, 'obj:12', false);
    expect(values['obj:12']).toBe(false);
  });

  it('persists to sessionStorage-like storage, sanitises, and clears', () => {
    const storage = new MemoryStorage();
    savePdfFormValues('doc1', { 'obj:10': 'Grace', 'obj:12': true }, storage);
    expect(loadPdfFormValues('doc1', storage)).toEqual({ 'obj:10': 'Grace', 'obj:12': true });
    expect(loadPdfFormValues('other', storage)).toEqual({});
    clearPdfFormValues('doc1', storage);
    expect(loadPdfFormValues('doc1', storage)).toEqual({});
    savePdfFormValues('doc1', {}, storage);
    expect(storage.data.size).toBe(0);
    storage.setItem('odv:pdf-form:v1:bad', '{not json');
    expect(loadPdfFormValues('bad', storage)).toEqual({});
    expect(sanitizePdfFormValues({ a: 1, b: 'ok', c: true, d: null, e: [] })).toEqual({ b: 'ok', c: true });
    expect(sanitizePdfFormValues(['x'])).toEqual({});
  });

  it('exports effective values as JSON (edits over initial, radio collapsed)', () => {
    const json = JSON.parse(
      exportPdfFormValuesJson(doc, { 'obj:12': true, 'obj:14': 'M', 'obj:13': false, 'obj:15': 'CA' }),
    ) as { fields: Array<Record<string, unknown>>; title: string; format: string };
    expect(json.format).toBe('odv-pdf-form-values');
    expect(json.title).toBe('Tax Form');
    const byName = Object.fromEntries(json.fields.map((f) => [f.name as string, f]));
    expect(byName.name).toMatchObject({ type: 'text', value: 'Ada', label: 'Full name', page: 1 });
    expect(byName.agree).toMatchObject({ type: 'checkbox', value: true });
    expect(byName.size).toMatchObject({ type: 'radio', value: 'M', options: ['S', 'M'] });
    expect(byName.country).toMatchObject({ type: 'choice', value: 'CA' });
    expect(byName.locked).toMatchObject({ value: 'fixed', readOnly: true });
    expect(json.fields.filter((f) => f.name === 'size')).toHaveLength(1);
    expect(byName.sig).toBeUndefined();
  });
});

describe('attachInteractivePdfForms (DOM)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const doc = makePdf(FORM_ANNOTS);

  function stage(): HTMLElement {
    const el = document.createElement('div');
    el.innerHTML = [
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:10" data-field-name="name" value="Ada" />',
      '<div class="odv-pdf-annot-widget odv-pdf-annot-comb odv-pdf-field-control" data-field-key="obj:11" data-field-name="zip" data-field-comb="true">',
      '<span class="odv-pdf-comb-cell"></span><span class="odv-pdf-comb-cell"></span><span class="odv-pdf-comb-cell"></span><span class="odv-pdf-comb-cell"></span><span class="odv-pdf-comb-cell"></span>',
      '<input type="text" class="odv-pdf-comb-input" /></div>',
      '<button role="checkbox" aria-checked="false" class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:12" data-field-name="agree"></button>',
      '<button role="radio" aria-checked="false" class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:13" data-field-name="size" data-field-on-value="S"></button>',
      '<button role="radio" aria-checked="false" class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:14" data-field-name="size" data-field-on-value="M"></button>',
      '<select class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:15" data-field-name="country"><option value=""></option><option value="US">US</option><option value="CA">CA</option></select>',
      '<span class="odv-pdf-annot odv-pdf-annot-widget" data-field-name="locked">fixed</span>',
    ].join('');
    document.body.appendChild(el);
    return el;
  }

  it('restores stored values, applies maxLength and labels static read-only slots', () => {
    const el = stage();
    const dispose = attachInteractivePdfForms(
      el,
      doc,
      { 'obj:10': 'Grace', 'obj:11': '123', 'obj:12': true, 'obj:14': 'M', 'obj:15': 'CA' },
      () => undefined,
    );
    expect((el.querySelector('[data-field-key="obj:10"]') as HTMLInputElement).value).toBe('Grace');
    const comb = el.querySelector('.odv-pdf-comb-input') as HTMLInputElement;
    expect(comb.value).toBe('123');
    expect(comb.maxLength).toBe(5);
    const cells = Array.from(el.querySelectorAll('.odv-pdf-comb-cell')).map((c) => c.textContent);
    expect(cells).toEqual(['1', '2', '3', '', '']);
    expect(el.querySelector('[data-field-key="obj:12"]')?.getAttribute('aria-checked')).toBe('true');
    expect(el.querySelector('[data-field-key="obj:13"]')?.getAttribute('aria-checked')).toBe('false');
    expect(el.querySelector('[data-field-key="obj:14"]')?.getAttribute('aria-checked')).toBe('true');
    expect((el.querySelector('select') as HTMLSelectElement).value).toBe('CA');
    expect(el.querySelector('[data-field-key="obj:10"]')?.getAttribute('aria-label')).toBe('Full name');
    const locked = el.querySelector('[data-field-name="locked"]');
    expect(locked?.getAttribute('role')).toBe('textbox');
    expect(locked?.getAttribute('aria-readonly')).toBe('true');
    dispose();
  });

  it('mirrors odv-form-change events with radio exclusivity and stops after dispose', () => {
    const el = stage();
    const onChange = vi.fn();
    const dispose = attachInteractivePdfForms(el, doc, {}, onChange);
    const emit = (key: string, value: string | boolean): void => {
      el.dispatchEvent(new CustomEvent('odv-form-change', { bubbles: true, detail: { key, value } }));
    };
    emit('obj:13', 'S');
    expect(onChange).toHaveBeenLastCalledWith({ 'obj:13': 'S', 'obj:14': false });
    emit('obj:14', 'M');
    expect(onChange).toHaveBeenLastCalledWith({ 'obj:13': false, 'obj:14': 'M' });
    expect(el.querySelector('[data-field-key="obj:13"]')?.getAttribute('aria-checked')).toBe('false');
    emit('obj:11', '987654321');
    expect(onChange).toHaveBeenLastCalledWith({ 'obj:13': false, 'obj:14': 'M', 'obj:11': '98765' });
    emit('', 'x');
    el.dispatchEvent(new CustomEvent('odv-form-change', { bubbles: true, detail: { key: 'obj:10', value: 5 } }));
    expect(onChange).toHaveBeenCalledTimes(3);
    dispose();
    emit('obj:10', 'after');
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('restores values into lazily hydrated widgets', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const dispose = attachInteractivePdfForms(el, doc, { 'obj:10': 'Late' }, () => undefined);
    const page = document.createElement('section');
    page.innerHTML =
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:10" data-field-name="name" />';
    el.appendChild(page);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((el.querySelector('input') as HTMLInputElement).value).toBe('Late');
    dispose();
  });

  it('syncs live values into the DOM for printing', () => {
    const el = stage();
    const input = el.querySelector('[data-field-key="obj:10"]') as HTMLInputElement;
    input.value = 'Typed';
    const select = el.querySelector('select') as HTMLSelectElement;
    select.value = 'US';
    syncPdfFormDomForPrint(el);
    expect(input.getAttribute('value')).toBe('Typed');
    expect(select.querySelector('option[selected]')?.getAttribute('value')).toBe('US');
  });
});

function ann(partial: Partial<DocumentAnnotation> & Pick<DocumentAnnotation, 'id' | 'quote'>): DocumentAnnotation {
  return {
    color: 'amber',
    prefix: 'before ',
    suffix: ' after',
    startOffset: 10,
    endOffset: 10 + partial.quote.length,
    note: '',
    createdAt: '2026-01-02T03:04:05.000Z',
    updatedAt: '2026-01-03T03:04:05.000Z',
    ...partial,
  };
}

describe('recomputeCalculatedFormValues (AFSimple_Calculate)', () => {
  const calcDoc = (calcOrder?: string[]): PdfDocumentIR => ({
    ...makePdf([
      widget({ fieldType: 'text', fieldName: 'a', objectNumber: 1 }),
      widget({ fieldType: 'text', fieldName: 'b', objectNumber: 2 }),
      widget({ fieldType: 'text', fieldName: 'c', objectNumber: 3, fieldValue: '' }),
      widget({
        fieldType: 'text',
        fieldName: 'total',
        objectNumber: 4,
        readOnly: true,
        simpleCalc: { op: 'SUM', sources: ['a', 'b', 'c'] },
      }),
      widget({
        fieldType: 'text',
        fieldName: 'avg',
        objectNumber: 5,
        simpleCalc: { op: 'AVG', sources: ['a', 'b'] },
      }),
      widget({ fieldType: 'text', fieldName: 'prd', objectNumber: 6, simpleCalc: { op: 'PRD', sources: ['a', 'b'] } }),
      widget({ fieldType: 'text', fieldName: 'min', objectNumber: 7, simpleCalc: { op: 'MIN', sources: ['a', 'b'] } }),
      widget({ fieldType: 'text', fieldName: 'max', objectNumber: 8, simpleCalc: { op: 'MAX', sources: ['a', 'b'] } }),
      widget({
        fieldType: 'text',
        fieldName: 'double',
        objectNumber: 9,
        simpleCalc: { op: 'PRD', sources: ['total', 'c'] },
      }),
    ]),
    ...(calcOrder !== undefined ? { calcOrder } : {}),
  });

  it('computes SUM / AVG / PRD / MIN / MAX from current values, tolerating currency and blanks', () => {
    const out = recomputeCalculatedFormValues(calcDoc(), { 'obj:1': '$1,200.50', 'obj:2': '3', 'obj:3': 'n/a' });
    expect(out['obj:4']).toBe('1203.5');
    expect(out['obj:5']).toBe('601.75');
    expect(out['obj:6']).toBe('3601.5');
    expect(out['obj:7']).toBe('3');
    expect(out['obj:8']).toBe('1200.5');
  });

  it('avoids floating-point noise and yields 0 / blank for empty sources', () => {
    const noisy = recomputeCalculatedFormValues(calcDoc(), { 'obj:1': '0.1', 'obj:2': '0.2' });
    expect(noisy['obj:4']).toBe('0.3');
    const empty = recomputeCalculatedFormValues(calcDoc(), {});
    expect(empty['obj:4']).toBe('0');
    // MIN of nothing is blank, which equals the existing blank value, so no entry is written.
    expect(empty['obj:7']).toBeUndefined();
  });

  it('settles chained calculations following /CO order and returns the same object when unchanged', () => {
    const doc = calcDoc(['total', 'double']);
    const out = recomputeCalculatedFormValues(doc, { 'obj:1': '2', 'obj:2': '3', 'obj:3': '4' });
    expect(out['obj:4']).toBe('9');
    expect(out['obj:9']).toBe('36');
    expect(recomputeCalculatedFormValues(doc, out)).toBe(out);
  });

  it('is a no-op for documents without calculated fields', () => {
    const plain = makePdf(FORM_ANNOTS);
    const values = { 'obj:10': 'x' };
    expect(recomputeCalculatedFormValues(plain, values)).toBe(values);
  });

  it('updates calculated controls live through attachInteractivePdfForms', () => {
    const doc = calcDoc();
    const el = document.createElement('div');
    el.innerHTML = [
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:1" data-field-name="a" />',
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:2" data-field-name="b" />',
      '<span class="odv-pdf-annot odv-pdf-annot-widget" data-field-name="total" data-field-empty="true"></span>',
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:5" data-field-name="avg" />',
    ].join('');
    document.body.appendChild(el);
    const onChange = vi.fn();
    const dispose = attachInteractivePdfForms(el, doc, {}, onChange);
    el.dispatchEvent(new CustomEvent('odv-form-change', { bubbles: true, detail: { key: 'obj:1', value: '10' } }));
    el.dispatchEvent(new CustomEvent('odv-form-change', { bubbles: true, detail: { key: 'obj:2', value: '20' } }));
    expect(el.querySelector('[data-field-name="total"]')?.textContent).toBe('30');
    expect((el.querySelector('[data-field-key="obj:5"]') as HTMLInputElement).value).toBe('15');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ 'obj:4': '30', 'obj:5': '15' }));
    dispose();
    document.body.innerHTML = '';
  });
});

describe('/FieldMDP signature locks', () => {
  const lockedDoc = makePdf([
    widget({ fieldType: 'text', fieldName: 'frozen', objectNumber: 31, lockedBySignature: true, fieldValue: 'v' }),
    widget({ fieldType: 'choice', fieldName: 'frozenSel', objectNumber: 32, lockedBySignature: true, options: ['a'] }),
    widget({ fieldType: 'checkbox', fieldName: 'frozenChk', objectNumber: 33, lockedBySignature: true }),
    widget({ fieldType: 'text', fieldName: 'free', objectNumber: 34 }),
  ]);

  it('lists locked widgets as read-only and refuses edits to them', () => {
    const fields = listPdfFormFields(lockedDoc);
    expect(fields.find((f) => f.fieldName === 'frozen')).toMatchObject({ readOnly: true, lockedBySignature: true });
    expect(fields.find((f) => f.fieldName === 'free')?.readOnly).toBe(false);
    expect(applyPdfFormChange(fields, {}, 'obj:31', 'hack')).toEqual({});
    expect(hasFillablePdfFields(lockedDoc)).toBe(true);
  });

  it('marks rendered controls read-only / disabled', () => {
    const el = document.createElement('div');
    el.innerHTML = [
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:31" data-field-name="frozen" />',
      '<select class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:32" data-field-name="frozenSel"><option>a</option></select>',
      '<button role="checkbox" class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:33" data-field-name="frozenChk"></button>',
      '<input class="odv-pdf-annot-widget odv-pdf-field-control" data-field-key="obj:34" data-field-name="free" />',
    ].join('');
    document.body.appendChild(el);
    const dispose = attachInteractivePdfForms(el, lockedDoc, {}, () => undefined);
    expect((el.querySelector('[data-field-key="obj:31"]') as HTMLInputElement).readOnly).toBe(true);
    expect((el.querySelector('[data-field-key="obj:32"]') as HTMLSelectElement).disabled).toBe(true);
    expect((el.querySelector('[data-field-key="obj:33"]') as HTMLButtonElement).disabled).toBe(true);
    expect((el.querySelector('[data-field-key="obj:34"]') as HTMLInputElement).readOnly).toBe(false);
    dispose();
    document.body.innerHTML = '';
  });
});

describe('annotationsExport', () => {
  const items: DocumentAnnotation[] = [
    ann({ id: 'ann-1', quote: 'The quick brown fox', note: 'Note one\nsecond line', color: 'sage', reaction: '👍' }),
    ann({ id: 'ann-2', quote: 'jumps over', startOffset: 40, endOffset: 50, color: 'rose' }),
  ];

  it('exports a W3C AnnotationCollection with selectors, bodies and timestamps', () => {
    const json = JSON.parse(
      exportAnnotationsAsW3cJson(items, { fileName: 'fox.pdf', title: 'Fox', pages: new Map([['ann-1', 2]]) }),
    ) as Record<string, any>;
    expect(json['@context']).toBe(W3C_ANNOTATION_CONTEXT);
    expect(json.type).toBe('AnnotationCollection');
    expect(json.total).toBe(2);
    const first = json.items[0];
    expect(first.type).toBe('Annotation');
    expect(first.motivation).toBe('commenting');
    expect(first.created).toBe('2026-01-02T03:04:05.000Z');
    expect(first.target.source).toBe('fox.pdf');
    expect(first.target.selector[0]).toEqual({
      type: 'TextQuoteSelector',
      exact: 'The quick brown fox',
      prefix: 'before ',
      suffix: ' after',
    });
    expect(first.target.selector[2]).toMatchObject({ type: 'FragmentSelector', value: 'page=2' });
    expect(first.body).toContainEqual(
      expect.objectContaining({ purpose: 'commenting', value: 'Note one\nsecond line' }),
    );
    expect(first.body).toContainEqual(expect.objectContaining({ purpose: 'tagging', value: 'color:sage' }));
    expect(json.items[1].motivation).toBe('highlighting');
    expect(json.items[1].target.selector).toHaveLength(2);
  });

  it('round-trips export → import losslessly', () => {
    const text = exportAnnotationsAsW3cJson(items, { fileName: 'fox.pdf' });
    expect(looksLikeW3cAnnotations(text)).toBe(true);
    const back = importAnnotationsFromW3cJson(text, 'dockey');
    expect(back).toEqual(items);
  });

  it('derives deterministic ids for foreign annotations and tolerates single annotations', () => {
    const foreign = {
      '@context': ['http://www.w3.org/ns/anno.jsonld'],
      id: 'https://example.org/anno/1',
      type: 'Annotation',
      body: { type: 'TextualBody', value: 'amber', purpose: 'tagging' },
      target: {
        source: 'x',
        selector: { type: 'TextQuoteSelector', exact: 'hello', prefix: 'p'.repeat(100), suffix: 's'.repeat(100) },
      },
    };
    const a = importAnnotationsFromW3cJson(JSON.stringify(foreign), 'k');
    const b = importAnnotationsFromW3cJson(JSON.stringify(foreign), 'k');
    const c = importAnnotationsFromW3cJson(JSON.stringify(foreign), 'other');
    expect(a).toHaveLength(1);
    expect(a[0]!.id).toBe(b[0]!.id);
    expect(a[0]!.id).not.toBe(c[0]!.id);
    expect(a[0]!.id.startsWith('ann-w3c-')).toBe(true);
    expect(a[0]!.prefix).toHaveLength(32);
    expect(a[0]!.suffix).toHaveLength(32);
    expect(a[0]!.quote).toBe('hello');
    expect(a[0]!.endOffset).toBe(5);
  });

  it('never throws on malformed input and reports typed errors', () => {
    const inputs = [
      '',
      '   ',
      '{not json',
      'null',
      '[]',
      '42',
      '"str"',
      '{}',
      '{"@context":"http://example.org","type":"AnnotationCollection","items":[]}',
      '{"@context":"http://www.w3.org/ns/anno.jsonld","type":"AnnotationCollection"}',
      '{"@context":"http://www.w3.org/ns/anno.jsonld","type":"Other"}',
    ];
    for (const input of inputs) {
      expect(() => importAnnotationsFromW3cJson(input, 'k')).not.toThrow();
      expect(importAnnotationsFromW3cJson(input, 'k')).toEqual([]);
    }
    expect(parseW3cAnnotations('{oops', 'k')).toEqual({ ok: false, error: 'invalid-json' });
    expect(parseW3cAnnotations('', 'k')).toEqual({ ok: false, error: 'empty' });
    expect(parseW3cAnnotations('{}', 'k')).toEqual({ ok: false, error: 'not-w3c' });
    expect(parseW3cAnnotations('x'.repeat(W3C_IMPORT_LIMITS.maxChars + 1), 'k')).toEqual({
      ok: false,
      error: 'too-large',
    });
  });

  it('skips invalid items, strips control characters, caps sizes and rejects hostile ids', () => {
    const good = {
      type: 'Annotation',
      id: 'urn:odv:annotation:' + encodeURIComponent('keep me'),
      created: 'not a date',
      body: [
        { type: 'TextualBody', value: 'n\u0000o\u0007te', purpose: 'commenting' },
        { type: 'TextualBody', value: 'color:nonsense', purpose: 'tagging' },
        { type: 'TextualBody', value: 'reaction:' + 'x'.repeat(40), purpose: 'tagging' },
      ],
      target: {
        selector: [
          { type: 'TextQuoteSelector', exact: 'A'.repeat(W3C_IMPORT_LIMITS.maxQuoteChars + 500) },
          { type: 'TextPositionSelector', start: -5, end: 1e12 },
        ],
      },
    };
    const doc = {
      '@context': W3C_ANNOTATION_CONTEXT,
      type: 'AnnotationCollection',
      items: [
        good,
        { type: 'Annotation', target: { selector: { type: 'TextQuoteSelector', exact: '   ' } } },
        { type: 'Annotation', target: 'https://example.org' },
        { type: 'Note' },
        'junk',
        null,
        { ...good },
      ],
    };
    const result = parseW3cAnnotations(JSON.stringify(doc), 'k');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.annotations).toHaveLength(1);
    expect(result.skipped).toBe(6);
    const [item] = result.annotations;
    expect(item!.id).toBe('keep me');
    expect(item!.note).toBe('note');
    expect(item!.color).toBe('amber');
    expect(item!.reaction).toBeUndefined();
    expect(item!.quote).toHaveLength(W3C_IMPORT_LIMITS.maxQuoteChars);
    expect(item!.startOffset).toBe(0);
    expect(item!.endOffset).toBe(item!.quote.length);
    expect(Number.isNaN(Date.parse(item!.createdAt))).toBe(false);
  });

  it('rejects collections over the item limit', () => {
    const many = Array.from({ length: W3C_IMPORT_LIMITS.maxItems + 1 }, () => ({ type: 'Annotation' }));
    const text = JSON.stringify({ '@context': W3C_ANNOTATION_CONTEXT, type: 'AnnotationCollection', items: many });
    expect(parseW3cAnnotations(text, 'k')).toEqual({ ok: false, error: 'too-many-items' });
  });

  it('formats Markdown blockquotes with notes, colour and page references', () => {
    const md = exportAnnotationsAsMarkdown(items, 'Fox\nStory', { pages: new Map([['ann-1', 2], ['ann-2', 2]]) });
    expect(md.startsWith('# Annotations — Fox Story\n')).toBe(true);
    expect(md).toContain('## Page 2');
    expect(md.match(/## Page 2/g)).toHaveLength(1);
    expect(md).toContain('> The quick brown fox 👍');
    expect(md).toContain('**Note:** Note one\n  second line');
    expect(md).toContain('_sage highlight · page 2 · 2026-01-02_');
    expect(md).toContain('> jumps over');
    expect(md.endsWith('\n')).toBe(true);
  });

  it('formats multi-line quotes and the empty case without pages', () => {
    const md = exportAnnotationsAsMarkdown([ann({ id: 'a', quote: 'line one\nline two' })], 'Doc');
    expect(md).toContain('> line one\n> line two');
    expect(md).not.toContain('## Page');
    expect(exportAnnotationsAsMarkdown([], 'Doc')).toBe('# Annotations — Doc\n\n_No annotations._\n');
  });
});
