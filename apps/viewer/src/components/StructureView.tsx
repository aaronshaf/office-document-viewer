import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import type { TFunction } from 'i18next';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import {
  buildStructureTree,
  filterStructureTree,
  isJumpable,
  type StructureCategory,
  type StructureNode,
  type StructureTreeSummary,
} from '../lib/structureTree';
import {
  buildAccessibilityAuditReport,
  formatAccessibilityAuditJson,
  formatAccessibilityAuditMarkdown,
} from '../lib/auditExport';
import {
  READ_ALOUD_RATES,
  buildReadingQueue,
  createReadAloudController,
  isSpeechSynthesisSupported,
  type ReadAloudController,
  type ReadAloudLabels,
  type ReadAloudStatus,
  type ReadingItem,
  type ReadAloudState,
} from '../lib/readAloud';
import styles from './StructureView.module.css';

/** Where an activated node should land: Pages (fixed layout), Reader (reflow) or the current stage mode. */
export type StructureJumpTarget = 'pages' | 'reader';

export interface StructureJumpOptions {
  readonly target?: StructureJumpTarget;
  /** Move keyboard focus to the element (Enter / buttons). Pointer clicks in Split View only scroll + highlight. */
  readonly focus?: boolean;
}

/** Shared by the Structure view and the Viewer (Reader-mode strip / shortcut). */
export interface ReadAloudApi {
  readonly supported: boolean;
  readonly state: ReadAloudState;
  readonly rate: number;
  readonly current: ReadingItem | null;
  readonly status: ReadAloudStatus | null;
  play(startNodeId?: string): void;
  toggle(startNodeId?: string): void;
  pause(): void;
  resume(): void;
  stop(): void;
  nextHeading(): void;
  prevHeading(): void;
  setRate(rate: number): void;
}

export interface StructureViewProps {
  readonly doc: OfficeDocumentIR;
  readonly title?: string;
  readonly onJumpToTarget?: (node: StructureNode, options?: StructureJumpOptions) => void;
  /** `split` = side pane next to the live document (clicks jump immediately without leaving Structure). */
  readonly variant?: 'full' | 'split';
  /** Shows the Split view toggle when provided. */
  readonly onToggleSplit?: () => void;
  /** False below the 960px breakpoint: the toggle is disabled with an explanation. */
  readonly splitAvailable?: boolean;
  readonly readAloud?: ReadAloudApi;
}

const summaryCache = new WeakMap<OfficeDocumentIR, { readonly title: string | undefined; readonly summary: StructureTreeSummary }>();

/** Builds (and memoises per document) the Structure tree, shared by the view, Read Aloud and the audit. */
export function getStructureSummary(doc: OfficeDocumentIR, title?: string): StructureTreeSummary {
  const cached = summaryCache.get(doc);
  if (cached !== undefined && cached.title === title) return cached.summary;
  const summary = buildStructureTree(doc, title);
  summaryCache.set(doc, { title, summary });
  return summary;
}

function readAloudLabels(t: TFunction): ReadAloudLabels {
  return {
    heading: t('structure.spokenHeading', 'Heading level'),
    table: t('structure.spokenTable', 'Table'),
    tableSummary: (rows, cols) =>
      t('structure.readAloud.tableSummary', '{{rows}} rows, {{cols}} columns', { rows, cols }),
    figure: t('structure.spokenFigure', 'Figure'),
    figureNoAlt: t('structure.readAloud.figureNoAlt', 'Figure without description'),
    math: t('structure.spokenMath', 'Equation'),
    footnote: t('structure.spokenFootnote', 'Footnote'),
    form: t('structure.spokenForm', 'Form field'),
  };
}

/**
 * Owns the Read Aloud controller for a document. Lazy: the reading queue is only built on the first `play`.
 * `onItemChange` fires for every spoken item (and with `null` when speech stops) so the host can highlight
 * the matching element in Reader / Pages.
 */
