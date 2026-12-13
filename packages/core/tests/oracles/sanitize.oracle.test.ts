import fc from 'fast-check';
import { oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { sanitizeCssColor, sanitizeHref } from '../../src/security/sanitize.js';

// ---------------------------------------------------------------------------------------------
// Vocabulary
//
// The models below never re-implement the production regular expressions. Every history is built
// from named parts (scheme, host, payload, padding, obfuscation) and the expected verdict follows
// from which part was used, so a wrong production rule cannot be hidden by a copied one.
// ---------------------------------------------------------------------------------------------

/** Characters that `String.prototype.trim` removes and that a hostile href may be wrapped in. */
const TRIM_PAD = [' ', '  ', '\t', '\n', '\r\n', '\u00a0', '\ufeff', '\u2028', '\u2029', '\u3000', ' \t '] as const;
/** C0 / DEL / C1 control characters, which browsers drop inside a URL. */
const CONTROLS = ['\u0000', '\u0001', '\u0008', '\u000b', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f', '\t', '\n', '\r'] as const;
/** Zero-width and invisible characters that survive `trim()` and are not control characters. */
const INVISIBLES = ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2028', '\u2029', '\ufeff'] as const;
/** Whitespace that is *visible to the URL grammar*: not allowed immediately after `scheme://`. */
const HOST_WHITESPACE = [' ', '\u00a0', '\u2003', '\u3000'] as const;

/** Production must never throw on a string, `undefined` or `null`: a throw is recorded as data so a law judges it. */
function attempt<T>(fn: () => T): T | { readonly threw: string } {
  try {
    return fn();
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const isControl = (ch: string): boolean => {
  const c = ch.charCodeAt(0);
  return c <= 0x1f || (c >= 0x7f && c <= 0x9f);
};
const dropControls = (s: string): string => [...s].filter((ch) => !isControl(ch)).join('');

/** Case-mix every letter of `word` according to the `mask` bit pattern. */
function caseMix(word: string, mask: number): string {
  return [...word].map((ch, i) => (((mask >> i) & 1) === 1 ? ch.toUpperCase() : ch)).join('');
}

const arbMask = fc.integer({ min: 0, max: 0xffff });
const arbPad = fc.constantFrom('', ...TRIM_PAD);
const arbHostWord = fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,10}$/);
const arbPathTail = fc.oneof(
  fc.constant(''),
  fc.stringMatching(/^\/[A-Za-z0-9._~%/-]{0,12}$/),
  fc.stringMatching(/^\/[a-z]{1,4}\?q=[a-z0-9]{1,4}(#[a-z]{0,3})?$/),
  fc.stringMatching(/^\/a b\/c[a-z]{0,3}$/), // an inner space is preserved verbatim
  fc.constant('/?next=javascript:alert(1)'), // a hostile string *after* a legitimate scheme is only data
  fc.constant('/path:with:colons'),
);
const arbPayload = fc.stringMatching(/^[A-Za-z0-9._%+@-][A-Za-z0-9._%+@:-]{0,10}$/);
const arbFragment = fc.stringMatching(/^[A-Za-z0-9_.:/?=&%-]{1,12}$/);
const arbControlRun = fc.array(fc.constantFrom(...CONTROLS), { minLength: 1, maxLength: 3 }).map((a) => a.join(''));

/** Inserts `ctrl` at an arbitrary offset of `core`. */
const withControlAt = (core: string, ctrl: string, at: number): string => {
  const i = core.length === 0 ? 0 : at % (core.length + 1);
  return core.slice(0, i) + ctrl + core.slice(i);
};

// ---------------------------------------------------------------------------------------------
// sanitizeHref
// ---------------------------------------------------------------------------------------------

type HrefPlan =
  | { readonly kind: 'nullish'; readonly value: undefined | null }
  | { readonly kind: 'blank'; readonly raw: string }
  | { readonly kind: 'anchor'; readonly padL: string; readonly padR: string; readonly fragment: string; readonly ctrl: string; readonly at: number }
  | { readonly kind: 'bareHash'; readonly padL: string; readonly padR: string; readonly ctrl: string }
  | {
      readonly kind: 'web';
      readonly secure: boolean;
      readonly mask: number;
      readonly host: string;
      readonly tail: string;
      readonly padL: string;
      readonly padR: string;
      readonly ctrl: string;
      readonly at: number;
    }
  | {
      readonly kind: 'webHostless';
      readonly secure: boolean;
      readonly mask: number;
      readonly variant: 'empty' | 'slash' | 'space' | 'oneSlash' | 'noSlash';
      readonly space: string;
      readonly padL: string;
      readonly padR: string;
    }
  | { readonly kind: 'mail'; readonly scheme: 'mailto' | 'tel'; readonly mask: number; readonly payload: string; readonly padL: string; readonly padR: string; readonly ctrl: string; readonly at: number }
  | { readonly kind: 'mailBare'; readonly scheme: 'mailto' | 'tel'; readonly mask: number; readonly invisible: string; readonly padL: string; readonly padR: string; readonly ctrl: string }
  | { readonly kind: 'dangerous'; readonly scheme: string; readonly mask: number; readonly body: string; readonly padL: string; readonly padR: string; readonly ctrl: string; readonly at: number }
  | {
      readonly kind: 'obfuscatedAllowed';
      readonly scheme: 'https' | 'http' | 'mailto' | 'tel';
      readonly where: number;
      readonly junk: string;
      readonly padL: string;
      readonly body: string;
    }
  | { readonly kind: 'relative'; readonly raw: string };

const DANGEROUS_SCHEMES = ['javascript', 'vbscript', 'data', 'file', 'ftp', 'blob', 'about', 'jar', 'view-source', 'x-custom', 'ssh', 'chrome'] as const;
const OBFUSCATION_JUNK = [...INVISIBLES, ' ', '\u00a0', '\u3000'] as const;

const arbHrefPlan: fc.Arbitrary<HrefPlan> = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom<undefined | null>(undefined, null).map((value): HrefPlan => ({ kind: 'nullish', value })) },
  {
    weight: 2,
    arbitrary: fc
      .array(fc.constantFrom('', ...TRIM_PAD, ...CONTROLS), { maxLength: 4 })
      .map((a): HrefPlan => ({ kind: 'blank', raw: a.join('') })),
  },
  {
    weight: 5,
    arbitrary: fc
      .record({ padL: arbPad, padR: arbPad, fragment: arbFragment, ctrl: fc.oneof(fc.constant(''), arbControlRun), at: fc.nat(30) })
      .map((r): HrefPlan => ({ kind: 'anchor', ...r })),
  },
  {
    weight: 2,
    arbitrary: fc
      .record({ padL: arbPad, padR: arbPad, ctrl: fc.oneof(fc.constant(''), arbControlRun) })
      .map((r): HrefPlan => ({ kind: 'bareHash', ...r })),
  },
  {
    weight: 8,
    arbitrary: fc
      .record({
        secure: fc.boolean(),
        mask: arbMask,
        host: arbHostWord,
        tail: arbPathTail,
        padL: arbPad,
        padR: arbPad,
        ctrl: fc.oneof({ weight: 3, arbitrary: fc.constant('') }, { weight: 1, arbitrary: arbControlRun }),
        at: fc.nat(60),
      })
      .map((r): HrefPlan => ({ kind: 'web', ...r })),
  },
  {
    weight: 5,
    arbitrary: fc
      .record({
        secure: fc.boolean(),
        mask: arbMask,
        variant: fc.constantFrom<'empty' | 'slash' | 'space' | 'oneSlash' | 'noSlash'>('empty', 'slash', 'space', 'oneSlash', 'noSlash'),
        space: fc.constantFrom(...HOST_WHITESPACE),
        padL: arbPad,
        padR: arbPad,
      })
      .map((r): HrefPlan => ({ kind: 'webHostless', ...r })),
  },
  {
    weight: 6,
    arbitrary: fc
      .record({
        scheme: fc.constantFrom<'mailto' | 'tel'>('mailto', 'tel'),
        mask: arbMask,
        payload: arbPayload,
        padL: arbPad,
        padR: arbPad,
        ctrl: fc.oneof({ weight: 3, arbitrary: fc.constant('') }, { weight: 1, arbitrary: arbControlRun }),
        at: fc.nat(30),
      })
      .map((r): HrefPlan => ({ kind: 'mail', ...r })),
  },
  {
    weight: 4,
    arbitrary: fc
      .record({
        scheme: fc.constantFrom<'mailto' | 'tel'>('mailto', 'tel'),
        mask: arbMask,
        invisible: fc.constantFrom('', ...INVISIBLES.filter((c) => c !== '\u2028' && c !== '\u2029' && c !== '\ufeff'), ' ', '\t'),
        padL: arbPad,
        padR: arbPad,
        ctrl: fc.oneof(fc.constant(''), arbControlRun),
      })
      .map((r): HrefPlan => ({ kind: 'mailBare', ...r })),
  },
  {
    weight: 8,
    arbitrary: fc
      .record({
        scheme: fc.constantFrom(...DANGEROUS_SCHEMES),
        mask: arbMask,
        body: fc.oneof(fc.constant(''), fc.stringMatching(/^[A-Za-z0-9(),;:/=+ ._-]{0,16}$/)),
        padL: arbPad,
        padR: arbPad,
        ctrl: fc.oneof(fc.constant(''), arbControlRun),
        at: fc.nat(30),
      })
      .map((r): HrefPlan => ({ kind: 'dangerous', ...r })),
  },
  {
    weight: 8,
    arbitrary: fc
      .record({
        scheme: fc.constantFrom<'https' | 'http' | 'mailto' | 'tel'>('https', 'http', 'mailto', 'tel'),
        where: fc.nat(8),
        junk: fc.constantFrom(...OBFUSCATION_JUNK),
        padL: arbPad,
        body: arbHostWord,
      })
      .map((r): HrefPlan => ({ kind: 'obfuscatedAllowed', ...r })),
  },
  {
    weight: 4,
    arbitrary: fc
      .oneof(
        fc.stringMatching(/^[a-z0-9._-]{1,10}(\/[a-z0-9._-]{1,6}){0,2}$/), // `page.html`, `a/b`
        fc.stringMatching(/^\/[a-z0-9._-]{1,8}(\/[a-z0-9._-]{1,6}){0,2}$/), // `/abs/path`
        fc.stringMatching(/^\/\/[a-z0-9.-]{1,10}(\/[a-z0-9._-]{0,6})?$/), // protocol-relative `//host/x`
        fc.stringMatching(/^\.{1,2}\/[a-z0-9._-]{1,8}$/),
        fc.stringMatching(/^[a-z0-9]{1,6}\/[a-z0-9]{1,6}:[a-z0-9]{1,4}$/), // colon only after a slash
        fc.stringMatching(/^\/\/[a-z0-9.-]{1,8}\/https:\/\/x$/), // an allowed scheme buried in a path
        fc.stringMatching(/^\?[a-z]{1,4}=https:\/\/x$/),
        fc.stringMatching(/^[a-z]{1,6}$/),
      )
      .map((raw): HrefPlan => ({ kind: 'relative', raw })),
  },
);

const padded = (padL: string, core: string, padR: string): string => padL + core + padR;

function materializeHref(plan: HrefPlan): string | undefined | null {
  switch (plan.kind) {
    case 'nullish':
      return plan.value;
    case 'blank':
      return plan.raw;
    case 'anchor':
      return padded(plan.padL, withControlAt(`#${plan.fragment}`, plan.ctrl, plan.at), plan.padR);
    case 'bareHash':
      return padded(plan.padL, `#${plan.ctrl}`, plan.padR);
    case 'web': {
      const core = `${caseMix(plan.secure ? 'https' : 'http', plan.mask)}://${plan.host}${plan.tail}`;
      return padded(plan.padL, withControlAt(core, plan.ctrl, plan.at), plan.padR);
    }
    case 'webHostless': {
      const scheme = caseMix(plan.secure ? 'https' : 'http', plan.mask);
      const rest = { empty: '://', slash: ':///path', space: `://${plan.space}host.example`, oneSlash: ':/host.example', noSlash: ':host.example' }[plan.variant];
      return padded(plan.padL, scheme + rest, plan.padR);
    }
    case 'mail':
      return padded(plan.padL, withControlAt(`${caseMix(plan.scheme, plan.mask)}:${plan.payload}`, plan.ctrl, plan.at), plan.padR);
    case 'mailBare':
      return padded(plan.padL, `${caseMix(plan.scheme, plan.mask)}:${plan.invisible}${plan.ctrl}`, plan.padR);
    case 'dangerous':
      return padded(plan.padL, withControlAt(`${caseMix(plan.scheme, plan.mask)}:${plan.body}`, plan.ctrl, plan.at), plan.padR);
    case 'obfuscatedAllowed': {
      const at = 1 + (plan.where % plan.scheme.length); // strictly inside the scheme word
      const scheme = plan.scheme.slice(0, at) + plan.junk + plan.scheme.slice(at);
      const sep = plan.scheme === 'https' || plan.scheme === 'http' ? '://' : ':';
      return padded(plan.padL, `${scheme}${sep}${plan.body}`, '');
    }
    case 'relative':
      return plan.raw;
  }
}

/** The href the oracle promises: what a browser would accept as safe, with ignored controls removed. */
function expectedHref(plan: HrefPlan): string | null {
  switch (plan.kind) {
    case 'nullish':
    case 'blank':
    case 'bareHash':
    case 'webHostless':
    case 'mailBare':
    case 'dangerous':
    case 'obfuscatedAllowed':
    case 'relative':
      return null;
    case 'anchor':
      return `#${plan.fragment}`;
    case 'web':
      return `${caseMix(plan.secure ? 'https' : 'http', plan.mask)}://${plan.host}${plan.tail}`;
    case 'mail':
      return `${caseMix(plan.scheme, plan.mask)}:${plan.payload}`;
  }
}

oracleProperty({
  id: 'sanitize.href-allowlist',
  owns: ['packages/core/src/security/sanitize.ts#sanitizeHref'],
  law: {
    statement:
      'sanitizeHref only ever returns null or a link whose scheme is https, http, mailto or tel (case-insensitive), or an internal #anchor. javascript:, vbscript:, data: and every other scheme, relative and protocol-relative URLs, hostless http(s) URLs, bare mailto:/tel:/# and schemes obfuscated with whitespace or zero-width characters are refused. Control characters are dropped from an accepted link, surrounding whitespace is trimmed, and everything else is returned unchanged.',
    authority:
      'OWASP XSS Filter Evasion Cheat Sheet (scheme obfuscation with tab/newline/control/zero-width characters); WHATWG URL Standard §4.4 (basic URL parser strips ASCII tab/newline); ECMA-376 §17.16.22 / §21.2.2 hyperlink targets rendered as <a href>.',
    limits:
      'Does not judge the content of a host or mailbox, percent-encoding, or whether a http(s) URL resolves. A zero-width character after `scheme://` is not treated as part of the host grammar and is not exercised.',
  },
  histories: {
    arbitrary: arbHrefPlan,
    runs: 400,
    fixedSeeds: [11, 2026, 7],
  },
  work: { ratio: 1 },
  model(plan) {
    return { expected: expectedHref(plan), raw: materializeHref(plan) ?? null };
  },
  driver(plan, observe) {
    const raw = materializeHref(plan);
    observe('href', attempt(() => sanitizeHref(raw)));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'href')?.value;
    const expected = expectedHref(plan);
    if (actual !== expected) {
      return violation('href', `sanitizeHref(${JSON.stringify(materializeHref(plan))}) = ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)} (${plan.kind})`, 'href allowlist', {
        actual,
        expected,
      });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// sanitizeHref: curated hostile and benign corpus (named attacks, not random strings)
// ---------------------------------------------------------------------------------------------

interface HrefCase {
  readonly raw: string | undefined | null;
  readonly expected: string | null;
}

const HREF_CORPUS: readonly HrefCase[] = [
  { raw: undefined, expected: null },
  { raw: null, expected: null },
  { raw: '', expected: null },
  { raw: '   \t\n', expected: null },
  { raw: '\u0000\u0001\u007f\u009f', expected: null },
  { raw: 'https://example.com', expected: 'https://example.com' },
  { raw: 'http://example.com/a?b=c#d', expected: 'http://example.com/a?b=c#d' },
  { raw: 'HTTPS://EXAMPLE.COM', expected: 'HTTPS://EXAMPLE.COM' },
  { raw: '  https://example.com/x  ', expected: 'https://example.com/x' },
  { raw: '\u00a0\ufeffhttps://example.com\u00a0', expected: 'https://example.com' },
  { raw: 'ht\ttps://example.com', expected: 'https://example.com' },
  { raw: 'https://exa\nmple.com', expected: 'https://example.com' },
  { raw: 'mailto:someone@example.com', expected: 'mailto:someone@example.com' },
  { raw: 'MAILTO:someone@example.com?subject=hi', expected: 'MAILTO:someone@example.com?subject=hi' },
  { raw: 'tel:+15551234567', expected: 'tel:+15551234567' },
  { raw: 'Tel:555', expected: 'Tel:555' },
  { raw: '#section-2', expected: '#section-2' },
  { raw: ' #bookmark ', expected: '#bookmark' },
  { raw: '#a', expected: '#a' },
  { raw: '#', expected: null },
  { raw: ' # ', expected: null },
  { raw: '#\u0001', expected: null },
  { raw: 'javascript:alert(1)', expected: null },
  { raw: 'JaVaScRiPt:alert(1)', expected: null },
  { raw: ' javascript:alert(1)', expected: null },
  { raw: 'java\tscript:alert(1)', expected: null },
  { raw: 'java\nscript:alert(1)', expected: null },
  { raw: 'java\u0000script:alert(1)', expected: null },
  { raw: 'java\u200Bscript:alert(1)', expected: null },
  { raw: 'java\u200Escript:alert(1)', expected: null },
  { raw: '\u200Bjavascript:alert(1)', expected: null },
  { raw: 'jav&#x09;ascript:alert(1)', expected: null },
  { raw: 'vbscript:msgbox(1)', expected: null },
  { raw: 'data:text/html;base64,PHNjcmlwdD4=', expected: null },
  { raw: 'DATA:text/html,<script>', expected: null },
  { raw: 'file:///etc/passwd', expected: null },
  { raw: 'ftp://example.com/x', expected: null },
  { raw: 'blob:https://example.com/uuid', expected: null },
  { raw: '//evil.example/x', expected: null },
  { raw: '/relative/path', expected: null },
  { raw: 'page.html', expected: null },
  { raw: './a:b', expected: null },
  { raw: 'x/https://example.com', expected: null },
  { raw: 'https://', expected: null },
  { raw: 'https:///etc/passwd', expected: null },
  { raw: 'https:// example.com', expected: null },
  { raw: 'https:/example.com', expected: null },
  { raw: 'https:example.com', expected: null },
  { raw: 'http://', expected: null },
  { raw: 'mailto:', expected: null },
  { raw: 'tel:', expected: null },
  { raw: 'mailto:\u200B', expected: null },
  { raw: 'tel: ', expected: null },
  { raw: 'ht\u200Btps://example.com', expected: null },
  { raw: 'https\u200B://example.com', expected: null },
  { raw: 'https ://example.com', expected: null },
  { raw: 'mail to:x@example.com', expected: null },
  { raw: '\u200Bhttps://example.com', expected: null },
  { raw: ':https://example.com', expected: null },
  { raw: '1https://example.com', expected: null },
];

oracleProperty({
  id: 'sanitize.href-named-attacks',
  owns: ['packages/core/src/security/sanitize.ts#sanitizeHref'],
  law: {
    statement:
      'Every named href attack in the corpus (javascript/vbscript/data URLs, tab/newline/NUL/zero-width obfuscation, protocol-relative and relative URLs, hostless or bare schemes) is refused, and every named benign link (https, http, mailto, tel, #anchor, padded, case-mixed) is returned trimmed and control-free.',
    authority: 'OWASP XSS Filter Evasion Cheat Sheet; WHATWG URL Standard §4.4; ECMA-376 §17.16.22 hyperlink targets.',
    limits: 'A fixed corpus: random coverage of the same laws is the job of sanitize.href-allowlist.',
  },
  histories: HREF_CORPUS,
  work: { ratio: 1 },
  model(plan: HrefCase) {
    return { expected: plan.expected };
  },
  driver(plan: HrefCase, observe) {
    observe('href', attempt(() => sanitizeHref(plan.raw)));
  },
  check(plan: HrefCase, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'href')?.value;
    if (actual !== plan.expected) {
      return violation('href', `sanitizeHref(${JSON.stringify(plan.raw)}) = ${JSON.stringify(actual)}, expected ${JSON.stringify(plan.expected)}`, 'named attack corpus', {
        actual,
        expected: plan.expected,
      });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// sanitizeCssColor
// ---------------------------------------------------------------------------------------------

type ColorPlan =
  | { readonly kind: 'nullish'; readonly value: undefined | null }
  | { readonly kind: 'auto'; readonly mask: number; readonly padL: string; readonly padR: string }
  | { readonly kind: 'blank'; readonly raw: string }
  | { readonly kind: 'hex6'; readonly digits: string; readonly hash: boolean; readonly mask: number; readonly padL: string; readonly padR: string }
  | { readonly kind: 'hex3'; readonly digits: string; readonly hash: boolean; readonly mask: number; readonly padL: string; readonly padR: string }
  | {
      readonly kind: 'rgb';
      readonly channels: readonly [number, number, number];
      readonly pad: readonly [string, string, string, string, string, string, string, string];
      readonly zeros: readonly [number, number, number];
      readonly mask: number;
      readonly padL: string;
      readonly padR: string;
    }
  | { readonly kind: 'invalid'; readonly raw: string };

const HEX_DIGIT = fc.constantFrom(...'0123456789abcdefABCDEF'.split(''));
const arbHexRun = (n: number): fc.Arbitrary<string> => fc.array(HEX_DIGIT, { minLength: n, maxLength: n }).map((a) => a.join(''));
const arbColorPad = fc.constantFrom('', ' ', '\t', '\n', '  ', '\u00a0', '\ufeff', '\u3000', ' \r\n ');
const arbSp = fc.constantFrom('', ' ', '\t', '  ');
/** Channel 0..255 (valid) or 256..999 (out of range) */
const arbChannel = fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 0, max: 255 }) }, { weight: 2, arbitrary: fc.integer({ min: 256, max: 999 }) }, { weight: 1, arbitrary: fc.constantFrom(0, 255, 256, 99, 100, 9, 10) });

const NOT_COLORS = [
  'red',
  'blue',
  'transparent',
  'inherit',
  'currentColor',
  'none',
  '#',
  '##fff',
  '###ffffff',
  '#f',
  '#ff',
  '#ffff',
  '#fffff',
  '#fffffff',
  '#ffffffff',
  'f',
  'ff',
  'ffff',
  'fffff',
  'fffffff',
  '#ggg',
  '#gggggg',
  'zzzzzz',
  '12345g',
  '#12 345',
  '#12\n345',
  'x#fff',
  '#fff;',
  '#fff x',
  'ffffff ff',
  'rgb(1,2)',
  'rgb(1,2,3,4)',
  'rgb(1 2 3)',
  'rgb(-1,2,3)',
  'rgb(1.5,2,3)',
  'rgb(1,2,3',
  'rgb 1,2,3)',
  'rgb(a,b,c)',
  'rgb(,,)',
  'rgb()',
  'rgb(1000,2,3)',
  'rgb(0001,2,3)',
  'rgb(1,2,3)x',
  'xrgb(1,2,3)',
  'rgba(1,2,3,0.5)',
  'rgba(1,2,3,1)',
  'hsl(0,0%,0%)',
  'url(javascript:alert(1))',
  'expression(alert(1))',
  '0xffffff',
  'auto auto',
  'autos',
  'aut',
] as const;

const arbColorPlan: fc.Arbitrary<ColorPlan> = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom<undefined | null>(undefined, null).map((value): ColorPlan => ({ kind: 'nullish', value })) },
  { weight: 2, arbitrary: fc.record({ mask: arbMask, padL: arbColorPad, padR: arbColorPad }).map((r): ColorPlan => ({ kind: 'auto', ...r })) },
  {
    weight: 2,
    arbitrary: fc.array(fc.constantFrom('', ' ', '\t', '\n', '\u00a0'), { maxLength: 4 }).map((a): ColorPlan => ({ kind: 'blank', raw: a.join('') })),
  },
  {
    weight: 8,
    arbitrary: fc.record({ digits: arbHexRun(6), hash: fc.boolean(), mask: arbMask, padL: arbColorPad, padR: arbColorPad }).map((r): ColorPlan => ({ kind: 'hex6', ...r })),
  },
  {
    weight: 8,
    arbitrary: fc.record({ digits: arbHexRun(3), hash: fc.boolean(), mask: arbMask, padL: arbColorPad, padR: arbColorPad }).map((r): ColorPlan => ({ kind: 'hex3', ...r })),
  },
  {
    weight: 10,
    arbitrary: fc
      .record({
        channels: fc.tuple(arbChannel, arbChannel, arbChannel),
        pad: fc.tuple(arbSp, arbSp, arbSp, arbSp, arbSp, arbSp, arbSp, arbSp),
        zeros: fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 })),
        mask: fc.integer({ min: 0, max: 7 }),
        padL: arbColorPad,
        padR: arbColorPad,
      })
      .map((r): ColorPlan => ({ kind: 'rgb', ...r })),
  },
  { weight: 4, arbitrary: fc.constantFrom(...NOT_COLORS).map((raw): ColorPlan => ({ kind: 'invalid', raw })) },
);

