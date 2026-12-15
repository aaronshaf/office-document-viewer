import '@fontsource/opendyslexic/latin-400.css';
import '@fontsource/opendyslexic/latin-400-italic.css';
import '@fontsource/opendyslexic/latin-700.css';
import '@fontsource/opendyslexic/latin-700-italic.css';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createViewerRouter } from './router';

const router = createViewerRouter();
import './styles/tokens.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Office Document Viewer: missing #root element in index.html');
}

createRoot(container).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);