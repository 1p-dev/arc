import { Loader2, Shield, Copy, Check } from "lucide-react";
import { useState, useEffect } from "react";
import { useGateway } from "@/gateway/hooks";
import { saveConfig, defaultConfig } from "@/gateway/settings";

function CopyBox({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    navigator.clipboard.writeText(children).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <div
      onClick={handleCopy}
      className="flex items-center justify-between gap-2 bg-muted rounded-md px-3 py-2 cursor-pointer hover:bg-muted/80 transition-colors group"
    >
      <code className="text-xs text-foreground font-mono truncate">{children}</code>
      {copied ? (
        <Check className="w-3.5 h-3.5 text-green-500 shrink-0" />
      ) : (
        <Copy className="w-3.5 h-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
      )}
    </div>
  );
}

export function PairingPrompt() {
  const gateway = useGateway();

  function handleBack() {
    // Clear config so SetupGate shows the form
    saveConfig({ ...defaultConfig });
    gateway.disconnect();
  }

  // Poll silently every 5s to detect when pairing is approved.
  // retryPairing() suppresses intermediate status changes so the UI stays stable.
  useEffect(() => {
    const timer = setInterval(() => gateway.retryPairing(), 5000);
    return () => clearInterval(timer);
  }, [gateway]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-md text-center">
        <div className="bg-card border border-border rounded-xl p-8 space-y-6">
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-2xl bg-blue-500/10 flex items-center justify-center">
              <Shield className="w-8 h-8 text-blue-500" />
            </div>
          </div>

          <div>
            <h2 className="text-lg font-semibold text-foreground">Device Pairing Required</h2>
            <p className="text-sm text-muted-foreground mt-2">
              This device needs to be approved before it can connect.
            </p>
          </div>

          <div className="flex items-center justify-center gap-2 text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span className="text-sm">Waiting for approval&hellip;</span>
          </div>

          <div className="bg-muted/50 rounded-lg p-4 text-left space-y-4">
            <p className="text-sm font-semibold text-foreground">How to approve</p>

            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">From the CLI</p>
              <CopyBox>oclaw devices approve --latest</CopyBox>
            </div>

            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">Ask your agent</p>
              <CopyBox>/pair approve latest</CopyBox>
            </div>

            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">From the Control UI</p>
              <p className="text-sm text-muted-foreground">Open the Devices tab and approve the pending request.</p>
            </div>
          </div>

          <button
            onClick={handleBack}
            className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
          >
            Back
          </button>
        </div>
      </div>
    </div>
  );
}
