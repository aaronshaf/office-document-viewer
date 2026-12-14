import fc from 'fast-check';
import { strToU8, zipSync } from 'fflate';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { DocumentParseError } from '../../src/errors.js';
import {
  getPartBytes,
  getPartText,
  hasPart,
  normalizeEntryName,
  readArchive,
  tryGetPartText,
  type Archive,
  type ZipLimits,
} from '../../src/archive/zip.js';

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
//
// Archives are built with fflate's writer and, where a limit needs a lie that a real writer will not
// tell, by patching the central directory (fflate trusts the central directory sizes for its
// `filter` callback). Expectations are written from the named construction, never from the
// production branches.
// ---------------------------------------------------------------------------------------------

const KIB = 1024;
const MIB = 1024 * 1024;

/** What an attempt produced: a value, or the typed error (code, part, message) it threw. */
type Outcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly part: string | undefined; readonly message: string; readonly hasCause: boolean };

function attempt(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    if (error instanceof DocumentParseError) {
      return { ok: false, code: error.code, part: error.part, message: error.message, hasCause: error.cause !== undefined };
    }
    return { ok: false, code: `RAW:${error instanceof Error ? error.name : typeof error}`, part: undefined, message: String(error), hasCause: false };
  }
}

const threw = (code: string, message: string, part?: string, hasCause = false): Outcome => ({ ok: false, code, part, message, hasCause });
const returned = (value: unknown): Outcome => ({ ok: true, value });

function describeOutcome(o: Outcome | undefined): string {
  if (o === undefined) return 'no observation';
  return o.ok ? `returned ${JSON.stringify(o.value)}` : `threw ${o.code} ${JSON.stringify(o.message)} part=${String(o.part)} cause=${String(o.hasCause)}`;
}

function outcomeOf(observations: ReadonlyArray<Observation>, checkpoint: string): Outcome | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as Outcome | undefined;
}

function sameOutcome(checkpoint: string, actual: Outcome | undefined, expected: Outcome): Verdict {
  if (actual === undefined) return violation(checkpoint, 'driver produced no observation', 'one observation', { actual: undefined, expected: describeOutcome(expected) });
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    return violation(checkpoint, `${describeOutcome(actual)}; expected ${describeOutcome(expected)}`, 'exact outcome', {
      actual: describeOutcome(actual),
      expected: describeOutcome(expected),
    });
  }
  return pass;
}

const text = (s: string): Uint8Array => strToU8(s);

/** Histories are pure data: bytes are described, then materialised by the driver and by the model. */
type Blob = { readonly text: string } | { readonly fill: number; readonly size: number };
const t = (s: string): Blob => ({ text: s });
const f = (size: number, fill: number): Blob => ({ fill, size });
const z = (size: number): Blob => f(size, 0);
const EMPTY: Blob = t('');

function bytesOf(b: Blob): Uint8Array {
  return 'text' in b ? text(b.text) : new Uint8Array(b.size).fill(b.fill);
}

/** Short, comparable identity of a byte string (length and FNV-1a), so megabyte parts stay observable. */
function digest(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ (bytes[i] as number), 0x01000193) >>> 0;
  return `${bytes.length}:${h.toString(16)}`;
}

interface Forge {
  readonly name: string;
  readonly size?: number;
  readonly originalSize?: number;
}

/** How to build an input: a real ZIP (optionally with a lying central directory) or raw bytes, then optionally damaged. */
type ZipSpec =
  | { readonly kind: 'zip'; readonly entries: ReadonlyArray<readonly [string, Blob]>; readonly level: 0 | 6 | 9; readonly forge: readonly Forge[]; readonly keep?: number; readonly poke: ReadonlyArray<readonly [number, number]> }
  | { readonly kind: 'raw'; readonly length: number; readonly fill: number; readonly head: readonly number[] };

const zipOf = (entries: ReadonlyArray<readonly [string, Blob]>, level: 0 | 6 | 9 = 6, forge: readonly Forge[] = []): ZipSpec => ({ kind: 'zip', entries, level, forge, poke: [] });
const withForge = (spec: ZipSpec, ...more: Forge[]): ZipSpec => (spec.kind === 'zip' ? { ...spec, forge: [...spec.forge, ...more] } : spec);
const truncated = (spec: ZipSpec, keep: number): ZipSpec => (spec.kind === 'zip' ? { ...spec, keep } : spec);
const poked = (spec: ZipSpec, index: number, value: number): ZipSpec => (spec.kind === 'zip' ? { ...spec, poke: [...spec.poke, [index, value]] } : spec);
const rawBytes = (length: number, fill: number, head: readonly number[] = []): ZipSpec => ({ kind: 'raw', length, fill, head });

/** Patches the central-directory `compressed size` / `uncompressed size` of the entry called `name`. */
function forge(zip: Uint8Array, name: string, sizes: { readonly size?: number; readonly originalSize?: number }): Uint8Array {
  const out = zip.slice();
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i + 46 <= out.length; i++) {
    if (dv.getUint32(i, true) !== 0x02014b50) continue;
    const nameLen = dv.getUint16(i + 28, true);
    const entryName = new TextDecoder().decode(out.subarray(i + 46, i + 46 + nameLen));
    if (entryName !== name) continue;
    if (sizes.size !== undefined) dv.setUint32(i + 20, sizes.size, true);
    if (sizes.originalSize !== undefined) dv.setUint32(i + 24, sizes.originalSize, true);
    return out;
  }
  throw new Error(`no central-directory entry ${name}`);
}

function buildInput(spec: ZipSpec): Uint8Array {
  if (spec.kind === 'raw') {
    const out = new Uint8Array(spec.length).fill(spec.fill);
    spec.head.forEach((b, i) => {
      out[i] = b;
    });
    return out;
  }
  const entries: Record<string, Uint8Array> = {};
  for (const [name, data] of spec.entries) entries[name] = bytesOf(data);
  let zip = zipSync(entries, { level: spec.level });
  for (const fg of spec.forge) zip = forge(zip, fg.name, fg);
  for (const [index, value] of spec.poke) zip[index] = value;
  return spec.keep === undefined ? zip : zip.slice(0, spec.keep);
}

/** Compressed and uncompressed size of one entry as the central directory states them, to set a limit exactly on a boundary. */
function entrySizes(spec: ZipSpec, name: string): { readonly size: number; readonly originalSize: number } {
  const zip = buildInput(spec);
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 46 <= zip.length; i++) {
    if (dv.getUint32(i, true) !== 0x02014b50) continue;
    const nameLen = dv.getUint16(i + 28, true);
    if (new TextDecoder().decode(zip.subarray(i + 46, i + 46 + nameLen)) === name) {
      return { size: dv.getUint32(i + 20, true), originalSize: dv.getUint32(i + 24, true) };
    }
  }
  throw new Error(`no central-directory entry ${name}`);
}

/** Observable view of an Archive: part names with digests, the byte total and the lower-case index. */
function viewOf(a: Archive): unknown {
  return {
    parts: [...a.parts.entries()].map(([name, data]) => [name, digest(data)]),
    totalBytes: a.totalBytes,
    lowerIndex: [...a.lowerIndex.entries()],
  };
}

