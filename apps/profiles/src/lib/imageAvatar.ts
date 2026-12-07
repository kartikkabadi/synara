// The avatar as next/og can draw it. Its renderer decodes PNG and JPEG only, while
// uploaded avatars are WebP; handing it one draws nothing at all. So the image routes
// embed a PNG/JPEG avatar as a data URL and fall back to the initials otherwise.

import { jpegDimensions, pngDimensions } from "@synara/shared/imageDimensions";

const DRAWABLE_TYPES = new Set(["image/png", "image/jpeg"]);
/** Well above a real avatar (the API caps uploads at 300KB); bounds a hostile response. */
const MAX_AVATAR_BYTES = 2_000_000;
const MAX_AVATAR_EDGE = 2_048;
const MAX_AVATAR_PIXELS = 4_000_000;
const AVATAR_TIMEOUT_MS = 5_000;

export function isDrawableAvatarType(contentType: string | null): boolean {
  return DRAWABLE_TYPES.has((contentType ?? "").split(";")[0]!.trim().toLowerCase());
}

function hasSafeDimensions(dimensions: { width: number; height: number } | null): boolean {
  if (!dimensions) return false;
  const { width, height } = dimensions;
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_AVATAR_EDGE &&
    height <= MAX_AVATAR_EDGE &&
    width * height <= MAX_AVATAR_PIXELS
  );
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body that cannot be cancelled is already unusable.
  }
}

/** Reads at most MAX_AVATAR_BYTES, so a hostile body is never buffered whole. */
async function readBounded(body: ReadableStream<Uint8Array> | null): Promise<Buffer | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_AVATAR_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** A data URL next/og can draw, or null to draw the initials instead. */
export async function drawableAvatar(url: string | null | undefined): Promise<string | null> {
  if (!url) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS) });
    const type = response.headers.get("content-type");
    if (!response.ok || !isDrawableAvatarType(type)) {
      await discardBody(response);
      return null;
    }
    const normalizedType = type!.split(";")[0]!.trim().toLowerCase();
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_AVATAR_BYTES) {
      await discardBody(response);
      return null;
    }
    const bytes = await readBounded(response.body);
    if (!bytes || bytes.byteLength === 0) return null;
    const dimensions =
      normalizedType === "image/png" ? pngDimensions(bytes, "ihdr") : jpegDimensions(bytes);
    if (!hasSafeDimensions(dimensions)) return null;
    return `data:${normalizedType};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}
