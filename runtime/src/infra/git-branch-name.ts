/**
 * Whether a name is one git takes as a branch: the rules `git check-ref-format
 * --branch <name>` applies (git-check-ref-format(1)), written out so a check
 * never starts a process. `--branch` checks `refs/heads/<name>`, so these are
 * the ref name rules for each part of that, plus the two `--branch` adds: a
 * name that starts with `-` and the name `HEAD` are refused.
 *
 * A branch name that passes may still be a full ref (`refs/tags/v1` checks as
 * `refs/heads/refs/tags/v1`): a caller that pushes to the name decides about
 * that itself.
 */

/** ASCII control characters, space, DEL, and the characters git keeps for revision syntax: `~ ^ : ? * [ \`. */
// oxlint-disable-next-line no-control-regex -- a control character in the name is what this refuses.
const REFUSED_CHARACTERS = /[\u0000-\u0020\u007f~^:?*[\\]/;

export function isGitBranchName(name: string): boolean {
  if (!name || name === "HEAD" || name.startsWith("-")) {
    return false;
  }
  if (REFUSED_CHARACTERS.test(name) || name.includes("..") || name.includes("@{")) {
    return false;
  }
  if (name.endsWith(".")) {
    return false;
  }
  // No empty part (a leading, trailing or doubled `/`), and no part that starts with `.` or ends with `.lock`.
  return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}
