import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { OfficeDocumentIR, RevisionViewMode } from '@office-document-viewer/core';
import type { RenderMode, RenderOptions } from '@office-document-viewer/renderer';
import { useTranslation } from 'react-i18next';
import { preferredScrollBehavior } from '../lib/a11y';
import { clearHighlights, findMatches, paintHighlights } from '../lib/find';

export interface UseViewerFindOptions {
  readonly doc: OfficeDocumentIR;
  readonly mode: RenderMode;
  readonly renderTheme: NonNullable<RenderOptions['theme']>;
  readonly revisionMode: RevisionViewMode;
  readonly isMobile: boolean;
  readonly setMobileFindOpen: (open: boolean) => void;
  readonly mobileFindToggleRef: RefObject<HTMLButtonElement | null>;
  readonly stageRef: RefObject<HTMLDivElement | null>;
}

export function useViewerFind({
  doc,
  mode,
  renderTheme,
  revisionMode,
  isMobile,
  setMobileFindOpen,
  mobileFindToggleRef,
  stageRef,
}: UseViewerFindOptions) {
  const { t } = useTranslation();
  const findInputRef = useRef<HTMLInputElement>(null);
  const matchesRef = useRef<Range[]>([]);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findWholeWord, setFindWholeWord] = useState(false);
  const [matchIndex, setMatchIndex] = useState(-1);
  const [matchCount, setMatchCount] = useState(0);

  // Recompute matches whenever the query, find options, or rendered layout changes.
  useEffect(() => {
    const stage = stageRef.current;
    const matches =
      stage && findQuery.trim() !== ''
        ? findMatches(stage, findQuery, {
            matchCase: findMatchCase,
            wholeWord: findWholeWord,
          })
        : [];
    matchesRef.current = matches;
    setMatchCount(matches.length);
    setMatchIndex(-1);
    paintHighlights(matches, -1);
    return () => {
      clearHighlights();
    };
  }, [doc, mode, renderTheme, revisionMode, findQuery, findMatchCase, findWholeWord, stageRef]);

  const jumpToMatch = useCallback(
    (direction: 1 | -1): void => {
      const matches = matchesRef.current;
      const total = matches.length;
      if (total === 0) {
        return;
      }
      const next =
        matchIndex < 0
          ? direction === 1
            ? 0
            : total - 1
          : (matchIndex + direction + total) % total;
      setMatchIndex(next);
      paintHighlights(matches, next);
      matches[next]?.startContainer.parentElement?.scrollIntoView({
        block: 'center',
        behavior: preferredScrollBehavior(),
      });
    },
    [matchIndex],
  );

  const handleFindKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>): void => {
      if (event.key === 'Enter') {
        event.preventDefault();
        jumpToMatch(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        // Handled here, so the window-level Escape handler (which closes the Inspector) must not also run.
        event.preventDefault();
        event.stopPropagation();
        // Clearing the query also clears the highlights via the find effect's cleanup.
        setFindQuery('');
        event.currentTarget.blur();
        if (isMobile) {
          setMobileFindOpen(false);
          requestAnimationFrame(() => {
            mobileFindToggleRef.current?.focus();
          });
        }
      }
    },
    [isMobile, jumpToMatch, mobileFindToggleRef, setMobileFindOpen],
  );

  const focusFindBar = useCallback((): void => {
    if (isMobile) {
      setMobileFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    } else {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }
  }, [isMobile, setMobileFindOpen]);

  const findSelectedText = useCallback(
    (text: string): void => {
      const trimmed = text.trim();
      if (trimmed === '') {
        return;
      }
      setFindQuery(trimmed);
      if (isMobile) {
        setMobileFindOpen(true);
      }
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
      });
    },
    [isMobile, setMobileFindOpen],
  );

  const countLabel =
    findQuery.trim() === ''
      ? ''
      : matchCount === 0
        ? t('viewer.find.noMatches')
        : matchIndex < 0
          ? t('viewer.find.matches', { count: matchCount })
          : t('viewer.find.ofTotal', { n: matchIndex + 1, total: matchCount });

  return {
    findInputRef,
    findQuery,
    setFindQuery,
    findMatchCase,
    setFindMatchCase,
    findWholeWord,
    setFindWholeWord,
    matchCount,
    countLabel,
    jumpToMatch,
    handleFindKeyDown,
    focusFindBar,
    findSelectedText,
  };
}