/** Pads `n` to at most three digits with leading zeros (never producing a fourth digit). */
function digitsOf(n: number, zeros: number): string {
  const s = String(n);
  return '0'.repeat(Math.max(0, Math.min(zeros, 3 - s.length))) + s;
}

function materializeColor(plan: ColorPlan): string | undefined | null {
  switch (plan.kind) {
    case 'nullish':
      return plan.value;
    case 'auto':
      return plan.padL + caseMix('auto', plan.mask) + plan.padR;
    case 'blank':
      return plan.raw;
    case 'hex6':
    case 'hex3':
      return plan.padL + (plan.hash ? '#' : '') + caseMix(plan.digits, plan.mask) + plan.padR;
    case 'rgb': {
      const [r, g, b] = plan.channels;
      const [p0, p1, p2, p3, p4, p5, p6, p7] = plan.pad;
      const fn = caseMix('rgb', plan.mask);
      return `${plan.padL}${fn}(${p0}${digitsOf(r, plan.zeros[0])}${p1},${p2}${digitsOf(g, plan.zeros[1])}${p3},${p4}${digitsOf(b, plan.zeros[2])}${p5 + p6 + p7})${plan.padR}`;
    }
    case 'invalid':
      return plan.raw;
  }
}

const hex2 = (n: number): string => (n < 16 ? '0' : '') + n.toString(16);

