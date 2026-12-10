import { useContext, useEffect, useId, useState } from "react";
import { Copy, FolderOpen } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { OutsideRelayTargetsSection } from "@/components/permissions/OutsideRelayTargetsSection";
import { ApplyDiscardBar } from "@/components/settings/ApplyDiscardBar";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { GatewayContext } from "@/gateway/store";
import { copyText } from "@/lib/copy-text";
import { harnessSettingsDraft, harnessSettingsPatch } from "@/lib/harness-agent-features";
import { accessColumns, HARNESS_ACCESS_OPTIONS, harnessAccessLine } from "@/lib/harness-access";
import type { AgentHarness, HarnessAccess } from "@/lib/harness-agents";
import { harnessChangeTightens, HARNESS_RESTART_NOTE } from "@/lib/harness-tightens";
import { agentsMonitor } from "@/monitors/instances";
import { useHarnessChoices } from "./use-harness-choices";

/** One setting: its label above its control on a phone, beside it from `sm` up. */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";
/** The select's value for Arc's own computer, since an empty value is not one a select takes. */
const OWN_COMPUTER = "__arc__";

type ComputerDraft = { machine: string | null; mayChange: HarnessAccess };

const draftOf = (harness: AgentHarness): ComputerDraft => ({ machine: harness.machine, mayChange: harness.mayChange });

/**
 * Settings > Computer on a harness agent's page: the computer its sessions run on (Arc's own or one paired through
 * Sidekick), its folder, and what it may change: nothing (read only), its folder, or anything. The choice is the
 * runtime's `mayChange`, and the page sends only that, never `reach` or `readOnly`, so the two cannot disagree. The
 * sentence under it says what the limit is where the agent runs: on Arc's own computer the container is the limit,
 * on a paired computer the folder limit holds. This page is the operator's, so it calls `agent.harness.set`
 * directly (an agent asks through `harness_agent_update`, which can raise a card for a wider scope; see the
 * `ui-agents` skill). A change is held as a draft with Apply and Discard.
 */
