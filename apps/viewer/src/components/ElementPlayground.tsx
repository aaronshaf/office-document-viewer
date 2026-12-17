import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  registerOfficeDocumentViewer,
  type ElementTheme,
  type OdvA11yChangeEventDetail,
  type OdvFontConfig,
  type OdvFontsResolvedEventDetail,
  type OdvLocaleChangeEventDetail,
  type OfficeDocumentViewerElement,
} from '@office-document-viewer/element';
import { Link } from '@tanstack/react-router';
import styles from './ElementPlayground.module.css';

const DEMO_DOCUMENTS = [
  { label: 'English sample (.docx)', path: '/test-documents/test1.docx' },
  { label: 'RFC 9457 PDF', path: '/test-documents/rfc9457-problem-details.pdf' },
  { label: 'LibreOffice thesis (.odt)', path: '/test-documents/libreoffice-thesis.odt' },
  { label: 'POI themes (.pptx)', path: '/test-documents/poi-themes.pptx' },
] as const;

const MODE_OPTIONS = ['paginated', 'page-sheet', 'reflow', 'structure'] as const;
type PlaygroundMode = (typeof MODE_OPTIONS)[number];

const THEME_OPTIONS = ['light', 'dark', 'high-contrast'] as const satisfies readonly ElementTheme[];

const LOCALE_OPTIONS = [
  { value: 'auto', label: 'Auto (page language)' },
  { value: 'en', label: 'English (en)' },
  { value: 'es', label: 'Español (es)' },
  { value: 'fr', label: 'Français (fr)' },
  { value: 'de', label: 'Deutsch (de)' },
  { value: 'ja', label: '日本語 (ja)' },
  { value: 'zh', label: '中文 (zh)' },
  { value: 'ar', label: 'العربية (ar)' },
] as const;
type LocaleChoice = (typeof LOCALE_OPTIONS)[number]['value'];

const CONTRAST_OPTIONS = [
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'High' },
] as const;
type ContrastChoice = (typeof CONTRAST_OPTIONS)[number]['value'];

const MOTION_OPTIONS = [
  { value: 'system', label: 'Follow system' },
  { value: 'reduce', label: 'Reduce' },
] as const;
type MotionChoice = (typeof MOTION_OPTIONS)[number]['value'];

const TEXT_SCALE_OPTIONS = [
  { value: '1', label: '100%' },
  { value: '1.25', label: '125%' },
  { value: '1.5', label: '150%' },
] as const;
type TextScaleChoice = (typeof TEXT_SCALE_OPTIONS)[number]['value'];

const OVERRIDE_KEY_OPTIONS = [
  { value: 'status.ready', label: 'status.ready' },
  { value: 'status.loading', label: 'status.loading' },
  { value: 'error.generic', label: 'error.generic' },
] as const;
type OverrideKey = (typeof OVERRIDE_KEY_OPTIONS)[number]['value'];

type FontPreset = 'none' | 'sample';

/**
 * Demo host font manifest. The URL is deliberately not hosted on this site, so the
 * event log shows how a font failure is reported (the query token is redacted).
 */
const SAMPLE_HOST_FONTS = {
  families: {
    Arial: [{ url: '/host-fonts-demo/Arial-Regular.woff2?token=demo-token', weight: 400 }],
  },
} satisfies OdvFontConfig;

type LogEntry = {
  readonly id: number;
  readonly text: string;
};

interface SnippetOptions {
  readonly src: string;
  readonly mode: PlaygroundMode;
  readonly theme: ElementTheme;
  readonly locale: LocaleChoice;
  readonly contrast: ContrastChoice;
  readonly dyslexia: boolean;
  readonly reducedMotion: MotionChoice;
  readonly textScale: TextScaleChoice;
  readonly overrideKey: OverrideKey;
  readonly overrideValue: string;
  readonly fontPreset: FontPreset;
}

function resolveDemoUrl(path: string): string {
  const base = import.meta.env.BASE_URL ?? '/';
  if (path.startsWith('/') && base !== '/') {
    return `${base.replace(/\/$/, '')}${path}`;
  }
  return path;
}

