import { useMemo } from "react";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useMemoryAccounts } from "@/gateway/memoryAccountsApi";
import { useMigrateMemorySpace } from "@/hooks/useMigrateMemorySpace";
import { copyProviderName } from "@/lib/memory-copy";

/**
 * **Copy to <provider>** in the header actions of an instance Memory Space's page (memory-space-providers, sections 07
 * and 09). Moving a space is agent driven: the button opens a chat with main, in the project the page is showing, that
 * has already asked to copy this space there, with the `memory-migration` skill pinned. Main says what goes and what
 * stays, puts the copy to the operator on a card, and reports its end in that chat; with no account that takes a
 * copy, it offers to add one first. The button is there when a provider declares that it takes a copy
 * (`declares.copiesIn`, read from the runtime's list, never a provider's id), and named for it.
 */
export function CopySpaceAction({ slug, name }: { slug: string; name: string }) {
  const { data } = useMemoryAccounts();
  const to = useMemo(() => copyProviderName(data), [data]);
  const { start, busy } = useMigrateMemorySpace({ slug, name }, to ?? "");

  if (!to) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-copy-action={slug}
      disabled={busy}
      className="shrink-0 [@media(pointer:coarse)]:min-h-11"
      onClick={() => void start()}
    >
      <Upload className="mr-2 h-4 w-4" />
      Copy to {to}
    </Button>
  );
}
