import { useCallback, useEffect, useState } from "react";
import { Activity, CheckCircle2, Loader2, RefreshCw, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { getVoiceBotBaseUrl } from "@/gateway/voiceBotApi";
import { listVoiceCredentials, prepareVoiceSession, endPreparedVoiceSession } from "@/gateway/voiceGatewayApi";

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
  pass: <CheckCircle2 className="h-4 w-4 text-emerald-500" />,
  fail: <XCircle className="h-4 w-4 text-destructive" />,
  warn: <Activity className="h-4 w-4 text-amber-500" />,
};

const STATUS_CLASS: Record<CheckStatus, string> = {
  idle: "border-border",
  running: "border-border",
  pass: "border-emerald-500/30",
  fail: "border-destructive/30",
  warn: "border-amber-500/30",
};

function makeChecks(): HealthCheck[] {
  return [
    { label: "Gateway connection", status: "idle" },
    { label: "Voice credentials", status: "idle" },
    { label: "Voice-bot reachable", status: "idle" },
    { label: "Voice session round-trip", status: "idle" },
  ];
}

export function VoiceHealthSection() {
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const [checks, setChecks] = useState<HealthCheck[]>(makeChecks);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<string | null>(null);

  const updateCheck = useCallback(
    (index: number, patch: Partial<HealthCheck>) =>
      setChecks((prev) => prev.map((c, i) => (i === index ? { ...c, ...patch } : c))),
    [],
  );

  const runChecks = useCallback(async () => {
    if (!gateway) return;
    setRunning(true);
    setChecks(makeChecks());

    // 0: Gateway connection
    updateCheck(0, { status: "running" });
    const gwConnected = gatewayStatus === "connected";
    updateCheck(0, {
      status: gwConnected ? "pass" : "fail",
      detail: gwConnected ? "Connected" : `Status: ${gatewayStatus}`,
    });

    if (!gwConnected) {
      updateCheck(1, { status: "fail", detail: "Gateway not connected" });
      updateCheck(2, { status: "idle", detail: "Skipped" });
      updateCheck(3, { status: "idle", detail: "Skipped" });
      setRunning(false);
      setLastRun(new Date().toLocaleTimeString());
      return;
    }

    // 1: Voice credentials
    updateCheck(1, { status: "running" });
    let credentialCount = 0;
    try {
      const t0 = performance.now();
      const creds = await listVoiceCredentials(gateway);
      const ms = Math.round(performance.now() - t0);
      credentialCount = creds.length;
      updateCheck(1, {
        status: credentialCount > 0 ? "pass" : "warn",
        detail: credentialCount > 0
          ? `${credentialCount} credential${credentialCount !== 1 ? "s" : ""} stored`
          : "No voice credentials configured",
        durationMs: ms,
      });
    } catch (err) {
      updateCheck(1, {
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // 2: Voice-bot reachability
    updateCheck(2, { status: "running" });
    let voiceBotOk = false;
    try {
      const t0 = performance.now();
      const res = await fetch(`${getVoiceBotBaseUrl()}/health`, { signal: AbortSignal.timeout(8000) });
      const ms = Math.round(performance.now() - t0);
      if (res.ok) {
        const body = await res.json() as { ok?: boolean; summary?: Record<string, unknown> };
        voiceBotOk = body.ok === true;
        const chatTarget = (body.summary as Record<string, unknown> | undefined)?.chat as Record<string, unknown> | undefined;
        updateCheck(2, {
          status: voiceBotOk ? "pass" : "warn",
          detail: voiceBotOk
            ? `Healthy${chatTarget?.target ? ` (target: ${chatTarget.target})` : ""}`
            : "Responded but reported not OK",
          durationMs: ms,
        });
      } else {
        updateCheck(2, { status: "fail", detail: `HTTP ${res.status} ${res.statusText}`, durationMs: ms });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateCheck(2, {
        status: "fail",
        detail: msg.includes("AbortError") || msg.includes("timeout") ? "Timed out (8s)" : msg,
      });
    }

    // 3: Voice session round-trip (start + end)
    updateCheck(3, { status: "running" });
    if (credentialCount === 0) {
      updateCheck(3, { status: "warn", detail: "Skipped -- no credentials to test with" });
    } else {
      try {
        const t0 = performance.now();
        const session = await prepareVoiceSession(gateway, {
          agentId: "main",
          sttProvider: "",
          sttModel: "",
          sttLanguage: "",
          ttsProvider: "",
          ttsModel: "",
        });
        const ms1 = Math.round(performance.now() - t0);
        if (!session.sessionKey) {
          updateCheck(3, { status: "fail", detail: "No sessionKey in response", durationMs: ms1 });
        } else {
          // Clean up the test session
          try {
            await endPreparedVoiceSession(gateway, { sessionKey: session.sessionKey });
          } catch {
            // Acceptable -- session may already be gone
          }
          const ms = Math.round(performance.now() - t0);
          updateCheck(3, {
            status: "pass",
            detail: `Session ${session.sessionKey.slice(0, 30)}...`,
            durationMs: ms,
          });
        }
      } catch (err) {
        updateCheck(3, {
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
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
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              Voice Health
              {overallStatus === "pass" ? (
                <Badge variant="outline" className="border-emerald-500/30 text-emerald-600 dark:text-emerald-400">
                  All OK
                </Badge>
              ) : overallStatus === "fail" ? (
                <Badge variant="outline" className="border-destructive/30 text-destructive">
                  Issues
                </Badge>
              ) : null}
            </CardTitle>
            <CardDescription>
              Check voice infrastructure: gateway, credentials, voice-bot, and session support.
            </CardDescription>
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
      </CardHeader>
      <CardContent className="space-y-3">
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
      </CardContent>
    </Card>
  );
}
