/**
 * OPC digital-signature inspection and MS-OFFCRYPTO EncryptionInfo / sensitivity-label helpers (read-only).
 */
import { readRelationships } from '../../archive/opc.js';
import { getPartText, hasPart, type Archive } from '../../archive/zip.js';
import { childElements, findDescendant, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';

const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
const MDSSI_NS = 'http://schemas.openxmlformats.org/package/2006/digital-signature';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RT_NS = 'http://schemas.openxmlformats.org/package/2006/RelationshipTransform';

const DIG_SIG_ORIGIN_SUFFIX = '/digital-signature/origin';
const DIG_SIG_SUFFIX = '/digital-signature/signature';

const MAX_SIG_PARTS = 32;
const MAX_REFS = 256;

export interface OpcSignatureReferenceSummary {
  readonly uri: string;
  readonly digestMethod?: string;
}

export interface OpcRelationshipsTransformTarget {
  readonly relationshipIds?: readonly string[];
  readonly relationshipTypes?: readonly string[];
}

export interface OpcDigitalSignaturePartSummary {
  readonly partPath: string;
  readonly signatureId?: string;
  readonly signedInfoReferences: readonly OpcSignatureReferenceSummary[];
  readonly hasX509Certificate: boolean;
  readonly signatureTime?: string;
  readonly relationshipsTransformTargets?: readonly OpcRelationshipsTransformTarget[];
}

export interface OpcDigitalSignatureSummary {
  readonly originPart?: string;
  readonly signatures: readonly OpcDigitalSignaturePartSummary[];
}

function localText(el: XmlElement | undefined): string | undefined {
  if (el === undefined) return undefined;
  const parts: string[] = [];
  for (const ch of el.children) {
    if (ch.type === 'text') {
      const t = ch.text.trim();
      if (t !== '') parts.push(t);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

function collectSignaturePart(archive: Archive, partPath: string): OpcDigitalSignaturePartSummary | undefined {
  if (!hasPart(archive, partPath)) return undefined;
  const xml = getPartText(archive, partPath).slice(0, 512 * 1024);
  let root: XmlElement;
  try {
    root = parseXml(xml, partPath);
  } catch {
    return undefined;
  }
  const sig =
    root.localName === 'Signature'
      ? root
      : findDescendant(root, DS_NS, 'Signature') ?? findDescendant(root, null, 'Signature');
  if (sig === undefined) return undefined;

  const signatureId = getAttr(sig, null, 'Id');
  const signedInfo =
    findDescendant(sig, DS_NS, 'SignedInfo') ?? findDescendant(sig, undefined, 'SignedInfo');
  const refs: OpcSignatureReferenceSummary[] = [];
  if (signedInfo !== undefined) {
    for (const refEl of childElements(signedInfo, undefined, 'Reference')) {
      if (refs.length >= MAX_REFS) break;
      const uri = getAttr(refEl, null, 'URI') ?? '';
      const digestMethod = findDescendant(refEl, DS_NS, 'DigestMethod');
      const algo =
        digestMethod !== undefined ? getAttr(digestMethod, null, 'Algorithm') : undefined;
      refs.push({ uri, ...(algo !== undefined ? { digestMethod: algo } : {}) });
    }
  }

  const keyInfo = findDescendant(sig, DS_NS, 'KeyInfo');
  const hasX509Certificate =
    keyInfo !== undefined &&
    childElements(keyInfo, DS_NS, 'X509Data').some((xd) => findDescendant(xd, DS_NS, 'X509Certificate') !== undefined);

  let signatureTime: string | undefined;
  for (const obj of childElements(sig, DS_NS, 'Object')) {
    const sigTime = findDescendant(obj, MDSSI_NS, 'SignatureTime');
    const value = sigTime !== undefined ? findDescendant(sigTime, MDSSI_NS, 'Value') : undefined;
    const v = value !== undefined ? localText(value) : undefined;
    if (v !== undefined) signatureTime = v;
  }

  let relationshipsTransformTargets: readonly OpcRelationshipsTransformTarget[] | undefined;
  for (const obj of childElements(sig, DS_NS, 'Object')) {
    if (getAttr(obj, null, 'Id') !== 'idPackageObject') continue;
    const manifest = findDescendant(obj, DS_NS, 'Manifest');
    if (manifest === undefined) continue;
    const relIds: string[] = [];
    const relTypes: string[] = [];
    for (const ref of childElements(manifest, DS_NS, 'Reference')) {
      const transforms = findDescendant(ref, DS_NS, 'Transforms');
      if (transforms === undefined) continue;
      for (const tr of childElements(transforms, DS_NS, 'Transform')) {
        const alg = getAttr(tr, null, 'Algorithm') ?? '';
        if (!alg.includes('RelationshipTransform')) continue;
        for (const rr of childElements(tr, undefined, 'RelationshipReference')) {
          const sid = getAttr(rr, null, 'SourceId');
          if (sid !== undefined) relIds.push(sid);
        }
        for (const rg of childElements(tr, undefined, 'RelationshipsGroupReference')) {
          const st = getAttr(rg, null, 'SourceType');
          if (st !== undefined) relTypes.push(st);
        }
      }
    }
    if (relIds.length > 0 || relTypes.length > 0) {
      relationshipsTransformTargets = [
        {
          ...(relIds.length > 0 ? { relationshipIds: relIds } : {}),
          ...(relTypes.length > 0 ? { relationshipTypes: relTypes } : {}),
        },
      ];
    }
  }

  return {
    partPath,
    ...(signatureId !== undefined ? { signatureId } : {}),
    signedInfoReferences: refs,
    hasX509Certificate,
    ...(signatureTime !== undefined ? { signatureTime } : {}),
    ...(relationshipsTransformTargets !== undefined ? { relationshipsTransformTargets } : {}),
  };
}

/** Locate OPC signature parts via the package origin relationship and summarize markup (no crypto). */
export function parseOpcDigitalSignatures(archive: Archive): OpcDigitalSignatureSummary {
  const rootRels = readRelationships(archive, '');
  const originRel = rootRels.all.find((r) => r.type.endsWith(DIG_SIG_ORIGIN_SUFFIX));
  const originPart = originRel?.partPath ?? (originRel !== undefined ? originRel.target.replace(/^\//, '') : undefined);
  const signatures: OpcDigitalSignaturePartSummary[] = [];

  if (originPart !== undefined && hasPart(archive, originPart)) {
    const originRels = readRelationships(archive, originPart);
    for (const rel of originRels.all) {
      if (signatures.length >= MAX_SIG_PARTS) break;
      if (!rel.type.endsWith(DIG_SIG_SUFFIX)) continue;
      const path = rel.partPath ?? rel.target.replace(/^\//, '');
      const summary = collectSignaturePart(archive, path);
      if (summary !== undefined) signatures.push(summary);
    }
  }

  return {
    ...(originPart !== undefined ? { originPart } : {}),
    signatures,
  };
}

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * ECMA-376 Relationships transform: filter by Id/Type references, sort by Id, default TargetMode to Internal.
 * Returns normalized Relationships XML (pre-c14n).
 */
export function validateOpcRelationshipsTransform(
  relsXml: string,
  sourceIds: readonly string[],
  sourceTypes: readonly string[],
): string {
  const root = parseXml(relsXml.slice(0, 256 * 1024), 'Relationships');
  const idSet = new Set(sourceIds);
  const typeLower = sourceTypes.map((t) => t.toLowerCase());
  const kept: { id: string; type: string; target: string; targetMode: string }[] = [];

  for (const el of childElements(root, REL_NS, 'Relationship')) {
    const id = getAttr(el, null, 'Id');
    const type = getAttr(el, null, 'Type');
    const target = getAttr(el, null, 'Target');
    if (id === undefined || type === undefined || target === undefined) continue;
    const typeMatch = typeLower.some((t) => type.toLowerCase() === t);
    if (!idSet.has(id) && !typeMatch) continue;
    const tm = getAttr(el, null, 'TargetMode') ?? 'Internal';
    kept.push({ id, type, target, targetMode: tm === '' ? 'Internal' : tm });
  }

  kept.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let body = '';
  for (const r of kept) {
    const tmAttr = r.targetMode === 'Internal' ? ' TargetMode="Internal"' : ` TargetMode="${escapeXmlAttr(r.targetMode)}"`;
    body += `<Relationship Id="${escapeXmlAttr(r.id)}" Type="${escapeXmlAttr(r.type)}" Target="${escapeXmlAttr(r.target)}"${tmAttr}/>`;
  }
  return `<Relationships xmlns="${REL_NS}">${body}</Relationships>`;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0;
}

const ALG_NAMES: Readonly<Record<number, string>> = {
  0x00006801: 'RC4',
  0x0000660e: 'AES-128',
  0x0000660f: 'AES-192',
  0x00006610: 'AES-256',
};

const HASH_NAMES: Readonly<Record<number, string>> = {
  0x00008004: 'SHA-1',
};

export interface OffcryptoEncryptionInspection {
  readonly scheme: 'agile' | 'standard' | 'unsupported';
  readonly versionMajor: number;
  readonly versionMinor: number;
  readonly cipherAlgorithm?: string;
  readonly hashAlgorithm?: string;
  readonly keyBits?: number;
  readonly spinCount?: number;
}

/** Parse an MS-OFFCRYPTO `EncryptionInfo` stream header (Agile XML or Standard binary layout). */
export function inspectOffcryptoEncryptionInfo(bytes: Uint8Array): OffcryptoEncryptionInspection {
  if (bytes.length < 8) {
    return { scheme: 'unsupported', versionMajor: 0, versionMinor: 0 };
  }
  const versionMajor = readU16LE(bytes, 0);
  const versionMinor = readU16LE(bytes, 2);

  if (versionMajor === 4 && versionMinor === 4) {
    const reserved = bytes.length >= 8 ? readU32LE(bytes, 4) : 0;
    if (reserved !== 0x40) {
      return { scheme: 'unsupported', versionMajor, versionMinor };
    }
    const xml = new TextDecoder('utf-8').decode(bytes.subarray(8, Math.min(bytes.length, 64 * 1024)));
    const spin = /<[^:]*:?spinCount="(\d+)"/i.exec(xml) ?? /\bspinCount="(\d+)"/i.exec(xml);
    const keyBits = /<[^:]*:?keyBits="(\d+)"/i.exec(xml) ?? /\bkeyBits="(\d+)"/i.exec(xml);
    const cipher =
      /<[^:]*:?cipherAlgorithm="([^"]+)"/i.exec(xml)?.[1] ?? /\bcipherAlgorithm="([^"]+)"/i.exec(xml)?.[1];
    const hash =
      /<[^:]*:?hashAlgorithm="([^"]+)"/i.exec(xml)?.[1] ?? /\bhashAlgorithm="([^"]+)"/i.exec(xml)?.[1];
    return {
      scheme: 'agile',
      versionMajor,
      versionMinor,
      ...(cipher !== undefined ? { cipherAlgorithm: cipher } : {}),
      ...(hash !== undefined ? { hashAlgorithm: hash } : {}),
      ...(keyBits !== null && keyBits[1] !== undefined ? { keyBits: Number(keyBits[1]) } : {}),
      ...(spin !== null && spin[1] !== undefined ? { spinCount: Number(spin[1]) } : {}),
    };
  }

  if (
    (versionMajor === 2 || versionMajor === 3 || versionMajor === 4) &&
    versionMinor === 2 &&
    bytes.length >= 44
  ) {
    const flags = readU32LE(bytes, 4);
    const algId = readU32LE(bytes, 12) | 0;
    const algIdHash = readU32LE(bytes, 16) | 0;
    const keyBits = readU32LE(bytes, 20);
    void flags;
    const cipherAlgorithm = ALG_NAMES[algId] ?? (algId !== 0 ? `0x${(algId >>> 0).toString(16)}` : undefined);
    const hashAlgorithm = HASH_NAMES[algIdHash] ?? (algIdHash !== 0 ? `0x${(algIdHash >>> 0).toString(16)}` : undefined);
    return {
      scheme: 'standard',
      versionMajor,
      versionMinor,
      ...(cipherAlgorithm !== undefined ? { cipherAlgorithm } : {}),
      ...(hashAlgorithm !== undefined ? { hashAlgorithm } : {}),
      ...(keyBits > 0 ? { keyBits } : {}),
      spinCount: 50000,
    };
  }

  return { scheme: 'unsupported', versionMajor, versionMinor };
}

export interface MsipSensitivityLabel {
  readonly guid: string;
  readonly enabled?: string;
  readonly name?: string;
  readonly siteId?: string;
  readonly setDate?: string;
  readonly method?: string;
}

const MSIP_LABEL_RE = /^MSIP_Label_(\{[0-9a-fA-F-]+\})_(Enabled|Name|SiteId|SetDate|Method)$/;

/** Extract Microsoft Information Protection labels from `MSIP_Label_<guid>_*` custom properties. */
export function parseMsipSensitivityLabels(customProps: Readonly<Record<string, string>>): readonly MsipSensitivityLabel[] {
  const byGuid = new Map<string, MsipSensitivityLabel>();
  for (const [key, value] of Object.entries(customProps)) {
    const m = MSIP_LABEL_RE.exec(key);
    if (m === null) continue;
    const guid = m[1] as string;
    const field = m[2] as 'Enabled' | 'Name' | 'SiteId' | 'SetDate' | 'Method';
    const cur = byGuid.get(guid) ?? { guid };
    const next = { ...cur, [field.charAt(0).toLowerCase() + field.slice(1)]: value } as MsipSensitivityLabel;
    byGuid.set(guid, next);
  }
  return [...byGuid.values()];
}