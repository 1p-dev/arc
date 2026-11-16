import { useState, type ReactNode } from "react";
import { Copy } from "lucide-react";

import type { RowAction } from "@/components/RowActionsMenu";
import type { Team } from "@/gateway/teamsApi";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { DuplicateTeamSheet } from "./DuplicateTeamSheet";

/**
 * Duplicate team, shared by the Teams page's rows and a team's Team actions
 * menu so both offer it in the same words, as `useTeamDelete` does for Delete
 * team. It makes a team, so it follows New team's guard: in All projects it is
 * greyed out with the same reason.
 */
export function useTeamDuplicate(): { action: (team: Team) => RowAction; sheet: ReactNode } {
  const guard = useProjectActionGuard("create");
  const [source, setSource] = useState<Team | null>(null);
  const [open, setOpen] = useState(false);

  const action = (team: Team): RowAction => ({
    key: "duplicate",
    label: "Duplicate team…",
    icon: Copy,
    disabled: guard.disabled,
    ...(guard.reason ? { hint: guard.reason } : {}),
    onSelect: () => {
      if (guard.disabled) return;
      setSource(team);
      setOpen(true);
    },
  });

  return { action, sheet: <DuplicateTeamSheet source={source} open={open} onOpenChange={setOpen} /> };
}
