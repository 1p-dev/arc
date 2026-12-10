import { useState } from "react";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import {
  assignProjectAccountPools,
  DEFAULT_POOL_ID,
  DEFAULT_POOL_NAME,
  useAccountPools,
} from "@/gateway/accountPools";
import type { GatewayClient } from "@/gateway/client";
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
  const { pools, supported, loading } = useAccountPools();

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
  const dirty =
    defaultPoolId !== savedDefaultPoolId ||
    !samePoolSet(allowedPools, savedAllowedPools);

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

  const effectiveDefaultPoolId =
    defaultPoolId === INHERIT_DEFAULT_POOL_VALUE ? DEFAULT_POOL_ID : defaultPoolId;
  const selectedDefaultName =
    defaultPoolId === INHERIT_DEFAULT_POOL_VALUE
      ? "Default Pool"
      : (poolNames.get(defaultPoolId) ?? defaultPoolId);
  const allowedPoolLabels = allowedPools.map((id) => poolNames.get(id) ?? id);
  const defaultOutsideAllowed =
    allowedPools.length > 0 && !allowedPools.includes(effectiveDefaultPoolId);

  return (
    <Card className="p-5" data-project-account-pools-card>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">Account pools</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Choose which account pool new chats in {project.name} use by default, and which pools agents here may use without asking.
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
      ) : (
        <div className="mt-5 space-y-5">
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
              inheritTarget={{ id: DEFAULT_POOL_ID, name: DEFAULT_POOL_NAME, source: "default" }}
              danglingPoolId={
                defaultPoolId !== INHERIT_DEFAULT_POOL_VALUE && !pools.some((pool) => pool.id === defaultPoolId)
                  ? defaultPoolId
                  : null
              }
              disabled={saving}
              onChange={(next) => setDefaultPoolId(next ?? INHERIT_DEFAULT_POOL_VALUE)}
            />
            <p className="text-xs text-muted-foreground">
              New chats and tasks in this project start on this pool unless the chat or agent has its own pool.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <Label className="text-xs font-medium">Allowed pools</Label>
              <span className="text-xs text-muted-foreground">
                {allowedPools.length === 0
                  ? defaultPoolId !== INHERIT_DEFAULT_POOL_VALUE && defaultPoolId !== DEFAULT_POOL_ID
                    ? `Default Pool + ${selectedDefaultName}`
                    : "Default Pool only"
                  : `${allowedPools.length} selected`}
              </span>
            </div>
            <div
              className="divide-y divide-border/60 rounded-xl border border-border bg-card"
              data-project-allowed-pools-list
            >
              {pools.map((pool) => {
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
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {pool.name}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {accountCountLabel(pool.accountCount)}
                      </span>
                    </div>
                    {pool.isDefault ? (
                      <Badge variant="secondary" className="text-[10px]">
                        Built-in
                      </Badge>
                    ) : null}
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              {allowedPools.length === 0
                ? defaultPoolId !== INHERIT_DEFAULT_POOL_VALUE && defaultPoolId !== DEFAULT_POOL_ID
                  ? `No explicit list saved — agents may use Default Pool and ${selectedDefaultName} without asking. Tick only the pools you want to allow.`
                  : "No explicit list saved — agents may use Default Pool without asking. Any other pool requires operator confirmation."
                : `Agents may use ${allowedPoolLabels.join(", ")} freely. Requesting any other pool raises an operator confirmation card.`}
            </p>
            {defaultOutsideAllowed ? (
              <p className="text-xs text-muted-foreground" data-project-default-outside-allowed>
                {defaultPoolId === INHERIT_DEFAULT_POOL_VALUE
                  ? "Tip: Default pool still inherits Default Pool, which is not ticked under Allowed pools."
                  : `Tip: ${selectedDefaultName} is chosen as the default pool but is not ticked under Allowed pools.`}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              disabled={!dirty || saving}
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
            {dirty ? (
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
          </div>
        </div>
      )}
    </Card>
  );
}
