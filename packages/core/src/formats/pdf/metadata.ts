/** Document information dictionary (§14.3.3) and XMP packet (§14.3.2) extraction. */
import type { DocumentMetadata } from '../../ir/types.js';
import { decodePdfTextString, type PdfDict } from './lexer.js';
import type { PdfReader } from './xref.js';

/** `D:YYYYMMDDHHmmSSOHH'mm'` → ISO 8601 (`undefined` when unparsable). */
export function parsePdfDate(raw: string): string | undefined {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(?:(\d{2})'?(\d{2})?'?)?/.exec(raw.trim());
  if (m === null) return undefined;
  const p = (v: string | undefined, d: string): string => v ?? d;
  const [y, mo, d, h, mi, s] = [m[1] as string, p(m[2], '01'), p(m[3], '01'), p(m[4], '00'), p(m[5], '00'), p(m[6], '00')];
  const sign = m[7];
  const tz = sign === undefined || sign === 'Z' || sign === 'z' ? 'Z' : `${sign}${p(m[8], '00')}:${p(m[9], '00')}`;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31 || Number(h) > 23 || Number(mi) > 59 || Number(s) > 60) return undefined;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${tz}`;
}

const xmlDecode = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

function xmpValue(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (m === null) return undefined;
  const inner = m[1] as string;
  const li = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/.exec(inner);
  const text = (li !== null ? (li[1] as string) : inner).replace(/<[^>]+>/g, '').trim();
  return text === '' ? undefined : xmlDecode(text);
}

export function readMetadata(reader: PdfReader, info: PdfDict | undefined, catalog: PdfDict): DocumentMetadata {
  const text = (k: string): string | undefined => {
    const s = info !== undefined ? reader.str(info.m.get(k)) : undefined;
    const v = s !== undefined ? decodePdfTextString(s).trim() : undefined;
    return v === '' ? undefined : v;
  };
  let xmp = '';
  const ms = reader.stream(catalog.m.get('Metadata'));
  if (ms === undefined && catalog.m.has('Metadata')) reader.diag.warn('PDF_METADATA_DANGLING', 'pdf', 'Catalog /Metadata does not reference a stream');
  if (ms !== undefined) {
    const bytes = reader.decoded(ms);
    xmp = new TextDecoder('utf-8').decode(bytes.subarray(0, 1 << 20));
  }
  const title = text('Title') ?? xmpValue(xmp, 'dc:title');
  const author = text('Author') ?? xmpValue(xmp, 'dc:creator');
  const subject = text('Subject') ?? xmpValue(xmp, 'dc:description');
  const created = text('CreationDate');
  const modified = text('ModDate');
  const createdAt = (created !== undefined ? parsePdfDate(created) : undefined) ?? xmpValue(xmp, 'xmp:CreateDate');
  const modifiedAt = (modified !== undefined ? parsePdfDate(modified) : undefined) ?? xmpValue(xmp, 'xmp:ModifyDate');
  const langRaw = reader.str(catalog.m.get('Lang'));
  const language = langRaw !== undefined ? decodePdfTextString(langRaw) : undefined;
  const producer = text('Producer') ?? xmpValue(xmp, 'pdf:Producer');
  const creator = text('Creator') ?? xmpValue(xmp, 'xmp:CreatorTool');
  const application = producer ?? creator;
  const custom: Record<string, string> = {};
  const keywords = text('Keywords') ?? xmpValue(xmp, 'pdf:Keywords');
  if (keywords !== undefined) custom.Keywords = keywords;
  if (creator !== undefined) custom.Creator = creator;
  if (producer !== undefined) custom.Producer = producer;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(application !== undefined ? { application } : {}),
    ...(Object.keys(custom).length > 0 ? { customProperties: custom } : {}),
  };
}
