import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { Loader2, Monitor } from "lucide-react";
import { EASY_SURFACE } from "@/components/EasyLogo";
import { LoginLogo } from "@/components/setup/LoginLogo";
import { GateScreen } from "@/components/setup/GateScreen";
import { Button } from "@/components/ui/button";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { getEasyAuthUrl, loadConfig } from "@/gateway/settings";
import {
  buildDeviceRedirect,
  navigateToRedirect,
  parseDeviceConnectQuery,
  platformLabel,
  type DeviceConnectParse,
} from "@/lib/device-connect";

/**
 * The consent step of Easy Rider's browser sign-in.
 *
 * Rider opens this page in the user's own browser; the app's own auth gate
 * puts the login form in front of it when there is no session, at this URL,
 * so the query survives and the page renders once the user is through. On
 * Approve the session asks the runtime for a one-time code and hands it back
 * to Rider's loopback listener, which redeems it for its own tokens. Nothing
 * Rider needs is ever in this page's URL.
 */
export default function ConnectDevice() {
  const [search] = useSearchParams();
  const parsed: DeviceConnectParse = useMemo(() => parseDeviceConnectQuery(search), [search]);
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!parsed.request) {
    return (
      <ConsentCard title="This connection request is not valid">
        <p className="text-sm text-muted-foreground">{parsed.reason}</p>
        <p className="text-sm text-muted-foreground">
          Start the connection again from Easy Rider on the computer you want to connect.
        </p>
      </ConsentCard>
    );
  }

  const { state, codeChallenge, redirectUri, deviceName, platform } = parsed.request;

  function leaveTo(params: Record<string, string>): boolean {
    const target = buildDeviceRedirect(redirectUri, params);
    if (!target) {
      // parseDeviceConnectQuery already refused anything else, so this is
      // unreachable rather than routine -- and it stays a refusal, not a
      // navigation, if it ever becomes reachable.
      setError("Easy Rider asked to be sent somewhere that is not this computer.");
      return false;
    }
    navigateToRedirect(target);
    return true;
  }

  async function approve() {
    setBusy("approve");
    setError(null);
    try {
      const config = loadConfig();
      const api = createEasyAuthApi(getEasyAuthUrl(), () => config.sidecarToken);
      const { code } = await api.createDeviceCode({
        state,
        codeChallenge,
        redirectUri,
        deviceName,
        platform,
      });
      if (!leaveTo({ code, state })) {
        setBusy(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect this computer.");
      setBusy(null);
    }
  }

  function cancel() {
    setBusy("cancel");
    setError(null);
    if (!leaveTo({ error: "access_denied", state })) {
      setBusy(null);
    }
  }

  return (
    <ConsentCard title={`Connect Easy Rider on ${deviceName}?`}>
      <p className="text-sm text-muted-foreground">
        This lets agents on this instance reach this computer, under the mode you choose in Easy Rider.
      </p>
      <div className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm text-foreground">
        <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">{deviceName}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{platformLabel(platform)}</span>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-3">
        <Button className="flex-1" onClick={() => void approve()} disabled={busy !== null}>
          {busy === "approve" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          Approve
        </Button>
        <Button variant="outline" className="flex-1" onClick={cancel} disabled={busy !== null}>
          Cancel
        </Button>
      </div>
    </ConsentCard>
  );
}

function ConsentCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <GateScreen contentClassName="max-w-md">
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex justify-center px-8 py-6" style={{ backgroundColor: EASY_SURFACE }}>
          <LoginLogo className="h-6 !self-center" />
        </div>
        <div className="space-y-4 p-8">
          <h1 className="text-lg font-semibold text-foreground">{title}</h1>
          {children}
        </div>
      </div>
    </GateScreen>
  );
}
