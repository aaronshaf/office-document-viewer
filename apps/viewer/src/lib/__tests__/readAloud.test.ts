import { describe, expect, it, vi } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
} from '@office-document-viewer/core';
import {
  READ_ALOUD_MAX_RATE,
  READ_ALOUD_MIN_RATE,
  buildReadingQueue,
  clampReadAloudRate,
  cleanSpokenText,
  createReadAloudController,
  isSpeechSynthesisSupported,
  spokenMathText,
  splitSpeechChunks,
  type ReadingItem,
  type SpeechSynthesisLike,
  type SpeechUtteranceLike,
} from '../readAloud';

const text = (t: string): InlineNode => ({ kind: 'text', text: t, style: {} });
const para = (children: InlineNode[], extra: Partial<ParagraphBlock> = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children,
  ...extra,
});
const heading = (level: 1 | 2 | 3, t: string): ParagraphBlock => para([text(t)], { headingLevel: level });

function flowDoc(blocks: BlockNode[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: { title: 'Doc' },
    fonts: [],
    detectedScripts: [],
    assets: { img: { id: 'img', mimeType: 'image/png', bytes: new Uint8Array([1]) } },
    diagnostics: [],
    sections: [{ id: 's1', pageSetup: {} as never, blocks }],
    footnotes: {},
  };
}

const MATHML = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>';

const DOC = flowDoc([
  heading(1, 'Overview'),
  para([text('First paragraph.')]),
  para([{ kind: 'image', assetId: 'img', alt: 'Bar chart of revenue', widthPt: 1, heightPt: 1 }]),
  para([{ kind: 'image', assetId: 'img', alt: '', widthPt: 1, heightPt: 1 }]),
  para([{ kind: 'math', display: 'block', mathml: MATHML, fallbackText: 'E = mc^2' }]),
  {
    kind: 'table',
    columnWidthsPt: [10, 10],
    caption: 'Quarterly results',
    rows: [
      {
        isHeader: true,
        cantSplit: false,
        cells: [
          { colSpan: 1, rowSpan: 1, blocks: [para([text('Cell text that must not be spoken')])] },
          { colSpan: 1, rowSpan: 1, blocks: [para([text('B')])] },
        ],
      },
    ],
  },
  heading(2, 'Details'),
  para([text('Second paragraph.')]),
]);

