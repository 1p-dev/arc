import type { ReactNode } from "react";
import { Layers } from "lucide-react";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import type { AccountPool, PoolDeleteRefusal } from "@/gateway/accountPools";
import type { MachineQuotaSnapshot, MachineSignInRecord } from "@/gateway/harnessManager";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import type { PoolAccountDescriptor } from "@/lib/accountPoolDisplay";
import type { ApiKeyRecord } from "@/pages/api-keys/key-format";
import { AccountFilterPopover } from "./AccountFilterPopover";
import { PoolAddAccountControl, type PoolAddableAccount } from "./PoolAddAccountControl";
import { PoolAdvancedSection, type PoolAdvancedPatch } from "./PoolAdvancedSection";
import { PoolAllowedHarnessesRow } from "./PoolAllowedHarnessesRow";
import { PoolBoundKeysSection } from "./PoolBoundKeysSection";
import { PoolConflictBanner, PoolUnreadableRevisionNotice } from "./PoolConflictBanner";
import type { PoolConflictFormatContext, PoolConflictState } from "./poolConflict";
import type {
  SignInConfirmRefusal,
  SignInIdentityActionTarget,
  SignInUsageInfo,
} from "@/components/settings/machine-sign-in/sign-in-identity-helpers";
import { PoolHarnessSignInsSection } from "./PoolHarnessSignInsSection";
import type { HarnessWithoutPool } from "./HarnessesWithoutPool";
import { PoolSharedProjectsLine } from "./PoolSharedProjectsLine";
import { PoolUsedBySection, type PoolUsedByHarnessRef } from "./PoolUsedBySection";
import { projectsUsingPool, type PoolUsedByProjectRef } from "./poolProjects";
import { UnpooledAccountsSection, type UnpooledAccountItem } from "./UnpooledAccountsSection";

export interface PoolEditorProps {
  embedded: boolean;
  /** The editor stands on a surface of a card's own colour, so its account list is rows between lines. */
  flat?: boolean;
  poolsSupported: boolean;
  pools: readonly AccountPool[];
  activePool: AccountPool | undefined;
  activePoolHasRouter: boolean;
  orderedProviders: readonly PoolAccountDescriptor[];
  accountRows: readonly RoutingRow[];
  accountFilter: string;
  onChangeFilter: (filterId: string) => void;
  movingAccount: boolean;
  savingPool: boolean;
  onListMove: (move: RoutingMove) => Promise<void> | void;
  renderRowControls: (row: RoutingRow) => ReactNode;
  renderRowFooter: (row: RoutingRow) => ReactNode;
  onOpenRow: (row: RoutingRow) => void;
  availableToAdd: readonly PoolAddableAccount[];
  onAddExistingToPool: (accountId: string) => Promise<void> | void;
  onConnectNewAccount: () => void;
  boundKeys: readonly ApiKeyRecord[];
  unpooledAccounts: readonly UnpooledAccountItem[];
  onAddUnpooledAccount: (accountId: string, poolId: string) => Promise<void>;
  onOpenAccount: (accountId: string) => void;
  onCreatePool: () => void;
  harnessSignInsSlot: ReactNode;
  allHarnessSignIns?: readonly MachineSignInRecord[];
  harnessQuotaByKey?: Readonly<Record<string, MachineQuotaSnapshot>>;
  usageSnapshots?: readonly ProviderUsageSnapshot[];
  reauthingSignInId?: string | null;
  confirmingSignInId?: string | null;
  refreshingSignInId?: string | null;
  confirmSignInErrors?: Readonly<Record<string, SignInConfirmRefusal>>;
  onAddSignInToPool?: (profileId: string) => Promise<void> | void;
  onRemoveSignInFromPool?: (profileId: string) => Promise<void> | void;
  onRenameSignIn?: (profileId: string, name: string) => Promise<void>;
  onSignInAgain?: (signIn: MachineSignInRecord) => Promise<void> | void;
  onConfirmSignInIdentity?: (
    signIn: SignInIdentityActionTarget,
    usageSignIn?: SignInUsageInfo,
  ) => Promise<void> | void;
  onRefreshSignIn?: (
    signIn: SignInIdentityActionTarget,
    usageSignIn?: SignInUsageInfo,
  ) => Promise<void> | void;
  onChangeAllowedHarnesses?: (next: string[] | null) => Promise<void> | void;
  projects: readonly PoolUsedByProjectRef[];
  /** The last read of the project list failed, so `projects` may be empty or out of date. */
  projectsReadFailed?: boolean;
  harnesses?: readonly PoolUsedByHarnessRef[];
  harnessesWithoutPool?: readonly HarnessWithoutPool[];
  harnessesLoading?: boolean;
  harnessesError?: boolean;
  onSelectProject?: (projectId: string) => void;
  profiles: readonly Pick<RoutingProfile, "id" | "label">[];
  onSaveAdvancedPatch: (patch: PoolAdvancedPatch) => Promise<void> | void;
  onPrepareDeletePool?: (poolId: string) => Promise<boolean> | boolean;
  onDeletePool: (poolId: string) => Promise<PoolDeleteRefusal | void> | PoolDeleteRefusal | void;
  conflict?: PoolConflictState | null;
  conflictCurrentPool?: AccountPool;
  conflictFormatContext?: PoolConflictFormatContext;
  conflictBusy?: boolean;
  conflictRedoDisabled?: boolean;
  onRedoConflict?: () => Promise<void> | void;
  onDismissConflict?: () => void;
  onRepairPool?: () => Promise<void> | void;
  onReloadPool?: () => Promise<void> | void;
  repairError?: string | null;
}

