import { useState, type ReactNode } from "react";
import { AlertCircle, ArrowUpCircle, Info, Loader2, RefreshCw, ShieldAlert, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import {
  SEGMENTED_ITEM_CLASS,
  SEGMENTED_ITEM_ON_CARD_CLASS,
  SEGMENTED_TRACK_CLASS,
} from "@/components/segmented-track";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ArcUpdateDialog } from "@/components/updates/ArcUpdateDialog";
import { ModelUpdateReviewDialog } from "@/components/updates/ModelUpdateReviewDialog";
import { UpdatesChoiceDialog } from "@/components/updates/UpdatesChoiceDialog";
import {
  arcRowHelp,
  describeUpdatesSection,
  formatUpgradeCommand,
  formatVersionPlain,
  modelsRowHelp,
  modelsRowPhoneSummary,
  offlineNoticeBody,
  pendingModelsCardSummary,
  pendingModelsCardTitle,
  usesComposeUpgradeCommand,
} from "@/components/updates/updates-copy";
import type {
  ApplyModelsResponse,
  ModelsPreviewResult,
  SetUpdatePolicyParams,
  UpdateChoiceMode,
  UpdatesCallResult,
  UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";

const CARD_CLASS = "rounded-xl bg-card shadow-surface";

/**
 * Admin › Installation › Runtime › Updates (Phase 1).
 *
 * Placed directly under Versions.
 * - Older runtimes without `updates.status`: renders nothing and logs nothing.
 * - Hosted installations: renders only the one read-only "New versions of Arc"
 *   row ("Managed by your hosting platform." / "Managed by platform"), with no
 *   section description, no Check now button, and no Model list row.
 * - Self-hosted installations:
 *   - While `needsChoice`: no Check now button, an inline "Not chosen yet"
 *     notice with "Choose settings", Arc unselected, and Model list showing
 *     Automatic (or Off when env-locked), both disabled until chosen.
 *   - Once chosen: Check now in the header, active segmented controls, inline
 *     waiting cards, and network/verification error notices.
 *   - Choices that could not be saved never look saved.
 */
export function RuntimeUpdatesSection({
  supported,
  status,
  loading,
  readError,
  connected,
  onReload,
  onSetPolicy,
  onCheckNow,
  onPreviewModels,
  onApplyModels,
}: {
  supported: boolean;
  status: UpdatesStatusSnapshot | null;
  loading: boolean;
  readError: string | null;
  connected: boolean;
  onReload: () => Promise<void>;
  onSetPolicy: (params: SetUpdatePolicyParams) => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
  onCheckNow: () => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
  onPreviewModels: () => Promise<UpdatesCallResult<ModelsPreviewResult>>;
  onApplyModels: () => Promise<UpdatesCallResult<ApplyModelsResponse>>;
}) {
  const [choiceDialogOpen, setChoiceDialogOpen] = useState(false);
  const [arcDialogOpen, setArcDialogOpen] = useState(false);
  const [modelsDialogOpen, setModelsDialogOpen] = useState(false);
  const [checkingLocal, setCheckingLocal] = useState(false);
  const [savingRow, setSavingRow] = useState<"arc" | "models" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const showLoadSkeleton = useDelayedTrue(supported && status === null && loading && connected, LOADER_DELAY_MS);
  const checking = checkingLocal || Boolean(status?.checking);
  const showCheckSpinner = useDelayedTrue(checking, LOADER_DELAY_MS);

  if (!supported) {
    return null;
  }

  if (status === null) {
    let body: ReactNode;
    if (readError) {
      body = (
        <Notice role="alert" tone="danger" accent>
          <AlertCircle aria-hidden="true" />
          <NoticeText>{readError}</NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void onReload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      );
    } else {
      body = (
        <div className={CARD_CLASS} aria-busy={connected} aria-label="Reading update settings">
          {!connected ? (
            <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">
              Update settings show once the runtime is connected.
            </p>
          ) : showLoadSkeleton ? (
            <div className="space-y-4 px-4 py-4 sm:px-5">
              <Skeleton className="h-4 w-40 rounded-md" />
              <Skeleton className="h-9 w-full rounded-md" />
            </div>
          ) : (
            <div className="h-[84px]" />
          )}
        </div>
      );
    }
    return (
      <section id="updates" aria-labelledby="runtime-updates-heading" data-runtime-updates="loading" className="scroll-mt-6 space-y-4">
        <SectionHeader headingId="runtime-updates-heading" title="Updates" testId="runtime-updates-header" />
        {body}
      </section>
    );
  }

  if (status.isHosted) {
    return (
      <section
        id="updates"
        aria-labelledby="runtime-updates-heading"
        data-runtime-updates="hosted"
        className="scroll-mt-6 space-y-4"
      >
        <SectionHeader headingId="runtime-updates-heading" title="Updates" testId="runtime-updates-header" />
        <div className={SECTION_LIST_CLASS}>
          <AdminSettingRow
            title="New versions of Arc"
            help="Managed by your hosting platform."
            data-runtime-updates-arc=""
            control={() => <span className="text-xs font-medium text-muted-foreground">Managed by platform</span>}
          />
        </div>
      </section>
    );
  }

  const handleCheckNow = async () => {
    if (!connected || checking || status.needsChoice) return;
    setCheckingLocal(true);
    setActionError(null);
    const result = await onCheckNow();
    setCheckingLocal(false);
    if (!result.ok) {
      setActionError(result.message);
    }
  };

  const handlePolicyChange = async (field: "arc" | "models", next: UpdateChoiceMode) => {
    if (!connected || savingRow !== null || status.needsChoice) return;
    const current = field === "arc" ? (status.policy.arc === "off" ? "off" : "notify") : status.policy.models;
    if (next === current) return;
    setSavingRow(field);
    setActionError(null);
    const result = await onSetPolicy(field === "arc" ? { arc: next } : { models: next });
    setSavingRow(null);
    if (!result.ok) {
      setActionError(result.message);
      return;
    }
    toast.success("Update settings saved.");
  };

  const sectionDesc = describeUpdatesSection(status);
  let headerDescription: ReactNode = null;
  if (sectionDesc.kind === "plain") {
    headerDescription = sectionDesc.text;
  } else if (sectionDesc.kind === "feed") {
    headerDescription = (
      <>
        Checks signed files at{" "}
        <code className="font-mono text-xs text-foreground">updates.1p.dev</code>
        {sectionDesc.includesModels ? (
          <>
            {" "}
            and <code className="font-mono text-xs text-foreground">models.1p.dev</code>
          </>
        ) : null}
        {sectionDesc.lastChecked ? ` · Last checked ${sectionDesc.lastChecked}.` : "."}
      </>
    );
  }

  const arcValue = status.needsChoice ? "" : status.policy.arc === "off" ? "off" : "notify";
  const modelsValue = status.policy.modelsLockedByEnv ? "off" : status.needsChoice ? "auto" : status.policy.models;
  const phoneModelsSummary = modelsRowPhoneSummary(status);
  const fullModelsHelp = modelsRowHelp(status);
  const pendingArcCommand =
    status.pendingArc && usesComposeUpgradeCommand(status) ? formatUpgradeCommand(status.pendingArc.version) : null;
  const pendingModelsSummary = status.pendingModels ? pendingModelsCardSummary(status.pendingModels.summary) : null;

  return (
    <section
      id="updates"
      aria-labelledby="runtime-updates-heading"
      data-runtime-updates="self-hosted"
      className="scroll-mt-6 space-y-4"
    >
      <SectionHeader
        headingId="runtime-updates-heading"
        title="Updates"
        testId="runtime-updates-header"
        description={headerDescription}
        actions={
          status.needsChoice ? undefined : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              disabled={!connected || checking}
              onClick={() => void handleCheckNow()}
            >
              {showCheckSpinner ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              )}
              {checking && showCheckSpinner ? "Checking…" : "Check now"}
            </Button>
          )
        }
      />

      {status.needsChoice ? (
        <Notice tone="info" accent role="status" data-updates-not-chosen="">
          <Info aria-hidden="true" />
          <NoticeTitle>Not chosen yet</NoticeTitle>
          <NoticeText>
            New versions and notices from 1p wait until you choose. Closing the home notice with × hides it for a week
            and brings it back once. It doesn&apos;t turn anything off.
          </NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => {
                setActionError(null);
                setChoiceDialogOpen(true);
              }}
            >
              Choose settings
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      {actionError ? (
        <Notice tone="danger" accent role="alert" data-updates-action-error="">
          <AlertCircle aria-hidden="true" />
          <NoticeText>{actionError}</NoticeText>
        </Notice>
      ) : null}

      {status.lastErrorKind === "network" ? (
        <Notice tone="warning" accent role="alert" data-updates-network-error="">
          <AlertCircle aria-hidden="true" />
          <NoticeTitle>Could not reach updates.1p.dev</NoticeTitle>
          <NoticeText>{offlineNoticeBody(status)}</NoticeText>
          {!status.needsChoice ? (
            <NoticeEnd>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={ADMIN_ACTION_BUTTON_CLASS}
                disabled={!connected || checking}
                onClick={() => void handleCheckNow()}
              >
                Try again
              </Button>
            </NoticeEnd>
          ) : null}
        </Notice>
      ) : null}

      {status.lastErrorKind === "signature" || status.lastErrorKind === "invalid" ? (
        <Notice tone="danger" accent role="alert" data-updates-signature-error="">
          <ShieldAlert aria-hidden="true" />
          <NoticeTitle>Update file failed its checks and was ignored</NoticeTitle>
          <NoticeText>What was downloaded couldn&apos;t be verified. Nothing was changed.</NoticeText>
        </Notice>
      ) : null}

      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="New versions of Arc"
          help={arcRowHelp(status)}
          data-runtime-updates-arc=""
          controlClassName="w-full sm:w-auto"
          control={(titleId) => (
            <ToggleGroup
              type="single"
              aria-labelledby={titleId}
              value={arcValue}
              disabled={status.needsChoice || !connected || savingRow !== null}
              onValueChange={(next) => {
                if (next === "notify" || next === "off") {
                  void handlePolicyChange("arc", next);
                }
              }}
              className={cn(SEGMENTED_TRACK_CLASS, "flex w-full sm:inline-flex sm:w-auto")}
            >
              <ToggleGroupItem
                value="notify"
                aria-label="Tell me first"
                className={cn(SEGMENTED_ITEM_CLASS, SEGMENTED_ITEM_ON_CARD_CLASS, "min-w-0 flex-1 sm:flex-initial")}
              >
                <span className="sm:hidden" aria-hidden="true">
                  Tell me
                </span>
                <span className="hidden sm:inline" aria-hidden="true">
                  Tell me first
                </span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="off"
                className={cn(SEGMENTED_ITEM_CLASS, SEGMENTED_ITEM_ON_CARD_CLASS, "min-w-0 flex-1 sm:flex-initial")}
              >
                Off
              </ToggleGroupItem>
            </ToggleGroup>
          )}
        >
          {status.pendingArc ? (
            <Notice tone="info" accent data-updates-pending-arc="">
              <ArrowUpCircle aria-hidden="true" />
              <NoticeTitle>Arc {formatVersionPlain(status.pendingArc.version)} is available</NoticeTitle>
              <NoticeText>
                {pendingArcCommand ? (
                  <>
                    A newer signed release is available. Run{" "}
                    <code className="break-words font-mono text-xs text-foreground">{pendingArcCommand}</code> on the
                    machine hosting Arc.
                  </>
                ) : (
                  "A newer signed release is available. Update this installation the way you installed it."
                )}
              </NoticeText>
              <NoticeEnd>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={ADMIN_ACTION_BUTTON_CLASS}
                  onClick={() => setArcDialogOpen(true)}
                >
                  How to update
                </Button>
              </NoticeEnd>
            </Notice>
          ) : null}
        </AdminSettingRow>

        <AdminSettingRow
          title="Model list"
          help={
            phoneModelsSummary ? (
              <>
                <span className="sm:hidden" aria-hidden="true">
                  {phoneModelsSummary}
                </span>
                <span className="sr-only sm:not-sr-only">{fullModelsHelp}</span>
              </>
            ) : (
              fullModelsHelp
            )
          }
          data-runtime-updates-models=""
          controlClassName="w-full sm:w-auto"
          control={(titleId) => (
            <ToggleGroup
              type="single"
              aria-labelledby={titleId}
              value={modelsValue}
              disabled={
                status.needsChoice ||
                status.policy.modelsLockedByEnv ||
                !connected ||
                savingRow !== null ||
                status.applyingModels
              }
              onValueChange={(next) => {
                if (next === "auto" || next === "notify" || next === "off") {
                  void handlePolicyChange("models", next);
                }
              }}
              className={cn(SEGMENTED_TRACK_CLASS, "flex w-full sm:inline-flex sm:w-auto")}
            >
              <ToggleGroupItem
                value="auto"
                aria-label="Automatic"
                className={cn(SEGMENTED_ITEM_CLASS, SEGMENTED_ITEM_ON_CARD_CLASS, "min-w-0 flex-1 sm:flex-initial")}
              >
                <span className="sm:hidden" aria-hidden="true">
                  Auto
                </span>
                <span className="hidden sm:inline" aria-hidden="true">
                  Automatic
                </span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="notify"
                aria-label="Tell me first"
                className={cn(SEGMENTED_ITEM_CLASS, SEGMENTED_ITEM_ON_CARD_CLASS, "min-w-0 flex-1 sm:flex-initial")}
              >
                <span className="sm:hidden" aria-hidden="true">
                  Tell me
                </span>
                <span className="hidden sm:inline" aria-hidden="true">
                  Tell me first
                </span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="off"
                className={cn(SEGMENTED_ITEM_CLASS, SEGMENTED_ITEM_ON_CARD_CLASS, "min-w-0 flex-1 sm:flex-initial")}
              >
                Off
              </ToggleGroupItem>
            </ToggleGroup>
          )}
        >
          {status.pendingModels && !status.policy.modelsLockedByEnv ? (
            <Notice tone="info" accent data-updates-pending-models="">
              <Sparkles aria-hidden="true" />
              <NoticeTitle>{pendingModelsCardTitle(status.pendingModels.publishedAt)}</NoticeTitle>
              {pendingModelsSummary ? <NoticeText>{pendingModelsSummary}</NoticeText> : null}
              <NoticeEnd>
                <Button
                  type="button"
                  size="sm"
                  className={ADMIN_ACTION_BUTTON_CLASS}
                  disabled={!connected || status.applyingModels}
                  onClick={() => setModelsDialogOpen(true)}
                >
                  {status.applyingModels ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      Updating…
                    </>
                  ) : (
                    "Review & apply"
                  )}
                </Button>
              </NoticeEnd>
            </Notice>
          ) : null}
        </AdminSettingRow>
      </div>

      <UpdatesChoiceDialog
        open={choiceDialogOpen}
        onOpenChange={setChoiceDialogOpen}
        status={status}
        onSave={onSetPolicy}
      />
      {status.pendingArc ? (
        <ArcUpdateDialog
          open={arcDialogOpen}
          onOpenChange={setArcDialogOpen}
          currentVersion={status.currentArcVersion}
          installKind={status.installKind}
          pendingArc={status.pendingArc}
        />
      ) : null}
      <ModelUpdateReviewDialog
        open={modelsDialogOpen}
        onOpenChange={setModelsDialogOpen}
        status={status}
        onPreview={onPreviewModels}
        onApply={onApplyModels}
      />
    </section>
  );
}
