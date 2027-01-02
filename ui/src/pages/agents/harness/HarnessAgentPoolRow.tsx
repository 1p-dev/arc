import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { CrossPayerPoolDialog, type CrossPayerRequest } from "@/components/pools/CrossPayerPoolDialog";
import {
  buildAgentCrossPayerRequest,
  ProjectPoolPolicyUnreadableError,
  projectsOutsidePool,
} from "@/components/pools/agent-pool-projects";
import { harnessInheritName, projectEffectivePoolId } from "@/components/pools/pool-chooser-model";
import { useProjectOptional } from "@/contexts/ProjectContext";
import {
  assignAgentAccountPool,
  DEFAULT_POOL_ID,
  DEFAULT_POOL_NAME,
  useAccountPools,
} from "@/gateway/accountPools";
import { harnessSettingsFault, useHarnessPool } from "@/gateway/harnessPool";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useProviderAccounts } from "@/gateway/jobsApi";
import type { PoolFallback } from "@/gateway/poolContext";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import type { AgentHarness } from "@/lib/harness-agents";
import { cn } from "@/lib/utils";
import {
  settingsFaultAction,
  settingsFaultLabel,
  settingsFaultStops,
  settingsFaultTitle,
} from "@/pages/admin/harnesses/harness-settings-fault-words";
import { harnessPath } from "@/pages/admin/harnesses/model";

/** One setting: its label above its control on a phone, beside it from `sm` up (as the Model section's rows). */
const ROW = "grid gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-x-6";

type LastTurnAccountState =
  | { status: "idle" }
  | { status: "loaded"; profileId: string | null }
  | { status: "error" };

function parseLastTurnProfileId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const sessions = (payload as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  const first = sessions[0];
  if (!first || typeof first !== "object") return null;
  const account = (first as { providerAccount?: unknown }).providerAccount;
  if (!account || typeof account !== "object") return null;
  const profileId = (account as { profileId?: unknown }).profileId;
  return typeof profileId === "string" && profileId.trim() ? profileId.trim() : null;
}

function formatAccountLabel(profileId: string, accounts: ProviderAccountsMap | null): string {
  const match = accounts?.byProfile?.[profileId] ?? accounts?.profiles?.[profileId];
  const custom = match?.customName?.trim();
  if (custom) return `${custom} (${profileId})`;
  const email = match && "email" in match ? match.email?.trim() : undefined;
  if (email) return `${email} (${profileId})`;
  const name = match && "name" in match ? match.name?.trim() : undefined;
  if (name) return `${name} (${profileId})`;
  return profileId;
}

/**
 * Settings > Model on a harness agent's page: editable per-agent account pool
 * (written through `pools.assignAgent`, with cross-payer confirmation when a
 * pick leaves a project's allowed pools), plus the account that served this
 * agent's last turn. Chats follow: session pool -> this agent's pool (if the
 * project allows it or has no pool settings) -> the project's pool (default,
 * else first saved allowed pool) -> the harness's bound pool (Admin > Harnesses) on a coding harness, the Default Pool
 * on Arc.
 * A harness with its own sign-in (Antigravity CLI) has no pool and is hidden.
 */
