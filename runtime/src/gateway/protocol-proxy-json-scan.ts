/**
 * Lightweight, zero-allocation RFC 8259 JSON object scanner for strict protocol-proxy pass-through.
 *
 * A strict Anthropic `/v1/messages` request from Claude Code can be 1–4 MB (conversation history +
 * tool schemas), yet on unmodified pass-through the gateway only needs a handful of small top-level
 * fields (`model`, `stream`, harness conversation id fields, and `system[0]` for OAuth preamble
 * checks). Scanning the JSON object directly validates the whole document and extracts only those
 * fields without materializing the entire message/tool tree on the V8 heap.
 */

export type TopLevelJsonScanOptions = {
  /** Top-level keys whose full JSON values should be parsed (when within `maxExtractChars`). */
  keys: ReadonlySet<string>;
  /**
   * Top-level keys that only need a lightweight preview:
   * - array: `[firstElement]` (or `[]` if empty; `[null]` if element 0 exceeds `maxExtractChars`)
   * - string: `""` (preserves `typeof === "string"` without copying a large string)
   * - null: `null`
   * - object/number/boolean: `{}` (preserves non-null, non-string, non-array shape)
   */
  firstArrayItemKeys?: ReadonlySet<string>;
  /** Maximum character length of a single extracted value before setting `needsFullParse = true`. */
  maxExtractChars?: number;
};

export type TopLevelJsonScanResult = {
  values: Record<string, unknown>;
  /** True when a requested key in `keys` exceeded `maxExtractChars` and needs full `JSON.parse`. */
  needsFullParse: boolean;
};

const DEFAULT_MAX_EXTRACT_CHARS = 65_536;
const STACK_ARRAY = 0;
const STACK_OBJECT = 1;

function skipWs(raw: string, i: number): number {
  const len = raw.length;
  while (i < len) {
    const c = raw.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function isHexDigit(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/** Skip a JSON string starting at the opening `"`. Returns index immediately after closing `"`. */
function skipString(raw: string, start: number): { end: number; hasEscape: boolean } {
  const len = raw.length;
  let i = start + 1;
  let hasEscape = false;
  while (i < len) {
    const c = raw.charCodeAt(i);
    if (c === 0x22) {
      return { end: i + 1, hasEscape };
    }
    if (c === 0x5c) {
      hasEscape = true;
      i++;
      if (i >= len) {
        throw new SyntaxError("Unterminated string escape");
      }
      const esc = raw.charCodeAt(i);
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i++;
        continue;
      }
      if (esc === 0x75) {
        if (
          i + 4 >= len ||
          !isHexDigit(raw.charCodeAt(i + 1)) ||
          !isHexDigit(raw.charCodeAt(i + 2)) ||
          !isHexDigit(raw.charCodeAt(i + 3)) ||
          !isHexDigit(raw.charCodeAt(i + 4))
        ) {
          throw new SyntaxError("Invalid unicode escape");
        }
        i += 5;
        continue;
      }
      throw new SyntaxError("Invalid escape character");
    }
    if (c < 0x20) {
      throw new SyntaxError("Unescaped control character in string");
    }
    i++;
  }
  throw new SyntaxError("Unterminated JSON string");
}

function skipNumber(raw: string, start: number): number {
  const len = raw.length;
  let i = start;
  if (raw.charCodeAt(i) === 0x2d) {
    i++;
  }
  if (i >= len) {
    throw new SyntaxError("Invalid JSON number");
  }
  const first = raw.charCodeAt(i);
  if (first === 0x30) {
    i++;
  } else if (first >= 0x31 && first <= 0x39) {
    i++;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
      } else {
        break;
      }
    }
  } else {
    throw new SyntaxError("Invalid JSON number");
  }
  if (i < len && raw.charCodeAt(i) === 0x2e) {
    i++;
    const fracStart = i;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
      } else {
        break;
      }
    }
    if (i === fracStart) {
      throw new SyntaxError("Invalid JSON number fraction");
    }
  }
  if (i < len) {
    const exp = raw.charCodeAt(i);
    if (exp === 0x65 || exp === 0x45) {
      i++;
      if (i < len && (raw.charCodeAt(i) === 0x2b || raw.charCodeAt(i) === 0x2d)) {
        i++;
      }
      const expStart = i;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) {
          i++;
        } else {
          break;
        }
      }
      if (i === expStart) {
        throw new SyntaxError("Invalid JSON number exponent");
      }
    }
  }
  return i;
}

