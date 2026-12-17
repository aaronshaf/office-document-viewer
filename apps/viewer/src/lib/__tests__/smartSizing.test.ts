import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficeDocumentIR } from '@office-document-viewer/core';

import {
  DEFAULT_ZOOM,
  MIN_FIT_ZOOM,
  computeSmartFitZoom,
  initialRenderMode,
  naturalPageSizePt,
  stepZoomValue,
} from '../../components/viewer/viewerHelpers';

/** Minimal document shapes; only the fields the sizing helpers read are populated. */
function presentation(slideWidthPt: number, slideHeightPt: number): OfficeDocumentIR {
  return { kind: 'presentation', slideWidthPt, slideHeightPt, slides: [] } as unknown as OfficeDocumentIR;
}

function flow(widthPt: number, heightPt: number): OfficeDocumentIR {
  return {
    kind: 'flow',
    sections: [{ pageSetup: { widthPt, heightPt, orientation: heightPt >= widthPt ? 'portrait' : 'landscape' } }],
  } as unknown as OfficeDocumentIR;
}

function pdf(pages: readonly (readonly [number, number])[]): OfficeDocumentIR {
  return {
    kind: 'pdf',
    pages: pages.map(([widthPt, heightPt]) => ({ widthPt, heightPt })),
  } as unknown as OfficeDocumentIR;
}

const PT_TO_PX = 96 / 72;
/** Chrome around the scroll area on desktop (toolbar, status bar, workspace padding), measured in Chromium. */
const DESKTOP_CHROME_PX = 136;

/** Displayed width/height in CSS px after applying a zoom percentage to the natural size. */
function scaled(widthPt: number, heightPt: number, zoom: number): { width: number; height: number } {
  return { width: widthPt * PT_TO_PX * (zoom / 100), height: heightPt * PT_TO_PX * (zoom / 100) };
}