export function useReadAloud(
  doc: OfficeDocumentIR,
  title: string | undefined,
  onItemChange?: (item: ReadingItem | null) => void,
): ReadAloudApi {
  const { t, i18n } = useTranslation();
  const supported = isSpeechSynthesisSupported();
  const [state, setState] = useState<ReadAloudState>(supported ? 'idle' : 'unsupported');
  const [rate, setRateState] = useState(1);
  const [current, setCurrent] = useState<ReadingItem | null>(null);
  const [status, setStatus] = useState<ReadAloudStatus | null>(null);
  const controllerRef = useRef<ReadAloudController | null>(null);
  const rateRef = useRef(1);
  const onItemRef = useRef(onItemChange);
  onItemRef.current = onItemChange;
  const tRef = useRef(t);
  tRef.current = t;
  const langRef = useRef(i18n.language);
  langRef.current = i18n.language;

  // A new document invalidates the queue and any speech in flight.
  useEffect(() => {
    return () => {
      controllerRef.current?.destroy();
      controllerRef.current = null;
      setCurrent(null);
      setState(isSpeechSynthesisSupported() ? 'idle' : 'unsupported');
      onItemRef.current?.(null);
    };
  }, [doc]);

  // Speech must never outlive the page.
  useEffect(() => {
    const stop = (): void => controllerRef.current?.destroy();
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, []);

  const ensure = useCallback(
    (): ReadAloudController => {
      let controller = controllerRef.current;
      if (controller === null) {
        const queue = buildReadingQueue(
          getStructureSummary(doc, title),
          undefined,
          readAloudLabels(tRef.current),
        );
        const speechLang = (doc.metadata.language ?? '').trim() || langRef.current;
        controller = createReadAloudController({
          queue,
          rate: rateRef.current,
          lang: speechLang,
          onItemChange: (item) => {
            setCurrent(item);
            onItemRef.current?.(item);
          },
          onStateChange: setState,
          onStatus: setStatus,
        });
        controllerRef.current = controller;
      }
      return controller;
    },
    [doc, title],
  );

  return useMemo<ReadAloudApi>(() => {
    const api: ReadAloudApi = {
      supported,
      state,
      rate,
      current,
      status,
      play(startNodeId) {
        setStatus(null);
        const controller = ensure();
        if (startNodeId !== undefined) {
          const queue = controller.getQueue();
          // Start at the node, or the first speakable item after it in document order.
          const direct = queue.find((q) => q.nodeId === startNodeId);
          if (direct !== undefined) {
            controller.play(direct.index);
            return;
          }
          const tail = buildReadingQueue(getStructureSummary(doc, title), startNodeId, readAloudLabels(tRef.current));
          const first = tail[0];
          const at = first === undefined ? -1 : queue.findIndex((q) => q.nodeId === first.nodeId);
          controller.play(at >= 0 ? at : undefined);
          return;
        }
        controller.play();
      },
      toggle(startNodeId) {
        const controller = controllerRef.current;
        if (controller !== null && controller.getState() === 'playing') {
          controller.pause();
          return;
        }
        if (controller !== null && controller.getState() === 'paused') {
          controller.resume();
          return;
        }
        api.play(startNodeId);
      },
      pause: () => controllerRef.current?.pause(),
      resume: () => controllerRef.current?.resume(),
      stop: () => controllerRef.current?.stop(),
      nextHeading: () => {
        ensure().nextHeading();
      },
      prevHeading: () => {
        ensure().prevHeading();
      },
      setRate(next) {
        const applied = controllerRef.current?.setRate(next) ?? Math.min(2, Math.max(0.75, next));
        rateRef.current = applied;
        setRateState(applied);
      },
    };
    return api;
  }, [supported, state, rate, current, status, ensure, doc, title]);
}

function downloadText(filename: string, mime: string, text: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

function safeFileStem(title: string): string {
  const stem = title.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
  return stem === '' ? 'document' : stem.slice(0, 80);
}

/** Path of node ids from the root to `id` (inclusive), or `[]` when absent. */
function pathTo(root: StructureNode, id: string): string[] {
  const walk = (node: StructureNode, trail: string[]): string[] | null => {
    const next = [...trail, node.id];
    if (node.id === id) return next;
    for (const c of node.children) {
      const found = walk(c, next);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(root, []) ?? [];
}

const FILTER_PILLS: readonly { readonly cat: StructureCategory; readonly labelKey: string; readonly fallback: string }[] =
  [
    { cat: 'all', labelKey: 'structure.filterAll', fallback: 'All' },
    { cat: 'heading', labelKey: 'structure.filterHeadings', fallback: 'Headings' },
    { cat: 'table', labelKey: 'structure.filterTables', fallback: 'Tables' },
    { cat: 'figure', labelKey: 'structure.filterFigures', fallback: 'Figures' },
    { cat: 'footnote', labelKey: 'structure.filterFootnotes', fallback: 'Footnotes' },
    { cat: 'math', labelKey: 'structure.filterMath', fallback: 'Math' },
    { cat: 'link', labelKey: 'structure.filterLinks', fallback: 'Links' },
    { cat: 'form', labelKey: 'structure.filterForms', fallback: 'Forms' },
  ];

interface FlatRow {
  readonly node: StructureNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
}

function sourceLabel(summary: StructureTreeSummary, t: TFunction): string {
  switch (summary.source) {
    case 'native-office':
      return t('structure.sourceNative', 'Native semantic structure');
    case 'tagged-pdf':
      return t('structure.sourceTaggedPdf', 'Tagged PDF');
    case 'inferred-pdf-a11y':
      return t('structure.sourceInferredPdf', 'Inferred via pdf-a11y');
  }
}

function spokenLabel(node: StructureNode, t: TFunction): string {
  const page =
    node.pageNumber !== undefined
      ? t('structure.spokenPage', ' — page {{n}}', { n: node.pageNumber })
      : '';
  if (node.category === 'heading' && node.level !== undefined) {
    return `${t('structure.spokenHeading', 'Heading level')} ${node.level}: ${node.name}${page}`;
  }
  if (node.category === 'table') {
    return `${t('structure.spokenTable', 'Table')}: ${node.name}${page}`;
  }
  if (node.category === 'figure') {
    return `${t('structure.spokenFigure', 'Figure')}: ${node.name}${page}`;
  }
  if (node.category === 'math') {
    return `${t('structure.spokenMath', 'Equation')}: ${node.name}${page}`;
  }
  if (node.category === 'link') {
    return `${t('structure.spokenLink', 'Link')}: ${node.name}${page}`;
  }
  if (node.category === 'form') {
    return `${t('structure.spokenForm', 'Form field')}: ${node.name}${page}`;
  }
  if (node.category === 'footnote') {
    return `${t('structure.spokenFootnote', 'Footnote')}: ${node.name}${page}`;
  }
  return `${node.badge}: ${node.name}${page}`;
}

function flattenVisible(root: StructureNode, expanded: ReadonlySet<string>): FlatRow[] {
  const out: FlatRow[] = [];
  const walk = (node: StructureNode, depth: number): void => {
    const hasChildren = node.children.length > 0;
    const isExpanded = !hasChildren || expanded.has(node.id);
    out.push({ node, depth, hasChildren, expanded: isExpanded });
    if (hasChildren && isExpanded) {
      for (const child of node.children) walk(child, depth + 1);
    }
  };
  walk(root, 1);
  return out;
}

function collectExpandableIds(root: StructureNode): string[] {
  const ids: string[] = [];
  const walk = (n: StructureNode): void => {
    if (n.children.length > 0) {
      ids.push(n.id);
      for (const c of n.children) walk(c);
    }
  };
  walk(root);
  return ids;
}

export function StructureView({
  doc,
  title,
  onJumpToTarget,
  variant = 'full',
  onToggleSplit,
  splitAvailable = true,
  readAloud,
}: StructureViewProps) {
  const { t } = useTranslation();
  const summary = useMemo(() => getStructureSummary(doc, title), [doc, title]);
  const isSplit = variant === 'split';
  const isPresentation = doc.kind === 'presentation';
  const [auditStatus, setAuditStatus] = useState('');
  const [category, setCategory] = useState<StructureCategory>('all');
  const [query, setQuery] = useState('');
  const filteredRoot = useMemo(
    () => filterStructureTree(summary.root, category, query),
    [summary.root, category, query],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(collectExpandableIds(filteredRoot).slice(0, 3)),
  );
  const [selectedId, setSelectedId] = useState<string | null>(summary.root.id);
  const treeRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const ids = collectExpandableIds(filteredRoot);
    setExpanded(new Set(ids.slice(0, 3)));
    setSelectedId(filteredRoot.id);
  }, [filteredRoot.id, category, query]);

  const rows = useMemo(() => flattenVisible(filteredRoot, expanded), [filteredRoot, expanded]);
  const selectedNode = rows.find((r) => r.node.id === selectedId)?.node ?? filteredRoot;
  const spokenNodeId = readAloud?.current?.nodeId ?? null;

  // Follow the spoken node: expand its ancestors, select it and keep it in view (no focus change, so the
  // screen reader is not interrupted mid-sentence).
  useEffect(() => {
    if (spokenNodeId === null) return;
    const trail = pathTo(filteredRoot, spokenNodeId);
    if (trail.length === 0) return;
    setExpanded((prev) => {
      const missing = trail.slice(0, -1).filter((id) => !prev.has(id));
      if (missing.length === 0) return prev;
      const next = new Set(prev);
      for (const id of missing) next.add(id);
      return next;
    });
    setSelectedId(spokenNodeId);
  }, [spokenNodeId, filteredRoot]);

  useEffect(() => {
    if (spokenNodeId === null) return;
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(spokenNodeId)}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [spokenNodeId, expanded]);

  const jump = useCallback(
    (node: StructureNode, options?: StructureJumpOptions) => {
      if (onJumpToTarget && isJumpable(node)) onJumpToTarget(node, options);
    },
    [onJumpToTarget],
  );

  const exportAudit = useCallback(
    (kind: 'json' | 'markdown' | 'copy') => {
      const report = buildAccessibilityAuditReport(doc, title ?? summary.root.name, summary);
      const stem = safeFileStem(title ?? summary.root.name);
      if (kind === 'json') {
        const ok = downloadText(`${stem}-accessibility-audit.json`, 'application/json', formatAccessibilityAuditJson(report));
        setAuditStatus(ok ? t('structure.auditDownloadedJson', 'Audit report downloaded (JSON).') : t('structure.auditFailed', 'The audit report could not be exported.'));
        return;
      }
      const markdown = formatAccessibilityAuditMarkdown(report);
      if (kind === 'markdown') {
        const ok = downloadText(`${stem}-accessibility-audit.md`, 'text/markdown', markdown);
        setAuditStatus(ok ? t('structure.auditDownloadedMarkdown', 'Audit report downloaded (Markdown).') : t('structure.auditFailed', 'The audit report could not be exported.'));
        return;
      }
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (clipboard === undefined) {
        setAuditStatus(t('structure.auditFailed', 'The audit report could not be exported.'));
        return;
      }
      clipboard.writeText(markdown).then(
        () => setAuditStatus(t('structure.auditCopied', 'Audit report (Markdown) copied to the clipboard.')),
        () => setAuditStatus(t('structure.auditFailed', 'The audit report could not be exported.')),
      );
    },
    [doc, title, summary, t],
  );

  const toggleExpand = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const focusRow = useCallback((id: string) => {
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`);
    el?.focus();
  }, []);

  const moveSelection = useCallback(
    (delta: number) => {
      if (rows.length === 0) return;
      const idx = Math.max(0, rows.findIndex((r) => r.node.id === selectedId));
      const next = Math.min(rows.length - 1, Math.max(0, idx + delta));
      const id = rows[next]!.node.id;
      setSelectedId(id);
      focusRow(id);
    },
    [rows, selectedId, focusRow],
  );

  const onTreeKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const currentIdx = rows.findIndex((r) => r.node.id === selectedId);
      const current = rows[currentIdx];
      if (current === undefined) return;

      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          moveSelection(1);
          break;
        case 'ArrowUp':
          event.preventDefault();
          moveSelection(-1);
          break;
        case 'Home':
          event.preventDefault();
          if (rows[0]) {
            setSelectedId(rows[0].node.id);
            focusRow(rows[0].node.id);
          }
          break;
        case 'End':
          event.preventDefault();
          if (rows[rows.length - 1]) {
            const id = rows[rows.length - 1]!.node.id;
            setSelectedId(id);
            focusRow(id);
          }
          break;
        case 'ArrowRight':
          if (current.hasChildren) {
            event.preventDefault();
            if (!expanded.has(current.node.id)) toggleExpand(current.node.id);
          }
          break;
        case 'ArrowLeft':
          if (current.hasChildren && expanded.has(current.node.id)) {
            event.preventDefault();
            toggleExpand(current.node.id);
          }
          break;
        case 'Enter':
          if (onJumpToTarget && isJumpable(current.node)) {
            event.preventDefault();
            onJumpToTarget(current.node, { focus: true });
          }
          break;
        default:
          break;
      }
    },
    [rows, selectedId, expanded, moveSelection, toggleExpand, onJumpToTarget, focusRow],
  );

  const hasIssues =
    summary.headingsWithSkips > 0 ||
    summary.figuresMissingAlt > 0 ||
    summary.issues.some((i) => i.kind === 'empty-heading');

  const figureAltLabel = `${summary.figuresWithAlt}/${summary.figuresWithAlt + summary.figuresMissingAlt}`;

  return (
    <div className={styles.root} data-variant={variant}>
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <h2 className={styles.title}>{t('structure.title', 'Document structure')}</h2>
          <div className={styles.headerActions}>
            {onToggleSplit ? (
              <button
                type="button"
                className={styles.ghostBtn}
                data-testid="structure-split-toggle"
                aria-pressed={isSplit}
                disabled={!splitAvailable && !isSplit}
                title={
                  splitAvailable || isSplit
                    ? t('structure.splitViewHint', 'Show Structure beside the live document')
                    : t('structure.splitViewUnavailable', 'Split view needs a window at least 960 px wide')
                }
                onClick={onToggleSplit}
              >
                <svg className={styles.btnIcon} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M9.5 2.5v11" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                <span>{t('structure.splitView', 'Split view')}</span>
              </button>
            ) : null}
            {onToggleSplit ? <span className={styles.headerDivider} aria-hidden="true" /> : null}
            <div
              className={styles.actionGroup}
              role="group"
              aria-label={t('structure.auditGroup', 'Accessibility audit export')}
            >
              <span className={styles.actionLabel} aria-hidden="true">
                {t('structure.exportAudit', 'Export audit')}
              </span>
              <button
                type="button"
                className={styles.ghostBtn}
                data-testid="structure-audit-json"
                aria-label={t('structure.auditJsonLabel', 'Download accessibility audit as JSON')}
                onClick={() => exportAudit('json')}
              >
                JSON
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                data-testid="structure-audit-markdown"
                aria-label={t('structure.auditMarkdownLabel', 'Download accessibility audit as Markdown')}
                onClick={() => exportAudit('markdown')}
              >
                Markdown
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                data-testid="structure-audit-copy"
                aria-label={t('structure.auditCopyLabel', 'Copy accessibility audit as Markdown')}
                onClick={() => exportAudit('copy')}
              >
                {t('structure.auditCopy', 'Copy')}
              </button>
            </div>
          </div>
        </div>
        <div className={styles.provenanceBar}>
          <span className={styles.sourceBadge}>{sourceLabel(summary, t)}</span>
          {doc.kind === 'pdf' && doc.a11yInference?.lineRoleModel !== undefined ? (
            <span
              className={styles.sourceBadge}
              data-testid="structure-line-role-model"
              data-model-kind={doc.a11yInference.lineRoleModel.kind ?? 'gbdt'}
              title={t(doc.a11yInference.lineRoleModel.kind === 'sequence' ? 'viewer.status.lineRoleSeqModelTitle' : 'viewer.status.lineRoleModelTitle', {
                version: doc.a11yInference.lineRoleModel.modelVersion,
                tag: doc.a11yInference.lineRoleModel.releaseTag ?? '—',
                sha: (doc.a11yInference.lineRoleModel.sha256 ?? '').slice(0, 12),
              })}
            >
              {t(
                doc.a11yInference.lineRoleModel.kind === 'sequence'
                  ? 'structure.lineRoleSeqModelBadge'
                  : 'structure.lineRoleModelBadge',
                { version: doc.a11yInference.lineRoleModel.modelVersion },
              )}
            </span>
          ) : null}
          <StructureStats summary={summary} figureAltLabel={figureAltLabel} t={t} />
          {hasIssues ? (
            <span className={styles.issueFlag} role="status">
              <span className={styles.issueDot} aria-hidden="true" />
              {t('structure.issuesPresent', 'Structure issues detected')}
            </span>
          ) : null}
        </div>
        <p
          className={auditStatus ? styles.statusLine : styles.statusLineEmpty}
          role="status"
          aria-live="polite"
          data-testid="structure-audit-status"
        >
          {auditStatus}
        </p>
      </header>

      {readAloud ? <ReadAloudStrip api={readAloud} selectedNodeId={selectedNode.id === summary.root.id ? undefined : selectedNode.id} /> : null}

      <div className={styles.toolbar}>
        <div className={styles.pills} role="group" aria-label={t('structure.filters', 'Structure filters')}>
          {FILTER_PILLS.map((pill) => (
            <button
              key={pill.cat}
              type="button"
              className={styles.pill}
              aria-pressed={category === pill.cat}
              onClick={() => setCategory(pill.cat)}
            >
              {t(pill.labelKey, pill.fallback)}
            </button>
          ))}
        </div>
        <div className={styles.searchWrap}>
          <svg className={styles.searchIcon} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <input
            type="search"
            className={styles.search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('structure.searchPlaceholder', 'Filter structure…')}
            aria-label={t('structure.searchPlaceholder', 'Filter structure…')}
          />
        </div>
      </div>

      <div className={styles.treePanel}>
        {rows.length === 0 ? (
          <p className={styles.empty}>{t('structure.noMatches', 'No structure matches this filter.')}</p>
        ) : (
          <ul
            ref={treeRef}
            className={styles.tree}
            role="tree"
            aria-label={t('structure.treeLabel', 'Accessibility structure tree')}
            onKeyDown={onTreeKeyDown}
          >
            {rows.map((row) => {
              const { node, depth, hasChildren, expanded: isOpen } = row;
              const selected = selectedId === node.id;
              return (
                <li
                  key={node.id}
                  className={styles.treeItem}
                  role="none"
                  style={{ paddingInlineStart: `${(depth - 1) * 16}px` }}
                >
                  <div
                    role="treeitem"
                    aria-level={depth}
                    aria-expanded={hasChildren ? isOpen : undefined}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    data-tree-id={node.id}
                    data-category={node.category}
                    data-read-aloud={spokenNodeId === node.id ? 'true' : undefined}
                    aria-current={spokenNodeId === node.id ? 'true' : undefined}
                    className={styles.row}
                    onFocus={() => setSelectedId(node.id)}
                    onClick={() => {
                      setSelectedId(node.id);
                      if (hasChildren) toggleExpand(node.id);
                      // Split View: the live document follows every click without leaving Structure.
                      if (isSplit) jump(node, { focus: false });
                    }}
                    onDoubleClick={() => {
                      if (!isSplit) jump(node, { focus: true });
                    }}
                  >
                    <span
                      className={`${styles.chevron} ${hasChildren ? '' : styles.chevronHidden} ${isOpen ? styles.chevronOpen : ''}`}
                      aria-hidden="true"
                    >
                      {hasChildren ? (
                        <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                          <path
                            d="M4.25 2.5L7.75 6l-3.5 3.5"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      ) : null}
                    </span>
                    <span className={styles.labelLine}>
                      <span className={styles.nodeBadge}>{node.badge}</span>
                      <span className={styles.nodeName}>{node.name}</span>
                      {node.issues && node.issues.length > 0 ? (
                        <span className={styles.issueDot} title={node.issues.join(', ')} />
                      ) : null}
                      {node.meta?.[0] ? <span className={styles.nodeMeta}>{node.meta[0]}</span> : null}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <footer className={styles.footer}>
        <div className={styles.spokenBlock}>
          <p className={styles.footerLabel}>{t('structure.spokenPreview', 'Spoken preview')}</p>
          <p className={styles.spoken}>{spokenLabel(selectedNode, t)}</p>
        </div>
        {onJumpToTarget ? (
          <div className={styles.jumpRow}>
            {isSplit ? (
              <button
                type="button"
                className={styles.jumpBtnPrimary}
                disabled={!isJumpable(selectedNode)}
                onClick={() => jump(selectedNode, { focus: true })}
              >
                {t('structure.showInDocument', 'Show in document')}
              </button>
            ) : isPresentation ? (
              <button
                type="button"
                className={styles.jumpBtnPrimary}
                disabled={!isJumpable(selectedNode)}
                onClick={() => jump(selectedNode, { focus: true })}
              >
                {t('structure.openSlides', 'Open in Slides')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.jumpBtnPrimary}
                  disabled={!isJumpable(selectedNode)}
                  onClick={() => jump(selectedNode, { target: 'pages', focus: true })}
                >
                  {t('structure.openPages', 'Open in Pages')}
                </button>
                <button
                  type="button"
                  className={styles.jumpBtn}
                  disabled={!isJumpable(selectedNode)}
                  onClick={() => jump(selectedNode, { target: 'reader', focus: true })}
                >
                  {t('structure.openReader', 'Open in Reader')}
                </button>
              </>
            )}
          </div>
        ) : null}
      </footer>
    </div>
  );
}

/** Accessible Read Aloud controls: Play/Pause, Stop, previous/next heading and a speed selector. */
export function ReadAloudStrip({
  api,
  selectedNodeId,
  floating = false,
}: {
  readonly api: ReadAloudApi;
  /** Where Play starts when nothing is being read (the selected Structure row). */
  readonly selectedNodeId?: string | undefined;
  readonly floating?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const playing = api.state === 'playing';
  const active = api.state === 'playing' || api.state === 'paused';
  let message = '';
  if (!api.supported) {
    message = t('structure.readAloud.unsupported', 'Read aloud is not available in this browser.');
  } else if (api.status === 'ended') {
    message = t('structure.readAloud.ended', 'Finished reading.');
  } else if (api.status === 'empty') {
    message = t('structure.readAloud.empty', 'There is nothing to read aloud in this document.');
  } else if (api.status === 'error') {
    message = t('structure.readAloud.error', 'Read aloud stopped because of a speech error.');
  }
  // The item being spoken is shown but deliberately not a live region: the speech engine already voices it,
  // and a screen reader announcing it too would talk over the narration.
  const nowReading =
    message === '' && api.current !== null
      ? t('structure.readAloud.nowReading', 'Reading: {{text}}', { text: api.current.text })
      : '';
  return (
    <div
      className={`${styles.readAloud} ${floating ? styles.readAloudFloating : ''}`}
      role="group"
      aria-label={t('structure.readAloud.group', 'Read aloud')}
      data-testid="read-aloud-strip"
    >
      {api.supported ? (
        <>
          <button
            type="button"
            className={`${styles.ghostBtn} ${playing ? styles.ghostBtnActive : ''}`}
            data-testid="read-aloud-play"
            onClick={() => api.toggle(active ? undefined : selectedNodeId)}
          >
            {playing ? (
              <svg className={styles.btnIcon} width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <rect x="2.5" y="2" width="2.4" height="8" rx="0.6" fill="currentColor" />
                <rect x="7.1" y="2" width="2.4" height="8" rx="0.6" fill="currentColor" />
              </svg>
            ) : (
              <svg className={styles.btnIcon} width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path d="M3 2.25L9.75 6 3 9.75V2.25Z" fill="currentColor" />
              </svg>
            )}
            <span>
              {playing
                ? t('structure.readAloud.pause', 'Pause')
                : active
                  ? t('structure.readAloud.resume', 'Resume')
                  : t('structure.readAloud.play', 'Play')}
            </span>
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            data-testid="read-aloud-stop"
            disabled={!active}
            onClick={() => api.stop()}
          >
            <svg className={styles.btnIcon} width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <rect x="2.5" y="2.5" width="7" height="7" rx="1" fill="currentColor" />
            </svg>
            <span>{t('structure.readAloud.stop', 'Stop')}</span>
          </button>
          <button
            type="button"
            className={styles.iconGhostBtn}
            data-testid="read-aloud-prev-heading"
            aria-label={t('structure.readAloud.prevHeading', 'Previous heading')}
            title={t('structure.readAloud.prevHeading', 'Previous heading')}
            onClick={() => api.prevHeading()}
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="M3.25 3v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              <path d="M10.75 3.5L5.75 7l5 3.5V3.5Z" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className={styles.iconGhostBtn}
            data-testid="read-aloud-next-heading"
            aria-label={t('structure.readAloud.nextHeading', 'Next heading')}
            title={t('structure.readAloud.nextHeading', 'Next heading')}
            onClick={() => api.nextHeading()}
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="M10.75 3v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              <path d="M3.25 3.5L8.25 7l-5 3.5V3.5Z" fill="currentColor" />
            </svg>
          </button>
          <label className={styles.rateLabel}>
            <span className="visually-hidden">{t('structure.readAloud.rate', 'Reading speed')}</span>
            <select
              className={styles.rateSelect}
              data-testid="read-aloud-rate"
              aria-label={t('structure.readAloud.rate', 'Reading speed')}
              value={String(READ_ALOUD_RATES.includes(api.rate) ? api.rate : 1)}
              onChange={(event) => api.setRate(Number(event.target.value))}
            >
              {READ_ALOUD_RATES.map((r) => (
                <option key={r} value={String(r)}>
                  {`${r}×`}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : null}
      {nowReading !== '' ? (
        <span className={styles.readAloudNow} data-testid="read-aloud-now">
          {nowReading}
        </span>
      ) : (
        <span className={styles.readAloudNowEmpty} data-testid="read-aloud-now" />
      )}
      <span
        className={message !== '' ? styles.readAloudNow : styles.readAloudNowEmpty}
        role="status"
        aria-live="polite"
        data-testid="read-aloud-status"
      >
        {message}
      </span>
    </div>
  );
}

function StructureStats({
  summary,
  figureAltLabel,
  t,
}: {
  readonly summary: StructureTreeSummary;
  readonly figureAltLabel: string;
  readonly t: TFunction;
}): ReactElement {
  const { counts } = summary;
  const items: { key: string; value: string; label: string }[] = [
    { key: 'h', value: String(counts.heading), label: t('structure.countHeadings', 'Headings') },
  ];
  if (counts.table > 0) {
    items.push({ key: 't', value: String(counts.table), label: t('structure.countTables', 'Tables') });
  }
  if (summary.figuresWithAlt + summary.figuresMissingAlt > 0) {
    items.push({ key: 'f', value: figureAltLabel, label: t('structure.countFiguresAlt', 'Figures (alt)') });
  }
  if (counts.math > 0) {
    items.push({ key: 'm', value: String(counts.math), label: t('structure.countMath', 'Equations') });
  }
  if (counts.footnote > 0) {
    items.push({ key: 'fn', value: String(counts.footnote), label: t('structure.countFootnotes', 'Footnotes') });
  }
  return (
    <div className={styles.stats}>
      {items.map((item, idx) => (
        <span key={item.key} className={styles.stat}>
          {idx > 0 ? <span className={styles.metaDot} aria-hidden="true">·</span> : null}
          <strong>{item.value}</strong> {item.label}
        </span>
      ))}
    </div>
  );
}