import { updateSessionStoreEntry } from "../config/sessions.js";
import { logWarn } from "../logger.js";
import { isPairedPartnerOf } from "../sessions/paired-session.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { loadSessionEntry } from "./session-utils.js";

/**
 * The session sent a message to its own lead—or to its paired partner on a
 * paired job (`sessions/paired-session.ts`): stamped on its row
 * (`lastReportedAt`), so the end of its run knows it reported/handed off and
 * wakes nobody for it (`agents/session-end-notice.ts`). A message to anyone
 * else is not a report. Best effort: a stamp not written costs the lead a wake.
 */
export async function stampReportToLead(params: {
  senderKey: string;
  recipientKey: string;
  now?: number;
}): Promise<void> {
  try {
    const loaded = loadSessionEntry(params.senderKey);
    const countsAsReport = (entry: typeof loaded.entry) =>
      Boolean(entry) &&
      (leadKeyOf(entry) === params.recipientKey || isPairedPartnerOf(entry, params.recipientKey));
    if (!countsAsReport(loaded.entry)) {
      return;
    }
    const at = params.now ?? Date.now();
    await updateSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      update: async (entry) => (countsAsReport(entry) ? { lastReportedAt: at } : null),
    });
  } catch (error) {
    logWarn(`session-end: could not record that a session reported to its manager (${String(error)})`);
  }
}