/** The view a correct reader must produce: parts in order, `totalBytes` their summed sizes. */
function viewFor(parts: ReadonlyArray<readonly [string, Blob]>, lowerIndex: ReadonlyArray<readonly [string, string]>): unknown {
  const bytes = parts.map(([n, b]) => [n, bytesOf(b)] as const);
  return {
    parts: bytes.map(([n, d]) => [n, digest(d)]),
    totalBytes: bytes.reduce((sum, [, d]) => sum + d.length, 0),
    lowerIndex,
  };
}

// ---------------------------------------------------------------------------------------------
// 1. Entry-name safety (generated)
//
// A name is assembled from named pieces. Which verdict it earns follows from the pieces used.
// ---------------------------------------------------------------------------------------------

type NamePlan =
  | { readonly kind: 'safe'; readonly segments: readonly string[]; readonly seps: readonly ('/' | '\\')[]; readonly trailingSlash: boolean }
  | { readonly kind: 'nul'; readonly before: string; readonly after: string }
  | { readonly kind: 'absolute'; readonly lead: '/' | '\\'; readonly rest: string }
  | { readonly kind: 'drive'; readonly letter: string; readonly rest: string; readonly sep: '/' | '\\' }
  | { readonly kind: 'dotdot'; readonly pre: readonly string[]; readonly post: readonly string[]; readonly sep: '/' | '\\' };

const arbSafeSegment = fc.oneof(
  { weight: 4, arbitrary: fc.stringMatching(/^[A-Za-z0-9_-]{1,6}$/) },
  { weight: 2, arbitrary: fc.constantFrom('.', '..a', 'a..', '...', '.hidden', 'a.b', '[Content_Types].xml', 'x y', 'é') },
);
const arbSep = fc.constantFrom<'/' | '\\'>('/', '\\');
const arbPlainWord = fc.stringMatching(/^[A-Za-z0-9_-]{1,6}$/);

const arbNamePlan: fc.Arbitrary<NamePlan> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('safe' as const),
      segments: fc.array(arbSafeSegment, { minLength: 1, maxLength: 4 }),
      seps: fc.array(arbSep, { minLength: 4, maxLength: 4 }),
      trailingSlash: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('nul' as const), before: arbPlainWord, after: fc.oneof(fc.constant(''), arbPlainWord) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('absolute' as const), lead: arbSep, rest: arbPlainWord }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('drive' as const),
      letter: fc.constantFrom(...'abcxyzABCXYZ'.split('')),
      rest: fc.oneof(fc.constant(''), arbPlainWord),
      sep: arbSep,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('dotdot' as const),
      pre: fc.array(arbPlainWord, { maxLength: 2 }),
      post: fc.array(arbPlainWord, { maxLength: 2 }),
      sep: arbSep,
    }),
  },
);

function nameOf(plan: NamePlan): string {
  switch (plan.kind) {
    case 'safe': {
      let s = '';
      plan.segments.forEach((seg, i) => {
        if (i > 0) s += plan.seps[i - 1] as string;
        s += seg;
      });
      return plan.trailingSlash ? `${s}${plan.seps[3] as string}` : s;
    }
    case 'nul':
      return `${plan.before}\0${plan.after}`;
    case 'absolute':
      return `${plan.lead}${plan.rest}`;
    case 'drive':
      return `${plan.letter}:${plan.rest === '' ? '' : plan.sep + plan.rest}`;
    case 'dotdot':
      return [...plan.pre, '..', ...plan.post].join(plan.sep);
  }
}

function expectedName(plan: NamePlan): Outcome {
  const raw = nameOf(plan);
  switch (plan.kind) {
    case 'safe':
      return returned(raw.replace(/\\/g, '/'));
    case 'nul':
      return threw('UNSAFE_PATH', 'ZIP entry name contains a NUL byte');
    case 'absolute':
      return threw('UNSAFE_PATH', `ZIP entry has an absolute path: ${JSON.stringify(raw)}`);
    case 'drive':
      return threw('UNSAFE_PATH', `ZIP entry has a drive-letter path: ${JSON.stringify(raw)}`);
    case 'dotdot':
      return threw('UNSAFE_PATH', `ZIP entry escapes the archive root: ${JSON.stringify(raw)}`);
  }
}

oracleProperty({
  id: 'zip.entry-name-safety',
  owns: ['packages/core/src/archive/zip.ts#normalizeEntryName'],
  law: {
    statement:
      'normalizeEntryName turns every backslash into a forward slash and returns the name unchanged otherwise, except that it throws UNSAFE_PATH for a name containing NUL (checked first), a name that is absolute (a leading / or \\), a name with a drive-letter prefix (X: in either case), and a name with a .. path segment (separators / or \\); segments that merely contain dots (.hidden, a.., ..a, ..., .) are allowed.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.2 part names; OWASP Zip Slip (path traversal in archive entry names); core/src/archive/zip.ts contract',
    limits: 'Names built from ASCII words, a pool of dotted segments and one non-ASCII segment; the NUL, absolute, drive and .. shapes each appear alone.',
  },
  histories: { arbitrary: arbNamePlan, runs: 400, fixedSeeds: [3, 2026, 17] },
  work: { ratio: 1 },
  model(plan: NamePlan) {
    return expectedName(plan);
  },
  driver(plan: NamePlan, observe) {
    observe('name', attempt(() => normalizeEntryName(nameOf(plan))));
  },
  check(plan: NamePlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('name', outcomeOf(observations, 'name'), expected as Outcome);
  },
});

interface NameCase {
  readonly raw: string;
  readonly expected: Outcome;
}

const unsafe = (message: string): Outcome => threw('UNSAFE_PATH', message);
const NAME_CASES: readonly NameCase[] = [
  { raw: 'word/document.xml', expected: returned('word/document.xml') },
  { raw: 'word\\document.xml', expected: returned('word/document.xml') },
  { raw: 'word\\media\\image1.png', expected: returned('word/media/image1.png') },
  { raw: '[Content_Types].xml', expected: returned('[Content_Types].xml') },
  { raw: 'a/b/', expected: returned('a/b/') },
  { raw: 'a\\b\\', expected: returned('a/b/') },
  { raw: '', expected: returned('') },
  { raw: 'a/./b', expected: returned('a/./b') },
  { raw: 'a/..b/c', expected: returned('a/..b/c') },
  { raw: 'a/b../c', expected: returned('a/b../c') },
  { raw: 'a/.../c', expected: returned('a/.../c') },
  { raw: '..', expected: unsafe('ZIP entry escapes the archive root: ".."') },
  { raw: '../x', expected: unsafe('ZIP entry escapes the archive root: "../x"') },
  { raw: 'a/../b', expected: unsafe('ZIP entry escapes the archive root: "a/../b"') },
  { raw: 'a/b/..', expected: unsafe('ZIP entry escapes the archive root: "a/b/.."') },
  { raw: 'a\\..\\b', expected: unsafe('ZIP entry escapes the archive root: "a\\\\..\\\\b"') },
  { raw: '..\\evil.dll', expected: unsafe('ZIP entry escapes the archive root: "..\\\\evil.dll"') },
  { raw: '/etc/passwd', expected: unsafe('ZIP entry has an absolute path: "/etc/passwd"') },
  { raw: '\\windows\\system32', expected: unsafe('ZIP entry has an absolute path: "\\\\windows\\\\system32"') },
  { raw: 'C:\\foo', expected: unsafe('ZIP entry has a drive-letter path: "C:\\\\foo"') },
  { raw: 'c:foo', expected: unsafe('ZIP entry has a drive-letter path: "c:foo"') },
  { raw: 'Z:/x', expected: unsafe('ZIP entry has a drive-letter path: "Z:/x"') },
  { raw: 'a:', expected: unsafe('ZIP entry has a drive-letter path: "a:"') },
  { raw: 'ab:c', expected: returned('ab:c') },
  { raw: '1:c', expected: returned('1:c') },
  { raw: 'x/C:/y', expected: returned('x/C:/y') },
  { raw: 'a\0b', expected: unsafe('ZIP entry name contains a NUL byte') },
  { raw: '\0', expected: unsafe('ZIP entry name contains a NUL byte') },
  { raw: '/a\0b', expected: unsafe('ZIP entry name contains a NUL byte') },
  { raw: '../a\0', expected: unsafe('ZIP entry name contains a NUL byte') },
  { raw: '/..', expected: unsafe('ZIP entry has an absolute path: "/.."') },
  { raw: 'C:/..', expected: unsafe('ZIP entry has a drive-letter path: "C:/.."') },
];

