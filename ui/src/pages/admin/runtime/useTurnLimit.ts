import { useCallback, useEffect, useState } from "react";
import { patchConfig } from "@/gateway/configPatch";
import { useGateway } from "@/gateway/hooks";
import {
  readTurnLimit,
  turnLimitModePatch,
  turnLimitPatch,
  type TurnLimitMode,
  type TurnLimitSettings,
} from "@/lib/turn-limit";

/**
 * The one turn limit and its mode, read from the config and written to it (`config.get`, then `config.patch` through
 * `patchConfig`). `settings` is null until read; `problem` says a read or a save failed, and a failed save puts the
 * value back. Both keys hot-reload, so nothing restarts.
 */
export function useTurnLimit() {
  const gw = useGateway();
  const [settings, setSettings] = useState<TurnLimitSettings | null>(null);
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
        setSettings(readTurnLimit((answer.payload as { config?: unknown } | undefined)?.config));
      })
      .catch(() => {
        if (live) setProblem("read");
      });
    return () => {
      live = false;
    };
  }, [gw]);

  const save = useCallback(
    async (next: TurnLimitSettings, patch: Record<string, unknown>) => {
      const before = settings;
      setSettings(next);
      setProblem(null);
      setSaving(true);
      try {
        await patchConfig(gw, patch);
      } catch {
        setSettings(before);
        setProblem("save");
      } finally {
        setSaving(false);
      }
    },
    [gw, settings],
  );

  const setLimit = useCallback(
    (limit: number) => (settings ? save({ ...settings, limit }, turnLimitPatch(limit)) : Promise.resolve()),
    [save, settings],
  );
  const setMode = useCallback(
    (mode: TurnLimitMode) => (settings ? save({ ...settings, mode }, turnLimitModePatch(mode)) : Promise.resolve()),
    [save, settings],
  );

  return { settings, problem, saving, setLimit, setMode };
}
