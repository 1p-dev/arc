import { useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { FRAME_SCROLLER } from "@/components/add-account/frame";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  useRefreshMemoryAccounts,
  type AccountSpace,
  type MemoryAccess,
  type MemoryAccount,
  type SpaceReachedHere,
} from "@/gateway/memoryAccountsApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { spaceSaveFacts } from "@/lib/memory-providers";
import { cn } from "@/lib/utils";
import { ProjectChoices } from "./ConnectMemorySheet";
import { AccessChoices, SpaceDescription } from "./space-choice";

type Pick = { ticked: boolean; everyProject: boolean; projects: string[]; access: MemoryAccess };
type Outcome = { state: "connected" } | { state: "refused"; message: string };

const FRESH: Pick = { ticked: false, everyProject: false, projects: [], access: "use" };

/**
 * What already reaches a space here, as a line: a memory connected from an account is said as that; any other
 * source is said in the words the runtime would refuse connecting the space with, which name the source and the
 * one step that removes it. Undefined for a memory kept to be connected again, which this step can connect.
 */
function reachedLine(twin: SpaceReachedHere | undefined): string | undefined {
  if (twin?.account) return `Connected here as ${twin.name} (${twin.ref}), from ${twin.account.name}.`;
  return twin && "refusal" in twin ? twin.refusal : undefined;
}

/**
 * The step between a memory account's key and its last step (memory-space-providers, section 08, "From
 * the UI"): the spaces the key reaches, listed from the answer `memory_accounts.add` already gave, so adding
 * an account and connecting its spaces are one visit. Each space has a tick, the projects it is used in
 * (or every project) and Use or Use and update; a space that is reached here already is shown as that and
 * cannot be ticked. A memory kept here with its places is connected again with them, so it asks for no projects
 * and no access. Continue connects the ticked ones, one call each: a refusal shows on its row and the rest
 * go on, and nothing moves on until every ticked space is connected or the operator skips. Skip connects
 * nothing.
 */
