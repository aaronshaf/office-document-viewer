/**
 * First-principles ISO 32000-1 / 32000-2 PDF parser producing a fixed-layout `PdfDocumentIR`.
 *
 * Pipeline: header → cross-reference chain (or reconstruction) → encryption gate → page tree (cycle-safe, inherited
 * attributes) → per-page content interpretation → document structures (outlines, annotations, forms, signatures,
 * optional content, structure tree) → reading-order blocks. Hostile input is bounded everywhere; recoverable defects
 * become diagnostics, unrecoverable ones a typed `DocumentParseError`.
 */
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  FontDescriptor,
  PdfAnnotation,
  PdfDocumentIR,
  PdfEncryptionInfo,
  PdfPage,
  PdfPermissions,
  PdfRect,
  PdfSignatureInfo,
} from '../../ir/types.js';
import { ScriptDetector } from '../../text/scripts.js';
import type { ParseOptions } from '../docx/index.js';
import { ContentInterpreter, type InternalSpan, type InterpretShared } from './contentStream.js';
import { getEmbeddedFontRegistryMeta, type PdfFont } from './fonts.js';
import {
  applyFieldMdpLocks,
  buildNamedDests,
  detectDynamicXfa,
  pageLabelAt,
  readAcroForm,
  readAcroFormCalcOrder,
  readAnnotation,
  readNumberTree,
  readOutlines,
  readStructTree,
  type NavContext,
} from './interactive.js';
import { isDict, isName, isRef, isStream, type PdfDict, type PdfObj } from './lexer.js';
import { readMetadata } from './metadata.js';
import { parseXmpProperties } from './xmpAndGeo.js';
import { OcgState } from './ocg.js';
import { collectPdfSignatures } from './signatures.js';
import {
  clampCropBox,
  effectivePageDimPts,
  isValidPageTransition,
  isValidPdfVersionString,
  isValidLinearizedLen,
  multiplyMatrix,
  normalizePdfRotate,
  pdfPermAllows,
  selectPdfCipher,
  type Matrix,
} from './specHelpers.js';
import type { PdfA11yOptions } from '@office-document-viewer/pdf-a11y';
import { applyPdfA11yInference } from './a11yInference.js';
import { findPdfHeader, openPdf, type PdfReader } from './xref.js';

export type PdfA11yMode = 'auto' | 'always' | 'off';

export interface PdfParseOptions extends ParseOptions {
  /**
   * When `true`, a password-protected document yields an empty `PdfDocumentIR` carrying `encryption` / `permissions`
   * instead of throwing `ENCRYPTED_DOCUMENT`. Encrypted content is never decrypted or interpreted.
   */
  readonly inspectEncrypted?: boolean;
  /** Optional pre-loaded `@office-document-viewer/wasm-crypto` instance for CMS signature verification. */
  readonly crypto?: object | undefined;
  /**
   * Controls PDF accessibility structure inference (`applyPdfA11yInference`).
   * - `'auto'` (default): preserves current default inference behavior.
   * - `'always'`: runs inference even on `/Marked true` PDFs.
   * - `'off'`: skips `applyPdfA11yInference`.
   */
  readonly pdfA11y?: PdfA11yMode;
  /** Optional pass-through options compatible with `applyPdfA11yInference` / `inferPdfAccessibility`. */
  readonly pdfA11yOptions?: PdfA11yOptions | Readonly<Record<string, unknown>>;
}

const MAX_PAGES = 100_000;

export function parsePdfProfileTagsFromXmp(xmp: string): Pick<NonNullable<PdfDocumentIR['pdfProfiles']>, 'pdfA' | 'pdfUA'> {
  const pick = (re: RegExp): string | undefined => re.exec(xmp)?.[1]?.trim();
  const pdfAPart = pick(/\bpdfaid:part="([^"]+)"/) ?? pick(/<pdfaid:part[^>]*>([^<]+)</);
  const pdfAConf = pick(/\bpdfaid:conformance="([^"]+)"/) ?? pick(/<pdfaid:conformance[^>]*>([^<]+)</);
  const pdfA = pdfAPart !== undefined ? `PDF/A-${pdfAPart}${pdfAConf ?? ''}` : undefined;
  const pdfUaPart = pick(/\bpdfuaid:part="([^"]+)"/) ?? pick(/<pdfuaid:part[^>]*>([^<]+)</);
  const pdfUA = pdfUaPart !== undefined ? `PDF/UA-${pdfUaPart}` : undefined;
  return { ...(pdfA !== undefined ? { pdfA } : {}), ...(pdfUA !== undefined ? { pdfUA } : {}) };
}

