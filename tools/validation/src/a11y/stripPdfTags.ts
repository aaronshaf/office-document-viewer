/**
 * Anti-cheat strip of LibreOffice / author PDF/UA hints. The inference engine
 * must reconstruct structure from geometry and text alone.
 */
import type {
  PdfA11yDocumentInput,
  PdfA11yImageInput,
  PdfA11yPageInput,
  PdfA11ySpanInput,
  PdfA11yWidgetInput,
} from '../../../../packages/pdf-a11y/src/types.js';

function stripSpan(span: PdfA11ySpanInput): PdfA11ySpanInput {
  const {
    mcid: _mcid,
    markedTag: _markedTag,
    isArtifact: _isArtifact,
    actualText: _actualText,
    altText: _altText,
    ...rest
  } = span;
  return rest;
}

function stripWidget(widget: PdfA11yWidgetInput): PdfA11yWidgetInput {
  const { tuLabel: _tuLabel, contents: _contents, ...rest } = widget;
  return rest;
}

function stripImage(image: PdfA11yImageInput): PdfA11yImageInput {
  const { alt: _alt, ...rest } = image;
  return rest;
}

function stripPage(page: PdfA11yPageInput): PdfA11yPageInput {
  const { structRoles: _structRoles, ...rest } = page;
  return {
    ...rest,
    spans: page.spans.map(stripSpan),
    ...(page.widgets !== undefined ? { widgets: page.widgets.map(stripWidget) } : {}),
    ...(page.images !== undefined ? { images: page.images.map(stripImage) } : {}),
  };
}

/**
 * Strips document-level `tagged`, page-level `structRoles`, and every span /
 * widget / image accessibility hint so a tagged LibreOffice PDF cannot leak
 * `/StructTreeRoot` or BDC artifact marks into the inferencer.
 */
export function stripPdfAccessibilityTags(input: PdfA11yDocumentInput): PdfA11yDocumentInput {
  const { tagged: _tagged, ...rest } = input;
  return {
    ...rest,
    tagged: false,
    pages: input.pages.map(stripPage),
  };
}
