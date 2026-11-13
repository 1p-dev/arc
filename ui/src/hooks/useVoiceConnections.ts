import { useCallback, useEffect, useMemo, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { listProviderVoices, listVoiceConnections } from "@/gateway/voiceGatewayApi";
import type { VoiceConnectionStatus, VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";

type UseVoiceConnectionsResult = {
  api: {
    listProviderVoices: (request: { provider: string }) => Promise<VoiceProviderVoiceRecord[]>;
  };
  /** Each voice provider's connection, in the runtime's order. */
  connections: VoiceConnectionStatus[];
  /** The voice providers whose connection can serve voice now. */
  connected: string[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<VoiceConnectionStatus[]>;
  ready: boolean;
};

/**
 * The voice providers' connections (`voice.connections`). Voice keeps no key
 * of its own: a call, a spoken reply and a voice list run on the provider's
 * one connection, made on the Providers page, so this hook only reads.
 */
export function useVoiceConnections(): UseVoiceConnectionsResult {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const ready = status === "connected";
  const api = useMemo(
    () => ({
      listProviderVoices: (request: { provider: string }) => listProviderVoices(gateway, request),
    }),
    [gateway],
  );
  const [connections, setConnections] = useState<VoiceConnectionStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<VoiceConnectionStatus[]> => {
    if (!ready) {
      setConnections([]);
      setError(null);
      return [];
    }
    setLoading(true);
    try {
      const next = await listVoiceConnections(gateway);
      setConnections(next);
      setError(null);
      return next;
    } catch (listError) {
      setError(listError instanceof Error ? listError.message : String(listError));
      return [];
    } finally {
      setLoading(false);
    }
  }, [gateway, ready]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connected = useMemo(
    () => connections.filter((connection) => connection.connected).map((connection) => connection.provider),
    [connections],
  );

  return { api, connections, connected, loading, error, refresh, ready };
}