export function HarnessAgentPoolRow({ agentId, harness }: { agentId: string; harness: AgentHarness }) {
  const gw = useGateway();
  const { status: gwStatus } = useGatewayStatus();
  const { pools, agentPools, supported, loading, reload } = useAccountPools();
  const { view } = useHarnessPool(harness.id);
  const { data: providerAccounts } = useProviderAccounts();
  const projectCtx = useProjectOptional();
  const project = projectCtx?.selectedProject ?? null;
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<{ poolId: string; request: CrossPayerRequest } | null>(null);
  const [lastTurn, setLastTurn] = useState<LastTurnAccountState>({ status: "idle" });

  useEffect(() => {
    if (harness.ownSignIn || !gw || gwStatus !== "connected" || !agentId) {
      setLastTurn({ status: "idle" });
      return;
    }
    let cancelled = false;
    void gw
      .request("sessions.list", { agentId, limit: 1 })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setLastTurn({ status: "error" });
          return;
        }
        setLastTurn({ status: "loaded", profileId: parseLastTurnProfileId(res.payload) });
      })
      .catch(() => {
        if (!cancelled) setLastTurn({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, gw, gwStatus, harness.ownSignIn]);

  if (harness.ownSignIn || (!supported && !loading)) return null;

  const own = agentPools[agentId] ?? null;
  const fault = harnessSettingsFault(view);
  const poolUnreadable = view?.poolUnreadable === true;
  // Known only from settings that were read: until then, and while they are damaged or the pool can't be read, no pool stands in for it.
  const harnessPoolId = view && !fault && !poolUnreadable ? view.poolId?.trim() || DEFAULT_POOL_ID : null;
  const harnessPoolName = harnessPoolId
    ? (pools.find((entry) => entry.id === harnessPoolId)?.name ??
      view?.poolName ??
      (harnessPoolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : harnessPoolId))
    : null;
  const harnessPoolWords = `${harness.displayName}'s pool`;

  const projectPoolId = projectEffectivePoolId(project);
  const inheritTarget: PoolFallback = projectPoolId
    ? {
        id: projectPoolId,
        name: pools.find((entry) => entry.id === projectPoolId)?.name ?? projectPoolId,
        source: "project",
      }
    : {
        id: harnessPoolId ?? "",
        name: fault
          ? settingsFaultLabel(fault, true)
          : poolUnreadable
            ? "Pool unavailable"
            : harnessInheritName(harness.displayName, harnessPoolId),
        source: "default",
      };
  const effectivePoolId = own ?? inheritTarget.id;

  const save = async (poolId: string | null): Promise<void> => {
    setSaving(true);
    try {
      await assignAgentAccountPool(gw, { agentId, poolId });
      await reload();
      toast.success(
        poolId === null
          ? "This agent no longer has a pool of its own."
          : "Agent account pool updated.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the agent's account pool.");
    } finally {
      setSaving(false);
    }
  };

  const pick = async (poolId: string | null): Promise<void> => {
    if (poolId === own) return;
    if (poolId === null) {
      await save(null);
      return;
    }
    setSaving(true);
    const projectNames = new Map<string, string>();
    for (const p of projectCtx?.projects ?? []) {
      if (p.id && p.name?.trim()) projectNames.set(p.id, p.name.trim());
    }
    if (project?.id && project.name?.trim()) projectNames.set(project.id, project.name.trim());
    let outside: Awaited<ReturnType<typeof projectsOutsidePool>>;
    try {
      outside = await projectsOutsidePool(gw, { agentId, poolId, projectNames });
    } catch (error) {
      setSaving(false);
      toast.error(
        error instanceof ProjectPoolPolicyUnreadableError
          ? error.message
          : `Could not check which projects this agent works in, so its pool was not changed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    setSaving(false);
    if (outside.length === 0) {
      await save(poolId);
      return;
    }
    setPending({
      poolId,
      request: buildAgentCrossPayerRequest({ poolId, pools, outside }),
    });
  };

  const lastAccountProfileId = lastTurn.status === "loaded" ? lastTurn.profileId : null;

  return (
    <div className={ROW} data-harness-agent-pool={effectivePoolId}>
      <span className="text-sm font-medium text-foreground">Account pool</span>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <AccountPoolChooser
            variant="dropdown"
            label={`${harness.displayName} account pool`}
            triggerData={{ "data-harness-agent-pool-select": true }}
            // The words for a fault, or for two pools, are longer than a pool's name.
            className={fault || poolUnreadable || (!projectPoolId && harnessPoolId !== DEFAULT_POOL_ID) ? "w-full" : "w-64"}
            pools={pools}
            value={own}
            allowInherit
            inheritTarget={inheritTarget}
            danglingPoolId={own !== null && !pools.some((pool) => pool.id === own) ? own : null}
            disabled={saving || loading}
            onChange={(next) => void pick(next)}
          />
          {lastTurn.status === "loaded" ? (
            <span
              className="text-sm text-muted-foreground"
              data-harness-agent-last-account={lastAccountProfileId ?? "none"}
            >
              {lastAccountProfileId
                ? `Last turn: ${formatAccountLabel(lastAccountProfileId, providerAccounts)}`
                : "Last turn: none yet"}
            </span>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          Used when a chat has no pool of its own, in projects that allow this pool or have no pool settings. Otherwise
          chats follow the project&apos;s pool. If the project has none, chats on a coding harness use{" "}
          <Link to={harnessPath(harness.id)} className="underline underline-offset-4 hover:text-foreground">
            {harnessPoolName ? `${harnessPoolWords} (${harnessPoolName})` : harnessPoolWords}
          </Link>
          , and chats on Arc use {DEFAULT_POOL_NAME}.
        </p>
        {fault ? (
          <p className={cn("text-sm", WARN_TEXT)} data-harness-agent-pool-fault={fault.state}>
            {`${settingsFaultTitle(harness.displayName, fault, true)}. ${settingsFaultStops(harness.displayName, fault, true)} `}
            <Link to={harnessPath(harness.id)} className="underline underline-offset-4">
              {settingsFaultAction(fault, true)}
            </Link>
          </p>
        ) : null}
      </div>
      <CrossPayerPoolDialog
        request={pending?.request ?? null}
        busy={saving}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (!pending) return;
          void save(pending.poolId).finally(() => setPending(null));
        }}
      />
    </div>
  );
}
