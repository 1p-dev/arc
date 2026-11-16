import { useCallback, useEffect, useState } from "react";
import { Activity, CheckCircle2, Loader2, RefreshCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { listVoiceConnections } from "@/gateway/voiceGatewayApi";
import { isLiveCallRefused } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

type CheckStatus = "idle" | "running" | "pass" | "fail" | "warn";

type HealthCheck = {
  label: string;
  status: CheckStatus;
  detail?: string;
  durationMs?: number;
};

const STATUS_ICON: Record<CheckStatus, React.ReactNode> = {
  idle: <Activity className="h-4 w-4 text-muted-foreground" />,
  running: <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />,
  pass: <CheckCircle2 className="h-4 w-4 text-[hsl(var(--status-done))]" />,
  fail: <XCircle className="h-4 w-4 text-destructive" />,
  warn: <Activity className="h-4 w-4 text-[hsl(var(--status-warn))]" />,
};

const STATUS_CLASS: Record<CheckStatus, string> = {
  idle: "border-border",
  running: "border-border",
  pass: "border-[hsl(var(--status-done)/0.3)]",
  fail: "border-destructive/30",
  warn: "border-[hsl(var(--status-warn)/0.3)]",
};

function makeChecks(): HealthCheck[] {
  return [
    { label: "VOICE_BOT_URL configured", status: "idle" },
    { label: "Tunnel connected", status: "idle" },
    { label: "Tunnel round-trip", status: "idle" },
    { label: "Voice provider connections", status: "idle" },
  ];
}

type GwResponse<T = unknown> = { ok: boolean; payload?: T; error?: { message?: string } };

const HEALTH_ASSIST_DEF = defineAssist({
  id: "settings-voice-health",
  title: "Voice health",
  coverage: {
    level: "partial",
    notes:
      "The Voice Health checks are read-only diagnostics that run from the page. Each agent's voice and calls are " +
      "on the Calls tab, and set on the agent's page or with the voice tool.",
  },
  summary:
    "Admin → Voice Models → Health: the checks that trace the call path (tunnel configured, connected, round-trip, " +
    "the voice providers' connections). Each agent's voice and calls are on the Calls tab.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice health",
    placeholder: "Ask about voice health…",
    greeting: "I can read the voice checks with you, and say what to fix to get calls working.",
  },
  prompts: [
    {
      id: "voice-not-working",
      label: "Why isn't voice working?",
      prompt: "Walk through my voice health: which check is failing and what I need to fix to get calls working.",
    },
  ],
});

