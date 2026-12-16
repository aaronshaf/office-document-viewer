/**
 * Read Aloud: a zero-dependency controller around the Web Speech API (`speechSynthesis`) that narrates the
 * document in Structure order. It is SSR / jsdom / headless safe: when `speechSynthesis` is missing every
 * method degrades to a no-op (`play()` returns `false` and the state becomes `unsupported`); nothing throws.
 *
 * `buildReadingQueue` walks the same Structure tree the Structure view shows, so the item that is being spoken
 * maps 1:1 onto a tree row and onto the rendered element (via the node's anchor selectors).
 */
import {
  buildStructureTree,
  type StructureNode,
  type StructureTreeSummary,
} from './structureTree';
import type { OfficeDocumentIR } from '@office-document-viewer/core';

export const READ_ALOUD_MIN_RATE = 0.75;
export const READ_ALOUD_MAX_RATE = 2;
export const READ_ALOUD_RATES: readonly number[] = [1, 1.25, 1.5, 2];

export type ReadingItemKind =
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'table'
  | 'figure'
  | 'math'
  | 'footnote'
  | 'form';

export interface ReadingItem {
  /** Position in the queue (0-based). */
  readonly index: number;
  /** `StructureNode.id` of the node that is spoken (stable key for highlighting). */
  readonly nodeId: string;
  readonly kind: ReadingItemKind;
  readonly level?: number;
  /** Full text that is spoken (labels included, e.g. "Heading level 2: Methods"). */
  readonly text: string;
  /** Speech-sized chunks of `text` (Chrome stalls on very long utterances). */
  readonly chunks: readonly string[];
  readonly node: StructureNode;
}

/** Spoken labels. Defaults are English; the UI passes translations. */
export interface ReadAloudLabels {
  readonly heading: string;
  readonly table: string;
  readonly tableSummary: (rows: string, cols: string) => string;
  readonly figure: string;
  readonly figureNoAlt: string;
  readonly math: string;
  readonly footnote: string;
  readonly form: string;
}

export const DEFAULT_READ_ALOUD_LABELS: ReadAloudLabels = {
  heading: 'Heading level',
  table: 'Table',
  tableSummary: (rows, cols) => `${rows} rows, ${cols} columns`,
  figure: 'Figure',
  figureNoAlt: 'Figure without description',
  math: 'Equation',
  footnote: 'Footnote',
  form: 'Form field',
};

// Private-use glyph placeholders, zero-width marks and soft hyphens are noise for a speech engine.
const NOISE_RE = /[-￰-￿​-‏⁠﻿­]/g;
const PLACEHOLDER_RE = /^\((?:empty [a-z ]+|no alt text|chart)\)$/i;
const MAX_CHUNK_CHARS = 220;

export function cleanSpokenText(text: string): string {
  return text.replace(NOISE_RE, '').replace(/\s+/g, ' ').trim();
}

/** Splits text into sentence-aligned chunks of at most `max` characters. */
export function splitSpeechChunks(text: string, max: number = MAX_CHUNK_CHARS): string[] {
  const clean = cleanSpokenText(text);
  if (clean === '') return [];
  if (clean.length <= max) return [clean];
  const sentences = clean.split(/(?<=[.!?。！？؟])\s+/);
  const chunks: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current !== '') chunks.push(current);
    current = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > max) {
      flush();
      let piece = '';
      for (const word of sentence.split(' ')) {
        if (piece !== '' && piece.length + 1 + word.length > max) {
          chunks.push(piece);
          piece = word;
        } else {
          piece = piece === '' ? word : `${piece} ${word}`;
        }
      }
      if (piece !== '') chunks.push(piece);
      continue;
    }
    if (current !== '' && current.length + 1 + sentence.length > max) flush();
    current = current === '' ? sentence : `${current} ${sentence}`;
  }
  flush();
  return chunks;
}

/** Spoken form of an equation: its readable fallback text (private-use glyphs and spacing normalised). */
export function spokenMathText(fallbackText: string): string {
  return cleanSpokenText(fallbackText.replace(/−/g, '-'));
}

function tableSummary(node: StructureNode, labels: ReadAloudLabels): string {
  const dims = /^(\d+)\s*[×x]\s*(\d+)$/.exec(node.meta?.[0] ?? '');
  const summary = dims === null ? '' : labels.tableSummary(dims[1]!, dims[2]!);
  const caption = node.meta?.find((m) => m.startsWith('caption: '))?.slice('caption: '.length);
  const parts = [caption !== undefined ? cleanSpokenText(caption) : '', summary].filter((p) => p !== '');
  return parts.join('. ');
}