class FakeSynth implements SpeechSynthesisLike {
  readonly spoken: SpeechUtteranceLike[] = [];
  cancelCount = 0;
  paused = false;
  speak(u: SpeechUtteranceLike): void {
    this.spoken.push(u);
  }
  cancel(): void {
    this.cancelCount += 1;
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  /** Finishes the most recent utterance as the engine would. */
  finishLast(): void {
    const u = this.spoken[this.spoken.length - 1];
    u?.onend?.({});
  }
}

const makeUtterance = (t: string): SpeechUtteranceLike => ({ text: t, rate: 1, lang: '', onend: null, onerror: null });

function controller(queue: readonly ReadingItem[], synth: FakeSynth | null = new FakeSynth()) {
  const items: (ReadingItem | null)[] = [];
  const states: string[] = [];
  const statuses: string[] = [];
  const c = createReadAloudController({
    queue,
    synth,
    createUtterance: makeUtterance,
    onItemChange: (item) => items.push(item),
    onStateChange: (s) => states.push(s),
    onStatus: (s) => statuses.push(s),
  });
  return { c, synth, items, states, statuses };
}

describe('buildReadingQueue', () => {
  const queue = buildReadingQueue(DOC);

  it('speaks headings with level, prose, figure alt, equations and table captions — not table cells', () => {
    expect(queue.map((q) => q.text)).toEqual([
      'Heading level 1: Overview',
      'First paragraph.',
      'Figure: Bar chart of revenue',
      'Figure without description',
      'Equation: E = mc^2',
      'Table: Quarterly results. 1 rows, 2 columns',
      'Heading level 2: Details',
      'Second paragraph.',
    ]);
    expect(queue.map((q) => q.kind)).toEqual([
      'heading', 'paragraph', 'figure', 'figure', 'math', 'table', 'heading', 'paragraph',
    ]);
    expect(queue.map((q) => q.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('starts at a node id (or the first speakable item after it)', () => {
    const full = buildReadingQueue(DOC);
    const details = full.find((q) => q.text.includes('Details'))!;
    const fromDetails = buildReadingQueue(DOC, details.nodeId);
    expect(fromDetails.map((q) => q.text)).toEqual(['Heading level 2: Details', 'Second paragraph.']);
    expect(fromDetails[0]?.index).toBe(0);
    // A non-speakable node (the section) begins at its first speakable descendant.
    expect(buildReadingQueue(DOC, 's1')[0]?.text).toBe('Heading level 1: Overview');
  });

  it('accepts translated labels', () => {
    const q = buildReadingQueue(DOC, undefined, {
      heading: 'Überschrift Ebene',
      table: 'Tabelle',
      tableSummary: (r, c) => `${r} Zeilen, ${c} Spalten`,
      figure: 'Abbildung',
      figureNoAlt: 'Abbildung ohne Beschreibung',
      math: 'Formel',
      footnote: 'Fußnote',
      form: 'Feld',
    });
    expect(q[0]?.text).toBe('Überschrift Ebene 1: Overview');
    expect(q[3]?.text).toBe('Abbildung ohne Beschreibung');
    expect(q[5]?.text).toBe('Tabelle: Quarterly results. 1 Zeilen, 2 Spalten');
  });
});

describe('speech text helpers', () => {
  it('strips private-use glyphs and zero-width noise', () => {
    expect(cleanSpokenText('ab​  c­d')).toBe('ab cd');
    expect(spokenMathText('x − 1')).toBe('x - 1');
  });

  it('splits long text on sentence boundaries into chunks under the limit', () => {
    const sentence = 'This is a reasonably long sentence about nothing in particular.';
    const long = Array.from({ length: 12 }, () => sentence).join(' ');
    const chunks = splitSpeechChunks(long, 200);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
    expect(chunks.join(' ')).toBe(long);
    expect(splitSpeechChunks('short')).toEqual(['short']);
    expect(splitSpeechChunks('   ')).toEqual([]);
    const noBreaks = splitSpeechChunks('word '.repeat(100).trim(), 50);
    for (const c of noBreaks) expect(c.length).toBeLessThanOrEqual(50);
  });

  it('clamps the rate to 0.75–2', () => {
    expect(clampReadAloudRate(0.1)).toBe(READ_ALOUD_MIN_RATE);
    expect(clampReadAloudRate(9)).toBe(READ_ALOUD_MAX_RATE);
    expect(clampReadAloudRate(1.25)).toBe(1.25);
    expect(clampReadAloudRate(Number.NaN)).toBe(1);
  });
});

describe('createReadAloudController', () => {
  const queue = buildReadingQueue(DOC);

  it('degrades gracefully without speechSynthesis (never throws)', () => {
    expect(isSpeechSynthesisSupported()).toBe(false);
    const { c, statuses, items } = controller(queue, null);
    expect(c.supported).toBe(false);
    expect(c.getState()).toBe('unsupported');
    expect(c.play()).toBe(false);
    expect(() => {
      c.pause();
      c.resume();
      c.stop();
      c.next();
      c.prev();
      c.nextHeading();
      c.prevHeading();
      c.setRate(2);
      c.destroy();
    }).not.toThrow();
    expect(statuses).toContain('unsupported');
    expect(items).toEqual([]);
  });

  it('plays items in order, reporting each item and ending cleanly', () => {
    const { c, synth, items, states, statuses } = controller(queue.slice(0, 2));
    expect(c.play()).toBe(true);
    expect(c.getState()).toBe('playing');
    expect(items[0]?.nodeId).toBe(queue[0]?.nodeId);
    expect(synth!.spoken[0]?.text).toBe('Heading level 1: Overview');
    synth!.finishLast();
    expect(items[1]?.nodeId).toBe(queue[1]?.nodeId);
    expect(synth!.spoken[1]?.text).toBe('First paragraph.');
    synth!.finishLast();
    expect(c.getState()).toBe('idle');
    expect(states).toEqual(['playing', 'idle']);
    expect(statuses).toEqual(['ended']);
    expect(items[items.length - 1]).toBeNull();
  });

  it('pauses, resumes and stops', () => {
    const { c, synth } = controller(queue);
    c.play();
    c.pause();
    expect(c.getState()).toBe('paused');
    expect(synth!.paused).toBe(true);
    c.resume();
    expect(c.getState()).toBe('playing');
    expect(synth!.paused).toBe(false);
    c.stop();
    expect(c.getState()).toBe('idle');
    expect(c.getIndex()).toBe(-1);
    // A stale `end` from the cancelled utterance must not advance playback.
    const before = synth!.spoken.length;
    synth!.spoken[before - 1]?.onend?.({});
    expect(synth!.spoken.length).toBe(before);
  });

  it('toggle plays, pauses and resumes', () => {
    const { c } = controller(queue);
    c.toggle();
    expect(c.getState()).toBe('playing');
    c.toggle();
    expect(c.getState()).toBe('paused');
    c.toggle();
    expect(c.getState()).toBe('playing');
  });

  it('jumps between headings in both directions', () => {
    const { c, items } = controller(queue);
    c.play(1);
    expect(c.nextHeading()).toBe(true);
    expect(items[items.length - 1]?.text).toBe('Heading level 2: Details');
    expect(c.nextHeading()).toBe(false);
    expect(c.prevHeading()).toBe(true);
    expect(items[items.length - 1]?.text).toBe('Heading level 1: Overview');
    expect(c.prevHeading()).toBe(false);
  });

  it('starts at a node id and steps with next / prev', () => {
    const { c, items } = controller(queue);
    c.play(queue[6]!.nodeId);
    expect(c.getIndex()).toBe(6);
    expect(c.next()).toBe(true);
    expect(c.getIndex()).toBe(7);
    expect(c.next()).toBe(false);
    expect(c.prev()).toBe(true);
    expect(items[items.length - 1]?.index).toBe(6);
  });

  it('applies the rate to new and in-flight utterances', () => {
    const { c, synth } = controller(queue);
    expect(c.setRate(1.5)).toBe(1.5);
    c.play();
    expect(synth!.spoken[0]?.rate).toBe(1.5);
    expect(c.setRate(5)).toBe(2);
    const last = synth!.spoken[synth!.spoken.length - 1]!;
    expect(last.rate).toBe(2);
    expect(last.text).toBe('Heading level 1: Overview');
  });

  it('reports an empty queue and surfaces engine errors without throwing', () => {
    const empty = controller([]);
    expect(empty.c.play()).toBe(false);
    expect(empty.statuses).toEqual(['empty']);

    const { c, synth, statuses } = controller(queue);
    c.play();
    synth!.spoken[0]!.onerror?.({ error: 'canceled' });
    expect(c.getState()).toBe('playing');
    synth!.spoken[0]!.onerror?.({ error: 'synthesis-failed' });
    expect(c.getState()).toBe('idle');
    expect(statuses).toEqual(['error']);

    const throwing: SpeechSynthesisLike = {
      speak: vi.fn(() => {
        throw new Error('boom');
      }),
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
    };
    const t = createReadAloudController({ queue, synth: throwing, createUtterance: makeUtterance });
    expect(() => t.play()).not.toThrow();
  });
});
