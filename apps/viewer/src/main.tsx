import '@fontsource/opendyslexic/latin-400.css';
import '@fontsource/opendyslexic/latin-400-italic.css';
import '@fontsource/opendyslexic/latin-700.css';
import '@fontsource/opendyslexic/latin-700-italic.css';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n';
import { createViewerRouter } from './router';

const router = createViewerRouter();
import './styles/tokens.css';

/**
 * Offline-first: register the Service Worker only in production builds, after `load`, and never let a
 * blocked or unsupported registration affect the app. The path comes from BASE_URL (not `./sw.js`), so
 * deep links such as `/status/` on GitHub Pages still register at the site root and keep its scope.
 */
function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const register = (): void => {
    try {
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
        // Offline support is an enhancement; a failed registration is ignored.
      });
    } catch {
      // Synchronous failures (e.g. insecure context) are ignored for the same reason.
    }
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

/** Web File Handling API (`launchQueue`) — the minimal surface used, typed locally for portability. */
interface LaunchHandleLike {
  getFile(): Promise<File>;
}
interface LaunchQueueLike {
  setConsumer(consumer: (params: { readonly files?: readonly LaunchHandleLike[] }) => unknown): void;
}

/** Event fired on `window` when the OS opens one or more supported files with the installed app. */
const LAUNCH_FILE_EVENT = 'odv-launch-file';

/**
 * Files delivered before the app has mounted a listener. The app should drain this array on startup
 * (and clear it) so launches are never lost if they arrive early.
 */
declare global {
  interface Window {
    __odvPendingLaunchFiles?: File[];
  }
}

function wireLaunchQueue(): void {
  const launchQueue = (window as unknown as { launchQueue?: LaunchQueueLike }).launchQueue;
  if (!launchQueue || typeof launchQueue.setConsumer !== 'function') return;

  launchQueue.setConsumer(async (params) => {
    const handles = params.files ?? [];
    if (handles.length === 0) return;
    try {
      const files = await Promise.all(handles.map((handle) => handle.getFile()));
      window.__odvPendingLaunchFiles = [...(window.__odvPendingLaunchFiles ?? []), ...files];
      window.dispatchEvent(new CustomEvent<{ files: File[] }>(LAUNCH_FILE_EVENT, { detail: { files } }));
    } catch {
      // A file that was removed or denied between launch and read is skipped; the app keeps running.
    }
  });
}

registerServiceWorker();
wireLaunchQueue();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Office Document Viewer: missing #root element in index.html');
}

createRoot(container).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nextProvider>
  </StrictMode>,
);
