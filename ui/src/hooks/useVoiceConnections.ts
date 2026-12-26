import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { listProviderVoices, listVoiceConnections, type VoiceCallChat } from "@/gateway/voiceGatewayApi";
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
 * one connection, made on the Accounts page, so this hook only reads. The call
 * button passes its chat (`sessionKey`), or the agent, pool and project of the new
 * chat it opens, so the answer follows that chat's pool.
 */
export function useVoiceConnections(options: VoiceCallChat = {}): UseVoiceConnectionsResult {
  const { sessionKey, agentId, poolId, projectId } = options;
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

  // Only the newest request sets the state: an answer for the chat asked about before can come back last. Every caller
  // still gets the answer to its own request.
  const newestRequestRef = useRef(0);

  const refresh = useCallback(async (): Promise<VoiceConnectionStatus[]> => {
    const request = ++newestRequestRef.current;
    const isNewest = () => newestRequestRef.current === request;
    if (!ready) {
      setConnections([]);
      setError(null);
      setLoading(false);
      return [];
    }
    setLoading(true);
    try {
      const next = await listVoiceConnections(gateway, { sessionKey, agentId, poolId, projectId });
      if (isNewest()) {
        setConnections(next);
        setError(null);
      }
      return next;
    } catch (listError) {
      if (isNewest()) setError(listError instanceof Error ? listError.message : String(listError));
      return [];
    } finally {
      if (isNewest()) setLoading(false);
    }
  }, [agentId, gateway, poolId, projectId, ready, sessionKey]);

  useEffect(() => {
    // `refresh` changes with the chat it asks about: another chat's list never stands in while this one is read, or
    // when its read fails.
    setConnections((shown) => (shown.length > 0 ? [] : shown));
    setError(null);
    void refresh();
  }, [refresh]);

  const connected = useMemo(
    () => connections.filter((connection) => connection.connected).map((connection) => connection.provider),
    [connections],
  );

  return { api, connections, connected, loading, error, refresh, ready };
}
