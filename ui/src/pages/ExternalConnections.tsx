import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Loader2, Phone, PlugZap, RefreshCcw, Search } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ChannelConnectDialog } from "@/components/connections/ChannelConnectDialog";
import { MessagingChannels } from "@/components/connections/MessagingChannels";
import { ConnectDialog } from "@/components/connections/ConnectDialog";
import { AllowedSenders } from "@/components/connections/AllowedSenders";
import { PairingRequests } from "@/components/connections/PairingRequests";
import {
  givesLine,
  managedCapabilityLabel,
  providerAccountName,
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
import { safeAppPath } from "@/lib/safe-app-path";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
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
    "state, and connects, reconnects and disconnects them. Its messaging apps section is what was the Messaging page: " +
    "set up, repair, test, inbound routing and disconnect for every messaging and email app.",
  skills: ["ui-connections", "ui-messaging"],
  panel: {
    autoOpen: false,
    title: "Connections",
    placeholder: "Ask about connecting an account…",
    greeting: "I can tell you what is connected and help you connect something new.",
  },
  prompts: [
    { id: "connected-now", label: "What is connected?", prompt: "What is connected on this installation, and is anything in need of attention?" },
    {
      id: "connect-channel",
      label: "Connect a messaging app",
      mode: "draft",
      prompt: "Help me connect a new messaging app. Tell me which apps I can use and walk me through setting one up.",
    },
  ],
});

