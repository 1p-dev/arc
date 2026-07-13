import { useCallback, useState } from "react";

type AlertAttentionState = {
  inputKey: string;
  knownAlertKeys: string[];
  freshAlertKeys: string[];
};

type AlertAttentionOptions = {
  ready: boolean;
  selected: boolean;
};

/**
 * Drives notification-style alert motion. Existing alerts establish the
 * baseline, newly-added alert states animate, and selecting the surface
 * acknowledges every current alert until its state changes.
 */
export function useAlertAttention(
  activeAlertKeys: readonly string[],
  { ready, selected }: AlertAttentionOptions,
) {
  const normalizedAlertKeys = Array.from(new Set(activeAlertKeys)).sort();
  const inputKey = JSON.stringify([ready, selected, normalizedAlertKeys]);
  const [attention, setAttention] = useState<AlertAttentionState>(() => ({
    inputKey,
    knownAlertKeys: ready ? normalizedAlertKeys : [],
    freshAlertKeys: [],
  }));

  let currentAttention = attention;
  if (attention.inputKey !== inputKey) {
    const active = new Set(normalizedAlertKeys);
    const known = new Set(attention.knownAlertKeys);
    const fresh = new Set<string>();

    if (ready && !selected) {
      for (const alertKey of attention.freshAlertKeys) {
        if (active.has(alertKey)) fresh.add(alertKey);
      }
      for (const alertKey of normalizedAlertKeys) {
        if (!known.has(alertKey)) fresh.add(alertKey);
      }
    }

    currentAttention = {
      inputKey,
      knownAlertKeys: ready ? normalizedAlertKeys : [],
      freshAlertKeys: Array.from(fresh),
    };
    setAttention(currentAttention);
  }

  const acknowledge = useCallback(() => {
    setAttention((current) =>
      current.freshAlertKeys.length > 0 ? { ...current, freshAlertKeys: [] } : current,
    );
  }, []);

  return {
    acknowledge,
    shouldAnimate: ready && !selected && currentAttention.freshAlertKeys.length > 0,
  };
}