export function readPdfProfiles(reader: PdfReader, catalog: PdfDict): PdfDocumentIR['pdfProfiles'] | undefined {
  let xmp = '';
  const ms = reader.stream(catalog.m.get('Metadata'));
  if (ms !== undefined) xmp = new TextDecoder('utf-8').decode(reader.decoded(ms).subarray(0, 1 << 20));
  const { pdfA, pdfUA } = parsePdfProfileTagsFromXmp(xmp);
  let pdfX: string | undefined;
  for (const oi of reader.array(catalog.m.get('OutputIntents')) ?? []) {
    const d = reader.dict(oi);
    if (d === undefined || reader.name(d.m.get('S')) !== 'GTS_PDFX') continue;
    const idName = reader.name(d.m.get('OutputConditionIdentifier'));
    const idRaw = reader.str(d.m.get('OutputConditionIdentifier'));
    const idStr = idName ?? (idRaw !== undefined ? new TextDecoder('latin1').decode(idRaw) : undefined);
    pdfX = idStr?.startsWith('PDF/') ? idStr : idStr !== undefined ? `PDF/X-${idStr}` : 'PDF/X';
    break;
  }
  if (pdfA === undefined && pdfUA === undefined && pdfX === undefined) return undefined;
  return { ...(pdfA !== undefined ? { pdfA } : {}), ...(pdfUA !== undefined ? { pdfUA } : {}), ...(pdfX !== undefined ? { pdfX } : {}) };
}
const MAX_PAGE_TREE_DEPTH = 64;
const LETTER: PdfRect = { x0: 0, y0: 0, x1: 612, y1: 792 };

interface PageNode {
  readonly dict: PdfDict;
  readonly num: number | undefined;
  readonly mediaBox: PdfObj | undefined;
  readonly cropBox: PdfObj | undefined;
  readonly resources: PdfObj | undefined;
  readonly rotate: PdfObj | undefined;
}

// ---------------------------------------------------------------- page tree

function collectPages(reader: PdfReader, catalog: PdfDict): PageNode[] {
  const pages: PageNode[] = [];
  const visited = new Set<number>();
  const visitedDicts = new Set<PdfDict>();
  let cycleReported = false;
  const cycle = (): void => {
    if (cycleReported) return;
    cycleReported = true;
    reader.diag.warn('PDF_PAGES_CYCLE', 'pdf', 'Page tree contains a cycle; the repeated node was skipped');
  };
  const walk = (
    node: PdfObj,
    inherited: Pick<PageNode, 'mediaBox' | 'cropBox' | 'resources' | 'rotate'>,
    depth: number,
  ): void => {
    if (pages.length >= MAX_PAGES) return;
    if (depth > MAX_PAGE_TREE_DEPTH) {
      reader.diag.warn('PDF_PAGES_DEPTH', 'pdf', 'Page tree exceeds the depth bound');
      return;
    }
    const num = isRef(node) ? node.n : undefined;
    if (num !== undefined) {
      if (visited.has(num)) return cycle();
      visited.add(num);
    }
    const d = reader.dict(node);
    if (d === undefined) {
      reader.diag.warn('PDF_PAGE_DANGLING', 'pdf', 'Page tree references a missing object');
      return;
    }
    if (num === undefined) {
      if (visitedDicts.has(d)) return cycle();
      visitedDicts.add(d);
    }
    const next = {
      mediaBox: d.m.get('MediaBox') ?? inherited.mediaBox,
      cropBox: d.m.get('CropBox') ?? inherited.cropBox,
      resources: d.m.get('Resources') ?? inherited.resources,
      rotate: d.m.get('Rotate') ?? inherited.rotate,
    };
    const kids = reader.array(d.m.get('Kids'));
    if (kids !== undefined && reader.name(d.m.get('Type')) !== 'Page') {
      for (const k of kids) walk(k, next, depth + 1);
      return;
    }
    if (reader.name(d.m.get('Type')) === 'Pages') return;
    pages.push({ dict: d, num, ...next });
  };
  const root = catalog.m.get('Pages');
  if (root !== undefined) walk(root, { mediaBox: undefined, cropBox: undefined, resources: undefined, rotate: undefined }, 0);
  return pages;
}

