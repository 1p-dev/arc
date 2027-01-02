/**
 * Minimal header-clearance fixture for the single-column Inbox entry top bar: draws the real `InboxTopBar` as the
 * page's first row (no PageShell) with `wrapControls`, `onBack`, a short title, and the real `InboxControls`
 * (Desk / Sleep plus a third mode so the "More modes" button renders). Served inside the header-clearance gallery's
 * real `Layout` at `/dev-cards/gallery-header-clearance.html?route=/inbox/top-bar`.
 */
import { useState } from "react";
import { SLEEP_MODE_DESCRIPTION, generalModeDescription, type ModeSwitchModel } from "../src/components/inbox-unified/inbox-mode";
import { InboxControls, InboxTopBar } from "../src/components/inbox-unified/InboxParts";

const BASE_MODE: Omit<ModeSwitchModel, "selected"> = {
  day: { modeId: "desk", label: "Desk", description: generalModeDescription("Desk") },
  sleep: { modeId: "sleep", label: "Sleep", description: SLEEP_MODE_DESCRIPTION },
  others: [{ modeId: "focus", label: "Focus", description: generalModeDescription("Focus") }],
};

export default function GalleryInboxTopBar() {
  const [sound, setSound] = useState(true);
  const [selected, setSelected] = useState<"day" | "sleep">("day");

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col md:pt-14">
      <InboxTopBar
        title="Entry"
        onBack={() => {}}
        wrapControls
        controls={
          <InboxControls
            sound={sound}
            onSound={setSound}
            mode={{ ...BASE_MODE, selected }}
            onMode={(modeId) => setSelected(modeId === "sleep" ? "sleep" : "day")}
          />
        }
      />
    </div>
  );
}