type DialogState = { manifest: ConnectionManifest; reconnect?: { itemId: string; capabilities?: string[] } } | null;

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
  const [confirmLocalOnly, setConfirmLocalOnly] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    // Messaging apps read their own status, so they still show when the connection service is down.
    const [catalogue, list] = await Promise.all([
      gw.request("connections.catalogue", {}),
      gw.request("connections.list", {}),
    ]);
    if (catalogue.ok) {
      const payload = catalogue.payload as Catalogue;
      setAdapters(payload.adapters);
      if (payload.signIn) setSignIn(payload.signIn);
      if (payload.channelForms) setChannelForms(payload.channelForms);
      if (payload.ownerAgentId) setOwnerAgentId(payload.ownerAgentId);
    }
    if (list.ok) setAccounts((list.payload as { connections: ConnectedAccount[] }).connections);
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
    (label: string, prompt?: string) => {
      setDialog(null);
      openWithPrompt(prompt ?? setupPrompt(label), { mode: "send" });
    },
    [openWithPrompt],
  );
  // Read again by the messaging apps, after a disconnect restarts an inbox that signed in with it.
  const [channelsRead, setChannelsRead] = useState(0);

  const openDisconnect = (account: ConnectedAccount) => {
    setConfirming(account);
    setConfirmLocalOnly(account.clientKind === "brokered" && account.clientAvailable === false);
  };

  const disconnect = async () => {
    if (!confirming) return;
    setRemoving(true);
    const res = await gw.request("connections.disconnect", {
      adapter: confirming.adapter,
      itemId: confirming.connectionRef.id,
      ...(confirmLocalOnly ? { localOnly: true } : {}),
    });
    setRemoving(false);
    if (!res.ok) {
      const details = res.error?.details as { code?: unknown } | undefined;
      if (!confirmLocalOnly && details?.code === "client_unavailable") {
        // The connect client is no longer loaded; require an explicit click for local removal.
        setConfirmLocalOnly(true);
        return;
      }
      setConfirming(null);
      setConfirmLocalOnly(false);
      toast.error("Could not disconnect", { description: res.error?.message });
      return;
    }
    const label = confirming.label;
    const usedBy = confirming.usedBy;
    setConfirming(null);
    setConfirmLocalOnly(false);
    toast.success(`${label} disconnected`);
    await load();
    if (usedBy?.length) {
      // The inbox restarts and fails to sign in, which takes a moment to show.
      window.setTimeout(() => setChannelsRead((count) => count + 1), 3_000);
    }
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
    const back = safeAppPath(searchParams.get("back"));
    if (back) setBackTo(back);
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
    () =>
      adapters.filter((adapter) =>
        matches(
          query,
          adapter.label,
          adapter.description,
          ...accountsOf(adapter.id).flatMap((a) => [a.displayName, a.accountEmail, a.apiTarget]),
        ),
      ),
    [accountsOf, adapters, query],
  );
  const inGroup = (group: "accounts" | "storage") =>
    visibleAdapters.filter((adapter) => (adapter.presentation?.group ?? "accounts") === group);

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
          titleAction={(
            <AssistExplainButton
              prompt="Explain Connections: what connecting an account, a storage service or a messaging app lets my agents do, which agent can use each one, how a new sender on a messaging app gets approved, and where the passwords and tokens are kept."
              title="Help with connections"
            />
          )}
          description="Accounts, storage and messaging apps your agents can reach. Your AI services are on Accounts."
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
                      onReconnect={(account) =>
                        setDialog({
                          manifest,
                          reconnect: {
                            itemId: account.connectionRef.id,
                            ...(account.clientKind === "brokered"
                              ? {
                                  capabilities:
                                    account.grantedCapabilities && account.grantedCapabilities.length > 0
                                      ? account.grantedCapabilities
                                      : manifest.brokered?.offered === true
                                        ? manifest.brokered.capabilities
                                        : undefined,
                                }
                              : {}),
                          },
                        })
                      }
                      onDisconnect={openDisconnect}
                      onAskAssistant={() => askAssistant(manifest.label)}
                    />
                  ))}
                </Group>
              ),
            )}
            <MessagingChannels
              query={query}
              refreshKey={channelsRead}
              tokenForms={channelForms.map((form) => form.channel)}
              onTokenConnect={(channel, label, enablePatch) => {
                const form = channelForms.find((entry) => entry.channel === channel);
                if (form) setChannelDialog({ form, label, enablePatch });
              }}
              renderChannelExtras={(channel) => (
                <PairingRequests channel={channel} flush onApproved={() => setApprovals((count) => count + 1)} />
              )}
              renderChannelDetails={(channel, accounts) =>
                accounts.length === 0 ? (
                  <AllowedSenders channel={channel} refreshKey={approvals} />
                ) : (
                  <div className="space-y-3 empty:hidden">
                    {accounts.map((account) => (
                      <AllowedSenders
                        key={account.accountId}
                        channel={channel}
                        accountId={account.accountId}
                        accountName={accounts.length > 1 ? (account.name ?? account.accountId) : undefined}
                        refreshKey={approvals}
                      />
                    ))}
                  </div>
                )
              }
            />
            {matches(query, "Phone lines") && (
              <Group title="Phone">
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
              </Group>
            )}
            {groups.every(([, rows]) => rows.length === 0) && !query && (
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
          onAskAssistant={(prompt) => askAssistant(dialog.manifest.label, prompt)}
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
            <h2 id="connection-disconnect-title" className="mb-1 text-sm font-semibold">
              {confirmLocalOnly
                ? `Remove ${confirming.displayName ?? confirming.label}?`
                : `Disconnect ${confirming.displayName ?? confirming.label}?`}
            </h2>
            {confirmLocalOnly ? (
              <p className="mb-4 text-xs text-muted-foreground">
                Remove from this install. Player One&apos;s connect service couldn&apos;t be reached, so also remove Player One from your{" "}
                {providerAccountName(confirming.adapter, confirming.label)} account&apos;s permissions page.
              </p>
            ) : (
              <p className="mb-4 text-xs text-muted-foreground">
                Your agents lose access to {confirming.displayName ?? confirming.accountEmail ?? "this account"}, and anything that uses it stops working until you connect it again.
                {confirming.clientKind === "brokered"
                  ? " Arc will also revoke the connection before removing it."
                  : confirming.revocationConfigured
                    ? " Arc will also ask the provider to revoke the refresh token."
                    : ""}
              </p>
            )}
            {confirming.usedBy?.some((user) => user.channel === "email") && (
              <p className="mb-4 text-xs">
                {confirming.usedBy.length === 1 ? "The email inbox " : "The email inboxes "}
                <span className="font-medium">
                  {confirming.usedBy.map((user) => user.address ?? user.accountId).join(", ")}
                </span>{" "}
                {confirming.usedBy.length === 1 ? "signs" : "sign"} in with it, and stops receiving and sending mail until you connect it again.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setConfirming(null);
                  setConfirmLocalOnly(false);
                }}
              >
                Cancel
              </Button>
              <Button size="sm" variant="destructive" disabled={removing} onClick={() => void disconnect()}>
                {removing && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {confirmLocalOnly ? "Remove from this install" : "Disconnect"}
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
  onReconnect: (account: ConnectedAccount) => void;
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
            {gives || manifest.description}
            {terms && <> · <a className="underline-offset-2 hover:underline" href={terms} target="_blank" rel="noopener noreferrer">Terms</a></>}
            {privacy && <> · <a className="underline-offset-2 hover:underline" href={privacy} target="_blank" rel="noopener noreferrer">Privacy</a></>}
          </div>
          {manifest.brokered && manifest.brokered.offered === false && (
            <div className="mt-0.5 text-xs text-muted-foreground">{manifest.brokered.reason}</div>
          )}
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
        <ul className="ml-0 mt-2.5 space-y-2 sm:ml-11 sm:mt-2 sm:space-y-1.5">
          {accounts.map((account) => (
            <li key={account.connectionRef.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:flex-nowrap">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green-500" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {account.displayName ?? account.accountEmail ?? "Connected"}
                    {account.displayName && account.accountEmail && (
                      <span className="font-normal text-muted-foreground"> · {account.accountEmail}</span>
                    )}
                  </div>
                  {(account.apiTarget || account.access) && (
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {account.apiTarget}
                      {account.apiTarget && account.access ? " · " : ""}
                      {account.access === "readwrite" ? "Read & write" : account.access === "readonly" ? "Read-only" : ""}
                    </div>
                  )}
                  {account.clientKind === "brokered" && account.grantedCapabilities && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {account.grantedCapabilities.length > 0
                        ? account.grantedCapabilities
                            .map((cap) => managedCapabilityLabel(account.adapter, cap))
                            .join(" · ")
                        : "No permissions granted"}
                    </div>
                  )}
                </div>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={!signInReady} onClick={() => onReconnect(account)}>Reconnect</Button>
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onDisconnect(account)}>Disconnect</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
