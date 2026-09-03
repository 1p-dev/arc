/**
 * Minimal JSONPath-like evaluator for trigger `stateHash.expression`
 * and `inputMapping.*` expressions.
 *
 * Supported syntax:
 *   $                    root value
 *   $.foo                object key
 *   $.foo.bar            nested keys
 *   $.foo[*]             iterate an array -> returns every element
 *   $.foo[*].bar         extract `bar` from each element
 *   $[0]                 positional access
 *   $.foo[0].bar         mix
 *
 * Not supported: filter predicates (`[?()]`), recursive descent (`..`),
 * wildcards across objects (`*`). The subset is deliberately narrow
 * so the evaluator stays tiny and predictable; anything more complex
 * is a sign the probe script should pre-shape its output.
 *
 * Returns always an array of matches. For scalar paths it's a
 * 1-element array; for `[*]` or mis-typed paths it may be 0+ elements.
 * Callers decide whether the array or its first element is the value
 * they want.
 */

export function evalJsonPath(value: unknown, expression: string): unknown[] {
  const expr = (expression ?? "").trim();
  if (!expr || !expr.startsWith("$")) {
    return [];
  }
  const tokens = tokenise(expr.slice(1));
  return applyTokens([value], tokens);
}

type Token = { kind: "key"; name: string } | { kind: "index"; index: number } | { kind: "wildcard" };

function tokenise(path: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < path.length) {
    const ch = path[i];
    if (ch === ".") {
      i++;
      // collect identifier
      const start = i;
      while (i < path.length && /[A-Za-z0-9_-]/.test(path[i])) {
        i++;
      }
      if (i === start) {
        throw new Error(`invalid JSONPath: stray '.' at offset ${i}`);
      }
      out.push({ kind: "key", name: path.slice(start, i) });
    } else if (ch === "[") {
      const closeIdx = path.indexOf("]", i);
      if (closeIdx < 0) {
        throw new Error(`invalid JSONPath: unclosed '[' at offset ${i}`);
      }
      const inner = path.slice(i + 1, closeIdx).trim();
      if (inner === "*") {
        out.push({ kind: "wildcard" });
      } else {
        const n = parseInt(inner, 10);
        if (!Number.isFinite(n)) {
          throw new Error(`invalid JSONPath: '[${inner}]' is not an index or '*'`);
        }
        out.push({ kind: "index", index: n });
      }
      i = closeIdx + 1;
    } else {
      throw new Error(`invalid JSONPath: unexpected '${ch}' at offset ${i}`);
    }
  }
  return out;
}

function applyTokens(values: unknown[], tokens: Token[]): unknown[] {
  let current = values;
  for (const tok of tokens) {
    const next: unknown[] = [];
    for (const v of current) {
      if (v == null) {
        continue;
      }
      if (tok.kind === "key") {
        if (typeof v === "object" && !Array.isArray(v)) {
          const rec = v as Record<string, unknown>;
          if (tok.name in rec) {
            next.push(rec[tok.name]);
          }
        }
      } else if (tok.kind === "index") {
        if (Array.isArray(v)) {
          const item = v[tok.index];
          if (item !== undefined) {
            next.push(item);
          }
        }
      } else if (tok.kind === "wildcard") {
        if (Array.isArray(v)) {
          for (const item of v) {
            next.push(item);
          }
        } else if (typeof v === "object" && v !== null) {
          for (const item of Object.values(v as Record<string, unknown>)) {
            next.push(item);
          }
        }
      }
    }
    current = next;
    if (current.length === 0) {
      return [];
    }
  }
  return current;
}

/**
 * Stable string hash for state-change detection. Uses a plain
 * deterministic hash over the canonical JSON of the selected values.
 * Cryptographic strength not required -- we only need collision
 * resistance enough that a real change in the selected fields
 * produces a different hash with overwhelming probability.
 */
export function hashStateValue(values: unknown[]): string {
  const json = canonicalJson(values);
  // FNV-1a 64-bit (bigint).
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < json.length; i++) {
    h ^= BigInt(json.charCodeAt(i));
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

function canonicalJson(v: unknown): string {
  if (v == null || typeof v !== "object") {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return "[" + v.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(v as Record<string, unknown>).toSorted();
  return (
    "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k])).join(",") + "}"
  );
}