/** Desktop viewport → the workspace box a laptop user actually gets. */
function desktop(viewportWidth: number, viewportHeight: number): { w: number; h: number } {
  return { w: viewportWidth, h: viewportHeight - DESKTOP_CHROME_PX };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('naturalPageSizePt', () => {
  it('uses the slide size for presentations', () => {
    expect(naturalPageSizePt(presentation(1920, 1080))).toEqual({ widthPt: 1920, heightPt: 1080 });
  });

  it('takes the largest page across a PDF, so one oversized page sets the fit', () => {
    expect(
      naturalPageSizePt(
        pdf([
          [612, 792],
          [842, 1191],
          [595, 842],
        ]),
      ),
    ).toEqual({ widthPt: 842, heightPt: 1191 });
  });

  it('falls back to US Letter portrait for a flow document without sections', () => {
    expect(naturalPageSizePt({ kind: 'flow', sections: [] } as unknown as OfficeDocumentIR)).toEqual({
      widthPt: 612,
      heightPt: 792,
    });
  });
});

describe('computeSmartFitZoom — desktop / laptop', () => {
  for (const [vw, vh] of [
    [1440, 900],
    [1920, 1080],
    [1280, 720],
  ] as const) {
    const ws = desktop(vw, vh);

    describe(`${vw}×${vh} (workspace ${ws.w}×${ws.h})`, () => {
      it('keeps portrait Letter and A4 pages at 100%, within 860px', () => {
        const letter = computeSmartFitZoom(flow(612, 792), ws.w, ws.h);
        const a4 = computeSmartFitZoom(flow(595, 842), ws.w, ws.h);
        expect(letter).toBe(DEFAULT_ZOOM);
        expect(a4).toBe(DEFAULT_ZOOM);
        expect(scaled(612, 792, letter).width).toBeLessThanOrEqual(860);
        expect(scaled(595, 842, a4).width).toBeLessThanOrEqual(860);
      });

      it('shrinks an oversized A3 poster page to at most 860px wide', () => {
        const zoom = computeSmartFitZoom(flow(842, 1191), ws.w, ws.h);
        expect(zoom).toBeLessThan(DEFAULT_ZOOM);
        expect(scaled(842, 1191, zoom).width).toBeLessThanOrEqual(860);
      });

      it('caps a 960pt widescreen PPTX slide at 1020px wide and fits its height', () => {
        const zoom = computeSmartFitZoom(presentation(960, 540), ws.w, ws.h);
        const s = scaled(960, 540, zoom);
        expect(s.width).toBeLessThanOrEqual(1020);
        expect(s.height).toBeLessThanOrEqual(Math.max(320, ws.h - 120));
      });

      it('caps a 1920pt Keynote slide at 1020px wide and fits its height (no wall-to-wall stretch)', () => {
        const zoom = computeSmartFitZoom(presentation(1920, 1080), ws.w, ws.h);
        const s = scaled(1920, 1080, zoom);
        expect(s.width).toBeLessThanOrEqual(1020);
        expect(s.height).toBeLessThanOrEqual(Math.max(320, ws.h - 120));
      });

      it('caps a landscape slide-aspect XPS page (720×540pt) at 960px wide and fits its height', () => {
        const zoom = computeSmartFitZoom(flow(720, 540), ws.w, ws.h);
        const s = scaled(720, 540, zoom);
        expect(s.width).toBeLessThanOrEqual(960);
        expect(s.height).toBeLessThanOrEqual(Math.max(420, ws.h - 96));
      });

      it('never upscales above 100%', () => {
        expect(computeSmartFitZoom(presentation(480, 270), ws.w, ws.h)).toBe(DEFAULT_ZOOM);
      });
    });
  }

  it('skips the vertical constraint when the workspace height is unknown', () => {
    // 960pt slide, width-limited only: min(1020 / 1280) = 79%.
    expect(computeSmartFitZoom(presentation(960, 540), 1440, 0)).toBe(79);
  });

  it('caps a landscape Letter page (11×8.5in = 1056px) at the 960px desktop landscape cap', () => {
    // min(1920 − 64, 960) / 1056 = 90.9% ⇒ 90%.
    const zoom = computeSmartFitZoom(flow(792, 612), 1920, 944);
    expect(zoom).toBe(90);
    expect(scaled(792, 612, zoom).width).toBeLessThanOrEqual(960);
  });
});

describe('computeSmartFitZoom — phones (390×844 and 375×667)', () => {
  for (const [vw, vh] of [
    [390, 844],
    [375, 667],
  ] as const) {
    describe(`${vw}×${vh}`, () => {
      it('scales a 1920pt Keynote slide to ~14% so its scaled width fits the phone (≤ 362px at 390)', () => {
        const zoom = computeSmartFitZoom(presentation(1920, 1080), vw, vh);
        const s = scaled(1920, 1080, zoom);
        expect(zoom).toBeLessThanOrEqual(14);
        expect(zoom).toBeGreaterThanOrEqual(13);
        expect(s.width).toBeLessThanOrEqual(vw - 28);
      });

      it('scales a 960pt PPTX slide to ~28% with zero overflow', () => {
        const zoom = computeSmartFitZoom(presentation(960, 540), vw, vh);
        expect(zoom).toBeGreaterThanOrEqual(26);
        expect(scaled(960, 540, zoom).width).toBeLessThanOrEqual(vw - 28);
      });

      it('scales a Letter PDF page to ~44% with zero overflow', () => {
        const zoom = computeSmartFitZoom(pdf([[612, 792]]), vw, vh);
        expect(zoom).toBeGreaterThanOrEqual(43);
        expect(zoom).toBeLessThanOrEqual(45);
        expect(scaled(612, 792, zoom).width).toBeLessThanOrEqual(vw - 24);
      });

      it('scales a portrait A4 DOCX page with zero overflow', () => {
        const zoom = computeSmartFitZoom(flow(595, 842), vw, vh);
        expect(scaled(595, 842, zoom).width).toBeLessThanOrEqual(vw - 24);
      });

      it('ignores height on phones, so a tall page still fits the width', () => {
        const withHeight = computeSmartFitZoom(flow(612, 792), vw, vh);
        const noHeight = computeSmartFitZoom(flow(612, 792), vw, 0);
        expect(withHeight).toBe(noHeight);
      });
    });
  }

  it('floors the fit zoom at 10% for absurdly wide content instead of forcing a 28% overflow', () => {
    expect(computeSmartFitZoom(presentation(1920, 1080), 200, 600)).toBe(MIN_FIT_ZOOM);
    expect(MIN_FIT_ZOOM).toBe(10);
  });
});

describe('stepZoomValue below the 40% ladder', () => {
  it('steps up from a phone fit zoom one rung at a time instead of jumping to 40%', () => {
    expect(stepZoomValue(14, 1)).toBe(15);
    expect(stepZoomValue(15, 1)).toBe(20);
    expect(stepZoomValue(30, 1)).toBe(40);
  });

  it('steps down toward the 10% floor and stops there', () => {
    expect(stepZoomValue(14, -1)).toBe(10);
    expect(stepZoomValue(35, -1)).toBe(30);
    expect(stepZoomValue(10, -1)).toBe(10);
  });

  it('leaves the existing ladder unchanged at and above 40%', () => {
    expect(stepZoomValue(40, -1)).toBe(40);
    expect(stepZoomValue(100, 1)).toBe(115);
    expect(stepZoomValue(100, -1)).toBe(90);
    expect(stepZoomValue(200, 1)).toBe(200);
  });
});

describe('initialRenderMode for presentations', () => {
  it('opens slides in Slides (paginated) on desktop', () => {
    expect(initialRenderMode(presentation(960, 540), undefined)).toBe('paginated');
  });

  it('opens slides in Slides, not Reader, on a phone, so they never draw at natural width', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    expect(initialRenderMode(presentation(1920, 1080), undefined)).toBe('paginated');
    expect(initialRenderMode(flow(612, 792), undefined)).toBe('reflow');
  });

  it('ignores a reflow URL for slides, since the Reader toggle is hidden for them and could not switch back', () => {
    expect(initialRenderMode(presentation(960, 540), { mode: 'reflow' })).toBe('paginated');
  });
});
