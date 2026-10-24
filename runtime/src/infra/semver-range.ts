/**
 * Semver range checks for versions the platform compares against a declared
 * range: a ClawHub package's plugin API range, and an operator extension's
 * gateway range. A range is whitespace-separated comparators that must all
 * hold (`>=1.2.0 <2.0.0`), each one of `>=`, `<=`, `>`, `<`, `=` or `^`.
 * Versions are strict `MAJOR.MINOR.PATCH` with an optional `v`, pre-release
 * and build suffix; anything else satisfies nothing.
 */

type ComparableSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
};

function parseComparableSemver(version: string | null | undefined): ComparableSemver | null {
  if (!version) {
    return null;
  }
  const normalized = version.trim();
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(normalized);
  if (!match) {
    return null;
  }
  const [, major, minor, patch, prereleaseRaw] = match;
  if (!major || !minor || !patch) {
    return null;
  }
  return {
    major: Number.parseInt(major, 10),
    minor: Number.parseInt(minor, 10),
    patch: Number.parseInt(patch, 10),
    prerelease: prereleaseRaw ? prereleaseRaw.split(".").filter(Boolean) : null,
  };
}

function comparePrerelease(a: string[] | null, b: string[] | null): number {
  if (!a?.length && !b?.length) {
    return 0;
  }
  if (!a?.length) {
    return 1;
  }
  if (!b?.length) {
    return -1;
  }

  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (ai == null && bi == null) {
      return 0;
    }
    if (ai == null) {
      return -1;
    }
    if (bi == null) {
      return 1;
    }
    const aNum = /^[0-9]+$/.test(ai) ? Number.parseInt(ai, 10) : null;
    const bNum = /^[0-9]+$/.test(bi) ? Number.parseInt(bi, 10) : null;
    if (aNum != null && bNum != null) {
      if (aNum !== bNum) {
        return aNum < bNum ? -1 : 1;
      }
      continue;
    }
    if (aNum != null) {
      return -1;
    }
    if (bNum != null) {
      return 1;
    }
    if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function compareSemver(left: string, right: string): number | null {
  const a = parseComparableSemver(left);
  const b = parseComparableSemver(right);
  if (!a || !b) {
    return null;
  }
  if (a.major !== b.major) {
    return a.major < b.major ? -1 : 1;
  }
  if (a.minor !== b.minor) {
    return a.minor < b.minor ? -1 : 1;
  }
  if (a.patch !== b.patch) {
    return a.patch < b.patch ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function upperBoundForCaret(version: string): string | null {
  const parsed = parseComparableSemver(version);
  if (!parsed) {
    return null;
  }
  if (parsed.major > 0) {
    return `${parsed.major + 1}.0.0`;
  }
  if (parsed.minor > 0) {
    return `0.${parsed.minor + 1}.0`;
  }
  return `0.0.${parsed.patch + 1}`;
}

function satisfiesComparator(version: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.startsWith("^")) {
    const base = trimmed.slice(1).trim();
    const upperBound = upperBoundForCaret(base);
    const lowerCmp = compareSemver(version, base);
    const upperCmp = upperBound ? compareSemver(version, upperBound) : null;
    return lowerCmp != null && upperCmp != null && lowerCmp >= 0 && upperCmp < 0;
  }

  const match = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!match) {
    return false;
  }
  const operator = match[1] ?? "=";
  const target = match[2]?.trim();
  if (!target) {
    return false;
  }
  const cmp = compareSemver(version, target);
  if (cmp == null) {
    return false;
  }
  switch (operator) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "=":
    default:
      return cmp === 0;
  }
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const comparators = range
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
  if (comparators.length === 0) {
    return false;
  }
  return comparators.every((token) => satisfiesComparator(version, token));
}

/** True for a strict `MAJOR.MINOR.PATCH` version, with the optional `v`, pre-release and build suffix. */
export function isSemverVersion(version: string): boolean {
  return parseComparableSemver(version) !== null;
}

/** True when every comparator in the range names a valid version, so the range can ever match. */
export function isSemverRange(range: string): boolean {
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  return (
    comparators.length > 0 &&
    comparators.every((token) => {
      const match = /^(\^|>=|<=|>|<|=)?\s*(.+)$/.exec(token.trim());
      return match !== null && isSemverVersion(match[2] ?? "");
    })
  );
}