/** Fallback when the page tree is unusable: every `/Type /Page` object in object-number order. */
function scanPages(reader: PdfReader, known: ReadonlySet<number>): PageNode[] {
  const out: PageNode[] = [];
  const numbers = reader.objectNumbers;
  if (numbers.length > 200_000) return out;
  for (const n of numbers) {
    if (known.has(n)) continue;
    const d = reader.dict({ t: 'ref', n, g: 0 });
    if (d !== undefined && reader.name(d.m.get('Type')) === 'Page') {
      out.push({ dict: d, num: n, mediaBox: d.m.get('MediaBox'), cropBox: d.m.get('CropBox'), resources: d.m.get('Resources'), rotate: d.m.get('Rotate') });
    }
  }
  return out;
}

function rectOf(reader: PdfReader, o: PdfObj | undefined): PdfRect | undefined {
  const n = reader.numbers(o);
  if (n.length < 4 || n.slice(0, 4).some((v) => !Number.isFinite(v))) return undefined;
  const [a, b, c, d] = n as [number, number, number, number];
  return { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) };
}

/** User space → top-down page points, folding in CropBox origin, `/UserUnit` and `/Rotate`. */
function pageMatrix(crop: PdfRect, userUnit: number, rotate: 0 | 90 | 180 | 270): Matrix {
  const w = (crop.x1 - crop.x0) * userUnit;
  const h = (crop.y1 - crop.y0) * userUnit;
  const flip: Matrix = [userUnit, 0, 0, -userUnit, -crop.x0 * userUnit, crop.y1 * userUnit];
  switch (rotate) {
    case 90: return multiplyMatrix(flip, [0, 1, -1, 0, h, 0]);
    case 180: return multiplyMatrix(flip, [-1, 0, 0, -1, w, h]);
    case 270: return multiplyMatrix(flip, [0, -1, 1, 0, 0, w]);
    default: return flip;
  }
}

// ---------------------------------------------------------------- encryption

interface EncryptionProbe {
  readonly info: PdfEncryptionInfo;
  readonly permissions: PdfPermissions;
  readonly valid: boolean;
}

const VALID_R: Readonly<Record<number, readonly number[]>> = { 1: [2, 3], 2: [3], 4: [4], 5: [5, 6] };

function probeEncryption(reader: PdfReader, enc: PdfDict): EncryptionProbe {
  const v = Math.trunc(reader.num(enc.m.get('V')) ?? 0);
  const r = Math.trunc(reader.num(enc.m.get('R')) ?? 0);
  const filter = reader.name(enc.m.get('Filter'));
  const selection = selectPdfCipher(v, r);
  let cipher: PdfEncryptionInfo['cipher'] = 'None';
  if (selection === 'RC4') cipher = 'RC4';
  else if (selection === 'AES-256') cipher = 'AES-256';
  else if (selection === 'AES-128-or-RC4') {
    const cf = reader.dict(enc.m.get('CF'));
    const stmf = reader.name(enc.m.get('StmF')) ?? 'Identity';
    const method = cf !== undefined ? reader.name(reader.dict(cf.m.get(stmf))?.m.get('CFM')) : undefined;
    cipher = method === 'V2' ? 'RC4' : 'AES-128';
  }
  const p = Math.trunc(reader.num(enc.m.get('P')) ?? 0);
  const em = reader.resolve(enc.m.get('EncryptMetadata') ?? null);
  const valid = filter !== undefined && selection !== 'unsupported' && (VALID_R[v] ?? []).includes(r);
  return {
    valid,
    info: { v, r, cipher, encryptMetadata: em !== false },
    permissions: {
      print: pdfPermAllows(p, 3),
      modify: pdfPermAllows(p, 4),
      copy: pdfPermAllows(p, 5),
      annotate: pdfPermAllows(p, 6),
      fillForms: pdfPermAllows(p, 9),
      accessibility: r < 3 ? true : pdfPermAllows(p, 10),
      assemble: pdfPermAllows(p, 11),
      highQualityPrint: pdfPermAllows(p, 12),
    },
  };
}

