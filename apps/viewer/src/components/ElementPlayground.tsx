import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  registerOfficeDocumentViewer,
  type ElementRenderMode,
  type ElementTheme,
} from '@office-document-viewer/element';
import { Link } from '@tanstack/react-router';
import styles from './ElementPlayground.module.css';

const DEMO_DOCUMENTS = [
  { label: 'English sample (.docx)', path: '/test-documents/test1.docx' },
  { label: 'RFC 9457 PDF', path: '/test-documents/rfc9457-problem-details.pdf' },
  { label: 'LibreOffice thesis (.odt)', path: '/test-documents/libreoffice-thesis.odt' },
  { label: 'POI themes (.pptx)', path: '/test-documents/poi-themes.pptx' },
] as const;

type LogEntry = {
  readonly id: number;
  readonly text: string;
};

function resolveDemoUrl(path: string): string {
  const base = import.meta.env.BASE_URL ?? '/';
  if (path.startsWith('/') && base !== '/') {
    return `${base.replace(/\/$/, '')}${path}`;
  }
  return path;
}

function buildEmbedSnippet(src: string, mode: ElementRenderMode, theme: ElementTheme): string {
  const attrs = [
    `src="${src}"`,
    `mode="${mode}"`,
    `theme="${theme}"`,
  ];
  return [
    '<script type="module" src="https://cdn.example/odv-element.js"></script>',
    `<office-document-viewer ${attrs.join(' ')}></office-document-viewer>`,
  ].join('\n');
}