oracleProperty({
  id: 'zip.entry-name-named-cases',
  owns: ['packages/core/src/archive/zip.ts#normalizeEntryName'],
  law: {
    statement:
      'Each named entry name is normalized to its forward-slash spelling or rejected with UNSAFE_PATH and the exact diagnostic for its failure shape (NUL before absolute before drive letter before .. segment).',
    authority: 'OWASP Zip Slip; ECMA-376 Part 2 (OPC) §10.1.2 part names; core/src/archive/zip.ts contract',
    limits: 'A fixed corpus of boundary names; breadth is the job of zip.entry-name-safety.',
  },
  histories: NAME_CASES,
  work: { ratio: 1 },
  model(plan: NameCase) {
    return plan.expected;
  },
  driver(plan: NameCase, observe) {
    observe('name', attempt(() => normalizeEntryName(plan.raw)));
  },
  check(plan: NameCase, observations: ReadonlyArray<Observation>): Verdict {
    return sameOutcome('name', outcomeOf(observations, 'name'), plan.expected);
  },
});

// ---------------------------------------------------------------------------------------------
// 2. readArchive: structure, invalid headers, unsafe entries
// ---------------------------------------------------------------------------------------------

interface ReadCase {
  readonly label: string;
  readonly spec: ZipSpec;
  readonly limits?: Partial<ZipLimits>;
  readonly expected: Outcome;
}

const A = t('alpha');
const B = t('bravo!');
const C = t('c');
const NO_BYTES: Blob = EMPTY;

const archiveOutcome = (parts: ReadonlyArray<readonly [string, Blob]>, lowerIndex: ReadonlyArray<readonly [string, string]>): Outcome =>
  returned(viewFor(parts, lowerIndex));
/** The common case: every name is its own lower-case spelling. */
const lowered = (parts: ReadonlyArray<readonly [string, Blob]>): Outcome =>
  archiveOutcome(
    parts,
    parts.map(([n]) => [n.toLowerCase(), n] as const),
  );

const TWO_PARTS = zipOf([
  ['word/document.xml', A],
  ['[Content_Types].xml', B],
]);

const STRUCTURE_CASES: readonly ReadCase[] = [
  {
    label: 'two parts, insertion order preserved, totalBytes is the sum of sizes',
    spec: TWO_PARTS,
    expected: lowered([
      ['word/document.xml', A],
      ['[Content_Types].xml', B],
    ]),
  },
  {
    label: 'backslash entry names are normalized to forward slashes',
    spec: zipOf([
      ['word\\document.xml', A],
      ['word\\_rels\\document.xml.rels', B],
    ]),
    expected: lowered([
      ['word/document.xml', A],
      ['word/_rels/document.xml.rels', B],
    ]),
  },
  {
    label: 'directory entries (names ending in /) are skipped, not stored',
    spec: zipOf([
      ['word/', NO_BYTES],
      ['word/media/', NO_BYTES],
      ['word/a.xml', A],
    ]),
    expected: lowered([['word/a.xml', A]]),
  },
  {
    label: 'backslash directory entries (a\\) are skipped too',
    spec: zipOf([
      ['a\\', NO_BYTES],
      ['a\\b.xml', C],
    ]),
    expected: lowered([['a/b.xml', C]]),
  },
  {
    label: 'a directory entry is never counted towards totalBytes even when it claims a size',
    spec: withForge(
      zipOf(
        [
          ['d/', NO_BYTES],
          ['f.xml', A],
        ],
        0,
      ),
      { name: 'd/', originalSize: 5000 },
    ),
    expected: lowered([['f.xml', A]]),
  },
  {
    label: 'names differing only by case are all kept; the lower-case index points at the first',
    spec: zipOf([
      ['Word/Doc.xml', A],
      ['word/doc.xml', B],
      ['WORD/DOC.XML', C],
    ]),
    expected: archiveOutcome(
      [
        ['Word/Doc.xml', A],
        ['word/doc.xml', B],
        ['WORD/DOC.XML', C],
      ],
      [['word/doc.xml', 'Word/Doc.xml']],
    ),
  },
  {
    label: 'an empty archive (end-of-central-directory only) has no parts',
    spec: zipOf([]),
    expected: archiveOutcome([], []),
  },
  {
    label: 'a zero-length file is a part with no bytes',
    spec: zipOf([['empty.xml', NO_BYTES]]),
    expected: lowered([['empty.xml', NO_BYTES]]),
  },
  {
    label: 'compressed and stored entries both inflate to their original bytes',
    spec: zipOf(
      [
        ['a.xml', f(500, 7)],
        ['b.xml', f(40, 9)],
      ],
      9,
    ),
    expected: lowered([
      ['a.xml', f(500, 7)],
      ['b.xml', f(40, 9)],
    ]),
  },
  {
    label: 'a stored archive keeps its bytes verbatim',
    spec: zipOf([['s.bin', t('stored bytes')]], 0),
    expected: lowered([['s.bin', t('stored bytes')]]),
  },
  {
    label: 'mixed-case names keep their own spelling in parts and lower-case in the index',
    spec: zipOf([['Word/Styles.XML', A]]),
    expected: archiveOutcome([['Word/Styles.XML', A]], [['word/styles.xml', 'Word/Styles.XML']]),
  },
];

const INVALID: Outcome = threw('INVALID_ZIP', 'Input is not a ZIP archive');
const FAILED: Outcome = threw('INVALID_ZIP', 'Failed to read ZIP archive', undefined, true);
const PK = [0x50, 0x4b] as const;

