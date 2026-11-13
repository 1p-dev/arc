/**
 * The chat's compaction result, as the chat draws it (task 4.3): the real `CompactionEpisodeCard`, one for each thing
 * that can start a compaction, and the real `CompactionDivider`, over a gateway that answers the report list. The pills
 * open in the shoot script, which shows "What started it" in each opened result. Nothing here ships; it sits outside the
 * app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-compaction-result.html`.
 *
 * Query parameters: `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { CompactionDivider } from "../src/components/chat/CompactionDivider";
import { CompactionEpisodeCard } from "../src/components/chat/CompactionEpisodeCard";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { CompactionEpisode } from "../src/lib/compaction-episode";

const theme = new URLSearchParams(window.location.search).get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

const SIZES = [
  { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 },
  { sourcePrefixTokens: 210_118, replacementTokens: 8_904, savingsTokens: 201_214 },
  { sourcePrefixTokens: 188_640, replacementTokens: 9_870, savingsTokens: 178_770 },
  { sourcePrefixTokens: 96_300, replacementTokens: 7_120, savingsTokens: 89_180 },
  { sourcePrefixTokens: 240_000, replacementTokens: 9_400, savingsTokens: 230_600 },
  { sourcePrefixTokens: 120_000, replacementTokens: 8_000, savingsTokens: 112_000 },
];

/** The cards, in the order the shoot script reads them: what the request entry says, and the report list for the divider. */
const CASES: { label: string; episode: Pick<CompactionEpisode, "requestSource" | "autoCause"> }[] = [
  { label: "operator", episode: { requestSource: "user" } },
  { label: "agent", episode: { requestSource: "agent" } },
  { label: "trigger", episode: { requestSource: "auto", autoCause: "trigger" } },
  { label: "idle", episode: { requestSource: "auto", autoCause: "idle" } },
  { label: "overflow", episode: { requestSource: "auto", autoCause: "overflow" } },
  { label: "older automatic", episode: { requestSource: "auto" } },
];

const reports = CASES.map((_, index) => ({
  sessionKey: "agent:main:chat-2",
  operationId: `op-${index + 1}`,
  compactionEntryId: `entry-${index + 1}`,
  coveredRange: { firstTurnNo: index * 12 + 1, lastTurnNo: index * 12 + 12, fromTs: null, toTs: null },
  report: `## What was decided\n\n- Block ${index + 1}: the Wednesday taster is held for two people.\n\n## Still open\n\nWhether a friend joins on Friday.`,
  createdAt: "2026-11-13T10:00:00.000Z",
  // The divider's own: a boundary no episode claims is told by the report list alone.
  ...(index === 3 ? { startedBy: "idle", requestSource: "auto" } : {}),
}));

const gateway = {
  status: "connected",
  error: null,
  request: async () => ({ type: "res", id: "x", ok: true, payload: { reports } }),
  onStatus: () => () => {},
} as unknown as GatewayClient;

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <TooltipProvider>
        <div className="mx-auto flex min-h-screen max-w-[720px] flex-col gap-2 bg-background px-4 py-6 text-foreground">
          {CASES.map(({ label, episode }, index) => (
            <section key={label} data-case={label}>
              <p className="px-1 text-xs text-muted-foreground">{label}</p>
              <CompactionEpisodeCard
                episode={{
                  id: `entry-${index + 1}`,
                  operationId: `op-${index + 1}`,
                  state: "completed",
                  phase: "completed",
                  compactionEntryId: `entry-${index + 1}`,
                  completion: {
                    operationId: `op-${index + 1}`,
                    reduction: SIZES[index],
                    reportStatus: "persisted",
                    reportIndexed: true,
                  },
                  ...episode,
                }}
              />
            </section>
          ))}
          <section data-case="divider">
            <p className="px-1 text-xs text-muted-foreground">a divider no episode claims, told by the report list</p>
            <CompactionDivider
              entryId="entry-4"
              operationId="op-4"
              completion={{ operationId: "op-4", reduction: SIZES[3], reportStatus: "persisted", reportIndexed: true }}
            />
          </section>
        </div>
      </TooltipProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
