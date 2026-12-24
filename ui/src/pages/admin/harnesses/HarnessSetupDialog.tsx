import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowUpRight, Info, LogIn, Sparkles } from "lucide-react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type {
  HarnessCoderOverviewRow,
  MachineListItem,
  MachineSignInRecord,
} from "@/gateway/harnessManager";
import type { HarnessPoolView } from "@/gateway/harnessPool";
import {
  buildAssistedSetupPrompt,
  canDirectReauthInDialog,
  formatRecordedDate,
  harnessInstallEvidenceOnMachine,
  isHarnessInstalledOnMachine,
  isValidSignInHomeName,
  osInfoForMachine,
  type HarnessSetupTarget,
  type InstallEvidence,
} from "./harness-inventory-model";
import { COARSE_TOUCH_REACH } from "./HarnessVisualParts";

const SIGN_IN_STORE_OPTIONS: ReadonlyArray<{ value: "extra-home" | "default"; label: string }> = [
  { value: "extra-home", label: "Add another home" },
  { value: "default", label: "Default home" },
];

/**
 * Set up dialog opened from "Set up" or "+ Add another sign-in" on the Harnesses tab.
 *
 * Always leads to a real product action (never a stub):
 * - Direct interactive sign-in (`harnesses.signIns.reauth`) when targeting an existing
 *   default/Windows isolated store on an online paired Sidekick computer with an
 *   authoritatively reported OS where the CLI is already installed.
 * - Assisted setup via Site Assist (`openWithPrompt(..., { mode: "draft" })`) for
 *   installing software, creating a second isolated home on Linux/WSL, or setting up
 *   endpoint-routed harnesses — prefilling the prompt so the operator reviews the exact
 *   words before sending.
 */
function setupInstallStatusSentence(
  evidence: InstallEvidence,
  harnessLabel: string,
  machineName: string,
  now: number,
): string {
  switch (evidence.kind) {
    case "running":
      return `${harnessLabel} is installed and working on ${machineName}.`;
    case "probe-ok":
      return `${harnessLabel} is already installed on ${machineName}.`;
    case "recorded-installed": {
      const date = formatRecordedDate(evidence.checkedAt, now);
      return date
        ? `${harnessLabel} was recorded on ${machineName} (${date}).`
        : `${harnessLabel} was recorded on ${machineName}.`;
    }
    case "recorded-not-installed": {
      const date = formatRecordedDate(evidence.checkedAt, now);
      return date
        ? `${harnessLabel} was recorded as not installed on ${machineName} (${date}).`
        : `${harnessLabel} was recorded as not installed on ${machineName}.`;
    }
    case "probe-not-installed":
      return `${harnessLabel} is not installed on ${machineName}.`;
    case "not-checked":
      return `${harnessLabel} has not been checked on ${machineName} yet.`;
  }
}

