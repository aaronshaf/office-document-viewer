/**
 * Lossless ISO 32000-1 §7.5.6 incremental PDF AcroForm writer.
 *
 * Appends only modified form field / widget objects and freshly synthesized `/AP /N` appearance streams
 * (required by ISO 32000-2 / PDF 2.0 where `/NeedAppearances` is deprecated, while also setting
 * `/NeedAppearances true` for legacy PDF 1.x viewers) plus a matching incremental cross-reference section
 * (classic `xref` table or `/Type /XRef` stream matching the original file per ISO 32000-1 §7.5.8.2).
 */
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { fieldAttrs, fieldTypeOf, readAcroForm } from './interactive.js';
import {
  indexOfBytes,
  isDict,
  isName,
  isRef,
  isStream,
  isString,
  lastIndexOfBytes,
  parseIndirectObjectAt,
  PdfLexer,
  type PdfDict,
  type PdfObj,
} from './lexer.js';
import {
  annotFlagSet,
  computeCombCellPt,
  FIELD_FLAG_MULTILINE,
  FIELD_FLAG_PASSWORD,
  fieldIsReadOnly,
  isCombField,
  resolveFormQuadding,
} from './specHelpers.js';
import { findPdfHeader, openPdf, type PdfReader } from './xref.js';

export type PdfFormFieldValues =
  | ReadonlyMap<string, string | boolean>
  | Readonly<Record<string, string | boolean>>;