/** Reports encryption-shaped dictionaries that the trailer never references (orphans). */
function reportOrphanEncryption(reader: PdfReader): void {
  const nums = reader.objectNumbers;
  if (nums.length > 5000) return;
  for (const n of nums) {
    const d = reader.dict({ t: 'ref', n, g: 0 });
    if (d === undefined || !isName(d.m.get('Filter'), 'Standard') || !d.m.has('V') || !d.m.has('R')) continue;
    const probe = probeEncryption(reader, d);
    reader.diag.warn(
      probe.valid ? 'PDF_ENCRYPT_UNREFERENCED' : 'PDF_ENCRYPT_INVALID',
      'pdf',
      probe.valid
        ? 'An encryption dictionary exists but the trailer does not reference it; the file is treated as unencrypted'
        : `Invalid encryption dictionary (/V ${probe.info.v}, /R ${probe.info.r}) is unreferenced and ignored`,
    );
  }
}

// ---------------------------------------------------------------- main

/** Parses a PDF into `PdfDocumentIR`. Throws `DocumentParseError` only for non-PDF, encrypted or unrecoverable input. */
export function parsePdf(bytes: Uint8Array, options: PdfParseOptions = {}): PdfDocumentIR {
  try {
    return parsePdfInner(bytes, options);
  } catch (e) {
    if (e instanceof DocumentParseError || e instanceof IRValidationError) throw e;
    throw new DocumentParseError('CORRUPT_ARCHIVE', `PDF could not be parsed: ${e instanceof Error ? e.message : String(e)}`, { part: 'pdf', cause: e });
  }
}

