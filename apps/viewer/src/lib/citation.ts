import type { OfficeDocumentIR } from '@office-document-viewer/core';

/**
 * Citation formatters for the Inspector. They read only `doc.metadata` and `doc.format`, so the
 * output is plain text that can be pasted into a reference manager or a manuscript.
 */

const FORMAT_LABEL: Record<OfficeDocumentIR['format'], string> = {
  docx: 'DOCX',
  odt: 'ODT',
  pptx: 'PPTX',
  odp: 'ODP',
  pdf: 'PDF',
  oxps: 'OpenXPS',
  pages: 'Pages',
  key: 'Keynote',
};

const UNTITLED = 'Untitled document';

function collapse(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/** Four-digit year from the modified date, falling back to the created date. */
function publicationYear(doc: OfficeDocumentIR): string | undefined {
  const source = doc.metadata.modifiedAt ?? doc.metadata.createdAt;
  return source?.match(/\b(\d{4})\b/)?.[1];
}

/** Metadata author strings may list several people separated by `;` or ` and `. */
function authorList(doc: OfficeDocumentIR): string[] {
  const raw = collapse(doc.metadata.author);
  if (raw === '') {
    return [];
  }
  return raw
    .split(/\s*;\s*|\s+and\s+/i)
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

function titleOf(doc: OfficeDocumentIR, fallbackTitle: string | undefined): string {
  return collapse(doc.metadata.title) || collapse(fallbackTitle) || UNTITLED;
}

/** Splits one author into surname and given names, accepting "Given Surname" or "Surname, Given". */
function splitName(name: string): { readonly surname: string; readonly given: string[] } {
  if (name.includes(',')) {
    const [surname = '', ...rest] = name.split(',');
    return {
      surname: surname.trim(),
      given: rest.join(' ').split(/\s+/).filter((part) => part !== ''),
    };
  }
  const parts = name.split(/\s+/).filter((part) => part !== '');
  const surname = parts.pop() ?? '';
  return { surname, given: parts };
}

/** ASCII letters and digits only, with diacritics folded away. Used for citation keys. */
function asciiWord(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]/g, '');
}

/** Escapes characters that are special to BibTeX/LaTeX so values survive a round trip. */
const BIBTEX_SPECIAL: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '&': '\\&',
  '%': '\\%',
  $: '\\$',
  '#': '\\#',
  _: '\\_',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
};

function escapeBibTeX(value: string): string {
  return collapse(value).replace(/[\\{}&%$#_~^]/g, (char) => BIBTEX_SPECIAL[char] ?? char);
}

function citeKey(doc: OfficeDocumentIR, title: string): string {
  const firstAuthor = authorList(doc)[0];
  const surname = firstAuthor === undefined ? '' : asciiWord(splitName(firstAuthor).surname);
  const year = publicationYear(doc) ?? '';
  const titleWord = asciiWord(title.split(/\s+/)[0] ?? '');
  const key = `${surname}${year}${titleWord}`.toLowerCase();
  return key === '' ? 'document' : key;
}

/**
 * BibTeX `@misc` entry for the document. `author` and `year` are omitted when the metadata has
 * neither; the cite key is built from the first author's surname, the year, and the first title
 * word, all reduced to ASCII letters and digits.
 */
export function formatBibTeX(doc: OfficeDocumentIR, fallbackTitle?: string): string {
  const title = titleOf(doc, fallbackTitle);
  const authors = authorList(doc);
  const year = publicationYear(doc);
  const fields: string[] = [`  title = {${escapeBibTeX(title)}}`];
  if (authors.length > 0) {
    const joined = authors.map((name) => escapeBibTeX(name)).join(' and ');
    fields.push(`  author = {${joined}}`);
  }
  if (year !== undefined) {
    fields.push(`  year = {${year}}`);
  }
  fields.push(`  note = {${FORMAT_LABEL[doc.format]} document}`);
  return `@misc{${citeKey(doc, title)},\n${fields.join(',\n')}\n}`;
}

/** One author in APA form: "Surname, I. I.", or the bare name when no initials can be derived. */
function apaName(name: string): string {
  const { surname, given } = splitName(name);
  const initials = given.map((part) => `${part.charAt(0).toUpperCase()}.`).join(' ');
  return initials === '' ? surname : `${surname}, ${initials}`;
}

function apaAuthors(names: readonly string[]): string {
  const formatted = names.map(apaName);
  if (formatted.length <= 1) {
    return formatted[0] ?? '';
  }
  const last = formatted[formatted.length - 1] ?? '';
  return `${formatted.slice(0, -1).join(', ')}, & ${last}`;
}

/**
 * APA-style single-line reference: `Author (Year). Title [DOCX document].` With no author the
 * title takes the author's place; with no date the year is `n.d.`, as APA prescribes.
 */
export function formatApaCitation(doc: OfficeDocumentIR, fallbackTitle?: string): string {
  const title = titleOf(doc, fallbackTitle);
  const year = publicationYear(doc) ?? 'n.d.';
  const authors = authorList(doc);
  const label = FORMAT_LABEL[doc.format];
  const titlePart = /[.?!]$/.test(title) ? title : `${title}.`;
  if (authors.length === 0) {
    return `${titlePart.replace(/\.$/, '')} (${year}). [${label} document].`;
  }
  return `${apaAuthors(authors)} (${year}). ${titlePart} [${label} document].`;
}
