import { useEffect, useState } from "react";
import { readUsedFor, type UsedForRow } from "@/gateway/accountUsedFor";
import { useGateway } from "@/gateway/hooks";

/**
 * How the selected account bills, for its billing chips in the provider panel and in the account window opened from
 * it: the runtime's Used for answer (`providers.usedFor`), read once per account while the panel is open, and again
 * the next time it opens. A provider with no stored account (Kimi, a keyless Ollama) has no profile id and asks
 * nothing; an account the runtime has no answer for shows no chip, as the account window does.
 */
export function useAccountUses(
  profileId: string | undefined,
  open: boolean,
): { uses: Record<string, UsedForRow[]>; usesFor: (profileId: string | undefined) => UsedForRow[] | undefined } {
  const gw = useGateway();
  const [uses, setUses] = useState<Record<string, UsedForRow[]>>({});

  // A fresh read each time the panel opens: a switch on the Accounts page may have changed how a use bills.
  useEffect(() => {
    if (open) setUses({});
  }, [open]);

  useEffect(() => {
    if (!open || !profileId || uses[profileId]) return;
    let cancelled = false;
    readUsedFor(gw, profileId).then(
      (answer) => {
        if (!cancelled && answer) setUses((current) => ({ ...current, [profileId]: answer.rows }));
      },
      () => {
        /* no answer: no chip, never a guess */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gw, open, profileId, uses]);

  return { uses, usesFor: (id) => (id ? uses[id] : undefined) };
}
