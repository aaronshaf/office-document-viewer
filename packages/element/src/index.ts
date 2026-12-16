export {
  OfficeDocumentViewerElement,
  registerOfficeDocumentViewer,
  renderBytesToHtml,
  type ElementRenderMode,
  type ElementTheme,
  type OdvErrorEvent,
  type OdvLoadEvent,
  type OdvPageChangeEvent,
  type RenderBytesToHtmlOptions,
} from './element.js';

import { registerOfficeDocumentViewer } from './element.js';

registerOfficeDocumentViewer();