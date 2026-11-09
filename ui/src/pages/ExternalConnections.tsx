import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Loader2, MessageCircle, Phone, PlugZap, RefreshCcw, Search } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ChannelConnectDialog } from "@/components/connections/ChannelConnectDialog";
import { ConnectDialog } from "@/components/connections/ConnectDialog";
import { AllowedSenders } from "@/components/connections/AllowedSenders";
import { PairingRequests } from "@/components/connections/PairingRequests";
import {
  givesLine,
  safeIcon,
  safeLink,
  type Catalogue,
  type ChannelForm,
  type ConnectedAccount,
  type ConnectionManifest,
  type SignInReadiness,
} from "@/components/connections/connection-model";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { bucketFor, type Bucket, type ChannelAccount } from "@/lib/channel-status";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition, useSiteAssist } from "@/site-assist/SiteAssistContext";

const CONNECTIONS_ASSIST_DEF = defineAssist({
  id: "admin-connections",
  title: "Connections",
  coverage: {
    level: "partial",
    notes:
      "The assistant can read what is connected and take the operator through connecting something, but the " +
      "secret and the sign-in itself are the operator's, in their browser.",
  },
  summary:
    "The Connections page lists the accounts and apps this installation's agents can reach, each with its " +
    "state, and connects, reconnects and disconnects them.",
  skills: ["ui-connections"],
  panel: {
    autoOpen: false,
    title: "Connections",
    placeholder: "Ask about connecting an account…",
    greeting: "I can tell you what is connected and help you connect something new.",
  },
  prompts: [
    { id: "connected-now", label: "What is connected?", prompt: "What is connected on this installation, and is anything in need of attention?" },
  ],
});

type ChannelsStatus = {
  channelOrder?: string[];
  channelLabels?: Record<string, string>;
  channels?: Record<string, { enablePatch?: Record<string, unknown> } | undefined>;
  channelAccounts?: Record<string, ChannelAccount[]>;
};

type DialogState = { manifest: ConnectionManifest; reconnect?: { itemId: string } } | null;

const STATE_WORDS: Record<Bucket, string> = {
  connected: "Connected",
  configured: "Set up, not running",
  error: "Needs attention",
  unconfigured: "Not connected",
  off: "Off",
};

function setupPrompt(label: string): string {
  return `Help me connect ${label}. Keep any secret out of the chat by asking for it through a secure field.`;
}

function matches(query: string, ...words: Array<string | undefined>): boolean {
  const wanted = query.trim().toLowerCase();
  return !wanted || words.some((word) => word?.toLowerCase().includes(wanted));
}

