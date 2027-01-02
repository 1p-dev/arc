/**
 * Self-hosted update choice dialog gallery: `?mode=upgraded` (default) or `?mode=new`,
 * `&theme=dark` for dark, `&fail=1` to simulate a refused save so the inline error can be
 * measured inside the fixed footer. Nothing here ships; `vite` serves it from `ui/` at
 * `/dev-cards/gallery-updates-choice.html`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { UpdatesChoiceDialog } from "../src/components/updates/UpdatesChoiceDialog";
import type { UpdatesStatusSnapshot } from "../src/gateway/updatesApi";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const mode = params.get("mode") ?? "upgraded";
const failSave = params.get("fail") === "1";

const status: UpdatesStatusSnapshot = {
  installKind: "compose",
  isHosted: false,
  currentArcVersion: "4.1.2",
  currentModelsDate: "2026-12-28T00:00:00Z",
  currentModelsSource: mode === "upgraded" ? "cache" : "bundled",
  currentModelsRevision: 248,
  policy: {
    arc: "off",
    models: "off",
    configuredArc: null,
    configuredModels: null,
    choiceSetAt: null,
    modelsLockedByEnv: false,
    pollingEnabled: false,
  },
  needsChoice: true,
  showChoiceNotice: true,
  choicePromptDismissedCount: 0,
  choicePromptHiddenUntil: null,
  checking: false,
  applyingModels: false,
  lastCheckedAt: null,
  lastError: null,
  lastErrorKind: null,
  pendingArc: null,
  pendingModels: null,
  helper: {
    installed: false,
    status: "not_installed",
    lastRunAt: null,
    rollback: null,
  },
};

function Gallery() {
  const [open, setOpen] = useState(true);
  return (
    <div className="min-h-screen bg-background">
      <UpdatesChoiceDialog
        open={open}
        onOpenChange={setOpen}
        status={status}
        onSave={async () => {
          if (failSave) {
            return {
              ok: false,
              code: "owner_only",
              message: "Only the installation owner can change update settings. Your choice was not saved.",
            };
          }
          return { ok: true, data: status };
        }}
      />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);

void document.fonts.ready.then(() =>
  requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true")),
);