/**
 * Iteratively validate and skip any JSON value starting at `start` (after whitespace).
 * Allocates only a tiny numeric nesting stack — zero strings or objects for skipped subtrees.
 */
function skipValue(raw: string, start: number): number {
  const len = raw.length;
  const stack: number[] = [];
  let i = start;

  for (;;) {
    i = skipWs(raw, i);
    if (i >= len) {
      throw new SyntaxError("Unexpected end of JSON input");
    }
    const c = raw.charCodeAt(i);
    if (c === 0x7b) {
      // '{'
      i = skipWs(raw, i + 1);
      if (i < len && raw.charCodeAt(i) === 0x7d) {
        i++;
      } else {
        if (i >= len || raw.charCodeAt(i) !== 0x22) {
          throw new SyntaxError("Expected string key in object");
        }
        i = skipString(raw, i).end;
        i = skipWs(raw, i);
        if (i >= len || raw.charCodeAt(i) !== 0x3a) {
          throw new SyntaxError("Expected ':' after object key");
        }
        stack.push(STACK_OBJECT);
        i++;
        continue;
      }
    } else if (c === 0x5b) {
      // '['
      i = skipWs(raw, i + 1);
      if (i < len && raw.charCodeAt(i) === 0x5d) {
        i++;
      } else {
        stack.push(STACK_ARRAY);
        continue;
      }
    } else if (c === 0x22) {
      i = skipString(raw, i).end;
    } else if (c === 0x74) {
      if (raw.startsWith("true", i)) {
        i += 4;
      } else {
        throw new SyntaxError("Invalid literal");
      }
    } else if (c === 0x66) {
      if (raw.startsWith("false", i)) {
        i += 5;
      } else {
        throw new SyntaxError("Invalid literal");
      }
    } else if (c === 0x6e) {
      if (raw.startsWith("null", i)) {
        i += 4;
      } else {
        throw new SyntaxError("Invalid literal");
      }
    } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      i = skipNumber(raw, i);
    } else {
      throw new SyntaxError(`Unexpected token in JSON at position ${i}`);
    }

    // Close completed containers or advance to next sibling element/member.
    while (stack.length > 0) {
      i = skipWs(raw, i);
      if (i >= len) {
        throw new SyntaxError("Unexpected end of JSON container");
      }
      const kind = stack[stack.length - 1];
      const next = raw.charCodeAt(i);
      if (next === 0x2c) {
        i = skipWs(raw, i + 1);
        if (kind === STACK_OBJECT) {
          if (i >= len || raw.charCodeAt(i) !== 0x22) {
            throw new SyntaxError("Expected string key after ','");
          }
          i = skipString(raw, i).end;
          i = skipWs(raw, i);
          if (i >= len || raw.charCodeAt(i) !== 0x3a) {
            throw new SyntaxError("Expected ':' after object key");
          }
          i++;
        }
        break;
      }
      if ((kind === STACK_OBJECT && next === 0x7d) || (kind === STACK_ARRAY && next === 0x5d)) {
        stack.pop();
        i++;
        continue;
      }
      throw new SyntaxError(`Expected ',' or closing delimiter at position ${i}`);
    }
    if (stack.length === 0) {
      return i;
    }
  }
}

/**
 * Scan a top-level JSON object, strictly validating all of `raw` while parsing only requested keys.
 * Throws `SyntaxError` if `raw` is not a valid JSON object.
 */