const HEADER_CASES: readonly ReadCase[] = [
  { label: 'empty input', spec: rawBytes(0, 0), expected: INVALID },
  { label: 'a single byte', spec: rawBytes(1, 0, [0x50]), expected: INVALID },
  { label: '21 bytes that start with PK are too short for a ZIP', spec: rawBytes(21, 0, PK), expected: INVALID },
  { label: '22 zero bytes without the PK magic', spec: rawBytes(22, 0), expected: INVALID },
  { label: '22 bytes with only the first magic byte', spec: rawBytes(22, 0, [0x50]), expected: INVALID },
  { label: '22 bytes with the second magic byte only', spec: rawBytes(22, 0, [0, 0x4b]), expected: INVALID },
  { label: 'first magic byte wrong on a real archive', spec: poked(TWO_PARTS, 0, 0x51), expected: INVALID },
  { label: 'second magic byte wrong on a real archive', spec: poked(TWO_PARTS, 1, 0x4c), expected: INVALID },
  { label: 'plain text of sufficient length', spec: rawBytes(60, 0x61), expected: INVALID },
  {
    label: 'PK-prefixed 22+ bytes of garbage fail inside the unzipper and keep the cause',
    spec: rawBytes(22, 0x41, PK),
    expected: FAILED,
  },
  { label: 'PK-prefixed 40 bytes of garbage', spec: rawBytes(40, 0x41, PK), expected: FAILED },
  { label: 'a truncated archive (end-of-central-directory cut off)', spec: truncated(TWO_PARTS, 100), expected: FAILED },
  { label: 'only the first 30 bytes of a real archive', spec: truncated(TWO_PARTS, 30), expected: FAILED },
  {
    label: 'a corrupt deflate stream inside an otherwise valid archive',
    spec: [35, 36, 37, 38, 39, 40, 41, 42].reduce<ZipSpec>((spec, i) => poked(spec, i, 0xff), zipOf([['a.xml', f(600, 65)]])),
    expected: FAILED,
  },
];

const UNSAFE_CASES: readonly ReadCase[] = [
  {
    label: 'a ../ entry anywhere in the archive is rejected before anything is returned',
    spec: zipOf([
      ['ok.xml', A],
      ['../evil.xml', B],
    ]),
    expected: unsafe('ZIP entry escapes the archive root: "../evil.xml"'),
  },
  { label: 'an embedded .. segment is rejected', spec: zipOf([['a/../b.xml', A]]), expected: unsafe('ZIP entry escapes the archive root: "a/../b.xml"') },
  {
    label: 'a backslash .. segment is rejected',
    spec: zipOf([['a\\..\\b.xml', A]]),
    expected: unsafe('ZIP entry escapes the archive root: "a\\\\..\\\\b.xml"'),
  },
  { label: 'an absolute entry is rejected', spec: zipOf([['/abs.xml', A]]), expected: unsafe('ZIP entry has an absolute path: "/abs.xml"') },
  {
    label: 'a drive-letter entry is rejected',
    spec: zipOf([['C:\\foo.xml', A]]),
    expected: unsafe('ZIP entry has a drive-letter path: "C:\\\\foo.xml"'),
  },
  { label: 'a NUL in an entry name is rejected', spec: zipOf([['a\0b.xml', A]]), expected: unsafe('ZIP entry name contains a NUL byte') },
  {
    label: 'an unsafe directory entry is rejected even though directories are skipped',
    spec: zipOf([
      ['../dir/', NO_BYTES],
      ['a.xml', A],
    ]),
    expected: unsafe('ZIP entry escapes the archive root: "../dir/"'),
  },
  {
    label: 'an unsafe name is rejected before a later entry can trip the entry limit',
    spec: zipOf([
      ['../first.xml', A],
      ['second.xml', B],
    ]),
    limits: { maxEntries: 5 },
    expected: unsafe('ZIP entry escapes the archive root: "../first.xml"'),
  },
];

const ALL_STRUCTURE: readonly ReadCase[] = [...STRUCTURE_CASES, ...HEADER_CASES, ...UNSAFE_CASES];

function runReadCase(plan: ReadCase): Outcome {
  return attempt(() => viewOf(readArchive(buildInput(plan.spec), plan.limits ?? {})));
}

oracleProperty({
  id: 'zip.read-archive-structure',
  owns: [
    'packages/core/src/archive/zip.ts#readArchive',
    'packages/core/src/archive/zip.ts#normalizeEntryName',
    'packages/core/src/archive/zip.ts#limitError',
  ],
  law: {
    statement:
      'readArchive rejects input shorter than 22 bytes or without the PK magic (either byte wrong) with INVALID_ZIP "Input is not a ZIP archive", wraps any failure inside the unzipper (truncation, corrupt streams, garbage after PK) as INVALID_ZIP "Failed to read ZIP archive" carrying the cause, lets UNSAFE_PATH from any entry name (directory entries included) escape unwrapped, and otherwise returns every file entry under its forward-slash name with its exact inflated bytes, skipping directory entries, with totalBytes equal to the sum of the part sizes and a lower-case index whose first spelling wins.',
    authority:
      'APPNOTE.TXT §4.3.16 (end of central directory) & §4.3.12 (central directory); ECMA-376 Part 2 (OPC) §10 (ZIP physical package); core/src/archive/zip.ts contract',
    limits: 'Archives of at most a few entries written by fflate; sizes forged only for the directory-size case.',
  },
  histories: ALL_STRUCTURE,
  work: { ratio: 1 },
  model(plan: ReadCase) {
    return plan.expected;
  },
  driver(plan: ReadCase, observe) {
    observe('read', runReadCase(plan));
  },
  check(_plan: ReadCase, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('read', outcomeOf(observations, 'read'), expected as Outcome);
  },
});

// ---------------------------------------------------------------------------------------------
// 3. readArchive: limits
// ---------------------------------------------------------------------------------------------

const limit = (message: string): Outcome => threw('ZIP_LIMIT_EXCEEDED', message);

// Reference sizes used to put limits exactly on a boundary.
const ZIP_ONE_MIB = zipOf([['big.bin', z(MIB)]]);
const ZIP_OVER_ONE_MIB = zipOf([['big.bin', z(MIB + 1)]]);
const RATIO_OVER = entrySizes(ZIP_OVER_ONE_MIB, 'big.bin');
const RATIO_OVER_VALUE = RATIO_OVER.originalSize / RATIO_OVER.size;

const THREE_500K = zipOf([
  ['a.bin', z(500 * KIB)],
  ['b.bin', z(500 * KIB)],
  ['c.bin', z(500 * KIB)],
]);
const THREE_500K_BYTES = buildInput(THREE_500K).length;
const THREE_500K_RATIO = (1500 * KIB) / THREE_500K_BYTES;
const THREE_500K_PARTS: ReadonlyArray<readonly [string, Blob]> = [
  ['a.bin', z(500 * KIB)],
  ['b.bin', z(500 * KIB)],
  ['c.bin', z(500 * KIB)],
];
const STORED_PAIR = zipOf(
  [
    ['a.bin', f(300, 1)],
    ['b.bin', f(301, 2)],
  ],
  0,
);
const STORED_PAIR_PARTS: ReadonlyArray<readonly [string, Blob]> = [
  ['a.bin', f(300, 1)],
  ['b.bin', f(301, 2)],
];

/** A stored entry whose central directory claims `claimed` bytes but whose data is `real` bytes long. */
const liar = (real: number, claimed: number): ZipSpec => withForge(zipOf([['liar.bin', f(real, 3)]], 0), { name: 'liar.bin', originalSize: claimed });

const manyEntries = (n: number): ZipSpec => zipOf(Array.from({ length: n }, (_, i) => [`p/${i}.xml`, NO_BYTES] as const));
const manyParts = (n: number): ReadonlyArray<readonly [string, Blob]> => Array.from({ length: n }, (_, i) => [`p/${i}.xml`, NO_BYTES] as const);

