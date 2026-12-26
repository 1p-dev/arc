import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { listVoiceConnections } from "@/gateway/voiceGatewayApi";
import { isLiveCallRefused } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";

export type VoiceCheckState = "waiting" | "running" | "ok" | "note" | "failed" | "skipped";
export type VoiceCheck = { label: string; state: VoiceCheckState; detail?: string; ms?: number };

const LABELS = [
  "The voice service is set up",
  "This installation is connected to it",
  "It answers",
  "A service is connected for calls",
] as const;

const start = (): VoiceCheck[] => LABELS.map((label) => ({ label, state: "waiting" }));

type TunnelStatus = {
  configured?: boolean;
  connected?: boolean;
  voiceBotUrl?: string;
  voiceBotVersion?: string | null;
  gatewayId?: string;
  reason?: string;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The checks that follow a call's real path, in order: the voice service named on the runtime, the tunnel to it, a round
 * trip through it, and the services connected for voice. Without the voice service or the tunnel, the checks after it are skipped. They only read, and run
 * when the page opens and on asking again.
 */
export function useVoiceChecks() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [checks, setChecks] = useState<VoiceCheck[]>(start);
  const [running, setRunning] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  // Only the latest run writes, and none does once the page is left.
  const run = useRef(0);

  const check = useCallback(async () => {
    const mine = ++run.current;
    const results = start();
    const put = (index: number, result: Omit<VoiceCheck, "label">) => {
      results[index] = { label: LABELS[index], ...result };
      if (run.current === mine) setChecks([...results]);
    };
    const finish = (skipFrom: number = LABELS.length) => {
      for (let index = skipFrom; index < LABELS.length; index += 1) {
        put(index, { state: "skipped", detail: "Not checked, because the one before it failed." });
      }
      if (run.current !== mine) return;
      setRunning(false);
      setCheckedAt(new Date());
    };

    setRunning(true);
    setChecks(start());

    put(0, { state: "running" });
    let tunnel: TunnelStatus;
    try {
      const answer = await gateway.request("voice.tunnel.status", {});
      // The question itself was refused: its own reason, never a guess at the setting.
      if (!answer.ok) {
        const refused = (answer.error as { message?: string } | undefined)?.message;
        put(0, { state: "failed", detail: refused || "The runtime could not say." });
        return finish(1);
      }
      tunnel = (answer.payload as TunnelStatus | undefined) ?? {};
    } catch (error) {
      put(0, { state: "failed", detail: errorText(error) });
      return finish(1);
    }
    if (run.current === mine) setVersion(tunnel.voiceBotVersion ?? null);
    if (!tunnel.configured) {
      put(0, { state: "failed", detail: tunnel.reason || "VOICE_BOT_URL is not set on the runtime." });
      return finish(1);
    }
    put(0, { state: "ok", detail: tunnel.voiceBotUrl });
    if (!tunnel.connected) {
      put(1, { state: "failed", detail: "The runtime has no connection to the voice service." });
      return finish(2);
    }
    put(1, { state: "ok", detail: tunnel.gatewayId ? `Runtime ${tunnel.gatewayId}` : undefined });

    put(2, { state: "running" });
    try {
      const answer = await gateway.request("voice.tunnel.ping", {});
      const ping = answer.payload as { ok?: boolean; latencyMs?: number } | undefined;
      if (answer.ok && ping?.ok) put(2, { state: "ok", ms: ping.latencyMs });
      else put(2, { state: "failed", detail: (answer.error as { message?: string } | undefined)?.message || "It did not answer." });
    } catch (error) {
      put(2, { state: "failed", detail: errorText(error) });
    }

    put(3, { state: "running" });
    try {
      const connections = await listVoiceConnections(gateway);
      const connected = connections.filter((connection) => connection.connected);
      // One on an endpoint of its own speaks replies there and takes no call: said in the runtime's own words.
      const refused = connected.filter(isLiveCallRefused);
      put(3, {
        state: connected.length === refused.length ? "failed" : refused.length > 0 ? "note" : "ok",
        detail:
          connected.length > 0
            ? [
                `Connected: ${connected.map((connection) => voiceProviderLabel(connection.provider)).join(", ")}.`,
                ...refused.map((connection) => connection.liveCallsMessage),
              ].join(" ")
            : "No voice service is connected. Connect OpenAI or ElevenLabs in Accounts & Pools.",
      });
    } catch (error) {
      put(3, { state: "failed", detail: errorText(error) });
    }
    finish();
  }, [gateway]);

  useEffect(() => {
    if (status === "connected") void check();
    return () => {
      run.current += 1;
    };
  }, [check, status]);

  return { checks, running, checkedAt, version, check };
}