function parsePdfInner(bytes: Uint8Array, options: PdfParseOptions): PdfDocumentIR {
  const header = findPdfHeader(bytes);
  if (header === undefined) throw new DocumentParseError('UNSUPPORTED_FORMAT', 'Not a PDF file: %PDF- header not found in the first 1024 bytes');
  const diag = new DiagnosticCollector();
  if (!isValidPdfVersionString(header.version)) diag.warn('PDF_VERSION_INVALID', 'pdf', `Unrecognized PDF version ${header.version}`);

  const reader = openPdf(bytes, header, diag);
  const catalog = reader.dict(reader.trailer.m.get('Root'));
  if (catalog === undefined) throw new DocumentParseError('CORRUPT_ARCHIVE', 'PDF has no resolvable document catalog (/Root)', { part: 'pdf' });

  // Encryption gate.
  let encryption: PdfEncryptionInfo | undefined;
  let permissions: PdfPermissions | undefined;
  const encObj = reader.dict(reader.trailer.m.get('Encrypt'));
  if (reader.trailer.m.has('Encrypt')) {
    if (encObj === undefined) throw new DocumentParseError('CORRUPT_ARCHIVE', 'Trailer /Encrypt does not resolve to a dictionary', { part: 'pdf' });
    const probe = probeEncryption(reader, encObj);
    if (!probe.valid) {
      if (!options.inspectEncrypted) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', `Malformed encryption dictionary (/V ${probe.info.v}, /R ${probe.info.r})`, { part: 'pdf' });
      }
      diag.warn('PDF_ENCRYPT_INVALID', 'pdf', 'Malformed encryption dictionary');
    }
    if (!options.inspectEncrypted) {
      throw new DocumentParseError('ENCRYPTED_DOCUMENT', `PDF is password-protected (${probe.info.cipher}, /V ${probe.info.v}, /R ${probe.info.r})`, { part: 'pdf' });
    }
    encryption = probe.info;
    permissions = probe.permissions;
  } else {
    reportOrphanEncryption(reader);
  }

  const info = reader.dict(reader.trailer.m.get('Info'));
  let metadata = encryption !== undefined ? {} : readMetadata(reader, info, catalog);
  if (encryption === undefined) {
    const ms = reader.stream(catalog.m.get('Metadata'));
    if (ms !== undefined) {
      const xmp = new TextDecoder('utf-8').decode(reader.decoded(ms).subarray(0, 1 << 20));
      const xmpProperties = parseXmpProperties(xmp);
      if (Object.keys(xmpProperties).length > 0) metadata = { ...metadata, xmpProperties };
    }
  }

  let pdfVersion = header.version;
  const catalogVersion = reader.name(catalog.m.get('Version'));
  if (catalogVersion !== undefined && isValidPdfVersionString(catalogVersion) && Number(catalogVersion) > Number(pdfVersion)) pdfVersion = catalogVersion;

  if (encryption !== undefined) {
    diag.warn('PDF_ENCRYPTED', 'pdf', 'Document is encrypted; only encryption metadata is available');
    return finish(options, {
      kind: 'pdf', format: 'pdf', pdfVersion, metadata, fonts: [], detectedScripts: [], assets: {}, diagnostics: [], pages: [], encryption,
      ...(permissions !== undefined ? { permissions } : {}),
    }, diag);
  }

  // Linearization (Annex F).
  let linearized: boolean | undefined;
  {
    const firstObj = reader.getObject(firstObjectNumber(bytes, header.offset) ?? -1);
    const ld = isDict(firstObj) ? firstObj : isStream(firstObj) ? firstObj.dict : undefined;
    if (ld !== undefined && ld.m.has('Linearized')) {
      const L = reader.num(ld.m.get('L'));
      linearized = L !== undefined && isValidLinearizedLen(L, bytes.length);
      if (!linearized) diag.warn('PDF_LINEARIZED_LENGTH', 'pdf', 'Linearization /L does not match the file length (file was modified after linearization)');
    }
  }
  const markInfo = reader.dict(catalog.m.get('MarkInfo'));
  const tagged = reader.resolve(markInfo?.m.get('Marked') ?? null) === true;

  // Pages.
  let nodes = collectPages(reader, catalog);
  if (nodes.length === 0) {
    const rescued = scanPages(reader, new Set());
    if (rescued.length > 0) {
      diag.warn('PDF_PAGES_RECOVERED', 'pdf', 'Page tree yielded no pages; /Page objects were recovered by scanning');
      nodes = rescued;
    }
  }

  const pageByObj = new Map<number, number>();
  nodes.forEach((n, i) => {
    if (n.num !== undefined) pageByObj.set(n.num, i + 1);
  });
  let named: ReadonlyMap<string, PdfObj> | undefined;
  const nav: NavContext = {
    reader,
    pageByObj,
    pageCount: nodes.length,
    namedDests: () => (named ??= buildNamedDests(reader, catalog)),
  };

  const ocg = new OcgState(reader, reader.dict(catalog.m.get('OCProperties')));
  reportDanglingProperties(reader, nodes, ocg);
  const form = readAcroForm(reader, catalog);
  const assets: Record<string, AssetEntry> = {};
  const shared: InterpretShared = { reader, ocg, assets, fonts: new Map(), fontCache: new WeakMap<object, PdfFont>(), imageIds: new Map() };
  const labels = readNumberTree(reader, reader.dict(catalog.m.get('PageLabels')) ?? undefined);

  const extraWidgets = new Map<number, PdfObj[]>();
  for (const [num, w] of form.widgets) {
    const p = w.m.get('P');
    if (isRef(p ?? null)) {
      const list = extraWidgets.get((p as { n: number }).n) ?? [];
      list.push({ t: 'ref', n: num, g: 0 });
      extraWidgets.set((p as { n: number }).n, list);
    }
  }

  interface Built { readonly spans: InternalSpan[]; readonly mcids: Set<number>; readonly node: PageNode; readonly partial: Omit<PdfPage, 'blocks'> }
  const built: Built[] = [];
  const allMcids = new Set<number>();
  const annotSigDicts: PdfDict[] = [];
  nodes.forEach((node, index) => {
    const pageNumber = index + 1;
    let media = rectOf(reader, node.mediaBox);
    if (media === undefined || media.x1 - media.x0 <= 0 || media.y1 - media.y0 <= 0) {
      diag.warn('PDF_MEDIABOX', 'pdf', 'Page has a missing or degenerate /MediaBox; US Letter assumed');
      media = LETTER;
    }
    let crop = rectOf(reader, node.cropBox);
    crop = crop === undefined ? media : clampCropBox(media, crop);
    if (crop.x1 - crop.x0 <= 0 || crop.y1 - crop.y0 <= 0) {
      diag.warn('PDF_CROPBOX', 'pdf', 'CropBox does not intersect the MediaBox; MediaBox used');
      crop = media;
    }
    const rotate = normalizePdfRotate(reader.num(node.rotate) ?? 0);
    let userUnit = reader.num(node.dict.m.get('UserUnit')) ?? 1;
    if (!(userUnit > 0) || !Number.isFinite(userUnit)) {
      diag.warn('PDF_USERUNIT', 'pdf', 'Invalid /UserUnit; 1.0 used');
      userUnit = 1;
    }
    const rawW = effectivePageDimPts(crop.x1 - crop.x0, userUnit);
    const rawH = effectivePageDimPts(crop.y1 - crop.y0, userUnit);
    const swap = rotate === 90 || rotate === 270;
    const base = pageMatrix(crop, userUnit, rotate);

    const interp = new ContentInterpreter(shared, base, {
      widthPt: round3(swap ? rawH : rawW),
      heightPt: round3(swap ? rawW : rawH),
    });
    try {
      const resources = reader.dict(node.resources);
      const contents = reader.resolve(node.dict.m.get('Contents') ?? null);
      const list: PdfObj[] = Array.isArray(contents) ? contents : contents === null ? [] : [node.dict.m.get('Contents') as PdfObj];
      const parts: Uint8Array[] = [];
      for (const c of list) {
        const s = reader.stream(c);
        if (s === undefined) {
          if (c !== null) diag.warn('PDF_CONTENTS_DANGLING', 'pdf', 'Page /Contents references a missing stream');
          continue;
        }
        parts.push(reader.decoded(s), Uint8Array.of(0x0a));
      }
      const total = parts.reduce((n, p) => n + p.length, 0);
      const data = new Uint8Array(total);
      let o = 0;
      for (const p of parts) { data.set(p, o); o += p.length; }
      interp.run(data, resources);
    } catch (e) {
      diag.error('PDF_PAGE_FAILED', 'pdf', `Page ${pageNumber} content could not be fully interpreted: ${e instanceof Error ? e.message : 'error'}`);
    }

    // Annotations.
    const annots: PdfAnnotation[] = [];
    const annotRefs = reader.array(node.dict.m.get('Annots')) ?? [];
    const seenAnnot = new Set<number>();
    const refs: PdfObj[] = [...annotRefs];
    if (node.num !== undefined) for (const w of extraWidgets.get(node.num) ?? []) if (!annotRefs.some((a) => isRef(a) && isRef(w) && a.n === w.n)) refs.push(w);
    const listed = new Set<number>(refs.filter(isRef).map((a) => a.n));
    for (const a of refs.slice(0, 20_000)) {
      const pd = reader.dict(a);
      if (pd !== undefined && reader.name(pd.m.get('Subtype')) === 'Popup') {
        const parent = pd.m.get('Parent');
        if (!isRef(parent ?? null) || !listed.has((parent as { n: number }).n)) {
          diag.warn('PDF_POPUP_DANGLING', 'pdf', 'A popup annotation refers to a parent that is not listed in the page annotations');
        }
      }
      if (isRef(a)) {
        if (seenAnnot.has(a.n)) continue;
        seenAnnot.add(a.n);
      }
      if (pd !== undefined && reader.name(pd.m.get('Subtype')) === 'Widget') {
        const sigVal = reader.dict(pd.m.get('V'));
        if (sigVal !== undefined && (reader.name(sigVal.m.get('Type')) === 'Sig' || reader.name(pd.m.get('FT')) === 'Sig')) {
          annotSigDicts.push(sigVal);
        }
      }
      const ann = readAnnotation(nav, base, a, form);
      if (ann !== undefined) annots.push(ann);
    }

    const transObj = reader.dict(node.dict.m.get('Trans'));
    let transition: string | undefined;
    if (transObj !== undefined) {
      const style = reader.name(transObj.m.get('S')) ?? 'R';
      if (isValidPageTransition(style)) transition = style;
      else diag.info('PDF_TRANSITION_UNKNOWN', 'pdf', `Unknown page transition /${style}`);
    }
    const label = pageLabelAt(reader, labels, index);
    const tabsRaw = reader.name(node.dict.m.get('Tabs'));
    const tabOrder =
      tabsRaw === 'R' || tabsRaw === 'C' || tabsRaw === 'S' || tabsRaw === 'A' || tabsRaw === 'W'
        ? tabsRaw
        : undefined;
    for (const m of interp.out.mcids) allMcids.add(m);
    built.push({
      spans: interp.out.spans,
      mcids: interp.out.mcids,
      node,
      partial: {
        pageNumber,
        widthPt: round3(swap ? rawH : rawW),
        heightPt: round3(swap ? rawW : rawH),
        mediaBox: media,
        cropBox: crop,
        rotateDeg: rotate,
        userUnit,
        ...(label !== undefined ? { label } : {}),
        ...(transition !== undefined ? { transition } : {}),
        ...(tabOrder !== undefined ? { tabOrder } : {}),
        textSpans: interp.out.spans.map((s) => s.span),
        paths: interp.out.paths,
        images: interp.out.images,
        annotations: annots,
      },
    });
  });

  // Structure tree: roles for headings, dangling MCIDs.
  const struct = readStructTree(reader, catalog);
  if (struct !== undefined) {
    const perPage = new Map<number, Set<number>>();
    built.forEach((b) => { if (b.node.num !== undefined) perPage.set(b.node.num, b.mcids); });
    for (const [page, mcid] of struct.mcidRefs) {
      const ok = page !== 0 && perPage.has(page) ? (perPage.get(page) as Set<number>).has(mcid) : allMcids.has(mcid);
      if (!ok) diag.warn('PDF_STRUCT_DANGLING', 'pdf', 'Structure element references marked content (MCID) that is not present on the page');
    }
  }

  const detector = new ScriptDetector();
  for (const b of built) {
    for (const s of b.spans) detector.add(s.span.text);
  }
  const pdfA11yMode = options.pdfA11y ?? 'auto';
  let pages: PdfPage[];
  let a11yInference: PdfDocumentIR['a11yInference'];
  if (pdfA11yMode === 'off') {
    pages = built.map((b) => ({ ...b.partial, blocks: [] }));
  } else {
    const builtForA11y = built.map((b) => ({
      spans: b.spans,
      partial: b.partial,
      roles: struct === undefined ? undefined : mergeRoles(struct.roles, b.node.num),
    }));
    const runA11y = applyPdfA11yInference as (
      taggedArg: boolean | undefined,
      builtArg: typeof builtForA11y,
      a11yOpts?: PdfParseOptions['pdfA11yOptions'],
    ) => ReturnType<typeof applyPdfA11yInference>;
    const a11y =
      options.pdfA11yOptions !== undefined
        ? runA11y(tagged, builtForA11y, options.pdfA11yOptions)
        : applyPdfA11yInference(tagged, builtForA11y);
    pages = a11y.pages;
    a11yInference = a11y.a11yInference;
  }

  // Fonts.
  const embRegistry = getEmbeddedFontRegistryMeta(assets);
  const byFamily = new Map<string, Set<string>>();
  for (const [baseFont, f] of shared.fonts) {
    const set = byFamily.get(f.family) ?? new Set<string>();
    set.add(baseFont);
    byFamily.set(f.family, set);
  }
  for (const [cssFamily, meta] of embRegistry) {
    const set = byFamily.get(cssFamily) ?? new Set<string>();
    set.add(meta.baseFont);
    byFamily.set(cssFamily, set);
  }
  const fonts: FontDescriptor[] = [...byFamily].map(([name, alts]) => {
    const embMeta = embRegistry.get(name);
    const rawAlts = [...alts].filter((a) => a !== name);
    const altNames =
      embMeta !== undefined && embMeta.logicalFamily !== name
        ? [embMeta.logicalFamily, ...rawAlts.filter((a) => a !== embMeta.logicalFamily)]
        : rawAlts;
    const metrics =
      embMeta?.metrics ??
      [...alts].map((a) => shared.fonts.get(a)?.metrics).find((m) => m === 'mono') ??
      shared.fonts.get([...alts][0] as string)?.metrics;
    const embeddedAssetId =
      embMeta?.assetId ??
      [...alts].map((a) => shared.fonts.get(a)?.embeddedAssetId).find((id) => id !== undefined);
    const generic: Pick<FontDescriptor, 'pitch' | 'genericFamily'> =
      metrics === 'mono' ? { pitch: 'fixed', genericFamily: 'monospace' }
      : metrics === 'serif' ? { genericFamily: 'serif' }
      : { genericFamily: 'sans-serif' };
    return {
      name,
      ...(altNames.length > 0 ? { altNames } : {}),
      ...generic,
      ...(embeddedAssetId !== undefined ? { embedded: { regularAssetId: embeddedAssetId } } : {}),
    };
  });

  // Signatures.
  const signatures: PdfSignatureInfo[] = collectPdfSignatures(
    reader,
    catalog,
    form,
    annotSigDicts,
    bytes,
    options.crypto,
  );

  const pagesWithMdp =
    signatures.length > 0
      ? pages.map((p) => ({ ...p, annotations: applyFieldMdpLocks([...p.annotations], signatures) }))
      : pages;
  const calcOrder = readAcroFormCalcOrder(reader, catalog);
  const hasDynamicXfa = detectDynamicXfa(reader, catalog, form);
  if (hasDynamicXfa) diag.warn('XFA_DYNAMIC_FORM', 'pdf', 'This PDF uses a dynamic XFA form; only a static placeholder is shown');
  const pdfProfiles = readPdfProfiles(reader, catalog);

  reportDocumentActions(reader, catalog, nav);
  const outlines = readOutlines(nav, catalog);

  let doc: PdfDocumentIR = {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion,
    ...(linearized !== undefined ? { linearized } : {}),
    ...(tagged ? { tagged: true } : {}),
    metadata,
    fonts,
    detectedScripts: detector.result(),
    assets,
    diagnostics: [],
    pages: pagesWithMdp,
    ...(outlines !== undefined && outlines.length > 0 ? { outlines } : {}),
    ...(ocg.entries.length > 0 ? { ocgs: ocg.entries } : {}),
    ...(signatures.length > 0 ? { signatures } : {}),
    ...(calcOrder !== undefined ? { calcOrder } : {}),
    ...(hasDynamicXfa ? { hasDynamicXfa: true } : {}),
    ...(pdfProfiles !== undefined ? { pdfProfiles } : {}),
  };
  doc = {
    ...doc,
    pages: pagesWithMdp,
    ...(a11yInference !== undefined ? { a11yInference } : {}),
  };
  return finish(options, doc, diag);
}

