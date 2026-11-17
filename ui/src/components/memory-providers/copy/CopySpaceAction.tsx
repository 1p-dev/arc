import { useEffect, useMemo, useState } from "react";
import { Upload } from "lucide-react";
import { AddAccountDialog } from "@/components/add-account/AddAccountDialog";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import { useMemoryAccounts } from "@/gateway/memoryAccountsApi";
import { CopySpaceDialog } from "./CopySpaceDialog";

/**
 * **Copy to <provider>** in the header actions of an instance Memory Space's page (memory-space-providers, section
 * 07 and 09). It is there when a memory account's provider declares that it takes a copy (`declares.copiesIn`, read
 * from the runtime's list, never a provider's id), and opens the copy dialog. With no such account it offers to add
 * one first: the Add an account dialog opens on its Memory group, and once an account that takes a copy is in, the
 * copy dialog comes back by itself. When nothing at all takes a copy, the action is not shown.
 */
export function CopySpaceAction({ slug, name }: { slug: string; name: string }) {
  const { data, refresh } = useMemoryAccounts();
  const { projects } = useProject();
  const [copying, setCopying] = useState(false);
  const [adding, setAdding] = useState(false);
  // An account was added from here: the copy opens once the list shows one that takes a copy.
  const [returning, setReturning] = useState(false);

  const copyAccounts = useMemo(() => (data?.accounts ?? []).filter((account) => !account.own && account.declares.copiesIn), [data]);
  const offered = useMemo(() => (data?.providers ?? []).filter((provider) => provider.declares.copiesIn), [data]);
  const providerName = copyAccounts[0]?.providerName ?? offered[0]?.name;
  const projectName = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return (id: string) => names.get(id) ?? id;
  }, [projects]);

  useEffect(() => {
    if (!returning) return;
    setReturning(false);
    if (copyAccounts.length > 0) setCopying(true);
  }, [returning, copyAccounts.length]);

  if (!providerName) return null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-copy-action={slug}
        className="shrink-0 [@media(pointer:coarse)]:min-h-11"
        onClick={() => (copyAccounts.length > 0 ? setCopying(true) : setAdding(true))}
      >
        <Upload className="mr-2 h-4 w-4" />
        Copy to {providerName}
      </Button>
      <CopySpaceDialog
        open={copying}
        onOpenChange={setCopying}
        slug={slug}
        name={name}
        copyAccounts={copyAccounts}
        allAccounts={data?.accounts ?? []}
        memories={data?.memories ?? []}
        projectName={projectName}
        onChanged={() => void refresh()}
      />
      <AddAccountDialog
        open={adding}
        opensOn={{ step: "choose", group: "memory" }}
        onClose={() => setAdding(false)}
        onAdded={() => void refresh().then(() => setReturning(true))}
      />
    </>
  );
}
