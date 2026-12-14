import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { validateOdfMimetypeZipHeader, parseOdfManifestVersion } from '../src/archive/opc.js';
import { readArchive } from '../src/archive/zip.js';
import { detectMacroEnabled } from '../src/detect.js';
import { DocumentParseError } from '../src/errors.js';
import { parseDocx } from '../src/formats/docx/index.js';
import { effectiveLinkedRunProps, effectiveStyleRunProps, parseStyles, resolveStyleChain } from '../src/formats/docx/styles.js';
import { MCE_NS, preprocessMce, UNDERSTOOD_EXTENSION_NAMESPACES } from '../src/formats/ooxml/mce.js';
import {
  DANGEROUS_FIELD_INSTRUCTIONS,
  isCfbfEncryptedContainer,
  isExternalOrDdeField,
  isMacroEnabledContentType,
  parseWmlProtection,
} from '../src/formats/ooxml/security.js';
import {
  dmlAngleToDeg,
  dmlFixedPercentToRatio,
  hundredthPtToPt,
  parseSignedTwipPt,
  parseWmlTblWidth,
} from '../src/formats/ooxml/units.js';
import { parseOdfStarWeights } from '../src/formats/odf/units.js';
import { parseXml, type XmlNode } from '../src/xml/parser.js';

// ===========================================================================
// Helpers
// ===========================================================================

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MC = MCE_NS;
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const DOC_MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const DOCM_MAIN = 'application/vnd.ms-word.document.macroEnabled.main+xml';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** Serializes a processed tree to a compact string so assertions can compare structure exactly. */
function show(node: XmlNode): string {
  if (node.type === 'text') return node.text;
  const attrs = node.attrs.map((a) => ` ${a.qname}="${a.value}"`).join('');
  return `<${node.qname}${attrs}>${node.children.map(show).join('')}</${node.qname}>`;
}

function mceShow(xml: string, understoodUris?: ReadonlySet<string>): string {
  const out = preprocessMce(parseXml(xml), understoodUris === undefined ? {} : { understoodUris });
  return show(out);
}

function expectMceError(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DocumentParseError);
  expect((caught as DocumentParseError).code).toBe('MALFORMED_XML');
}

