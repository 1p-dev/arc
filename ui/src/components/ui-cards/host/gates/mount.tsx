/**
 * The headless gates' mount: the sample card on the real surface, interactive,
 * with every press logged where the gate script can read it. Reached only
 * through the built chunk (host/cards-chunk.ts) by gates/serve-dist.mjs.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { UiEvent } from "../../components/contract";
import UiSurface from "../../UiSurface";
import { SAMPLE_CARD } from "./sample";

function GatePage() {
  const [log, setLog] = useState<string[]>([]);
  return (
    <div data-gate="page" style={{ padding: 12, boxSizing: "border-box", width: "100%", minWidth: 0 }}>
      <UiSurface
        card={SAMPLE_CARD}
        readOnly={false}
        live
        onAction={(event: UiEvent) => setLog((lines) => [...lines, `${event.name} ${JSON.stringify(event.context ?? {})}`])}
      />
      <ol data-gate="log" style={{ margin: "12px 0 0", paddingLeft: 20 }}>
        {log.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ol>
    </div>
  );
}

export function mountGateSurface(element: HTMLElement): void {
  createRoot(element).render(<GatePage />);
}