export function MemorySpacesStep({
  account,
  spaces,
  onNext,
  onBusyChange,
  close,
  notice,
}: {
  account: MemoryAccount;
  spaces: AccountSpace[];
  onNext: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** The dialog's close button, beside the title. */
  close?: ReactNode;
  /** Above the spaces: the memories the key did not reach, when it was added again with a new one. */
  notice?: ReactNode;
}) {
  const gateway = useGateway();
  const { projects } = useProject();
  const refreshAccounts = useRefreshMemoryAccounts();
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const billable = billingCanCost(account.bills);

  const pickOf = (id: string) => picks[id] ?? FRESH;
  const change = (id: string, next: Partial<Pick>) => setPicks((all) => ({ ...all, [id]: { ...(all[id] ?? FRESH), ...next } }));
  const waiting = spaces.filter((space) => pickOf(space.id).ticked && outcomes[space.id]?.state !== "connected");
  const incomplete = waiting.filter((space) => !space.keeps && !pickOf(space.id).everyProject && pickOf(space.id).projects.length === 0);

  const connect = async () => {
    setBusy(true);
    onBusyChange?.(true);
    let refused = 0;
    for (const space of waiting) {
      const pick = pickOf(space.id);
      try {
        if (space.keeps) {
          await memoryAccountsApi.connectAgain(gateway, { account: account.id, space: space.id });
        } else {
          await memoryAccountsApi.connect(gateway, {
            account: account.id,
            space: space.id,
            title: space.title,
            projects: pick.projects,
            everyProject: pick.everyProject,
            access: pick.access,
            // Ticking use and update in every project is the operator's own yes to it.
            ...(pick.everyProject && pick.access === "update" ? { confirmGlobalWrite: true } : {}),
          });
        }
        setOutcomes((all) => ({ ...all, [space.id]: { state: "connected" } }));
      } catch (error) {
        refused += 1;
        setOutcomes((all) => ({
          ...all,
          [space.id]: { state: "refused", message: error instanceof Error ? error.message : String(error) },
        }));
      }
    }
    refreshAccounts();
    setBusy(false);
    onBusyChange?.(false);
    if (refused === 0) onNext();
  };

  const keptFor = ({ everyProject, projectIds }: NonNullable<AccountSpace["keeps"]>) =>
    [
      ...(everyProject ? ["every project"] : []),
      ...projectIds.map((id) => projects.find((project) => project.id === id)?.name ?? id),
    ].join(", ");
  const retrying = Object.values(outcomes).some((outcome) => outcome.state === "refused");
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-memory-spaces-step={account.id}>
      <div className="flex shrink-0 items-start justify-between gap-4 px-[var(--add-account-gutter,1.5rem)] pt-5">
        <DialogHeader className="min-w-0 space-y-2 text-left">
          <DialogTitle className="text-xl font-semibold leading-8">
            {spaces.length === 1 ? `${account.name} reaches 1 space` : `${account.name} reaches ${spaces.length} spaces`}
          </DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            Tick the ones to connect to your projects, or skip this and connect them later from the Memories page.
          </DialogDescription>
        </DialogHeader>
        {close}
      </div>
      <QuietScroller frameClassName="flex-1" className={`px-[var(--add-account-gutter,1.5rem)] py-5 ${FRAME_SCROLLER}`}>
        {notice ? <div className="mb-4">{notice}</div> : null}
        <div className={SECTION_LIST_CLASS}>
        {spaces.map((space) => {
          const pick = pickOf(space.id);
          const outcome = outcomes[space.id];
          const here = reachedLine(space.connectedHere?.[0]);
          const connected = outcome?.state === "connected";
          return (
            <div
              key={space.id}
              data-space-row={space.id}
              className={cn(
                "first:rounded-t-xl last:rounded-b-xl",
                // A ticked row is one step of the primary over the list's own surface, opaque so its text stays on solid paint.
                pick.ticked && !connected && "bg-[color-mix(in_srgb,hsl(var(--primary))_5%,hsl(var(--card)))]",
              )}
            >
              {here ? (
                <div className="flex items-start gap-3 p-3">
                  <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <SpaceDescription space={space} billable={billable} />
                    <p className="text-xs text-muted-foreground" data-space-reached>
                      {here}
                    </p>
                  </div>
                </div>
              ) : connected ? (
                <div className="flex items-start gap-3 p-3">
                  <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <SpaceDescription space={space} billable={billable} />
                    <p className="text-xs text-muted-foreground">Connected.</p>
                  </div>
                </div>
              ) : (
                <>
                  <Label className="flex min-h-11 cursor-pointer items-start gap-3 p-3 font-normal">
                    <Checkbox
                      checked={pick.ticked}
                      disabled={busy}
                      className="mt-0.5"
                      aria-label={`Connect ${space.title}`}
                      onCheckedChange={(next) => change(space.id, { ticked: next === true })}
                    />
                    <SpaceDescription space={space} billable={billable} />
                  </Label>
                  {space.keeps ? (
                    <p className="px-3 pb-3 pl-10 text-xs text-muted-foreground" data-space-keeps>
                      Connecting it again keeps where it is used ({keptFor(space.keeps)}) and what agents may do there.
                    </p>
                  ) : pick.ticked ? (
                    <div className="space-y-4 border-t border-border/60 p-3 pl-10">
                      <fieldset className="space-y-2" disabled={busy}>
                        <legend className="text-sm font-medium text-foreground">Used in</legend>
                        <Label className="flex min-h-11 cursor-pointer items-center gap-3 font-normal">
                          <Checkbox checked={pick.everyProject} onCheckedChange={(next) => change(space.id, { everyProject: next === true })} />
                          <span className="text-sm">All projects</span>
                        </Label>
                        {pick.everyProject ? null : (
                          <ProjectChoices projects={projects} chosen={pick.projects} onChange={(next) => change(space.id, { projects: next })} />
                        )}
                      </fieldset>
                      <fieldset className="space-y-2" disabled={busy}>
                        <legend className="text-sm font-medium text-foreground">Agents may</legend>
                        <AccessChoices
                          name={`access-${space.id}`}
                          value={pick.access}
                          onChange={(next) => change(space.id, { access: next })}
                          account={spaceSaveFacts(account, space)}
                          level={space.level}
                        />
                      </fieldset>
                    </div>
                  ) : null}
                  {outcome?.state === "refused" ? (
                    <p role="alert" className="border-t border-border/60 p-3 text-sm text-destructive" data-space-refused>
                      {outcome.message}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          );
        })}
        </div>
      </QuietScroller>
      {incomplete.length > 0 ? (
        <p className="shrink-0 px-[var(--add-account-gutter,1.5rem)] pb-2 text-xs text-muted-foreground" data-space-incomplete>
          Choose the projects for {incomplete.map((space) => space.title).join(", ")}.
        </p>
      ) : null}
      <DialogFooter className="shrink-0 gap-2 px-[var(--add-account-gutter,1.5rem)] pb-5 pt-1 sm:gap-0">
        <Button type="button" variant="outline" className="[@media(pointer:coarse)]:min-h-11" disabled={busy} onClick={onNext}>
          {retrying || Object.keys(outcomes).length > 0 ? "Skip the rest" : "Skip"}
        </Button>
        <Button
          type="button"
          className="[@media(pointer:coarse)]:min-h-11"
          disabled={busy || waiting.length === 0 || incomplete.length > 0}
          onClick={() => void connect()}
        >
          {busy ? "Connecting…" : waiting.length > 0 ? `Connect ${waiting.length} and continue` : "Connect and continue"}
        </Button>
      </DialogFooter>
    </div>
  );
}
