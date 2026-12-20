import { useEffect, useRef, useState } from "react";
import { readUsedFor, type UsedForRow } from "@/gateway/accountUsedFor";
import { useGateway } from "@/gateway/hooks";

/**
 * How the selected account bills, for its billing chips in the provider panel and in the account window opened from
 * it: the runtime's Used for answer (`providers.usedFor`), read once per account while the panel is open, and refreshed
 * the next time it opens without clearing the last known badges while the refresh is in flight. A provider with no
 * stored account (Kimi, a keyless Ollama) has no profile id and asks nothing; an account the runtime has no answer for
 * shows no chip, as the account window does.
 */
export function useAccountUses(
  profileId: string | undefined,
  open: boolean,
): { uses: Record<string, UsedForRow[]>; usesFor: (profileId: string | undefined) => UsedForRow[] | undefined } {
  const gw = useGateway();
  const [uses, setUses] = useState<Record<string, UsedForRow[]>>({});
  const fetchedThisOpenRef = useRef<Set<string>>(new Set());
  const lastGwRef = useRef(gw);

  // Re-read each account once per panel open (a switch on the Accounts page may have changed how a use bills),
  // keeping the last known rows visible while the refresh runs so reopening never flashes or shifts the badge row.
  if ((!open || lastGwRef.current !== gw) && fetchedThisOpenRef.current.size > 0) {
    fetchedThisOpenRef.current.clear();
  }
  lastGwRef.current = gw;

  useEffect(() => {
    if (!open || !profileId || fetchedThisOpenRef.current.has(profileId)) return;
    let cancelled = false;
    readUsedFor(gw, profileId).then(
      (answer) => {
        if (cancelled) return;
        fetchedThisOpenRef.current.add(profileId);
        if (answer) setUses((current) => ({ ...current, [profileId]: answer.rows }));
      },
      () => {
        /* no answer: keep last known or no chip, never a guess */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gw, open, profileId]);

  return { uses, usesFor: (id) => (id ? uses[id] : undefined) };
}