/** Overrides are only sent when a non-empty value is typed; an empty object clears them. */
function overridesFor(key: OverrideKey, value: string): Partial<Record<OverrideKey, string>> {
  const trimmed = value.trim();
  return trimmed === '' ? {} : { [key]: trimmed };
}

function buildEmbedSnippet(options: SnippetOptions): string {
  const attrs = [
    'id="odv"',
    `src="${options.src}"`,
    `mode="${options.mode}"`,
    `theme="${options.theme}"`,
    `locale="${options.locale}"`,
    `contrast="${options.contrast}"`,
    ...(options.dyslexia ? ['dyslexia-font="true"'] : []),
    `reduced-motion="${options.reducedMotion}"`,
    `text-scale="${options.textScale}"`,
  ];
  const lines = [
    '<script type="module" src="https://cdn.example/odv-element.js"></script>',
    `<office-document-viewer ${attrs.join(' ')}></office-document-viewer>`,
  ];

  const propLines: string[] = [];
  const overrides = overridesFor(options.overrideKey, options.overrideValue);
  if (Object.keys(overrides).length > 0) {
    propLines.push(
      `viewer.i18n = ${JSON.stringify({ locale: options.locale, messages: overrides })};`,
    );
  }
  if (options.fontPreset === 'sample') {
    propLines.push(`viewer.fonts = ${JSON.stringify(SAMPLE_HOST_FONTS, null, 2)};`);
  }
  if (propLines.length > 0) {
    lines.push(
      '<script type="module">',
      "  const viewer = document.getElementById('odv');",
      ...propLines.map((line) => `  ${line}`),
      '</script>',
    );
  }
  return lines.join('\n');
}

