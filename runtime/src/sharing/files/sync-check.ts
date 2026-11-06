/**
 * The sync check (private-repo/1p/plans/shared-documents/ D17, PLAN.md "the hash sync
 * check"): where this side's copy stands against a send, from three hashes
 * this side holds. Pure.
 *
 * Equal to the send's hash: in sync. Equal to the hash the send was built on:
 * behind (the send is newer). No copy: missing. Anything else: diverged, both
 * sides changed it. The built-on hash is the sender's claim, which the
 * receiving agent weighs; it is never a merge rule.
 */

export const SHARE_SYNC_WORDS = ["in_sync", "behind", "diverged", "missing"] as const;
export type ShareSyncWord = (typeof SHARE_SYNC_WORDS)[number];

export function decideShareSync(params: {
  copySha256: string | null;
  sha256: string;
  builtOnSha256: string | null;
}): ShareSyncWord {
  if (params.copySha256 === null) {
    return "missing";
  }
  if (params.copySha256 === params.sha256) {
    return "in_sync";
  }
  if (params.builtOnSha256 !== null && params.copySha256 === params.builtOnSha256) {
    return "behind";
  }
  return "diverged";
}
