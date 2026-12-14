import fc from 'fast-check';
import { strToU8 } from 'fflate';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { DocumentParseError } from '../../src/errors.js';
import type { Archive } from '../../src/archive/zip.js';
import {
  CONTENT_TYPES_PART,
  EMPTY_RELATIONSHIPS,
  firstRelOfType,
  isValidPartName,
  normalizeRelationshipType,
  parseContentTypes,
  partNamesEquivalent,
  readRelationships,
  relsOfType,
  relsPathFor,
  resolveContentType,
  resolvePartTarget,
  resolvePartTargetInArchive,
  type Relationship,
  type RelationshipSet,
} from '../../src/archive/opc.js';

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
//
// Every history is plain data. Archives are built by hand (never through readArchive) so these laws
// judge OPC resolution alone; the XML each plan serialises to is the test's own, and the expected
// answer is derived from the plan, never from the production branches.
// ---------------------------------------------------------------------------------------------

type Outcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly part: string | undefined; readonly message: string };

function attempt(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    if (error instanceof DocumentParseError) return { ok: false, code: error.code, part: error.part, message: error.message };
    return { ok: false, code: `RAW:${error instanceof Error ? error.name : typeof error}`, part: undefined, message: String(error) };
  }
}

const returned = (value: unknown): Outcome => ({ ok: true, value });
const threw = (code: string, message: string, part?: string): Outcome => ({ ok: false, code, part, message });
const unsafe = (message: string, part?: string): Outcome => threw('UNSAFE_PATH', message, part);

