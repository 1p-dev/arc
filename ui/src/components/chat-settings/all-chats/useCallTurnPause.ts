import { useCallback, useEffect, useState } from "react";
import { patchConfig } from "@/gateway/configPatch";
import { useGateway } from "@/gateway/hooks";
import { callTurnPausePatch, readCallTurnPause, type CallTurnPause } from "@/lib/call-turn-pause";

/**
 * The installation's pause before a caller's turn ends, read from the config and written to it (`config.get`, then
 * `config.patch` through `patchConfig`). `pause` is null until it is read; `problem` says a read or a save failed, and
 * a failed save puts the choice back.
 */
export function useCallTurnPause() {
  const gw = useGateway();
  const [pause, setPause] = useState<CallTurnPause | null>(null);
  const [problem, setProblem] = useState<"read" | "save" | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void gw
      .request("config.get", {})
      .then((answer) => {
        if (!live) return;
        if (!answer.ok) {
          setProblem("read");
          return;
        }
        setPause(readCallTurnPause((answer.payload as { config?: unknown } | undefined)?.config));
      })
      .catch(() => {
        if (live) setProblem("read");
      });
    return () => {
      live = false;
    };
  }, [gw]);

  const choose = useCallback(
    async (next: CallTurnPause) => {
      const before = pause;
      setPause(next);
      setProblem(null);
      setSaving(true);
      try {
        await patchConfig(gw, callTurnPausePatch(next));
      } catch {
        setPause(before);
        setProblem("save");
      } finally {
        setSaving(false);
      }
    },
    [gw, pause],
  );

  return { pause, problem, saving, choose };
}
