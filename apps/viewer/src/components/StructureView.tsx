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
  type StructureCategory,
  type StructureNode,
  type StructureTreeSummary,
} from '../lib/structureTree';
import styles from './StructureView.module.css';

export interface StructureViewProps {
  readonly doc: OfficeDocumentIR;
  readonly title?: string;
  readonly onJumpToTarget?: (node: StructureNode) => void;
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

export function StructureView({ doc, title, onJumpToTarget }: StructureViewProps) {
  const { t } = useTranslation();
  const summary = useMemo(() => buildStructureTree(doc, title), [doc, title]);
  const [category, setCategory] = useState<StructureCategory>('all');
  const [query, setQuery] = useState('');
  const filteredRoot = useMemo(
    () => filterStructureTree(summary.root, category, query),
    [summary.root, category, query],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(summary.root.id);
  const treeRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const ids = collectExpandableIds(filteredRoot);
    setExpanded(new Set(ids.slice(0, 3)));
    setSelectedId(filteredRoot.id);
  }, [filteredRoot.id, category, query]);

  const rows = useMemo(() => flattenVisible(filteredRoot, expanded), [filteredRoot, expanded]);
  const selectedNode = rows.find((r) => r.node.id === selectedId)?.node ?? filteredRoot;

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
          if (onJumpToTarget && (current.node.targetId || current.node.pageNumber !== undefined)) {
            event.preventDefault();
            onJumpToTarget(current.node);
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
    <div className={styles.root}>
      <header className={styles.header}>
        <h2 className={styles.title}>{t('structure.title', 'Document structure')}</h2>
        <div className={styles.provenanceBar}>
          <span className={styles.sourceBadge}>{sourceLabel(summary, t)}</span>
          <StructureStats summary={summary} figureAltLabel={figureAltLabel} t={t} />
          {hasIssues ? (
            <span className={styles.issueFlag} role="status">
              {t('structure.issuesPresent', 'Structure issues detected')}
            </span>
          ) : null}
        </div>
      </header>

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
        <input
          type="search"
          className={styles.search}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('structure.searchPlaceholder', 'Filter structure…')}
          aria-label={t('structure.searchPlaceholder', 'Filter structure…')}
        />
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
                  style={{ paddingLeft: `${(depth - 1) * 14}px` }}
                >
                  <div
                    role="treeitem"
                    aria-level={depth}
                    aria-expanded={hasChildren ? isOpen : undefined}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    data-tree-id={node.id}
                    className={styles.row}
                    onFocus={() => setSelectedId(node.id)}
                    onClick={() => {
                      setSelectedId(node.id);
                      if (hasChildren) toggleExpand(node.id);
                    }}
                  >
                    <span
                      className={`${styles.chevron} ${hasChildren ? '' : styles.chevronHidden}`}
                      aria-hidden
                    >
                      {hasChildren ? (isOpen ? '▼' : '▶') : ''}
                    </span>
                    <span className={styles.labelLine}>
                      <span className={styles.nodeBadge}>{node.badge}</span>
                      <span className={styles.nodeName}>{node.name}</span>
                      {node.meta?.[0] ? <span className={styles.nodeMeta}>{node.meta[0]}</span> : null}
                      {node.issues && node.issues.length > 0 ? (
                        <span className={styles.issueDot} title={node.issues.join(', ')} />
                      ) : null}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <footer className={styles.footer}>
        <p className={styles.footerLabel}>{t('structure.spokenPreview', 'Spoken preview')}</p>
        <p className={styles.spoken}>{spokenLabel(selectedNode, t)}</p>
        {onJumpToTarget ? (
          <div className={styles.jumpRow}>
            <button
              type="button"
              className={styles.jumpBtn}
              disabled={!selectedNode.targetId && selectedNode.pageNumber === undefined}
              onClick={() => onJumpToTarget(selectedNode)}
            >
              {t('structure.openPages', 'Open in Pages')}
            </button>
            <button
              type="button"
              className={styles.jumpBtn}
              disabled={!selectedNode.targetId && selectedNode.pageNumber === undefined}
              onClick={() => onJumpToTarget(selectedNode)}
            >
              {t('structure.openReader', 'Open in Reader')}
            </button>
          </div>
        ) : null}
      </footer>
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
  return (
    <div className={styles.stats}>
      <span className={styles.stat}>
        <strong>{counts.heading}</strong> {t('structure.countHeadings', 'Headings')}
      </span>
      <span className={styles.stat}>
        <strong>{counts.table}</strong> {t('structure.countTables', 'Tables')}
      </span>
      <span className={styles.stat}>
        <strong>{figureAltLabel}</strong> {t('structure.countFiguresAlt', 'Figures (alt)')}
      </span>
      <span className={styles.stat}>
        <strong>{counts.math}</strong> {t('structure.countMath', 'Equations')}
      </span>
      <span className={styles.stat}>
        <strong>{counts.footnote}</strong> {t('structure.countFootnotes', 'Footnotes')}
      </span>
    </div>
  );
}