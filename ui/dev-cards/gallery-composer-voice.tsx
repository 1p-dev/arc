/**
 * The composer's voice controls in each of their states (Frank, 7 Dec 2026 16:07: "the voice button on the chat input -
 * the rounded borders are not squirkles.. they're round"): the real `DictationMicButton` (desktop split mic and arrow,
 * off, Continue listening on, its menu open; the phone mic, off and on) and the real `DictationVuPill` while listening
 * during the "Sending…" countdown, and the `DictationNotice` after a hands-free pause or the 5-minute cap, each beside the real attach and send buttons so their corners can be compared.
 * The full composer is in `gallery-chat-settings.html`. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-composer-voice.html`; `gallery-composer-voice.shoot.mjs` shoots both. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUp, Paperclip } from "lucide-react";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DictationMicButton, DictationNotice, DictationVuPill } from "../src/components/chat/DictationControls";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const noop = () => {};
const levels = (bars: Float32Array) => {
  for (let i = 0; i < bars.length; i += 1) bars[i] = 0.25 + 0.6 * Math.abs(Math.sin(i * 0.9));
  return 0.5;
};

/**
 * A stand-in for a composer neighbour (attach, send): their shape classes in `composer.tsx` (`h-8 w-8 rounded-full`, no
 * corner opt-out) on their hover fill, so the corner shape shows on a filled face. The real ones are in the full composer.
 */
function Neighbour({ children }: { children: ReactNode }) {
  return (
    <span
      data-neighbour
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-foreground"
    >
      {children}
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4">
      <span className="w-48 shrink-0 text-xs text-muted-foreground">{label}</span>
      <div data-composer-actions className="flex items-center gap-1">
        <Neighbour>
          <Paperclip className="h-4 w-4" />
        </Neighbour>
        {children}
        <Neighbour>
          <ArrowUp className="h-4 w-4" />
        </Neighbour>
      </div>
    </div>
  );
}

const session = { dictationId: "d", mode: "live" as const, provider: "xai", providerName: "xAI", model: "grok-voice-transcribe-2.0" };

function Gallery() {
  return (
    <div className="flex min-h-[100dvh] flex-col gap-5 bg-background p-6 text-foreground">
      <Row label="Mic, at rest">
        <DictationMicButton mode="dictate" phone={false} continueListeningEnabled={false} optionsOpen={false} onStart={noop} onOpenOptions={noop} />
      </Row>
      <Row label="Mic, menu open">
        <DictationMicButton mode="dictate" phone={false} continueListeningEnabled={false} optionsOpen onStart={noop} onOpenOptions={noop} />
      </Row>
      <Row label="Mic, Continue listening on">
        <DictationMicButton mode="dictate" phone={false} continueListeningEnabled optionsOpen={false} onStart={noop} onOpenOptions={noop} />
      </Row>
      <Row label="Phone mic, Continue listening on">
        <DictationMicButton mode="dictate" phone continueListeningEnabled optionsOpen={false} onStart={noop} onOpenOptions={noop} />
      </Row>
      <Row label="Listening">
        <DictationVuPill phase="listening" session={session} phone={false} continueListeningActive sampleLevels={levels} onCancel={noop} onStop={noop} />
      </Row>
      <Row label="Sending countdown">
        <DictationVuPill phase="listening" session={session} phone={false} continueListeningActive autoSendCountdownActive sampleLevels={levels} onCancel={noop} onStop={noop} />
      </Row>
      <Row label="Paused at the hands-free cap">
        <DictationNotice kind="paused" onClick={noop} />
      </Row>
      <Row label="Stopped at the 5-minute limit">
        <DictationNotice kind="max-duration" onClick={noop} />
      </Row>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider>
      <Gallery />
    </TooltipProvider>
  </StrictMode>,
);
document.body.dataset.galleryReady = "1";