export function HarnessComputerSection({
  agentId,
  agentName,
  harness,
}: {
  agentId: string;
  agentName?: string;
  harness: AgentHarness;
}) {
  const gw = useContext(GatewayContext);
  const { choices } = useHarnessChoices(agentId, harness);
  const [draft, setDraft] = useState<ComputerDraft>(() => draftOf(harness));
  const [saving, setSaving] = useState(false);
  const hintId = useId();

  // What is saved moved (a save landed, or another page changed it): the draft starts again from it.
  const savedKey = JSON.stringify(draftOf(harness));
  useEffect(() => setDraft(JSON.parse(savedKey) as ComputerDraft), [savedKey]);

  const readOnlyOffered = choices?.readOnly[harness.id] !== false;
  const offered = (value: HarnessAccess) => (choices?.mayChange ? choices.mayChange.includes(value) : true);
  const options = HARNESS_ACCESS_OPTIONS.filter((option) => offered(option.value)).map((option) => ({
    ...option,
    disabled: option.value === "nothing" && !readOnlyOffered,
  }));
  const machines = [...new Set([...(choices?.machines ?? []), ...(harness.machine ? [harness.machine] : [])])];

  const patch = harnessSettingsPatch(harness, { ...harnessSettingsDraft(harness), ...draft });
  const restarts =
    patch !== null &&
    harnessChangeTightens(harness, {
      ...harness,
      machine: draft.machine,
      // The columns of a choice the person changed; a row stored some other way (an older build's) is weighed as it is.
      ...(draft.mayChange !== harness.mayChange ? accessColumns(draft.mayChange) : {}),
    });

  const chooseComputer = (value: string) => {
    const machine = value === OWN_COMPUTER ? null : value;
    // Moving to another computer drops anything to its folder (the runtime's rule), so the draft says so at once;
    // the person chooses Anything again if they want it there.
    setDraft((current) => ({
      machine,
      mayChange: machine !== current.machine && current.mayChange === "anything" ? "folder" : current.mayChange,
    }));
  };

  const apply = async () => {
    if (!gw || !patch) return;
    setSaving(true);
    try {
      const res = await gw.request("agent.harness.set", { agentId, harness: patch });
      if (!res.ok) {
        const refusal = (res.payload as { message?: string } | undefined)?.message ?? res.error?.message;
        throw new Error(refusal ?? "The settings were not saved.");
      }
      agentsMonitor.refresh();
      toast.success("Computer settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const folder = harness.machine ? `Its own folder on ${harness.machine}` : (harness.home ?? "Its folder on Arc's own computer");

  return (
    <section
      aria-labelledby="agent-harness-computer-heading"
      data-agent-harness={harness.id}
      data-harness-part="computer"
      className="space-y-5"
    >
      <SectionHeader
        headingId="agent-harness-computer-heading"
        title="Computer"
        description="Where its sessions run and what they may change."
      />

      <div className="max-w-3xl space-y-5">
        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Runs on</span>
          <div>
            <span className="text-sm text-foreground">{harness.displayName}</span>
            <p className="text-sm text-muted-foreground">To use another harness, make a new agent.</p>
          </div>
        </div>

        <div className={ROW}>
          <span id={`${hintId}-computer-label`} className="text-sm font-medium text-foreground">Computer</span>
          <div className="space-y-1.5">
            <Select value={draft.machine ?? OWN_COMPUTER} onValueChange={chooseComputer} disabled={saving}>
              <SelectTrigger className="h-8 w-full max-w-xs text-xs" aria-labelledby={`${hintId}-computer-label`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={OWN_COMPUTER}>Arc&apos;s own computer</SelectItem>
                {machines.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              {choices && machines.length === 0 ? (
                <>
                  No computers are paired yet. Pair one with Sidekick in{" "}
                  <Link to="/admin/devices" className="underline underline-offset-2 hover:text-foreground">
                    Admin › Devices
                  </Link>
                  .{" "}
                </>
              ) : null}
              Only you can change which computer it runs on.
            </p>
          </div>
        </div>

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Its folder</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <code className="min-w-0 break-all text-sm text-foreground">{folder}</code>
            {!harness.machine && harness.home ? (
              <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 text-xs" onClick={() => copyText(harness.home ?? "", "Folder path")}>
                <Copy className="h-3 w-3" aria-hidden="true" />
                Copy
              </Button>
            ) : null}
            <Link to={`/agents/${agentId}/workspace`} className="inline-flex items-center gap-1 text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground">
              <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              Open in Workspace
            </Link>
          </div>
        </div>

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">What it may change</span>
          <div className="space-y-1.5">
            <SegmentedFilter
              label="What it may change"
              value={draft.mayChange}
              onChange={(mayChange) => setDraft((current) => ({ ...current, mayChange }))}
              describedBy={hintId}
              options={options}
              disabled={saving}
            />
            <p id={hintId} className="text-sm text-muted-foreground">
              {harnessAccessLine(draft.mayChange, draft.machine)}
              {!readOnlyOffered ? ` ${harness.displayName} has no read-only mode, so Nothing is not offered.` : ""}
            </p>
          </div>
        </div>

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Approvals</span>
          <p className="text-sm text-muted-foreground">Its harness&apos;s own permission prompts are approved automatically.</p>
        </div>
      </div>

      {patch ? (
        <ApplyDiscardBar
          onApply={() => void apply()}
          onDiscard={() => setDraft(draftOf(harness))}
          saving={saving}
          note={restarts ? HARNESS_RESTART_NOTE : undefined}
        />
      ) : null}

      <div className="pt-4">
        <OutsideRelayTargetsSection agentId={agentId} agentName={agentName?.trim() || agentId} />
      </div>
    </section>
  );
}
