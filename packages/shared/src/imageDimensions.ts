// FILE: imageDimensions.ts
// Purpose: Read PNG and JPEG pixel dimensions from encoded bytes without decoding pixels.
// Layer: Shared utility
// Exports: ImageDimensions, PngHeaderValidation, validDimensions, pngDimensions, jpegDimensions

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/** `\x89PNG\r\n\x1a\n`, the eight bytes every conformant file opens with. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
/** "IHDR", the first chunk's type, at a fixed offset in every conformant file. */
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52] as const;
const PNG_MAGIC_LENGTH = 4;

/**
 * How much of the PNG header is validated before its dimensions are trusted.
 * `"ihdr"` requires the complete signature and the IHDR chunk type; `"magic"`
 * accepts the four-byte magic alone, which is what the composer historically read.
 */
export type PngHeaderValidation = "magic" | "ihdr";

const JPEG_START_OF_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** Positive, finite pixel dimensions, or `null` when the header values are unusable. */
export function validDimensions(width: number, height: number): ImageDimensions | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

export function pngDimensions(
  bytes: Uint8Array,
  validation: PngHeaderValidation = "ihdr",
): ImageDimensions | null {
  if (bytes.length < 24) return null;
  const signatureLength = validation === "ihdr" ? PNG_SIGNATURE.length : PNG_MAGIC_LENGTH;
  for (let index = 0; index < signatureLength; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return null;
  }
  if (validation === "ihdr" && !PNG_IHDR.every((byte, index) => bytes[12 + index] === byte)) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return validDimensions(view.getUint32(16, false), view.getUint32(20, false));
}

export function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
    if (JPEG_START_OF_FRAME_MARKERS.has(marker) && segmentLength >= 7) {
      return validDimensions(view.getUint16(offset + 5, false), view.getUint16(offset + 3, false));
    }
    offset += segmentLength;
  }
  return null;
}
