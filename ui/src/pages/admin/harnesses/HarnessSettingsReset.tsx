import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useAccountPools } from "@/gateway/accountPools";
import type { HarnessPoolView, HarnessResetKeeps } from "@/gateway/harnessPool";
import { HarnessSettingsResetRefused, resetHarnessSettings } from "@/gateway/harnessSettingsReset";
import { useGateway } from "@/gateway/hooks";
import {
  resetDoneMessage,
  resetRefusalMessage,
  resetUnansweredMessage,
  settingsLostByReset,
} from "./harness-reset-words";
import { HarnessResetDialog, type HarnessResetAsk } from "./HarnessResetDialog";
import { HarnessSettingsDamagedNotice } from "./HarnessSettingsFaultNotice";
import { harnessLabel, harnessTransportMode } from "./model";

/** Refusals the same request can get past, so the window stays open to try again. */
const TRY_AGAIN = new Set(["settings_unavailable", "copy_failed"]);

/**
 * A harness whose saved settings are damaged, with the reset. A harness that uses a pool needs one chosen first,
 * because that pool pays from then on. Nothing is chosen for the person, the Default Pool included.
 */
export function HarnessSettingsReset({
  view,
  resetKeeps,
  reload,
}: {
  view: HarnessPoolView;
  resetKeeps: HarnessResetKeeps;
  reload: () => Promise<boolean>;
}) {
  const gw = useGateway();
  const { pools, supported: poolsLoaded, loading: poolsLoading, reload: reloadPools } = useAccountPools();
  const resetButton = useRef<HTMLButtonElement>(null);
  const [chosenPoolId, setChosenPoolId] = useState<string | null>(null);
  const [ask, setAsk] = useState<HarnessResetAsk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const name = harnessLabel(view.harness);
  const usesPool = harnessTransportMode(view.harness, view) === "endpoint-routed";
  // Until a list has loaded, `pools` is a made-up Default Pool: never offer it as the only choice.
  const pool = poolsLoaded ? pools.find((entry) => entry.id === chosenPoolId) : undefined;

  const openConfirm = () => {
    if (usesPool && !pool) return;
    setError(null);
    setAsk({
      resetKeeps,
      ...(usesPool ? { pool: { id: pool.id, name: pool.name } } : {}),
      lost: settingsLostByReset(name, view, usesPool),
    });
  };

  /** Starts the reads without waiting for them: until `busy` clears, the closing window can't give focus back to Reset. */
  const handleFailure = (failure: unknown, asked: HarnessResetAsk) => {
    if (!(failure instanceof HarnessSettingsResetRefused)) {
      setAsk(null);
      toast.error(resetUnansweredMessage(name));
      void reload();
      return;
    }
    const { code, message } = failure;
    const words = resetRefusalMessage(code, { name, poolName: asked.pool?.name, message });
    if (TRY_AGAIN.has(code)) {
      setError(words);
      return;
    }
    setAsk(null);
    toast.error(words);
    if (code === "pool_not_found") void reloadPools();
    if (code === "not_damaged" || code === "would_lose_more") void reload();
  };

  const reset = async (asked: HarnessResetAsk) => {
    setBusy(true);
    setError(null);
    try {
      const done = await resetHarnessSettings(gw, {
        harness: view.harness,
        resetKeeps: asked.resetKeeps,
        ...(asked.pool ? { poolId: asked.pool.id } : {}),
      });
      setAsk(null);
      toast.success(resetDoneMessage(name, done.kept, asked.pool?.name));
      await reload();
    } catch (failure) {
      handleFailure(failure, asked);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <HarnessSettingsDamagedNotice view={view} resetKeeps={resetKeeps}>
        {usesPool ? null : (
          <div className="pt-2">
            <Button
              ref={resetButton}
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
              disabled={busy}
              onClick={openConfirm}
              data-harness-reset
            >
              Reset
            </Button>
          </div>
        )}
      </HarnessSettingsDamagedNotice>

      {usesPool ? (
        <section aria-labelledby="harness-pool-reset-heading" data-harness-pool-reset className="space-y-4">
          <SectionHeader
            headingId="harness-pool-reset-heading"
            title="Account pool & routing"
            testId="harness-pool-reset-header"
            description={`${name} runs through Arc's endpoint, using accounts from the pool that pays for each chat.`}
            actions={
              <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
                <Link to="/admin/accounts">Manage in Accounts</Link>
              </Button>
            }
          />
          <div className={SECTION_LIST_CLASS}>
            <AdminSettingRow
              title="Choose a pool and reset"
              help={`The pool you choose will pay for the chats described above. ${
                resetKeeps === "rest"
                  ? `${name}'s other settings are kept, except any that can't be read.`
                  : "You'll see what is lost before anything changes."
              }`}
              control={() => (
                <>
                  <AccountPoolChooser
                    variant="dropdown"
                    label={`${name} account pool`}
                    triggerData={{ "data-harness-reset-pool-select": true }}
                    className="w-56"
                    pools={pools}
                    value={pool?.id ?? null}
                    disabled={busy || !poolsLoaded}
                    onChange={setChosenPoolId}
                  />
                  <Button
                    ref={resetButton}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-11 gap-1.5 px-3 text-xs sm:h-9"
                    disabled={busy || !pool}
                    onClick={openConfirm}
                    data-harness-reset
                  >
                    Reset
                  </Button>
                </>
              )}
            >
              {poolsLoaded || poolsLoading ? null : (
                <Notice role="alert" tone="warning" accent compact data-harness-reset-pools-failed>
                  <AlertTriangle aria-hidden="true" />
                  <NoticeText>The account pools couldn&apos;t be loaded, so none can be chosen yet.</NoticeText>
                  <NoticeEnd>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={ADMIN_ACTION_BUTTON_CLASS}
                      onClick={() => void reloadPools()}
                    >
                      Try again
                    </Button>
                  </NoticeEnd>
                </Notice>
              )}
            </AdminSettingRow>
          </div>
        </section>
      ) : null}

      <HarnessResetDialog
        name={name}
        ask={ask}
        busy={busy}
        error={error}
        returnFocusTo={resetButton}
        onCancel={() => setAsk(null)}
        onConfirm={(asked) => void reset(asked)}
      />
    </>
  );
}