const LIMIT_CASES: readonly ReadCase[] = [
  // --- maxEntries ---------------------------------------------------------------------------
  {
    label: 'entry count equal to maxEntries is allowed',
    spec: zipOf([
      ['a.xml', A],
      ['b.xml', B],
    ]),
    limits: { maxEntries: 2 },
    expected: lowered([
      ['a.xml', A],
      ['b.xml', B],
    ]),
  },
  {
    label: 'one entry more than maxEntries is rejected',
    spec: zipOf([
      ['a.xml', A],
      ['b.xml', B],
      ['c.xml', C],
    ]),
    limits: { maxEntries: 2 },
    expected: limit('Archive has more than 2 entries'),
  },
  {
    label: 'directory entries count towards maxEntries',
    spec: zipOf([
      ['d/', NO_BYTES],
      ['e/', NO_BYTES],
      ['a.xml', A],
    ]),
    limits: { maxEntries: 2 },
    expected: limit('Archive has more than 2 entries'),
  },
  {
    label: 'a directory entry within maxEntries is fine',
    spec: zipOf([
      ['d/', NO_BYTES],
      ['a.xml', A],
    ]),
    limits: { maxEntries: 2 },
    expected: lowered([['a.xml', A]]),
  },
  {
    label: 'maxEntries 0 rejects even a single entry',
    spec: zipOf([['a.xml', A]]),
    limits: { maxEntries: 0 },
    expected: limit('Archive has more than 0 entries'),
  },
  { label: 'the default maxEntries is 2000: 2000 entries pass', spec: manyEntries(2000), expected: lowered(manyParts(2000)) },
  { label: 'the default maxEntries is 2000: 2001 entries are rejected', spec: manyEntries(2001), expected: limit('Archive has more than 2000 entries') },
  // --- maxTotalBytes (declared) -------------------------------------------------------------
  { label: 'declared total equal to maxTotalBytes is allowed', spec: STORED_PAIR, limits: { maxTotalBytes: 601 }, expected: lowered(STORED_PAIR_PARTS) },
  {
    label: 'declared total one byte over maxTotalBytes is rejected',
    spec: STORED_PAIR,
    limits: { maxTotalBytes: 600 },
    expected: limit('Archive expands beyond 600 bytes'),
  },
  {
    label: 'a single entry larger than maxTotalBytes is rejected',
    spec: zipOf([['a.bin', f(300, 1)]], 0),
    limits: { maxTotalBytes: 299 },
    expected: limit('Archive expands beyond 299 bytes'),
  },
  {
    label: 'the default maxTotalBytes is 150 MiB: a declared total of exactly 150 MiB is allowed',
    spec: withForge(
      zipOf(
        [
          ['a.bin', f(100, 1)],
          ['b.bin', f(10, 2)],
        ],
        0,
      ),
      { name: 'b.bin', originalSize: 150 * MIB - 100 },
    ),
    limits: { maxExpansionRatio: Number.POSITIVE_INFINITY },
    expected: lowered([
      ['a.bin', f(100, 1)],
      ['b.bin', f(10, 2)],
    ]),
  },
  {
    label: 'the default maxTotalBytes is 150 MiB: one declared byte more is rejected before the entry is read',
    spec: withForge(
      zipOf(
        [
          ['a.bin', f(100, 1)],
          ['b.bin', f(10, 2)],
        ],
        0,
      ),
      { name: 'b.bin', originalSize: 150 * MIB - 99 },
    ),
    limits: { maxExpansionRatio: Number.POSITIVE_INFINITY },
    expected: limit(`Archive expands beyond ${150 * MIB} bytes`),
  },
  // --- maxTotalBytes (actual inflated size) -------------------------------------------------
  {
    label: 'a stored entry that inflates past maxTotalBytes although the directory claims less is caught after inflation',
    spec: liar(200, 10),
    limits: { maxTotalBytes: 100 },
    expected: limit('Archive expands beyond 100 bytes'),
  },
  {
    label: 'the actual inflated total equal to maxTotalBytes is allowed',
    spec: liar(200, 10),
    limits: { maxTotalBytes: 200 },
    expected: lowered([['liar.bin', f(200, 3)]]),
  },
  {
    label: 'two stored entries whose real sizes only together pass maxTotalBytes are caught after inflation',
    spec: withForge(STORED_PAIR, { name: 'a.bin', originalSize: 1 }, { name: 'b.bin', originalSize: 1 }),
    limits: { maxTotalBytes: 600 },
    expected: limit('Archive expands beyond 600 bytes'),
  },
  // --- expansion ratio: per entry above 1 MiB -----------------------------------------------
  { label: 'a highly compressible entry of exactly 1 MiB is below the ratio threshold and allowed', spec: ZIP_ONE_MIB, expected: lowered([['big.bin', z(MIB)]]) },
  {
    label: 'a highly compressible entry of 900 KiB (many hundred times expansion) is allowed',
    spec: zipOf([['big.bin', z(900 * KIB)]]),
    expected: lowered([['big.bin', z(900 * KIB)]]),
  },
  {
    label: 'an entry of 1 MiB + 1 with a ratio above the limit is rejected, naming the entry',
    spec: ZIP_OVER_ONE_MIB,
    expected: limit('Entry "big.bin" exceeds the expansion ratio limit of 100'),
  },
  {
    label: 'the same entry passes when the ratio limit equals its exact ratio',
    spec: ZIP_OVER_ONE_MIB,
    limits: { maxExpansionRatio: RATIO_OVER_VALUE },
    expected: lowered([['big.bin', z(MIB + 1)]]),
  },
  {
    label: 'the same entry is rejected when the ratio limit is just under its exact ratio',
    spec: ZIP_OVER_ONE_MIB,
    limits: { maxExpansionRatio: RATIO_OVER_VALUE - 0.001 },
    expected: limit(`Entry "big.bin" exceeds the expansion ratio limit of ${RATIO_OVER_VALUE - 0.001}`),
  },
  {
    label: 'a custom ratio limit applies to the entry (limit 1 rejects a compressible 1 MiB + 1 entry)',
    spec: ZIP_OVER_ONE_MIB,
    limits: { maxExpansionRatio: 1 },
    expected: limit('Entry "big.bin" exceeds the expansion ratio limit of 1'),
  },
  {
    label: 'an entry above 1 MiB claiming a compressed size of 0 has an infinite ratio',
    spec: withForge(zipOf([['big.bin', t('x')]], 0), { name: 'big.bin', size: 0, originalSize: MIB + 1 }),
    expected: limit('Entry "big.bin" exceeds the expansion ratio limit of 100'),
  },
  {
    label: 'an incompressible stored entry above 1 MiB (ratio 1) is within the ratio limit',
    spec: zipOf([['big.bin', f(MIB + 1, 5)]], 0),
    expected: lowered([['big.bin', f(MIB + 1, 5)]]),
  },
  {
    label: 'the per-entry ratio message names the normalized (forward slash) entry name',
    spec: zipOf([['dir\\big.bin', z(MIB + 1)]]),
    expected: limit('Entry "dir/big.bin" exceeds the expansion ratio limit of 100'),
  },
  // --- expansion ratio: whole archive above 1 MiB -------------------------------------------
  {
    label: 'three 500 KiB compressible entries (each below 1 MiB, total above) exceed the archive ratio',
    spec: THREE_500K,
    expected: limit('Archive exceeds the expansion ratio limit of 100'),
  },
  {
    label: 'the same archive passes when the ratio limit is high enough',
    spec: THREE_500K,
    limits: { maxExpansionRatio: 1_000_000 },
    expected: lowered(THREE_500K_PARTS),
  },
  {
    label: 'two 500 KiB compressible entries stay under the 1 MiB archive threshold',
    spec: zipOf([
      ['a.bin', z(500 * KIB)],
      ['b.bin', z(500 * KIB)],
    ]),
    expected: lowered([
      ['a.bin', z(500 * KIB)],
      ['b.bin', z(500 * KIB)],
    ]),
  },
  {
    label: 'a declared total of exactly 1 MiB is not subject to the archive ratio',
    spec: zipOf([
      ['a.bin', z(512 * KIB)],
      ['b.bin', z(512 * KIB)],
    ]),
    expected: lowered([
      ['a.bin', z(512 * KIB)],
      ['b.bin', z(512 * KIB)],
    ]),
  },
  {
    label: 'a declared total of 1 MiB + 1 is subject to the archive ratio',
    spec: zipOf([
      ['a.bin', z(512 * KIB)],
      ['b.bin', z(512 * KIB + 1)],
    ]),
    expected: limit('Archive exceeds the expansion ratio limit of 100'),
  },
  {
    label: 'the archive ratio compares total over archive bytes strictly (limit equal to the exact ratio passes)',
    spec: THREE_500K,
    limits: { maxExpansionRatio: THREE_500K_RATIO },
    expected: lowered(THREE_500K_PARTS),
  },
  {
    label: 'the archive ratio limit just under the exact ratio rejects',
    spec: THREE_500K,
    limits: { maxExpansionRatio: THREE_500K_RATIO - 0.01 },
    expected: limit(`Archive exceeds the expansion ratio limit of ${THREE_500K_RATIO - 0.01}`),
  },
  {
    label: 'a declared total above 1 MiB is held to the archive ratio before anything is inflated, even if the real data is tiny',
    spec: withForge(
      zipOf(
        [
          ['a.bin', f(10, 1)],
          ['b.bin', f(10, 2)],
          ['c.bin', f(10, 3)],
        ],
        0,
      ),
      { name: 'a.bin', originalSize: 500 * KIB },
      { name: 'b.bin', originalSize: 500 * KIB },
      { name: 'c.bin', originalSize: 500 * KIB },
    ),
    expected: limit('Archive exceeds the expansion ratio limit of 100'),
  },
  {
    label: 'the same understated parts pass while the declared total stays at or under 1 MiB',
    spec: withForge(
      zipOf(
        [
          ['a.bin', f(10, 1)],
          ['b.bin', f(10, 2)],
        ],
        0,
      ),
      { name: 'a.bin', originalSize: 512 * KIB },
      { name: 'b.bin', originalSize: 512 * KIB },
    ),
    expected: lowered([
      ['a.bin', f(10, 1)],
      ['b.bin', f(10, 2)],
    ]),
  },
  // --- expansion ratio: whole archive, after inflation ----------------------------------------
  {
    label: 'a stored entry that understates its size is still held to the archive ratio after inflation',
    spec: liar(MIB + 100, 10),
    limits: { maxExpansionRatio: 0.5 },
    expected: limit('Archive exceeds the expansion ratio limit of 0.5'),
  },
  {
    label: 'the same understating entry passes when the ratio limit allows its true ratio',
    spec: liar(MIB + 100, 10),
    limits: { maxExpansionRatio: 2 },
    expected: lowered([['liar.bin', f(MIB + 100, 3)]]),
  },
  {
    label: 'an understating entry of exactly 1 MiB is below the post-inflation ratio threshold',
    spec: liar(MIB, 10),
    limits: { maxExpansionRatio: 0.5 },
    expected: lowered([['liar.bin', f(MIB, 3)]]),
  },
];