interface Flat {
  readonly node: StructureNode;
  readonly order: number;
}

function speakable(node: StructureNode, labels: ReadAloudLabels): Omit<ReadingItem, 'index' | 'chunks' | 'node'> | null {
  let name = cleanSpokenText(node.name);
  if (node.category === 'paragraph' || node.category === 'list') {
    // Inline figures are spoken as their own item, so keep their alt text out of the surrounding prose.
    for (const child of node.children) {
      if (child.category === 'figure' && !child.issues?.includes('missing-alt')) {
        const alt = cleanSpokenText(child.name);
        if (alt !== '') name = cleanSpokenText(name.replace(alt, ' '));
      }
    }
  }
  const usable = name !== '' && !PLACEHOLDER_RE.test(name);
  switch (node.category) {
    case 'heading':
      if (!usable) return null;
      return {
        nodeId: node.id,
        kind: 'heading',
        ...(node.level !== undefined ? { level: node.level } : {}),
        text: `${labels.heading} ${node.level ?? 1}: ${name}`,
      };
    case 'paragraph':
      if (!usable || node.role === 'group') return null;
      return { nodeId: node.id, kind: 'paragraph', text: name };
    case 'list':
      if (!usable) return null;
      return { nodeId: node.id, kind: 'list', text: name };
    case 'table': {
      const summary = tableSummary(node, labels);
      return {
        nodeId: node.id,
        kind: 'table',
        text: summary === '' ? labels.table : `${labels.table}: ${summary}`,
      };
    }
    case 'figure':
      return {
        nodeId: node.id,
        kind: 'figure',
        text:
          usable && !node.issues?.includes('missing-alt')
            ? `${labels.figure}: ${name}`
            : labels.figureNoAlt,
      };
    case 'math':
      if (!usable) return null;
      return { nodeId: node.id, kind: 'math', text: `${labels.math}: ${spokenMathText(name)}` };
    case 'footnote':
      // Only note bodies; reference marks and speaker-note stubs are skipped.
      if (!usable || node.badge === 'Note ref' || node.badge === 'Notes') return null;
      return { nodeId: node.id, kind: 'footnote', text: `${labels.footnote}: ${name}` };
    case 'form':
      if (!usable) return null;
      return { nodeId: node.id, kind: 'form', text: `${labels.form}: ${name}` };
    default:
      return null;
  }
}

/** Category subtrees whose children are already part of the parent's spoken text. */
function descendInto(node: StructureNode): boolean {
  if (node.category === 'table') return false;
  if (node.category === 'math') return false;
  return true;
}

function isTree(value: OfficeDocumentIR | StructureTreeSummary): value is StructureTreeSummary {
  return typeof value === 'object' && value !== null && 'root' in value && 'counts' in value;
}

/**
 * Builds the narration queue in document order. Prose, headings (with level), figure alt text, equation
 * fallback text and table captions/dimensions are spoken; links, artifacts and table cells are not.
 * With `startNodeId`, the queue begins at that node (or the first speakable item after it).
 */
export function buildReadingQueue(
  doc: OfficeDocumentIR | StructureTreeSummary,
  startNodeId?: string,
  labels: ReadAloudLabels = DEFAULT_READ_ALOUD_LABELS,
  title?: string,
): ReadingItem[] {
  const summary = isTree(doc) ? doc : buildStructureTree(doc, title);
  const flat: Flat[] = [];
  const raw: { item: Omit<ReadingItem, 'index' | 'chunks'>; order: number }[] = [];
  let counter = 0;
  const walk = (node: StructureNode): void => {
    const order = counter;
    counter += 1;
    flat.push({ node, order });
    const spoken = speakable(node, labels);
    if (spoken !== null) raw.push({ item: { ...spoken, node }, order });
    if (descendInto(node)) for (const child of node.children) walk(child);
  };
  walk(summary.root);

  let startOrder = 0;
  if (startNodeId !== undefined) {
    const found = flat.find((f) => f.node.id === startNodeId);
    if (found !== undefined) startOrder = found.order;
  }
  const items: ReadingItem[] = [];
  for (const { item, order } of raw) {
    if (order < startOrder) continue;
    const chunks = splitSpeechChunks(item.text);
    if (chunks.length === 0) continue;
    items.push({ ...item, index: items.length, chunks });
  }
  return items;
}

