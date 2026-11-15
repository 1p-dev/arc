import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleArrowDown, CircleArrowUp, Plug } from "lucide-react";
import { ROUTING_COPY } from "@/components/routing-list/copy";
import type { RoutingPlace } from "@/components/routing-list/types";
import { RowOptionTile, RowOptionsButton } from "@/components/row-options/RowOptions";
import { useGateway } from "@/gateway/hooks";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { loadProviderAccounts } from "@/gateway/providerAccounts";
import { accountPath, needsNoAccount } from "./kind-rows";

/**
 * A row's options on a kind's page (Frank, 2026-11-15: "lets remove 'use
 * automatically' and put it ... in an options dropdown like have on
 * accounts"), the Accounts rows' own trigger and panel: the move across the
 * line, then the way to the row's account.
 *
 * - **Use automatically** (below the line) and **Stop using automatically**
 *   (above it) are the move the row's button made: the list hands it to the
 *   page, which asks before a row that can bill and writes the one switch, as
 *   it always has (`kind-moves.ts`).
 * - **Open account**, last, when the row's provider has an Accounts entry:
 *   the page opens on that provider's connection, its Used for panel open. A
 *   provider that needs no account (`needsNoAccount`) has none.
 */
export function KindRowOptions({
  row,
  place,
  onAcross,
  disabled,
}: {
  row: PurposeListRow;
  place: RoutingPlace;
  /** Moves the row across the line (the list's own move, so the page asks and writes as for a drag). */
  onAcross: () => void;
  disabled?: boolean;
}) {
  const gateway = useGateway();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const lower = place === "notRoutable";
  const withAccount = !needsNoAccount(row);

  const across = () => {
    setOpen(false);
    onAcross();
  };
  const openAccount = async () => {
    setOpen(false);
    // The connections are cached for a minute (the header reads them too); without them the link is the page itself.
    const accounts = await loadProviderAccounts(gateway).catch(() => null);
    navigate(accountPath(accounts, row.provider));
  };

  const move = lower ? ROUTING_COPY.useAutomatically : ROUTING_COPY.stopUsingAutomatically;
  return (
    <RowOptionsButton
      label={`Options: ${row.name}`}
      title={withAccount ? `${move}, or open its account` : move}
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
    >
      {lower ? (
        <RowOptionTile
          icon={CircleArrowUp}
          tone="primary"
          title={ROUTING_COPY.useAutomatically}
          description="Player One may pick it by itself, after the rows used automatically. One that can add to a bill asks first."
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
      {withAccount ? (
        <RowOptionTile
          icon={Plug}
          title={ROUTING_COPY.openAccount}
          description="Its account on the Accounts page: its sign-in, what it is used for and how it bills."
          onClick={() => void openAccount()}
        />
      ) : null}
    </RowOptionsButton>
  );
}
