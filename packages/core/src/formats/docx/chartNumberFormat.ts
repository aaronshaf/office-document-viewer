/**
 * Chart category label formatting (ECMA-376 Part 1 §21.2.2.71 `c:formatCode`, §18.8.31 number format codes,
 * §18.17.4.1 date-time serial numbers).
 *
 * A `c:numCache` / `c:numLit` category carries raw numbers; the cached `c:formatCode` (or a non-source-linked
 * `c:numFmt` on the category axis) says how a consumer must display them. A date format code turns the serial number
 * `37261` into `1/5/2002`; without this the viewer would print the raw serial.
 */

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const MS_PER_DAY = 86_400_000;

/**
 * Converts a spreadsheet serial number to a UTC `Date` (§18.17.4.1).
 *
 * 1900 system: serial 1 is 1900-01-01 and the non-existent 1900-02-29 occupies serial 60, so serials ≥ 61 count from
 * 1899-12-30 and serials 1..59 from 1899-12-31. 1904 system: serial 0 is 1904-01-01.
 */
export function serialToUtcDate(serial: number, date1904: boolean): Date | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return undefined;
  const epochMs = date1904
    ? Date.UTC(1904, 0, 1)
    : serial < 60
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);
  return new Date(epochMs + Math.round(serial * MS_PER_DAY));
}

interface Token {
  readonly kind: 'literal' | 'date';
  readonly text: string;
}

/** Splits the first section of a format code into literal runs and date/time symbol runs. */
function tokenize(code: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const pushLiteral = (s: string): void => {
    const prev = tokens[tokens.length - 1];
    if (prev !== undefined && prev.kind === 'literal') tokens[tokens.length - 1] = { kind: 'literal', text: prev.text + s };
    else tokens.push({ kind: 'literal', text: s });
  };
  while (i < code.length) {
    const ch = code[i] as string;
    if (ch === '"') {
      const end = code.indexOf('"', i + 1);
      const stop = end === -1 ? code.length : end;
      pushLiteral(code.slice(i + 1, stop));
      i = stop + 1;
    } else if (ch === '\\' || ch === '_' || ch === '*') {
      // `\x` is the literal x; `_x` leaves a space the width of x; `*x` repeats x (treated as nothing).
      if (ch === '\\' && i + 1 < code.length) pushLiteral(code[i + 1] as string);
      else if (ch === '_') pushLiteral(' ');
      i += 2;
    } else if (ch === '[') {
      const end = code.indexOf(']', i + 1);
      const stop = end === -1 ? code.length : end;
      const body = code.slice(i + 1, stop);
      // Elapsed-time brackets `[h]`, `[mm]`, `[ss]` are date symbols; colors and locale tags (`[Red]`, `[$-409]`) are not output.
      if (/^(h+|m+|s+)$/i.test(body)) tokens.push({ kind: 'date', text: body.toLowerCase() });
      i = stop + 1;
    } else if (/[a-zA-Z]/.test(ch)) {
      const lower = ch.toLowerCase();
      if (code.slice(i, i + 5).toLowerCase() === 'am/pm') {
        tokens.push({ kind: 'date', text: 'am/pm' });
        i += 5;
      } else if (code.slice(i, i + 3).toLowerCase() === 'a/p') {
        tokens.push({ kind: 'date', text: 'a/p' });
        i += 3;
      } else if ('ymdhs'.includes(lower)) {
        let j = i;
        while (j < code.length && (code[j] as string).toLowerCase() === lower) j++;
        tokens.push({ kind: 'date', text: lower.repeat(j - i) });
        i = j;
      } else if (lower === 'e' || lower === 'g' || lower === 'b') {
        // Era / Buddhist-year symbols are not modelled: keep the symbol out of the output.
        i += 1;
      } else {
        pushLiteral(ch);
        i += 1;
      }
    } else {
      pushLiteral(ch);
      i += 1;
    }
  }
  return tokens;
}

