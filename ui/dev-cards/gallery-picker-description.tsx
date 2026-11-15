/**
 * The model picker's rows, on their own: the real ModelRow over invented models, so the description line (size, ink,
 * wrapping) can be shot at a desktop and a phone width, light and dark. One row is the highlighted (current) row,
 * which is the dark theme's weakest ground for the muted ink. `?theme=dark`. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-picker-description.html`; `gallery-picker-description.shoot.mjs` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { ModelRow } from "../src/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "../src/components/chat/model-picker/pickerRows";
import type { ModelChoice } from "../src/monitors/hooks";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const BAR = { levels: ["low", "medium", "high", "xhigh", "max"], native: "high", default: "high" };
const model = (id: string, name: string, tagline: string, extra: Partial<ModelChoice> = {}): ModelChoice =>
  ({
    provider: "anthropic",
    id,
    name,
    tagline,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    capabilities: { agentic: "native" },
    effort: BAR,
    connected: true,
    billing: "in_your_plan",
    ...extra,
  }) as ModelChoice;

const OPUS = model("claude-opus-5", "Claude Opus", "Top-tier Claude for demanding reasoning and long-horizon agentic work");
const SONNET = model(
  "claude-sonnet-5",
  "Claude Sonnet",
  "Balanced Claude for everyday coding and analysis, fast enough to stay in the flow of a long conversation with tools",
);
const HAIKU = model("claude-haiku-5", "Claude Haiku", "Small and quick for light tasks", {
  routed: false,
  notRoutable: { level: "model", reason: "model_placed_not_routable" },
});

function Page() {
  useEffect(() => {
    document.body.dataset.galleryReady = "1";
  }, []);
  const rows: Array<[ModelChoice, boolean]> = [
    [OPUS, true],
    [SONNET, false],
    [HAIKU, false],
  ];
  return (
    <div className="min-h-[100dvh] bg-background p-4 text-foreground">
      <div data-gallery-panel className="w-[640px] max-w-full space-y-1 rounded-xl bg-popover p-2 shadow-floating">
        {rows.map(([row, highlighted]) => (
          <ModelRow
            key={row.id}
            model={row}
            facts={modelRowFacts(row, { effectiveModel: null, activeModel: null, routingModel: null, currentRow: null, now: Date.now() })}
            accountKind="subscription"
            expanded={false}
            onToggleExpanded={() => {}}
            highlighted={highlighted}
            onPick={() => {}}
            onApply={() => {}}
            onMoreDetails={() => {}}
            tabStop
            onFocusItem={() => {}}
          />
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
