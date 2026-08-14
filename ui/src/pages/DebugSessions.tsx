import { useState } from "react";
import { Boxes } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import {
  SessionList,
  SessionDetailView,
  type SessionSummary,
} from "@/components/sessions/raw-sessions";

// ---------------------------------------------------------------------------
// Sessions page (/debug/sessions)
//
// Thin page shell over the shared raw-sessions viewer. The same
// SessionList / SessionDetailView power the "Sessions" tab on /admin/observe,
// so the two surfaces can't drift. See components/sessions/raw-sessions.tsx.
// ---------------------------------------------------------------------------

export default function DebugSessions() {
  const [selected, setSelected] = useState<SessionSummary | null>(null);

  return (
    <PageShell padding={selected ? "p-0" : "px-[var(--page-gutter)] py-3 sm:py-6"} className="flex flex-col">
      <div className={`${selected ? "" : "space-y-4 sm:space-y-6"} flex-1 min-h-0 flex flex-col`}>
        {!selected && (
          <PageHeader
            icon={Boxes}
            title="Conversations"
            description="Every agent conversation the gateway has loaded. Click a row to inspect its transcript, model, and tool calls."
          />
        )}
        <div className="flex-1 min-h-0">
          {selected ? (
            <SessionDetailView
              session={selected}
              onBack={() => setSelected(null)}
            />
          ) : (
            <SessionList onSelect={setSelected} />
          )}
        </div>
      </div>
    </PageShell>
  );
}
