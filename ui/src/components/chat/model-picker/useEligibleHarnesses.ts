import { useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import type { HarnessesSignInsListResponse } from "@/gateway/harnessManager";
import { useModelCatalogRevision } from "@/hooks/useModelEffortState";
import { acpHarnessDisplayName } from "@/lib/acp-harness";

/**
 * Agreed `routing.eligibleHarnesses` wire shape (#1710):
 * request `{ entry?, agentId?, projectId?, poolId? }` ->
 * `{ entry?, model?, pool?: { id, name }, harnesses: [{ harness, eligible, code?, reason?, warning? }], start? }`.
 */
export interface EligibleHarnessWireRow {
  harness: string;
  eligible: boolean;
  code?: string;
  reason?: string;
  warning?: string;
}

/**
 * The `code` of a coder's own harness when the coder is named in the question, about the computer's own sign-in it runs
 * on. A copy of the runtime's (`runtime/src/acp/control-plane/own-sign-in-check.ts`), pinned by
 * src/test/coder-start.test.tsx.
 */
export const OWN_SIGN_IN_CODE = {
  /** On a row that can run: the start's own check of the sign-in passed. Without it, the answer leaves it open. */
  checked: "own_sign_in_checked",
  /** Expired, turned off, taken out of the harness's list, or another account signed in. */
  refused: "own_sign_in_refused",
  /** At its limit. */
  resting: "own_sign_in_resting",
  /** Held for the quota of the coder's own model; another model may have some left. */
  held: "own_sign_in_quota_held",
} as const;

/** Whether a harness is refused only over the coder's own sign-in, which can be put right or comes back by itself. */
export function refusedOverOwnSignIn(row: Pick<EligibleHarnessWireRow, "eligible" | "code">): boolean {
  const { refused, resting, held } = OWN_SIGN_IN_CODE;
  return !row.eligible && ([refused, resting, held] as string[]).includes(row.code ?? "");
}

/**
 * The `code` of a harness whose account pool's sign-in for this chat is at its limit, or held for its quota
 * (`runtime/src/gateway/harness-pool/allowed-harnesses.ts`, `buildWaitRefusal`).
 */
export const POOL_SIGN_IN_RESTING_CODE = "pool_sign_in_resting";

/** Whether a harness is refused only until its pool's sign-in is past its limit, which passes by itself. */
export function refusedWhilePoolSignInRests(row: Pick<EligibleHarnessWireRow, "eligible" | "code">): boolean {
  return !row.eligible && row.code === POOL_SIGN_IN_RESTING_CODE;
}

export interface EligibleHarnessesResponse {
  entry?: string;
  model?: string;
  pool?: { id: string; name: string };
  /** Where an ordinary agent's new chat starts with no place and no model picked; absent when the runtime can't say. */
  usualPlace?: string;
  /** The same with the asked model picked for the chat. */
  pickedPlace?: string;
  harnesses: EligibleHarnessWireRow[];
  /**
   * For a coder on a computer's own sign-in, asked about with no model: where a routing rule or its routing profile
   * sends a new chat for which nobody picks a harness, why it leaves it nowhere to go, or that Arc couldn't work it
   * out. Absent when such a chat runs on the coder's own harness.
   */
  start?: { harness: string } | { refused: string } | { unread: true };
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

/** The harness on its own sign-in: its models are its own, and with none named it runs a default. */
export const OWN_DEFAULT_HARNESS = "antigravity";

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
  /** Require `pool` in the response (true for the new-chat picker; false for rule menus where no pool is fixed). */
  requirePool?: boolean;
  /** Asks again when this changes; the old answer stays until the new one is here. */
  refreshKey?: string;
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

export function parseEligibleHarnessesPayload(
  raw: unknown,
  requirePool = true,
): ParsedEligibleHarnesses {
  if (!isRecord(raw) || !Array.isArray(raw.harnesses)) {
    return { ok: false, error: "Could not read available harnesses for this chat." };
  }
  const harnesses: EligibleHarnessWireRow[] = [];
  for (const item of raw.harnesses) {
    if (!isRecord(item) || typeof item.harness !== "string" || typeof item.eligible !== "boolean")
      continue;
    const warning =
      typeof item.warning === "string" && item.warning.trim().length > 0
        ? item.warning.trim()
        : undefined;
    harnesses.push({
      harness: item.harness,
      eligible: item.eligible,
      ...(typeof item.code === "string" ? { code: item.code } : {}),
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      ...(warning ? { warning } : {}),
    });
  }
  const rawPool = isRecord(raw.pool) ? raw.pool : null;
  const poolId = typeof rawPool?.id === "string" ? rawPool.id.trim() : "";
  const poolName = typeof rawPool?.name === "string" ? rawPool.name.trim() : "";
  // Never invent a pool name or show a default list when the picker's read omits `pool`:
  // surface the read's own refusal reason instead.
  if (requirePool && (!poolId || !poolName)) {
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
  const rawStart = isRecord(raw.start) ? raw.start : null;
  const start =
    typeof rawStart?.harness === "string"
      ? { harness: rawStart.harness }
      : typeof rawStart?.refused === "string"
        ? { refused: rawStart.refused }
        : rawStart
          ? { unread: true as const }
          : undefined;
  return {
    ok: true,
    data: {
      ...(start ? { start } : {}),
      ...(typeof raw.entry === "string" ? { entry: raw.entry } : {}),
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      ...(poolId && poolName ? { pool: { id: poolId, name: poolName } } : {}),
      ...(typeof raw.usualPlace === "string" && raw.usualPlace ? { usualPlace: raw.usualPlace } : {}),
      ...(typeof raw.pickedPlace === "string" && raw.pickedPlace ? { pickedPlace: raw.pickedPlace } : {}),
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
  // With several listed, the start takes one by the pool's order and what is usable then: none is named here.
  const listed = Array.isArray(pool.harnessSignIns) ? pool.harnessSignIns : (pool.harnessSignInRefs ?? []);
  if (listed.length !== 1) return undefined;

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

/** The request's params, with empty ones left out. */
export function eligibleHarnessesRequestParams(
  scope: Pick<UseEligibleHarnessesParams, "entry" | "agentId" | "projectId" | "poolId">,
): Record<string, string> {
  const params: Record<string, string> = {};
  if (scope.entry?.trim()) params.entry = scope.entry.trim();
  if (scope.agentId?.trim()) params.agentId = scope.agentId.trim();
  if (scope.projectId?.trim()) params.projectId = scope.projectId.trim();
  if (scope.poolId?.trim()) params.poolId = scope.poolId.trim();
  return params;
}

type EligibleHarnessesSettled = {
  key: string;
  gateway: ReturnType<typeof useGateway>;
  data: EligibleHarnessesResponse | null;
  antigravityDetail: string | undefined;
  error: string | null;
};

const DISCONNECTED_ERROR = "Disconnected from Arc. Reconnect to check where this chat can run.";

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
  requirePool = true,
  refreshKey,
}: UseEligibleHarnessesParams): UseEligibleHarnessesResult {
  const gateway = useGateway();
  const status = gateway?.status;
  const revision = useModelCatalogRevision();
  const connected = Boolean(gateway && status === "connected");
  const requestKey =
    enabled && connected
      ? JSON.stringify([
          entry ?? null,
          agentId ?? null,
          projectId ?? null,
          poolId ?? null,
          requirePool,
          refreshKey ?? null,
          revision,
        ])
      : null;

  const [settled, setSettled] = useState<EligibleHarnessesSettled | null>(null);
  const seqRef = useRef(0);

  if (!requestKey && settled !== null) {
    setSettled(null);
  }

  useEffect(() => {
    if (!requestKey || !gateway) return;

    const seq = ++seqRef.current;
    const params = eligibleHarnessesRequestParams({ entry, agentId, projectId, poolId });

    let cancelled = false;
    void gateway
      .request("routing.eligibleHarnesses", params)
      .then((res) => {
        if (cancelled || seqRef.current !== seq) return;
        if (!res.ok) {
          const msg =
            (res.error as { message?: string } | undefined)?.message?.trim() ||
            "Could not check where this chat can run.";
          setSettled({
            key: requestKey,
            gateway,
            data: null,
            antigravityDetail: undefined,
            error: msg,
          });
          return;
        }
        const parsed = parseEligibleHarnessesPayload(res.payload, requirePool);
        if (!parsed.ok) {
          setSettled({
            key: requestKey,
            gateway,
            data: null,
            antigravityDetail: undefined,
            error: parsed.error,
          });
          return;
        }

        const agyEligible = parsed.data.harnesses.some(
          (row) => row.harness === "antigravity" && row.eligible,
        );
        const activePoolId = parsed.data.pool?.id;
        setSettled((prev) => ({
          key: requestKey,
          gateway,
          data: parsed.data,
          antigravityDetail:
            agyEligible && activePoolId && prev?.data?.pool?.id === activePoolId
              ? prev.antigravityDetail
              : undefined,
          error: null,
        }));

        if (!agyEligible || !activePoolId) return;
        // Best-effort read of the paired computer and sign-in name scoped strictly to this chat's pool.
        // Never fall back to a sign-in from another pool when `pools.list` fails or has no matching ref.
        void Promise.all([
          gateway.request("pools.list", {}),
          gateway.request("harnesses.signIns.list", { harness: "antigravity" }),
        ])
          .then(([poolsRes, signInRes]) => {
            if (cancelled || seqRef.current !== seq) return;
            const detail =
              poolsRes.ok && signInRes.ok
                ? pickAntigravitySignInDetailForPool(activePoolId, poolsRes.payload, signInRes.payload)
                : undefined;
            setSettled((prev) =>
              prev && prev.key === requestKey && prev.gateway === gateway
                ? { ...prev, antigravityDetail: detail }
                : prev,
            );
          })
          .catch(() => {
            if (cancelled || seqRef.current !== seq) return;
            setSettled((prev) =>
              prev && prev.key === requestKey && prev.gateway === gateway
                ? { ...prev, antigravityDetail: undefined }
                : prev,
            );
          });
      })
      .catch((err: unknown) => {
        if (cancelled || seqRef.current !== seq) return;
        const msg =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Could not check where this chat can run.";
        setSettled({
          key: requestKey,
          gateway,
          data: null,
          antigravityDetail: undefined,
          error: msg,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [requestKey, entry, agentId, projectId, poolId, requirePool, gateway]);

  if (!enabled) {
    return { data: null, antigravityDetail: undefined, loading: false, error: null };
  }
  if (!connected) {
    return { data: null, antigravityDetail: undefined, loading: false, error: DISCONNECTED_ERROR };
  }

  const current = settled && settled.key === requestKey && settled.gateway === gateway ? settled : null;
  return {
    data: current ? current.data : (settled?.data ?? null),
    antigravityDetail: current ? current.antigravityDetail : settled?.antigravityDetail,
    loading: current === null,
    error: current ? current.error : null,
  };
}