/** Builds a `.docx` package from a map of part path → XML/text. */
function makePackage(parts: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(parts)) {
    entries[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(entries);
}

interface DocxOptions {
  readonly body?: string;
  /** Extra attributes on `w:document` (namespace declarations, `mc:Ignorable`, …). */
  readonly rootAttrs?: string;
  readonly mainType?: string;
  readonly rootRels?: string;
  readonly docRels?: string;
  readonly settings?: string;
  readonly settingsRels?: string;
  readonly appXml?: string;
  readonly extraParts?: Record<string, string | Uint8Array>;
  readonly extraOverrides?: string;
}

function makeDocx(opts: DocxOptions = {}): Uint8Array {
  const parts: Record<string, string | Uint8Array> = {};
  const overrides = [`<Override PartName="/word/document.xml" ContentType="${opts.mainType ?? DOC_MAIN}"/>`];
  if (opts.appXml !== undefined) {
    overrides.push(`<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`);
    parts['docProps/app.xml'] = opts.appXml;
  }
  if (opts.settings !== undefined) {
    overrides.push(`<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>`);
    parts['word/settings.xml'] = opts.settings;
  }
  parts['[Content_Types].xml'] = `${XML_HEAD}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}${opts.extraOverrides ?? ''}</Types>`;
  parts['_rels/.rels'] = `${XML_HEAD}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>${opts.rootRels ?? ''}</Relationships>`;
  parts['word/document.xml'] = `${XML_HEAD}<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:mc="${MC}" ${opts.rootAttrs ?? ''}><w:body>${opts.body ?? '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>'}<w:sectPr/></w:body></w:document>`;
  if (opts.docRels !== undefined) parts['word/_rels/document.xml.rels'] = `${XML_HEAD}<Relationships xmlns="${REL}">${opts.docRels}</Relationships>`;
  if (opts.settingsRels !== undefined) parts['word/_rels/settings.xml.rels'] = `${XML_HEAD}<Relationships xmlns="${REL}">${opts.settingsRels}</Relationships>`;
  Object.assign(parts, opts.extraParts ?? {});
  return makePackage(parts);
}

function paragraphText(bytes: Uint8Array): string[] {
  const doc = parseDocx(bytes);
  return (doc.sections[0]?.blocks ?? []).map((b) =>
    b.kind === 'paragraph'
      ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('')
      : '',
  );
}

// ===========================================================================
// MCE: AlternateContent, Requires, Fallback
// ===========================================================================

describe('MCE: AlternateContent selection', () => {
  const ns = `xmlns:w="${W}" xmlns:mc="${MC}" xmlns:w14="${W14}" xmlns:zz="urn:example:unknown"`;

  it('selects the first Choice whose Requires prefixes are all understood and drops the Fallback', () => {
    const out = mceShow(
      `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="w14"><w:p>choice</w:p></mc:Choice><mc:Fallback><w:p>fallback</w:p></mc:Fallback></mc:AlternateContent></w:body>`,
    );
    expect(out).toContain('choice');
    expect(out).not.toContain('fallback');
    expect(out).not.toContain('AlternateContent');
  });

  it('keeps only the first satisfied Choice, never merging siblings', () => {
    const out = mceShow(
      `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="w14"><w:p>first</w:p></mc:Choice><mc:Choice Requires="w14"><w:p>second</w:p></mc:Choice></mc:AlternateContent></w:body>`,
    );
    expect(out).toContain('first');
    expect(out).not.toContain('second');
  });

  it('falls back to mc:Fallback when no Choice requires only understood namespaces', () => {
    const out = mceShow(
      `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="zz"><w:p>choice</w:p></mc:Choice><mc:Fallback><w:p>fallback</w:p></mc:Fallback></mc:AlternateContent></w:body>`,
    );
    expect(out).toContain('fallback');
    expect(out).not.toContain('choice');
  });

  it('emits nothing when neither a matching Choice nor a Fallback exists', () => {
    const out = mceShow(`<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="zz"><w:p>choice</w:p></mc:Choice></mc:AlternateContent><w:p>after</w:p></w:body>`);
    expect(out).not.toContain('choice');
    expect(out).toContain('after');
  });

  it('requires every listed prefix: one unknown prefix fails the whole Choice', () => {
    const out = mceShow(
      `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="w14 zz"><w:p>choice</w:p></mc:Choice><mc:Fallback><w:p>fallback</w:p></mc:Fallback></mc:AlternateContent></w:body>`,
    );
    expect(out).toContain('fallback');
  });

  it('exempts MustUnderstand on unselected branches', () => {
    const xml = `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="w14"><w:p>choice</w:p></mc:Choice><mc:Choice Requires="zz"><w:p mc:MustUnderstand="zz">never</w:p></mc:Choice><mc:Fallback><w:p mc:MustUnderstand="zz">never</w:p></mc:Fallback></mc:AlternateContent></w:body>`;
    expect(() => mceShow(xml)).not.toThrow();
    expect(mceShow(xml)).not.toContain('never');
  });

  it('checks MustUnderstand on the selected Fallback branch', () => {
    const xml = `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="zz"><w:p>choice</w:p></mc:Choice><mc:Fallback><w:p mc:MustUnderstand="zz">fb</w:p></mc:Fallback></mc:AlternateContent></w:body>`;
    expectMceError(() => mceShow(xml));
  });
});

// ===========================================================================
// MCE: MustUnderstand
// ===========================================================================

describe('MCE: mc:MustUnderstand', () => {
  const ns = `xmlns:w="${W}" xmlns:mc="${MC}" xmlns:w14="${W14}" xmlns:zz="urn:example:unknown"`;

  it('passes when every MustUnderstand prefix is an understood namespace', () => {
    expect(mceShow(`<w:body ${ns}><w:p mc:MustUnderstand="w14">ok</w:p></w:body>`)).toContain('ok');
  });

  it('throws MALFORMED_XML on an element whose prefix resolves to an unsupported namespace', () => {
    expectMceError(() => mceShow(`<w:body ${ns}><w:p mc:MustUnderstand="zz">x</w:p></w:body>`));
  });

  it('throws when the prefix is not bound at all', () => {
    expectMceError(() => mceShow(`<w:body xmlns:w="${W}" xmlns:mc="${MC}"><w:p mc:MustUnderstand="ghost">x</w:p></w:body>`));
  });

  it('honors a custom understood set', () => {
    const custom = new Set([W, MC]);
    expectMceError(() => mceShow(`<w:body ${ns}><w:p mc:MustUnderstand="w14">x</w:p></w:body>`, custom));
  });

  it('exposes the default understood set with the required Office extensions', () => {
    for (const uri of [
      W14,
      'http://schemas.microsoft.com/office/word/2012/wordml',
      'http://schemas.microsoft.com/office/word/2018/wordml',
      'http://schemas.microsoft.com/office/word/2015/wordml/symex',
      'http://schemas.microsoft.com/office/word/2016/wordml/cid',
      'http://schemas.microsoft.com/office/word/2018/wordml/cex',
      'http://schemas.microsoft.com/office/word/2010/wordprocessingShape',
      'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
      'http://schemas.microsoft.com/office/drawing/2010/main',
      'http://schemas.microsoft.com/office/powerpoint/2010/main',
    ]) {
      expect(UNDERSTOOD_EXTENSION_NAMESPACES.has(uri)).toBe(true);
    }
    expect(UNDERSTOOD_EXTENSION_NAMESPACES.has(W)).toBe(true);
    expect(UNDERSTOOD_EXTENSION_NAMESPACES.has('urn:example:unknown')).toBe(false);
  });
});

// ===========================================================================
// MCE: Ignorable scoping, ProcessContent, stripping
// ===========================================================================

describe('MCE: mc:Ignorable scoping and stripping', () => {
  it('strips elements from an unknown ignorable namespace, resolved by URI', () => {
    const out = mceShow(
      `<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:x1="urn:example:unknown" mc:Ignorable="x1"><w:p><x1:thing/>kept</w:p></w:body>`,
    );
    expect(out).not.toContain('x1:thing');
    expect(out).toContain('kept');
  });

  it('keeps an element whose prefix is rebound to an understood URI in a descendant', () => {
    const out = mceShow(
      `<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:x1="urn:example:unknown" mc:Ignorable="x1"><w:p><w:r xmlns:x1="${W14}"><x1:kept/></w:r><x1:gone/></w:p></w:body>`,
    );
    expect(out).toContain('x1:kept');
    expect(out).not.toContain('x1:gone');
  });

  it('removes unrecognized attributes that belong to an ignorable namespace', () => {
    const out = mceShow(
      `<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:x1="urn:example:unknown" mc:Ignorable="x1"><w:p x1:attr="v" w:keep="k"/></w:body>`,
    );
    expect(out).not.toContain('x1:attr');
    expect(out).toContain('w:keep="k"');
  });

  it('leaves non-ignorable unknown namespaces alone', () => {
    const out = mceShow(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:bar="urn:example:bar"><bar:block/></w:body>`);
    expect(out).toContain('bar:block');
  });

  it('throws when mc:Ignorable names a prefix that is not bound', () => {
    expectMceError(() => mceShow(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" mc:Ignorable="ghost"><w:p/></w:body>`));
  });

  it('throws when mc:Ignorable names the markup-compatibility namespace itself', () => {
    expectMceError(() => mceShow(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" mc:Ignorable="mc"><w:p/></w:body>`));
  });
});

describe('MCE: mc:ProcessContent unwrapping', () => {
  const head = `xmlns:w="${W}" xmlns:mc="${MC}" xmlns:ext="urn:example:ext"`;

  it('unwraps a QName match: children are kept, the wrapper and its attributes are dropped', () => {
    const out = mceShow(
      `<w:body ${head} mc:Ignorable="ext" mc:ProcessContent="ext:wrap"><ext:wrap a="1"><w:p>inside</w:p></ext:wrap><ext:other><w:p>removed</w:p></ext:other></w:body>`,
    );
    expect(out).toContain('<w:p>inside</w:p>');
    expect(out).not.toContain('<ext:wrap');
    expect(out).not.toContain('removed');
    expect(out).not.toContain('a="1"');
  });

  it('unwraps every element of a namespace with the prefix:* wildcard', () => {
    const out = mceShow(
      `<w:body ${head} mc:Ignorable="ext" mc:ProcessContent="ext:*"><ext:one><w:p>one</w:p></ext:one><ext:two><w:p>two</w:p></ext:two></w:body>`,
    );
    expect(out).toContain('<w:p>one</w:p>');
    expect(out).toContain('<w:p>two</w:p>');
    expect(out).not.toContain('ext:one');
  });

  it('processes children of an unwrapped element recursively (unknown descendants are still stripped)', () => {
    const out = mceShow(
      `<w:body ${head} mc:Ignorable="ext" mc:ProcessContent="ext:wrap"><ext:wrap><ext:inner/><w:p>kept</w:p></ext:wrap></w:body>`,
    );
    expect(out).not.toContain('ext:inner');
    expect(out).toContain('kept');
  });
});

describe('MCE: PreserveElements / PreserveAttributes and immutability', () => {
  it('ignores preserve hints: they neither throw nor change the output', () => {
    const xml = `<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:ext="urn:example:ext" mc:Ignorable="ext" mc:PreserveElements="ext:*" mc:PreserveAttributes="ext:*"><w:p>hi</w:p></w:body>`;
    expect(mceShow(xml)).toContain('<w:p>hi</w:p>');
  });

  it('does not mutate the input tree', () => {
    const input = parseXml(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:x1="urn:example:unknown" mc:Ignorable="x1"><x1:thing/><w:p/></w:body>`);
    const before = show(input);
    preprocessMce(input);
    expect(show(input)).toBe(before);
  });

  it('understands the w14 namespace used in ordinary Word markup', () => {
    const root = parseXml(`<w:body xmlns:w="${W}" xmlns:mc="${MC}" xmlns:w14="${W14}" mc:Ignorable="w14"><w:p w14:paraId="1A2B3C4D"/></w:body>`);
    expect(show(preprocessMce(root))).toContain('w14:paraId="1A2B3C4D"');
  });
});

// ===========================================================================
// Security helpers
// ===========================================================================

describe('security: CFBF encrypted containers', () => {
  it('recognizes the 8-byte OLE Compound File magic', () => {
    expect(isCfbfEncryptedContainer(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]))).toBe(true);
  });

  it('rejects ZIP signatures, short buffers and near-miss magic', () => {
    expect(isCfbfEncryptedContainer(strToU8('PK\x03\x04 plain zip'))).toBe(false);
    expect(isCfbfEncryptedContainer(new Uint8Array([0xd0, 0xcf, 0x11]))).toBe(false);
    expect(isCfbfEncryptedContainer(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe0]))).toBe(false);
  });

  it('parseDocx reports an encrypted container as ENCRYPTED_DOCUMENT before reading any archive', () => {
    const cfb = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    let caught: unknown;
    try {
      parseDocx(cfb);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DocumentParseError);
    expect((caught as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
  });
});

describe('security: macro-enabled content types', () => {
  it('detects macro-enabled main types for Word, Excel and PowerPoint, plus VBA parts', () => {
    expect(isMacroEnabledContentType('application/vnd.ms-word.document.macroEnabled.main+xml')).toBe(true);
    expect(isMacroEnabledContentType('application/vnd.ms-excel.sheet.macroEnabled.main+xml')).toBe(true);
    expect(isMacroEnabledContentType('application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml')).toBe(true);
    expect(isMacroEnabledContentType('application/vnd.ms-word.template.macroEnabledTemplate.main+xml')).toBe(true);
    expect(isMacroEnabledContentType('application/vnd.ms-office.vbaProject')).toBe(true);
  });

  it('does not flag ordinary OOXML main types', () => {
    expect(isMacroEnabledContentType(DOC_MAIN)).toBe(false);
    expect(isMacroEnabledContentType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml')).toBe(false);
  });
});

describe('security: DDE and external field instructions', () => {
  it('lists the dangerous instructions', () => {
    expect([...DANGEROUS_FIELD_INSTRUCTIONS].sort()).toEqual(['DATABASE', 'DDE', 'DDEAUTO', 'INCLUDEPICTURE', 'INCLUDETEXT', 'LINK']);
  });

  it('flags DDE and external includes by their leading keyword, case-insensitively', () => {
    expect(isExternalOrDdeField(' DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe "/k" ')).toBe(true);
    expect(isExternalOrDdeField('dde "cmd" "/c calc" ')).toBe(true);
    expect(isExternalOrDdeField(' INCLUDEPICTURE "https://example.invalid/a.png" ')).toBe(true);
    expect(isExternalOrDdeField(' LINK Excel.Sheet.12 "C:\\\\book.xlsx" ')).toBe(true);
  });

  it('does not flag ordinary fields or a dangerous word that is not the keyword', () => {
    expect(isExternalOrDdeField(' PAGE ')).toBe(false);
    expect(isExternalOrDdeField(' NUMPAGES ')).toBe(false);
    expect(isExternalOrDdeField(' HYPERLINK "https://example.invalid" ')).toBe(false);
    expect(isExternalOrDdeField('   ')).toBe(false);
  });
});

describe('security: parseWmlProtection', () => {
  const settings = (inner: string) => parseXml(`<w:settings xmlns:w="${W}">${inner}</w:settings>`);

  it('reads the edit mode and whether the restriction is enforced', () => {
    expect(parseWmlProtection(settings('<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'))).toEqual({
      editMode: 'readOnly',
      enforced: true,
    });
  });

  it('reports enforced=false when enforcement is off, while keeping the advisory edit mode', () => {
    expect(parseWmlProtection(settings('<w:documentProtection w:edit="comments" w:enforcement="0"/>'))).toEqual({
      editMode: 'comments',
      enforced: false,
    });
  });

  it('ignores an unknown edit mode', () => {
    expect(parseWmlProtection(settings('<w:documentProtection w:edit="bogus" w:enforcement="true"/>'))).toEqual({ enforced: true });
  });

  it('reads w:writeProtection, treating recommended="0" as not write-protected', () => {
    expect(parseWmlProtection(settings('<w:writeProtection w:recommended="1"/>'))).toEqual({ writeProtected: true });
    expect(parseWmlProtection(settings('<w:writeProtection w:recommended="0"/>'))).toEqual({ writeProtected: false });
  });

  it('returns undefined when neither element is present', () => {
    expect(parseWmlProtection(settings('<w:zoom w:percent="100"/>'))).toBeUndefined();
  });
});

// ===========================================================================
// Package detection and OPC
// ===========================================================================

describe('detectMacroEnabled', () => {
  it('is true for a macro-enabled main content type', () => {
    const bytes = makeDocx({ mainType: DOCM_MAIN });
    expect(detectMacroEnabled(readArchive(bytes))).toBe(true);
  });

  it('is true for a vbaProject.bin part even when the main type is ordinary', () => {
    const bytes = makeDocx({ extraParts: { 'word/vbaProject.bin': new Uint8Array([1, 2, 3]) } });
    expect(detectMacroEnabled(readArchive(bytes))).toBe(true);
  });

  it('is false for an ordinary document', () => {
    expect(detectMacroEnabled(readArchive(makeDocx()))).toBe(false);
  });
});

describe('ODF mimetype ZIP header', () => {
  /** Builds a stored (method 0) local file header followed by `payload`, with the given name and extra field. */
  function localHeader(opts: { name?: string; payload: string; method?: number; extraLength?: number }): Uint8Array {
    const name = strToU8(opts.name ?? 'mimetype');
    const payload = strToU8(opts.payload);
    const extra = new Uint8Array(opts.extraLength ?? 0);
    const buf = new Uint8Array(30 + name.length + extra.length + payload.length);
    const view = new DataView(buf.buffer);
    buf.set([0x50, 0x4b, 0x03, 0x04], 0);
    view.setUint16(4, 20, true);
    view.setUint16(8, opts.method ?? 0, true);
    view.setUint32(18, payload.length, true);
    view.setUint32(22, payload.length, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, extra.length, true);
    buf.set(name, 30);
    buf.set(extra, 30 + name.length);
    buf.set(payload, 30 + name.length + extra.length);
    return buf;
  }

  const TEXT = 'application/vnd.oasis.opendocument.text';

  it('accepts a stored mimetype entry at offset 0 and returns the media type', () => {
    expect(validateOdfMimetypeZipHeader(localHeader({ payload: TEXT }))).toEqual({ valid: true, mimetype: TEXT });
  });

  it('accepts a real stored ZIP written by fflate with mimetype first', () => {
    const zip = zipSync({ mimetype: [strToU8(TEXT), { level: 0 }], 'content.xml': strToU8('<x/>') });
    expect(validateOdfMimetypeZipHeader(zip)).toMatchObject({ valid: true, mimetype: TEXT });
    expect(Object.keys(unzipSync(zip))[0]).toBe('mimetype');
  });

  it('rejects an entry that is not a local file header', () => {
    expect(validateOdfMimetypeZipHeader(strToU8('not a zip at all, definitely longer than thirty bytes'))).toMatchObject({ valid: false });
  });

  it('rejects a compressed mimetype entry', () => {
    const result = validateOdfMimetypeZipHeader(localHeader({ payload: TEXT, method: 8 }));
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/uncompressed/);
  });

  it('rejects a non-zero extra field length', () => {
    const result = validateOdfMimetypeZipHeader(localHeader({ payload: TEXT, extraLength: 4 }));
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/extra field/);
  });

  it('rejects an entry that is not named mimetype', () => {
    expect(validateOdfMimetypeZipHeader(localHeader({ name: 'content.xml', payload: TEXT })).valid).toBe(false);
  });

  it('rejects a payload with a trailing newline or whitespace', () => {
    expect(validateOdfMimetypeZipHeader(localHeader({ payload: `${TEXT}\n` })).valid).toBe(false);
    expect(validateOdfMimetypeZipHeader(localHeader({ payload: `${TEXT} ` })).valid).toBe(false);
  });

  it('rejects a truncated header and a truncated payload', () => {
    const full = localHeader({ payload: TEXT });
    expect(validateOdfMimetypeZipHeader(full.slice(0, 20)).valid).toBe(false);
    expect(validateOdfMimetypeZipHeader(full.slice(0, full.length - 3)).valid).toBe(false);
  });
});

describe('parseOdfManifestVersion', () => {
  const ODF_MANIFEST = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';

  it('reads manifest:version from the manifest root', () => {
    const xml = `<?xml version="1.0"?><manifest:manifest xmlns:manifest="${ODF_MANIFEST}" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/></manifest:manifest>`;
    expect(parseOdfManifestVersion(xml)).toBe('1.3');
  });

  it('returns undefined when the version is missing or empty', () => {
    expect(parseOdfManifestVersion(`<manifest:manifest xmlns:manifest="${ODF_MANIFEST}"/>`)).toBeUndefined();
    expect(parseOdfManifestVersion(`<manifest:manifest xmlns:manifest="${ODF_MANIFEST}" manifest:version=" "/>`)).toBeUndefined();
  });

  it('returns undefined for a non-manifest root or malformed XML', () => {
    expect(parseOdfManifestVersion(`<other xmlns:manifest="${ODF_MANIFEST}" manifest:version="1.2"/>`)).toBeUndefined();
    expect(parseOdfManifestVersion('<manifest:manifest')).toBeUndefined();
  });
});

// ===========================================================================
// Units
// ===========================================================================

describe('DrawingML units', () => {
  it('converts ST_Angle (60000ths of a degree) to degrees', () => {
    expect(dmlAngleToDeg(5400000)).toBe(90);
    expect(dmlAngleToDeg(21600000)).toBe(360);
    expect(dmlAngleToDeg(-60000)).toBe(-1);
  });

  it('converts ST_FixedPercentage integer and trailing-% forms to a ratio', () => {
    expect(dmlFixedPercentToRatio(100000)).toBe(1);
    expect(dmlFixedPercentToRatio('50000')).toBe(0.5);
    expect(dmlFixedPercentToRatio('50%')).toBe(0.5);
    expect(dmlFixedPercentToRatio('-100000')).toBe(-1);
    expect(dmlFixedPercentToRatio(25000)).toBe(0.25);
  });

  it('returns undefined for unparseable percentages', () => {
    expect(dmlFixedPercentToRatio('half')).toBeUndefined();
    expect(dmlFixedPercentToRatio('%')).toBeUndefined();
    expect(dmlFixedPercentToRatio(Number.NaN)).toBeUndefined();
  });

  it('converts hundredths of a point (a:rPr/@sz) to points', () => {
    expect(hundredthPtToPt(1200)).toBe(12);
    expect(hundredthPtToPt(1050)).toBe(10.5);
  });
});

describe('WordprocessingML table widths (parseWmlTblWidth)', () => {
  it('distinguishes dxa (twips) from pct (fiftieths of a percent)', () => {
    expect(parseWmlTblWidth('1440', 'dxa')).toEqual({ kind: 'dxa', twips: 1440 });
    expect(parseWmlTblWidth('5000', 'pct')).toEqual({ kind: 'pct', percent: 100 });
    expect(parseWmlTblWidth('2500', 'pct')).toEqual({ kind: 'pct', percent: 50 });
  });

  it('accepts the transitional NN% spelling of pct', () => {
    expect(parseWmlTblWidth('10%', 'pct')).toEqual({ kind: 'pct', percent: 10 });
  });

  it('returns auto and nil regardless of the numeric value', () => {
    expect(parseWmlTblWidth('1440', 'auto')).toEqual({ kind: 'auto' });
    expect(parseWmlTblWidth(undefined, 'auto')).toEqual({ kind: 'auto' });
    expect(parseWmlTblWidth('0', 'nil')).toEqual({ kind: 'nil' });
  });

  it('returns undefined for a missing type, a missing or invalid value, or an unknown type', () => {
    expect(parseWmlTblWidth('1440', undefined)).toBeUndefined();
    expect(parseWmlTblWidth(undefined, 'dxa')).toBeUndefined();
    expect(parseWmlTblWidth('wide', 'dxa')).toBeUndefined();
    expect(parseWmlTblWidth(undefined, 'pct')).toBeUndefined();
    expect(parseWmlTblWidth('5000', 'emu')).toBeUndefined();
  });
});

describe('parseSignedTwipPt', () => {
  it('reads integer twips (20 per point), including negatives and a plus sign', () => {
    expect(parseSignedTwipPt('720')).toBe(36);
    expect(parseSignedTwipPt('-720')).toBe(-36);
    expect(parseSignedTwipPt('+240')).toBe(12);
  });

  it('converts ST_UniversalMeasure suffixes to points', () => {
    expect(parseSignedTwipPt('1in')).toBe(72);
    expect(parseSignedTwipPt('2.54cm')).toBeCloseTo(72, 10);
    expect(parseSignedTwipPt('25.4mm')).toBeCloseTo(72, 10);
    expect(parseSignedTwipPt('1pc')).toBe(12);
    expect(parseSignedTwipPt('1pi')).toBe(12);
    expect(parseSignedTwipPt('-1.5pt')).toBe(-1.5);
  });

  it('rejects a decimal without a unit suffix, text, and missing input', () => {
    expect(parseSignedTwipPt('1.5')).toBeUndefined();
    expect(parseSignedTwipPt('abc')).toBeUndefined();
    expect(parseSignedTwipPt('12furlongs')).toBeUndefined();
    expect(parseSignedTwipPt(undefined)).toBeUndefined();
  });
});

describe('ODF star weights (parseOdfStarWeights)', () => {
  it('allocates N / sum(N) shares, which sum to 1', () => {
    const shares = parseOdfStarWeights(['1*', '2*', '1*']);
    expect(shares).toEqual([0.25, 0.5, 0.25]);
    expect(shares?.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it('accepts fractional weights', () => {
    expect(parseOdfStarWeights(['0.5*', '1.5*'])).toEqual([0.25, 0.75]);
  });

  it('returns undefined for an empty list, a missing entry, a non-star entry, or all-zero weights', () => {
    expect(parseOdfStarWeights([])).toBeUndefined();
    expect(parseOdfStarWeights(['1*', undefined])).toBeUndefined();
    expect(parseOdfStarWeights(['1*', '5cm'])).toBeUndefined();
    expect(parseOdfStarWeights(['0*', '0*'])).toBeUndefined();
  });
});

// ===========================================================================
// DOCX integration (synthetic packages)
// ===========================================================================

const APP_XML = `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Test Producer</Application><Pages>3</Pages><Words>120</Words><Characters>600</Characters><CharactersWithSpaces>700</CharactersWithSpaces><Lines>12</Lines><Paragraphs>8</Paragraphs><TotalTime>5</TotalTime></Properties>`;
const APP_RELS = `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>`;

describe('DOCX metadata: docProps/app.xml', () => {
  it('reads application and statistics through the root extended-properties relationship', () => {
    const doc = parseDocx(makeDocx({ appXml: APP_XML, rootRels: APP_RELS }));
    expect(doc.metadata.application).toBe('Test Producer');
    expect(doc.metadata.statistics).toEqual({
      pages: 3,
      words: 120,
      characters: 600,
      charactersWithSpaces: 700,
      lines: 12,
      paragraphs: 8,
      totalTime: 5,
    });
  });

  it('falls back to docProps/app.xml when no relationship points at it', () => {
    const doc = parseDocx(makeDocx({ appXml: APP_XML }));
    expect(doc.metadata.application).toBe('Test Producer');
    expect(doc.metadata.statistics?.words).toBe(120);
  });

  it('omits both fields when the part is absent', () => {
    const doc = parseDocx(makeDocx());
    expect(doc.metadata.application).toBeUndefined();
    expect(doc.metadata.statistics).toBeUndefined();
  });

  it('ignores non-numeric statistics and a malformed part without failing the load', () => {
    const doc = parseDocx(makeDocx({ appXml: `${XML_HEAD}<Properties><Pages>many</Pages><Words>7</Words></Properties>` }));
    expect(doc.metadata.statistics).toEqual({ words: 7 });
    const broken = parseDocx(makeDocx({ appXml: '<Properties><unclosed>' }));
    expect(broken.sections.length).toBeGreaterThan(0);
    expect(broken.diagnostics.some((d) => d.code === 'MALFORMED_XML')).toBe(true);
  });
});

describe('DOCX metadata: macros, protection, templates, signatures', () => {
  it('sets macroEnabled and an info diagnostic for a macro-enabled package', () => {
    const doc = parseDocx(makeDocx({ mainType: DOCM_MAIN }));
    expect(doc.metadata.macroEnabled).toBe(true);
    const info = doc.diagnostics.find((d) => d.code === 'MACRO_CONTENT_IGNORED');
    expect(info?.severity).toBe('info');
    expect(paragraphText(makeDocx({ mainType: DOCM_MAIN }))).toEqual(['Hello']);
  });

  it('leaves macroEnabled unset and emits no macro diagnostic for an ordinary document', () => {
    const doc = parseDocx(makeDocx());
    expect(doc.metadata.macroEnabled).toBeUndefined();
    expect(doc.diagnostics.some((d) => d.code === 'MACRO_CONTENT_IGNORED')).toBe(false);
  });

  it('exposes settings document protection as advisory metadata without blocking the render', () => {
    const doc = parseDocx(
      makeDocx({
        settings: `${XML_HEAD}<w:settings xmlns:w="${W}"><w:documentProtection w:edit="readOnly" w:enforcement="1"/><w:writeProtection w:recommended="1"/></w:settings>`,
      }),
    );
    expect(doc.metadata.protection).toEqual({ editMode: 'readOnly', enforced: true, writeProtected: true });
    expect(paragraphText(makeDocx({ settings: `${XML_HEAD}<w:settings xmlns:w="${W}"><w:documentProtection w:edit="readOnly" w:enforcement="1"/></w:settings>` }))).toEqual(['Hello']);
  });

  it('reports an external attached template without fetching it', () => {
    const bytes = makeDocx({
      settings: `${XML_HEAD}<w:settings xmlns:w="${W}" xmlns:r="${R}"><w:attachedTemplate r:id="rId9"/></w:settings>`,
      settingsRels: `<Relationship Id="rId9" Type="${R}/attachedTemplate" Target="https://templates.example.invalid/t.dotm" TargetMode="External"/>`,
    });
    const doc = parseDocx(bytes);
    expect(doc.diagnostics.some((d) => d.code === 'EXTERNAL_TEMPLATE_BLOCKED' && d.severity === 'info')).toBe(true);
    expect(Object.keys(doc.assets)).toEqual([]);
    expect(paragraphText(bytes)).toEqual(['Hello']);
  });

  it('never reads the XML signature parts, even when they are not well-formed XML', () => {
    const bytes = makeDocx({
      rootRels: `<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin" Target="_xmlsignatures/origin.sigs"/>`,
      extraParts: { '_xmlsignatures/origin.sigs': '<<<not xml' },
    });
    expect(paragraphText(bytes)).toEqual(['Hello']);
  });
});

describe('DOCX: MCE gate on word/document.xml', () => {
  const rootAttrs = `xmlns:w14="${W14}" xmlns:zz="urn:example:unknown"`;

  it('fails the load when a kept element requires an unsupported namespace', () => {
    const bytes = makeDocx({ rootAttrs, body: '<w:p mc:MustUnderstand="zz"><w:r><w:t>x</w:t></w:r></w:p>' });
    let caught: unknown;
    try {
      parseDocx(bytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DocumentParseError);
    expect((caught as DocumentParseError).code).toBe('MALFORMED_XML');
  });

  it('keeps an unselected AlternateContent branch from failing the load and renders the Fallback', () => {
    const bytes = makeDocx({
      rootAttrs,
      body: `<mc:AlternateContent><mc:Choice Requires="zz"><w:p mc:MustUnderstand="zz"><w:r><w:t>choice</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>fallback</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>`,
    });
    expect(paragraphText(bytes)).toEqual(['fallback']);
  });

  it('fails the load when the selected Choice needs an unsupported namespace', () => {
    const bytes = makeDocx({
      rootAttrs,
      body: `<mc:AlternateContent><mc:Choice Requires="w14"><w:p mc:MustUnderstand="zz"><w:r><w:t>choice</w:t></w:r></w:p></mc:Choice></mc:AlternateContent>`,
    });
    expect(() => parseDocx(bytes)).toThrow(DocumentParseError);
  });

  it('still loads ordinary documents that declare mc:Ignorable for extension namespaces', () => {
    const bytes = makeDocx({
      rootAttrs: `xmlns:w14="${W14}" xmlns:x9="urn:example:unknown" mc:Ignorable="w14 x9"`,
      body: '<x9:ext/><w:p><w:r><w:t>kept</w:t></w:r></w:p>',
    });
    expect(paragraphText(bytes)).toEqual(['kept']);
  });
});

// ===========================================================================
// DOCX styles: docDefaults, latent styles, UI metadata, w:link
// ===========================================================================

describe('DOCX styles', () => {
  const STYLES_XML = `${XML_HEAD}<w:styles xmlns:w="${W}">
  <w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:latentStyles w:defLockedState="0" w:count="2"><w:lsdException w:name="heading 1" w:uiPriority="9" w:qFormat="1"/></w:latentStyles>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>
    <w:uiPriority w:val="9"/><w:semiHidden/><w:unhideWhenUsed/><w:qFormat/>
    <w:rPr><w:b/></w:rPr><w:link w:val="Heading1Char"/>
  </w:style>
  <w:style w:type="character" w:styleId="Heading1Char">
    <w:name w:val="Heading 1 Char"/><w:link w:val="Heading1"/><w:rPr><w:i/></w:rPr>
  </w:style>
  <w:style w:type="character" w:styleId="Unrelated"><w:rPr><w:color w:val="FF0000"/></w:rPr></w:style>
</w:styles>`;

  it('applies docDefaults beneath named styles', () => {
    const sheet = parseStyles(STYLES_XML, undefined);
    expect(sheet.docDefaults.rPr.fontSizePt).toBe(12);
  });

  it('falls back to empty defaults when w:docDefaults is absent', () => {
    const sheet = parseStyles(`${XML_HEAD}<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="A"><w:name w:val="A"/></w:style></w:styles>`, undefined);
    expect(sheet.docDefaults).toEqual({ pPr: {}, rPr: {} });
    expect(sheet.styles.has('A')).toBe(true);
  });

  it('ignores w:latentStyles: it creates no style entries', () => {
    const sheet = parseStyles(STYLES_XML, undefined);
    expect([...sheet.styles.keys()].sort()).toEqual(['Heading1', 'Heading1Char', 'Normal', 'Unrelated']);
  });

  it('ignores UI metadata (w:next, w:semiHidden, w:uiPriority, w:qFormat) in the cascade', () => {
    const sheet = parseStyles(STYLES_XML, undefined);
    expect(resolveStyleChain(sheet, 'Heading1').map((s) => s.id)).toEqual(['Normal', 'Heading1']);
    expect(effectiveStyleRunProps(sheet, 'Heading1')).toEqual({ bold: 'on' });
    expect('next' in (sheet.styles.get('Heading1') ?? {})).toBe(false);
  });

  it('evaluates only the style referenced by w:link', () => {
    const sheet = parseStyles(STYLES_XML, undefined);
    const linked = effectiveLinkedRunProps(sheet, 'Heading1');
    expect(linked).toMatchObject({ bold: 'on', italic: 'on' });
    expect(linked.color).toBeUndefined();
  });

  it('keeps own properties when the w:link target is missing', () => {
    const sheet = parseStyles(
      `${XML_HEAD}<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="P"><w:link w:val="Ghost"/><w:rPr><w:b/></w:rPr></w:style></w:styles>`,
      undefined,
    );
    expect(effectiveLinkedRunProps(sheet, 'P')).toEqual(effectiveStyleRunProps(sheet, 'P'));
  });

  it('terminates when two styles link to each other', () => {
    const sheet = parseStyles(
      `${XML_HEAD}<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="A"><w:link w:val="B"/><w:rPr><w:b/></w:rPr></w:style><w:style w:type="character" w:styleId="B"><w:link w:val="A"/><w:rPr><w:i/></w:rPr></w:style></w:styles>`,
      undefined,
    );
    expect(effectiveLinkedRunProps(sheet, 'A')).toMatchObject({ bold: 'on', italic: 'on' });
  });
});

