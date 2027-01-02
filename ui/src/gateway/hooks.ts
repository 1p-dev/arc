import { useContext, useEffect, useState } from "react";
import { GatewayContext } from "./store";
import type { GatewayClient } from "./client";
import type { AgentInfo, ConnectionStatus, ServerInfo } from "./types";

export function useGateway(): GatewayClient {
  return useContext(GatewayContext);
}

export function useGatewayStatus(): { status: ConnectionStatus; error: string | null } {
  const client = useGateway();
  const [status, setStatus] = useState<ConnectionStatus>(client.status);
  const [error, setError] = useState<string | null>(client.error);

  useEffect(() => {
    const unsub = client.onStatus((s, e) => {
      setStatus(s);
      setError(e ?? null);
    });
    // Sync in case status changed between render and effect
    setStatus(client.status);
    setError(client.error);
    return unsub;
  }, [client]);

  return { status, error };
}

export function useAgents(): AgentInfo[] {
  const client = useGateway();
  const [agents, setAgents] = useState<AgentInfo[]>(
    client.snapshot?.health.agents ?? [],
  );

  useEffect(() => {
    const unsub = client.onStatus(() => {
      setAgents(client.snapshot?.health.agents ?? []);
    });
    setAgents(client.snapshot?.health.agents ?? []);
    return unsub;
  }, [client]);

  return agents;
}

export function useServerInfo(): ServerInfo | null {
  const client = useGateway();
  const [info, setInfo] = useState<ServerInfo | null>(client.serverInfo);

  useEffect(() => {
    const unsub = client.onStatus(() => setInfo(client.serverInfo));
    setInfo(client.serverInfo);
    return unsub;
  }, [client]);

  return info;
}

export function useFeatures(): { methods: string[]; events: string[]; capabilities?: string[] } | null {
  const client = useGateway();
  const [features, setFeatures] = useState(client.features);

  useEffect(() => {
    const unsub = client.onStatus(() => setFeatures(client.features));
    setFeatures(client.features);
    return unsub;
  }, [client]);

  return features;
}
