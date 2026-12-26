import { useContext, useId, useState } from "react";
import { Copy, FolderOpen, Info, TriangleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { OutsideRelayTargetsSection } from "@/components/permissions/OutsideRelayTargetsSection";
import { ApplyDiscardBar } from "@/components/settings/ApplyDiscardBar";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { GatewayContext } from "@/gateway/store";
import { copyText } from "@/lib/copy-text";
import { harnessSettingsDraft, harnessSettingsPatch } from "@/lib/harness-agent-features";
import { accessColumns, HARNESS_ACCESS_OPTIONS, harnessAccessLine } from "@/lib/harness-access";
import type { AgentHarness, HarnessAccess } from "@/lib/harness-agents";
import { chatsLeftBehindNote, computerInWords } from "@/lib/harness-move-words";
import { harnessChangeTightens, HARNESS_RESTART_NOTE } from "@/lib/harness-tightens";
import { agentsMonitor } from "@/monitors/instances";
import { useHarnessChoices } from "./use-harness-choices";

/** One setting: its label above its control on a phone, beside it from `sm` up. */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";
/** The select's value for Arc's own computer, since an empty value is not one a select takes. */
const OWN_COMPUTER = "__arc__";
/** Refusal code returned when a harness signed in on a computer has no paired computer chosen. */
const HARNESS_MACHINE_REQUIRED_CODE = "harness_machine_required";

type ComputerDraft = { machine: string | null; mayChange: HarnessAccess };

type ScopeNarrowedNotice = {
  from: HarnessAccess;
  to: HarnessAccess;
  machine: string;
  reason: string;
  message: string;
};

/** Normalize stored machine values so `""`, `"local"`, and `null` all mean no computer. */
function normalizeMachine(machine: string | null | undefined): string | null {
  const trimmed = typeof machine === "string" ? machine.trim() : "";
  return trimmed === "" || trimmed === "local" ? null : trimmed;
}

const draftOf = (harness: AgentHarness): ComputerDraft => ({
  machine: normalizeMachine(harness.machine),
  mayChange: harness.mayChange,
});

function isHarnessAccess(value: unknown): value is HarnessAccess {
  return value === "nothing" || value === "folder" || value === "anything";
}

function parseScopeNarrowed(payload: unknown): ScopeNarrowedNotice | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = (payload as { scopeNarrowed?: unknown }).scopeNarrowed;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const machine = typeof rec.machine === "string" && rec.machine.trim() ? rec.machine.trim() : null;
  if (!isHarnessAccess(rec.from) || !isHarnessAccess(rec.to) || !machine) return null;
  return {
    from: rec.from,
    to: rec.to,
    machine,
    reason: typeof rec.reason === "string" ? rec.reason : "",
    message: typeof rec.message === "string" ? rec.message : "",
  };
}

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
  const requiresPairedComputer = harness.ownSignIn === true;
  const savedMachine = normalizeMachine(harness.machine);
  const normalizedHarness = savedMachine === harness.machine ? harness : { ...harness, machine: savedMachine };
  const agentLabel = agentName?.trim() || agentId;

  const savedDraft = draftOf(harness);
  const savedKey = JSON.stringify(savedDraft);
  const subjectKey = `${agentId}:${harness.id}`;
  const seedKey = `${subjectKey}:${requiresPairedComputer}:${savedKey}`;

  const [seeded, setSeeded] = useState<{ seedKey: string; subjectKey: string }>(() => ({ seedKey, subjectKey }));
  const [draft, setDraft] = useState<ComputerDraft>(() => savedDraft);
  const [saving, setSaving] = useState(false);
  const [savedNarrowed, setSavedNarrowed] = useState<ScopeNarrowedNotice | null>(null);
  const [machineRefusal, setMachineRefusal] = useState<string | null>(null);
  const hintId = useId();

  // What is saved moved (a save landed, another page changed it, or another agent/harness was opened):
  // reset at render time so no stale draft, refusal, or narrowing notice paints for a frame.
  if (seeded.seedKey !== seedKey) {
    const sameSubject = seeded.subjectKey === subjectKey;
    setSeeded({ seedKey, subjectKey });
    setDraft(savedDraft);
    setMachineRefusal(null);
    setSavedNarrowed((current) =>
      sameSubject && current && savedDraft.machine === current.machine && savedDraft.mayChange === current.to
        ? current
        : null,
    );
  }

  const readOnlyOffered = choices?.readOnly[harness.id] !== false;
  const offered = (value: HarnessAccess) => (choices?.mayChange ? choices.mayChange.includes(value) : true);
  const options = HARNESS_ACCESS_OPTIONS.filter((option) => offered(option.value)).map((option) => ({
    ...option,
    disabled: option.value === "nothing" && !readOnlyOffered,
  }));
  const machines = [
    ...new Set([
      ...(choices?.machines ?? []).map(normalizeMachine).filter((name): name is string => name !== null),
      ...(savedMachine ? [savedMachine] : []),
    ]),
  ];

  const rawPatch = harnessSettingsPatch(normalizedHarness, { ...harnessSettingsDraft(normalizedHarness), ...draft });
  const patch =
    rawPatch && requiresPairedComputer && "machine" in rawPatch && normalizeMachine(rawPatch.machine) === null
      ? (() => {
          const { machine: _omitted, ...rest } = rawPatch;
          return Object.keys(rest).length > 0 ? rest : null;
        })()
      : rawPatch;
  const restarts =
    patch !== null &&
    harnessChangeTightens(normalizedHarness, {
      ...normalizedHarness,
      machine: draft.machine,
      // The columns of a choice the person changed; a row stored some other way (an older build's) is weighed as it is.
      ...(draft.mayChange !== harness.mayChange ? accessColumns(draft.mayChange) : {}),
    });

  // Another computer leaves its chats behind; any other change that ends them lets them go on at their next message.
  const leaves = requiresPairedComputer && savedMachine === null ? null : computerInWords(savedMachine);
  const applyNote =
    draft.machine !== savedMachine
      ? `New chats start on ${computerInWords(draft.machine)}. ${chatsLeftBehindNote(agentLabel, leaves)}`
      : restarts
        ? HARNESS_RESTART_NOTE
        : undefined;

  const movingToPaired = draft.machine !== null && draft.machine !== savedMachine;
  // Moving a coder saved with "Anything" to another paired computer narrows it to "Its folder" unless kept.
  const willNarrowScope = harness.mayChange === "anything" && movingToPaired && draft.mayChange === "folder";

  const chooseComputer = (value: string) => {
    const machine = value === OWN_COMPUTER ? null : normalizeMachine(value);
    if (requiresPairedComputer && machine === null) return;
    setSavedNarrowed(null);
    setMachineRefusal(null);
    setDraft((current) => {
      const targetIsOtherPaired = machine !== null && machine !== savedMachine;
      if (targetIsOtherPaired && harness.mayChange === "anything" && current.mayChange === "anything") {
        return { machine, mayChange: "folder" };
      }
      if (
        !targetIsOtherPaired &&
        harness.mayChange === "anything" &&
        current.mayChange === "folder" &&
        current.machine !== savedMachine
      ) {
        return { machine, mayChange: "anything" };
      }
      return { ...current, machine };
    });
  };

  const apply = async () => {
    if (!gw || !patch) return;
    setSaving(true);
    setMachineRefusal(null);
    try {
      // Omit `mayChange` when accepting a move's automatic narrowing so the runtime narrows it and returns
      // `scopeNarrowed`; send `mayChange: "anything"` explicitly when the person chose to keep Anything on the move.
      const wirePatch = willNarrowScope
        ? { machine: draft.machine }
        : harness.mayChange === "anything" && movingToPaired && draft.mayChange === "anything"
          ? { ...patch, mayChange: "anything" as const }
          : patch;
      if (requiresPairedComputer && "machine" in wirePatch && normalizeMachine(wirePatch.machine) === null) {
        return;
      }
      const res = await gw.request("agent.harness.set", { agentId, harness: wirePatch });
      if (!res.ok) {
        const payload = res.payload as { error?: unknown; code?: unknown; message?: unknown } | undefined;
        const code =
          typeof payload?.error === "string"
            ? payload.error
            : typeof payload?.code === "string"
              ? payload.code
              : typeof res.error?.code === "string"
                ? res.error.code
                : undefined;
        const refusal =
          typeof payload?.message === "string" && payload.message.trim()
            ? payload.message
            : res.error?.message;
        if (code === HARNESS_MACHINE_REQUIRED_CODE && refusal) {
          setMachineRefusal(refusal);
        }
        throw new Error(refusal ?? "The settings were not saved.");
      }
      setSavedNarrowed(parseScopeNarrowed(res.payload));
      agentsMonitor.refresh();
      toast.success("Computer settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const folder = savedMachine
    ? `Its own folder on ${savedMachine}`
    : requiresPairedComputer
      ? "Its folder on the chosen computer"
      : (harness.home ?? "Its folder on Arc's own computer");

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
            {machineRefusal ? (
              <Notice tone="danger" accent role="alert" data-harness-machine-required="refusal">
                <TriangleAlert aria-hidden="true" />
                <NoticeText>{machineRefusal}</NoticeText>
              </Notice>
            ) : requiresPairedComputer && savedMachine === null ? (
              <Notice tone="warning" accent data-harness-machine-required="stored-none">
                <TriangleAlert aria-hidden="true" />
                <NoticeText>
                  {harness.displayName} runs only on a paired computer where its own sign-in was made, and {agentLabel}{" "}
                  has no computer set. The operator can choose one on the agent&apos;s page.
                </NoticeText>
              </Notice>
            ) : null}
            <Select
              value={draft.machine ?? (requiresPairedComputer ? "" : OWN_COMPUTER)}
              onValueChange={chooseComputer}
              disabled={saving || (requiresPairedComputer && machines.length === 0)}
            >
              <SelectTrigger
                className="h-8 w-full max-w-xs text-xs [@media(pointer:coarse)]:min-h-11"
                aria-labelledby={`${hintId}-computer-label`}
              >
                <SelectValue placeholder={requiresPairedComputer ? "Choose a computer" : undefined} />
              </SelectTrigger>
              <SelectContent>
                {!requiresPairedComputer ? <SelectItem value={OWN_COMPUTER}>Arc&apos;s own computer</SelectItem> : null}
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
              You or the agent can change which computer it runs on.
            </p>
          </div>
        </div>

        <div className={ROW}>
          <span className="text-sm font-medium text-foreground">Its folder</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <code className="min-w-0 break-all text-sm text-foreground">{folder}</code>
            {!requiresPairedComputer && !savedMachine && harness.home ? (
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
              onChange={(mayChange) => {
                setSavedNarrowed(null);
                setDraft((current) => ({ ...current, mayChange }));
              }}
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

        {willNarrowScope && !savedNarrowed ? (
          <Notice tone="warning" accent data-move-scope-notice="before-save">
            <TriangleAlert aria-hidden="true" />
            <NoticeText>
              Moving it to {draft.machine} limits it to its folder. You can set it back after.
            </NoticeText>
            <NoticeEnd>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={saving}
                onClick={() => setDraft((current) => ({ ...current, mayChange: "anything" }))}
              >
                Keep Anything
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}

        {savedNarrowed ? (
          <Notice tone="info" accent data-move-scope-notice="after-save">
            <Info aria-hidden="true" />
            <NoticeText>
              Moved to {savedNarrowed.machine}. Limited to its folder.
            </NoticeText>
            <NoticeEnd>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={saving}
                onClick={() => {
                  setSavedNarrowed(null);
                  setDraft((current) => ({ ...current, mayChange: "anything" }));
                }}
              >
                Set to Anything
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}

        {patch && !savedNarrowed ? (
          <ApplyDiscardBar
            onApply={() => void apply()}
            onDiscard={() => {
              setSavedNarrowed(null);
              setMachineRefusal(null);
              setDraft(draftOf(harness));
            }}
            saving={saving}
            note={applyNote}
          />
        ) : null}
      </div>

      <div className="pt-4">
        <OutsideRelayTargetsSection agentId={agentId} agentName={agentName?.trim() || agentId} />
      </div>
    </section>
  );
}