export function HarnessSetupDialog({
  target,
  machines,
  machinesLoading,
  machinesSupported,
  signIns,
  coders,
  view,
  now = Date.now(),
  assistAvailable,
  onClose,
  onDirectReauth,
  onStartAssist,
}: {
  target: HarnessSetupTarget | null;
  machines: readonly MachineListItem[];
  machinesLoading: boolean;
  machinesSupported: boolean;
  signIns: readonly MachineSignInRecord[];
  coders?: readonly HarnessCoderOverviewRow[];
  view?: HarnessPoolView;
  now?: number;
  assistAvailable: boolean;
  onClose: () => void;
  onDirectReauth: (params: { harness: string; machine: string; storeId: string }) => Promise<void>;
  onStartAssist: (prompt: string) => void;
}) {
  const usableMachines = useMemo(
    () => machines.filter((m) => m.kind !== "damaged"),
    [machines],
  );
  const initialMachine = useMemo(() => {
    if (target?.defaultMachine && usableMachines.some((m) => m.name === target.defaultMachine)) {
      return target.defaultMachine;
    }
    const onlineFirst = usableMachines.find((m) => m.online);
    return onlineFirst?.name ?? usableMachines[0]?.name ?? "";
  }, [target?.defaultMachine, usableMachines]);

  const initialMode: "default" | "extra-home" = target?.initialMode ?? "extra-home";
  const nextSeed = `${target?.harnessId ?? ""}:${initialMachine}:${initialMode}`;
  const [seededKey, setSeededKey] = useState(nextSeed);
  const [machineName, setMachineName] = useState(initialMachine);
  const [signInMode, setSignInMode] = useState<"default" | "extra-home">(initialMode);
  const [homeName, setHomeName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  if (seededKey !== nextSeed) {
    setSeededKey(nextSeed);
    setMachineName(initialMachine);
    setSignInMode(initialMode);
    setHomeName("");
    setSubmitting(false);
  }

  if (!target) return null;

  const selectedMachine = usableMachines.find((m) => m.name === machineName) ?? usableMachines[0];
  const os = selectedMachine
    ? osInfoForMachine(selectedMachine)
    : { label: "Linux", isWindows: false, osKnown: false, supportsMultipleSignIns: true, defaultStoreId: "default" as const };

  const installEvidence = harnessInstallEvidenceOnMachine({
    harnessId: target.harnessId,
    machine: selectedMachine,
    signIns,
    coders,
    view,
  });
  const alreadyInstalled = isHarnessInstalledOnMachine(
    target.harnessId,
    selectedMachine,
    signIns,
    coders,
    view,
  );

  const directReauthReady = canDirectReauthInDialog({
    target,
    machine: selectedMachine,
    os,
    signInMode,
    alreadyInstalled,
  });

  const homeNameValid =
    !target.isMachineSignIn ||
    !os.supportsMultipleSignIns ||
    signInMode !== "extra-home" ||
    isValidSignInHomeName(homeName);
  const assistPrompt = buildAssistedSetupPrompt({
    harnessId: target.harnessId,
    harnessLabel: target.harnessLabel,
    isMachineSignIn: target.isMachineSignIn,
    machine: selectedMachine,
    os: selectedMachine ? os : undefined,
    alreadyInstalled,
    signInMode,
    homeName,
  });

  const handleStartDirectReauth = async () => {
    if (!selectedMachine) return;
    setSubmitting(true);
    try {
      await onDirectReauth({
        harness: target.harnessId,
        machine: selectedMachine.name,
        storeId: os.defaultStoreId,
      });
      onClose();
    } catch {
      // Caller surfaces error toast; keep dialog open so the operator can retry or ask the assistant.
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenAssistant = () => {
    if (!homeNameValid || !assistAvailable) return;
    onStartAssist(assistPrompt);
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogContent
        className="w-[calc(100%-2rem)] max-w-lg rounded-2xl border-0 bg-card shadow-floating sm:rounded-2xl"
        data-harness-setup-dialog={target.harnessId}
      >
        <DialogHeader>
          <DialogTitle className="text-base font-semibold text-foreground">
            Set up {target.harnessLabel}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {directReauthReady
              ? "Starts interactive sign-in on the chosen computer, or opens the assistant with a setup request to review."
              : "Opens the assistant with a prefilled setup request so you can review it before anything is installed or changed."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          {usableMachines.length > 0 ? (
            <div className="space-y-1.5">
              <Label htmlFor="harness-setup-machine-select" className="text-xs font-medium text-foreground">
                Computer
              </Label>
              <Select value={selectedMachine?.name ?? ""} onValueChange={setMachineName} disabled={submitting}>
                <SelectTrigger
                  id="harness-setup-machine-select"
                  className="h-9 text-sm [@media(pointer:coarse)]:min-h-11"
                  data-setup-machine-select
                >
                  <SelectValue placeholder="Choose a computer" />
                </SelectTrigger>
                <SelectContent>
                  {usableMachines.map((m) => {
                    const info = osInfoForMachine(m);
                    const stateWord = m.kind === "ssh" && !m.online ? "SSH" : m.online ? "Online" : "Offline";
                    return (
                      <SelectItem key={m.name} value={m.name}>
                        {m.name} · {info.label} ({stateWord})
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {selectedMachine ? (
                <p className="text-xs text-muted-foreground">
                  {setupInstallStatusSentence(installEvidence, target.harnessLabel, selectedMachine.name, now)}
                </p>
              ) : null}
            </div>
          ) : (
            <Notice role="status" tone="neutral" compact data-setup-machines-status>
              <Info aria-hidden="true" />
              <NoticeText>
                {machinesLoading
                  ? "Loading registered computers…"
                  : machinesSupported
                    ? "No computers are registered yet. Pair one in Devices or ask the assistant to help set one up."
                    : "Machine list is not available yet. You can still ask the assistant to guide setup."}
              </NoticeText>
            </Notice>
          )}

          {selectedMachine && !selectedMachine.online && selectedMachine.kind !== "ssh" ? (
            <Notice role="status" tone="warning" compact data-setup-offline-notice>
              <AlertCircle aria-hidden="true" />
              <NoticeText>
                {selectedMachine.name} is offline. Reconnect Sidekick on it before signing in, or choose another
                computer.
              </NoticeText>
            </Notice>
          ) : null}

          {target.isMachineSignIn ? (
            os.supportsMultipleSignIns ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label className="text-xs font-medium text-foreground">
                    Sign-in store ({os.label})
                  </Label>
                  <SegmentedFilter<"extra-home" | "default">
                    label={`Sign-in store mode for ${target.harnessLabel}`}
                    value={signInMode}
                    options={[...SIGN_IN_STORE_OPTIONS]}
                    disabled={submitting}
                    onChange={setSignInMode}
                    itemClassName={COARSE_TOUCH_REACH}
                    onCard
                  />
                </div>
                {signInMode === "extra-home" ? (
                  <div className="space-y-1">
                    <Label htmlFor="harness-setup-home-input" className="text-xs text-muted-foreground">
                      Home folder name on {selectedMachine?.name ?? "this computer"} (optional)
                    </Label>
                    <Input
                      id="harness-setup-home-input"
                      value={homeName}
                      disabled={submitting}
                      onChange={(e) => setHomeName(e.target.value.toLowerCase())}
                      placeholder="e.g. work-account"
                      aria-invalid={!homeNameValid}
                      className="h-9 text-sm [@media(pointer:coarse)]:min-h-11"
                      data-setup-home-input
                    />
                    {!homeNameValid ? (
                      <p className="text-xs text-destructive" role="alert">
                        Use lowercase letters, numbers, dots, hyphens or underscores (starting with a letter or number).
                      </p>
                    ) : null}
                  </div>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  After sign-in finishes, pick which pool may use it in{" "}
                  <Link
                    to="/admin/accounts"
                    onClick={onClose}
                    className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    Accounts &amp; Pools
                    <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                  </Link>{" "}
                  — no extra agent is created.
                </p>
              </div>
            ) : os.isWindows ? (
              <Notice role="status" tone="neutral" compact data-setup-windows-store-notice>
                <Info aria-hidden="true" />
                <NoticeText>
                  Native Windows uses one isolated sign-in store per computer. You can reconnect or switch the account
                  in that store, and still run multiple concurrent sessions on it.
                </NoticeText>
              </Notice>
            ) : (
              <Notice role="status" tone="neutral" compact>
                <Info aria-hidden="true" />
                <NoticeText>
                  Operating system not reported for {selectedMachine?.name ?? "this computer"}. Open in the assistant to
                  verify it and guide sign-in.
                </NoticeText>
              </Notice>
            )
          ) : (
            <Notice role="status" tone="neutral" compact>
              <Info aria-hidden="true" />
              <NoticeText>
                {target.harnessLabel} runs through Arc&apos;s endpoint using your pool&apos;s accounts — no separate
                login on {selectedMachine?.name ?? "that computer"} is needed.
              </NoticeText>
            </Notice>
          )}

          {!assistAvailable && !directReauthReady ? (
            <Notice role="status" tone="neutral" compact>
              <Info aria-hidden="true" />
              <NoticeText>
                The page assistant is not available in this window. Manage paired computers and sign-ins in{" "}
                <Link to="/admin/harnesses?tab=machines" onClick={onClose} className="underline underline-offset-2">
                  Machines
                </Link>
                .
              </NoticeText>
            </Notice>
          ) : null}
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={onClose}
            className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            Cancel
          </Button>

          {directReauthReady ? (
            <>
              {assistAvailable ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting}
                  data-setup-ask-assistant-button
                  onClick={handleOpenAssistant}
                  className="h-8 gap-1.5 text-xs [@media(pointer:coarse)]:min-h-11"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Ask assistant instead
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={submitting}
                data-setup-reauth-button
                onClick={() => void handleStartDirectReauth()}
                className="h-8 gap-1.5 text-xs [@media(pointer:coarse)]:min-h-11"
              >
                <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {submitting ? "Starting sign-in…" : `Sign in on ${selectedMachine?.name}`}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={!assistAvailable || !homeNameValid || submitting}
              data-setup-assist-button
              onClick={handleOpenAssistant}
              className="h-8 gap-1.5 text-xs [@media(pointer:coarse)]:min-h-11"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Open in assistant
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
