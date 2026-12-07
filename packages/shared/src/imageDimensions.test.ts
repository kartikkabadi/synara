import { describe, expect, it } from "vitest";

import { pngDimensions } from "./imageDimensions";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = [0x49, 0x48, 0x44, 0x52];

function pngHeader(
  width: number,
  height: number,
  options: { signature?: readonly number[]; ihdr?: readonly number[] } = {},
): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set(options.signature ?? PNG_SIGNATURE);
  bytes.set(options.ihdr ?? IHDR, 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe("pngDimensions", () => {
  it("reads width and height from a complete IHDR header", () => {
    expect(pngDimensions(pngHeader(640, 480))).toEqual({ width: 640, height: 480 });
  });

  it("rejects a signature truncated after the four-byte magic", () => {
    const bytes = pngHeader(640, 480, { signature: [0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0] });
    expect(pngDimensions(bytes)).toBeNull();
  });

  it("rejects a PNG whose IHDR chunk type is missing", () => {
    const bytes = pngHeader(640, 480, { ihdr: [0x49, 0x44, 0x41, 0x54] });
    expect(pngDimensions(bytes)).toBeNull();
  });

  it("rejects a header shorter than the dimension fields", () => {
    expect(pngDimensions(pngHeader(640, 480).subarray(0, 23))).toBeNull();
  });

  it("keeps the composer's magic-only read explicit", () => {
    const bytes = pngHeader(640, 480, {
      signature: [0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0],
      ihdr: [0, 0, 0, 0],
    });
    expect(pngDimensions(bytes, "magic")).toEqual({ width: 640, height: 480 });
    expect(pngDimensions(bytes, "ihdr")).toBeNull();
  });
});
