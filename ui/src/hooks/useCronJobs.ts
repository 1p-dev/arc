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
};

type CronRunsResult = {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
};

export function useCronJobs() {
  const gw = useContext(GatewayContext);
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<CronStatus | null>(null);
  const fetchId = useRef(0);

  const loadJobs = useCallback(
    async (params?: {
      query?: string;
      enabled?: "all" | "enabled" | "disabled";
      sortBy?: "nextRunAtMs" | "updatedAtMs" | "name";
      sortDir?: "asc" | "desc";
      limit?: number;
      offset?: number;
    }) => {
      if (gw.status !== "connected") return;
      const id = ++fetchId.current;
      setLoading(true);
      setError(null);
      try {
        const res = await gw.request("cron.list", {
          includeDisabled: true,
          limit: params?.limit ?? 50,
          offset: params?.offset ?? 0,
          ...(params?.query ? { query: params.query } : {}),
          ...(params?.enabled && params.enabled !== "all" ? { enabled: params.enabled } : {}),
          ...(params?.sortBy ? { sortBy: params.sortBy } : {}),
          ...(params?.sortDir ? { sortDir: params.sortDir } : {}),
        });
        if (fetchId.current !== id) return;
        if (res.ok && res.payload) {
          const p = res.payload as CronListResult;
          // Handle both array and paginated responses
          if (Array.isArray(res.payload)) {
            setJobs(res.payload as CronJob[]);
            setTotal((res.payload as CronJob[]).length);
          } else {
            setJobs(p.jobs ?? []);
            setTotal(p.total ?? p.jobs?.length ?? 0);
          }
        } else {
          setError("Failed to load scheduled jobs");
        }
      } catch (e) {
        if (fetchId.current === id) setError(String(e));
      } finally {
        if (fetchId.current === id) setLoading(false);
      }
    },
    [gw],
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
      const msg = (res.payload as any)?.message ?? "Failed to create job";
      throw new Error(msg);
    },
    [gw],
  );

  const updateJob = useCallback(
    async (id: string, patch: Record<string, unknown>): Promise<CronJob | null> => {
      const res = await gw.request("cron.update", { id, patch });
      if (res.ok && res.payload) return res.payload as CronJob;
      const msg = (res.payload as any)?.message ?? "Failed to update job";
      throw new Error(msg);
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
        ...(params.id ? { id: params.id } : {}),
        scope: params.scope ?? (params.id ? "job" : "all"),
        limit: params.limit ?? 20,
        offset: params.offset ?? 0,
        ...(params.status && params.status !== "all" ? { status: params.status } : {}),
        sortDir: params.sortDir ?? "desc",
      });
      if (res.ok && res.payload) {
        const p = res.payload as any;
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
    [gw],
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
    return unsub;
  }, [gw, loadJobs, loadStatus]);

  return {
    jobs,
    total,
    loading,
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