export function VoiceHealthSection() {
  useAssistDefinition(HEALTH_ASSIST_DEF, "tab");
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const [checks, setChecks] = useState<HealthCheck[]>(makeChecks);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<string | null>(null);
  const [voiceBotVersion, setVoiceBotVersion] = useState<string | null>(null);

  const updateCheck = useCallback(
    (index: number, patch: Partial<HealthCheck>) =>
      setChecks((prev) => prev.map((c, i) => (i === index ? { ...c, ...patch } : c))),
    [],
  );

  const runChecks = useCallback(async () => {
    if (!gateway) return;
    setRunning(true);
    setChecks(makeChecks());

    const skip = (from: number, reason: string) => {
      for (let i = from; i < 4; i++) updateCheck(i, { status: "idle", detail: `Skipped -- ${reason}` });
      setRunning(false);
      setLastRun(new Date().toLocaleTimeString());
    };

    if (gatewayStatus !== "connected") {
      updateCheck(0, { status: "idle", detail: "Skipped -- runtime not connected" });
      skip(1, "runtime not connected");
      return;
    }

    // 0: VOICE_BOT_URL configured
    updateCheck(0, { status: "running" });
    let tunnelConfigured = false;
    setVoiceBotVersion(null);
    try {
      const res = await gateway.request("voice.tunnel.status", {}) as GwResponse<{
        configured?: boolean;
        connected?: boolean;
        voiceBotUrl?: string;
        voiceBotVersion?: string | null;
        reason?: string;
      }>;
      tunnelConfigured = res.ok && res.payload?.configured === true;
      if (res.payload?.voiceBotVersion) setVoiceBotVersion(res.payload.voiceBotVersion);
      updateCheck(0, {
        status: tunnelConfigured ? "pass" : "fail",
        detail: tunnelConfigured
          ? `${res.payload?.voiceBotUrl}`
          : res.payload?.reason || "VOICE_BOT_URL is not set on the runtime",
      });
    } catch {
      updateCheck(0, { status: "fail", detail: "Could not query tunnel status" });
    }

    if (!tunnelConfigured) {
      skip(1, "VOICE_BOT_URL not configured");
      return;
    }

    // 1: Tunnel connected
    updateCheck(1, { status: "running" });
    let tunnelConnected = false;
    try {
      const res = await gateway.request("voice.tunnel.status", {}) as GwResponse<{
        connected?: boolean;
        gatewayId?: string;
      }>;
      tunnelConnected = res.ok && res.payload?.connected === true;
      updateCheck(1, {
        status: tunnelConnected ? "pass" : "fail",
        detail: tunnelConnected
          ? `Runtime ${res.payload?.gatewayId}`
          : "Tunnel WebSocket is not connected to the voice-bot",
      });
    } catch {
      updateCheck(1, { status: "fail", detail: "Could not query tunnel status" });
    }

    if (!tunnelConnected) {
      skip(2, "tunnel not connected");
      return;
    }

    // 2: Tunnel round-trip (runtime -> tunnel -> voice-bot -> tunnel -> runtime)
    updateCheck(2, { status: "running" });
    try {
      const t0 = performance.now();
      const res = await gateway.request("voice.tunnel.ping", {}) as GwResponse<{
        ok?: boolean;
        latencyMs?: number;
      }>;
      const wallMs = Math.round(performance.now() - t0);
      if (res.ok && res.payload?.ok) {
        updateCheck(2, {
          status: "pass",
          detail: `Voice-bot responded (tunnel ${res.payload.latencyMs ?? "?"}ms, wall ${wallMs}ms)`,
          durationMs: res.payload.latencyMs ?? wallMs,
        });
      } else {
        updateCheck(2, {
          status: "fail",
          detail: res.error?.message || "Ping failed",
          durationMs: wallMs,
        });
      }
    } catch (err) {
      updateCheck(2, {
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // 3: The voice providers' connections (Admin → Accounts): voice keeps no key of its own.
    updateCheck(3, { status: "running" });
    try {
      const t0 = performance.now();
      const connections = await listVoiceConnections(gateway);
      const ms = Math.round(performance.now() - t0);
      const connected = connections.filter((connection) => connection.connected).map((connection) => connection.provider);
      // A provider on an endpoint of its own speaks replies there but takes no live call: a warning, in the runtime's words.
      const noLiveCalls = connections.filter(isLiveCallRefused);
      updateCheck(3, {
        status: connected.length > 0 && noLiveCalls.length === 0 ? "pass" : "warn",
        detail: connected.length > 0
          ? [`Connected: ${connected.map(voiceProviderLabel).join(", ")}`, ...noLiveCalls.map((connection) => connection.liveCallsMessage)].join(" ")
          : "No voice provider is connected. Connect OpenAI or ElevenLabs on the Accounts page.",
        durationMs: ms,
      });
    } catch (err) {
      updateCheck(3, {
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    setRunning(false);
    setLastRun(new Date().toLocaleTimeString());
  }, [gateway, gatewayStatus, updateCheck]);

  // Auto-run on mount
  useEffect(() => {
    if (gateway && gatewayStatus === "connected") {
      void runChecks();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const overallStatus = checks.every((c) => c.status === "pass")
    ? "pass"
    : checks.some((c) => c.status === "fail")
      ? "fail"
      : checks.some((c) => c.status === "running")
        ? "running"
        : "idle";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5 flex items-center gap-2">
            Voice Health
            {overallStatus === "pass" ? (
              <span className="inline-flex items-center rounded-full border border-[hsl(var(--status-done)/0.3)] px-2 py-0.5 text-xs font-medium text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]">All OK</span>
            ) : overallStatus === "fail" ? (
              <span className="inline-flex items-center rounded-full border border-destructive/30 px-2 py-0.5 text-xs font-medium text-destructive">Issues</span>
            ) : null}
          </h2>
          <p className="text-xs text-muted-foreground">
            Traces the real voice path: runtime tunnel to shared voice-bot.
            {voiceBotVersion && <span className="ml-2 font-mono">v{voiceBotVersion}</span>}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void runChecks()} disabled={running}>
          {running ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" />
          )}
          Run
        </Button>
      </div>
      <div className="space-y-3">
        {checks.map((check, index) => (
          <div
            key={index}
            className={`flex items-start gap-3 rounded-lg border px-4 py-3 ${STATUS_CLASS[check.status]}`}
          >
            <div className="mt-0.5 shrink-0">{STATUS_ICON[check.status]}</div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">{check.label}</span>
                {check.durationMs !== undefined ? (
                  <span className="text-xs text-muted-foreground">{check.durationMs}ms</span>
                ) : null}
              </div>
              {check.detail ? (
                <div className="mt-0.5 text-xs text-muted-foreground break-all">{check.detail}</div>
              ) : null}
            </div>
          </div>
        ))}
        {lastRun ? (
          <div className="text-xs text-muted-foreground pt-1">Last checked at {lastRun}</div>
        ) : null}
      </div>
    </div>
  );
}