oracleProperty({
  id: 'zip.read-archive-limits',
  owns: [
    'packages/core/src/archive/zip.ts#readArchive',
    'packages/core/src/archive/zip.ts#limitError',
    'packages/core/src/archive/zip.ts#DEFAULT_ZIP_LIMITS',
    'packages/core/src/archive/zip.ts#RATIO_CHECK_MIN_BYTES',
  ],
  law: {
    statement:
      'readArchive enforces ZipLimits and throws ZIP_LIMIT_EXCEEDED with the exact diagnostic: more than maxEntries entries (directories included, equality allowed); a declared or actual uncompressed total above maxTotalBytes (equality allowed, directory entries not counted); an entry above 1 MiB whose uncompressed:compressed ratio exceeds maxExpansionRatio (a zero compressed size is an infinite ratio); and, once a declared or actual total exceeds 1 MiB, an archive-wide ratio above maxExpansionRatio. Highly compressible data below the 1 MiB thresholds is allowed. Defaults are 2000 entries, 150 MiB and 100x.',
    authority: 'OWASP File Upload / zip-bomb guidance (CWE-409 Improper Handling of Highly Compressed Data); core/src/archive/zip.ts ZipLimits contract',
    limits: 'Archives written by fflate (zero-filled data for high ratios); the central directory is patched only to make an entry claim a size that the writer will not produce.',
  },
  histories: LIMIT_CASES,
  work: { ratio: 1 },
  model(plan: ReadCase) {
    return plan.expected;
  },
  driver(plan: ReadCase, observe) {
    observe('read', runReadCase(plan));
  },
  check(_plan: ReadCase, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('read', outcomeOf(observations, 'read'), expected as Outcome);
  },
});

// ---------------------------------------------------------------------------------------------
// 4. Part lookup (generated archives built directly, so lookup is judged apart from readArchive)
// ---------------------------------------------------------------------------------------------

interface LookupPlan {
  /** Part names in insertion order; two names may differ only by letter case. */
  readonly names: readonly string[];
  readonly contents: readonly string[];
  readonly queries: readonly Query[];
}

type Query =
  | { readonly how: 'exact'; readonly pick: number }
  | { readonly how: 'upper'; readonly pick: number }
  | { readonly how: 'lower'; readonly pick: number }
  | { readonly how: 'slash'; readonly pick: number; readonly caseMix: boolean }
  | { readonly how: 'doubleSlash'; readonly pick: number }
  | { readonly how: 'missing'; readonly name: string };