// ---------------------------------------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------------------------------------

export type ReadAloudState = 'idle' | 'playing' | 'paused' | 'unsupported';
export type ReadAloudStatus = 'unsupported' | 'empty' | 'ended' | 'error';

/** The subset of `SpeechSynthesis` that the controller drives (injectable for tests). */
export interface SpeechSynthesisLike {
  speak(utterance: SpeechUtteranceLike): void;
  cancel(): void;
  pause(): void;
  resume(): void;
}

export interface SpeechUtteranceLike {
  text?: string;
  rate: number;
  lang: string;
  onend: ((event: unknown) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

export interface ReadAloudOptions {
  readonly queue: readonly ReadingItem[];
  readonly rate?: number;
  /** BCP-47 language for the voice (defaults to the engine's choice). */
  readonly lang?: string;
  readonly synth?: SpeechSynthesisLike | null;
  readonly createUtterance?: (text: string) => SpeechUtteranceLike;
  readonly onItemChange?: (item: ReadingItem | null, index: number) => void;
  readonly onStateChange?: (state: ReadAloudState) => void;
  readonly onStatus?: (status: ReadAloudStatus) => void;
}

export interface ReadAloudController {
  readonly supported: boolean;
  getState(): ReadAloudState;
  getRate(): number;
  getIndex(): number;
  getQueue(): readonly ReadingItem[];
  /** Replaces the queue (stops any speech). */
  setQueue(queue: readonly ReadingItem[]): void;
  /** Starts at a queue index or `StructureNode.id`; resumes when paused and called without arguments. */
  play(from?: number | string): boolean;
  pause(): void;
  resume(): void;
  toggle(): boolean;
  stop(): void;
  next(): boolean;
  prev(): boolean;
  nextHeading(): boolean;
  prevHeading(): boolean;
  /** Clamps to 0.75–2 and returns the applied rate. */
  setRate(rate: number): number;
  destroy(): void;
}

export function clampReadAloudRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(READ_ALOUD_MAX_RATE, Math.max(READ_ALOUD_MIN_RATE, rate));
}

interface SpeechGlobals {
  readonly speechSynthesis?: SpeechSynthesisLike;
  readonly SpeechSynthesisUtterance?: new (text: string) => SpeechUtteranceLike;
}

function speechGlobals(): SpeechGlobals {
  return globalThis as unknown as SpeechGlobals;
}

export function isSpeechSynthesisSupported(): boolean {
  const g = speechGlobals();
  return (
    typeof g.speechSynthesis === 'object' &&
    g.speechSynthesis !== null &&
    typeof g.SpeechSynthesisUtterance === 'function'
  );
}

export function createReadAloudController(options: ReadAloudOptions): ReadAloudController {
  const g = speechGlobals();
  const synth: SpeechSynthesisLike | null =
    options.synth !== undefined
      ? options.synth
      : isSpeechSynthesisSupported()
        ? (g.speechSynthesis ?? null)
        : null;
  const make: ((text: string) => SpeechUtteranceLike) | null =
    options.createUtterance ??
    (typeof g.SpeechSynthesisUtterance === 'function'
      ? (text) => new (g.SpeechSynthesisUtterance as new (t: string) => SpeechUtteranceLike)(text)
      : null);
  const supported = synth !== null && make !== null;

  let queue: readonly ReadingItem[] = options.queue;
  let rate = clampReadAloudRate(options.rate ?? 1);
  let state: ReadAloudState = supported ? 'idle' : 'unsupported';
  let index = -1;
  let chunkIndex = 0;
  let generation = 0;
  let restartOnResume = false;

  const setState = (next: ReadAloudState): void => {
    if (state === next) return;
    state = next;
    options.onStateChange?.(next);
  };
  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // A misbehaving engine must never break the viewer.
    }
  };
  const emitItem = (): void => {
    const item = index >= 0 ? (queue[index] ?? null) : null;
    options.onItemChange?.(item, index);
  };

  const cancelSpeech = (): void => {
    generation += 1;
    if (synth !== null) safe(() => synth.cancel());
  };

  const finish = (status: ReadAloudStatus): void => {
    cancelSpeech();
    index = -1;
    chunkIndex = 0;
    restartOnResume = false;
    if (supported) setState('idle');
    emitItem();
    options.onStatus?.(status);
  };

  const speakChunk = (gen: number): void => {
    if (gen !== generation || synth === null || make === null) return;
    const item = queue[index];
    if (item === undefined) {
      finish('ended');
      return;
    }
    const chunk = item.chunks[chunkIndex];
    if (chunk === undefined) {
      if (index + 1 < queue.length) {
        startItem(index + 1);
      } else {
        finish('ended');
      }
      return;
    }
    safe(() => {
      const utterance = make(chunk);
      utterance.rate = rate;
      if (options.lang !== undefined) utterance.lang = options.lang;
      utterance.onend = () => {
        if (gen !== generation) return;
        chunkIndex += 1;
        speakChunk(gen);
      };
      utterance.onerror = (event) => {
        if (gen !== generation) return;
        if (event?.error === 'canceled' || event?.error === 'interrupted') return;
        finish('error');
      };
      synth.speak(utterance);
    });
  };

  function startItem(target: number): void {
    if (synth === null) return;
    cancelSpeech();
    index = target;
    chunkIndex = 0;
    restartOnResume = false;
    setState('playing');
    emitItem();
    speakChunk(generation);
  }

  const indexOfNode = (nodeId: string): number => queue.findIndex((q) => q.nodeId === nodeId);

  const jumpHeading = (direction: 1 | -1): boolean => {
    if (!supported || queue.length === 0) return false;
    const from = index < 0 ? (direction === 1 ? -1 : queue.length) : index;
    for (let i = from + direction; i >= 0 && i < queue.length; i += direction) {
      if (queue[i]!.kind === 'heading') {
        startItem(i);
        return true;
      }
    }
    return false;
  };

  const controller: ReadAloudController = {
    supported,
    getState: () => state,
    getRate: () => rate,
    getIndex: () => index,
    getQueue: () => queue,
    setQueue(next) {
      if (supported && state !== 'idle') {
        cancelSpeech();
        index = -1;
        chunkIndex = 0;
        setState('idle');
        emitItem();
      }
      queue = next;
    },
    play(from) {
      if (!supported) {
        options.onStatus?.('unsupported');
        return false;
      }
      if (from === undefined && state === 'paused') {
        controller.resume();
        return true;
      }
      if (queue.length === 0) {
        options.onStatus?.('empty');
        return false;
      }
      const target =
        typeof from === 'number'
          ? Math.max(0, Math.min(queue.length - 1, Math.floor(from)))
          : typeof from === 'string'
            ? Math.max(0, indexOfNode(from))
            : 0;
      startItem(target);
      return true;
    },
    pause() {
      if (!supported || state !== 'playing' || synth === null) return;
      safe(() => synth.pause());
      setState('paused');
    },
    resume() {
      if (!supported || state !== 'paused' || synth === null) return;
      setState('playing');
      if (restartOnResume) {
        restartOnResume = false;
        cancelSpeech();
        safe(() => synth.resume());
        speakChunk(generation);
      } else {
        safe(() => synth.resume());
      }
    },
    toggle() {
      if (state === 'playing') {
        controller.pause();
        return true;
      }
      return controller.play();
    },
    stop() {
      if (!supported) return;
      const wasActive = state !== 'idle';
      cancelSpeech();
      index = -1;
      chunkIndex = 0;
      restartOnResume = false;
      setState('idle');
      if (wasActive) emitItem();
    },
    next() {
      if (!supported || queue.length === 0) return false;
      const target = index + 1;
      if (target >= queue.length) return false;
      startItem(target);
      return true;
    },
    prev() {
      if (!supported || queue.length === 0) return false;
      const target = index <= 0 ? 0 : index - 1;
      startItem(target);
      return true;
    },
    nextHeading: () => jumpHeading(1),
    prevHeading: () => jumpHeading(-1),
    setRate(next) {
      rate = clampReadAloudRate(next);
      if (supported && index >= 0) {
        if (state === 'playing') {
          // Restart the current chunk at the new rate.
          cancelSpeech();
          speakChunk(generation);
        } else if (state === 'paused') {
          restartOnResume = true;
        }
      }
      return rate;
    },
    destroy() {
      if (supported) {
        cancelSpeech();
        state = 'idle';
      }
      index = -1;
    },
  };
  return controller;
}