/** First section of a (possibly `;`-separated, possibly quoted) format code. */
function firstSection(code: string): string {
  let inQuote = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i] as string;
    if (ch === '"') inQuote = !inQuote;
    else if (ch === '\\') i += 1;
    else if (ch === ';' && !inQuote) return code.slice(0, i);
  }
  return code;
}

/** True when the code's first section contains date/time symbols (so numbers are serial dates, not decimals). */
export function isDateTimeFormatCode(code: string): boolean {
  return tokenize(firstSection(code)).some((t) => t.kind === 'date');
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Formats a serial date/time with a date-time format code. `m` / `mm` mean minutes (not months) when they follow an
 * hour symbol or precede a seconds symbol (§18.8.31).
 */
export function formatSerialWithDateCode(serial: number, code: string, date1904: boolean): string | undefined {
  const date = serialToUtcDate(serial, date1904);
  if (date === undefined) return undefined;
  const tokens = tokenize(firstSection(code));
  if (!tokens.some((t) => t.kind === 'date')) return undefined;
  const hasAmPm = tokens.some((t) => t.kind === 'date' && (t.text === 'am/pm' || t.text === 'a/p'));

  const hours24 = date.getUTCHours();
  const hours = hasAmPm ? hours24 % 12 || 12 : hours24;
  const out: string[] = [];
  let lastDateSymbol: string | undefined;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t] as Token;
    if (tok.kind === 'literal') {
      out.push(tok.text);
      continue;
    }
    const s = tok.text;
    const c = s[0] as string;
    if (c === 'y') {
      const year = date.getUTCFullYear();
      out.push(s.length <= 2 ? pad2(year % 100) : String(year).padStart(4, '0'));
    } else if (c === 'm') {
      const nextDate = tokens.slice(t + 1).find((x) => x.kind === 'date');
      const minutes = lastDateSymbol === 'h' || (nextDate !== undefined && nextDate.text[0] === 's');
      if (minutes) out.push(s.length >= 2 ? pad2(date.getUTCMinutes()) : String(date.getUTCMinutes()));
      else {
        const month = date.getUTCMonth();
        if (s.length === 1) out.push(String(month + 1));
        else if (s.length === 2) out.push(pad2(month + 1));
        else if (s.length === 3) out.push((MONTHS[month] as string).slice(0, 3));
        else if (s.length === 4) out.push(MONTHS[month] as string);
        else out.push((MONTHS[month] as string).slice(0, 1));
      }
    } else if (c === 'd') {
      if (s.length === 1) out.push(String(date.getUTCDate()));
      else if (s.length === 2) out.push(pad2(date.getUTCDate()));
      else if (s.length === 3) out.push((WEEKDAYS[date.getUTCDay()] as string).slice(0, 3));
      else out.push(WEEKDAYS[date.getUTCDay()] as string);
    } else if (c === 'h') {
      out.push(s.length >= 2 ? pad2(hours) : String(hours));
    } else if (c === 's') {
      out.push(s.length >= 2 ? pad2(date.getUTCSeconds()) : String(date.getUTCSeconds()));
    } else if (s === 'am/pm') {
      out.push(hours24 < 12 ? 'AM' : 'PM');
    } else if (s === 'a/p') {
      out.push(hours24 < 12 ? 'A' : 'P');
    }
    lastDateSymbol = c;
  }
  return out.join('');
}

/**
 * Display text of a numeric chart category under `formatCode`. `General` (or an absent / non-date code) keeps the raw
 * cached text, so only the date/time codes a viewer cannot otherwise interpret are rewritten.
 */
export function formatChartCategoryValue(raw: string, formatCode: string | undefined, date1904: boolean): string {
  if (formatCode === undefined) return raw;
  const code = formatCode.trim();
  if (code === '' || code.toLowerCase() === 'general' || !isDateTimeFormatCode(code)) return raw;
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return raw;
  return formatSerialWithDateCode(n, code, date1904) ?? raw;
}
