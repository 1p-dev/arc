import { useState } from "react";
import { Link } from "react-router-dom";
import { Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { AccountPoolChooser, MANAGE_POOLS_PATH } from "@/components/pools/AccountPoolChooser";
import { missingProjectPools } from "@/components/projects/project-missing-pools";
import { allowedPoolsLine, defaultPoolLine, followedPoolLine, type ProjectPoolForm } from "@/components/projects/project-pool-lines";
import {
  assignProjectAccountPools,
  DEFAULT_POOL_ID,
  DEFAULT_POOL_NAME,
  useAccountPools,
} from "@/gateway/accountPools";
import type { GatewayClient } from "@/gateway/client";
import { cn } from "@/lib/utils";
import { projectsMonitor } from "@/monitors/instances";
import type { Project } from "@/monitors/projects";

const INHERIT_DEFAULT_POOL_VALUE = "__inherit__";

function samePoolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

function accountCountLabel(count: number): string {
  return count === 1 ? "1 account" : `${count} accounts`;
}

export interface ProjectAccountPoolsCardProps {
  project: Project;
  gateway: Pick<GatewayClient, "request">;
}

/**
 * Operator control for a project's default and allowed Account Pools.
 *
 * Writes directly through `pools.assignProject` (the single project-pool
 * store) and refreshes `projectsMonitor` so every view stays in sync.
 */
export function ProjectAccountPoolsCard({
  project,
  gateway,
}: ProjectAccountPoolsCardProps) {
  const { pools, supported, loading, storeUnavailable, poolsLost } = useAccountPools();

  const savedDefaultPoolId = project.defaultPoolId ?? INHERIT_DEFAULT_POOL_VALUE;
  const savedAllowedPools = project.allowedPools ?? [];
  const seedKey = `${project.id}:${savedDefaultPoolId}:${savedAllowedPools.join(",")}`;

  const [seededKey, setSeededKey] = useState(seedKey);
  const [defaultPoolId, setDefaultPoolId] = useState<string>(savedDefaultPoolId);
  const [allowedPools, setAllowedPools] = useState<string[]>(() => [...savedAllowedPools]);
  const [saving, setSaving] = useState(false);

  // Sync drafts at render time when switching projects or after a saved refresh.
  if (seededKey !== seedKey) {
    setSeededKey(seedKey);
    setDefaultPoolId(savedDefaultPoolId);
    setAllowedPools([...savedAllowedPools]);
  }

  if (!supported && !loading) {
    return null;
  }

  const poolNames = new Map(pools.map((pool) => [pool.id, pool.name]));
  // Saving is the repair, so it is open before anything is changed.
  const poolsUnreadable = project.allowedPoolsUnreadable === true;
  const dirty =
    poolsUnreadable ||
    defaultPoolId !== savedDefaultPoolId ||
    !samePoolSet(allowedPools, savedAllowedPools);
  // With nothing to save, follow the saved order; once dirty, follow the draft order that handleSave will send.
  const effectiveAllowedPools = dirty ? allowedPools : savedAllowedPools;

  // Until a pool is ticked, there is no list to describe.
  const listUnreadable = poolsUnreadable && allowedPools.length === 0;

  const toggleAllowedPool = (poolId: string, checked: boolean) => {
    setAllowedPools((current) => {
      if (checked) {
        return current.includes(poolId) ? current : [...current, poolId];
      }
      return current.filter((id) => id !== poolId);
    });
  };

  const resetDrafts = () => {
    setDefaultPoolId(savedDefaultPoolId);
    setAllowedPools([...savedAllowedPools]);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await assignProjectAccountPools(gateway, {
        projectId: project.id,
        defaultPoolId: defaultPoolId === INHERIT_DEFAULT_POOL_VALUE ? null : defaultPoolId,
        allowedPools: allowedPools.length > 0 ? allowedPools : null,
      });
      await projectsMonitor.refresh();
      toast.success("Project account pools updated.");
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not update project account pools.",
      );
    } finally {
      setSaving(false);
    }
  };

  const missing = missingProjectPools({
    poolNames,
    saved: { defaultPoolId: project.defaultPoolId ?? null, allowedPools: savedAllowedPools },
    draft: {
      defaultPoolId: defaultPoolId === INHERIT_DEFAULT_POOL_VALUE ? null : defaultPoolId,
      allowedPools: effectiveAllowedPools,
    },
  });
  const allowedRows = [
    ...pools.map((pool) => ({
      id: pool.id,
      name: pool.name,
      detail: accountCountLabel(pool.accountCount),
      here: true,
      builtIn: pool.isDefault,
    })),
    ...missing.allowed.map((id) => ({ id, name: id, detail: "Not on this Arc", here: false, builtIn: false })),
  ];

  const selectedDefaultName =
    defaultPoolId === INHERIT_DEFAULT_POOL_VALUE
      ? DEFAULT_POOL_NAME
      : (poolNames.get(defaultPoolId) ?? defaultPoolId);
  const firstAllowedPoolId = effectiveAllowedPools[0] ?? null;
  const firstAllowedPoolName = firstAllowedPoolId
    ? (poolNames.get(firstAllowedPoolId) ?? firstAllowedPoolId)
    : DEFAULT_POOL_NAME;
  const defaultPoolMissing = defaultPoolId !== INHERIT_DEFAULT_POOL_VALUE && !poolNames.has(defaultPoolId);
  const form: ProjectPoolForm = {
    poolNames,
    defaultPoolId: defaultPoolId === INHERIT_DEFAULT_POOL_VALUE ? null : defaultPoolId,
    allowedPools: effectiveAllowedPools,
    listUnreadable: poolsUnreadable,
    dirty,
  };
  const followedPool = followedPoolLine(form);

  return (
    <Card className="p-5" data-project-account-pools-card>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">Account pools</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Choose which account pool chats in {project.name} use by default, and which pools agents here may use without asking.
          </p>
        </div>
        <Link
          to="/admin/accounts"
          className="text-xs font-medium text-primary hover:underline"
        >
          Manage pools in Accounts &amp; Pools
        </Link>
      </div>

      {loading ? (
        <div className="mt-4 flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading account pools…
        </div>
      ) : storeUnavailable ? (
        <Notice tone="warning" accent compact role="alert" className="mt-4" data-project-pools-unavailable>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>
            The account pools couldn&rsquo;t be read, so this project&rsquo;s pools can&rsquo;t be shown or changed until they can.
          </NoticeText>
        </Notice>
      ) : poolsLost ? (
        // No form: any save here would end the lost state, which keeps chats off the connected accounts, for the whole Arc.
        <Notice tone="warning" accent compact role="alert" className="mt-4" data-project-pools-lost>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>
            This Arc&rsquo;s account pools were lost. Set them up again in{" "}
            <Link to={MANAGE_POOLS_PATH} className="font-medium underline underline-offset-2">
              Accounts &amp; Pools
            </Link>
            , then choose this project&rsquo;s pools here.
          </NoticeText>
        </Notice>
      ) : (
        <div className="mt-5 space-y-5">
          {poolsUnreadable ? (
            <Notice tone="warning" accent role="status" data-project-pools-unreadable>
              <TriangleAlert aria-hidden />
              <NoticeTitle>The pools saved for this project can&apos;t be read</NoticeTitle>
              <NoticeText>
                Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself. Pick a default pool or tick the pools it may use, then save. Saving with neither leaves this project without a pool of its own.
              </NoticeText>
            </Notice>
          ) : missing.notice ? (
            <Notice tone="warning" accent role="status" data-project-pools-missing>
              <TriangleAlert aria-hidden />
              <NoticeTitle>{missing.notice.title}</NoticeTitle>
              <NoticeText>{missing.notice.text}</NoticeText>
            </Notice>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="project-default-pool-select" className="block text-xs font-medium">
              Default pool
            </Label>
            <AccountPoolChooser
              variant="dropdown"
              id="project-default-pool-select"
              label="Default pool"
              triggerData={{ "data-project-default-pool-select": true }}
              pools={pools}
              value={defaultPoolId === INHERIT_DEFAULT_POOL_VALUE ? null : defaultPoolId}
              allowInherit
              inheritTarget={
                firstAllowedPoolId
                  ? { id: firstAllowedPoolId, name: firstAllowedPoolName, source: "project" }
                  : { id: DEFAULT_POOL_ID, name: DEFAULT_POOL_NAME, source: "default" }
              }
              danglingPoolId={defaultPoolMissing ? defaultPoolId : null}
              danglingLabel={`${defaultPoolId} (not on this Arc)`}
              danglingFate="isn't on this Arc"
              disabled={saving}
              onChange={(next) => setDefaultPoolId(next ?? INHERIT_DEFAULT_POOL_VALUE)}
            />
            <p className="text-xs text-muted-foreground">
              {defaultPoolLine(form)}
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <Label className="text-xs font-medium">Allowed pools</Label>
              <span className="text-xs text-muted-foreground">
                {listUnreadable
                  ? "Can't be read"
                  : effectiveAllowedPools.length === 0
                    ? defaultPoolId !== INHERIT_DEFAULT_POOL_VALUE && defaultPoolId !== DEFAULT_POOL_ID
                      ? `${selectedDefaultName} only`
                      : "Default Pool only"
                    : `${effectiveAllowedPools.length} selected`}
              </span>
            </div>
            <div
              className="divide-y divide-border/60 rounded-xl border border-border bg-card"
              data-project-allowed-pools-list
            >
              {allowedRows.map((pool) => {
                const checked = allowedPools.includes(pool.id);
                return (
                  <label
                    key={pool.id}
                    className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors hover:bg-muted/40"
                  >
                    <Checkbox
                      checked={checked}
                      disabled={saving}
                      onCheckedChange={(value) => toggleAllowedPool(pool.id, value === true)}
                      aria-label={`Allow ${pool.name}`}
                      data-project-allowed-pool={pool.id}
                      data-project-missing-pool={pool.here ? undefined : ""}
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {pool.name}
                      </span>
                      <span className={cn("block truncate text-xs", pool.here ? "text-muted-foreground" : WARN_TEXT)}>
                        {pool.detail}
                      </span>
                    </div>
                    {pool.builtIn ? (
                      <Badge variant="secondary" className="text-[10px]">
                        Built-in
                      </Badge>
                    ) : null}
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              {allowedPoolsLine(form)}
            </p>
            {followedPool ? (
              <p className="text-xs text-muted-foreground" data-project-default-outside-allowed>
                {followedPool}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              disabled={!dirty || saving || missing.toSave !== null}
              onClick={() => void handleSave()}
              data-project-pools-save
            >
              {saving ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  Saving…
                </>
              ) : (
                "Save pool settings"
              )}
            </Button>
            {dirty && !poolsUnreadable ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={resetDrafts}
                data-project-pools-cancel
              >
                Cancel
              </Button>
            ) : null}
            {missing.toSave ?? missing.afterSave ? (
              <p
                className="min-w-0 flex-1 basis-60 break-words text-xs text-muted-foreground"
                role="status"
                data-project-pools-save-note
              >
                {missing.toSave ?? missing.afterSave}
              </p>
            ) : null}
          </div>
        </div>
      )}
    </Card>
  );
}
