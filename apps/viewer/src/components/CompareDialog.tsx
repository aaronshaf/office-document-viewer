import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import {
  diffFlowDocuments,
  parseDocument,
  type DocumentDiff,
  type DiffBlock,
  type FlowDocumentIR,
} from '@office-document-viewer/core';
import styles from '../App.module.css';

export interface CompareDialogProps {
  readonly open: boolean;
  readonly baseDoc: FlowDocumentIR;
  readonly baseDocName: string;
  readonly onClose: () => void;
}

function renderDiffTokens(block: DiffBlock): ReactNode {
  if (block.tokens === undefined || block.tokens.length === 0) {
    return block.afterText ?? block.beforeText ?? '';
  }
  return block.tokens.map((token, index) => {
    if (token.kind === 'same') {
      return <span key={index}>{token.text}</span>;
    }
    if (token.kind === 'del') {
      return (
        <del key={index} className={styles.diffDel}>
          {token.text}
        </del>
      );
    }
    return (
      <ins key={index} className={styles.diffIns}>
        {token.text}
      </ins>
    );
  });
}

function DiffBlockView({
  block,
  changesOnly,
}: {
  readonly block: DiffBlock;
  readonly changesOnly: boolean;
}): ReactNode {
  if (changesOnly && block.kind === 'unchanged') {
    return null;
  }
  const tag =
    block.headingLevel !== undefined &&
    block.headingLevel >= 1 &&
    block.headingLevel <= 6
      ? (`h${block.headingLevel}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6')
      : 'p';
  const classFor = (kind: DiffBlock['kind']): string => {
    switch (kind) {
      case 'unchanged':
        return styles.diffBlockUnchanged ?? '';
      case 'added':
        return styles.diffBlockAdded ?? '';
      case 'removed':
        return styles.diffBlockRemoved ?? '';
      case 'modified':
        return styles.diffBlockModified ?? '';
    }
  };
  const content = (() => {
    switch (block.kind) {
      case 'unchanged':
        return block.afterText ?? block.beforeText;
      case 'added':
        return <ins className={styles.diffIns}>{block.afterText}</ins>;
      case 'removed':
        return <del className={styles.diffDel}>{block.beforeText}</del>;
      case 'modified':
        return renderDiffTokens(block);
      default:
        return null;
    }
  })();
  return createElement(tag, { className: classFor(block.kind), 'data-diff-kind': block.kind }, content);
}

export function CompareDialog({ open, baseDoc, baseDocName, onClose }: CompareDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [diff, setDiff] = useState<DocumentDiff | null>(null);
  const [changesOnly, setChangesOnly] = useState(false);

  const resetRevision = useCallback(() => {
    setCompareError(null);
    setDiff(null);
    setChangesOnly(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return undefined;
    }

    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }

    return () => {
      if (dialog.open) {
        dialog.close();
      }
      resetRevision();
      const previouslyFocused = previouslyFocusedRef.current;
      requestAnimationFrame(() => {
        if (previouslyFocused?.isConnected) {
          previouslyFocused.focus();
        }
      });
    };
  }, [open, resetRevision]);

  const handleDialogClick = useCallback(
    (event: MouseEvent<HTMLDialogElement>) => {
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      if (event.target === dialog) {
        onClose();
        return;
      }
      const rect = dialog.getBoundingClientRect();
      const { clientX, clientY } = event;
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        onClose();
      }
    },
    [onClose],
  );

  const handleCancel = useCallback(
    (event: SyntheticEvent<HTMLDialogElement>) => {
      event.preventDefault();
      onClose();
    },
    [onClose],
  );

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.item(0);
      setCompareError(null);
      setDiff(null);
      if (file === undefined || file === null) {
        return;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const parsed = parseDocument(bytes);
        if (parsed.kind !== 'flow') {
          setCompareError(
            'Only flowing manuscripts (.docx / .odt) can be compared. Presentations are not supported.',
          );
          return;
        }
        setDiff(diffFlowDocuments(baseDoc, parsed));
      } catch {
        setCompareError('Could not read that file. Choose a valid .docx or .odt manuscript.');
      }
    },
    [baseDoc],
  );

  const stats = diff?.stats;

  return (
    <dialog
      ref={dialogRef}
      className={styles.compareDialog}
      aria-labelledby={titleId}
      aria-label="Compare documents"
      data-testid="compare-dialog"
      onClick={handleDialogClick}
      onCancel={handleCancel}
    >
      <div className={styles.compareDialogInner ?? ''}>
        <header className={styles.compareDialogHeader}>
          <h2 id={titleId} className={styles.compareDialogTitle}>
            Compare manuscripts
          </h2>
          <button type="button" className={styles.button} aria-label="Close" onClick={onClose}>
            ×
          </button>
        </header>

        <p className={styles.compareAgainst}>
          Comparing against: <strong>{baseDocName}</strong>
        </p>

        <label className={styles.compareFileLabel} htmlFor="compare-revision-input">
          Revision file
        </label>
        <input
          ref={fileInputRef}
          id="compare-revision-input"
          type="file"
          accept=".docx,.odt"
          aria-label="Choose revision file to compare"
          className={styles.compareFileInput}
          onChange={(event) => {
            void handleFileChange(event);
          }}
        />

        {compareError !== null && (
          <div role="alert" className={styles.alert}>
            {compareError}
          </div>
        )}

        {stats !== undefined && diff !== null && (
          <>
            <div className={styles.diffTelemetry} data-testid="diff-telemetry">
              <span>+{stats.addedWords.toLocaleString()} words</span>
              <span>−{stats.removedWords.toLocaleString()} words</span>
              <span>{stats.modifiedParagraphs.toLocaleString()} modified</span>
              <span>{stats.addedParagraphs.toLocaleString()} added</span>
              <span>{stats.removedParagraphs.toLocaleString()} removed</span>
              <button
                type="button"
                className={styles.button}
                aria-pressed={changesOnly}
                onClick={() => setChangesOnly((on) => !on)}
              >
                Changes only
              </button>
            </div>

            <div className={styles.diffBody}>
              {diff.blocks.map((block, index) => (
                <DiffBlockView key={index} block={block} changesOnly={changesOnly} />
              ))}
            </div>
          </>
        )}

        <footer className={styles.compareDialogFooter}>
          <button type="button" className={styles.button} onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}