function syncAttribute(el: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

interface ChoiceGroupProps<T extends string> {
  readonly name: string;
  readonly legend: string;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}

function ChoiceGroup<T extends string>({ name, legend, options, value, onChange }: ChoiceGroupProps<T>) {
  return (
    <fieldset className={styles.fieldset}>
      <legend className={styles.legend}>{legend}</legend>
      <div className={styles.choiceRow}>
        {options.map((option) => (
          <label key={option.value} className={styles.choice}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function ElementPlayground() {
  const hostRef = useRef<HTMLDivElement>(null);
  const elementRef = useRef<OfficeDocumentViewerElement | null>(null);
  const logIdRef = useRef(0);
  const [selectedDemo, setSelectedDemo] = useState<string>(DEMO_DOCUMENTS[0]!.path);
  const [mode, setMode] = useState<PlaygroundMode>('paginated');
  const [theme, setTheme] = useState<ElementTheme>('light');
  const [contrast, setContrast] = useState<ContrastChoice>('normal');
  const [reducedMotion, setReducedMotion] = useState<MotionChoice>('system');
  const [textScale, setTextScale] = useState<TextScaleChoice>('1');
  const [dyslexia, setDyslexia] = useState(false);
  const [locale, setLocale] = useState<LocaleChoice>('auto');
  const [overrideKey, setOverrideKey] = useState<OverrideKey>('status.ready');
  const [overrideValue, setOverrideValue] = useState('');
  const [fontPreset, setFontPreset] = useState<FontPreset>('none');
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
    () =>
      buildEmbedSnippet({
        src: activeSrc,
        mode,
        theme,
        locale,
        contrast,
        dyslexia,
        reducedMotion,
        textScale,
        overrideKey,
        overrideValue,
        fontPreset,
      }),
    [activeSrc, mode, theme, locale, contrast, dyslexia, reducedMotion, textScale, overrideKey, overrideValue, fontPreset],
  );

  useEffect(() => {
    registerOfficeDocumentViewer();
  }, []);

  // Creates the element once per document source and wires the event log.
  // Settings are applied by the effects below, which run after this one in the same commit.
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return undefined;
    }
    // Not document.createElement: the element's constructor writes style/data attributes, which
    // createElement forbids ("The result must not have attributes"). Parsing via innerHTML upgrades
    // it instead, so it is safe; listeners attach before src is set so no early event is missed.
    host.innerHTML = '<office-document-viewer></office-document-viewer>';
    const el = host.firstElementChild as OfficeDocumentViewerElement;
    elementRef.current = el;

    const onLoad = (event: Event) => {
      const detail = (event as CustomEvent).detail as { integrity?: { grade?: string } } | undefined;
      pushLog(`odv-load · integrity=${detail?.integrity?.grade ?? 'unknown'} · ${activeSrc}`);
    };
    const onPage = (event: Event) => {
      const detail = (event as CustomEvent).detail as { page?: number; pageCount?: number } | undefined;
      pushLog(`odv-page-change · page ${detail?.page ?? '?'} / ${detail?.pageCount ?? '?'}`);
    };
    const onError = (event: Event) => {
      const detail = (event as CustomEvent).detail as { error?: unknown } | undefined;
      const message =
        detail?.error instanceof Error ? detail.error.message : String(detail?.error ?? 'error');
      pushLog(`odv-error · ${message}`);
    };
    const onFontsResolved = (event: Event) => {
      const { report } = (event as CustomEvent<OdvFontsResolvedEventDetail>).detail;
      const failures = report.entries.flatMap((entry) =>
        entry.failures.map((failure) => ({ family: entry.requestedFamily, failure })),
      );
      pushLog(
        `odv-fonts-resolved · ${report.entries.length} families · ${failures.length} font error(s)`,
      );
      for (const { family, failure } of failures) {
        const status = failure.status !== undefined ? ` ${failure.status}` : '';
        pushLog(
          `odv-fonts-resolved · error ${failure.kind}${status} · ${family} · ${failure.redactedUrl ?? 'no URL'}`,
        );
      }
    };
    const onA11yChange = (event: Event) => {
      const { state } = (event as CustomEvent<OdvA11yChangeEventDetail>).detail;
      pushLog(
        `odv-a11y-change · palette ${state.palette} · reduced motion ${state.reducedMotion ? 'on' : 'off'} · text ${Math.round(state.textScale * 100)}%`,
      );
    };
    const onLocaleChange = (event: Event) => {
      const { state } = (event as CustomEvent<OdvLocaleChangeEventDetail>).detail;
      const failed = state.loadError !== null ? ' · dictionary failed to load' : '';
      pushLog(
        `odv-locale-change · ${state.requestedLocale} → ${state.locale} · chrome ${state.dir}${failed}`,
      );
    };

    el.addEventListener('odv-load', onLoad);
    el.addEventListener('odv-page-change', onPage);
    el.addEventListener('odv-error', onError);
    el.addEventListener('odv-fonts-resolved', onFontsResolved);
    el.addEventListener('odv-a11y-change', onA11yChange);
    el.addEventListener('odv-locale-change', onLocaleChange);
    el.setAttribute('src', activeSrc);

    return () => {
      el.removeEventListener('odv-load', onLoad);
      el.removeEventListener('odv-page-change', onPage);
      el.removeEventListener('odv-error', onError);
      el.removeEventListener('odv-fonts-resolved', onFontsResolved);
      el.removeEventListener('odv-a11y-change', onA11yChange);
      el.removeEventListener('odv-locale-change', onLocaleChange);
      if (elementRef.current === el) {
        elementRef.current = null;
      }
    };
  }, [activeSrc, pushLog]);

  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    syncAttribute(el, 'mode', mode);
    syncAttribute(el, 'theme', theme);
    syncAttribute(el, 'locale', locale);
    syncAttribute(el, 'contrast', contrast);
    syncAttribute(el, 'reduced-motion', reducedMotion);
    syncAttribute(el, 'text-scale', textScale);
    syncAttribute(el, 'dyslexia-font', dyslexia ? 'true' : null);
  }, [activeSrc, mode, theme, locale, contrast, reducedMotion, textScale, dyslexia]);

  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    el.i18n = { locale, messages: overridesFor(overrideKey, overrideValue) };
  }, [activeSrc, locale, overrideKey, overrideValue]);

  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    el.fonts = fontPreset === 'sample' ? SAMPLE_HOST_FONTS : null;
  }, [activeSrc, fontPreset]);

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
          Live custom-element demo: pick a bundled document or drop a local file, then change mode,
          theme, accessibility, locale and host fonts. The event log shows what the element reports.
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
            {MODE_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                className={`${styles.toggle} ${mode === value ? styles.toggleActive : ''}`}
                onClick={() => setMode(value)}
              >
                {value}
              </button>
            ))}
          </div>

          <h2>Theme</h2>
          <div className={styles.toggleRow}>
            {THEME_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={theme === value}
                className={`${styles.toggle} ${theme === value ? styles.toggleActive : ''}`}
                onClick={() => setTheme(value)}
              >
                {value}
              </button>
            ))}
          </div>

          <h2>Accessibility</h2>
          <ChoiceGroup<ContrastChoice>
            name="odv-contrast"
            legend="Contrast"
            options={CONTRAST_OPTIONS}
            value={contrast}
            onChange={setContrast}
          />
          <ChoiceGroup<MotionChoice>
            name="odv-reduced-motion"
            legend="Reduced motion"
            options={MOTION_OPTIONS}
            value={reducedMotion}
            onChange={setReducedMotion}
          />
          <ChoiceGroup<TextScaleChoice>
            name="odv-text-scale"
            legend="Font scale"
            options={TEXT_SCALE_OPTIONS}
            value={textScale}
            onChange={setTextScale}
          />
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Reading aids</legend>
            <label className={styles.choice}>
              <input
                type="checkbox"
                checked={dyslexia}
                onChange={(event) => setDyslexia(event.target.checked)}
              />
              <span>Dyslexia-friendly font</span>
            </label>
          </fieldset>

          <h2>Language</h2>
          <div className={styles.field}>
            <label htmlFor="odv-element-locale">Locale</label>
            <select
              id="odv-element-locale"
              className={styles.select}
              value={locale}
              onChange={(event) => setLocale(event.target.value as LocaleChoice)}
            >
              {LOCALE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.field}>
            <label htmlFor="odv-element-override-key">Override string key</label>
            <select
              id="odv-element-override-key"
              className={styles.select}
              value={overrideKey}
              onChange={(event) => setOverrideKey(event.target.value as OverrideKey)}
            >
              {OVERRIDE_KEY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <label htmlFor="odv-element-override-value">Override text (optional)</label>
            <input
              id="odv-element-override-value"
              className={styles.textInput}
              type="text"
              placeholder="Leave empty for the built-in string"
              value={overrideValue}
              aria-describedby="odv-element-override-help"
              onChange={(event) => setOverrideValue(event.target.value)}
            />
            <p id="odv-element-override-help" className={styles.helpText}>
              Sent as el.i18n.messages when not empty.
            </p>
          </div>

          <h2>Host fonts</h2>
          <div className={styles.field}>
            <label htmlFor="odv-element-fonts">Host Font Manifest</label>
            <select
              id="odv-element-fonts"
              className={styles.select}
              value={fontPreset}
              aria-describedby="odv-element-fonts-help"
              onChange={(event) => setFontPreset(event.target.value as FontPreset)}
            >
              <option value="none">None (bundled open twins)</option>
              <option value="sample">Sample Host Font Manifest (demo)</option>
            </select>
            <p id="odv-element-fonts-help" className={styles.helpText}>
              The demo URL is not hosted here, so the log shows a redacted font error.
            </p>
          </div>

          <h2>Event log</h2>
          <ul className={styles.log} data-testid="element-event-log" aria-label="Element event log" tabIndex={0}>
            {logs.length === 0 ? (
              <li>Waiting for events…</li>
            ) : (
              logs.map((entry) => <li key={entry.id}>{entry.text}</li>)
            )}
          </ul>

          <div className={styles.snippet}>
            <h2>Embed snippet</h2>
            <pre aria-label="Embed snippet" tabIndex={0}>
              {snippet}
            </pre>
            <button type="button" className={styles.copyBtn} onClick={() => void copySnippet()}>
              Copy HTML
            </button>
            {copyNote !== '' && <span aria-live="polite"> {copyNote}</span>}
          </div>
        </aside>
        <section className={styles.stage} aria-label="Document preview">
          <div className={styles.viewerHost} ref={hostRef} />
        </section>
      </div>
    </div>
  );
}
