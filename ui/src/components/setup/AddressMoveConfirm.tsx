import { useId } from "react";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { AddressAlsoMoves } from "@/lib/routerAddress";

/**
 * Before a router's address changes: the address is the router's, not one account's, so saving a new address sends the
 * keys of the router's other accounts to the new address and unlinks the old router's management key so it is never
 * sent to the new host (G29). When the stored address is masked (`***`), the card cannot tell whether the typed
 * address differs from the stored one, so it states the effect conditionally.
 */
export function AddressMoveConfirm({
  moves,
  maskedAddress,
  checked,
  onChange,
  disabled,
}: {
  moves: AddressAlsoMoves;
  maskedAddress?: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const count = moves.accounts.length;
  const accountKeyPhrase =
    count === 1
      ? `the key of its other account (${moves.accounts[0]})`
      : `the keys of its other accounts (${moves.accounts.join(", ")})`;
  const accountCountKeyPhrase =
    count === 1
      ? "the key of the 1 other account behind this router"
      : `the keys of the ${count} other accounts behind this router`;

  const noticeText = maskedAddress
    ? count > 0 && moves.managementKey
      ? `This address is the router's, not this account's alone. If the address is different, saving it also sends ${accountKeyPhrase} to the new address and unlinks the router's management key; link the new router's key after saving.`
      : count > 0
        ? `This address is the router's, not this account's alone. If the address is different, saving it also sends ${accountKeyPhrase} to the new address.`
        : "This address is the router's. If the address is different, saving it unlinks the router's management key so the old key is never sent to the new address; link the new router's key after saving."
    : count > 0 && moves.managementKey
      ? `This address is the router's, not this account's alone. Saving it also sends ${accountKeyPhrase} to the new address. The router's management key is unlinked; link the new router's key after saving.`
      : count > 0
        ? `This address is the router's, not this account's alone. Saving it also sends ${accountKeyPhrase} to the new address.`
        : "This address is the router's. Saving it unlinks the router's management key so the old key is never sent to the new address; link the new router's key after saving.";

  const checkboxLabel = maskedAddress
    ? count > 0 && moves.managementKey
      ? `If different, send ${accountCountKeyPhrase} to the new address and unlink the old management key`
      : count > 0
        ? `If different, send ${accountCountKeyPhrase} to the new address`
        : "Unlink the old management key if this address is different, and save"
    : count > 0 && moves.managementKey
      ? `Also send ${accountCountKeyPhrase} to the new address and unlink the old management key`
      : count > 0
        ? `Also send ${accountCountKeyPhrase} to the new address`
        : "Unlink the old management key and save this address";

  return (
    <Notice tone="warning" compact data-address-also-moves>
      <NoticeText>{noticeText}</NoticeText>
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
          {checkboxLabel}
        </label>
      </div>
    </Notice>
  );
}
