import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { lastSeen } from "../last-seen";
import { applyCompactionPatch } from "./compaction-patch";
import { readCompaction } from "./compaction-read";
import type { CompactionPatch, CompactionRead } from "./compaction-types";
import { saveCompaction } from "./compaction-write";

type Load = { status: "loading" } | { status: "failed" } | { status: "ready"; read: CompactionRead };

/** The settings each chat last showed (saves included), so Settings opens on them while it reads them again. */
const LAST_READ = lastSeen<CompactionRead>();

/**
 * A chat's compaction settings for the tab: the one read, and saves through
 * `sessions.patch`. A change shows at once (it is applied over the stored
 * values until the writer answers) and the writer's answer, then a fresh read,
 * replace it, so what stays is what the runtime holds. Saves go one after
 * another, so two quick changes land in order. A save that fails drops its
 * change from the screen and says so.
 */
export function useCompactionSettings(sessionKey: string) {
  const gateway = useGateway();
  const [load, setLoad] = useState<Load>(() => {
    const read = LAST_READ.get(sessionKey);
    return read ? { status: "ready", read } : { status: "loading" };
  });
  const [pending, setPending] = useState<readonly CompactionPatch[]>([]);
  const [saveFailed, setSaveFailed] = useState(false);
  const alive = useRef(true);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(async () => {
    try {
      const next = await readCompaction(gateway, sessionKey);
      if (alive.current) setLoad({ status: "ready", read: next });
    } catch {
      if (alive.current) setLoad((current) => (current.status === "ready" ? current : { status: "failed" }));
    }
  }, [gateway, sessionKey]);

  useEffect(() => {
    void read();
  }, [read]);

  useEffect(() => {
    if (load.status === "ready") LAST_READ.set(sessionKey, load.read);
  }, [load, sessionKey]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    void read();
  }, [read]);

  const save = useCallback(
    (patch: CompactionPatch) => {
      setSaveFailed(false);
      setPending((current) => [...current, patch]);
      const run = queue.current.then(async () => {
        const result = await saveCompaction(gateway, sessionKey, patch);
        if (!alive.current) return;
        if (result.ok) {
          setLoad((current) =>
            current.status === "ready" ? { status: "ready", read: { ...current.read, stored: result.stored } } : current,
          );
          await read();
        } else {
          setSaveFailed(true);
        }
        setPending((current) => current.filter((entry) => entry !== patch));
      });
      queue.current = run.catch(() => undefined);
      return run;
    },
    [gateway, read, sessionKey],
  );

  const shown = useMemo<CompactionRead | null>(() => {
    if (load.status !== "ready") return null;
    return { ...load.read, stored: pending.reduce(applyCompactionPatch, load.read.stored) };
  }, [load, pending]);

  return { status: load.status, read: shown, saving: pending.length > 0, saveFailed, save, retry };
}