/**
 * The open pool's tab as its own flat, heading-led editor (step 1 of the Admin
 * pages build). Owns the account list (untouched rows, filter icon + Add account),
 * bound API keys, unpooled accounts, harness sign-ins slot, Used by, and the
 * collapsed Advanced line.
 */
export function PoolEditor({
  embedded,
  flat = false,
  poolsSupported,
  pools,
  activePool,
  activePoolHasRouter,
  orderedProviders,
  accountRows,
  accountFilter,
  onChangeFilter,
  movingAccount,
  savingPool,
  onListMove,
  renderRowControls,
  renderRowFooter,
  onOpenRow,
  availableToAdd,
  onAddExistingToPool,
  onConnectNewAccount,
  boundKeys,
  unpooledAccounts,
  onAddUnpooledAccount,
  onOpenAccount,
  onCreatePool,
  harnessSignInsSlot,
  allHarnessSignIns = [],
  harnessQuotaByKey = {},
  usageSnapshots = [],
  reauthingSignInId = null,
  confirmingSignInId = null,
  refreshingSignInId = null,
  confirmSignInErrors,
  onAddSignInToPool,
  onRemoveSignInFromPool,
  onRenameSignIn,
  onSignInAgain,
  onConfirmSignInIdentity,
  onRefreshSignIn,
  onChangeAllowedHarnesses,
  projects,
  projectsReadFailed = false,
  harnesses = [],
  harnessesWithoutPool = [],
  harnessesLoading = false,
  harnessesError = false,
  onSelectProject,
  profiles,
  onSaveAdvancedPatch,
  onPrepareDeletePool,
  onDeletePool,
  conflict = null,
  conflictCurrentPool,
  conflictFormatContext,
  conflictBusy,
  conflictRedoDisabled = false,
  onRedoConflict,
  onDismissConflict,
  onRepairPool,
  onReloadPool,
  repairError = null,
}: PoolEditorProps) {
  const multiPool = !embedded && poolsSupported && pools.length > 1;
  const revisionUnreadable = Boolean(poolsSupported && activePool && activePool.revision === null);
  const savesDisabled = savingPool || revisionUnreadable;
  const poolSignInsSupported = Boolean(
    activePool &&
      (activePool.allowedHarnessesPolicy !== undefined ||
        activePool.harnessSignIns !== undefined ||
        activePool.harnessSignInRefsError !== undefined),
  );

  const sharedProjectsLine =
    multiPool && activePool ? (
      <PoolSharedProjectsLine
        projects={projectsUsingPool(activePool, projects)}
        readFailed={projectsReadFailed}
      />
    ) : null;

  return (
    <div className="space-y-5" data-pool-editor={activePool?.id ?? "default"}>
      {revisionUnreadable && activePool ? (
        <PoolUnreadableRevisionNotice
          pool={activePool}
          busy={savingPool}
          formatContext={conflictFormatContext}
          errorMessage={repairError}
          onRepair={onRepairPool}
          onReload={onReloadPool}
        />
      ) : null}

      {conflict && conflictFormatContext && onRedoConflict && onDismissConflict ? (
        <PoolConflictBanner
          conflict={conflict}
          currentPool={conflictCurrentPool}
          formatContext={conflictFormatContext}
          busy={conflictBusy ?? savingPool}
          redoDisabled={conflictRedoDisabled}
          onRedo={onRedoConflict}
          onDismiss={onDismissConflict}
        />
      ) : null}

      <div className="space-y-2">
        {sharedProjectsLine}

        {/* Account list — empty custom pool, empty filtered slice, or RoutingList */}
        {poolsSupported && activePool && orderedProviders.length === 0 && !activePoolHasRouter ? (
          <div
            className="rounded-2xl border border-dashed border-border bg-card/50 px-6 py-8 text-center"
            data-empty-custom-pool={activePool.id}
          >
            <Layers className="mx-auto mb-2.5 h-6 w-6 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-foreground">
              {activePool.name} has no accounts yet
            </h3>
            <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
              Add any of your connected accounts to this pool, or connect a new one. Accounts are
              shared by reference, never copied.
            </p>
            <div className="mt-4 flex justify-center">
              <PoolAddAccountControl
                poolName={activePool.name}
                multiPool={multiPool}
                availableToAdd={availableToAdd}
                disabled={savesDisabled}
                onAddExisting={onAddExistingToPool}
                onConnectNew={onConnectNewAccount}
                buttonVariant="default"
              />
            </div>
          </div>
        ) : accountRows.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card/50 px-6 py-6 text-center text-xs text-muted-foreground">
            {accountFilter !== "all" ? (
              <>
                No accounts match this filter.{" "}
                <button
                  type="button"
                  onClick={() => onChangeFilter("all")}
                  className="font-medium text-foreground underline underline-offset-2"
                >
                  Show all
                </button>
              </>
            ) : (
              <div className="space-y-3">
                <p>No individual accounts synced yet. Sync your router above or add an account.</p>
                {multiPool && activePool ? (
                  <div className="flex justify-center">
                    <PoolAddAccountControl
                      poolName={activePool.name}
                      multiPool
                      availableToAdd={availableToAdd}
                      disabled={savesDisabled}
                      onAddExisting={onAddExistingToPool}
                      onConnectNew={onConnectNewAccount}
                      buttonVariant="outline"
                    />
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ) : (
          <RoutingList
            rows={accountRows}
            line={false}
            flat={flat}
            plainWhenAlone
            label={multiPool && activePool ? `${activePool.name} accounts` : "Accounts"}
            automaticHeading={embedded ? "Accounts" : undefined}
            automaticHint={
              accountFilter !== "all"
                ? "Filtered view — drag order stays on the full list."
                : "Tried in this order when more than one can serve."
            }
            automaticAction={
              <div className="flex items-center gap-2">
                <AccountFilterPopover
                  accounts={orderedProviders}
                  activeFilter={accountFilter}
                  onChange={onChangeFilter}
                />
                {multiPool && activePool ? (
                  <PoolAddAccountControl
                    poolName={activePool.name}
                    multiPool
                    availableToAdd={availableToAdd}
                    disabled={savesDisabled}
                    onAddExisting={onAddExistingToPool}
                    onConnectNew={onConnectNewAccount}
                  />
                ) : null}
              </div>
            }
            onChange={(_next, move) => void onListMove(move)}
            disabled={movingAccount || revisionUnreadable}
            renderControls={renderRowControls}
            renderFooter={renderRowFooter}
            onOpen={onOpenRow}
          />
        )}
      </div>

      {/* Live API keys bound to the open pool (hidden on single-pool installs with none) */}
      {!embedded && poolsSupported && activePool ? (
        <PoolBoundKeysSection pool={activePool} poolsCount={pools.length} keys={boundKeys} />
      ) : null}

      {/* Accounts not in any pool yet (multi-pool only, shown only when there are any) */}
      {multiPool && unpooledAccounts.length > 0 ? (
        <UnpooledAccountsSection
          accounts={unpooledAccounts}
          pools={pools}
          onAddToPool={onAddUnpooledAccount}
          onOpenAccount={onOpenAccount}
          onCreatePool={onCreatePool}
        />
      ) : null}

      {/* Harness sign-ins: per-pool editor when multi-pool on a #1670+ runtime; Default-Pool-only keeps today's section */}
      {multiPool &&
      activePool &&
      poolSignInsSupported &&
      onAddSignInToPool &&
      onRemoveSignInFromPool &&
      onRenameSignIn ? (
        <PoolHarnessSignInsSection
          pool={activePool}
          allSignIns={allHarnessSignIns}
          quotaByKey={harnessQuotaByKey}
          usageSnapshots={usageSnapshots}
          busy={savesDisabled}
          reauthingId={reauthingSignInId}
          confirmingId={confirmingSignInId}
          refreshingId={refreshingSignInId}
          confirmErrors={confirmSignInErrors}
          onAddSignIn={onAddSignInToPool}
          onRemoveSignIn={onRemoveSignInFromPool}
          onRenameSignIn={onRenameSignIn}
          onSignInAgain={onSignInAgain}
          onConfirmIdentity={onConfirmSignInIdentity}
          onRefreshSignIn={onRefreshSignIn}
        />
      ) : (
        harnessSignInsSlot
      )}

      {/* Allowed harnesses · All compatible (hidden on older runtimes without allowedHarnessesPolicy) */}
      {!embedded && poolsSupported && activePool && onChangeAllowedHarnesses ? (
        <PoolAllowedHarnessesRow
          pool={activePool}
          multiPool={multiPool}
          busy={savesDisabled}
          sharedProjectsLine={sharedProjectsLine}
          onChangeAllowed={onChangeAllowedHarnesses}
        />
      ) : null}

      {/* Used by — projects, harnesses and API keys on this pool, each a link */}
      {!embedded && poolsSupported && activePool ? (
        <PoolUsedBySection
          pool={activePool}
          multiPool={multiPool}
          projects={projects}
          projectsReadFailed={projectsReadFailed}
          harnesses={harnesses}
          harnessesWithoutPool={harnessesWithoutPool}
          harnessesLoading={harnessesLoading}
          harnessesError={harnessesError}
          boundKeys={boundKeys}
          onSelectProject={onSelectProject}
        />
      ) : null}

      {/* One collapsed Advanced line folding rename, routing strategy, placement, capabilities, delete */}
      {!embedded && poolsSupported && activePool ? (
        <PoolAdvancedSection
          pool={activePool}
          multiPool={multiPool}
          profiles={profiles}
          boundKeys={boundKeys}
          busy={savesDisabled}
          sharedProjectsLine={sharedProjectsLine}
          onSavePatch={onSaveAdvancedPatch}
          onPrepareDeletePool={onPrepareDeletePool}
          onDeletePool={onDeletePool}
          onSelectProject={onSelectProject}
          onOpenAccount={onOpenAccount}
        />
      ) : null}
    </div>
  );
}
