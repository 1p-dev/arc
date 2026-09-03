/**
 * Text for a value whose type does not promise it has any.
 *
 * `String(value)` and `${value}` on an `unknown` are the shape
 * `no-base-to-string` and `restrict-template-expressions` exist to catch: when
 * the value turns out to be a plain object, the log line, the error message or
 * the stored row silently reads `[object Object]` and the fact it was carrying
 * is gone. That is not a hypothetical here -- most of those call sites read a
 * SQLite row or a parsed JSON document through a cast, and a cast is a claim,
 * not a proof.
 *
 * This is `String()` for every value that has a faithful text form of its own,
 * and JSON only for the ones that do not:
 *
 * - `null`, `undefined`, numbers, strings, booleans, bigints and symbols answer
 *   exactly what `String()` answers.
 * - An `Error` answers `"Error: message"`, an array answers its join, a `Date`
 *   answers its date string, a `Buffer` answers its text -- each because they
 *   carry their own `toString`, and this defers to it.
 * - A plain object or a null-prototype object answers its JSON instead of
 *   `[object Object]`, and a value JSON cannot serialise (a cycle) answers its
 *   `Object.prototype.toString` tag, which at least names the kind.
 *
 * So a call site that swaps `String(x)` for this changes nothing at all unless
 * the value was about to be printed as `[object Object]`, which is the whole
 * point.
 */
export function textFromUnknown(value: unknown): string {
  if (typeof value !== "object" || value === null) {
    return String(value);
  }
  const own = (value as { toString?: unknown }).toString;
  if (typeof own === "function" && own !== Object.prototype.toString) {
    // oxlint-disable-next-line typescript/no-base-to-string -- the guard above is exactly the check the rule wants.
    return String(value);
  }
  try {
    const serialised = JSON.stringify(value);
    if (typeof serialised === "string") {
      return serialised;
    }
  } catch {
    // A cycle, a bigint, or a throwing `toJSON`. Fall through to the tag.
  }
  return Object.prototype.toString.call(value);
}