export function ElementPlayground() {
  const hostRef = useRef<HTMLDivElement>(null);
  const elementRef = useRef<HTMLElement | null>(null);
  const logIdRef = useRef(0);
  const [selectedDemo, setSelectedDemo] = useState<string>(DEMO_DOCUMENTS[0]!.path);
  const [mode, setMode] = useState<ElementRenderMode>('paginated');
  const [theme, setTheme] = useState<ElementTheme>('light');
  const [logs, setLogs] = useState<readonly LogEntry[]>([]);
  const [localSrc, setLocalSrc] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState('');

  const activeSrc = localSrc ?? resolveDemoUrl(selectedDemo);

  const pushLog = useCallback((text: string) => {
    const id = logIdRef.current + 1;
    logIdRef.current = id;
    setLogs((prev) => [{ id, text }, ...prev].slice(0, 40));
  }, []);

  const snippet = useMemo(
    () => buildEmbedSnippet(activeSrc, mode, theme),
    [activeSrc, mode, theme],
  );

  useEffect(() => {
    registerOfficeDocumentViewer();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return undefined;
    }
    host.innerHTML = '';
    const el = document.createElement('office-document-viewer');
    el.setAttribute('src', activeSrc);
    el.setAttribute('mode', mode);
    el.setAttribute('theme', theme);
    elementRef.current = el;
    host.appendChild(el);

    const onLoad = (event: Event) => {
      const detail = (event as CustomEvent).detail as { integrity?: { grade?: string } } | undefined;
      pushLog(
        `odv-load · integrity=${detail?.integrity?.grade ?? 'unknown'} · ${activeSrc}`,
      );
    };
    const onPage = (event: Event) => {
      const detail = (event as CustomEvent).detail as { page?: number; pageCount?: number } | undefined;
      pushLog(
        `odv-page-change · page ${detail?.page ?? '?'} / ${detail?.pageCount ?? '?'}`,
      );
    };
    const onError = (event: Event) => {
      const detail = (event as CustomEvent).detail as { error?: unknown } | undefined;
      const message =
        detail?.error instanceof Error ? detail.error.message : String(detail?.error ?? 'error');
      pushLog(`odv-error · ${message}`);
    };

    el.addEventListener('odv-load', onLoad);
    el.addEventListener('odv-page-change', onPage);
    el.addEventListener('odv-error', onError);

    return () => {
      el.removeEventListener('odv-load', onLoad);
      el.removeEventListener('odv-page-change', onPage);
      el.removeEventListener('odv-error', onError);
      if (elementRef.current === el) {
        elementRef.current = null;
      }
    };
  }, [activeSrc, mode, theme, pushLog]);

  const onFileChange = useCallback((file: File | undefined) => {
    if (file === undefined) {
      return;
    }
    const url = URL.createObjectURL(file);
    setLocalSrc((prev) => {
      if (prev !== null) {
        URL.revokeObjectURL(prev);
      }
      return url;
    });
    pushLog(`local file · ${file.name}`);
  }, [pushLog]);

  useEffect(() => {
    return () => {
      if (localSrc !== null) {
        URL.revokeObjectURL(localSrc);
      }
    };
  }, [localSrc]);

  const copySnippet = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopyNote('Copied embed snippet');
    } catch {
      setCopyNote('Copy failed — select the snippet manually');
    }
    window.setTimeout(() => setCopyNote(''), 2000);
  }, [snippet]);

  return (
    <div className={styles.page} data-testid="element-playground">
      <header className={styles.header}>
        <Link to="/" className={styles.backLink}>
          ← Back to viewer
        </Link>
        <h1 className={styles.title}>&lt;office-document-viewer&gt; playground</h1>
        <p className={styles.lede}>
          Live custom-element demo: pick a bundled document or drop a local file, toggle render mode
          and theme, and inspect odv-load / odv-page-change / odv-error events.
        </p>
      </header>
      <div className={styles.layout}>
        <aside className={styles.panel}>
          <h2>Document</h2>
          <div className={styles.field}>
            <label htmlFor="odv-element-demo">Bundled demo</label>
            <select
              id="odv-element-demo"
              className={styles.select}
              value={selectedDemo}
              onChange={(event) => {
                setLocalSrc((prev) => {
                  if (prev !== null) {
                    URL.revokeObjectURL(prev);
                  }
                  return null;
                });
                setSelectedDemo(event.target.value);
              }}
            >
              {DEMO_DOCUMENTS.map((doc) => (
                <option key={doc.path} value={doc.path}>
                  {doc.label}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.field}>
            <label htmlFor="odv-element-file">Local file</label>
            <input
              id="odv-element-file"
              className={styles.fileInput}
              type="file"
              accept=".docx,.odt,.pages,.pptx,.odp,.key,.pdf,.oxps,.xps,application/pdf"
              onChange={(event) => onFileChange(event.target.files?.[0])}
            />
          </div>

          <h2>Mode</h2>
          <div className={styles.toggleRow}>
            {(['paginated', 'reflow'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className={`${styles.toggle} ${mode === value ? styles.toggleActive : ''}`}
                onClick={() => setMode(value)}
              >
                {value}
              </button>
            ))}
          </div>

          <h2>Theme</h2>
          <div className={styles.toggleRow}>
            {(['light', 'dark', 'high-contrast'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className={`${styles.toggle} ${theme === value ? styles.toggleActive : ''}`}
                onClick={() => setTheme(value)}
              >
                {value}
              </button>
            ))}
          </div>

          <h2>Event log</h2>
          <ul className={styles.log} data-testid="element-event-log">
            {logs.length === 0 ? (
              <li>Waiting for events…</li>
            ) : (
              logs.map((entry) => <li key={entry.id}>{entry.text}</li>)
            )}
          </ul>

          <div className={styles.snippet}>
            <h2>Embed snippet</h2>
            <pre>{snippet}</pre>
            <button type="button" className={styles.copyBtn} onClick={() => void copySnippet()}>
              Copy HTML
            </button>
            {copyNote !== '' && <span aria-live="polite"> {copyNote}</span>}
          </div>
        </aside>
        <section className={styles.stage}>
          <div className={styles.viewerHost} ref={hostRef} />
        </section>
      </div>
    </div>
  );
}