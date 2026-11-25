/**
 * The seam where an app that is not this installation's will answer no: a module of its own, so the tests that stand
 * in for a downloaded app reach every answer that asks it (`appActsAsOwner`, `appScopesAtMint` and the fences), not
 * only the callers outside `access.ts` (the review of #206, 25 Nov 2026, P3 2).
 */

import type { AppConnectionMark } from "../app-credential.js";

/**
 * Is this one of this installation's own apps: Arc's own, or a project's? Every app is, today. A project's app is the
 * operator's too, not only Arc's (`source: "arc"`): Frank decided it, 24 Nov 2026, "this is the operators agents", so
 * do not narrow this to Arc's own. When apps downloaded from somewhere else exist, this is where they answer no, from
 * their install record, and their per-app permissions are read in its place (Frank, 24 Nov 2026, 23:02: such apps will
 * be outside by default). Not built.
 *
 * This is the one seam (A-1126-04): a project's app opens and acts as Arc's own do, so nothing else in the runtime or
 * the UI tells a project's app from Arc's for trust. A downloaded source, when it comes, answers no here, and every
 * answer that asks (the fences, `appActsAsOwner`, `appScopesAtMint`) follows; do not add a second test elsewhere.
 */
export function appIsThisInstallations(_app: Pick<AppConnectionMark, "source" | "name" | "projectId">): boolean {
  return true;
}