const TAIL_WINDOW = 2048;

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function escapePdfName(name: string): string {
  let out = '/';
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (
      code <= 0x20 ||
      code > 0x7e ||
      code === 0x23 || // #
      code === 0x25 || // %
      code === 0x28 || // (
      code === 0x29 || // )
      code === 0x2f || // /
      code === 0x3c || // <
      code === 0x3e || // >
      code === 0x5b || // [
      code === 0x5d || // ]
      code === 0x7b || // {
      code === 0x7d // }
    ) {
      out += `#${(code & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += name[i]!;
    }
  }
  return out;
}

function encodePdfTextStringObj(text: string): PdfObj {
  let isAscii = true;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c > 0x7e || (c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09)) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) {
    return { t: 'str', b: asciiBytes(text) };
  }
  // UTF-16BE with BOM (ISO 32000-1 §7.9.2.2)
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[2 + i * 2] = (code >> 8) & 0xff;
    out[3 + i * 2] = code & 0xff;
  }
  return { t: 'str', b: out };
}

function escapePdfLiteralString(bytes: Uint8Array): string {
  let useHex = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
  if (!useHex) {
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i]!;
      if (b > 0x7e || (b < 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09)) {
        useHex = true;
        break;
      }
    }
  }
  if (useHex) {
    let hex = '<';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).toUpperCase().padStart(2, '0');
    }
    return `${hex}>`;
  }
  let out = '(';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b === 0x5c) out += '\\\\';
    else if (b === 0x28) out += '\\(';
    else if (b === 0x29) out += '\\)';
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else out += String.fromCharCode(b);
  }
  return `${out})`;
}

function formatPdfNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 10000) / 10000);
}

function serializePdfObj(obj: PdfObj): string {
  if (obj === null) return 'null';
  if (typeof obj === 'boolean') return obj ? 'true' : 'false';
  if (typeof obj === 'number') return formatPdfNum(obj);
  if (Array.isArray(obj)) {
    return `[${obj.map(serializePdfObj).join(' ')}]`;
  }
  if (isName(obj)) return escapePdfName(obj.v);
  if (isRef(obj)) return `${obj.n} ${obj.g} R`;
  if (isString(obj)) return escapePdfLiteralString(obj.b);
  if (isDict(obj)) {
    const parts: string[] = [];
    for (const [k, v] of obj.m) {
      parts.push(`${escapePdfName(k)} ${serializePdfObj(v)}`);
    }
    return `<< ${parts.join(' ')} >>`;
  }
  if (isStream(obj)) {
    // Streams are written directly by the caller when needed; dicts never embed inline streams.
    return serializePdfObj(obj.dict);
  }
  return 'null';
}

function escapePdfContentText(text: string): string {
  let out = '(';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x5c) out += '\\\\';
    else if (code === 0x28) out += '\\(';
    else if (code === 0x29) out += '\\)';
    else if (code >= 0x20 && code <= 0x7e) out += text[i]!;
    else if (code <= 0xff) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += '?';
  }
  return `${out})`;
}

function cloneDict(d: PdfDict): PdfDict {
  return { t: 'dict', m: new Map(d.m) };
}

function findPrevStartXref(bytes: Uint8Array): { readonly offset: number; readonly isXrefStream: boolean } | undefined {
  const tailStart = Math.max(0, bytes.length - TAIL_WINDOW);
  const tail = bytes.subarray(tailStart);
  const at = lastIndexOfBytes(tail, 'startxref');
  if (at < 0) return undefined;
  const lx = new PdfLexer(tail, at + 9, { refs: false });
  const off = lx.next();
  if (typeof off !== 'number' || off < 0) return undefined;
  const header = findPdfHeader(bytes);
  const base = header?.offset ?? 0;
  for (const start of base === 0 ? [off] : [off, off + base]) {
    if (start < 0 || start >= bytes.length) continue;
    const probe = new PdfLexer(bytes, start, { refs: false });
    probe.skipWs();
    if (indexOfBytes(bytes, 'xref', probe.pos, probe.pos + 4) === probe.pos) {
      return { offset: off, isXrefStream: false };
    }
    const parsed = parseIndirectObjectAt(bytes, probe.pos, (o) => (typeof o === 'number' ? o : undefined));
    if (parsed !== undefined && isStream(parsed.obj) && isName(parsed.obj.dict.m.get('Type'), 'XRef')) {
      return { offset: off, isXrefStream: true };
    }
  }
  return { offset: off, isXrefStream: false };
}

function inheritedNum(reader: PdfReader, d: PdfDict, key: string): number | undefined {
  const seen = new Set<PdfDict>();
  let cur: PdfDict | undefined = d;
  for (let i = 0; cur !== undefined && !seen.has(cur) && i < 32; i += 1) {
    seen.add(cur);
    if (cur.m.has(key)) return reader.num(cur.m.get(key));
    cur = reader.dict(cur.m.get('Parent'));
  }
  return undefined;
}

function inheritedDa(reader: PdfReader, d: PdfDict, acroForm?: PdfDict): string {
  const seen = new Set<PdfDict>();
  let cur: PdfDict | undefined = d;
  for (let i = 0; cur !== undefined && !seen.has(cur) && i < 32; i += 1) {
    seen.add(cur);
    const s = reader.str(cur.m.get('DA'));
    if (s !== undefined) {
      return Array.from(s, (b) => String.fromCharCode(b)).join('');
    }
    cur = reader.dict(cur.m.get('Parent'));
  }
  const formDa = acroForm !== undefined ? reader.str(acroForm.m.get('DA')) : undefined;
  if (formDa !== undefined) {
    return Array.from(formDa, (b) => String.fromCharCode(b)).join('');
  }
  return '/Helv 0 Tf 0 g';
}

function parseDaFontSize(da: string): number {
  const m = /([0-9]+(?:\.[0-9]+)?)\s+Tf\b/.exec(da);
  if (m === null) return 0;
  const parsed = Number(m[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function mkColorOps(reader: PdfReader, mk: PdfDict | undefined, key: string, stroke: boolean): string {
  if (mk === undefined) return '';
  const arr = reader.array(mk.m.get(key));
  if (arr === undefined) return '';
  const c = reader.numbers(arr);
  if (c.length !== arr.length) return '';
  const nums = c.map(formatPdfNum).join(' ');
  if (c.length === 1) return `${nums} ${stroke ? 'G' : 'g'}`;
  if (c.length === 3) return `${nums} ${stroke ? 'RG' : 'rg'}`;
  if (c.length === 4) return `${nums} ${stroke ? 'K' : 'k'}`;
  return '';
}

function buildTextAppearanceStream(
  reader: PdfReader,
  widgetDict: PdfDict,
  text: string,
  width: number,
  height: number,
  options: {
    readonly quadding: 'left' | 'center' | 'right';
    readonly comb: boolean;
    readonly maxLen?: number;
    readonly multiline: boolean;
    readonly password: boolean;
    readonly da: string;
  },
): string {
  const mk = reader.dict(widgetDict.m.get('MK'));
  const bgOp = mkColorOps(reader, mk, 'BG', false);
  const bcOp = mkColorOps(reader, mk, 'BC', true);
  const ops: string[] = [];

  if (bgOp !== '') {
    ops.push(`q ${bgOp} 0 0 ${formatPdfNum(width)} ${formatPdfNum(height)} re f Q`);
  }
  if (bcOp !== '') {
    ops.push(
      `q ${bcOp} 0.75 w 0.375 0.375 ${formatPdfNum(Math.max(0, width - 0.75))} ${formatPdfNum(Math.max(0, height - 0.75))} re S Q`,
    );
  }

  const display = options.password ? '*'.repeat(Array.from(text).length) : text;
  if (display.length > 0) {
    const requestedSize = parseDaFontSize(options.da);
    const fontSize =
      requestedSize > 0
        ? Math.min(requestedSize, Math.max(6, height * 0.75))
        : Math.max(7, Math.min(12, options.multiline ? 10 : height * 0.65));

    ops.push('/Tx BMC');
    ops.push(`q 1 1 ${formatPdfNum(Math.max(0, width - 2))} ${formatPdfNum(Math.max(0, height - 2))} re W n`);
    ops.push('BT');
    ops.push(`/Helv ${formatPdfNum(fontSize)} Tf 0 g`);

    if (options.comb && options.maxLen !== undefined && options.maxLen > 0) {
      const cellW = computeCombCellPt(width, options.maxLen) ?? width / options.maxLen;
      const y = Math.max(2, (height - fontSize * 0.72) / 2);
      const chars = Array.from(display).slice(0, options.maxLen);
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i]!;
        const x = i * cellW + Math.max(0.5, (cellW - fontSize * 0.55) / 2);
        ops.push(`1 0 0 1 ${formatPdfNum(x)} ${formatPdfNum(y)} Tm ${escapePdfContentText(ch)} Tj`);
      }
    } else if (options.multiline) {
      const leading = fontSize * 1.25;
      const lines = display.replace(/\r\n?/g, '\n').split('\n');
      let y = Math.max(2, height - fontSize - 2);
      for (const line of lines) {
        if (y < -fontSize) break;
        const estWidth = line.length * fontSize * 0.52;
        const x =
          options.quadding === 'center'
            ? Math.max(2, (width - estWidth) / 2)
            : options.quadding === 'right'
              ? Math.max(2, width - estWidth - 2)
              : 2;
        ops.push(`1 0 0 1 ${formatPdfNum(x)} ${formatPdfNum(y)} Tm ${escapePdfContentText(line)} Tj`);
        y -= leading;
      }
    } else {
      const single = display.replace(/[\r\n]+/g, ' ');
      const estWidth = single.length * fontSize * 0.52;
      const x =
        options.quadding === 'center'
          ? Math.max(2, (width - estWidth) / 2)
          : options.quadding === 'right'
            ? Math.max(2, width - estWidth - 2)
            : 2;
      const y = Math.max(2, (height - fontSize * 0.72) / 2);
      ops.push(`${formatPdfNum(x)} ${formatPdfNum(y)} Td ${escapePdfContentText(single)} Tj`);
    }

    ops.push('ET');
    ops.push('Q');
    ops.push('EMC');
  }

  return ops.join('\n');
}

function buildCheckboxOnAppearanceStream(width: number, height: number): string {
  const s = Math.min(width, height);
  const strokeW = Math.max(0.8, s * 0.14);
  const x1 = width * 0.22;
  const y1 = height * 0.5;
  const x2 = width * 0.42;
  const y2 = height * 0.24;
  const x3 = width * 0.78;
  const y3 = height * 0.76;
  return [
    'q',
    `0 0 0 RG ${formatPdfNum(strokeW)} w 1 J 1 j`,
    `${formatPdfNum(x1)} ${formatPdfNum(y1)} m`,
    `${formatPdfNum(x2)} ${formatPdfNum(y2)} l`,
    `${formatPdfNum(x3)} ${formatPdfNum(y3)} l`,
    'S',
    'Q',
  ].join('\n');
}

function makeFormXObjectStreamBytes(
  objNum: number,
  width: number,
  height: number,
  content: string,
  helvObjNum?: number,
): Uint8Array {
  const contentBytes = asciiBytes(content);
  const res =
    helvObjNum !== undefined ? ` /Resources << /Font << /Helv ${helvObjNum} 0 R >> >>` : '';
  const header = `${objNum} 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 ${formatPdfNum(width)} ${formatPdfNum(height)}]${res} /Length ${contentBytes.length} >>\nstream\n`;
  const footer = '\nendstream\nendobj\n';
  return concatBytes([asciiBytes(header), contentBytes, asciiBytes(footer)]);
}

function widgetOnValue(reader: PdfReader, widgetDict: PdfDict, fieldType: 'checkbox' | 'radio'): string {
  const ap = reader.dict(widgetDict.m.get('AP'));
  const apN = ap !== undefined ? reader.dict(ap.m.get('N')) : undefined;
  if (apN !== undefined) {
    for (const k of apN.m.keys()) {
      if (k !== 'Off') return k;
    }
  }
  return fieldType === 'checkbox' ? 'Yes' : 'On';
}

function writeBeUint(buf: Uint8Array, offset: number, width: number, value: number): void {
  let v = Math.max(0, Math.trunc(value));
  for (let i = width - 1; i >= 0; i -= 1) {
    buf[offset + i] = v & 0xff;
    v = Math.floor(v / 256);
  }
}

/**
 * Produces a new PDF byte buffer with updated AcroForm field values appended as an ISO 32000-1 §7.5.6
 * incremental update (preserving every original byte untouched).
 *
 * Keys in `values` may be `"obj:<objectNumber>"` (exact widget target, unambiguous for radio groups and
 * duplicate names) or a fully-qualified field name (`fieldName`). Read-only fields and encrypted PDFs are
 * rejected safely without corrupting the document.
 */
export function saveFilledPdf(bytes: Uint8Array, values: PdfFormFieldValues): Uint8Array {
  const updateMap =
    values instanceof Map ? values : new Map<string, string | boolean>(Object.entries(values));
  if (updateMap.size === 0) {
    return new Uint8Array(bytes);
  }

  const header = findPdfHeader(bytes);
  if (header === undefined) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', 'Cannot save form fields: input is not a valid PDF.');
  }
  const diag = new DiagnosticCollector();
  const reader = openPdf(bytes, header, diag);
  if (reader.trailer.m.has('Encrypt')) {
    throw new DocumentParseError(
      'ENCRYPTED_DOCUMENT',
      'Saving filled form fields into an encrypted PDF is not supported.',
    );
  }
  const rootRef = reader.trailer.m.get('Root');
  const catalog = reader.dict(rootRef);
  if (!isRef(rootRef) || catalog === undefined) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', 'Cannot save form fields: PDF catalog is missing.');
  }

  const acroFormObj = catalog.m.get('AcroForm');
  const acroForm = reader.dict(acroFormObj);
  if (acroForm === undefined) {
    return new Uint8Array(bytes);
  }

  const prevXref = findPrevStartXref(bytes);
  const trailerSize = reader.num(reader.trailer.m.get('Size')) ?? 1;
  let nextObjNum = Math.max(1, Math.trunc(trailerSize));

  const form = readAcroForm(reader, catalog);
  for (const objNum of form.declared) {
    if (objNum >= nextObjNum) nextObjNum = objNum + 1;
  }

  const modifiedObjects = new Map<number, Uint8Array>();
  let helvObjNum: number | undefined;
  const ensureHelvFont = (): number => {
    if (helvObjNum !== undefined) return helvObjNum;
    helvObjNum = nextObjNum++;
    modifiedObjects.set(
      helvObjNum,
      asciiBytes(
        `${helvObjNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`,
      ),
    );
    return helvObjNum;
  };

  const modifiedDicts = new Map<number, PdfDict>();
  const getMutableDict = (objNum: number, fallback: PdfDict): PdfDict => {
    let existing = modifiedDicts.get(objNum);
    if (existing === undefined) {
      existing = cloneDict(fallback);
      modifiedDicts.set(objNum, existing);
    }
    return existing;
  };

  let touchedAny = false;

  for (const [objNum, widgetDict] of form.widgets) {
    const attrs = fieldAttrs(reader, widgetDict);
    const fieldType = fieldTypeOf(attrs);
    if (fieldType === undefined || fieldType === 'signature' || fieldType === 'button') {
      continue;
    }
    if (fieldIsReadOnly(attrs.ff)) {
      continue;
    }

    const byObjKey = `obj:${objNum}`;
    const hasByObj = updateMap.has(byObjKey);
    const hasByName = attrs.name !== undefined && updateMap.has(attrs.name);
    if (!hasByObj && !hasByName) {
      continue;
    }
    const rawNewValue = hasByObj ? updateMap.get(byObjKey)! : updateMap.get(attrs.name!)!;
    const rectNums = reader.numbers(widgetDict.m.get('Rect'));
    const width = rectNums.length >= 4 ? Math.abs((rectNums[2] as number) - (rectNums[0] as number)) : 100;
    const height = rectNums.length >= 4 ? Math.abs((rectNums[3] as number) - (rectNums[1] as number)) : 18;

    const parentRef = widgetDict.m.get('Parent');
    const parentDict = isRef(parentRef) ? reader.dict(parentRef) : undefined;

    if (fieldType === 'checkbox') {
      const onName = widgetOnValue(reader, widgetDict, 'checkbox');
      const checked =
        typeof rawNewValue === 'boolean'
          ? rawNewValue
          : rawNewValue !== '' && rawNewValue.toLowerCase() !== 'off' && rawNewValue.toLowerCase() !== 'false';
      const stateName = checked ? onName : 'Off';
      const wMut = getMutableDict(objNum, widgetDict);
      wMut.m.set('V', { t: 'name', v: stateName });
      wMut.m.set('AS', { t: 'name', v: stateName });

      // Synthesize a clean checkmark /AP /N only when the widget does not already supply one.
      const existingAp = reader.dict(widgetDict.m.get('AP'));
      const existingApN = existingAp !== undefined ? reader.dict(existingAp.m.get('N')) : undefined;
      if (existingApN === undefined || !existingApN.m.has(onName)) {
        const onObjNum = nextObjNum++;
        const offObjNum = nextObjNum++;
        modifiedObjects.set(
          onObjNum,
          makeFormXObjectStreamBytes(onObjNum, width, height, buildCheckboxOnAppearanceStream(width, height)),
        );
        modifiedObjects.set(offObjNum, makeFormXObjectStreamBytes(offObjNum, width, height, ''));
        const apNDict: PdfDict = {
          t: 'dict',
          m: new Map<string, PdfObj>([
            [onName, { t: 'ref', n: onObjNum, g: 0 }],
            ['Off', { t: 'ref', n: offObjNum, g: 0 }],
          ]),
        };
        wMut.m.set('AP', { t: 'dict', m: new Map<string, PdfObj>([['N', apNDict]]) });
      }
      if (isRef(parentRef) && parentDict !== undefined && !widgetDict.m.has('T')) {
        const pMut = getMutableDict(parentRef.n, parentDict);
        pMut.m.set('V', { t: 'name', v: stateName });
      }
      touchedAny = true;
    } else if (fieldType === 'radio') {
      const onName = widgetOnValue(reader, widgetDict, 'radio');
      const targetState =
        typeof rawNewValue === 'boolean'
          ? rawNewValue
            ? onName
            : 'Off'
          : rawNewValue === '' || rawNewValue.toLowerCase() === 'off'
            ? 'Off'
            : rawNewValue;
      const isSelected = targetState === onName || (hasByObj && rawNewValue === true);
      const wMut = getMutableDict(objNum, widgetDict);
      wMut.m.set('AS', { t: 'name', v: isSelected ? onName : 'Off' });
      if (isRef(parentRef) && parentDict !== undefined) {
        const pMut = getMutableDict(parentRef.n, parentDict);
        if (isSelected) {
          pMut.m.set('V', { t: 'name', v: onName });
          // Ensure sibling kids in the same radio group are set to /Off.
          for (const kidRef of reader.array(parentDict.m.get('Kids')) ?? []) {
            if (!isRef(kidRef) || kidRef.n === objNum) continue;
            const kidDict = reader.dict(kidRef);
            if (kidDict === undefined) continue;
            const kMut = getMutableDict(kidRef.n, kidDict);
            kMut.m.set('AS', { t: 'name', v: 'Off' });
          }
        }
      } else {
        wMut.m.set('V', { t: 'name', v: isSelected ? onName : 'Off' });
      }
      touchedAny = true;
    } else {
      // text or choice
      const strVal = typeof rawNewValue === 'boolean' ? (rawNewValue ? 'Yes' : '') : rawNewValue;
      const rawMax = fieldType === 'text' ? inheritedNum(reader, widgetDict, 'MaxLen') : undefined;
      const maxLen =
        rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 1 ? Math.trunc(rawMax) : undefined;
      const clipped = maxLen !== undefined ? Array.from(strVal).slice(0, maxLen).join('') : strVal;
      const valObj = encodePdfTextStringObj(clipped);

      const wMut = getMutableDict(objNum, widgetDict);
      wMut.m.set('V', valObj);
      if (isRef(parentRef) && parentDict !== undefined && !widgetDict.m.has('T')) {
        const pMut = getMutableDict(parentRef.n, parentDict);
        pMut.m.set('V', valObj);
      }

      const qNum = inheritedNum(reader, widgetDict, 'Q') ?? form.q;
      const quadding = qNum !== undefined ? resolveFormQuadding(Math.trunc(qNum)) : 'left';
      const comb = fieldType === 'text' && isCombField(attrs.ff, maxLen);
      const multiline = fieldType === 'text' && annotFlagSet(attrs.ff, FIELD_FLAG_MULTILINE);
      const password = fieldType === 'text' && annotFlagSet(attrs.ff, FIELD_FLAG_PASSWORD);
      const da = inheritedDa(reader, widgetDict, acroForm);

      const apContent = buildTextAppearanceStream(reader, widgetDict, clipped, width, height, {
        quadding,
        comb,
        ...(maxLen !== undefined ? { maxLen } : {}),
        multiline,
        password,
        da,
      });
      const apObjNum = nextObjNum++;
      modifiedObjects.set(
        apObjNum,
        makeFormXObjectStreamBytes(
          apObjNum,
          width,
          height,
          apContent,
          clipped.length > 0 ? ensureHelvFont() : undefined,
        ),
      );
      wMut.m.set('AP', {
        t: 'dict',
        m: new Map<string, PdfObj>([['N', { t: 'ref', n: apObjNum, g: 0 }]]),
      });
      touchedAny = true;
    }
  }

  if (!touchedAny) {
    return new Uint8Array(bytes);
  }

  // Also set /NeedAppearances true on indirect /AcroForm for PDF 1.x fallback compatibility.
  if (isRef(acroFormObj)) {
    const formMut = getMutableDict(acroFormObj.n, acroForm);
    formMut.m.set('NeedAppearances', true);
  }

  for (const [objNum, dict] of modifiedDicts) {
    modifiedObjects.set(objNum, asciiBytes(`${objNum} 0 obj\n${serializePdfObj(dict)}\nendobj\n`));
  }

  const needsLeadingNewline = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a && bytes[bytes.length - 1] !== 0x0d;
  const chunks: Uint8Array[] = [bytes];
  let cursor = bytes.length;
  if (needsLeadingNewline) {
    const nl = asciiBytes('\n');
    chunks.push(nl);
    cursor += nl.length;
  }

  const offsets = new Map<number, number>();
  const sortedNums = [...modifiedObjects.keys()].sort((a, b) => a - b);
  for (const num of sortedNums) {
    offsets.set(num, cursor);
    const body = modifiedObjects.get(num)!;
    chunks.push(body);
    cursor += body.length;
  }

  const infoRef = reader.trailer.m.get('Info');
  const idArr = reader.trailer.m.get('ID');

  if (prevXref?.isXrefStream === true) {
    // ISO 32000-1 §7.5.8.2: incremental update on an XRef-stream PDF must use an XRef stream.
    const xrefObjNum = nextObjNum++;
    const xrefOffset = cursor;
    offsets.set(xrefObjNum, xrefOffset);
    const allNums = [...offsets.keys()].sort((a, b) => a - b);

    // Group consecutive object numbers into [start, count] runs for /Index.
    const indexPairs: number[] = [];
    let i = 0;
    while (i < allNums.length) {
      const start = allNums[i]!;
      let count = 1;
      while (i + count < allNums.length && allNums[i + count] === start + count) {
        count += 1;
      }
      indexPairs.push(start, count);
      i += count;
    }

    // /W [1 4 2] => 7 bytes per entry: type=1 (1B), byteOffset (4B), gen=0 (2B).
    const streamData = new Uint8Array(allNums.length * 7);
    allNums.forEach((num, idx) => {
      const base = idx * 7;
      streamData[base] = 1;
      writeBeUint(streamData, base + 1, 4, offsets.get(num)!);
      writeBeUint(streamData, base + 5, 2, 0);
    });

    const xrefDict = new Map<string, PdfObj>([
      ['Type', { t: 'name', v: 'XRef' }],
      ['Size', nextObjNum],
      ['W', [1, 4, 2]],
      ['Index', indexPairs],
      ['Root', rootRef],
      ['Prev', prevXref.offset],
      ['Length', streamData.length],
    ]);
    if (isRef(infoRef)) xrefDict.set('Info', infoRef);
    if (Array.isArray(idArr)) xrefDict.set('ID', idArr);

    chunks.push(
      asciiBytes(`${xrefObjNum} 0 obj\n${serializePdfObj({ t: 'dict', m: xrefDict })}\nstream\n`),
      streamData,
      asciiBytes(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`),
    );
  } else {
    // Classic cross-reference table + trailer (ISO 32000-1 §7.5.4 / §7.5.5).
    const xrefOffset = cursor;
    const lines: string[] = ['xref'];
    let i = 0;
    while (i < sortedNums.length) {
      const start = sortedNums[i]!;
      let count = 1;
      while (i + count < sortedNums.length && sortedNums[i + count] === start + count) {
        count += 1;
      }
      lines.push(`${start} ${count}`);
      for (let j = 0; j < count; j += 1) {
        const off = offsets.get(start + j)!;
        lines.push(`${String(off).padStart(10, '0')} 00000 n `);
      }
      i += count;
    }

    const trailerDict = new Map<string, PdfObj>([
      ['Size', nextObjNum],
      ['Root', rootRef],
    ]);
    if (prevXref !== undefined) trailerDict.set('Prev', prevXref.offset);
    if (isRef(infoRef)) trailerDict.set('Info', infoRef);
    if (Array.isArray(idArr)) trailerDict.set('ID', idArr);

    lines.push('trailer');
    lines.push(serializePdfObj({ t: 'dict', m: trailerDict }));
    lines.push('startxref');
    lines.push(String(xrefOffset));
    lines.push('%%EOF');
    chunks.push(asciiBytes(`${lines.join('\n')}\n`));
  }

  return concatBytes(chunks);
}
