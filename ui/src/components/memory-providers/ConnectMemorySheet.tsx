import { useEffect, useId, useMemo, useRef, useState } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  type AccountSpace,
  type ConnectedMemory,
  type MemoryAccess,
  type MemoryAccount,
} from "@/gateway/memoryAccountsApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { spaceSaveFacts } from "@/lib/memory-providers";
import { updateReason } from "@/lib/memory-space-level";
import { AccessChoices, SpaceDescription } from "./space-choice";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

/**
 * Connect a memory from an account (memory-space-providers, section 03): pick
 * one of its spaces (a fold space, or a project on a Fold Community server),
 * the projects it is used in or every project, and whether agents only use it
 * or may update it too. The runtime proves the space with the account's key
 * before anything is saved. Passing `memory` edits that connection instead:
 * its space stays, and its projects and access change.
 */
export function ConnectMemorySheet({
  account,
  memory,
  onClose,
  onConnected,
}: {
  /** The account to connect a memory from; null closes the sheet. */
  account: Pick<MemoryAccount, "id" | "name" | "takesSaves" | "savesFromAgents" | "providerName"> & { bills?: MemoryAccount["bills"] } | null;
  /** A connected memory to edit rather than a new one. */
  memory?: ConnectedMemory | null;
  onClose: () => void;
  onConnected: (memory: ConnectedMemory) => void;
}) {
  const open = account !== null;
  return (
    <Sheet open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetContent
        side="right"
        scrolls
        className="w-full sm:max-w-md"
        bodyClassName="flex flex-col [--window-band:4.75rem] [&_[data-sheet-close]]:flex [&_[data-sheet-close]]:h-11 [&_[data-sheet-close]]:w-11 [&_[data-sheet-close]]:items-center [&_[data-sheet-close]]:justify-center"
      >
        {account ? (
          <ConnectMemoryForm
            key={`${account.id} ${memory?.sourceId ?? ""}`}
            account={account}
            memory={memory ?? null}
            onDone={(connected) => {
              onConnected(connected);
              onClose();
            }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function ConnectMemoryForm({
  account,
  memory,
  onDone,
}: {
  account: Pick<MemoryAccount, "id" | "name" | "takesSaves" | "savesFromAgents" | "providerName"> & { bills?: MemoryAccount["bills"] };
  memory: ConnectedMemory | null;
  onDone: (memory: ConnectedMemory) => void;
}) {
  const gateway = useGateway();
  const { projects } = useProject();
  const [spaces, setSpaces] = useState<AccountSpace[] | null | undefined>(memory ? null : undefined);
  const [spaceError, setSpaceError] = useState<string | null>(null);
  const [space, setSpace] = useState<string>(memory?.space ?? "");
  const [everyProject, setEveryProject] = useState(memory?.everyProject ?? false);
  const [chosen, setChosen] = useState<string[]>(memory?.projectIds ?? []);
  const [access, setAccess] = useState<MemoryAccess>(memory?.access ?? "use");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { spaces: useId(), scope: useId(), access: useId() };
  const billable = billingCanCost(account.bills);

  // The spaces are read once per account: a client object that changes identity between renders must not read them in a loop.
  const gatewayRef = useRef(gateway);
  gatewayRef.current = gateway;
  useEffect(() => {
    if (memory) return;
    let live = true;
    memoryAccountsApi
      .spaces(gatewayRef.current, account.id)
      .then(({ spaces: found }) => live && setSpaces(found))
      .catch((err) => {
        if (!live) return;
        setSpaces(null);
        setSpaceError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      live = false;
    };
  }, [account.id, memory]);

  // Use and update is open only at the level the picked space is held at; picking a space that closes it falls back to Use.
  const picked = spaces?.find((entry) => entry.id === space);
  const level = picked?.level ?? memory?.held?.level;
  // A repository space takes its writers' notes whatever the account's memories take.
  const saves = spaceSaveFacts(account, picked ?? memory);
  const effectiveAccess: MemoryAccess = updateReason(saves, level) ? "use" : access;
  const ready = Boolean(space) && (everyProject || chosen.length > 0) && !busy;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      // Choosing use and update in every project here is the operator's own yes to it (the attach path asks for one).
      const request = {
        projects: chosen,
        everyProject,
        access: effectiveAccess,
        ...(everyProject && effectiveAccess === "update" ? { confirmGlobalWrite: true } : {}),
      };
      const answer = memory
        ? await memoryAccountsApi.updateConnection(gateway, { source: memory.sourceId, ...request })
        : await memoryAccountsApi.connect(gateway, {
            account: account.id,
            space,
            title: spaces?.find((entry) => entry.id === space)?.title,
            ...request,
          });
      toast.success(memory ? `Updated ${answer.memory.name}.` : `Connected ${answer.memory.name}.`);
      onDone(answer.memory);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6" data-connect-memory={account.id}>
      <SheetHeader className="space-y-1.5 pr-12 text-left">
        <SheetTitle className="[overflow-wrap:anywhere]">{memory ? `Where ${memory.name} is used` : `Connect a memory from ${account.name}`}</SheetTitle>
        <SheetDescription>
          {memory
            ? "Choose the projects it is used in, and whether agents may save to it."
            : "Choose one of its spaces, the projects it is used in, and whether agents may save to it."}
        </SheetDescription>
      </SheetHeader>

      {memory ? null : (
        <fieldset className="space-y-2" aria-labelledby={ids.spaces}>
          <legend id={ids.spaces} className="text-sm font-medium text-foreground">
            Space
          </legend>
          {spaces === undefined ? (
            <div aria-busy="true" className="space-y-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : spaces === null ? (
            <p role="alert" className="text-sm text-destructive">
              {spaceError}
            </p>
          ) : spaces.length === 0 ? (
            <p className="text-sm text-muted-foreground">This account can reach no spaces yet.</p>
          ) : (
            <RadioGroup value={space} onValueChange={setSpace} className="space-y-1.5">
              {spaces.map((entry) => (
                <Label
                  key={entry.id}
                  className={cn(
                    "flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-border p-3 font-normal",
                    space === entry.id && "border-primary/50 bg-primary/5",
                  )}
                >
                  <RadioGroupItem value={entry.id} className="mt-0.5" />
                  <SpaceDescription space={entry} billable={billable} />
                </Label>
              ))}
            </RadioGroup>
          )}
        </fieldset>
      )}

      <fieldset className="space-y-2" aria-labelledby={ids.scope}>
        <legend id={ids.scope} className="text-sm font-medium text-foreground">
          Used in
        </legend>
        <Label className="flex min-h-11 cursor-pointer items-center gap-3 font-normal">
          <Checkbox checked={everyProject} onCheckedChange={(next) => setEveryProject(next === true)} />
          <span className="text-sm">All projects</span>
        </Label>
        {everyProject ? null : (
          <ProjectChoices projects={projects} chosen={chosen} onChange={setChosen} />
        )}
      </fieldset>

      <fieldset className="space-y-2" aria-labelledby={ids.access}>
        <legend id={ids.access} className="text-sm font-medium text-foreground">
          Agents may
        </legend>
        <AccessChoices
          value={effectiveAccess}
          onChange={setAccess}
          account={saves}
          level={level}
        />
      </fieldset>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-auto flex justify-end gap-2">
        <Button type="button" disabled={!ready} onClick={() => void submit()} className="[@media(pointer:coarse)]:min-h-11">
          {busy ? "Saving…" : memory ? "Save" : "Connect"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The projects a memory is used in: the shared search over a list that
 * scrolls, the chosen ones first, so an instance with two hundred projects
 * is one word away from the one it wants.
 */
export function ProjectChoices({
  projects,
  chosen,
  onChange,
}: {
  projects: ReadonlyArray<{ id: string; name: string }>;
  chosen: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matching = projects.filter((project) => words.every((word) => project.name.toLowerCase().includes(word)));
    return [
      ...matching.filter((project) => chosen.includes(project.id)),
      ...matching.filter((project) => !chosen.includes(project.id)),
    ];
  }, [chosen, projects, query]);
  return (
    <div className="space-y-2" data-connect-memory-projects>
      <ShellSearchField
        type="text"
        role="searchbox"
        enterKeyHint="search"
        value={query}
        onChange={setQuery}
        placeholder="Search projects"
        aria-label="Search projects"
      />
      <QuietScroller frameClassName="max-h-72" className="space-y-0.5 overflow-y-auto overscroll-contain">
        {shown.map((project) => (
          <Label key={project.id} className="flex min-h-11 cursor-pointer items-center gap-3 font-normal">
            <Checkbox
              checked={chosen.includes(project.id)}
              onCheckedChange={(next) =>
                onChange(next === true ? [...chosen, project.id] : chosen.filter((id) => id !== project.id))
              }
            />
            <span className="min-w-0 truncate text-sm">{project.name}</span>
          </Label>
        ))}
        {shown.length === 0 ? <p className="py-2 text-sm text-muted-foreground">No project matches.</p> : null}
      </QuietScroller>
      {chosen.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {chosen.length === 1 ? "1 project chosen" : `${chosen.length} projects chosen`}
        </p>
      ) : null}
    </div>
  );
}
