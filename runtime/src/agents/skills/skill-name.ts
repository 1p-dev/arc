/**
 * A skill name is one folder name: every resolution leg joins it onto a skills
 * folder, so a name with a separator of either kind, `.`, `..` or a NUL is not
 * a skill name, and resolves nothing.
 *
 * A leaf module, so a gateway boundary can check a name without importing the
 * resolver and the catalogue behind it.
 */
export function isSkillName(name: string): boolean {
  // oxlint-disable-next-line no-control-regex -- a NUL or separator in a skill name is what this refuses.
  return name.length > 0 && name !== "." && name !== ".." && !/[\\/\0]/.test(name);
}
