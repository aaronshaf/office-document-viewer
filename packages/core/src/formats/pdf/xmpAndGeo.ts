/** PDF XMP property extraction, viewports/measure, collections/threads, and ExtGState print controls (ISO 32000 / XMP). */
import { decodePdfTextString, type PdfDict } from './lexer.js';
import type { PdfReader } from './xref.js';

const MAX_XMP_PROP_LEN = 4096;
const MAX_XMP_PROPS = 64;
const MAX_VP = 64;
const MAX_THREADS = 128;
const MAX_BEADS = 4096;
const MAX_SCHEMA_FIELDS = 128;

const xmlDecode = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

function sanitizeXmpValue(raw: string): string {
  let s = xmlDecode(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (s.length > MAX_XMP_PROP_LEN) s = s.slice(0, MAX_XMP_PROP_LEN);
  return s;
}

const XMP_ATTR_KEYS: readonly string[] = [
  'dc:title',
  'dc:creator',
  'dc:description',
  'dc:subject',
  'dc:rights',
  'xmp:CreatorTool',
  'xmp:CreateDate',
  'xmp:ModifyDate',
  'pdf:Producer',
  'pdf:Keywords',
  'pdfaid:part',
  'pdfaid:conformance',
  'pdfuaid:part',
  'photoshop:Headline',
  'photoshop:Credit',
  'xmpRights:Marked',
  'xmpRights:UsageTerms',
];

const XMP_ELEMENT_KEYS: readonly string[] = XMP_ATTR_KEYS;

function extractAltSeqBag(inner: string): string | undefined {
  const xDefault = /<rdf:li[^>]*xml:lang="x-default"[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(inner);
  if (xDefault !== null) {
    const t = sanitizeXmpValue((xDefault[1] as string).replace(/<[^>]+>/g, ''));
    return t === '' ? undefined : t;
  }
  const lis: string[] = [];
  for (const m of inner.matchAll(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/gi)) {
    const t = sanitizeXmpValue((m[1] as string).replace(/<[^>]+>/g, ''));
    if (t !== '') lis.push(t);
    if (lis.length >= 32) break;
  }
  if (lis.length === 0) {
    const plain = sanitizeXmpValue(inner.replace(/<[^>]+>/g, ''));
    return plain === '' ? undefined : plain;
  }
  return lis.join(', ');
}

/** Bounded flat XMP properties from a metadata packet (attribute, element, and RDF container forms). */
export function parseXmpProperties(xmp: string): Record<string, string> {
  const out: Record<string, string> = {};
  const bounded = xmp.length > 1 << 20 ? xmp.slice(0, 1 << 20) : xmp;
  const add = (key: string, value: string | undefined): void => {
    if (value === undefined || value === '' || Object.keys(out).length >= MAX_XMP_PROPS) return;
    out[key] = value;
  };

  for (const key of XMP_ATTR_KEYS) {
    const re = new RegExp(`\\b${key.replace(':', ':')}="([^"]*)"`, 'i');
    const m = re.exec(bounded);
    if (m !== null) add(key, sanitizeXmpValue(m[1] as string));
  }

  for (const tag of XMP_ELEMENT_KEYS) {
    if (out[tag] !== undefined) continue;
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
    const m = re.exec(bounded);
    if (m === null) continue;
    add(tag, extractAltSeqBag(m[1] as string));
  }

  return out;
}

export interface PdfViewportSummary {
  readonly name?: string;
  readonly bbox?: readonly [number, number, number, number];
  readonly measureSubtype?: 'RL' | 'GEO';
  readonly scaleRatio?: string;
  readonly gcsType?: string;
  readonly lpts?: readonly (readonly number[])[];
  readonly gpts?: readonly (readonly number[])[];
  readonly bounds?: readonly number[];
}

function readRect(reader: PdfReader, raw: import('./lexer.js').PdfObj | undefined): readonly [number, number, number, number] | undefined {
  const nums = reader.numbers(raw);
  if (nums.length < 4) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function readPointPairs(reader: PdfReader, raw: unknown): (readonly number[])[] | undefined {
  const flat = reader.numbers(raw as Parameters<PdfReader['numbers']>[0]);
  if (flat.length >= 2 && flat.length % 2 === 0) {
    const pairs: number[][] = [];
    for (let i = 0; i < flat.length; i += 2) pairs.push([flat[i]!, flat[i + 1]!]);
    return pairs;
  }
  const arr = reader.array(raw as Parameters<PdfReader['array']>[0]);
  if (arr === undefined) return undefined;
  const pairs: number[][] = [];
  for (const item of arr) {
    const pair = reader.numbers(item);
    if (pair.length >= 2) pairs.push([pair[0]!, pair[1]!]);
    if (pairs.length >= 64) break;
  }
  return pairs.length > 0 ? pairs : undefined;
}

/** Parse page `/VP` viewports and nested `/Measure` dictionaries (RL and GEO). */
export function parsePdfViewportsAndMeasure(reader: PdfReader, pageDict: PdfDict): readonly PdfViewportSummary[] {
  const vpRaw = reader.array(pageDict.m.get('VP'));
  if (vpRaw === undefined) return [];
  const out: PdfViewportSummary[] = [];
  for (const item of vpRaw) {
    if (out.length >= MAX_VP) break;
    const d = reader.dict(item);
    if (d === undefined) continue;
    const nameBytes = reader.str(d.m.get('Name'));
    const name =
      nameBytes !== undefined ? sanitizeXmpValue(decodePdfTextString(nameBytes)) : undefined;
    const bbox = readRect(reader, d.m.get('BBox') ?? null);

    const measure = reader.dict(d.m.get('Measure'));
    let measureSubtype: 'RL' | 'GEO' | undefined;
    let scaleRatio: string | undefined;
    let gcsType: string | undefined;
    let lpts: (readonly number[])[] | undefined;
    let gpts: (readonly number[])[] | undefined;
    let bounds: readonly number[] | undefined;

    if (measure !== undefined) {
      const sub = reader.name(measure.m.get('Subtype'));
      if (sub === 'RL' || sub === 'GEO') measureSubtype = sub;
      const rBytes = reader.str(measure.m.get('R'));
      if (rBytes !== undefined) scaleRatio = sanitizeXmpValue(decodePdfTextString(rBytes));
      const gcs = reader.dict(measure.m.get('GCS'));
      if (gcs !== undefined) gcsType = reader.name(gcs.m.get('Type'));
      lpts = readPointPairs(reader, measure.m.get('LPTS'));
      gpts = readPointPairs(reader, measure.m.get('GPTS'));
      const b = reader.numbers(measure.m.get('Bounds'));
      if (b.length > 0) bounds = b;
    }

    out.push({
      ...(name !== undefined && name !== '' ? { name } : {}),
      ...(bbox !== undefined ? { bbox } : {}),
      ...(measureSubtype !== undefined ? { measureSubtype } : {}),
      ...(scaleRatio !== undefined ? { scaleRatio } : {}),
      ...(gcsType !== undefined ? { gcsType } : {}),
      ...(lpts !== undefined ? { lpts } : {}),
      ...(gpts !== undefined ? { gpts } : {}),
      ...(bounds !== undefined ? { bounds } : {}),
    });
  }
  return out;
}

export interface PdfCollectionSummary {
  readonly view?: string;
  readonly schemaFieldNames?: readonly string[];
  readonly initialDocument?: string;
}

export interface PdfThreadsSummary {
  readonly threadCount: number;
  readonly beadCount: number;
  readonly titles: readonly string[];
}

export interface PdfCollectionAndThreadsSummary {
  readonly collection?: PdfCollectionSummary;
  readonly threads?: PdfThreadsSummary;
}

function countBeads(reader: PdfReader, firstBeadRef: import('./lexer.js').PdfObj | undefined): number {
  const start = reader.dict(firstBeadRef);
  if (start === undefined) return 0;
  const visited = new WeakSet<PdfDict>();
  let count = 0;
  let cur: PdfDict | undefined = start;
  for (;;) {
    if (cur === undefined) break;
    if (visited.has(cur)) break;
    visited.add(cur);
    count += 1;
    if (count > MAX_BEADS) break;
    const next = reader.dict(cur.m.get('N'));
    if (next === undefined || next === start) break;
    cur = next;
  }
  return count;
}

/** Summarize catalog `/Collection` and `/Threads` when present. */
export function parsePdfCollectionAndThreads(reader: PdfReader, catalog: PdfDict): PdfCollectionAndThreadsSummary {
  const result: { collection?: PdfCollectionSummary; threads?: PdfThreadsSummary } = {};

  const coll = reader.dict(catalog.m.get('Collection'));
  if (coll !== undefined) {
    const view = reader.name(coll.m.get('View'));
    const dBytes = reader.str(coll.m.get('D'));
    const initialDocument =
      dBytes !== undefined ? sanitizeXmpValue(decodePdfTextString(dBytes)) : undefined;
    const schema = reader.dict(coll.m.get('Schema'));
    const fieldNames: string[] = [];
    if (schema !== undefined) {
      for (const key of schema.m.keys()) {
        if (key === 'Type' || key === 'Subtype') continue;
        fieldNames.push(key);
        if (fieldNames.length >= MAX_SCHEMA_FIELDS) break;
      }
    }
    result.collection = {
      ...(view !== undefined ? { view } : {}),
      ...(fieldNames.length > 0 ? { schemaFieldNames: fieldNames } : {}),
      ...(initialDocument !== undefined && initialDocument !== '' ? { initialDocument } : {}),
    };
  }

  const threadsRaw = reader.array(catalog.m.get('Threads'));
  if (threadsRaw !== undefined && threadsRaw.length > 0) {
    let beadCount = 0;
    const titles: string[] = [];
    let threadCount = 0;
    for (const tRef of threadsRaw) {
      if (threadCount >= MAX_THREADS) break;
      const thread = reader.dict(tRef);
      if (thread === undefined) continue;
      threadCount += 1;
      const info = reader.dict(thread.m.get('I'));
      if (info !== undefined) {
        const titleBytes = reader.str(info.m.get('Title'));
        if (titleBytes !== undefined) {
          const title = sanitizeXmpValue(decodePdfTextString(titleBytes));
          if (title !== '') titles.push(title);
        }
      }
      beadCount += countBeads(reader, thread.m.get('F'));
    }
    result.threads = { threadCount, beadCount, titles };
  }

  return result;
}

export interface ExtGStatePrintControls {
  readonly OP?: boolean;
  readonly op?: boolean;
  readonly OPM?: 0 | 1;
  readonly HT?: { readonly present: true; readonly halftoneType?: number; readonly isDefault?: boolean };
  readonly TR?: boolean;
  readonly TR2?: string | boolean;
  readonly BG?: boolean;
  readonly UCR?: boolean;
}

function halftoneSummary(reader: PdfReader, ht: unknown): ExtGStatePrintControls['HT'] | undefined {
  const resolved = reader.resolve(ht as Parameters<PdfReader['resolve']>[0]);
  if (reader.name(resolved as Parameters<PdfReader['name']>[0]) === 'Default') {
    return { present: true, isDefault: true };
  }
  const d = reader.dict(resolved as Parameters<PdfReader['dict']>[0]);
  if (d === undefined) return undefined;
  const htType = reader.num(d.m.get('HalftoneType'));
  return { present: true, ...(htType !== undefined ? { halftoneType: htType } : {}) };
}

/** Read overprint, halftone, and transfer-related ExtGState entries (/OP, /op, /OPM, /HT, /TR, /TR2, /BG, /UCR). */
export function inspectExtGStatePrintControls(reader: PdfReader, gsDict: PdfDict): ExtGStatePrintControls {
  const out: {
    OP?: boolean;
    op?: boolean;
    OPM?: 0 | 1;
    HT?: ExtGStatePrintControls['HT'];
    TR?: boolean;
    TR2?: string | boolean;
    BG?: boolean;
    UCR?: boolean;
  } = {};
  const opStrok = reader.resolve(gsDict.m.get('OP') ?? null);
  if (typeof opStrok === 'boolean') out.OP = opStrok;
  if (gsDict.m.has('op')) {
    const opNon = reader.resolve(gsDict.m.get('op') ?? null);
    if (typeof opNon === 'boolean') out.op = opNon;
  } else if (typeof opStrok === 'boolean') {
    out.op = opStrok;
  }
  const opm = reader.num(gsDict.m.get('OPM'));
  if (opm === 0 || opm === 1) out.OPM = opm;
  if (gsDict.m.has('HT')) {
    const ht = halftoneSummary(reader, gsDict.m.get('HT'));
    if (ht !== undefined) out.HT = ht;
  }
  if (gsDict.m.has('TR')) out.TR = true;
  if (gsDict.m.has('TR2')) {
    const tr2 = reader.resolve(gsDict.m.get('TR2') ?? null);
    if (typeof tr2 === 'boolean') out.TR2 = tr2;
    else {
      const n = reader.name(tr2 as Parameters<PdfReader['name']>[0]);
      if (n !== undefined) out.TR2 = n;
      else if (tr2 !== null) out.TR2 = true;
    }
  }
  if (gsDict.m.has('BG')) out.BG = true;
  if (gsDict.m.has('UCR')) out.UCR = true;
  return {
    ...(out.OP !== undefined ? { OP: out.OP } : {}),
    ...(out.op !== undefined ? { op: out.op } : {}),
    ...(out.OPM !== undefined ? { OPM: out.OPM } : {}),
    ...(out.HT !== undefined ? { HT: out.HT } : {}),
    ...(out.TR !== undefined ? { TR: out.TR } : {}),
    ...(out.TR2 !== undefined ? { TR2: out.TR2 } : {}),
    ...(out.BG !== undefined ? { BG: out.BG } : {}),
    ...(out.UCR !== undefined ? { UCR: out.UCR } : {}),
  };
}