/** Unicode script buckets reported in `FlowDocumentIR.detectedScripts`. */
export const SCRIPT_ORDER = [
  'Latin',
  'Greek',
  'Cyrillic',
  'Armenian',
  'Hebrew',
  'Arabic',
  'Devanagari',
  'Thai',
  'CJK',
  'Hangul',
  'Emoji',
] as const;

export type ScriptName = (typeof SCRIPT_ORDER)[number];

export function scriptOf(cp: number): ScriptName | undefined {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f && cp !== 0xd7 && cp !== 0xf7) || (cp >= 0x1e00 && cp <= 0x1eff)) return 'Latin';
  if ((cp >= 0x370 && cp <= 0x3ff) || (cp >= 0x1f00 && cp <= 0x1fff)) return 'Greek';
  if ((cp >= 0x400 && cp <= 0x52f) || (cp >= 0x1c80 && cp <= 0x1c8f) || (cp >= 0x2de0 && cp <= 0x2dff) || (cp >= 0xa640 && cp <= 0xa69f)) return 'Cyrillic';
  if (cp >= 0x530 && cp <= 0x58f) return 'Armenian';
  if ((cp >= 0x590 && cp <= 0x5ff) || (cp >= 0xfb1d && cp <= 0xfb4f)) return 'Hebrew';
  if ((cp >= 0x600 && cp <= 0x6ff) || (cp >= 0x750 && cp <= 0x77f) || (cp >= 0x8a0 && cp <= 0x8ff) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff)) return 'Arabic';
  if (cp >= 0x900 && cp <= 0x97f) return 'Devanagari';
  if (cp >= 0xe00 && cp <= 0xe7f) return 'Thai';
  if ((cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f) || (cp >= 0xac00 && cp <= 0xd7af)) return 'Hangul';
  if (
    (cp >= 0x2e80 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff66 && cp <= 0xff9f) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  ) {
    return 'CJK';
  }
  if ((cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x1f000 && cp <= 0x1f2ff)) return 'Emoji';
  return undefined;
}

/** Accumulates scripts seen in text; call `result()` for a stable-ordered list. */
export class ScriptDetector {
  private readonly seen = new Set<ScriptName>();

  add(text: string): void {
    if (this.seen.size === SCRIPT_ORDER.length) return;
    for (const ch of text) {
      const s = scriptOf(ch.codePointAt(0) as number);
      if (s !== undefined) this.seen.add(s);
    }
  }

  result(): string[] {
    return SCRIPT_ORDER.filter((s) => this.seen.has(s));
  }
}
