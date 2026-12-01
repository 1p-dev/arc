import { useId } from "react";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { AddressAlsoMoves } from "@/lib/routerAddress";

/**
 * Before a router's address changes: the address is the router's, not one account's, so saving it sends the router's
 * other accounts' keys, and its linked management key, to the new address too. This names them and asks once; the
 * card saves only when it is ticked. A confirm, not a gate: the operator may move them all.
 */
export function AddressMoveConfirm({
  moves,
  checked,
  onChange,
  disabled,
}: {
  moves: AddressAlsoMoves;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const parts = [
    ...(moves.accounts.length > 0
      ? [`${moves.accounts.length === 1 ? "its other account" : "its other accounts"} (${moves.accounts.join(", ")})`]
      : []),
    ...(moves.managementKey ? ["the router's management key"] : []),
  ];
  return (
    <Notice tone="warning" compact data-address-also-moves>
      <NoticeText>
        This address is the router's, not this account's alone. Saving it also sends {parts.join(" and ")} to the new
        address.
      </NoticeText>
      <div className="flex items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-foreground [@media(pointer:coarse)]:h-5 [@media(pointer:coarse)]:w-5"
        />
        <label htmlFor={id} className="text-sm leading-snug text-foreground">
          Move them to the new address too
        </label>
      </div>
    </Notice>
  );
}