function expectedColor(plan: ColorPlan): string | undefined {
  switch (plan.kind) {
    case 'nullish':
    case 'auto':
    case 'blank':
    case 'invalid':
      return undefined;
    case 'hex6':
      return `#${plan.digits.toLowerCase()}`;
    case 'hex3': {
      const d = plan.digits.toLowerCase();
      return `#${d[0]}${d[0]}${d[1]}${d[1]}${d[2]}${d[2]}`;
    }
    case 'rgb': {
      const [r, g, b] = plan.channels;
      if (r > 255 || g > 255 || b > 255) return undefined;
      return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
    }
  }
}

oracleProperty({
  id: 'sanitize.css-color-normalization',
  owns: ['packages/core/src/security/sanitize.ts#sanitizeCssColor'],
  law: {
    statement:
      'sanitizeCssColor returns lowercase #rrggbb for #RGB, #RRGGBB, bare RRGGBB / RGB (OOXML style) and rgb(r,g,b) with every channel in 0..255 (surrounding whitespace and letter case ignored, #RGB expanded digit by digit), and undefined for null, empty, "auto", out-of-range channels and every other string, so nothing but a six-digit hex can reach a style attribute.',
    authority: 'ECMA-376 §17.18.38 ST_HexColor (RRGGBB | auto); CSS Color Module Level 4 §5 (hex and rgb() notation).',
    limits: 'Named colors, hsl(), rgba() and alpha channels are intentionally not accepted and are only checked to be refused.',
  },
  histories: {
    arbitrary: arbColorPlan,
    runs: 500,
    fixedSeeds: [11, 2026, 7],
  },
  work: { ratio: 1 },
  model(plan) {
    return { expected: expectedColor(plan) ?? null };
  },
  driver(plan, observe) {
    const raw = materializeColor(plan);
    observe('color', attempt(() => sanitizeCssColor(raw) ?? null));
  },
  check(plan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'color')?.value;
    const expected = expectedColor(plan) ?? null;
    if (actual !== expected) {
      return violation('color', `sanitizeCssColor(${JSON.stringify(materializeColor(plan))}) = ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)} (${plan.kind})`, 'css color normalization', {
        actual,
        expected,
      });
    }
    if (typeof actual === 'string' && !/^#[0-9a-f]{6}$/.test(actual)) {
      return violation('color', `non-canonical output ${JSON.stringify(actual)}`, 'output is lowercase #rrggbb');
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// Cross-function law: anything sanitizeCssColor accepts is a safe CSS token, and anything
// sanitizeHref accepts survives a second pass unchanged (idempotence).
// ---------------------------------------------------------------------------------------------

const arbHostileString = fc.oneof(
  arbHrefPlan.map((p) => materializeHref(p) ?? ''),
  arbColorPlan.map((p) => materializeColor(p) ?? ''),
  fc.string({ maxLength: 24 }),
  fc.string({ unit: 'binary', maxLength: 16 }),
);

oracleProperty({
  id: 'sanitize.output-is-safe-and-idempotent',
  owns: ['packages/core/src/security/sanitize.ts#sanitizeHref', 'packages/core/src/security/sanitize.ts#sanitizeCssColor'],
  law: {
    statement:
      'For any input string: an accepted href contains no control characters, never starts with whitespace, starts with # or one of https:, http:, mailto:, tel:, and is a fixed point of sanitizeHref; an accepted color is a fixed point of sanitizeCssColor and matches #rrggbb exactly.',
    authority: 'OWASP XSS Prevention Cheat Sheet (output must be a closed allowlist); ECMA-376 §17.18.38.',
    limits: 'Says nothing about which inputs are accepted; that is the job of the allowlist and normalization properties.',
  },
  histories: {
    arbitrary: arbHostileString,
    runs: 400,
    fixedSeeds: [11, 2026],
  },
  work: { ratio: 1 },
  model(raw: string) {
    return { raw };
  },
  driver(raw: string, observe) {
    const href = attempt(() => sanitizeHref(raw));
    observe('href', href);
    observe('hrefAgain', typeof href === 'string' ? attempt(() => sanitizeHref(href)) : null);
    const color = attempt(() => sanitizeCssColor(raw) ?? null);
    observe('color', color);
    observe('colorAgain', typeof color === 'string' ? attempt(() => sanitizeCssColor(color) ?? null) : null);
  },
  check(raw: string, observations: ReadonlyArray<Observation>): Verdict {
    const by = new Map(observations.map((o) => [o.checkpoint, o.value]));
    const href = by.get('href');
    if (typeof href === 'string') {
      if ([...href].some(isControl)) return violation('href', `control character in ${JSON.stringify(href)}`, 'no control characters');
      if (href !== href.trim()) return violation('href', `untrimmed href ${JSON.stringify(href)}`, 'trimmed');
      if (!/^(#|https:|http:|mailto:|tel:)/i.test(href)) return violation('href', `scheme outside the allowlist: ${JSON.stringify(href)}`, 'allowlist');
      if (href !== dropControls(href) || by.get('hrefAgain') !== href) {
        return violation('hrefAgain', `not idempotent: ${JSON.stringify(href)} -> ${JSON.stringify(by.get('hrefAgain'))}`, 'idempotence');
      }
    } else if (href !== null) {
      return violation('href', `href is neither string nor null: ${JSON.stringify(href)}`, 'null or string');
    }
    const color = by.get('color');
    if (typeof color === 'string') {
      if (!/^#[0-9a-f]{6}$/.test(color)) return violation('color', `non-canonical ${JSON.stringify(color)} for ${JSON.stringify(raw)}`, '#rrggbb');
      if (by.get('colorAgain') !== color) return violation('colorAgain', `not idempotent: ${color}`, 'idempotence');
    } else if (color !== null) {
      return violation('color', `color is neither string nor null: ${JSON.stringify(color)}`, 'string or null');
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// sanitizeCssColor: one history per named input, so the work bound judges each of them alone
// (an input that must be refused early must not be handed to the hex and rgb() matchers).
// ---------------------------------------------------------------------------------------------

interface ColorCase {
  readonly raw: string | undefined | null;
  readonly expected: string | null;
}

const COLOR_CORPUS: readonly ColorCase[] = [
  { raw: undefined, expected: null },
  { raw: null, expected: null },
  { raw: '', expected: null },
  { raw: '   ', expected: null },
  { raw: 'auto', expected: null },
  { raw: 'AUTO', expected: null },
  { raw: ' Auto\t', expected: null },
  { raw: 'aUtO', expected: null },
  { raw: 'FF0000', expected: '#ff0000' },
  { raw: 'ff0000', expected: '#ff0000' },
  { raw: '#00FF7f', expected: '#00ff7f' },
  { raw: ' #123ABC ', expected: '#123abc' },
  { raw: '#FA0', expected: '#ffaa00' },
  { raw: 'fa0', expected: '#ffaa00' },
  { raw: 'ABC', expected: '#aabbcc' },
  { raw: '#000', expected: '#000000' },
  { raw: 'rgb(0,0,0)', expected: '#000000' },
  { raw: 'rgb(255,255,255)', expected: '#ffffff' },
  { raw: 'rgb(255, 128, 0)', expected: '#ff8000' },
  { raw: 'RGB( 1 , 2 , 3 )', expected: '#010203' },
  { raw: ' rgb(16,17,18) ', expected: '#101112' },
  { raw: 'rgb(007,008,009)', expected: '#070809' },
  { raw: 'rgb(256,0,0)', expected: null },
  { raw: 'rgb(0,256,0)', expected: null },
  { raw: 'rgb(0,0,256)', expected: null },
  { raw: 'rgb(999,999,999)', expected: null },
  { raw: 'rgb(1000,0,0)', expected: null },
  { raw: 'rgb(-1,0,0)', expected: null },
  { raw: 'rgb(0,0)', expected: null },
  { raw: 'rgba(0,0,0,1)', expected: null },
  { raw: 'red', expected: null },
  { raw: '#ffff', expected: null },
  { raw: '#fffff', expected: null },
  { raw: '#fffffff', expected: null },
  { raw: '#ggg', expected: null },
  { raw: 'url(javascript:alert(1))', expected: null },
  { raw: 'red; background:url(x)', expected: null },
];

oracleProperty({
  id: 'sanitize.css-color-named-inputs',
  owns: ['packages/core/src/security/sanitize.ts#sanitizeCssColor'],
  law: {
    statement:
      'Each named color input is either normalized to lowercase #rrggbb (hex with or without #, 3 or 6 digits, rgb() with channels 0..255) or refused (null, empty, auto in any case, out-of-range channels, malformed notation, CSS injection), and the refusal of auto/empty input happens before any color matcher runs.',
    authority: 'ECMA-376 §17.18.38 ST_HexColor (RRGGBB | auto); CSS Color Module Level 4 §5.',
    limits: 'A fixed corpus: random coverage of the same laws is the job of sanitize.css-color-normalization.',
  },
  histories: COLOR_CORPUS,
  work: { ratio: 1 },
  model(plan: ColorCase) {
    return { expected: plan.expected };
  },
  driver(plan: ColorCase, observe) {
    observe('color', attempt(() => sanitizeCssColor(plan.raw) ?? null));
  },
  check(plan: ColorCase, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observations.find((o) => o.checkpoint === 'color')?.value;
    if (actual !== plan.expected) {
      return violation('color', `sanitizeCssColor(${JSON.stringify(plan.raw)}) = ${JSON.stringify(actual)}, expected ${JSON.stringify(plan.expected)}`, 'named color corpus', {
        actual,
        expected: plan.expected,
      });
    }
    return pass;
  },
});
