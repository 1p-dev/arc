import { useState } from "react";
import { CircleArrowDown, CircleArrowUp, PowerOff } from "lucide-react";
import { purposeInSentence, ROUTING_COPY, turnOffFor } from "@/components/routing-list/copy";
import type { RoutingPlace } from "@/components/routing-list/types";
import { RowOptionTile, RowOptionsButton } from "@/components/row-options/RowOptions";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";

/**
 * A row's options on a kind's page (Frank, 2026-11-15: "lets remove 'use
 * automatically' and put it ... in an options dropdown like have on
 * accounts"), the Accounts rows' own trigger and panel, with two tiles side by
 * side:
 *
 * - **Use automatically** (below the line) or **Stop using automatically**
 *   (above it): the move the row's button made. The list hands it to the page,
 *   which asks before a row that can bill and writes the one switch, as it
 *   always has (`kind-moves.ts`).
 * - **Turn off for <use>** (Frank, 2026-11-15: "a 'turn off' or something - so
 *   you can stop it being in the 'only when you pick it' list", then "'open
 *   account' is not what i meant, i want the ability to switch it off from
 *   there"): the model leaves both lists for this kind alone and serves nothing
 *   here, picked or not. No confirm: it is undone from the page's Turned off
 *   section (`TurnedOffRows`). Its other kinds are untouched. When something
 *   else stops with it (`turnOffNote`), the panel says so in plain sight, since
 *   a tile's own description is only its tooltip.
 */
export function KindRowOptions({
  row,
  place,
  use,
  onAcross,
  onTurnOff,
  turnOffNote,
  disabled,
}: {
  row: PurposeListRow;
  place: RoutingPlace;
  /** What the kind is used for, as the pages name it: "Making images". */
  use: string;
  /** Moves the row across the line (the list's own move, so the page asks and writes as for a drag). */
  onAcross: () => void;
  /** Turns the row off for this kind (the page writes the switch). */
  onTurnOff: () => void;
  /** What else stops when the row is turned off, said under the tiles before it is pressed. */
  turnOffNote?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const lower = place === "notRoutable";

  const across = () => {
    setOpen(false);
    onAcross();
  };
  const turnOff = () => {
    setOpen(false);
    onTurnOff();
  };

  const move = lower ? ROUTING_COPY.useAutomatically : ROUTING_COPY.stopUsingAutomatically;
  return (
    <RowOptionsButton
      label={`Options: ${row.name}`}
      title={`${move}, or turn it off for ${purposeInSentence(use)}`}
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
    >
      {lower ? (
        <RowOptionTile
          icon={CircleArrowUp}
          tone="primary"
          title={ROUTING_COPY.useAutomatically}
          description="Arc may pick it by itself, after the rows used automatically. One that can add to a bill asks first."
          onClick={across}
        />
      ) : (
        <RowOptionTile
          icon={CircleArrowDown}
          title={ROUTING_COPY.stopUsingAutomatically}
          description="It moves below the line and is used only when you or a call picks it."
          onClick={across}
        />
      )}
      <RowOptionTile
        icon={PowerOff}
        title={turnOffFor(use)}
        description={`Never used for ${purposeInSentence(use)}, even when picked. It moves to Turned off at the foot of the page, where you can turn it back on. Its other uses stay as they are.`}
        onClick={turnOff}
      />
      {turnOffNote ? (
        <p className="col-span-2 px-1.5 pb-1 pt-1.5 text-xs text-muted-foreground" data-turn-off-note>
          {turnOffNote}
        </p>
      ) : null}
    </RowOptionsButton>
  );
}
