// Gateway hooks for cron job CRUD operations.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import type {
  CronJob,
  CronRunLogEntry,
  CronStatus,
} from "@/components/cron/cron-utils";

type CronListResult = {
  jobs: CronJob[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset?: number | null;
  summary?: CronScopeSummary;
};

export type CronScopeSummary = {
  total: number;
  enabledCount: number;
  runningCount: number;
  nextRunAtMs: number | null;
};

type CronRunsResult = {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
};

type CronListFilters = {
  query?: string;
  enabled?: "all" | "enabled" | "disabled";
  sortBy?: "nextRunAtMs" | "updatedAtMs" | "name";
  sortDir?: "asc" | "desc";
  limit?: number;
};

type CronListLoadParams = CronListFilters & {
  offset?: number;
  append?: boolean;
};

export function useCronJobs(projectId?: string) {
  const gw = useContext(GatewayContext);
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [summary, setSummary] = useState<CronScopeSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<CronStatus | null>(null);
  const fetchId = useRef(0);
  const loadedFilters = useRef<CronListFilters>({});
  const scopeKey = projectId ?? "__all-projects__";
  const [loadedScopeKey, setLoadedScopeKey] = useState(scopeKey);

  const loadJobs = useCallback(
    async (params?: CronListLoadParams) => {
      if (gw.status !== "connected") return;
      const { offset = 0, append = false, ...requestedFilters } = params ?? {};
      const filters = append ? loadedFilters.current : requestedFilters;
      const id = ++fetchId.current;
      setLoading(true);
      setError(null);
      try {
        const res = await gw.request("cron.list", {
          ...(projectId ? { projectId } : {}),
          includeDisabled: true,
          limit: filters.limit ?? 50,
          offset,
          ...(filters.query ? { query: filters.query } : {}),
          ...(filters.enabled && filters.enabled !== "all" ? { enabled: filters.enabled } : {}),
          ...(filters.sortBy ? { sortBy: filters.sortBy } : {}),
          ...(filters.sortDir ? { sortDir: filters.sortDir } : {}),
        });
        if (fetchId.current !== id) return;
        if (res.ok && res.payload) {
          const p = res.payload as CronListResult;
          // Handle both array and paginated responses
          if (Array.isArray(res.payload)) {
            setJobs(res.payload as CronJob[]);
            setTotal((res.payload as CronJob[]).length);
            setHasMore(false);
            setSummary(null);
          } else {
            setJobs((current) => append ? [...current, ...(p.jobs ?? [])] : (p.jobs ?? []));
            setTotal(p.total ?? p.jobs?.length ?? 0);
            setHasMore(p.hasMore ?? false);
            setSummary(p.summary ?? null);
          }
          if (!append) loadedFilters.current = filters;
          setLoadedScopeKey(scopeKey);
        } else {
          setError("Failed to load scheduled jobs");
        }
      } catch (e) {
        if (fetchId.current === id) setError(String(e));
      } finally {
        if (fetchId.current === id) setLoading(false);
      }
    },
    [gw, projectId, scopeKey],
  );

  const loadStatus = useCallback(async () => {
    if (gw.status !== "connected") return;
    try {
      const res = await gw.request("cron.status", {});
      if (res.ok && res.payload) setStatus(res.payload as CronStatus);
    } catch {
      // non-critical
    }
  }, [gw]);

  const addJob = useCallback(
    async (params: Record<string, unknown>): Promise<CronJob | null> => {
      const res = await gw.request("cron.add", params);
      if (res.ok && res.payload) return res.payload as CronJob;
      throw new Error(res.error?.message ?? "Failed to create job");
    },
    [gw],
  );

  const updateJob = useCallback(
    async (id: string, patch: Record<string, unknown>): Promise<CronJob | null> => {
      const res = await gw.request("cron.update", { id, patch });
      if (res.ok && res.payload) return res.payload as CronJob;
      throw new Error(res.error?.message ?? "Failed to update job");
    },
    [gw],
  );

  const removeJob = useCallback(
    async (id: string): Promise<boolean> => {
      const res = await gw.request("cron.remove", { id });
      return res.ok;
    },
    [gw],
  );

  const runJob = useCallback(
    async (id: string, mode: "force" | "due" = "force"): Promise<boolean> => {
      const res = await gw.request("cron.run", { id, mode });
      return res.ok;
    },
    [gw],
  );

  const loadRuns = useCallback(
    async (params: {
      id?: string;
      scope?: "job" | "all";
      limit?: number;
      offset?: number;
      status?: string;
      sortDir?: "asc" | "desc";
    }): Promise<CronRunsResult> => {
      const res = await gw.request("cron.runs", {
        ...(projectId ? { projectId } : {}),
        ...(params.id ? { id: params.id } : {}),
        scope: params.scope ?? (params.id ? "job" : "all"),
        limit: params.limit ?? 20,
        offset: params.offset ?? 0,
        ...(params.status && params.status !== "all" ? { status: params.status } : {}),
        sortDir: params.sortDir ?? "desc",
      });
      if (res.ok && res.payload) {
        const p = res.payload as Partial<CronRunsResult>;
        return {
          entries: p.entries ?? [],
          total: p.total ?? 0,
          offset: p.offset ?? 0,
          limit: p.limit ?? 20,
          hasMore: p.hasMore ?? false,
        };
      }
      return { entries: [], total: 0, offset: 0, limit: 20, hasMore: false };
    },
    [gw, projectId],
  );

  // Auto-load on mount/reconnect
  useEffect(() => {
    loadJobs();
    loadStatus();
    const unsub = gw.onStatus((s) => {
      if (s === "connected") {
        loadJobs();
        loadStatus();
      }
    });
    return () => {
      fetchId.current += 1;
      unsub();
    };
  }, [gw, loadJobs, loadStatus]);

  return {
    jobs: loadedScopeKey === scopeKey ? jobs : [],
    total: loadedScopeKey === scopeKey ? total : 0,
    hasMore: loadedScopeKey === scopeKey ? hasMore : false,
    summary: loadedScopeKey === scopeKey ? summary : null,
    loading: loading || loadedScopeKey !== scopeKey,
    error,
    status,
    loadJobs,
    loadStatus,
    addJob,
    updateJob,
    removeJob,
    runJob,
    loadRuns,
  };
}
