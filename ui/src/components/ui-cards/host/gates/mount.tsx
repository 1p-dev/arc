/**
 * The headless gates' mount: the sample card on the real surface, interactive,
 * with every press logged where the gate script can read it, and a button
 * that adds a second card the way one arrives after load (DECISIONS 41), so
 * the entrance can be measured frame by frame. Reached only through the built
 * chunk (host/cards-chunk.ts) by gates/serve-dist.mjs.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CardEntrance } from "../../chat/CardEntrance";
import type { UiEvent } from "../../components/contract";
import UiSurface from "../../UiSurface";
import { SAMPLE_CARD } from "./sample";

const SECOND_CARD = { ...SAMPLE_CARD, uiId: "ui_gatesamplecard000001", title: "A second card, arriving later" };

function GatePage() {
  const [log, setLog] = useState<string[]>([]);
  const [second, setSecond] = useState(false);
  const onAction = (event: UiEvent) => setLog((lines) => [...lines, `${event.name} ${JSON.stringify(event.context ?? {})}`]);
  return (
    <div data-gate="page" style={{ padding: 12, boxSizing: "border-box", width: "100%", minWidth: 0 }}>
      <CardEntrance animate={false}>
        <UiSurface card={SAMPLE_CARD} readOnly={false} live onAction={onAction} />
      </CardEntrance>
      <ol data-gate="log" style={{ margin: "12px 0 0", paddingLeft: 20 }}>
        {log.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ol>
      <button type="button" data-gate="add-card" onClick={() => setSecond(true)} style={{ marginTop: 12 }}>
        Add a card
      </button>
      {second ? (
        <div data-gate="second" style={{ marginTop: 12 }}>
          <CardEntrance animate>
            <UiSurface card={SECOND_CARD} readOnly={false} live onAction={onAction} />
          </CardEntrance>
        </div>
      ) : null}
    </div>
  );
}

export function mountGateSurface(element: HTMLElement): void {
  createRoot(element).render(<GatePage />);
}
