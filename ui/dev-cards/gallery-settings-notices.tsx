/**
 * Four "Compaction settings changed" notices in a row, as the transcript holds them and as the chat draws them
 * (lib/settings-notices.ts): the real `convertToThreadMessages` and the real notice card, over four `system-events`
 * entries, one for each change, with a reply above and a message below. The chat shows the newest alone, with no count.
 * Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-settings-notices.html`. Query parameter: `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { SystemNoticeCard } from "../src/components/assistant-ui/thread/cards";
import { convertToThreadMessages, type RawChatMessage } from "../src/lib/message-converter";

const theme = new URLSearchParams(window.location.search).get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

type Notice = { type: string; severity: "info" | "warn" | "error"; data?: Record<string, unknown> };

const NOTICES = [
  "Compaction settings changed: trigger at 20%, summary default, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary default, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary 10,000 tokens, idle default. They apply from the next run.",
  "Compaction settings changed: trigger at 50%, summary 10,000 tokens, idle off. They apply from the next run.",
];

const AT = Date.parse("2026-11-13T09:40:00.000Z");

/** One entry for each change, as the transcript holds them until the runtime writes one for each setting. */
const entries: RawChatMessage[] = NOTICES.map(
  (text, index) =>
    ({
      role: "system",
      content: text,
      messageId: `notice-${index + 1}`,
      transcriptSeqs: [10 + index],
      entryLocators: [{ entryId: `notice-${index + 1}` }],
      system: { type: "system-events", severity: "info", data: { events: [{ at: AT + index * 60_000, text }] } },
    }) as RawChatMessage,
);

const rows: RawChatMessage[] = [
  { role: "assistant", content: "Wednesday has a taster at 18:00 and a glazing evening at 19:30.", messageId: "a-0", transcriptSeqs: [9] } as RawChatMessage,
  ...entries,
  { role: "user", content: "Right, carry on with the booking.", messageId: "u-1", transcriptSeqs: [20] } as RawChatMessage,
];

/** What the thread draws of the rows: every system entry, folded under the reply above it or standing alone. */
function drawn(): Notice[] {
  const out: Notice[] = [];
  for (const message of convertToThreadMessages(rows)) {
    const custom = (message.metadata?.custom ?? {}) as {
      system?: Notice;
      timelineBefore?: Array<{ custom?: { system?: Notice } }>;
      timelineAfter?: Array<{ custom?: { system?: Notice } }>;
    };
    if (message.role === "system" && custom.system) out.push(custom.system);
    for (const entry of [...(custom.timelineBefore ?? []), ...(custom.timelineAfter ?? [])]) {
      if (entry.custom?.system) out.push(entry.custom.system);
    }
  }
  return out;
}

function Panel({ title, notices, note }: { title: string; notices: Notice[]; note: string }) {
  return (
    <section data-panel={title} className="min-w-0 flex-1 rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      <p className="mb-3 text-xs text-muted-foreground">{note}</p>
      <div className="text-sm">Wednesday has a taster at 18:00 and a glazing evening at 19:30.</div>
      {notices.map((notice, index) => (
        <SystemNoticeCard key={index} system={notice} text="" />
      ))}
      <div className="mt-2 text-right text-sm">Right, carry on with the booking.</div>
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <div className="mx-auto flex max-w-[1100px] gap-4 bg-background p-6 text-foreground">
      <Panel title="As the transcript holds them" notices={entries.map((entry) => entry.system as Notice)} note="Four entries, one for each change." />
      <Panel title="As the chat draws them" notices={drawn()} note="The newest alone, as it is." />
    </div>
  </StrictMode>,
);
