import { useState } from "react";
import { Button } from "@/components/ui/button";
import { addProviderLabel, groupForKind, kindsOfGroup, type ProviderGroupId } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import { AddAccountDialog, type AddAccountOpening } from "./AddAccountDialog";

/**
 * A kind's page's way to add a provider: "Add an image provider" under Image
 * Models' list, "Add a voice provider" under Voice's, and so on (the group's
 * words, `provider-groups.ts`). It opens the one Add an account dialog on the
 * kind's group, with the search and the other groups a click away, and the last
 * step lists the page's own kind first. The Memories page passes its group,
 * Memory, since a memory provider serves no routing kind: "Add a memory
 * provider" opens the dialog on Fold Community and Fold.
 */
export function AddProviderButton({
  kind,
  group: ownGroup,
  onChanged,
}: { onChanged?: () => void } & ({ kind: RoutingKind; group?: never } | { kind?: never; group: ProviderGroupId })) {
  const group = ownGroup ?? groupForKind(kind);
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState<AddAccountOpening>({ step: "choose", group });
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="[@media(pointer:coarse)]:min-h-11"
        data-add-provider-button={group}
        onClick={() => {
          setOpening({ step: "choose", group });
          setOpen(true);
        }}
      >
        {addProviderLabel(group)}
      </Button>
      <AddAccountDialog
        open={open}
        opensOn={opening}
        onClose={() => setOpen(false)}
        onConnected={onChanged}
        onAdded={onChanged}
        firstKinds={kind ? [kind, ...kindsOfGroup(group).filter((entry) => entry !== kind)] : undefined}
      />
    </>
  );
}
