import { useCallback, useRef } from "react";
import { loadPastCompactions } from "@/components/chat-settings/compaction/compaction-history";
import type { GatewayClient } from "@/gateway/client";

type Known = { gateway: GatewayClient; sessionKey: string; madeAt: Promise<number | null> };

async function readNewestIdleCompaction(
  gateway: GatewayClient,
  sessionKey: string,
): Promise<number | null> {
  const newest = (await loadPastCompactions(gateway, sessionKey)).find(
    (row) => row.startedBy === "idle",
  );
  const madeAt = newest?.createdAt ? Date.parse(newest.createdAt) : Number.NaN;
  return Number.isFinite(madeAt) ? madeAt : null;
}

/**
 * When the idle timer last compacted this chat, from its list of past compactions (epoch ms, null when it never did).
 *
 * The list carries every compaction's full summary, several megabytes in a long chat, so it is read once and the answer
 * kept. `forget` drops the answer when the list can have changed: a compaction ended, or the connection came back, since
 * one may have ended while the page was away. A read that fails is not kept, so the next one asks again.
 */
export function useNewestIdleCompaction(gateway: GatewayClient, sessionKey: string) {
  const known = useRef<Known | null>(null);

  const read = useCallback((): Promise<number | null> => {
    const held = known.current;
    if (held && held.gateway === gateway && held.sessionKey === sessionKey) return held.madeAt;
    const next: Known = {
      gateway,
      sessionKey,
      madeAt: readNewestIdleCompaction(gateway, sessionKey),
    };
    known.current = next;
    next.madeAt.catch(() => {
      if (known.current === next) known.current = null;
    });
    return next.madeAt;
  }, [gateway, sessionKey]);

  const forget = useCallback(() => {
    known.current = null;
  }, []);

  return { read, forget };
}