function finish(options: PdfParseOptions, draft: PdfDocumentIR, diag: DiagnosticCollector): PdfDocumentIR {
  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diag.error('IR_INVARIANT', 'pdf', v);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function mergeRoles(roles: ReadonlyMap<number, ReadonlyMap<number, string>>, pageNum: number | undefined): ReadonlyMap<number, string> | undefined {
  const unknown = roles.get(0);
  const own = pageNum !== undefined ? roles.get(pageNum) : undefined;
  if (own === undefined) return unknown;
  if (unknown === undefined) return own;
  return new Map<number, string>([...unknown, ...own]);
}

/** Object number of the first indirect object after the header (linearization dictionary position). */
function firstObjectNumber(bytes: Uint8Array, from: number): number | undefined {
  const end = Math.min(bytes.length, from + 2048);
  let text = '';
  for (let i = from; i < end; i += 1) text += String.fromCharCode(bytes[i] as number);
  const m = /(\d+)\s+\d+\s+obj\b/.exec(text);
  return m !== null ? Number(m[1]) : undefined;
}

/** Optional-content `/Properties` entries whose groups are not declared in `/OCProperties`. */
function reportDanglingProperties(reader: PdfReader, nodes: readonly PageNode[], ocg: OcgState): void {
  for (const n of nodes) {
    const res = reader.dict(n.resources);
    const props = reader.dict(res?.m.get('Properties'));
    if (props === undefined) continue;
    for (const v of props.m.values()) {
      const d = reader.dict(v);
      if (d === undefined) continue;
      const type = reader.name(d.m.get('Type'));
      if (type === 'OCG' || type === 'OCMD') ocg.evaluate(v);
    }
  }
}

/** Document-level active content (open action, additional actions, JavaScript name tree) is never executed. */
function reportDocumentActions(reader: PdfReader, catalog: PdfDict, nav: NavContext): void {
  const open = catalog.m.get('OpenAction');
  const od = reader.dict(open);
  if (od !== undefined && od.m.has('S')) {
    // interpretAction records the blocked-action diagnostic itself.
    void nav;
    const type = reader.name(od.m.get('S'));
    if (type === 'JavaScript' || type === 'Launch' || type === 'SubmitForm' || type === 'ImportData') {
      reader.diag.warn('PDF_UNSAFE_ACTION', 'pdf', `Blocked unsafe ${type} action`, type);
    }
  }
  if (catalog.m.has('AA')) reader.diag.warn('PDF_UNSAFE_ACTION', 'pdf', 'Document additional actions (/AA) are ignored', 'AA');
  const names = reader.dict(catalog.m.get('Names'));
  if (names !== undefined && names.m.has('JavaScript')) reader.diag.warn('PDF_UNSAFE_ACTION', 'pdf', 'Document-level JavaScript is never executed', 'JavaScript');
}
