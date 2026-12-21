import { useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import type { HarnessesSignInsListResponse } from "@/gateway/harnessManager";
import { useModelCatalogRevision } from "@/hooks/useModelEffortState";
import { acpHarnessDisplayName } from "@/lib/acp-harness";

/**
 * Agreed `routing.eligibleHarnesses` wire shape (#1710):
 * request `{ entry?, agentId?, projectId?, poolId? }` ->
 * `{ entry?, model?, pool?: { id, name }, harnesses: [{ harness, eligible, code?, reason? }] }`.
 */
export interface EligibleHarnessWireRow {
  harness: string;
  eligible: boolean;
  code?: string;
  reason?: string;
}

export interface EligibleHarnessesResponse {
  entry?: string;
  model?: string;
  pool: { id: string; name: string };
  harnesses: EligibleHarnessWireRow[];
}

export interface EligibleHarnessDisplayExtras {
  label?: string;
  /** Optional quiet sub-line for an eligible row (e.g. paired computer + sign-in, or host note). */
  detail?: string;
  /** Optional plain warning shown for host-run harnesses on an ordinary agent. */
  hostWarning?: string;
}

export type RunOnChoice = "auto" | string;

/** Harnesses shown in the new-chat Run on picker, in approved mockup display order. */
export const PICKER_RUN_ON_HARNESSES = ["arc", "antigravity", "claude", "codex"] as const;

const PICKER_RUN_ON_LABELS: Readonly<Record<string, string>> = {
  arc: "Arc",
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

/** Plain display name for a Run on harness id (used in the picker and the closed model chip). */
export function runOnHarnessDisplayName(id: string): string {
  return PICKER_RUN_ON_LABELS[id] ?? acpHarnessDisplayName(id);
}

export interface UseEligibleHarnessesParams {
  enabled: boolean;
  entry?: string;
  agentId?: string;
  projectId?: string;
  poolId?: string;
}

export interface UseEligibleHarnessesResult {
  data: EligibleHarnessesResponse | null;
  /** Optional paired-computer + sign-in label for Antigravity when eligible and readable. */
  antigravityDetail?: string;
  loading: boolean;
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type ParsedEligibleHarnesses =
  | { ok: true; data: EligibleHarnessesResponse; error?: undefined }
  | { ok: false; error: string; data?: undefined };

function parseEligibleHarnessesPayload(raw: unknown): ParsedEligibleHarnesses {
  if (!isRecord(raw) || !Array.isArray(raw.harnesses)) {
    return { ok: false, error: "Could not read available harnesses for this chat." };
  }
  const harnesses: EligibleHarnessWireRow[] = [];
  for (const item of raw.harnesses) {
    if (!isRecord(item) || typeof item.harness !== "string" || typeof item.eligible !== "boolean")
      continue;
    harnesses.push({
      harness: item.harness,
      eligible: item.eligible,
      ...(typeof item.code === "string" ? { code: item.code } : {}),
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    });
  }
  const rawPool = isRecord(raw.pool) ? raw.pool : null;
  const poolId = typeof rawPool?.id === "string" ? rawPool.id.trim() : "";
  const poolName = typeof rawPool?.name === "string" ? rawPool.name.trim() : "";
  // Never invent a pool name or show a default list when the read omits `pool`:
  // surface the read's own refusal reason instead.
  if (!poolId || !poolName) {
    const readReason = harnesses
      .find(
        (row) => !row.eligible && typeof row.reason === "string" && row.reason.trim().length > 0,
      )
      ?.reason?.trim();
    return {
      ok: false,
      error: readReason ?? "Could not read the account pool for this chat.",
    };
  }
  return {
    ok: true,
    data: {
      ...(typeof raw.entry === "string" ? { entry: raw.entry } : {}),
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      pool: { id: poolId, name: poolName },
      harnesses,
    },
  };
}

interface PoolHarnessSignInRefItem {
  profileId?: string;
  provider?: string;
  nodeId?: string;
  home?: string;
  available?: boolean;
}

interface PoolListRowShape {
  id?: string;
  harnessSignInRefs?: string[];
  harnessSignIns?: PoolHarnessSignInRefItem[];
}

function pickAntigravitySignInDetailForPool(
  poolId: string,
  poolsPayload: unknown,
  signInsPayload: unknown,
): string | undefined {
  const pools = (poolsPayload as { pools?: PoolListRowShape[] } | null | undefined)?.pools;
  if (!Array.isArray(pools)) return undefined;
  const pool = pools.find((row) => row && typeof row.id === "string" && row.id === poolId);
  if (!pool) return undefined;

  const allowedProfileIds = new Set<string>();
  const allowedNodeHomes = new Set<string>();
  if (Array.isArray(pool.harnessSignIns)) {
    for (const item of pool.harnessSignIns) {
      if (!item || item.available === false) continue;
      if (typeof item.profileId === "string" && item.profileId.trim()) {
        allowedProfileIds.add(item.profileId.trim());
      }
      if (typeof item.nodeId === "string" && item.nodeId.trim()) {
        allowedNodeHomes.add(`${item.nodeId.trim()}\u0000${(item.home ?? "").trim()}`);
      }
    }
  } else if (Array.isArray(pool.harnessSignInRefs)) {
    for (const ref of pool.harnessSignInRefs) {
      if (typeof ref === "string" && ref.trim()) allowedProfileIds.add(ref.trim());
    }
  }
  if (allowedProfileIds.size === 0 && allowedNodeHomes.size === 0) return undefined;

  const signIns = (signInsPayload as Partial<HarnessesSignInsListResponse> | null | undefined)?.signIns;
  if (!Array.isArray(signIns) || signIns.length === 0) return undefined;
  const matching = signIns.filter((row) => {
    if (!row) return false;
    if (typeof row.profileId === "string" && allowedProfileIds.has(row.profileId)) return true;
    if (typeof row.nodeId === "string") {
      return allowedNodeHomes.has(`${row.nodeId.trim()}\u0000${(row.home ?? "").trim()}`);
    }
    return false;
  });
  if (matching.length === 0) return undefined;
  const active = matching.find((row) => row.signedIn) ?? matching[0];
  if (!active || typeof active.machine !== "string" || !active.machine.trim()) return undefined;
  const name = active.customName?.trim() || active.label?.trim() || active.email?.trim();
  return name ? `${active.machine.trim()} · ${name}` : active.machine.trim();
}

/**
 * Reads `routing.eligibleHarnesses` on the operator's connection for the new-chat
 * Run on picker. Re-reads whenever the highlighted model, agent, project, pool, or
 * model catalogue revision changes. Never falls back to a default list on failure.
 */
export function useEligibleHarnesses({
  enabled,
  entry,
  agentId,
  projectId,
  poolId,
}: UseEligibleHarnessesParams): UseEligibleHarnessesResult {
  const gateway = useGateway();
  const revision = useModelCatalogRevision();
  const [data, setData] = useState<EligibleHarnessesResponse | null>(null);
  const [antigravityDetail, setAntigravityDetail] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    if (gateway.status !== "connected") {
      setData(null);
      setAntigravityDetail(undefined);
      setLoading(false);
      setError("Disconnected from Arc. Reconnect to check where this chat can run.");
      return;
    }

    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);

    const params: Record<string, string> = {};
    if (entry?.trim()) params.entry = entry.trim();
    if (agentId?.trim()) params.agentId = agentId.trim();
    if (projectId?.trim()) params.projectId = projectId.trim();
    if (poolId?.trim()) params.poolId = poolId.trim();

    let cancelled = false;
    void gateway
      .request("routing.eligibleHarnesses", params)
      .then((res) => {
        if (cancelled || seqRef.current !== seq) return;
        if (!res.ok) {
          const msg =
            (res.error as { message?: string } | undefined)?.message?.trim() ||
            "Could not check where this chat can run.";
          setData(null);
          setAntigravityDetail(undefined);
          setError(msg);
          setLoading(false);
          return;
        }
        const parsed = parseEligibleHarnessesPayload(res.payload);
        if (!parsed.ok) {
          setData(null);
          setAntigravityDetail(undefined);
          setError(parsed.error);
          setLoading(false);
          return;
        }
        setData(parsed.data);
        setError(null);
        setLoading(false);

        const agyEligible = parsed.data.harnesses.some(
          (row) => row.harness === "antigravity" && row.eligible,
        );
        if (!agyEligible) {
          setAntigravityDetail(undefined);
          return;
        }
        // Best-effort read of the paired computer and sign-in name scoped strictly to this chat's pool.
        // Never fall back to a sign-in from another pool when `pools.list` fails or has no matching ref.
        const activePoolId = parsed.data.pool.id;
        void Promise.all([
          gateway.request("pools.list", {}),
          gateway.request("harnesses.signIns.list", { harness: "antigravity" }),
        ])
          .then(([poolsRes, signInRes]) => {
            if (cancelled || seqRef.current !== seq) return;
            setAntigravityDetail(
              poolsRes.ok && signInRes.ok
                ? pickAntigravitySignInDetailForPool(activePoolId, poolsRes.payload, signInRes.payload)
                : undefined,
            );
          })
          .catch(() => {
            if (!cancelled && seqRef.current === seq) setAntigravityDetail(undefined);
          });
      })
      .catch((err: unknown) => {
        if (cancelled || seqRef.current !== seq) return;
        const msg =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Could not check where this chat can run.";
        setData(null);
        setAntigravityDetail(undefined);
        setError(msg);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, entry, agentId, projectId, poolId, gateway, revision]);

  return { data, antigravityDetail, loading, error };
}
