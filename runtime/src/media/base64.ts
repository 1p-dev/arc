export function estimateBase64DecodedBytes(base64: string): number {
  // Avoid `trim()`/`replace()` here: they allocate a second (potentially huge) string.
  // We only need a conservative decoded-size estimate to enforce budgets before Buffer.from(..., "base64").
  let effectiveLen = 0;
  for (let i = 0; i < base64.length; i += 1) {
    const code = base64.charCodeAt(i);
    // Treat ASCII control + space as whitespace; base64 decoders commonly ignore these.
    if (code <= 0x20) {
      continue;
    }
    effectiveLen += 1;
  }

  if (effectiveLen === 0) {
    return 0;
  }

  let padding = 0;
  // Find last non-whitespace char(s) to detect '=' padding without allocating/copying.
  let end = base64.length - 1;
  while (end >= 0 && base64.charCodeAt(end) <= 0x20) {
    end -= 1;
  }
  if (end >= 0 && base64[end] === "=") {
    padding = 1;
    end -= 1;
    while (end >= 0 && base64.charCodeAt(end) <= 0x20) {
      end -= 1;
    }
    if (end >= 0 && base64[end] === "=") {
      padding = 2;
    }
  }

  const estimated = Math.floor((effectiveLen * 3) / 4) - padding;
  return Math.max(0, estimated);
}

const PIECE_CHARS = 64 * 1024;

/**
 * Does `piece` match every part of `text`? For one kind of character over the data of a whole file. A process that has
 * compiled much code runs new patterns unoptimized, and then `[...]+` over about 4 million characters ends in "Maximum
 * call stack size exceeded": one picture of 3.1 MB in a chat made every turn there fail.
 */
export function everyPieceMatches(text: string, piece: RegExp): boolean {
  for (let start = 0; start < text.length; start += PIECE_CHARS) {
    if (!piece.test(text.slice(start, start + PIECE_CHARS))) {
      return false;
    }
  }
  return text.length > 0;
}

/** Base64 characters only, with at most two "=" at the end. Says nothing about the length. */
export function hasBase64CharsOnly(text: string): boolean {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return everyPieceMatches(padding > 0 ? text.slice(0, -padding) : text, /^[A-Za-z0-9+/]+$/);
}

/**
 * Normalize and validate a base64 string.
 * Returns canonical base64 (no whitespace) or undefined when invalid.
 */
export function canonicalizeBase64(base64: string): string | undefined {
  const cleaned = base64.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !hasBase64CharsOnly(cleaned)) {
    return undefined;
  }
  return cleaned;
}
