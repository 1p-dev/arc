/**
 * The Book button's busy and Done cycle, for frame captures: the hotels card's
 * footer (ChoiceCards with its selection footer) drawn in the chat mount's
 * frame, with the host's `sending` and `answered` driven from the page so a
 * script can step it: `window.uc.phase("busy")`, `window.uc.phase("done")`,
 * `window.uc.phase("idle")`. Pick an option first with `window.uc.pick()`.
 * `?theme=dark` applies the app's theme class. Served by `vite` from `ui/` at
 * `/dev-cards/button-frames.html`; the capture is
 * `.local/cards-shots/parity/tools/button-frames.mjs`. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import ChoiceCards from "../src/components/ui-cards/components/ChoiceCards";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Phase = "idle" | "busy" | "done";
declare global {
  interface Window {
    uc: { phase: (next: Phase) => void; pick: () => void };
  }
}

const OPTIONS = [
  { value: "lindenhof", title: "The Lindenhof", meta: "Altstadt · 0.3 mi from Marienplatz", price: "£612", description: "Free cancellation" },
  { value: "isarblick", title: "Hotel Isarblick", meta: "Au-Haidhausen · riverside", price: "£489", description: "Breakfast included" },
];

function Frames() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    window.uc = { phase: setPhase, pick: () => setValue("isarblick") };
    document.body.setAttribute("data-frames-ready", "true");
  }, []);
  return (
    <div style={{ maxWidth: 720, margin: "24px auto", padding: "0 16px" }}>
      <div className="ui-card uc-mount uc-frame" data-ui-cards="mount" data-state="open">
        <ChoiceCards
          id="stays"
          onAction={() => setPhase("busy")}
          readOnly={false}
          density="comfortable"
          live
          sending={phase === "busy" ? "choose" : undefined}
          answered={phase === "done" ? "choose" : undefined}
          options={OPTIONS}
          value={value}
          onChange={(next) => setValue(typeof next === "string" ? next : null)}
          variant="mutuallyExclusive"
          columns={2}
          action={{ event: { name: "choose" } }}
          chooseLabel="Book"
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Frames />
  </StrictMode>,
);
