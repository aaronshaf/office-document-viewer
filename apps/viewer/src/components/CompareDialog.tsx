import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import {
  diffFlowDocuments,
  exportDiffToHtmlReport,
  parseDocument,
  type DocumentDiff,
  type DiffBlock,
  type DiffTableRow,
  type DiffToken,
  type FlowDocumentIR,
} from '@office-document-viewer/core';
import { Trans, useTranslation } from 'react-i18next';
import styles from '../App.module.css';
import { preferredScrollBehavior } from '../lib/a11y';

export interface CompareDialogProps {
  readonly open: boolean;
  readonly baseDoc: FlowDocumentIR;
  readonly baseDocName: string;
  readonly onClose: () => void;
}

type CompareViewMode = 'unified' | 'split';

function safeExportBasename(title: string): string {
  const raw = title.trim().replace(/\.[a-z0-9]+$/i, '');
  const safe = raw.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === '' ? 'document' : safe;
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

function renderSideTokens(tokens: readonly DiffToken[], side: 'base' | 'revision'): ReactNode {
  const parts: ReactNode[] = [];
  tokens.forEach((token, index) => {
    if (side === 'base') {
      if (token.kind === 'ins') {
        return;
      }
      if (token.kind === 'del') {
        parts.push(
          <del key={index} className={styles.diffDel}>
            {token.text}
          </del>,
        );
        return;
      }
      parts.push(<span key={index}>{token.text}</span>);
      return;
    }
    if (token.kind === 'del') {
      return;
    }
    if (token.kind === 'ins') {
      parts.push(
        <ins key={index} className={styles.diffIns}>
          {token.text}
        </ins>,
      );
      return;
    }
    parts.push(<span key={index}>{token.text}</span>);
  });
  return parts.length === 0 ? <span className={styles.diffSplitEmpty}>—</span> : parts;
}

function tableCellContent(
  row: DiffTableRow,
  columnIndex: number,
  side: 'base' | 'revision',
): ReactNode {
  const base = row.baseCells?.[columnIndex] ?? '';
  const revision = row.revisionCells?.[columnIndex] ?? '';
  const value = side === 'base' ? base : revision;
  if (row.status === 'added') {
    return side === 'revision' ? <ins className={styles.diffIns}>{revision}</ins> : null;
  }
  if (row.status === 'removed') {
    return side === 'base' ? <del className={styles.diffDel}>{base}</del> : null;
  }
  if (base === revision || value === '') {
    return value;
  }
  if (row.status === 'modified') {
    return side === 'base' ? (
      <del className={styles.diffDel}>{base}</del>
    ) : (
      <ins className={styles.diffIns}>{revision}</ins>
    );
  }
  return value;
}

function DiffTableRowsView({
  rows,
  side,
}: {
  readonly rows: readonly DiffTableRow[];
  readonly side: 'base' | 'revision' | 'unified';
}): ReactNode {
  return (
    <table className={styles.diffTableCompact}>
      <tbody>
        {rows.map((row, rowIndex) => {
          const base = row.baseCells ?? [];
          const revision = row.revisionCells ?? [];
          const cols = Math.max(base.length, revision.length, 1);
          return (
            <tr key={rowIndex} data-diff-row-status={row.status}>
              {Array.from({ length: cols }, (_, columnIndex) => (
                <td key={columnIndex}>
                  {side === 'unified'
                    ? unifiedTableCell(row, columnIndex)
                    : tableCellContent(row, columnIndex, side)}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function unifiedTableCell(row: DiffTableRow, columnIndex: number): ReactNode {
  const base = row.baseCells?.[columnIndex] ?? '';
  const revision = row.revisionCells?.[columnIndex] ?? '';
  if (row.status === 'added') {
    return <ins className={styles.diffIns}>{revision}</ins>;
  }
  if (row.status === 'removed') {
    return <del className={styles.diffDel}>{base}</del>;
  }
  if (base === revision) {
    return revision || base;
  }
  return (
    <>
      <del className={styles.diffDel}>{base}</del>
      <ins className={styles.diffIns}>{revision}</ins>
    </>
  );
}

function DiffBlockView({
  block,
  changesOnly,
  blockIndex,
  activeChange,
}: {
  readonly block: DiffBlock;
  readonly changesOnly: boolean;
  readonly blockIndex: number;
  readonly activeChange: boolean;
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
    if (block.blockKind === 'table' && block.tableRows !== undefined && block.tableRows.length > 0) {
      return <DiffTableRowsView rows={block.tableRows} side="unified" />;
    }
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
  return createElement(
    tag,
    {
      className: `${classFor(block.kind)} ${activeChange ? (styles.diffBlockActive ?? '') : ''}`.trim(),
      'data-diff-kind': block.kind,
      'data-diff-block-index': blockIndex,
    },
    content,
  );
}

function SplitBlockRow({
  block,
  changesOnly,
  blockIndex,
  activeChange,
}: {
  readonly block: DiffBlock;
  readonly changesOnly: boolean;
  readonly blockIndex: number;
  readonly activeChange: boolean;
}): ReactNode {
  if (changesOnly && block.kind === 'unchanged') {
    return null;
  }
  const rowClass = `${styles.diffSplitRow ?? ''} ${activeChange ? (styles.diffBlockActive ?? '') : ''}`.trim();
  const baseCol = (() => {
    if (block.blockKind === 'table' && block.tableRows) {
      return <DiffTableRowsView rows={block.tableRows} side="base" />;
    }
    switch (block.kind) {
      case 'unchanged':
        return block.afterText ?? block.beforeText;
      case 'added':
        return <span className={styles.diffSplitEmpty}>—</span>;
      case 'removed':
        return <del className={styles.diffDel}>{block.beforeText}</del>;
      case 'modified':
        return block.tokens
          ? renderSideTokens(block.tokens, 'base')
          : <del className={styles.diffDel}>{block.beforeText}</del>;
      default:
        return null;
    }
  })();
  const revisionCol = (() => {
    if (block.blockKind === 'table' && block.tableRows) {
      return <DiffTableRowsView rows={block.tableRows} side="revision" />;
    }
    switch (block.kind) {
      case 'unchanged':
        return block.afterText ?? block.beforeText;
      case 'added':
        return <ins className={styles.diffIns}>{block.afterText}</ins>;
      case 'removed':
        return <span className={styles.diffSplitEmpty}>—</span>;
      case 'modified':
        return block.tokens
          ? renderSideTokens(block.tokens, 'revision')
          : <ins className={styles.diffIns}>{block.afterText}</ins>;
      default:
        return null;
    }
  })();
  return (
    <div className={rowClass} data-diff-block-index={blockIndex} data-diff-kind={block.kind}>
      <div className={styles.diffSplitCol}>{baseCol}</div>
      <div className={styles.diffSplitCol}>{revisionCol}</div>
    </div>
  );
}

export function CompareDialog({ open, baseDoc, baseDocName, onClose }: CompareDialogProps) {
  const { t, i18n } = useTranslation();
  const formatCount = (value: number) => value.toLocaleString(i18n.language);
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const diffBodyRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [diff, setDiff] = useState<DocumentDiff | null>(null);
  const [revisionName, setRevisionName] = useState<string | null>(null);
  const [changesOnly, setChangesOnly] = useState(false);
  const [viewMode, setViewMode] = useState<CompareViewMode>('unified');
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);

  const changeBlockIndices = useMemo(() => {
    if (diff === null) {
      return [];
    }
    return diff.blocks
      .map((block, index) => ({ block, index }))
      .filter(({ block }) => block.kind !== 'unchanged')
      .map(({ index }) => index);
  }, [diff]);

  const resetRevision = useCallback(() => {
    setCompareError(null);
    setDiff(null);
    setRevisionName(null);
    setChangesOnly(false);
    setViewMode('unified');
    setActiveChangeIndex(0);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (diff !== null) {
      setActiveChangeIndex(0);
    }
  }, [diff, changesOnly, viewMode]);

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

  const scrollToChange = useCallback(
    (pointer: number) => {
      const blockIndex = changeBlockIndices[pointer];
      if (blockIndex === undefined) {
        return;
      }
      const host = diffBodyRef.current;
      const target = host?.querySelector<HTMLElement>(
        `[data-diff-block-index="${blockIndex}"]`,
      );
      target?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
    },
    [changeBlockIndices],
  );

  useEffect(() => {
    if (!open || diff === null || changeBlockIndices.length === 0) {
      return undefined;
    }
    scrollToChange(activeChangeIndex);
  }, [open, diff, activeChangeIndex, changeBlockIndices.length, scrollToChange]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || changeBlockIndices.length === 0) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'n') {
        event.preventDefault();
        setActiveChangeIndex((current) => (current + 1) % changeBlockIndices.length);
      } else if (key === 'p') {
        event.preventDefault();
        setActiveChangeIndex(
          (current) => (current - 1 + changeBlockIndices.length) % changeBlockIndices.length,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, changeBlockIndices.length]);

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
      setRevisionName(null);
      if (file === undefined || file === null) {
        return;
      }
      setRevisionName(file.name);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const parsed = parseDocument(bytes);
        if (parsed.kind !== 'flow') {
          setCompareError(t('compare.errorNotFlow'));
          return;
        }
        setDiff(diffFlowDocuments(baseDoc, parsed));
      } catch {
        setCompareError(t('compare.errorRead'));
      }
    },
    [baseDoc, t],
  );

  const exportRedlineHtml = useCallback(() => {
    if (diff === null) {
      return;
    }
    const revisionTitle = revisionName ?? t('compare.revisionDefault');
    const html = exportDiffToHtmlReport(diff, {
      baseTitle: baseDocName,
      revisionTitle,
    });
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeExportBasename(baseDocName)}-vs-${safeExportBasename(revisionTitle)}-redline.html`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [baseDocName, diff, revisionName, t]);

  const stats = diff?.stats;
  const changeCount = changeBlockIndices.length;
  const activeBlockIndex = changeBlockIndices[activeChangeIndex];

  return (
    <dialog
      ref={dialogRef}
      className={styles.compareDialog}
      aria-labelledby={titleId}
      data-testid="compare-dialog"
      onClick={handleDialogClick}
      onCancel={handleCancel}
    >
      <div className={styles.compareDialogInner ?? ''}>
        <header className={styles.compareDialogHeader}>
          <h2 id={titleId} className={styles.compareDialogTitle}>
            {t('compare.title')}
          </h2>
          <button type="button" className={styles.button} aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </header>

        <p className={styles.compareAgainst}>
          <Trans
            i18nKey="compare.against"
            values={{ name: baseDocName }}
            components={{ strong: <strong /> }}
          />
        </p>

        <label className={styles.compareFileLabel} htmlFor="compare-revision-input">
          {t('compare.revisionFile')}
        </label>
        <input
          ref={fileInputRef}
          id="compare-revision-input"
          type="file"
          accept=".docx,.odt"
          aria-label={t('compare.chooseRevisionAria')}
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
              <span>{t('compare.addedWords', { n: formatCount(stats.addedWords) })}</span>
              <span>{t('compare.removedWords', { n: formatCount(stats.removedWords) })}</span>
              <span>{t('compare.modified', { n: formatCount(stats.modifiedParagraphs) })}</span>
              <span>{t('compare.added', { n: formatCount(stats.addedParagraphs) })}</span>
              <span>{t('compare.removed', { n: formatCount(stats.removedParagraphs) })}</span>
              <div className={styles.segmentedControl} role="group" aria-label={t('compare.viewGroup')}>
                <button
                  type="button"
                  className={styles.button}
                  data-testid="compare-view-unified"
                  aria-pressed={viewMode === 'unified'}
                  onClick={() => setViewMode('unified')}
                >
                  {t('compare.unified')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  data-testid="compare-view-split"
                  aria-pressed={viewMode === 'split'}
                  onClick={() => setViewMode('split')}
                >
                  {t('compare.split')}
                </button>
              </div>
              <button
                type="button"
                className={styles.button}
                aria-pressed={changesOnly}
                onClick={() => setChangesOnly((on) => !on)}
              >
                {t('compare.changesOnly')}
              </button>
              {changeCount > 0 && (
                <div className={styles.diffChangeNav} data-testid="compare-change-nav">
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={t('compare.previousChangeAria')}
                    onClick={() =>
                      setActiveChangeIndex(
                        (current) => (current - 1 + changeCount) % changeCount,
                      )
                    }
                  >
                    {t('compare.previous')}
                  </button>
                  <span className={styles.diffChangeCounter} aria-live="polite">
                    {t('compare.changeCounter', { current: activeChangeIndex + 1, total: changeCount })}
                  </span>
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={t('compare.nextChangeAria')}
                    data-testid="compare-next-change"
                    onClick={() => setActiveChangeIndex((current) => (current + 1) % changeCount)}
                  >
                    {t('compare.next')}
                  </button>
                </div>
              )}
              <button
                type="button"
                className={styles.button}
                data-testid="compare-export-html"
                onClick={exportRedlineHtml}
              >
                {t('compare.exportRedline')}
              </button>
            </div>

            <div ref={diffBodyRef} className={styles.diffBody}>
              {viewMode === 'unified' ? (
                diff.blocks.map((block, index) => (
                  <DiffBlockView
                    key={index}
                    block={block}
                    changesOnly={changesOnly}
                    blockIndex={index}
                    activeChange={index === activeBlockIndex}
                  />
                ))
              ) : (
                <div className={styles.diffSplitPane} data-testid="compare-split-pane">
                  <div className={styles.diffSplitHeaders}>
                    <span>{t('compare.base')}</span>
                    <span>{t('compare.revision')}</span>
                  </div>
                  {diff.blocks.map((block, index) => (
                    <SplitBlockRow
                      key={index}
                      block={block}
                      changesOnly={changesOnly}
                      blockIndex={index}
                      activeChange={index === activeBlockIndex}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        <footer className={styles.compareDialogFooter}>
          <button type="button" className={styles.button} onClick={onClose}>
            {t('common.close')}
          </button>
        </footer>
      </div>
    </dialog>
  );
}