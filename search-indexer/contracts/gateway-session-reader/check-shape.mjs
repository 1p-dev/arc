/**
 * Shared shape checker for the gateway session-reader contract.
 *
 * Both sides of the wire import this file so they cannot disagree about what
 * the contract means: the gateway suite checks that live HTTP responses match
 * the declared shape, and the search-indexer suite checks that the same
 * declared sample still parses. Keep it dependency-free and framework-free.
 */

/** Resolve a contract path such as `$.reports[].coveredRange` to every node it selects. */
export function resolvePath(root, contractPath) {
  if (contractPath === "$") return [root];
  const segments = contractPath.slice(1).match(/\.[A-Za-z0-9_$]+|\[\]/g) ?? [];
  let nodes = [root];
  for (const segment of segments) {
    const next = [];
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      if (segment === "[]") {
        if (Array.isArray(node)) next.push(...node);
        continue;
      }
      const key = segment.slice(1);
      if (typeof node === "object" && !Array.isArray(node) && key in node) next.push(node[key]);
    }
    nodes = next;
  }
  return nodes;
}

/** Name the JSON type of a value the way contract declarations spell it. */
export function jsonTypeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Check one value against a `"string|null"`-style union.
 * `true` and `false` are literal declarations, not the boolean type.
 */
function typeMatches(value, declaration) {
  return declaration.split("|").some((option) => {
    const expected = option.trim();
    if (expected === "true") return value === true;
    if (expected === "false") return value === false;
    if (expected === "integer") return Number.isInteger(value);
    return jsonTypeOf(value) === expected;
  });
}

/**
 * Compare a payload against a contract `shape` map.
 *
 * Every declared path is resolved against the payload and each node checked:
 * required keys must be present and type-match, optional keys must type-match
 * when present, and an `exact` node may carry no other keys. `required` mode
 * tolerates extra keys, for places where the producer is free to evolve.
 *
 * Returns a list of human-readable violations; empty means the payload honours
 * the contract.
 */
export function checkShape(payload, shape) {
  const violations = [];
  for (const [contractPath, descriptor] of Object.entries(shape)) {
    const mode = descriptor.mode ?? "exact";
    const required = descriptor.required ?? {};
    const optional = descriptor.optional ?? {};
    const nodes = resolvePath(payload, contractPath);

    if (nodes.length === 0 && descriptor.mayBeEmpty !== true) {
      violations.push(`${contractPath}: selected no nodes in the payload`);
      continue;
    }

    nodes.forEach((node, index) => {
      const at = nodes.length > 1 ? `${contractPath}#${index}` : contractPath;
      if (node === null || typeof node !== "object" || Array.isArray(node)) {
        violations.push(`${at}: expected an object, got ${jsonTypeOf(node)}`);
        return;
      }
      for (const [key, declaration] of Object.entries(required)) {
        if (!(key in node)) {
          violations.push(`${at}: missing required key "${key}" (${declaration})`);
          continue;
        }
        if (!typeMatches(node[key], declaration)) {
          violations.push(
            `${at}.${key}: expected ${declaration}, got ${jsonTypeOf(node[key])}`,
          );
        }
      }
      for (const [key, declaration] of Object.entries(optional)) {
        if (key in node && !typeMatches(node[key], declaration)) {
          violations.push(
            `${at}.${key}: expected ${declaration} when present, got ${jsonTypeOf(node[key])}`,
          );
        }
      }
      if (mode === "exact") {
        const declared = new Set([...Object.keys(required), ...Object.keys(optional)]);
        for (const key of Object.keys(node)) {
          if (!declared.has(key)) {
            violations.push(
              `${at}: undeclared key "${key}" (${jsonTypeOf(node[key])}) — the wire shape moved`,
            );
          }
        }
      }
    });
  }
  return violations;
}
