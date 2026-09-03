/**
 * Minimal semver comparator for the update gate.
 *
 * Deliberately its own tiny module rather than a dependency: every version this
 * compares is one the platform itself produced, the gate's whole contract is
 * "is the db behind the build", and its tolerance for junk (missing segments
 * default to 0, pre-release suffixes are stripped, unparseable segments become
 * 0) is what stops a hand-edited db file wedging a tenant's update.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const core = v.replace(/^v/, "").split(/[-+]/)[0];
    const parts = core
      .split(".")
      .slice(0, 3)
      .map((p) => {
        const n = parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });
    while (parts.length < 3) {
      parts.push(0);
    }
    return parts;
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) {
      return 1;
    }
    if (pa[i] < pb[i]) {
      return -1;
    }
  }
  return 0;
}