export function scanTopLevelJsonObject(raw: string, opts: TopLevelJsonScanOptions): TopLevelJsonScanResult {
  const maxExtractChars = opts.maxExtractChars ?? DEFAULT_MAX_EXTRACT_CHARS;
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let needsFullParse = false;

  let i = skipWs(raw, 0);
  if (i >= raw.length || raw.charCodeAt(i) !== 0x7b) {
    throw new SyntaxError("Expected JSON object");
  }
  i = skipWs(raw, i + 1);
  if (i < raw.length && raw.charCodeAt(i) === 0x7d) {
    i = skipWs(raw, i + 1);
    if (i !== raw.length) {
      throw new SyntaxError("Unexpected trailing tokens after JSON object");
    }
    return { values, needsFullParse };
  }

  for (;;) {
    if (i >= raw.length || raw.charCodeAt(i) !== 0x22) {
      throw new SyntaxError("Expected string key in top-level JSON object");
    }
    const keyStart = i;
    const keyScan = skipString(raw, keyStart);
    const key = keyScan.hasEscape
      ? (JSON.parse(raw.slice(keyStart, keyScan.end)) as string)
      : raw.slice(keyStart + 1, keyScan.end - 1);

    i = skipWs(raw, keyScan.end);
    if (i >= raw.length || raw.charCodeAt(i) !== 0x3a) {
      throw new SyntaxError("Expected ':' after top-level key");
    }
    const valStart = skipWs(raw, i + 1);
    if (valStart >= raw.length) {
      throw new SyntaxError("Unexpected end of JSON input");
    }

    if (opts.keys.has(key)) {
      const valEnd = skipValue(raw, valStart);
      if (valEnd - valStart <= maxExtractChars) {
        values[key] = JSON.parse(raw.slice(valStart, valEnd)) as unknown;
      } else {
        needsFullParse = true;
      }
      i = valEnd;
    } else if (opts.firstArrayItemKeys?.has(key)) {
      const c = raw.charCodeAt(valStart);
      if (c === 0x5b) {
        // Array: parse only element 0 (when small), skip the rest without allocating.
        let elemPos = skipWs(raw, valStart + 1);
        if (elemPos < raw.length && raw.charCodeAt(elemPos) === 0x5d) {
          values[key] = [];
          i = elemPos + 1;
        } else {
          const elemEnd = skipValue(raw, elemPos);
          const firstElem =
            elemEnd - elemPos <= maxExtractChars ? (JSON.parse(raw.slice(elemPos, elemEnd)) as unknown) : null;
          values[key] = [firstElem];
          let arrPos = skipWs(raw, elemEnd);
          for (;;) {
            if (arrPos >= raw.length) {
              throw new SyntaxError("Unterminated JSON array");
            }
            const sep = raw.charCodeAt(arrPos);
            if (sep === 0x5d) {
              i = arrPos + 1;
              break;
            }
            if (sep !== 0x2c) {
              throw new SyntaxError("Expected ',' or ']' in JSON array");
            }
            arrPos = skipValue(raw, arrPos + 1);
            arrPos = skipWs(raw, arrPos);
          }
        }
      } else if (c === 0x22) {
        i = skipString(raw, valStart).end;
        values[key] = "";
      } else if (c === 0x6e) {
        i = skipValue(raw, valStart);
        values[key] = null;
      } else {
        i = skipValue(raw, valStart);
        values[key] = {};
      }
    } else {
      i = skipValue(raw, valStart);
    }

    i = skipWs(raw, i);
    if (i >= raw.length) {
      throw new SyntaxError("Unterminated top-level JSON object");
    }
    const sep = raw.charCodeAt(i);
    if (sep === 0x7d) {
      i = skipWs(raw, i + 1);
      if (i !== raw.length) {
        throw new SyntaxError("Unexpected trailing tokens after JSON object");
      }
      return { values, needsFullParse };
    }
    if (sep !== 0x2c) {
      throw new SyntaxError("Expected ',' or '}' in top-level JSON object");
    }
    i = skipWs(raw, i + 1);
  }
}
