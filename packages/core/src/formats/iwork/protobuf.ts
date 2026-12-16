import { DocumentParseError } from '../../errors.js';

export type ProtoWireType = 0 | 1 | 2 | 5;

export interface ProtoField {
  readonly fieldNumber: number;
  readonly wireType: ProtoWireType;
  readonly varint?: bigint;
  readonly fixed32?: number;
  readonly fixed64?: bigint;
  readonly bytes?: Uint8Array;
}

export interface IwaMessage {
  readonly type: number;
  readonly versions: readonly number[];
  readonly bytes: Uint8Array;
  readonly fields: readonly ProtoField[];
}

export interface IwaArchiveObject {
  readonly identifier: number;
  readonly messages: readonly IwaMessage[];
}

const utf8Decoder = new TextDecoder('utf-8');
const scratchBuffer = new ArrayBuffer(8);
const scratchView = new DataView(scratchBuffer);

/** Reads a base-128 unsigned varint (up to 64 bits) starting at `offset`. */
export function readVarint(
  bytes: Uint8Array,
  offset: number = 0,
): { readonly value: bigint; readonly nextOffset: number } {
  let value = 0n;
  let shift = 0n;
  let pos = offset;

  while (pos < bytes.length) {
    const byte = bytes[pos++]!;
    if (shift >= 63n && byte > 0x01) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', `Protobuf varint overflow at offset ${offset}`);
    }
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 63n) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', `Protobuf varint exceeds 10 bytes at offset ${offset}`);
    }
  }

  throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated protobuf varint at offset ${offset}`);
}

/** Reads a signed 32-bit varint (`int32` two's-complement) starting at `offset`. */
export function readSignedVarint32(
  bytes: Uint8Array,
  offset: number = 0,
): { readonly value: number; readonly nextOffset: number } {
  const { value, nextOffset } = readVarint(bytes, offset);
  return { value: Number(BigInt.asIntN(32, value)), nextOffset };
}

/** Decodes a ZigZag-encoded 32-bit signed integer (`sint32`). */
export function decodeZigZag32(raw: bigint | number): number {
  const n = typeof raw === 'bigint' ? Number(BigInt.asUintN(32, raw)) : raw >>> 0;
  return (n >>> 1) ^ -(n & 1);
}

/** Reads a 32-bit IEEE-754 little-endian float from `bytes` at `offset`. */
export function readFloat32(bytes: Uint8Array, offset: number = 0): number {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated fixed32 float at offset ${offset}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
  return view.getFloat32(0, true);
}

/** Reads a 64-bit IEEE-754 little-endian double from `bytes` at `offset`. */
export function readFloat64(bytes: Uint8Array, offset: number = 0): number {
  if (offset < 0 || offset + 8 > bytes.length) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated fixed64 double at offset ${offset}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getFloat64(0, true);
}

/**
 * Decodes a Protobuf wire buffer into an ordered list of `ProtoField` entries.
 * Handles wire types 0, 1, 2, 5 and fails cleanly on deprecated groups (3/4) or truncated payloads.
 */
export function decodeProtoFields(bytes: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;

  while (pos < bytes.length) {
    const tagRes = readVarint(bytes, pos);
    pos = tagRes.nextOffset;
    const tag = tagRes.value;
    const wireTypeNum = Number(tag & 0x07n);
    const fieldNumberBig = tag >> 3n;

    if (fieldNumberBig <= 0n || fieldNumberBig > 0x1fff_ffffn) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', `Invalid protobuf field number ${fieldNumberBig}`);
    }
    const fieldNumber = Number(fieldNumberBig);

    if (wireTypeNum === 0) {
      const valRes = readVarint(bytes, pos);
      pos = valRes.nextOffset;
      fields.push({ fieldNumber, wireType: 0, varint: valRes.value });
    } else if (wireTypeNum === 1) {
      if (pos + 8 > bytes.length) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated protobuf fixed64 at field ${fieldNumber}`);
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
      const fixed64 = view.getBigUint64(0, true);
      pos += 8;
      fields.push({ fieldNumber, wireType: 1, fixed64 });
    } else if (wireTypeNum === 2) {
      const lenRes = readVarint(bytes, pos);
      pos = lenRes.nextOffset;
      if (lenRes.value > BigInt(bytes.length - pos)) {
        throw new DocumentParseError(
          'CORRUPT_ARCHIVE',
          `Truncated length-delimited field ${fieldNumber}: needs ${lenRes.value} bytes, have ${bytes.length - pos}`,
        );
      }
      const len = Number(lenRes.value);
      const slice = bytes.subarray(pos, pos + len);
      pos += len;
      fields.push({ fieldNumber, wireType: 2, bytes: slice });
    } else if (wireTypeNum === 5) {
      if (pos + 4 > bytes.length) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated protobuf fixed32 at field ${fieldNumber}`);
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 4);
      const fixed32 = view.getUint32(0, true);
      pos += 4;
      fields.push({ fieldNumber, wireType: 5, fixed32 });
    } else {
      throw new DocumentParseError(
        'CORRUPT_ARCHIVE',
        `Unsupported protobuf wire type ${wireTypeNum} at field ${fieldNumber}`,
      );
    }
  }

  return fields;
}

/** Returns the last `ProtoField` matching `fieldNumber` (protobuf last-wins semantics). */
export function getField(fields: readonly ProtoField[], fieldNumber: number): ProtoField | undefined {
  for (let i = fields.length - 1; i >= 0; i--) {
    if (fields[i]!.fieldNumber === fieldNumber) return fields[i]!;
  }
  return undefined;
}

/** Returns all `ProtoField` entries matching `fieldNumber` in wire order. */
export function getFields(fields: readonly ProtoField[], fieldNumber: number): ProtoField[] {
  const result: ProtoField[] = [];
  for (const field of fields) {
    if (field.fieldNumber === fieldNumber) result.push(field);
  }
  return result;
}

/** Reads a UTF-8 string from a length-delimited field. */
export function getString(fields: readonly ProtoField[], fieldNumber: number): string | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 2 || field.bytes === undefined) return undefined;
  return utf8Decoder.decode(field.bytes);
}

/** Reads raw bytes from a length-delimited field. */
export function getBytes(fields: readonly ProtoField[], fieldNumber: number): Uint8Array | undefined {
  const field = getField(fields, fieldNumber);
  return field?.wireType === 2 ? field.bytes : undefined;
}

/** Reads an unsigned varint integer field as a JS `number`. */
export function getUint(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 0 || field.varint === undefined) return undefined;
  return Number(field.varint);
}

/** Reads a signed two's-complement varint integer field (`int32`/`int64`) as a JS `number`. */
export function getInt(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 0 || field.varint === undefined) return undefined;
  return Number(BigInt.asIntN(64, field.varint));
}

/** Reads a boolean varint field. */
export function getBool(fields: readonly ProtoField[], fieldNumber: number): boolean | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 0 || field.varint === undefined) return undefined;
  return field.varint !== 0n;
}

/** Reads a 32-bit IEEE-754 float field (`wireType === 5`). */
export function getFloat(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 5 || field.fixed32 === undefined) return undefined;
  scratchView.setUint32(0, field.fixed32, true);
  return scratchView.getFloat32(0, true);
}

/** Reads a 64-bit IEEE-754 double field (`wireType === 1`). */
export function getDouble(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const field = getField(fields, fieldNumber);
  if (field?.wireType !== 1 || field.fixed64 === undefined) return undefined;
  scratchView.setBigUint64(0, field.fixed64, true);
  return scratchView.getFloat64(0, true);
}

/** Decodes a `TSP.Reference { identifier = 1 }` payload into its archive object ID. */
export function decodeRefId(bytes: Uint8Array): number | undefined {
  return getUint(decodeProtoFields(bytes), 1);
}

/** Reads a `TSP.Reference { identifier = 1 }` submessage field into its archive object ID. */
export function getRefId(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  const bytes = getBytes(fields, fieldNumber);
  if (bytes === undefined) return undefined;
  return decodeRefId(bytes);
}

/** Decodes a nested protobuf submessage field, returning `undefined` when absent. */
export function getMessageFields(fields: readonly ProtoField[], fieldNumber: number): ProtoField[] | undefined {
  const bytes = getBytes(fields, fieldNumber);
  if (bytes === undefined) return undefined;
  return decodeProtoFields(bytes);
}

/**
 * Parses a decompressed `.iwa` byte stream containing repeating frames of
 * `[varint archiveInfoLength][TSP.ArchiveInfo][MessageInfo payloads...]`.
 */
export function parseIwaArchives(uncompressedBytes: Uint8Array): IwaArchiveObject[] {
  const objects: IwaArchiveObject[] = [];
  let pos = 0;

  while (pos < uncompressedBytes.length) {
    const infoLenRes = readVarint(uncompressedBytes, pos);
    pos = infoLenRes.nextOffset;
    if (infoLenRes.value > BigInt(uncompressedBytes.length - pos)) {
      throw new DocumentParseError(
        'CORRUPT_ARCHIVE',
        `Truncated ArchiveInfo at offset ${pos}: needs ${infoLenRes.value} bytes`,
      );
    }
    const infoLen = Number(infoLenRes.value);
    const infoBytes = uncompressedBytes.subarray(pos, pos + infoLen);
    pos += infoLen;

    const infoFields = decodeProtoFields(infoBytes);
    const identifier = getUint(infoFields, 1);
    if (identifier === undefined) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', 'ArchiveInfo missing identifier (field 1)');
    }

    const messageInfoFields = getFields(infoFields, 2);
    const messages: IwaMessage[] = [];

    for (const miField of messageInfoFields) {
      if (miField.wireType !== 2 || miField.bytes === undefined) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', 'Invalid ArchiveInfo.message_infos wire type');
      }
      const mf = decodeProtoFields(miField.bytes);
      const type = getUint(mf, 1) ?? 0;
      const versions: number[] = [];
      for (const vf of getFields(mf, 2)) {
        if (vf.varint !== undefined) versions.push(Number(vf.varint));
      }
      const length = getUint(mf, 3) ?? 0;
      if (length < 0 || pos + length > uncompressedBytes.length) {
        throw new DocumentParseError(
          'CORRUPT_ARCHIVE',
          `Truncated IWA message payload for archive ${identifier} (type ${type}): needs ${length} bytes, have ${uncompressedBytes.length - pos}`,
        );
      }
      const msgBytes = uncompressedBytes.subarray(pos, pos + length);
      pos += length;
      messages.push({
        type,
        versions,
        bytes: msgBytes,
        fields: decodeProtoFields(msgBytes),
      });
    }

    objects.push({ identifier, messages });
  }

  return objects;
}
