import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A part that opens under its own button slides (`ExpandingBody`, or `details-slides` on a native <details>), so what
 * is below never jumps. Put into the page by its state alone (`{open && <div>`), it lands at its whole height at once.
 */
const PARTS = [
  "components/PromptTab.tsx",
  "components/chat-settings/compaction/PastCompactionRow.tsx",
  "components/chat/model-picker/ModelRow.tsx",
  "components/cron/CronRunHistory.tsx",
  "components/engram/EngramRunRow.tsx",
  "components/fold/FoldUnindexedStrip.tsx",
  "components/sessions/raw-sessions.tsx",
  "components/settings/owner-billing/AccountOwnerBilling.tsx",
  "components/settings/used-for/AccountUsedForPanel.tsx",
  "components/voice-page/services/ServiceRow.tsx",
  "components/voice-page/services/VoiceChecksRow.tsx",
  "components/workspace/FoldPanel.tsx",
  "pages/FlowRunDetail.tsx",
  "pages/SystemResources.tsx",
  "pages/backups/ExportsList.tsx",
  "pages/flows/FlowProvidersTable.tsx",
];

const STATE = "(?:open|expanded|isOpen|modelsOpen|detailsOpen)";
/** `{open && <…` or `{open ? <…`, unless what is drawn is the arrow that says which way the part goes. */
const AT_ONCE = new RegExp(`\\{(?:\\w+ && )?${STATE}(?: && [^(<{}]*)? (?:&&|\\?) \\(?\\s*<(?!Chevron)`, "g");

describe("the parts that open", () => {
  it.each(PARTS)("%s puts none in at once", (file) => {
    const source = readFileSync(resolve(process.cwd(), "src", file), "utf8").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(source.match(AT_ONCE) ?? []).toEqual([]);
    const plain = [...source.matchAll(/<details\b[^>]*>/g)].map(([tag]) => tag).filter((tag) => !tag.includes("details-slides"));
    expect(plain).toEqual([]);
    expect(source).toMatch(/<ExpandingBody\b/);
  });
});
