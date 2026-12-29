import { useCallback, useContext, useEffect, useState } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Loader2, Play, RefreshCw, ShieldCheck, X, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GatewayContext } from "@/gateway/store";
import {
  getProviderApproval,
  sampleProvider,
  setProviderState,
  type ProviderApprovalCheck,
  type ProviderApprovalSummary,
} from "@/hooks/useFlowProviders";

interface ProviderApprovalPaneProps {
  providerId: string;
  onClose: () => void;
}

const CHECK_STYLE: Record<ProviderApprovalCheck["severity"], string> = {
  pass: "text-[hsl(var(--tone-success-fg))]",
  warn: "text-[hsl(var(--tone-warning-fg))]",
  block: "text-[hsl(var(--tone-danger-fg))]",
};

export default function ProviderApprovalPane({ providerId, onClose }: ProviderApprovalPaneProps) {
  const gw = useContext(GatewayContext);
  const [approval, setApproval] = useState<ProviderApprovalSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await getProviderApproval(gw, providerId);
    if (result.ok && result.approval) {
      setApproval(result.approval);
    } else {
      setError(result.error ?? "Failed to load provider approval.");
    }
    setLoading(false);
  }, [gw, providerId]);

  useEffect(() => {
    void load();
  }, [load]);

  const runSample = async () => {
    setBusy(true);
    const result = await sampleProvider(gw, providerId);
    setBusy(false);
    if (result.ok) {
      toast.success("Provider sample started");
      setTimeout(() => void load(), 1500);
      setTimeout(() => void load(), 4000);
    } else {
      toast.error(result.error ?? "Failed to sample provider");
    }
  };

  const activate = async () => {
    setBusy(true);
    const result = await setProviderState(gw, providerId, "active");
    setBusy(false);
    if (result.ok) {
      toast.success("Provider activated");
      await load();
    } else {
      toast.error(result.error ?? "Provider is not ready to activate");
      await load();
    }
  };

  const disable = async () => {
    setBusy(true);
    const result = await setProviderState(gw, providerId, "disabled");
    setBusy(false);
    if (result.ok) {
      toast.success("Provider disabled");
      await load();
    } else {
      toast.error(result.error ?? "Failed to disable provider");
    }
  };

  const provider = approval?.provider;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-primary" />
            <div className="truncate text-sm font-semibold">Provider approval</div>
            {provider && <Badge variant="outline" className="font-mono text-[11px]">{provider.state}</Badge>}
          </div>
          <div className="mt-1 truncate text-xs text-muted-foreground">
            {provider ? provider.name : providerId}
          </div>
        </div>
        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onClose} aria-label="Close provider approval">
          <X className="h-4 w-4" />
        </Button>
      </div>

      <QuietScroller axis="both" frameClassName="flex-1" className="overflow-auto px-4 py-4">
        {loading && !approval ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading provider approval...
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-sm text-[hsl(var(--tone-danger-fg))]">
            {error}
          </div>
        ) : approval && provider ? (
          <div className="space-y-5">
            <section>
              <div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">What this provider does</div>
              <p className="text-sm leading-6 text-foreground">
                {provider.description || "No description supplied."}
              </p>
            </section>

            {providerConfigDescription(provider) && (
              <section>
                <div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">Configured source</div>
                <p className="text-sm leading-6 text-foreground">
                  {providerConfigDescription(provider)}
                </p>
              </section>
            )}

            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Approval checks</div>
                <Badge variant={approval.ready ? "default" : "outline"} className={approval.ready ? "" : "border-rose-500/40 text-rose-700"}>
                  {approval.ready ? "Ready" : "Blocked"}
                </Badge>
              </div>
              <div className="divide-y rounded-xl border">
                {approval.checks.map((check) => (
                  <div key={check.id} className="flex gap-3 px-3 py-2.5">
                    <CheckIcon severity={check.severity} />
                    <div className="min-w-0 flex-1">
                      <div className={`text-sm font-medium ${CHECK_STYLE[check.severity]}`}>{check.label}</div>
                      <div className="mt-0.5 text-xs leading-5 text-muted-foreground">{check.message}</div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="grid gap-4 lg:grid-cols-2">
              <ApprovalInfo label="Events" values={approval.eventTypes} empty="No event types declared." />
              <ApprovalInfo label="Credentials" values={approval.requiredCredentials} empty="No credentials declared." />
              <ApprovalInfo label="Allowed hosts" values={approval.allowedHosts} empty="No host limits declared." />
              <ApprovalInfo
                label="Evidence"
                values={[
                  approval.hasProviderScript ? "provider.mjs" : "",
                  approval.hasBuildReport ? "build-report.md" : "",
                  approval.hasSuccessfulSample ? "successful dry-run sample" : "",
                ].filter(Boolean)}
                empty="No build evidence yet."
              />
            </section>

            <section>
              <div className="mb-2 text-[11px] uppercase tracking-wide text-muted-foreground">Flows this can start</div>
              {approval.matchingFlows.length === 0 ? (
                <div className="text-sm text-muted-foreground">No active flow trigger currently matches this provider.</div>
              ) : (
                <div className="divide-y rounded-xl border">
                  {approval.matchingFlows.map((flow) => (
                    <div key={flow.id} className="px-3 py-2.5">
                      <Link
                        to={`/manage/flows/library?workspace=${encodeURIComponent(provider.workspaceId)}`}
                        className="text-sm font-medium text-primary underline-offset-2 hover:underline"
                      >
                        {flow.flowName}
                      </Link>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {flow.matchedEventTypes.map((type) => (
                          <Badge key={type} variant="outline" className="font-mono text-[10px] px-1.5 py-0">
                            {type}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : null}
      </QuietScroller>

      <div className="flex items-center gap-2 border-t px-4 py-3">
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading || busy}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
        <Button variant="outline" size="sm" onClick={runSample} disabled={busy || !approval}>
          <Play className="mr-1.5 h-3.5 w-3.5" />
          Sample
        </Button>
        <div className="flex-1" />
        {provider?.state === "active" ? (
          <Button variant="outline" size="sm" onClick={disable} disabled={busy}>
            Disable
          </Button>
        ) : (
          <Button size="sm" onClick={activate} disabled={busy || !approval?.ready}>
            Activate
          </Button>
        )}
      </div>
    </div>
  );
}

function CheckIcon({ severity }: { severity: ProviderApprovalCheck["severity"] }) {
  if (severity === "pass") return <CheckCircle2 className="mt-0.5 h-4 w-4 text-[hsl(var(--tone-success-fg))]" />;
  if (severity === "warn") return <AlertTriangle className="mt-0.5 h-4 w-4 text-[hsl(var(--tone-warning-fg))]" />;
  return <XCircle className="mt-0.5 h-4 w-4 text-[hsl(var(--tone-danger-fg))]" />;
}

function ApprovalInfo({ label, values, empty }: { label: string; values: string[]; empty: string }) {
  return (
    <div>
      <div className="mb-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      {values.length === 0 ? (
        <div className="text-xs text-muted-foreground">{empty}</div>
      ) : (
        <div className="flex flex-wrap gap-1">
          {values.map((value) => (
            <Badge key={value} variant="outline" className="max-w-full truncate text-[11px]">
              {value}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

function providerConfigDescription(provider: ProviderApprovalSummary["provider"]): string {
  const manifest = provider.manifest;
  const direct = stringField(manifest.configDescription) ||
    stringField(manifest.configurationDescription);
  if (direct) return direct;

  const config = isRecord(manifest.config) ? stringField(manifest.config.description) : "";
  if (config) return config;

  const sources = Array.isArray(manifest.sources) ? manifest.sources : [];
  const sourceDescriptions = sources
    .map((source) => isRecord(source) ? stringField(source.description) : "")
    .filter(Boolean);
  if (sourceDescriptions.length === 1) return sourceDescriptions[0];
  if (sourceDescriptions.length > 1) {
    return `Configures ${sourceDescriptions.length} provider sources: ${sourceDescriptions.slice(0, 2).join("; ")}${sourceDescriptions.length > 2 ? "; ..." : ""}`;
  }

  return "";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
