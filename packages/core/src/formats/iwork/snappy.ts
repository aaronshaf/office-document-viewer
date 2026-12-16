import { DocumentParseError } from '../../errors.js';

/** Default decompression output cap for Snappy blocks and IWA streams (64 MiB). */
export const DEFAULT_SNAPPY_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Decodes a single raw Snappy-compressed block (without stream framing or CRC).
 * Enforces strict bounds checks and rejects blocks whose declared or emitted size
 * exceeds `maxOutputBytes`.
 */
export function decodeSnappyBlock(
  input: Uint8Array,
  maxOutputBytes: number = DEFAULT_SNAPPY_MAX_OUTPUT_BYTES,
): Uint8Array {
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 0) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', `Invalid Snappy maxOutputBytes limit: ${maxOutputBytes}`);
  }

  let pos = 0;
  let uncompressedLength = 0;
  let shift = 0;
  let terminated = false;

  while (pos < input.length) {
    const byte = input[pos++]!;
    if (shift >= 32) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', 'Snappy uncompressed length varint overflow');
    }
    const low = byte & 0x7f;
    // Check 32-bit unsigned bound on the 5th varint byte (shift === 28).
    if (shift === 28 && low > 0x0f) {
      throw new DocumentParseError('CORRUPT_ARCHIVE', 'Snappy uncompressed length exceeds 32-bit range');
    }
    uncompressedLength = (uncompressedLength | (low << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      terminated = true;
      break;
    }
    shift += 7;
  }

  if (!terminated) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy uncompressed length varint');
  }
  if (uncompressedLength > maxOutputBytes) {
    throw new DocumentParseError(
      'ZIP_LIMIT_EXCEEDED',
      `Snappy block declared size (${uncompressedLength} bytes) exceeds limit (${maxOutputBytes} bytes)`,
    );
  }

  const output = new Uint8Array(uncompressedLength);
  let outPos = 0;

  while (pos < input.length) {
    const tag = input[pos++]!;
    const tagType = tag & 0x03;

    if (tagType === 0) {
      let literalLength = (tag >>> 2) + 1;
      if (literalLength > 60) {
        const extraBytes = literalLength - 60;
        if (pos + extraBytes > input.length) {
          throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy literal length');
        }
        let extra = 0;
        for (let i = 0; i < extraBytes; i++) {
          extra += input[pos++]! * 2 ** (i * 8);
        }
        literalLength = extra + 1;
      }
      if (pos + literalLength > input.length) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy literal payload');
      }
      if (outPos + literalLength > uncompressedLength) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', 'Snappy literal exceeds declared uncompressed length');
      }
      output.set(input.subarray(pos, pos + literalLength), outPos);
      pos += literalLength;
      outPos += literalLength;
    } else {
      let copyLength: number;
      let offset: number;

      if (tagType === 1) {
        if (pos >= input.length) {
          throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy 1-byte copy offset');
        }
        copyLength = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | input[pos++]!;
      } else if (tagType === 2) {
        if (pos + 2 > input.length) {
          throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy 2-byte copy offset');
        }
        copyLength = (tag >>> 2) + 1;
        offset = input[pos]! | (input[pos + 1]! << 8);
        pos += 2;
      } else {
        if (pos + 4 > input.length) {
          throw new DocumentParseError('CORRUPT_ARCHIVE', 'Truncated Snappy 4-byte copy offset');
        }
        copyLength = (tag >>> 2) + 1;
        offset =
          (input[pos]! | (input[pos + 1]! << 8) | (input[pos + 2]! << 16) | (input[pos + 3]! << 24)) >>> 0;
        pos += 4;
      }

      if (offset <= 0 || offset > outPos) {
        throw new DocumentParseError(
          'CORRUPT_ARCHIVE',
          `Invalid Snappy back-reference offset ${offset} at output position ${outPos}`,
        );
      }
      if (outPos + copyLength > uncompressedLength) {
        throw new DocumentParseError('CORRUPT_ARCHIVE', 'Snappy copy exceeds declared uncompressed length');
      }

      if (offset >= copyLength) {
        output.copyWithin(outPos, outPos - offset, outPos - offset + copyLength);
        outPos += copyLength;
      } else {
        // Overlapping RLE copy: repeat the last `offset` bytes sequentially.
        for (let i = 0; i < copyLength; i++) {
          output[outPos] = output[outPos - offset]!;
          outPos++;
        }
      }
    }
  }

  if (outPos !== uncompressedLength) {
    throw new DocumentParseError(
      'CORRUPT_ARCHIVE',
      `Snappy output length mismatch: decoded ${outPos} bytes, expected ${uncompressedLength}`,
    );
  }

  return output;
}

function isAllZero(bytes: Uint8Array, start: number): boolean {
  for (let i = start; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/**
 * Decodes an Apple iWork `.iwa` stream composed of 4-byte framed chunks:
 * `[type, len_lo, len_mid, len_hi]` (type `0x00` = raw Snappy block, `0x01` = uncompressed).
 * Tolerates trailing zero padding and rejects malformed chunk headers or unexpected chunk types.
 */
export function decodeIwaStream(
  bytes: Uint8Array,
  maxOutputBytes: number = DEFAULT_SNAPPY_MAX_OUTPUT_BYTES,
): Uint8Array {
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 0) {
    throw new DocumentParseError('CORRUPT_ARCHIVE', `Invalid IWA maxOutputBytes limit: ${maxOutputBytes}`);
  }
  if (bytes.length === 0) return new Uint8Array(0);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let pos = 0;

  while (pos < bytes.length) {
    if (pos + 4 > bytes.length) {
      if (isAllZero(bytes, pos)) break;
      throw new DocumentParseError('CORRUPT_ARCHIVE', `Truncated IWA chunk header at offset ${pos}`);
    }

    const chunkType = bytes[pos]!;
    const chunkLength = bytes[pos + 1]! | (bytes[pos + 2]! << 8) | (bytes[pos + 3]! << 16);

    if (chunkType === 0x00 && chunkLength === 0 && isAllZero(bytes, pos)) {
      break;
    }

    pos += 4;
    if (pos + chunkLength > bytes.length) {
      throw new DocumentParseError(
        'CORRUPT_ARCHIVE',
        `IWA chunk at offset ${pos - 4} declares length ${chunkLength}, exceeding remaining ${bytes.length - pos} bytes`,
      );
    }

    const payload = bytes.subarray(pos, pos + chunkLength);
    pos += chunkLength;

    let decoded: Uint8Array;
    if (chunkType === 0x00) {
      decoded = decodeSnappyBlock(payload, maxOutputBytes - totalBytes);
    } else if (chunkType === 0x01) {
      if (chunkLength > maxOutputBytes - totalBytes) {
        throw new DocumentParseError(
          'ZIP_LIMIT_EXCEEDED',
          `Uncompressed IWA chunk (${chunkLength} bytes) exceeds remaining limit (${maxOutputBytes - totalBytes} bytes)`,
        );
      }
      decoded = payload;
    } else {
      throw new DocumentParseError(
        'CORRUPT_ARCHIVE',
        `Unsupported IWA chunk type 0x${chunkType.toString(16).padStart(2, '0')} at offset ${pos - chunkLength - 4}`,
      );
    }

    totalBytes += decoded.length;
    chunks.push(decoded);
  }

  if (chunks.length === 1) return new Uint8Array(chunks[0]!);
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