function describeOutcome(o: Outcome | undefined): string {
  if (o === undefined) return 'no observation';
  return o.ok ? `returned ${JSON.stringify(o.value)}` : `threw ${o.code} ${JSON.stringify(o.message)} part=${String(o.part)}`;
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

const observed = (observations: ReadonlyArray<Observation>, checkpoint: string): Outcome | undefined =>
  observations.find((o) => o.checkpoint === checkpoint)?.value as Outcome | undefined;

/** An archive with the given parts (first spelling wins in the lower-case index, as readArchive builds it). */
function archiveOf(files: ReadonlyArray<readonly [string, string]>): Archive {
  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  for (const [name, content] of files) {
    parts.set(name, strToU8(content));
    if (!lowerIndex.has(name.toLowerCase())) lowerIndex.set(name.toLowerCase(), name);
  }
  return { parts, totalBytes: 0, lowerIndex };
}

const xesc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DECOY_NS = 'urn:decoy';
const STRICT = 'http://purl.oclc.org/ooxml/officeDocument/relationships/';
const TRANSITIONAL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

// ---------------------------------------------------------------------------------------------
// 1. relsPathFor
// ---------------------------------------------------------------------------------------------

interface RelsPathPlan {
  readonly dirs: readonly string[];
  readonly base: string;
  readonly root: boolean;
}

const arbWord = fc.stringMatching(/^[A-Za-z0-9_-]{1,6}$/);
const arbRelsPath: fc.Arbitrary<RelsPathPlan> = fc.record({
  dirs: fc.array(arbWord, { maxLength: 3 }),
  base: fc.oneof(arbWord.map((w) => `${w}.xml`), fc.constantFrom('document.xml', '[Content_Types].xml', 'a.b.c', '.hidden', 'noext')),
  root: fc.boolean(),
});

const pathOf = (plan: RelsPathPlan): string => [...plan.dirs, plan.base].join('/');

oracleProperty({
  id: 'opc.rels-path',
  owns: ['packages/core/src/archive/opc.ts#relsPathFor'],
  law: {
    statement:
      'The relationships part of a part named dir/…/name is dir/…/_rels/name.rels (the _rels folder sits beside the part, the file keeps its full name plus .rels); a top-level part x is _rels/x.rels; the package root, the empty string, owns _rels/.rels.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3 Relationships part naming and §9.3.2 package relationships (/_rels/.rels)',
    limits: 'Names of ASCII words, dotted and extension-less names, up to three directories deep.',
  },
  histories: { arbitrary: arbRelsPath, runs: 300, fixedSeeds: [5, 2026] },
  work: { ratio: 1 },
  model(plan: RelsPathPlan) {
    if (plan.root) return '_rels/.rels';
    return [...plan.dirs, '_rels', `${plan.base}.rels`].join('/');
  },
  driver(plan: RelsPathPlan, observe) {
    observe('rels', plan.root ? relsPathFor('') : relsPathFor(pathOf(plan)));
  },
  check(_plan: RelsPathPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('rels', 'relationships part path', observations.find((o) => o.checkpoint === 'rels')?.value, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 2. [Content_Types].xml
// ---------------------------------------------------------------------------------------------

type CtEntry =
  | { readonly t: 'default'; readonly ext: string | undefined; readonly type: string | undefined; readonly lowerExt: boolean }
  | { readonly t: 'override'; readonly name: string | undefined; readonly type: string | undefined; readonly slash: boolean }
  | { readonly t: 'decoy'; readonly local: 'Default' | 'Override' }
  | { readonly t: 'unknown' };

interface CtPlan {
  readonly entries: readonly CtEntry[];
  readonly queries: readonly CtQuery[];
}

type CtQuery =
  | { readonly how: 'override'; readonly pick: number; readonly slash: boolean; readonly upper: boolean }
  | { readonly how: 'ext'; readonly ext: string; readonly slash: boolean; readonly dir: string }
  | { readonly how: 'noExt'; readonly name: string }
  | { readonly how: 'raw'; readonly path: string };

const EXTS = ['xml', 'rels', 'png', 'jpeg', 'bin'] as const;
const CT_TYPES = ['application/xml', 'image/png', 'application/vnd.openxmlformats-package.relationships+xml', 'text/plain', 'image/jpeg;x=1'] as const;
const PART_NAMES = ['word/document.xml', 'word/styles.xml', 'docProps/core.xml', '[Content_Types].xml', 'Word/Header1.xml', 'a.xml'] as const;

const arbCtEntry: fc.Arbitrary<CtEntry> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant('default' as const),
      ext: fc.option(fc.constantFrom(...EXTS, 'XML', 'Rels', 'PNG', 'xMl'), { nil: undefined, freq: 8 }),
      type: fc.option(fc.constantFrom(...CT_TYPES), { nil: undefined, freq: 8 }),
      lowerExt: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant('override' as const),
      name: fc.option(fc.constantFrom(...PART_NAMES), { nil: undefined, freq: 8 }),
      type: fc.option(fc.constantFrom(...CT_TYPES), { nil: undefined, freq: 8 }),
      slash: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('decoy' as const), local: fc.constantFrom<'Default' | 'Override'>('Default', 'Override') }) },
  { weight: 1, arbitrary: fc.constant({ t: 'unknown' as const }) },
);

const arbCtQuery: fc.Arbitrary<CtQuery> = fc.oneof(
  fc.record({ how: fc.constant('override' as const), pick: fc.nat(5), slash: fc.boolean(), upper: fc.boolean() }),
  fc.record({ how: fc.constant('ext' as const), ext: fc.constantFrom(...EXTS, 'XML', 'Png', 'zzz'), slash: fc.boolean(), dir: fc.constantFrom('', 'word/', 'a/b/', 'dir.v2/') }),
  fc.record({ how: fc.constant('noExt' as const), name: fc.constantFrom('README', 'word/LICENSE', 'x/y/z', '') }),
  fc.record({ how: fc.constant('raw' as const), path: fc.constantFrom('/', '.xml', '/.xml', 'a.', 'a.b.xml', 'dir.xml/file', '//word/document.xml') }),
);

const arbCtPlan: fc.Arbitrary<CtPlan> = fc.record({
  entries: fc.array(arbCtEntry, { maxLength: 8 }),
  queries: fc.array(arbCtQuery, { minLength: 1, maxLength: 8 }),
});

function ctXml(entries: readonly CtEntry[]): string {
  const attr = (n: string, v: string | undefined): string => (v === undefined ? '' : ` ${n}="${xesc(v)}"`);
  const body = entries
    .map((e) => {
      switch (e.t) {
        case 'default':
          return `<Default${attr('Extension', e.ext === undefined ? undefined : e.lowerExt ? e.ext.toLowerCase() : e.ext)}${attr('ContentType', e.type)}/>`;
        case 'override':
          return `<Override${attr('PartName', e.name === undefined ? undefined : (e.slash ? '/' : '') + e.name)}${attr('ContentType', e.type)}/>`;
        case 'decoy':
          return `<d:${e.local} xmlns:d="${DECOY_NS}" Extension="xml" PartName="/word/document.xml" ContentType="text/decoy"/>`;
        case 'unknown':
          return `<Unknown Extension="xml" PartName="/word/document.xml" ContentType="text/unknown"/>`;
      }
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="${CT_NS}">\n${body}\n</Types>`;
}

function ctQueryPath(plan: CtPlan, q: CtQuery): string {
  switch (q.how) {
    case 'override': {
      const names = plan.entries.flatMap((e) => (e.t === 'override' && e.name !== undefined ? [e.name] : []));
      const name = names.length === 0 ? (PART_NAMES[q.pick % PART_NAMES.length] as string) : (names[q.pick % names.length] as string);
      return `${q.slash ? '/' : ''}${q.upper ? name.toUpperCase() : name}`;
    }
    case 'ext':
      return `${q.slash ? '/' : ''}${q.dir}file.${q.ext}`;
    case 'noExt':
      return q.name;
    case 'raw':
      return q.path;
  }
}

interface CtModel {
  readonly defaults: Array<[string, string]>;
  readonly overrides: Array<[string, string]>;
  readonly lookups: Array<[string, string | null]>;
}

function ctModel(plan: CtPlan): CtModel {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const e of plan.entries) {
    if (e.t === 'default' && e.type !== undefined && e.ext !== undefined) defaults.set(e.ext.toLowerCase(), e.type);
    if (e.t === 'override' && e.type !== undefined && e.name !== undefined) overrides.set(e.name, e.type);
  }
  const lookups = plan.queries.map((q): [string, string | null] => {
    const path = ctQueryPath(plan, q);
    const p = path.replace(/^\//, '');
    const fromOverride = overrides.get(p);
    if (fromOverride !== undefined) return [path, fromOverride];
    const ext = /\.([^.]*)$/.exec(p);
    return [path, ext === null ? null : (defaults.get((ext[1] as string).toLowerCase()) ?? null)];
  });
  return { defaults: [...defaults], overrides: [...overrides], lookups };
}

function ctObservation(xml: string, paths: readonly string[]): unknown {
  const ct = parseContentTypes(archiveOf([[CONTENT_TYPES_PART, xml]]));
  return {
    defaults: [...ct.defaults],
    overrides: [...ct.overrides],
    lookups: paths.map((p) => [p, ct.contentTypeOf(p) ?? null]),
  };
}

oracleProperty({
  id: 'opc.content-types',
  owns: [
    'packages/core/src/archive/opc.ts#parseContentTypes',
    'packages/core/src/archive/opc.ts#CONTENT_TYPES_PART',
  ],
  law: {
    statement:
      'parseContentTypes reads only Default (Extension + ContentType) and Override (PartName + ContentType) elements in the content-types namespace: extensions are lower-cased, override part names lose one leading /, entries missing either attribute and elements of any other name or namespace are ignored, and a later duplicate replaces an earlier one. contentTypeOf(part) ignores one leading /, answers with the exact-name Override when there is one (part names are matched exactly, case included), otherwise with the Default for the lower-cased text after the last dot, otherwise undefined.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.2 Content Types stream markup: Default and Override elements, override precedence, case-insensitive extensions',
    limits: 'Up to eight entries drawn from five extensions, five types and six part names, with case-varied extensions and decoy elements; queries are generated from the same pools.',
  },
  histories: { arbitrary: arbCtPlan, runs: 400, fixedSeeds: [6, 2026, 31] },
  work: { ratio: 1 },
  model(plan: CtPlan) {
    return ctModel(plan);
  },
  driver(plan: CtPlan, observe) {
    observe('ct', ctObservation(ctXml(plan.entries), plan.queries.map((q) => ctQueryPath(plan, q))));
  },
  check(_plan: CtPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const got = observations.find((o) => o.checkpoint === 'ct')?.value as CtModel | undefined;
    const want = expected as CtModel;
    return (
      differs('defaults', 'Default entries', JSON.stringify(got?.defaults), JSON.stringify(want.defaults)) ??
      differs('overrides', 'Override entries', JSON.stringify(got?.overrides), JSON.stringify(want.overrides)) ??
      differs('lookups', 'contentTypeOf answers', JSON.stringify(got?.lookups), JSON.stringify(want.lookups)) ??
      pass
    );
  },
});

interface CtCase {
  readonly label: string;
  readonly files: ReadonlyArray<readonly [string, string]>;
  readonly queries: readonly string[];
  readonly expected: Outcome;
}

const ctDoc = (body: string): string => `<Types xmlns="${CT_NS}">${body}</Types>`;
const ctResult = (defaults: Array<[string, string]>, overrides: Array<[string, string]>, lookups: Array<[string, string | null]>): Outcome =>
  returned({ defaults, overrides, lookups });

const CT_CASES: readonly CtCase[] = [
  {
    label: 'an Override beats the Default for the same extension and the Default serves other parts',
    files: [[CONTENT_TYPES_PART, ctDoc('<Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="text/main"/>')]],
    queries: ['word/document.xml', '/word/document.xml', 'word/styles.xml'],
    expected: ctResult([['xml', 'application/xml']], [['word/document.xml', 'text/main']], [['word/document.xml', 'text/main'], ['/word/document.xml', 'text/main'], ['word/styles.xml', 'application/xml']]),
  },
  {
    label: 'extensions are case-insensitive for Defaults but part names are exact for Overrides',
    files: [[CONTENT_TYPES_PART, ctDoc('<Default Extension="PNG" ContentType="image/png"/><Override PartName="/word/Doc.xml" ContentType="text/main"/>')]],
    queries: ['media/a.png', 'media/a.PNG', 'media/a.Png', 'word/Doc.xml', 'word/doc.xml'],
    expected: ctResult(
      [['png', 'image/png']],
      [['word/Doc.xml', 'text/main']],
      [['media/a.png', 'image/png'], ['media/a.PNG', 'image/png'], ['media/a.Png', 'image/png'], ['word/Doc.xml', 'text/main'], ['word/doc.xml', null]],
    ),
  },
  {
    label: 'a part with no extension and no Override has no content type, and a trailing dot is an empty extension',
    files: [[CONTENT_TYPES_PART, ctDoc('<Default Extension="xml" ContentType="application/xml"/><Default Extension="" ContentType="text/empty"/>')]],
    queries: ['README', 'a.', 'a.xml'],
    expected: ctResult([['xml', 'application/xml'], ['', 'text/empty']], [], [['README', null], ['a.', 'text/empty'], ['a.xml', 'application/xml']]),
  },
  {
    label: 'a PartName without a leading slash is stored as written',
    files: [[CONTENT_TYPES_PART, ctDoc('<Override PartName="word/x.xml" ContentType="text/x"/>')]],
    queries: ['word/x.xml', '/word/x.xml'],
    expected: ctResult([], [['word/x.xml', 'text/x']], [['word/x.xml', 'text/x'], ['/word/x.xml', 'text/x']]),
  },
  {
    label: 'only one leading slash is removed from an Override PartName',
    files: [[CONTENT_TYPES_PART, ctDoc('<Override PartName="//word/x.xml" ContentType="text/x"/>')]],
    queries: ['/word/x.xml', '//word/x.xml'],
    expected: ctResult([], [['/word/x.xml', 'text/x']], [['/word/x.xml', null], ['//word/x.xml', 'text/x']]),
  },
  {
    label: 'a later duplicate Default replaces an earlier one',
    files: [[CONTENT_TYPES_PART, ctDoc('<Default Extension="xml" ContentType="first"/><Default Extension="XML" ContentType="second"/>')]],
    queries: ['a.xml'],
    expected: ctResult([['xml', 'second']], [], [['a.xml', 'second']]),
  },
  {
    label: 'entries without ContentType, Extension or PartName are ignored',
    files: [[CONTENT_TYPES_PART, ctDoc('<Default Extension="xml"/><Default ContentType="a/b"/><Override PartName="/x.xml"/><Override ContentType="a/b"/>')]],
    queries: ['x.xml'],
    expected: ctResult([], [], [['x.xml', null]]),
  },
  {
    label: 'the content types part is found case-insensitively',
    files: [['[content_types].XML', ctDoc('<Default Extension="xml" ContentType="application/xml"/>')]],
    queries: ['a.xml'],
    expected: ctResult([['xml', 'application/xml']], [], [['a.xml', 'application/xml']]),
  },
  {
    label: 'a missing [Content_Types].xml is a MISSING_PART error',
    files: [],
    queries: [],
    expected: threw('MISSING_PART', 'Missing package part: [Content_Types].xml', '[Content_Types].xml'),
  },
  {
    label: 'a malformed [Content_Types].xml is a MALFORMED_XML error naming the part',
    files: [[CONTENT_TYPES_PART, '<Types xmlns="x"><Default></Types>']],
    queries: [],
    expected: threw('MALFORMED_XML', 'placeholder', CONTENT_TYPES_PART),
  },
];

oracleProperty({
  id: 'opc.content-types-named-cases',
  owns: ['packages/core/src/archive/opc.ts#parseContentTypes', 'packages/core/src/archive/opc.ts#CONTENT_TYPES_PART'],
  law: {
    statement:
      'Named [Content_Types].xml documents resolve as the OPC rules say: Override over Default, case-insensitive extensions, exact override part names with one leading slash removed, later duplicates winning, incomplete entries ignored, the part found case-insensitively, a missing part reported as MISSING_PART and a malformed one as MALFORMED_XML for that part.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.2 Content Types stream markup',
    limits: 'A fixed corpus; breadth is the job of opc.content-types.',
  },
  histories: CT_CASES,
  work: { ratio: 1 },
  model(plan: CtCase) {
    return plan.expected;
  },
  driver(plan: CtCase, observe) {
    observe(
      'ct',
      attempt(() => {
        const ct = parseContentTypes(archiveOf(plan.files));
        return { defaults: [...ct.defaults], overrides: [...ct.overrides], lookups: plan.queries.map((p) => [p, ct.contentTypeOf(p) ?? null]) };
      }),
    );
  },
  check(plan: CtCase, observations: ReadonlyArray<Observation>): Verdict {
    const got = observed(observations, 'ct');
    if (!plan.expected.ok && plan.expected.code === 'MALFORMED_XML') {
      if (got === undefined || got.ok || got.code !== 'MALFORMED_XML' || got.part !== plan.expected.part) {
        return violation('ct', `${describeOutcome(got)}; expected MALFORMED_XML for ${String(plan.expected.part)}`, 'malformed XML is reported', { actual: describeOutcome(got), expected: 'MALFORMED_XML' });
      }
      return pass;
    }
    return sameOutcome('ct', got, plan.expected);
  },
});

// ---------------------------------------------------------------------------------------------
// 3. resolvePartTarget
// ---------------------------------------------------------------------------------------------

type Step = { readonly k: 'seg'; readonly v: string } | { readonly k: 'dot' } | { readonly k: 'up' } | { readonly k: 'empty' };

interface ResolvePlan {
  readonly srcDirs: readonly string[];
  readonly srcBase: string;
  readonly steps: readonly Step[];
  readonly absolute: boolean;
  readonly backslash: boolean;
  readonly fragment: string | undefined;
  readonly nul: 'none' | 'segment' | 'fragment';
}

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: arbWord.map((v): Step => ({ k: 'seg', v })) },
  { weight: 2, arbitrary: fc.constant<Step>({ k: 'dot' }) },
  { weight: 4, arbitrary: fc.constant<Step>({ k: 'up' }) },
  { weight: 1, arbitrary: fc.constant<Step>({ k: 'empty' }) },
);

const arbResolve: fc.Arbitrary<ResolvePlan> = fc.record({
  srcDirs: fc.array(arbWord, { maxLength: 3 }),
  srcBase: arbWord.map((w) => `${w}.xml`),
  steps: fc.array(arbStep, { minLength: 1, maxLength: 7 }),
  absolute: fc.boolean(),
  backslash: fc.boolean(),
  fragment: fc.option(fc.constantFrom('frag', 'a/b', '../../escape', '..\\x', '/abs', 'x#y', ''), { nil: undefined }),
  nul: fc.oneof({ weight: 8, arbitrary: fc.constant('none' as const) }, { weight: 1, arbitrary: fc.constantFrom('segment' as const, 'fragment' as const) }),
});

const sourceOf = (plan: ResolvePlan): string => [...plan.srcDirs, plan.srcBase].join('/');

/** A leading empty step would spell a leading separator (an absolute target), so it is written as `.` instead. */
const stepsOf = (plan: ResolvePlan): readonly Step[] => plan.steps.map((s, i): Step => (i === 0 && s.k === 'empty' ? { k: 'dot' } : s));

function targetOf(plan: ResolvePlan): string {
  const sep = plan.backslash ? '\\' : '/';
  const parts = stepsOf(plan).map((s) => (s.k === 'seg' ? s.v : s.k === 'dot' ? '.' : s.k === 'up' ? '..' : ''));
  if (plan.nul === 'segment') parts.splice(Math.floor(parts.length / 2), 0, 'n\0n');
  let t = (plan.absolute ? sep : '') + parts.join(sep);
  if (plan.fragment !== undefined || plan.nul === 'fragment') t += `#${plan.fragment ?? ''}${plan.nul === 'fragment' ? '\0' : ''}`;
  return t;
}

/** Reference resolution: a stack of directory names, walked step by step. */
function resolveModel(plan: ResolvePlan): Outcome {
  const target = targetOf(plan);
  if (plan.nul !== 'none') return unsafe('Relationship target contains a NUL byte');
  const stack = plan.absolute ? [] : [...plan.srcDirs];
  for (const step of stepsOf(plan)) {
    if (step.k === 'seg') stack.push(step.v);
    else if (step.k === 'up') {
      if (stack.length === 0) return unsafe(`Relationship target escapes the package root: ${JSON.stringify(target)}`, sourceOf(plan));
      stack.pop();
    }
  }
  return returned(stack.join('/'));
}

oracleProperty({
  id: 'opc.resolve-part-target',
  owns: ['packages/core/src/archive/opc.ts#resolvePartTarget'],
  law: {
    statement:
      'resolvePartTarget resolves a relationship target against the directory of its source part: a leading / (or \\) makes it package-absolute, backslashes are separators, empty and . segments vanish, .. pops one directory, a #fragment is dropped before any resolution, and the result has no leading slash. A NUL anywhere in the target (fragment included) is UNSAFE_PATH, and a .. that would climb above the package root is UNSAFE_PATH naming the target and the source part.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3.3 Relationship Target resolution (relative references resolved against the source part, RFC 3986 §5.2.4 dot-segment removal); OWASP path traversal',
    limits: 'Sources up to three directories deep and up to seven steps; word segments only, so percent-decoding is not exercised here (see opc.resolve-in-archive).',
  },
  histories: { arbitrary: arbResolve, runs: 500, fixedSeeds: [7, 2026, 53] },
  work: { ratio: 1 },
  model(plan: ResolvePlan) {
    return resolveModel(plan);
  },
  driver(plan: ResolvePlan, observe) {
    observe('resolved', attempt(() => resolvePartTarget(sourceOf(plan), targetOf(plan))));
  },
  check(_plan: ResolvePlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('resolved', observed(observations, 'resolved'), expected as Outcome);
  },
});

interface ResolveCase {
  readonly source: string;
  readonly target: string;
  readonly expected: Outcome;
}

const escapes = (target: string, source: string): Outcome => unsafe(`Relationship target escapes the package root: ${JSON.stringify(target)}`, source);
const NUL: Outcome = unsafe('Relationship target contains a NUL byte');

const RESOLVE_CASES: readonly ResolveCase[] = [
  { source: 'word/document.xml', target: 'styles.xml', expected: returned('word/styles.xml') },
  { source: 'word/document.xml', target: 'media/a.png', expected: returned('word/media/a.png') },
  { source: 'word/document.xml', target: '../docProps/app.xml', expected: returned('docProps/app.xml') },
  { source: 'word/document.xml', target: '/word/styles.xml', expected: returned('word/styles.xml') },
  { source: 'word/document.xml', target: '/docProps/core.xml', expected: returned('docProps/core.xml') },
  { source: 'word/document.xml', target: '\\docProps\\core.xml', expected: returned('docProps/core.xml') },
  { source: 'word/document.xml', target: '..\\docProps\\core.xml', expected: returned('docProps/core.xml') },
  { source: 'word/document.xml', target: './styles.xml', expected: returned('word/styles.xml') },
  { source: 'word/document.xml', target: 'a/./b//c.xml', expected: returned('word/a/b/c.xml') },
  { source: 'word/document.xml', target: 'a/../b.xml', expected: returned('word/b.xml') },
  { source: 'word/document.xml', target: 'styles.xml#frag', expected: returned('word/styles.xml') },
  { source: 'word/document.xml', target: '#frag', expected: returned('word') },
  { source: 'word/document.xml', target: '#', expected: returned('word') },
  { source: 'word/document.xml', target: '', expected: returned('word') },
  { source: 'word/document.xml', target: 'a.xml#../../../x', expected: returned('word/a.xml') },
  { source: 'word/document.xml', target: 'a.xml#x#y', expected: returned('word/a.xml') },
  { source: '', target: 'word/document.xml', expected: returned('word/document.xml') },
  { source: '', target: '/word/document.xml', expected: returned('word/document.xml') },
  { source: 'document.xml', target: 'media/a.png', expected: returned('media/a.png') },
  { source: 'a/b/c/d.xml', target: '../../x.xml', expected: returned('a/x.xml') },
  { source: 'a/b/c/d.xml', target: '../../../x.xml', expected: returned('x.xml') },
  { source: 'a/b/c/d.xml', target: '/../x.xml', expected: escapes('/../x.xml', 'a/b/c/d.xml') },
  { source: 'word/document.xml', target: '../../x.xml', expected: escapes('../../x.xml', 'word/document.xml') },
  { source: 'word/document.xml', target: '..\\..\\x.xml', expected: escapes('..\\..\\x.xml', 'word/document.xml') },
  { source: 'document.xml', target: '../x.xml', expected: escapes('../x.xml', 'document.xml') },
  { source: '', target: '..', expected: escapes('..', '') },
  { source: 'word/document.xml', target: 'a/../../../x.xml', expected: escapes('a/../../../x.xml', 'word/document.xml') },
  { source: 'word/document.xml', target: '/a/../../x.xml', expected: escapes('/a/../../x.xml', 'word/document.xml') },
  { source: 'word/document.xml', target: 'a\0b.xml', expected: NUL },
  { source: 'word/document.xml', target: '\0', expected: NUL },
  { source: 'word/document.xml', target: '../../a\0', expected: NUL },
  { source: 'word/document.xml', target: 'a.xml#\0', expected: NUL },
  { source: 'word/document.xml', target: 'media/a%20b.png', expected: returned('word/media/a%20b.png') },
  { source: 'word/document.xml', target: 'media/%2e%2e/x.xml', expected: returned('word/media/%2e%2e/x.xml') },
  { source: 'word/document.xml', target: 'a:b.xml', expected: returned('word/a:b.xml') },
  { source: 'word/document.xml', target: '...', expected: returned('word/...') },
  { source: 'word/document.xml', target: 'a../b', expected: returned('word/a../b') },
];

oracleProperty({
  id: 'opc.resolve-part-target-named-cases',
  owns: ['packages/core/src/archive/opc.ts#resolvePartTarget'],
  law: {
    statement:
      'Named targets resolve to their OPC part names: relative, absolute, ./ and ../ forms, backslashes, fragments (including hostile ones), the empty target (the source directory), percent-escapes left untouched, and NUL / root-escape targets rejected with the exact UNSAFE_PATH diagnostic and source part.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3.3; RFC 3986 §5.2.4; OWASP path traversal',
    limits: 'A fixed corpus; breadth is the job of opc.resolve-part-target.',
  },
  histories: RESOLVE_CASES,
  work: { ratio: 1 },
  model(plan: ResolveCase) {
    return plan.expected;
  },
  driver(plan: ResolveCase, observe) {
    observe('resolved', attempt(() => resolvePartTarget(plan.source, plan.target)));
  },
  check(plan: ResolveCase, observations: ReadonlyArray<Observation>): Verdict {
    return sameOutcome('resolved', observed(observations, 'resolved'), plan.expected);
  },
});

// ---------------------------------------------------------------------------------------------
// 4. resolvePartTargetInArchive (percent-decoding, defence in depth)
// ---------------------------------------------------------------------------------------------

type ArchiveMode = 'decodedOnly' | 'both' | 'neither' | 'rawOtherCase' | 'decodedOtherCase';

interface InArchivePlan {
  readonly dirs: readonly string[];
  readonly name: string;
  readonly mode: ArchiveMode;
}

/** File names that need percent-encoding or that decode to something unusual. */
const arbFileName = fc.oneof(
  { weight: 3, arbitrary: fc.stringMatching(/^[A-Za-z0-9 ()+&,=é€-]{1,8}\.png$/) },
  { weight: 1, arbitrary: fc.constantFrom('my image.png', 'a b c.xml', 'café.png', 'x&y.png', 'plain.png', 'a+b.png', '100%.png') },
);

const arbInArchive: fc.Arbitrary<InArchivePlan> = fc.record({
  dirs: fc.array(arbWord, { minLength: 1, maxLength: 2 }),
  name: arbFileName,
  mode: fc.constantFrom<ArchiveMode>('decodedOnly', 'both', 'neither', 'rawOtherCase', 'decodedOtherCase'),
});

/** `encodeURIComponent` leaves `(` `)` alone; a lone `%` is encoded, so every name round-trips. */
const encodedName = (plan: InArchivePlan): string => encodeURIComponent(plan.name);
const rawResolved = (plan: InArchivePlan): string => `${plan.dirs.join('/')}/${encodedName(plan)}`;
const decodedResolved = (plan: InArchivePlan): string => `${plan.dirs.join('/')}/${plan.name}`;

function inArchiveFiles(plan: InArchivePlan): Array<[string, string]> {
  switch (plan.mode) {
    case 'decodedOnly':
      return [[decodedResolved(plan), 'd']];
    case 'both':
      return [[decodedResolved(plan), 'd'], [rawResolved(plan), 'r']];
    case 'neither':
      return [['unrelated/other.xml', 'o']];
    case 'rawOtherCase':
      return [[decodedResolved(plan), 'd'], [rawResolved(plan).toUpperCase(), 'r']];
    case 'decodedOtherCase':
      return [[decodedResolved(plan).toUpperCase(), 'd']];
  }
}

function inArchiveModel(plan: InArchivePlan): string {
  const raw = rawResolved(plan);
  const decoded = decodedResolved(plan);
  if (raw === decoded) return raw;
  switch (plan.mode) {
    case 'decodedOnly':
    case 'decodedOtherCase':
      return decoded;
    case 'both':
    case 'neither':
    case 'rawOtherCase':
      return raw;
  }
}

oracleProperty({
  id: 'opc.resolve-in-archive',
  owns: [
    'packages/core/src/archive/opc.ts#resolvePartTargetInArchive',
    'packages/core/src/archive/opc.ts#safeDecode',
    'packages/core/src/archive/opc.ts#isSafeDecodedPath',
  ],
  law: {
    statement:
      'resolvePartTargetInArchive returns the resolved name as written when a part with that name exists (letter case ignored), otherwise its percent-decoded spelling when only that exists in the archive (case ignored), otherwise the resolved name as written; file names that need escaping (spaces, accents, ampersands) therefore reach their stored part.',
    authority: 'ECMA-376 Part 2 (OPC) §9.1.1.1 part name percent-encoding / RFC 3986 §2.1 (a Target is a URI reference; writers percent-encode characters outside the part-name grammar)',
    limits: 'Generated file names with characters that encodeURIComponent escapes, one or two directories deep.',
  },
  histories: { arbitrary: arbInArchive, runs: 400, fixedSeeds: [9, 2026, 77] },
  work: { ratio: 1 },
  model(plan: InArchivePlan) {
    return returned(inArchiveModel(plan));
  },
  driver(plan: InArchivePlan, observe) {
    const archive = archiveOf(inArchiveFiles(plan));
    observe('resolved', attempt(() => resolvePartTargetInArchive(archive, `${plan.dirs[0] as string}/source.xml`, `${plan.dirs.slice(1).map((d) => `${d}/`).join('')}${encodedName(plan)}`)));
  },
  check(_plan: InArchivePlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('resolved', observed(observations, 'resolved'), expected as Outcome);
  },
});

interface InArchiveCase {
  readonly label: string;
  readonly files: ReadonlyArray<readonly [string, string]>;
  readonly source: string;
  readonly target: string;
  readonly expected: Outcome;
}

const IN_ARCHIVE_CASES: readonly InArchiveCase[] = [
  { label: 'a space-escaped target reaches the stored decoded part', files: [['word/media/my image.png', 'x']], source: 'word/document.xml', target: 'media/my%20image.png', expected: returned('word/media/my image.png') },
  { label: 'the raw spelling wins when both exist', files: [['word/media/my image.png', 'x'], ['word/media/my%20image.png', 'y']], source: 'word/document.xml', target: 'media/my%20image.png', expected: returned('word/media/my%20image.png') },
  { label: 'neither spelling exists: the raw spelling is returned', files: [['word/other.xml', 'x']], source: 'word/document.xml', target: 'media/my%20image.png', expected: returned('word/media/my%20image.png') },
  { label: 'a malformed percent escape is not decoded and does not throw', files: [['word/other.xml', 'x']], source: 'word/document.xml', target: 'media/%E0%A4%A.png', expected: returned('word/media/%E0%A4%A.png') },
  { label: 'a malformed percent escape never reaches a decoded spelling', files: [['word/media/\u0000.png', 'y'], ['word/media/\uFFFD.png', 'z']], source: 'word/document.xml', target: 'media/%E0%A4%A.png', expected: returned('word/media/%E0%A4%A.png') },
  { label: 'a target without escapes resolves to the raw name even when absent', files: [], source: 'word/document.xml', target: 'media/a.png', expected: returned('word/media/a.png') },
  { label: 'the existing raw part is returned in the spelling the target wrote, not the archive spelling', files: [['word/Media/A.PNG', 'x']], source: 'word/document.xml', target: 'media/a.png', expected: returned('word/media/a.png') },
  { label: 'a decoded part is returned in the decoded spelling written by the target, not the archive spelling', files: [['WORD/MEDIA/MY IMAGE.PNG', 'x']], source: 'word/document.xml', target: 'media/my%20image.png', expected: returned('word/media/my image.png') },
  { label: 'a decoded name containing a colon after the first segment is allowed', files: [['word/c:/x.xml', 'x']], source: 'word/document.xml', target: 'c%3A/x.xml', expected: returned('word/c:/x.xml') },
  { label: 'a decoded name that is a .. traversal (%2e%2e) is never looked up, even when such a part exists', files: [['x.xml', 'x'], ['word/a/../../x.xml', 'y']], source: 'word/document.xml', target: 'a/%2e%2e/%2e%2e/x.xml', expected: returned('word/a/%2e%2e/%2e%2e/x.xml') },
  { label: 'a single .. introduced by %2e%2e is rejected', files: [['word/a/../x.xml', 'y']], source: 'word/document.xml', target: 'a/%2e%2e/x.xml', expected: returned('word/a/%2e%2e/x.xml') },
  { label: 'a .. introduced by an encoded separator (%2f) is rejected', files: [['word/a/../b', 'y']], source: 'word/document.xml', target: 'a%2f..%2fb', expected: returned('word/a%2f..%2fb') },
  { label: 'a .. introduced by encoded backslashes (%5c) is rejected', files: [['word/a\\..\\b', 'y']], source: 'word/document.xml', target: 'a%5c..%5cb', expected: returned('word/a%5c..%5cb') },
  { label: 'a .. at the start of the decoded path is rejected', files: [['../x.xml', 'y']], source: 'document.xml', target: '%2e%2e%2fx.xml', expected: returned('%2e%2e%2fx.xml') },
  { label: 'a .. at the end of the decoded path is rejected', files: [['word/a/..', 'y']], source: 'word/document.xml', target: 'a%2f%2e%2e', expected: returned('word/a%2f%2e%2e') },
  { label: 'only a whole .. segment is rejected: dots inside a name are fine', files: [['word/a..b/c...xml', 'y']], source: 'word/document.xml', target: 'a%2e%2eb/c%2e%2e%2exml', expected: returned('word/a..b/c...xml') },
  { label: 'a decoded NUL (%00) is never looked up', files: [['word/a\u0000b.xml', 'y']], source: 'word/document.xml', target: 'a%00b.xml', expected: returned('word/a%00b.xml') },
  { label: 'a decoded NUL at the very end is rejected', files: [['word/a\u0000', 'y']], source: 'word/document.xml', target: 'a%00', expected: returned('word/a%00') },
  { label: 'a decoded absolute path (%2F at the root) is never looked up', files: [['/etc/passwd', 'y']], source: 'x.xml', target: '%2Fetc%2Fpasswd', expected: returned('%2Fetc%2Fpasswd') },
  { label: 'a decoded absolute path with a backslash lead is never looked up', files: [['\\etc', 'y']], source: 'x.xml', target: '%5Cetc', expected: returned('%5Cetc') },
  { label: 'a decoded drive-letter path is never looked up (upper-case letter)', files: [['C:/x.xml', 'y']], source: 'x.xml', target: '%43%3A/x.xml', expected: returned('%43%3A/x.xml') },
  { label: 'a decoded drive-letter path is never looked up (lower-case letter)', files: [['c:x.xml', 'y']], source: 'x.xml', target: '%63%3Ax.xml', expected: returned('%63%3Ax.xml') },
  { label: 'a decoded drive-letter path written with an encoded backslash is never looked up', files: [['Z:\\x.xml', 'y']], source: 'x.xml', target: '%5A%3A%5Cx.xml', expected: returned('%5A%3A%5Cx.xml') },
  { label: 'a digit before the colon is not a drive letter', files: [['1:x.xml', 'y']], source: 'x.xml', target: '1%3Ax.xml', expected: returned('1:x.xml') },
  { label: 'a two-letter prefix before the colon is not a drive letter', files: [['ab:x.xml', 'y']], source: 'x.xml', target: 'ab%3Ax.xml', expected: returned('ab:x.xml') },
  { label: 'a root-escaping target still throws UNSAFE_PATH', files: [], source: 'word/document.xml', target: '../../x.xml', expected: escapes('../../x.xml', 'word/document.xml') },
  { label: 'a NUL target still throws UNSAFE_PATH', files: [], source: 'word/document.xml', target: 'a\0', expected: NUL },
];

oracleProperty({
  id: 'opc.resolve-in-archive-named-cases',
  owns: [
    'packages/core/src/archive/opc.ts#resolvePartTargetInArchive',
    'packages/core/src/archive/opc.ts#safeDecode',
    'packages/core/src/archive/opc.ts#isSafeDecodedPath',
  ],
  law: {
    statement:
      'The percent-decoded spelling of a target is used only when it is safe and is the only one stored: a decoded path that contains NUL, starts with / or \\, starts with a drive letter, or has a .. segment (as produced by %2e%2e, %2f, %5c, %00) is never looked up, even if such a part exists, and the raw resolved name is returned instead; malformed escapes do not throw; unsafe raw targets still throw UNSAFE_PATH.',
    authority: 'OWASP path traversal / double-decoding guidance; ECMA-376 Part 2 (OPC) §9.1.1.1 part names; core/src/archive/opc.ts defence-in-depth contract',
    limits: 'A fixed corpus of hostile escapes against hand-built archives that deliberately contain the hostile spelling.',
  },
  histories: IN_ARCHIVE_CASES,
  work: { ratio: 1 },
  model(plan: InArchiveCase) {
    return plan.expected;
  },
  driver(plan: InArchiveCase, observe) {
    observe('resolved', attempt(() => resolvePartTargetInArchive(archiveOf(plan.files), plan.source, plan.target)));
  },
  check(plan: InArchiveCase, observations: ReadonlyArray<Observation>): Verdict {
    return sameOutcome('resolved', observed(observations, 'resolved'), plan.expected);
  },
});

// ---------------------------------------------------------------------------------------------
// 5. normalizeRelationshipType
// ---------------------------------------------------------------------------------------------

type TypePlan =
  | { readonly kind: 'strict'; readonly suffix: string }
  | { readonly kind: 'transitional'; readonly suffix: string }
  | { readonly kind: 'foreign'; readonly uri: string };

const arbSuffix = fc.oneof(fc.constantFrom('styles', 'officeDocument', 'image', 'hyperlink', 'footnotes', 'theme', ''), fc.stringMatching(/^[A-Za-z]{1,10}(\/[A-Za-z]{1,6})?$/));
const arbTypePlan: fc.Arbitrary<TypePlan> = fc.oneof(
  fc.record({ kind: fc.constant('strict' as const), suffix: arbSuffix }),
  fc.record({ kind: fc.constant('transitional' as const), suffix: arbSuffix }),
  fc.record({
    kind: fc.constant('foreign' as const),
    uri: fc.constantFrom(
      '',
      'styles',
      'http://purl.oclc.org/ooxml/officeDocument/relationship/styles',
      'http://purl.oclc.org/ooxml/officeDocument/relationshipsX',
      'HTTP://PURL.OCLC.ORG/OOXML/OFFICEDOCUMENT/RELATIONSHIPS/styles',
      'https://purl.oclc.org/ooxml/officeDocument/relationships/styles',
      ' http://purl.oclc.org/ooxml/officeDocument/relationships/styles',
      'x-http://purl.oclc.org/ooxml/officeDocument/relationships/styles',
      'http://purl.oclc.org/ooxml/drawingml/chart',
      'http://example.com/http://purl.oclc.org/ooxml/officeDocument/relationships/styles',
      'http://schemas.microsoft.com/office/2007/relationships/stylesWithEffects',
      'http://purl.oclc.org/ooxml/officeDocument/relationships',
    ),
  }),
);

const typeOf = (plan: TypePlan): string => (plan.kind === 'strict' ? STRICT + plan.suffix : plan.kind === 'transitional' ? TRANSITIONAL + plan.suffix : plan.uri);

oracleProperty({
  id: 'opc.relationship-type-normalization',
  owns: [
    'packages/core/src/archive/opc.ts#normalizeRelationshipType',
    'packages/core/src/archive/opc.ts#STRICT_REL_PREFIX',
    'packages/core/src/archive/opc.ts#TRANSITIONAL_REL_PREFIX',
  ],
  law: {
    statement:
      'A relationship type that begins with the ISO/IEC 29500 Strict prefix http://purl.oclc.org/ooxml/officeDocument/relationships/ is rewritten to the same suffix under the ECMA-376 Transitional prefix http://schemas.openxmlformats.org/officeDocument/2006/relationships/; every other string (Transitional types, near-miss prefixes, different case, leading text, other vocabularies, the empty string) is returned unchanged.',
    authority: 'ISO/IEC 29500-1 Strict vs ECMA-376 Transitional relationship type URIs (ISO/IEC 29500-1 §H / ECMA-376 Part 1 Annex A)',
    limits: 'Suffixes from a pool of real relationship names plus generated words; near-miss prefixes enumerated.',
  },
  histories: { arbitrary: arbTypePlan, runs: 300, fixedSeeds: [10, 2026] },
  work: { ratio: 1 },
  model(plan: TypePlan) {
    return plan.kind === 'strict' ? TRANSITIONAL + plan.suffix : typeOf(plan);
  },
  driver(plan: TypePlan, observe) {
    observe('type', normalizeRelationshipType(typeOf(plan)));
  },
  check(_plan: TypePlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return differs('type', 'normalized relationship type', observations.find((o) => o.checkpoint === 'type')?.value, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 6. readRelationships
// ---------------------------------------------------------------------------------------------

type RelMode = undefined | 'External' | 'external' | 'EXTERNAL' | 'Internal' | 'internal' | 'bogus' | '';
type RelTypeKind = 'strict' | 'transitional' | 'other' | undefined;

type RelEntry =
  | {
      readonly t: 'rel';
      readonly id: string | undefined;
      readonly type: RelTypeKind;
      readonly target: string | undefined;
      readonly mode: RelMode;
      readonly swap: boolean;
    }
  | { readonly t: 'decoy' }
  | { readonly t: 'nested' };

interface RelsPlan {
  readonly source: string;
  readonly entries: readonly RelEntry[];
}

const SOURCES = ['word/document.xml', '', 'xl/workbook.xml', 'document.xml', 'a/b/c.xml'] as const;
const REL_TARGETS = [
  'styles.xml',
  '/word/numbering.xml',
  '../docProps/app.xml',
  'media/a%20b.png',
  '../../../escape.xml',
  '..\\x.xml',
  'https://example.com/a?b=c#d',
  '#anchor',
  '',
  'media/%2e%2e/%2e%2e/x.xml',
  'sub/./deep//file.xml',
  '/etc/passwd',
] as const;
const REL_TYPE_SUFFIXES = ['styles', 'hyperlink', 'image', 'officeDocument'] as const;

const arbRelEntry: fc.Arbitrary<RelEntry> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      t: fc.constant('rel' as const),
      id: fc.option(fc.constantFrom('rId1', 'rId2', 'rId3', 'a'), { nil: undefined, freq: 12 }),
      type: fc.option(fc.constantFrom<RelTypeKind>('strict', 'transitional', 'other'), { nil: undefined, freq: 12 }),
      target: fc.option(fc.constantFrom(...REL_TARGETS), { nil: undefined, freq: 12 }),
      mode: fc.constantFrom<RelMode>(undefined, undefined, 'External', 'external', 'EXTERNAL', 'Internal', 'internal', 'bogus', ''),
      swap: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ t: 'decoy' as const }) },
  { weight: 1, arbitrary: fc.constant({ t: 'nested' as const }) },
);

const arbRelsPlan: fc.Arbitrary<RelsPlan> = fc.record({
  source: fc.constantFrom(...SOURCES),
  entries: fc.array(arbRelEntry, { maxLength: 7 }),
});

function relTypeUri(kind: Exclude<RelTypeKind, undefined>, index: number): string {
  const suffix = REL_TYPE_SUFFIXES[index % REL_TYPE_SUFFIXES.length] as string;
  return kind === 'strict' ? STRICT + suffix : kind === 'transitional' ? TRANSITIONAL + suffix : `http://example.com/rel/${suffix}`;
}

/** Stored parts the targets may resolve to: only the percent-decoded spelling of one of them exists. */
const REL_ARCHIVE_PARTS: ReadonlyArray<readonly [string, string]> = [
  ['word/media/a b.png', 'png'],
  ['media/a b.png', 'png'],
  ['xl/media/a b.png', 'png'],
  ['a/b/media/a b.png', 'png'],
  ['word/styles.xml', 'styles'],
];

function relsXml(plan: RelsPlan): string {
  const attr = (n: string, v: string | undefined): string => (v === undefined ? '' : ` ${n}="${xesc(v)}"`);
  const body = plan.entries
    .map((e, i) => {
      switch (e.t) {
        case 'rel': {
          const parts = [
            attr('Id', e.id),
            attr('Type', e.type === undefined ? undefined : relTypeUri(e.type, i)),
            attr('Target', e.target),
            attr('TargetMode', e.mode),
          ];
          if (e.swap) parts.reverse();
          return `<Relationship${parts.join('')}/>`;
        }
        case 'decoy':
          return `<d:Relationship xmlns:d="${DECOY_NS}" Id="rIdDecoy" Type="http://example.com/rel/decoy" Target="decoy.xml"/>`;
        case 'nested':
          return `<Wrapper><Relationship Id="rIdNested" Type="http://example.com/rel/nested" Target="nested.xml"/></Wrapper>`;
      }
    })
    .join('\n');
  return `<?xml version="1.0"?>\n<Relationships xmlns="${REL_NS}">\n${body}\n</Relationships>`;
}

interface RelView {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly targetMode: string;
  readonly partPath?: string;
}

interface RelsView {
  readonly sourcePart: string;
  readonly all: readonly RelView[];
  readonly byId: ReadonlyArray<readonly [string, RelView]>;
}

function viewOfSet(set: RelationshipSet): RelsView {
  const clean = (r: Relationship): RelView => ({
    id: r.id,
    type: r.type,
    target: r.target,
    targetMode: r.targetMode,
    ...(r.partPath !== undefined ? { partPath: r.partPath } : {}),
  });
  return { sourcePart: set.sourcePart, all: set.all.map(clean), byId: [...set.byId].map(([k, v]) => [k, clean(v)] as const) };
}

/** Reference resolution of an internal target, built on the same stack walk as the resolve property. */
function relResolveModel(source: string, target: string, stored: ReadonlySet<string>): string | undefined {
  if (target.includes('\0')) return undefined;
  let t = target.replace(/\\/g, '/');
  const hash = t.indexOf('#');
  if (hash !== -1) t = t.slice(0, hash);
  const stack: string[] = t.startsWith('/') ? [] : source.split('/').slice(0, -1);
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return undefined;
      stack.pop();
    } else stack.push(seg);
  }
  const raw = stack.join('/');
  const has = (name: string): boolean => stored.has(name.toLowerCase());
  if (has(raw)) return raw;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const safe = !decoded.includes('\0') && !/^[\\/]/.test(decoded) && !/^[a-zA-Z]:/.test(decoded) && !decoded.split(/[\\/]/).includes('..');
  return decoded !== raw && safe && has(decoded) ? decoded : raw;
}

function relsModel(plan: RelsPlan): RelsView {
  const stored = new Set<string>(REL_ARCHIVE_PARTS.map(([n]) => n.toLowerCase()));
  const all: RelView[] = [];
  const byId = new Map<string, RelView>();
  plan.entries.forEach((e, i) => {
    if (e.t !== 'rel' || e.id === undefined || e.type === undefined || e.target === undefined) return;
    const external = (e.mode ?? 'Internal').toLowerCase() === 'external';
    const partPath = external ? undefined : relResolveModel(plan.source, e.target, stored);
    const rel: RelView = {
      id: e.id,
      type: e.type === 'strict' ? relTypeUri('transitional', i) : relTypeUri(e.type, i),
      target: e.target,
      targetMode: external ? 'External' : 'Internal',
      ...(partPath !== undefined ? { partPath } : {}),
    };
    if (!byId.has(e.id)) byId.set(e.id, rel);
    all.push(rel);
  });
  return { sourcePart: plan.source, all, byId: [...byId] };
}

const relsPartName = (source: string): string => relsPathFor(source);

oracleProperty({
  id: 'opc.read-relationships',
  owns: [
    'packages/core/src/archive/opc.ts#readRelationships',
    'packages/core/src/archive/opc.ts#EMPTY_RELATIONSHIPS',
  ],
  law: {
    statement:
      'readRelationships(archive, source) reads Relationship elements that are direct children of Relationships in the relationships namespace and have Id, Type and Target (others are skipped); types are normalized from Strict to Transitional; a relationship is External only when TargetMode equals "external" ignoring case (absent, Internal or any other value is Internal); an internal target gets partPath = its resolved part name (preferring the percent-decoded spelling when only that is stored), an external target never does, and an internal target that is unsafe (escapes the root) is kept without partPath instead of failing; `all` keeps document order and `byId` keeps the first relationship for a repeated Id; a missing relationships part gives an empty set for the same source.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3 Relationships (Id, Type, Target, TargetMode, relative Target resolution) and §9.3.2 Part naming; ISO/IEC 29500 Strict type URIs',
    limits: 'Up to seven entries per relationships part drawn from twelve targets (relative, absolute, escaping, percent-encoded, external, fragment, empty), five source parts including the package root, and decoy / nested elements.',
  },
  histories: { arbitrary: arbRelsPlan, runs: 400, fixedSeeds: [12, 2026, 61] },
  work: { ratio: 1 },
  model(plan: RelsPlan) {
    return relsModel(plan);
  },
  driver(plan: RelsPlan, observe) {
    const archive = archiveOf([...REL_ARCHIVE_PARTS, [relsPartName(plan.source), relsXml(plan)]]);
    observe('rels', attempt(() => viewOfSet(readRelationships(archive, plan.source))));
  },
  check(_plan: RelsPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('rels', observed(observations, 'rels'), returned(expected));
  },
});

interface RelsCase {
  readonly label: string;
  readonly files: ReadonlyArray<readonly [string, string]>;
  readonly source: string;
  readonly expected: Outcome;
  /** A part name whose lookup makes the archive itself fail (a non-parse error) while a target is resolved. */
  readonly explodeOn?: string;
}

const relsDoc = (body: string): string => `<Relationships xmlns="${REL_NS}">${body}</Relationships>`;
const relView = (id: string, type: string, target: string, targetMode: string, partPath?: string): RelView => ({
  id,
  type,
  target,
  targetMode,
  ...(partPath !== undefined ? { partPath } : {}),
});
const relsResult = (sourcePart: string, all: RelView[]): Outcome => {
  const byId = new Map<string, RelView>();
  for (const r of all) if (!byId.has(r.id)) byId.set(r.id, r);
  return returned({ sourcePart, all, byId: [...byId] });
};

const T_STYLES = `${TRANSITIONAL}styles`;
const T_LINK = `${TRANSITIONAL}hyperlink`;

const RELS_CASES: readonly RelsCase[] = [
  {
    label: 'a missing relationships part gives an empty set that names its source',
    files: [['word/document.xml', '<x/>']],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', []),
  },
  {
    label: 'the package root reads _rels/.rels and resolves targets from the root',
    files: [['_rels/.rels', relsDoc(`<Relationship Id="rId1" Type="${TRANSITIONAL}officeDocument" Target="word/document.xml"/>`)], ['word/document.xml', '<x/>']],
    source: '',
    expected: relsResult('', [relView('rId1', `${TRANSITIONAL}officeDocument`, 'word/document.xml', 'Internal', 'word/document.xml')]),
  },
  {
    label: 'the relationships part is found case-insensitively',
    files: [['Word/_Rels/Document.xml.RELS', relsDoc(`<Relationship Id="rId1" Type="${T_STYLES}" Target="styles.xml"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [relView('rId1', T_STYLES, 'styles.xml', 'Internal', 'word/styles.xml')]),
  },
  {
    label: 'Strict relationship types are normalized to Transitional',
    files: [['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${STRICT}styles" Target="styles.xml"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [relView('rId1', T_STYLES, 'styles.xml', 'Internal', 'word/styles.xml')]),
  },
  {
    label: 'an external relationship keeps its target and never gets a partPath',
    files: [['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${T_LINK}" Target="https://example.com/a" TargetMode="External"/><Relationship Id="rId2" Type="${T_LINK}" Target="styles.xml" TargetMode="external"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [
      relView('rId1', T_LINK, 'https://example.com/a', 'External'),
      relView('rId2', T_LINK, 'styles.xml', 'External'),
    ]),
  },
  {
    label: 'an unsafe internal target is kept without partPath and does not stop the other relationships',
    files: [['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${T_STYLES}" Target="../../evil.xml"/><Relationship Id="rId2" Type="${T_STYLES}" Target="styles.xml"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [
      relView('rId1', T_STYLES, '../../evil.xml', 'Internal'),
      relView('rId2', T_STYLES, 'styles.xml', 'Internal', 'word/styles.xml'),
    ]),
  },
  {
    label: 'a repeated Id appears twice in all but byId keeps the first',
    files: [['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${T_STYLES}" Target="a.xml"/><Relationship Id="rId1" Type="${T_LINK}" Target="b.xml"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [
      relView('rId1', T_STYLES, 'a.xml', 'Internal', 'word/a.xml'),
      relView('rId1', T_LINK, 'b.xml', 'Internal', 'word/b.xml'),
    ]),
  },
  {
    label: 'a percent-escaped internal target resolves to the stored decoded part',
    files: [['word/media/a b.png', 'png'], ['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${TRANSITIONAL}image" Target="media/a%20b.png"/>`)]],
    source: 'word/document.xml',
    expected: relsResult('word/document.xml', [relView('rId1', `${TRANSITIONAL}image`, 'media/a%20b.png', 'Internal', 'word/media/a b.png')]),
  },
  {
    label: 'a failure that is not a parse error while resolving a target is never swallowed as an unsafe target',
    files: [['word/_rels/document.xml.rels', relsDoc(`<Relationship Id="rId1" Type="${T_STYLES}" Target="boom.xml"/>`)]],
    source: 'word/document.xml',
    explodeOn: 'word/boom.xml',
    expected: { ok: false, code: 'RAW:Error', part: undefined, message: 'Error: archive exploded' },
  },
  {
    label: 'a malformed relationships part is a MALFORMED_XML error',
    files: [['word/_rels/document.xml.rels', '<Relationships><Relationship></Relationships>']],
    source: 'word/document.xml',
    expected: threw('MALFORMED_XML', 'placeholder', 'word/_rels/document.xml.rels'),
  },
];

oracleProperty({
  id: 'opc.read-relationships-named-cases',
  owns: ['packages/core/src/archive/opc.ts#readRelationships', 'packages/core/src/archive/opc.ts#EMPTY_RELATIONSHIPS'],
  law: {
    statement:
      'Named relationships parts read exactly as the OPC rules say: missing part → empty set, package root _rels/.rels, case-insensitive part lookup, Strict → Transitional types, external targets without partPath, unsafe internal targets kept without partPath, duplicate Ids (first wins in byId), percent-escaped targets resolved to the stored spelling, and a malformed part reported as MALFORMED_XML for that part.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3 Relationships; ISO/IEC 29500 Strict type URIs',
    limits: 'A fixed corpus; breadth is the job of opc.read-relationships.',
  },
  histories: RELS_CASES,
  work: { ratio: 1 },
  model(plan: RelsCase) {
    return plan.expected;
  },
  driver(plan: RelsCase, observe) {
    const archive = archiveOf(plan.files);
    const target = plan.explodeOn;
    const guarded: Archive =
      target === undefined
        ? archive
        : {
            ...archive,
            parts: new (class extends Map<string, Uint8Array> {
              override has(key: string): boolean {
                if (key === target) throw new Error('archive exploded');
                return super.has(key);
              }
            })(archive.parts),
          };
    observe('rels', attempt(() => viewOfSet(readRelationships(guarded, plan.source))));
  },
  check(plan: RelsCase, observations: ReadonlyArray<Observation>): Verdict {
    const got = observed(observations, 'rels');
    if (!plan.expected.ok && plan.expected.code === 'MALFORMED_XML') {
      if (got === undefined || got.ok || got.code !== 'MALFORMED_XML' || got.part !== plan.expected.part) {
        return violation('rels', `${describeOutcome(got)}; expected MALFORMED_XML for ${String(plan.expected.part)}`, 'malformed XML is reported', { actual: describeOutcome(got), expected: 'MALFORMED_XML' });
      }
      return pass;
    }
    return sameOutcome('rels', got, plan.expected);
  },
});

oracleProperty({
  id: 'opc.empty-relationships-constant',
  owns: ['packages/core/src/archive/opc.ts#EMPTY_RELATIONSHIPS'],
  law: {
    statement: 'EMPTY_RELATIONSHIPS is the empty set of the package root: sourcePart "", no ids, no relationships.',
    authority: 'ECMA-376 Part 2 (OPC) §9.3.2 (an absent relationships part means no relationships); core/src/archive/opc.ts contract',
    limits: 'A single constant.',
  },
  histories: [0],
  work: { ratio: 1 },
  model() {
    return returned({ sourcePart: '', byId: 0, all: 0 });
  },
  driver(_plan: number, observe) {
    observe('empty', attempt(() => ({ sourcePart: EMPTY_RELATIONSHIPS.sourcePart, byId: EMPTY_RELATIONSHIPS.byId.size, all: EMPTY_RELATIONSHIPS.all.length })));
  },
  check(_plan: number, observations: ReadonlyArray<Observation>, expected): Verdict {
    return sameOutcome('empty', observed(observations, 'empty'), expected as Outcome);
  },
});

// ---------------------------------------------------------------------------------------------
// 7. relsOfType / firstRelOfType
// ---------------------------------------------------------------------------------------------

interface QueryPlan {
  readonly types: readonly string[];
  readonly suffix: string;
}

const QUERY_TYPES = [
  `${TRANSITIONAL}styles`,
  `${TRANSITIONAL}hyperlink`,
  `${TRANSITIONAL}image`,
  'http://example.com/rel/styles',
  '/styles',
  'styles',
  `${TRANSITIONAL}stylesWithEffects`,
  'http://example.com/STYLES',
  '',
] as const;

const arbQueryPlan: fc.Arbitrary<QueryPlan> = fc.record({
  types: fc.array(fc.constantFrom(...QUERY_TYPES), { maxLength: 7 }),
  suffix: fc.constantFrom('/styles', 'styles', '/image', '/hyperlink', 'effects', '', '/STYLES', '/nothing', `${TRANSITIONAL}styles`),
});

function setFor(plan: QueryPlan): RelationshipSet {
  const all: Relationship[] = plan.types.map((type, i) => ({ id: `rId${i}`, type, target: `t${i}.xml`, targetMode: 'Internal' }));
  return { sourcePart: 'word/document.xml', byId: new Map(all.map((r) => [r.id, r])), all };
}

oracleProperty({
  id: 'opc.relationships-by-type',
  owns: [
    'packages/core/src/archive/opc.ts#relsOfType',
    'packages/core/src/archive/opc.ts#firstRelOfType',
  ],
  law: {
    statement:
      'relsOfType(set, suffix) returns, in document order, every relationship whose type string ends with the suffix (case-sensitive, the empty suffix matching all); firstRelOfType returns the first of those or undefined when none matches.',
    authority: 'core/src/archive/opc.ts contract (ECMA-376 Part 2 (OPC) §9.3 relationship Type URIs, matched by their trailing name)',
    limits: 'Up to seven relationships over nine type spellings and nine suffixes, including near misses.',
  },
  histories: { arbitrary: arbQueryPlan, runs: 300, fixedSeeds: [14, 2026] },
  work: { ratio: 1 },
  model(plan: QueryPlan) {
    const ids = plan.types.flatMap((type, i) => (type.slice(Math.max(0, type.length - plan.suffix.length)) === plan.suffix && type.length >= plan.suffix.length ? [`rId${i}`] : []));
    return { ids: returned(ids), first: returned(ids[0] ?? null) };
  },
  driver(plan: QueryPlan, observe) {
    const set = setFor(plan);
    observe('all', attempt(() => relsOfType(set, plan.suffix).map((r) => r.id)));
    observe('first', attempt(() => firstRelOfType(set, plan.suffix)?.id ?? null));
  },
  check(_plan: QueryPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    const want = expected as { ids: Outcome; first: Outcome };
    const all = sameOutcome('all', observed(observations, 'all'), want.ids);
    return all !== pass ? all : sameOutcome('first', observed(observations, 'first'), want.first);
  },
});

// ---------------------------------------------------------------------------------------------
// 8. isValidPartName & partNamesEquivalent (ECMA-376 Part 2 §9.1.1.1)
// ---------------------------------------------------------------------------------------------

const PART_NAME_CASES: ReadonlyArray<{ readonly name: string; readonly valid: boolean }> = [
  { name: '/word/document.xml', valid: true },
  { name: '/a', valid: true },
  { name: '/word/a..b/c.xml', valid: true },
  { name: '', valid: false },
  { name: '/', valid: false },
  { name: 'word/document.xml', valid: false },
  { name: '/word/', valid: false },
  { name: '/word//document.xml', valid: false },
  { name: '//word/document.xml', valid: false },
  { name: '/word/./document.xml', valid: false },
  { name: '/word/../document.xml', valid: false },
  { name: '/.', valid: false },
  { name: '/..', valid: false },
  { name: '/word/doc.', valid: false },
  { name: '/word./doc.xml', valid: false },
  { name: '/word/my doc.xml', valid: false },
  { name: '/word/ doc.xml', valid: false },
  { name: '/word\\doc.xml', valid: false },
  { name: '/word/a%2Fb.xml', valid: false },
  { name: '/word/a%2fb.xml', valid: false },
  { name: '/word/a%5Cb.xml', valid: false },
  { name: '/word/a%5cb.xml', valid: false },
  { name: '/word/a%zzb.xml', valid: false },
  { name: '/word/a%2', valid: false },
  { name: '/word/a%20b.xml', valid: true },
  { name: '/word/a%C3%A9.xml', valid: true },
  { name: '/_rels/.rels', valid: true },
  { name: '/[Content_Types].xml', valid: true },
];

oracleProperty({
  id: 'opc.part-name-validity',
  owns: ['packages/core/src/archive/opc.ts#isValidPartName'],
  law: {
    statement:
      'isValidPartName accepts only OPC part names starting with / whose /-separated segments are all non-empty, neither . nor .., and not ending with .; the name has no space, backslash or control character, only well-formed percent-escapes, and no escaped / or \\ (%2F, %5C in either case).',
    authority: 'ECMA-376 Part 2 (OPC) §9.1.1.1 Part Name syntax; office-format-facts formal/lean/OPC.lean',
    limits: 'Named corpus covering valid multi-segment names, root, trailing/double slashes, missing leading slash, dot segments, trailing-dot segments, spaces, backslashes and percent-encoding.',
  },
  histories: PART_NAME_CASES,
  work: { ratio: 1 },
  model(plan) {
    return plan.valid;
  },
  driver(plan, observe) {
    observe('valid', isValidPartName(plan.name));
  },
  check(_plan, observations, expected): Verdict {
    return differs('valid', 'part name validity', observations.find((o) => o.checkpoint === 'valid')?.value, expected) ?? pass;
  },
});

const PART_EQUIV_CASES: ReadonlyArray<{ readonly a: string; readonly b: string; readonly equiv: boolean }> = [
  { a: '/Word/Document.xml', b: '/word/document.xml', equiv: true },
  { a: '/WORD/STYLES.XML', b: '/word/styles.xml', equiv: true },
  { a: '/word/document.xml', b: '/word/styles.xml', equiv: false },
  { a: '/word/a.xml', b: '/word/a.xml/', equiv: false },
];

oracleProperty({
  id: 'opc.part-name-equivalence',
  owns: ['packages/core/src/archive/opc.ts#partNamesEquivalent'],
  law: {
    statement: 'partNamesEquivalent compares two OPC part names ASCII case-insensitively.',
    authority: 'ECMA-376 Part 2 (OPC) §9.1.1.1 Part Name equivalence; office-format-facts formal/lean/OPC.lean',
    limits: 'Named pairs with case variation and non-matching paths.',
  },
  histories: PART_EQUIV_CASES,
  work: { ratio: 1 },
  model(plan) {
    return plan.equiv;
  },
  driver(plan, observe) {
    observe('equiv', partNamesEquivalent(plan.a, plan.b));
  },
  check(_plan, observations, expected): Verdict {
    return differs('equiv', 'part name equivalence', observations.find((o) => o.checkpoint === 'equiv')?.value, expected) ?? pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 9. resolveContentType (ECMA-376 Part 2 §10.1.2.2.3, Round 18)
// ---------------------------------------------------------------------------------------------

const RESOLVE_CT_FIXTURE = {
  defaults: new Map<string, string>([
    ['rels', 'application/vnd.openxmlformats-package.relationships+xml'],
    ['xml', 'application/xml'],
    ['png', 'image/png'],
  ]),
  overrides: new Map<string, string>([['word/document.xml', 'application/vnd.document+xml']]),
  contentTypeOf: () => undefined,
};

const RESOLVE_CT_CASES: ReadonlyArray<{ readonly part: string; readonly type: string | null }> = [
  { part: '/word/document.xml', type: 'application/vnd.document+xml' },
  { part: '/WORD/Document.XML', type: 'application/vnd.document+xml' },
  { part: 'word/document.xml', type: 'application/vnd.document+xml' },
  { part: '/word/styles.xml', type: 'application/xml' },
  { part: '/_rels/.rels', type: 'application/vnd.openxmlformats-package.relationships+xml' },
  { part: '/word/_rels/document.xml.rels', type: 'application/vnd.openxmlformats-package.relationships+xml' },
  { part: '/word/media/IMAGE1.PNG', type: 'image/png' },
  { part: '/word/media/a.b/noext', type: null },
  { part: '/word/media/trailing.', type: null },
  { part: '/word/media/image1.jpeg', type: null },
];

oracleProperty({
  id: 'opc.resolve-content-type',
  owns: ['packages/core/src/archive/opc.ts#resolveContentType'],
  law: {
    statement:
      'resolveContentType answers with the Override whose part name equals the (leading-slash, lower-cased) part name, otherwise with the Default for the lower-cased text after the LAST dot of the final segment (so /_rels/.rels resolves through the rels Default), otherwise undefined.',
    authority: 'ECMA-376 Part 2 (OPC) §10.1.2.2.3 Content Types stream; office-format-facts Round 18',
    limits: 'Named parts over a fixed Default/Override table: case variants, dotfiles, missing/trailing extension, directory dots.',
  },
  histories: RESOLVE_CT_CASES,
  work: { ratio: 1 },
  model(plan) {
    return plan.type;
  },
  driver(plan, observe) {
    observe('type', resolveContentType(RESOLVE_CT_FIXTURE, plan.part) ?? null);
  },
  check(_plan, observations, expected): Verdict {
    return differs('type', 'resolved content type', observations.find((o) => o.checkpoint === 'type')?.value, expected) ?? pass;
  },
});