export default function ExternalConnections() {
  useAssistDefinition(CONNECTIONS_ASSIST_DEF, "page");
  const gw = useGateway();
  const { openWithPrompt } = useSiteAssist();
  const [adapters, setAdapters] = useState<ConnectionManifest[]>([]);
  const [signIn, setSignIn] = useState<SignInReadiness>({ ready: true });
  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  const [channels, setChannels] = useState<ChannelsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [channelForms, setChannelForms] = useState<ChannelForm[]>([]);
  // Each approval reads who may message the bots again.
  const [approvals, setApprovals] = useState(0);
  // An older runtime names no owner; its default agent was always main.
  const [ownerAgentId, setOwnerAgentId] = useState("main");
  const [channelDialog, setChannelDialog] = useState<{ form: ChannelForm; label: string; enablePatch?: Record<string, unknown> } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [confirming, setConfirming] = useState<ConnectedAccount | null>(null);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    // Each owner answers for itself: messaging apps still show when the connection service is down.
    const [catalogue, list, status] = await Promise.all([
      gw.request("connections.catalogue", {}),
      gw.request("connections.list", {}),
      gw.request("channels.status", { probe: false }),
    ]);
    if (catalogue.ok) {
      const payload = catalogue.payload as Catalogue;
      setAdapters(payload.adapters);
      if (payload.signIn) setSignIn(payload.signIn);
      if (payload.channelForms) setChannelForms(payload.channelForms);
      if (payload.ownerAgentId) setOwnerAgentId(payload.ownerAgentId);
    }
    if (list.ok) setAccounts((list.payload as { connections: ConnectedAccount[] }).connections);
    if (status.ok) setChannels(status.payload as ChannelsStatus);
    const failed = !catalogue.ok ? catalogue : !list.ok ? list : null;
    setError(failed ? failed.error?.message ?? "Could not read what is connected." : null);
  }, [gw]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load().finally(() => setRefreshing(false));
  }, [load]);

  const askAssistant = useCallback(
    (label: string) => {
      setDialog(null);
      openWithPrompt(setupPrompt(label), { mode: "send" });
    },
    [openWithPrompt],
  );

  const disconnect = async () => {
    if (!confirming) return;
    setRemoving(true);
    const res = await gw.request("connections.disconnect", {
      adapter: confirming.adapter,
      itemId: confirming.connectionRef.id,
    });
    setRemoving(false);
    setConfirming(null);
    if (!res.ok) {
      toast.error("Could not disconnect", { description: res.error?.message });
      return;
    }
    toast.success(`${confirming.label} disconnected`);
    await load();
  };

  // An agent's Connect card links here with ?connect=<adapter>: open that provider's steps once.
  const [searchParams, setSearchParams] = useSearchParams();
  const askedFor = searchParams.get("connect");
  const navigate = useNavigate();
  // Where to go back to after connecting, as the storage picker asks. Only a path in this app.
  const [backTo, setBackTo] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!askedFor || loading) return;
    const manifest = adapters.find((adapter) => adapter.id === askedFor);
    if (manifest && signIn.ready) setDialog({ manifest });
    const back = searchParams.get("back");
    if (back && /^\/(?![/\\])/u.test(back)) setBackTo(back);
    setSearchParams(
      (current) => {
        current.delete("connect");
        current.delete("back");
        return current;
      },
      { replace: true },
    );
  }, [adapters, askedFor, loading, searchParams, setSearchParams, signIn.ready]);

  const accountsOf = useCallback((id: string) => accounts.filter((account) => account.adapter === id), [accounts]);

  const visibleAdapters = useMemo(
    () => adapters.filter((adapter) => matches(query, adapter.label, adapter.description, ...accountsOf(adapter.id).map((a) => a.accountEmail))),
    [accountsOf, adapters, query],
  );
  const inGroup = (group: "accounts" | "storage") =>
    visibleAdapters.filter((adapter) => (adapter.presentation?.group ?? "accounts") === group);

  const channelRows = useMemo(() => {
    if (!channels) return [];
    const order = channels.channelOrder ?? Object.keys(channels.channels ?? {});
    return order
      .filter((id) => channels.channels?.[id] !== undefined)
      .map((id) => {
        const list = channels.channelAccounts?.[id] ?? [];
        const buckets = list.map(bucketFor);
        const state: Bucket =
          (["connected", "error", "configured"] as const).find((bucket) => buckets.includes(bucket)) ?? "unconfigured";
        return { id, label: channels.channelLabels?.[id] ?? id, state };
      })
      .filter((row) => matches(query, row.label));
  }, [channels, query]);

  const groups: Array<[string, ConnectionManifest[]]> = [
    ["Accounts", inGroup("accounts")],
    ["Storage", inGroup("storage")],
  ];

  return (
    <PageShell>
      <div className="space-y-6">
        <PageHeader
          icon={PlugZap}
          title="Connections"
          description="Accounts and apps your agents can reach. Your AI models are on Providers."
          actions={(
            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={refreshing || loading} onClick={() => void refresh()}>
              {refreshing
                ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <RefreshCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />}
              Refresh
            </Button>
          )}
        />

        {!signIn.ready && (
          <Notice tone="warning" accent>
            <NoticeTitle>Signing in needs a public https address</NoticeTitle>
            <NoticeText>
              Google, Microsoft and the others send you back to this installation after you sign in, and it has no public address they can reach. Connect stays off until it has one. Messaging apps are not affected.
            </NoticeText>
          </Notice>
        )}

        {error && (
          <Notice tone="danger" accent>
            <NoticeText>{error}</NoticeText>
          </Notice>
        )}

        <div className="relative max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input
            aria-label="Search connections"
            placeholder="Search"
            className="h-8 pl-8 text-xs"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Reading what is connected
          </div>
        ) : (
          <>
            {groups.map(([title, rows]) =>
              rows.length === 0 ? null : (
                <Group key={title} title={title}>
                  {rows.map((manifest) => (
                    <AdapterRow
                      key={manifest.id}
                      manifest={manifest}
                      accounts={accountsOf(manifest.id)}
                      signInReady={signIn.ready}
                      onConnect={() => setDialog({ manifest })}
                      onReconnect={(itemId) => setDialog({ manifest, reconnect: { itemId } })}
                      onDisconnect={setConfirming}
                      onAskAssistant={() => askAssistant(manifest.label)}
                    />
                  ))}
                </Group>
              ),
            )}
            {channelRows.length > 0 && (
              <Group title="Messaging apps">
                <li className="flex items-center gap-3 px-4 py-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted">
                    <Phone className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">Phone lines</div>
                    <div className="text-xs text-muted-foreground">Lines your agents answer and call from</div>
                  </div>
                  <Button asChild size="sm" variant="outline" className="h-8 shrink-0 text-xs">
                    <Link to="/admin/phone-lines">Manage</Link>
                  </Button>
                </li>
                {channelRows.map((row) => (
                  <li key={row.id} className="flex items-start gap-3 px-4 py-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted">
                      <MessageCircle className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div>
                        <div className="text-sm font-medium">{row.label}</div>
                        <div className="text-xs text-muted-foreground">{STATE_WORDS[row.state]}</div>
                      </div>
                      {row.state !== "unconfigured" && (
                        <>
                          <PairingRequests channel={row.id} onApproved={() => setApprovals((count) => count + 1)} />
                          <AllowedSenders channel={row.id} refreshKey={approvals} />
                        </>
                      )}
                    </div>
                    {(() => {
                      const form = row.state === "unconfigured" ? channelForms.find((entry) => entry.channel === row.id) : undefined;
                      return form ? (
                        <Button
                          size="sm"
                          className="h-8 shrink-0 text-xs"
                          onClick={() => setChannelDialog({ form, label: row.label, enablePatch: channels?.channels?.[row.id]?.enablePatch })}
                        >
                          Connect
                        </Button>
                      ) : (
                        <Button asChild size="sm" variant="outline" className="h-8 shrink-0 text-xs">
                          <Link to="/admin/channels">{row.state === "unconfigured" ? "Set up" : "Manage"}</Link>
                        </Button>
                      );
                    })()}
                  </li>
                ))}
              </Group>
            )}
            {groups.every(([, rows]) => rows.length === 0) && channelRows.length === 0 && (
              <EmptyState icon={PlugZap} title={query ? "Nothing matches that search" : "Nothing to connect here yet"} />
            )}
          </>
        )}
      </div>

      {dialog && (
        <ConnectDialog
          manifest={dialog.manifest}
          ownerAgentId={ownerAgentId}
          reconnect={dialog.reconnect}
          onClose={() => {
            setDialog(null);
            if (connected && backTo) navigate(backTo);
          }}
          onConnected={() => {
            setConnected(true);
            void load();
          }}
          onAskAssistant={() => askAssistant(dialog.manifest.label)}
        />
      )}

      {channelDialog && (
        <ChannelConnectDialog
          form={channelDialog.form}
          ownerAgentId={ownerAgentId}
          label={channelDialog.label}
          enablePatch={channelDialog.enablePatch}
          onClose={() => setChannelDialog(null)}
          onConnected={() => void load()}
          onAskAssistant={() => {
            setChannelDialog(null);
            openWithPrompt(setupPrompt(channelDialog.label), { mode: "send" });
          }}
        />
      )}

      {confirming && (
        <div role="dialog" aria-modal="true" aria-labelledby="connection-disconnect-title" className="fixed inset-0 z-40 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-lg">
            <h2 id="connection-disconnect-title" className="mb-1 text-sm font-semibold">Disconnect {confirming.label}?</h2>
            <p className="mb-4 text-xs text-muted-foreground">
              Your agents lose access to {confirming.accountEmail ?? "this account"}, and anything that uses it stops working until you connect it again.
            </p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button>
              <Button size="sm" variant="destructive" disabled={removing} onClick={() => void disconnect()}>
                {removing && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Disconnect
              </Button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h2>
      <ul className="divide-y divide-border rounded-lg border border-border bg-card">{children}</ul>
    </section>
  );
}

function AdapterRow({
  manifest,
  accounts,
  signInReady,
  onConnect,
  onReconnect,
  onDisconnect,
  onAskAssistant,
}: {
  manifest: ConnectionManifest;
  accounts: ConnectedAccount[];
  signInReady: boolean;
  onConnect: () => void;
  onReconnect: (itemId: string) => void;
  onDisconnect: (account: ConnectedAccount) => void;
  onAskAssistant: () => void;
}) {
  const icon = safeIcon(manifest.presentation?.iconUrl);
  const terms = safeLink(manifest.presentation?.termsUrl);
  const privacy = safeLink(manifest.presentation?.privacyUrl);
  const gives = givesLine(manifest.presentation?.gives ?? []);
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white ring-1 ring-border">
          {icon
            ? <img src={icon} alt="" className="h-5 w-5" />
            : <span className="text-sm font-semibold text-muted-foreground" aria-hidden="true">{manifest.label.charAt(0)}</span>}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{manifest.label}</div>
          <div className="text-xs text-muted-foreground">
            {gives}
            {terms && <> · <a className="underline-offset-2 hover:underline" href={terms} target="_blank" rel="noopener noreferrer">Terms</a></>}
            {privacy && <> · <a className="underline-offset-2 hover:underline" href={privacy} target="_blank" rel="noopener noreferrer">Privacy</a></>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="ghost" className="hidden h-8 text-xs sm:inline-flex" onClick={onAskAssistant}>Ask the assistant</Button>
          <Button
            size="sm"
            variant={accounts.length ? "outline" : "default"}
            className="h-8 text-xs"
            disabled={!signInReady}
            onClick={onConnect}
          >
            {accounts.length ? "Add another" : "Connect"}
          </Button>
        </div>
      </div>
      {accounts.length > 0 && (
        <ul className="ml-11 mt-2 space-y-1.5">
          {accounts.map((account) => (
            <li key={account.connectionRef.id} className="flex items-center gap-2 text-xs">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green-500" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{account.accountEmail ?? "Connected"}</span>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={!signInReady} onClick={() => onReconnect(account.connectionRef.id)}>Reconnect</Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onDisconnect(account)}>Disconnect</Button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