const arbPartName = fc.oneof(
  fc.stringMatching(/^[A-Za-z]{1,4}(\/[A-Za-z]{1,4}){0,2}\.xml$/),
  fc.constantFrom('[Content_Types].xml', 'word/document.xml', 'Word/Document.xml', 'word/_rels/document.xml.rels', 'docProps/core.xml'),
);
const arbQuery: fc.Arbitrary<Query> = fc.oneof(
  fc.record({ how: fc.constant('exact' as const), pick: fc.nat(20) }),
  fc.record({ how: fc.constant('upper' as const), pick: fc.nat(20) }),
  fc.record({ how: fc.constant('lower' as const), pick: fc.nat(20) }),
  fc.record({ how: fc.constant('slash' as const), pick: fc.nat(20), caseMix: fc.boolean() }),
  fc.record({ how: fc.constant('doubleSlash' as const), pick: fc.nat(20) }),
  fc.record({ how: fc.constant('missing' as const), name: fc.stringMatching(/^[a-z]{1,5}\/nope\.bin$/) }),
);
const arbLookupPlan: fc.Arbitrary<LookupPlan> = fc.record({
  names: fc.uniqueArray(arbPartName, { minLength: 1, maxLength: 5 }),
  contents: fc.array(fc.oneof(fc.constant(''), fc.stringMatching(/^[A-Za-z0-9 <>=/"é€-]{0,12}$/)), { minLength: 5, maxLength: 5 }),
  queries: fc.array(arbQuery, { minLength: 1, maxLength: 6 }),
});

/** The archive a reader would hold, with the first-seen spelling winning in the lower-case index. */
function archiveFor(plan: LookupPlan): Archive {
  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  plan.names.forEach((name, i) => {
    parts.set(name, text(plan.contents[i] as string));
    if (!lowerIndex.has(name.toLowerCase())) lowerIndex.set(name.toLowerCase(), name);
  });
  return { parts, totalBytes: 0, lowerIndex };
}

function queryString(plan: LookupPlan, q: Query): string {
  if (q.how === 'missing') return q.name;
  const name = plan.names[q.pick % plan.names.length] as string;
  switch (q.how) {
    case 'exact':
      return name;
    case 'upper':
      return name.toUpperCase();
    case 'lower':
      return name.toLowerCase();
    case 'slash':
      return `/${q.caseMix ? name.toUpperCase() : name}`;
    case 'doubleSlash':
      return `//${name}`;
  }
}

/** The part a query should find: the exact spelling when it exists, else the first part equal ignoring case. */
function expectedPart(plan: LookupPlan, query: string): string | undefined {
  const q = query.startsWith('/') ? query.slice(1) : query;
  if (plan.names.includes(q)) return q;
  return plan.names.find((n) => n.toLowerCase() === q.toLowerCase());
}

interface LookupView {
  readonly has: Outcome;
  readonly bytes: Outcome;
  readonly text: Outcome;
  readonly tryText: Outcome;
}

/** `undefined` is not data, so a returned undefined is spelled out. */
const dataOutcome = (o: Outcome): Outcome => (o.ok && o.value === undefined ? returned('<undefined>') : o);

function lookupView(archive: Archive, query: string): LookupView {
  return {
    has: attempt(() => hasPart(archive, query)),
    bytes: attempt(() => Array.from(getPartBytes(archive, query))),
    text: attempt(() => getPartText(archive, query)),
    tryText: dataOutcome(attempt(() => tryGetPartText(archive, query))),
  };
}

function lookupExpectation(plan: LookupPlan): LookupView[] {
  return plan.queries.map((q) => {
    const query = queryString(plan, q);
    const hit = expectedPart(plan, query);
    if (hit === undefined) {
      const absent = threw('MISSING_PART', `Missing package part: ${query}`, query);
      return { has: returned(false), bytes: absent, text: absent, tryText: returned('<undefined>') };
    }
    const content = plan.contents[plan.names.indexOf(hit)] as string;
    return { has: returned(true), bytes: returned(Array.from(text(content))), text: returned(content), tryText: returned(content) };
  });
}

function sameLookup(checkpoint: string, query: string, got: LookupView | undefined, want: LookupView): Verdict {
  if (got === undefined) return violation(checkpoint, 'no observation', 'one observation per query', { actual: undefined, expected: query });
  for (const field of ['has', 'bytes', 'text', 'tryText'] as const) {
    const verdict = sameOutcome(`${checkpoint}.${field}`, got[field], want[field]);
    if (verdict !== pass) return verdict;
  }
  return pass;
}

oracleProperty({
  id: 'zip.part-lookup',
  owns: [
    'packages/core/src/archive/zip.ts#canonicalPath',
    'packages/core/src/archive/zip.ts#hasPart',
    'packages/core/src/archive/zip.ts#getPartBytes',
    'packages/core/src/archive/zip.ts#getPartText',
    'packages/core/src/archive/zip.ts#tryGetPartText',
  ],
  law: {
    statement:
      'Part lookup ignores one leading /, prefers the exact spelling and otherwise finds the first part whose name equals the query ignoring letter case (OPC part names are case-insensitive). hasPart reports whether such a part exists, getPartBytes returns its bytes, getPartText decodes them as UTF-8, tryGetPartText returns the same text or undefined when absent, and a missing part makes getPartBytes / getPartText throw MISSING_PART "Missing package part: <query as given>" with the query as the error part.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.3 part name equivalence (ASCII case-insensitive); core/src/archive/zip.ts contract',
    limits: 'Archives of at most five generated part names with case-variant spellings; only one leading slash is stripped.',
  },
  histories: { arbitrary: arbLookupPlan, runs: 400, fixedSeeds: [4, 2026, 99] },
  work: { ratio: 1 },
  model(plan: LookupPlan) {
    return lookupExpectation(plan);
  },
  driver(plan: LookupPlan, observe) {
    const archive = archiveFor(plan);
    plan.queries.forEach((q, i) => {
      observe(`q${i}`, lookupView(archive, queryString(plan, q)));
    });
  },
  check(plan: LookupPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const want = expected as LookupView[];
    for (let i = 0; i < want.length; i++) {
      const got = observations.find((o) => o.checkpoint === `q${i}`)?.value as LookupView | undefined;
      const verdict = sameLookup(`q${i}`, queryString(plan, plan.queries[i] as Query), got, want[i] as LookupView);
      if (verdict !== pass) return verdict;
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 5. Part lookup, named cases
// ---------------------------------------------------------------------------------------------

interface LookupCase {
  readonly label: string;
  readonly parts: ReadonlyArray<readonly [string, readonly number[]]>;
  readonly lowerIndex: ReadonlyArray<readonly [string, string]>;
  readonly query: string;
  readonly want: LookupView;
}

const ascii = (s: string): readonly number[] => Array.from(text(s));
const UTF8_BYTES: readonly number[] = [0xc3, 0xa9, 0xe2, 0x82, 0xac, 0x41]; // é€A
const absent = (q: string): Outcome => threw('MISSING_PART', `Missing package part: ${q}`, q);
const found = (content: string): LookupView => ({ has: returned(true), bytes: returned(ascii(content)), text: returned(content), tryText: returned(content) });
const notFound = (q: string): LookupView => ({ has: returned(false), bytes: absent(q), text: absent(q), tryText: returned('<undefined>') });

const LOOKUP_CASES: readonly LookupCase[] = [
  {
    label: 'exact spelling wins over the lower-case index when both spellings exist',
    parts: [
      ['A.xml', ascii('upper')],
      ['a.xml', ascii('lower')],
    ],
    lowerIndex: [['a.xml', 'A.xml']],
    query: 'a.xml',
    want: found('lower'),
  },
  {
    label: 'a differently cased query resolves through the lower-case index to the first spelling',
    parts: [
      ['A.xml', ascii('upper')],
      ['a.xml', ascii('lower')],
    ],
    lowerIndex: [['a.xml', 'A.xml']],
    query: 'a.XML',
    want: found('upper'),
  },
  {
    label: 'a leading slash is stripped before the exact lookup',
    parts: [['word/document.xml', ascii('doc')]],
    lowerIndex: [['word/document.xml', 'word/document.xml']],
    query: '/word/document.xml',
    want: found('doc'),
  },
  {
    label: 'a leading slash and a different case still resolve',
    parts: [['word/document.xml', ascii('doc')]],
    lowerIndex: [['word/document.xml', 'word/document.xml']],
    query: '/WORD/Document.XML',
    want: found('doc'),
  },
  {
    label: 'only one leading slash is stripped',
    parts: [['x.xml', ascii('x')]],
    lowerIndex: [['x.xml', 'x.xml']],
    query: '//x.xml',
    want: notFound('//x.xml'),
  },
  { label: 'the empty path is not a part', parts: [['x.xml', ascii('x')]], lowerIndex: [['x.xml', 'x.xml']], query: '', want: notFound('') },
  { label: 'a lone slash is not a part', parts: [['x.xml', ascii('x')]], lowerIndex: [['x.xml', 'x.xml']], query: '/', want: notFound('/') },
  {
    label: 'a missing part keeps the caller spelling (leading slash included) in the message and part',
    parts: [['x.xml', ascii('x')]],
    lowerIndex: [['x.xml', 'x.xml']],
    query: '/word/missing.xml',
    want: notFound('/word/missing.xml'),
  },
  {
    label: 'an existing empty part is present (hasPart true, empty text, not undefined)',
    parts: [['e.xml', []]],
    lowerIndex: [['e.xml', 'e.xml']],
    query: 'E.XML',
    want: { has: returned(true), bytes: returned([]), text: returned(''), tryText: returned('') },
  },
  {
    label: 'part text is decoded as UTF-8',
    parts: [['u.xml', UTF8_BYTES]],
    lowerIndex: [['u.xml', 'u.xml']],
    query: 'u.xml',
    want: { has: returned(true), bytes: returned(UTF8_BYTES), text: returned('é€A'), tryText: returned('é€A') },
  },
  { label: 'a lookup in an empty archive finds nothing', parts: [], lowerIndex: [], query: 'a.xml', want: notFound('a.xml') },
  {
    label: 'a lower-case index entry without a stored part resolves to nothing (hand-built, never produced by readArchive)',
    parts: [],
    lowerIndex: [['ghost.xml', 'Ghost.xml']],
    query: 'GHOST.xml',
    want: { has: returned(true), bytes: absent('GHOST.xml'), text: absent('GHOST.xml'), tryText: absent('GHOST.xml') },
  },
];

oracleProperty({
  id: 'zip.part-lookup-named-cases',
  owns: [
    'packages/core/src/archive/zip.ts#canonicalPath',
    'packages/core/src/archive/zip.ts#hasPart',
    'packages/core/src/archive/zip.ts#getPartBytes',
    'packages/core/src/archive/zip.ts#getPartText',
    'packages/core/src/archive/zip.ts#tryGetPartText',
  ],
  law: {
    statement:
      'Named lookups resolve exactly: an exact spelling beats the lower-case index, a differently cased query follows the index to the first spelling, one leading slash is dropped (two are not), the empty path and a lone slash are absent, a missing part reports the query as given, empty parts are present, and bytes decode as UTF-8.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.3 part name equivalence; core/src/archive/zip.ts contract',
    limits: 'A fixed corpus; breadth is the job of zip.part-lookup. The last case is a hand-built inconsistent index that readArchive never produces.',
  },
  histories: LOOKUP_CASES,
  work: { ratio: 1 },
  model(plan: LookupCase) {
    return plan.want;
  },
  driver(plan: LookupCase, observe) {
    const archive: Archive = {
      parts: new Map(plan.parts.map(([n, b]) => [n, Uint8Array.from(b)] as const)),
      totalBytes: 0,
      lowerIndex: new Map(plan.lowerIndex),
    };
    observe('lookup', lookupView(archive, plan.query));
  },
  check(plan: LookupCase, observations: ReadonlyArray<Observation>): Verdict {
    return sameLookup('lookup', plan.query, observations.find((o) => o.checkpoint === 'lookup')?.value as LookupView | undefined, plan.want);
  },
});

// ---------------------------------------------------------------------------------------------
// 6. Round trip: readArchive then lookup (end to end)
// ---------------------------------------------------------------------------------------------

interface RoundTripPlan {
  readonly names: readonly string[];
  readonly contents: readonly string[];
  readonly backslash: boolean;
  readonly queryCase: 'same' | 'upper';
}

const arbRoundTrip: fc.Arbitrary<RoundTripPlan> = fc.record({
  names: fc.uniqueArray(fc.stringMatching(/^[a-z]{1,4}(\/[a-z]{1,4}){0,2}\.xml$/), { minLength: 1, maxLength: 5 }),
  contents: fc.array(fc.stringMatching(/^[A-Za-z0-9 ]{0,40}$/), { minLength: 5, maxLength: 5 }),
  backslash: fc.boolean(),
  queryCase: fc.constantFrom<'same' | 'upper'>('same', 'upper'),
});

oracleProperty({
  id: 'zip.round-trip',
  owns: [
    'packages/core/src/archive/zip.ts#readArchive',
    'packages/core/src/archive/zip.ts#canonicalPath',
    'packages/core/src/archive/zip.ts#hasPart',
    'packages/core/src/archive/zip.ts#getPartText',
    'packages/core/src/archive/zip.ts#tryGetPartText',
  ],
  law: {
    statement:
      'Every file written into a ZIP (with / or \\ separators, any entry order) is readable by its forward-slash name, case-insensitively, with identical text; totalBytes is the sum of the written byte lengths; and a part that was never written is absent.',
    authority: 'APPNOTE.TXT; ECMA-376 Part 2 (OPC) §10.1; core/src/archive/zip.ts contract',
    limits: 'Up to five small ASCII parts in nested directories.',
  },
  histories: { arbitrary: arbRoundTrip, runs: 150, fixedSeeds: [8, 2026] },
  work: { ratio: 1 },
  model(plan: RoundTripPlan) {
    return {
      total: plan.names.reduce((n, _name, i) => n + text(plan.contents[i] as string).length, 0),
      texts: plan.names.map((n, i) => [n, plan.contents[i] as string]),
    };
  },
  driver(plan: RoundTripPlan, observe) {
    const entries: Array<readonly [string, Blob]> = plan.names.map((n, i) => [plan.backslash ? n.replace(/\//g, '\\') : n, t(plan.contents[i] as string)] as const);
    const archive = readArchive(buildInput(zipOf(entries)));
    observe('total', archive.totalBytes);
    observe('count', archive.parts.size);
    observe(
      'texts',
      plan.names.map((n) => [n, tryGetPartText(archive, plan.queryCase === 'upper' ? n.toUpperCase() : n) ?? null]),
    );
    observe('ghost', hasPart(archive, 'ghost/never-written.xml'));
  },
  check(plan: RoundTripPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const want = expected as { total: number; texts: Array<[string, string]> };
    const get = (cp: string): unknown => observations.find((o) => o.checkpoint === cp)?.value;
    return (
      differs('total', 'totalBytes', get('total'), want.total) ??
      differs('count', 'part count', get('count'), plan.names.length) ??
      differs('texts', 'part texts', JSON.stringify(get('texts')), JSON.stringify(want.texts)) ??
      differs('ghost', 'unwritten part is absent', get('ghost'), false) ??
      pass
    );
  },
});
