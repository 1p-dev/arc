/**
 * What a refused `trash.purge` says when the captured transcripts are not proven gone (#167).
 *
 * Deleting a chat for good is two steps, as the Trash page and `oc_sessions_delete` take them: `sessions.delete`
 * with `purgeTranscript: true` removes each chat's transcripts, deepest child first, and `trash.purge` then proves
 * them gone and removes the Trash record. A caller that went straight to `trash.purge` was told only "Some captured
 * transcript data could not be proven absent", and read a harness chat it had moved to Trash on a test instance as
 * one that could not be deleted (lane T, 22 Nov 2026). The refusal now names the chat, what is left, and the step.
 * File paths stay out of it: they are the installation's own.
 */

/** The chat and the reason from `trash_chat_purge_unverified:<key>:<reason>`'s detail; the key holds colons. */
function parseDetail(detail: string): { key: string; reason: string } | undefined {
  const at = detail.lastIndexOf(":");
  if (at <= 0 || at === detail.length - 1) {
    return undefined;
  }
  return { key: detail.slice(0, at), reason: detail.slice(at + 1) };
}

/** The sentence after the refusal's own, or "" when the detail is not one the purge writes. */
export function describePurgeUnverified(detail: string): string {
  const parsed = parseDetail(detail);
  if (!parsed) {
    return "";
  }
  const { key, reason } = parsed;
  if (reason === "transcript_remaining") {
    return (
      `The transcript of ${key} is still there. Delete each chat's transcript first with ` +
      `sessions.delete {key, sessionId, purgeTranscript: true, trashEntityType: "chat"}, deepest child first, ` +
      "then call trash.purge again."
    );
  }
  if (reason === "probe_error") {
    return `The transcript files of ${key} could not be checked. Nothing was changed; try again.`;
  }
  if (reason.startsWith("lineage_")) {
    return (
      `The Trash record of ${key} does not prove its whole transcript history ` +
      `(${reason.slice("lineage_".length)}). Nothing was changed; run chat recovery before deleting it for good.`
    );
  }
  return "";
}
