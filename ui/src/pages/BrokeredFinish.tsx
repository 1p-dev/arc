import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { managedCapabilityLabel } from "@/components/connections/connection-model";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { loadConfig } from "@/gateway/settings";

type ConfirmPayload = {
  kind: "confirm";
  intentId: string;
  adapter: string;
  label: string;
  accountEmail?: string;
  capabilities: string[];
  csrfToken: string;
};

type ViewState =
  | { kind: "loading" }
  | ConfirmPayload
  | { kind: "connected"; label: string; accountEmail?: string }
  | { kind: "cancelled"; label: string }
  | { kind: "error"; title: string; message: string };

/**
 * Confirmation step for a pending brokered OAuth connection.
 * Lives inside the app's operator auth gate: the user signs in first if needed,
 * sees which account and services will be connected, and confirms via POST with
 * the `__Host-cfin` cookie and bound CSRF token. GET never binds.
 */
export default function BrokeredFinish() {
  const gw = useGateway();
  const [searchParams] = useSearchParams();
  const intent = searchParams.get("intent")?.trim() ?? "";
  const [state, setState] = useState<ViewState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);

  const authHeaders = (): Record<string, string> => {
    const saved = loadConfig();
    const bearer = saved.sidecarToken || gw.token;
    return {
      Accept: "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    };
  };

  useEffect(() => {
    if (!intent) {
      setState({
        kind: "error",
        title: "Connection not found",
        message: "This connection link is missing its identifier. Return to Arc and connect again.",
      });
      return;
    }
    let active = true;
    const baseUrl = (gw.httpBaseUrl || "").replace(/\/+$/, "");
    void fetch(`${baseUrl}/oauth/brokered/finish?intent=${encodeURIComponent(intent)}`, {
      method: "GET",
      credentials: "same-origin",
      headers: authHeaders(),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!active) return;
        if (res.ok && body.kind === "confirm" && typeof body.csrfToken === "string") {
          setState({
            kind: "confirm",
            intentId: String(body.intentId ?? intent),
            adapter: String(body.adapter ?? ""),
            label: String(body.label ?? "Connection"),
            accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
            capabilities: Array.isArray(body.capabilities)
              ? body.capabilities.filter((entry): entry is string => typeof entry === "string")
              : [],
            csrfToken: body.csrfToken,
          });
          return;
        }
        if (res.ok && body.status === "already_complete") {
          setState({ kind: "connected", label: String(body.label ?? "Connection") });
          return;
        }
        setState({
          kind: "error",
          title: body.error === "expired" ? "Connection expired" : "Connection cancelled",
          message:
            typeof body.message === "string" && body.message
              ? body.message
              : "This pending connection could not be confirmed. Return to Arc and connect again.",
        });
      })
      .catch(() => {
        if (!active) return;
        setState({
          kind: "error",
          title: "Connection could not be confirmed",
          message: "Could not reach this install. Return to Arc and try again.",
        });
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per intent
  }, [intent]);

  const submit = async (action: "confirm" | "cancel") => {
    if (state.kind !== "confirm") return;
    setBusy(true);
    try {
      const baseUrl = (gw.httpBaseUrl || "").replace(/\/+$/, "");
      const res = await fetch(`${baseUrl}/oauth/brokered/finish`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          ...authHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          intent: state.intentId,
          action,
          csrfToken: state.csrfToken,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok && body.status === "connected") {
        setState({
          kind: "connected",
          label: String(body.label ?? state.label),
          accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : state.accountEmail,
        });
        return;
      }
      if (res.ok && body.status === "cancelled") {
        setState({ kind: "cancelled", label: String(body.label ?? state.label) });
        return;
      }
      setState({
        kind: "error",
        title: "Connection not completed",
        message:
          typeof body.message === "string" && body.message
            ? body.message
            : "This pending connection could not be completed. Return to Arc and connect again.",
      });
    } catch {
      setState({
        kind: "error",
        title: "Connection not completed",
        message: "Could not reach this install. Return to Arc and try again.",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-sm">
        {state.kind === "loading" && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Checking pending connection
          </div>
        )}
        {state.kind === "confirm" && (
          <div className="space-y-4">
            <h1 className="text-lg font-semibold leading-tight">
              {state.accountEmail
                ? `Connect ${state.accountEmail} to this install?`
                : `Connect ${state.label} to this install?`}
            </h1>
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">Services granted for {state.label}</p>
              {state.capabilities.length > 0 ? (
                <ul className="flex flex-wrap gap-2" aria-label="Services granted">
                  {state.capabilities.map((cap) => (
                    <li
                      key={cap}
                      className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium"
                    >
                      {managedCapabilityLabel(state.adapter, cap)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">No permissions were granted for this connection.</p>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void submit("cancel")}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={busy} onClick={() => void submit("confirm")}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Connect
              </Button>
            </div>
          </div>
        )}
        {state.kind === "connected" && (
          <div className="space-y-3">
            <h1 className="text-lg font-semibold leading-tight">{state.label} connected</h1>
            <p className="text-sm text-muted-foreground">
              The connection is ready in Arc. You can close this tab and return to the chat.
            </p>
            <div className="pt-1">
              <Button asChild size="sm" variant="outline">
                <Link to="/admin/connections">Open Connections</Link>
              </Button>
            </div>
          </div>
        )}
        {state.kind === "cancelled" && (
          <div className="space-y-3">
            <h1 className="text-lg font-semibold leading-tight">Connection cancelled</h1>
            <p className="text-sm text-muted-foreground">
              {state.label} was not connected to this install. You can close this tab.
            </p>
            <div className="pt-1">
              <Button asChild size="sm" variant="outline">
                <Link to="/admin/connections">Open Connections</Link>
              </Button>
            </div>
          </div>
        )}
        {state.kind === "error" && (
          <div className="space-y-3">
            <h1 className="text-lg font-semibold leading-tight">{state.title}</h1>
            <Notice tone="danger" accent compact>
              <NoticeText>{state.message}</NoticeText>
            </Notice>
            <div className="pt-1">
              <Button asChild size="sm" variant="outline">
                <Link to="/admin/connections">Open Connections</Link>
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
