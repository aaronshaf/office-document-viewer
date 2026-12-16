import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { saveFilledPdf, type OfficeDocumentIR } from '@office-document-viewer/core';
import type { RenderMode, RenderOptions } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import { downloadBlobFile, downloadTextFile, exportFileBasename, annotationFileBase } from '../lib/browserIO';
import { getRawPdfBytes } from '../lib/load';
import {
  attachInteractivePdfForms,
  clearPdfFormValues,
  exportPdfFormValuesJson,
  hasFillablePdfFields,
  loadPdfFormValues,
  savePdfFormValues,
  type PdfFormValues,
} from '../lib/pdfForms';
import { EMPTY_PDF_FORM_VALUES } from '../components/viewer/viewerHelpers';

export interface UsePdfFormStateOptions {
  readonly doc: OfficeDocumentIR;
  readonly docKey: string;
  readonly title: string;
  readonly mode: RenderMode;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly highContrast: boolean;
  readonly renderTheme: NonNullable<RenderOptions['theme']>;
  readonly dyslexiaMode: boolean;
  readonly formResetTick: number;
  readonly bumpFormResetTick: () => void;
  readonly announceViewer: (message: string) => void;
}

export function usePdfFormState({
  doc,
  docKey,
  title,
  mode,
  stageRef,
  highContrast,
  renderTheme,
  dyslexiaMode,
  formResetTick,
  bumpFormResetTick,
  announceViewer,
}: UsePdfFormStateOptions) {
  const { t } = useTranslation();
  const [pdfFormState, setPdfFormState] = useState<{
    readonly key: string;
    readonly values: PdfFormValues;
  }>(() => ({ key: docKey, values: doc.kind === 'pdf' ? loadPdfFormValues(docKey) : {} }));

  // Values always belong to the current document fingerprint; a stale state from the previous document is ignored.
  const pdfFormValues: PdfFormValues =
    pdfFormState.key === docKey ? pdfFormState.values : EMPTY_PDF_FORM_VALUES;
  const pdfFormValuesRef = useRef<PdfFormValues>(pdfFormValues);
  pdfFormValuesRef.current = pdfFormValues;

  const setPdfFormValues = useCallback(
    (next: PdfFormValues): void => {
      setPdfFormState({ key: docKey, values: next });
      savePdfFormValues(docKey, next);
    },
    [docKey],
  );

  const [xfaNoticeState, setXfaNoticeState] = useState<string | null>(null);
  // Dismissal is per document: a different fingerprint shows the notice again.
  const xfaNoticeDismissed = xfaNoticeState === docKey;
  const setXfaNoticeDismissed = useCallback(
    (dismissed: boolean) => setXfaNoticeState(dismissed ? docKey : null),
    [docKey],
  );

  // Restore the session-persisted form values that belong to the current PDF fingerprint.
  useEffect(() => {
    setPdfFormState((previous) =>
      previous.key === docKey
        ? previous
        : { key: docKey, values: doc.kind === 'pdf' ? loadPdfFormValues(docKey) : {} },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  // Keep PDF form edits synchronized with Viewer state and restore them across re-mounts (Reader ↔ Pages,
  // theme / display changes) and lazily hydrated pages. Radio groups stay exclusive in the stored values.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || doc.kind !== 'pdf' || mode === 'reflow') {
      return undefined;
    }
    return attachInteractivePdfForms(stage, doc, pdfFormValuesRef.current, setPdfFormValues);
  }, [doc, mode, highContrast, renderTheme, dyslexiaMode, formResetTick, setPdfFormValues, stageRef]);

  const rawPdfBytes = doc.kind === 'pdf' ? getRawPdfBytes(doc) : undefined;
  const hasEditablePdfForms = useMemo(() => {
    if (doc.kind !== 'pdf' || rawPdfBytes === undefined || doc.encryption !== undefined) {
      return false;
    }
    return doc.pages.some((p) =>
      p.annotations.some(
        (a) =>
          a.kind === 'widget' &&
          a.readOnly !== true &&
          a.lockedBySignature !== true &&
          a.hidden !== true &&
          a.noView !== true &&
          (a.fieldType === 'text' ||
            a.fieldType === 'checkbox' ||
            a.fieldType === 'radio' ||
            a.fieldType === 'choice'),
      ),
    );
  }, [doc, rawPdfBytes]);

  const hasFillablePdf = useMemo(() => doc.kind === 'pdf' && hasFillablePdfFields(doc), [doc]);

  const downloadFilledPdf = useCallback((): void => {
    if (rawPdfBytes === undefined) {
      return;
    }
    const savedBytes = saveFilledPdf(rawPdfBytes, new Map(Object.entries(pdfFormValuesRef.current)));
    const buffer = savedBytes.buffer.slice(
      savedBytes.byteOffset,
      savedBytes.byteOffset + savedBytes.byteLength,
    ) as ArrayBuffer;
    downloadBlobFile(
      `${exportFileBasename(title)}-filled.pdf`,
      new Blob([buffer], { type: 'application/pdf' }),
    );
    announceViewer(t('viewer.announce.savedFilledPdf'));
  }, [announceViewer, rawPdfBytes, t, title]);

  const resetPdfForm = useCallback((): void => {
    setPdfFormValues({});
    clearPdfFormValues(docKey);
    bumpFormResetTick();
    announceViewer(t('viewer.announce.formReset'));
  }, [announceViewer, bumpFormResetTick, docKey, setPdfFormValues, t]);

  const exportPdfFormData = useCallback((): void => {
    if (doc.kind !== 'pdf') {
      return;
    }
    downloadTextFile(
      `${annotationFileBase(title)}-form-data.json`,
      exportPdfFormValuesJson(doc, pdfFormValuesRef.current),
      'application/json',
    );
    announceViewer(t('viewer.announce.exportedFormData'));
  }, [announceViewer, doc, t, title]);

  return {
    pdfFormValues,
    formResetTick,
    xfaNoticeDismissed,
    setXfaNoticeDismissed,
    hasEditablePdfForms,
    hasFillablePdf,
    downloadFilledPdf,
    resetPdfForm,
    exportPdfFormData,
  };
}
