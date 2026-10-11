/**
 * The headless gates' mount: the sample card on the real surface, interactive,
 * with every press logged where the gate script can read it, and a button
 * that adds a second card the way one arrives after load (DECISIONS 41), so
 * the entrance can be measured frame by frame. Reached only through the built
 * chunk (host/cards-chunk.ts) by gates/serve-dist.mjs.
 *
 * A chunk of its own, which the chat never loads: the cards chunk opens it
 * with a dynamic import and hands it the surface, the entrance and the
 * catalogue's version, so nothing here imports the cards chunk. A static
 * import of it from here would make the cards chunk a shared chunk with
 * minified export names, and the gates' boot script could no longer call
 * `mountGateSurface` by name (planning/ui-cards/lanes/chart.md, room.md).
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { CardEntrance as Entrance } from "../../chat/CardEntrance";
import type { UiEvent } from "../../components/contract";
import type Surface from "../../UiSurface";
import type * as Canon from "../canon";
import { sampleCard } from "./sample";

export type GateCanon = Pick<typeof Canon, "A2UI_VERSION" | "CATALOGUE_ID" | "CATALOGUE_VERSION">;

/** What the cards chunk hands the page. */
export type GatePieces = { UiSurface: typeof Surface; CardEntrance: typeof Entrance; canon: GateCanon };

function GatePage({ UiSurface, CardEntrance, canon }: GatePieces) {
  const [log, setLog] = useState<string[]>([]);
  const [second, setSecond] = useState(false);
  // Built once, so each surface keeps its card across the page's renders.
  const [[first, later]] = useState(() => {
    const card = sampleCard(canon);
    return [card, { ...card, uiId: "ui_gatesamplecard000001", title: "A second card, arriving later" }] as const;
  });
  const onAction = (event: UiEvent) => setLog((lines) => [...lines, `${event.name} ${JSON.stringify(event.context ?? {})}`]);
  return (
    <div data-gate="page" style={{ padding: 12, boxSizing: "border-box", width: "100%", minWidth: 0 }}>
      <CardEntrance animate={false}>
        <UiSurface card={first} readOnly={false} live onAction={onAction} />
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
            <UiSurface card={later} readOnly={false} live onAction={onAction} />
          </CardEntrance>
        </div>
      ) : null}
    </div>
  );
}

export function mountGatePage(element: HTMLElement, pieces: GatePieces): void {
  createRoot(element).render(<GatePage {...pieces} />);
}
