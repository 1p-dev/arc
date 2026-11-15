import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertCircle, Unplug, Webhook } from "lucide-react";
import { toast } from "sonner";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { SegmentedFilter, type SegmentedFilterOption } from "@/components/SegmentedFilter";
import { COMMS_ACTION_BUTTON_CLASS } from "@/components/communications/communications-classes";
import { PageRefreshButton } from "@/components/communications/PageRefreshButton";
import { SectionSkeleton } from "@/components/communications/SectionSkeleton";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useGateway } from "@/gateway/hooks";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useNow } from "@/hooks/useNow";
import { RevokeWebhookDialog } from "./webhooks/RevokeWebhookDialog";
import { WebhookSections } from "./webhooks/WebhookSections";
import {
  WEBHOOK_KINDS,
  webhookEntries,
  webhookKey,
  type WebhookEntry,
  type WebhookKind,
  type WebhookListPayload,
} from "./webhooks/webhook-entries";

/**
 * Admin › Communications › Webhooks (`/admin/webhooks`): the addresses other
 * services post to, one section per kind, each row with its address to copy,
 * its switch and Revoke. Phone lines is its sibling and is drawn the same way.
 * Making a webhook is the agent's job through the `webhook` tool, so the page
 * has no create form; it says where creation lives instead, because operators
 * went looking for a button and concluded the feature was broken.
 */
export const WEBHOOKS_DESCRIPTION =
  "Addresses other services post to, to run an agent, send you a message or start a flow. Ask your agent to make one.";

type Capabilities = { webhooks: { available: boolean; reason?: string } };

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const msg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  throw new Error(msg);
}

const WEBHOOKS_ASSIST_DEF = defineAssist({
  id: "manage-webhooks",
  title: "Webhooks",
  coverage: {
    level: "info",
    notes:
      "The page lists webhooks, switches the runtime's ones off and on, and revokes them; creating one is done by asking the agent.",
  },
  summary:
    "The Webhooks page: the addresses an outside system posts to so that it runs an agent turn, sends a message, starts a " +
    "flow or answers a one-shot wait. One section per kind; each row shows its address with Copy and Open, how it checks " +
    "a caller, its owner, how often it has fired and its last error, with a switch (agent turns and messages) and Revoke. " +
    "There is no create form by design: ask me to make one and I will hand back the address.",
  context:
    "The `webhooks` skill covers how inbound webhooks work and how they map to flows and triggers " +
    "(one_shot / flow_trigger / consumer kinds). Creating an endpoint is an agent action via the " +
    "`webhook` tool, which owns naming, path-as-secret auth, expiry and the delivery abuse guard; this " +
    "page is the list, switch and revoke surface for what exists. Wiring a webhook to a flow lives in that " +
    "skill and the `flow-router` skill. Endpoints answer on `/webhooks/<name>`; hand out that URL and " +
    "not `hooks.path`, which tenant ingress does not route. Inbound webhooks also have to be switched " +
    "on (`hooks.enabled`) or nothing will accept a request -- the page says so when they are off, and " +
    "an owner agent can switch them on itself.",
  skills: ["ui-webhooks"],
  panel: {
    autoOpen: true,
    title: "Webhooks",
    placeholder: "Ask about webhooks…",
  },
});

export default function Webhooks() {
  useAssistDefinition(WEBHOOKS_ASSIST_DEF, "page");
  const gw = useGateway();
  const { query } = useHeaderSearch();
  const now = useNow(30_000).getTime();

  const [data, setData] = useState<WebhookListPayload | null>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [kind, setKind] = useState<"all" | WebhookKind>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<WebhookEntry | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [list, cap] = await Promise.all([
        gwCall<WebhookListPayload>(gw, "webhook.list"),
        gwCall<{ capabilities: Capabilities }>(gw, "flow.runtime.capabilities").then((r) => r.capabilities).catch(() => null),
      ]);
      setData(list);
      setCaps(cap);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [gw]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const id = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const entries = useMemo(() => webhookEntries(data), [data]);

  const kindOptions = useMemo<SegmentedFilterOption<"all" | WebhookKind>[]>(() => {
    const present = WEBHOOK_KINDS.map((section) => ({
      value: section.kind,
      label: section.title,
      count: entries.filter((entry) => entry.kind === section.kind).length,
    })).filter((option) => option.count > 0);
    return [{ value: "all", label: "All", count: entries.length }, ...present];
  }, [entries]);
  // A kind that has gone (its last webhook revoked) leaves nothing to show under it.
  const shownKind = kindOptions.some((option) => option.value === kind) ? kind : "all";

  const revoke = useCallback(async (entry: WebhookEntry) => {
    if (!entry.revocable) return;
    const key = webhookKey(entry);
    setBusyKey(key);
    try {
      if (entry.kind === "one_shot") {
        await gwCall(gw, "webhook.revoke", { name: entry.name, reason: "explicit" });
      } else if (entry.kind === "consumer") {
        if (!entry.subscriptionId) throw new Error("consumer has no subscription id");
        await gwCall(gw, "webhook.consumer.revoke", { id: entry.subscriptionId });
      } else {
        // notify / agent_turn registry rows revoke by id.
        if (!entry.id) throw new Error("endpoint has no id");
        await gwCall(gw, "webhook.endpoint.revoke", { id: entry.id, reason: "explicit" });
      }
      toast.success(`${entry.name} revoked`);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusyKey(null);
      setRevoking(null);
    }
  }, [gw, refresh]);

  // Switch a unified-registry row off or on. For config-declared hooks this writes
  // a DB override that survives the next config reconcile (so the operator's
  // "off" sticks without editing 1p.json).
  const setEnabled = useCallback(async (entry: WebhookEntry, enabled: boolean) => {
    if (!entry.id) return;
    const key = webhookKey(entry);
    setBusyKey(key);
    try {
      await gwCall(gw, "webhook.setEnabled", { id: entry.id, enabled });
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusyKey(null);
    }
  }, [gw, refresh]);

  const firstLoad = data === null && error === null;
  const showSkeleton = useDelayedTrue(firstLoad, LOADER_DELAY_MS);
  const missing = error !== null && /unknown method:/i.test(error);
  const switchedOff = caps !== null && !caps.webhooks.available;
  const refreshFailed = error !== null && data !== null && !missing;
  const receivingAt = caps?.webhooks.available && data?.publicUrl ? data.publicUrl : null;

  let body: ReactNode;
  if (firstLoad) {
    body = showSkeleton ? <SectionSkeleton label="Loading the webhooks" /> : null;
  } else if (missing) {
    body = (
      <EmptyState
        icon={Unplug}
        title="Webhooks are not available on this runtime"
        description="It has no webhook methods yet. Restart or update the runtime and come back."
      />
    );
  } else if (data === null) {
    body = (
      <div role="alert">
        <EmptyState
          icon={AlertCircle}
          title="Couldn’t load the webhooks"
          description={error}
          action={
            <Button type="button" size="sm" variant="outline" className={COMMS_ACTION_BUTTON_CLASS} disabled={loading} onClick={() => void refresh()}>
              Try again
            </Button>
          }
        />
      </div>
    );
  } else if (entries.length === 0) {
    body = (
      <EmptyState
        icon={Webhook}
        title="No webhooks yet"
        description="Ask your agent for one, for example “make a webhook that runs an agent turn for my main agent”. It makes the address and hands it to you."
      />
    );
  } else {
    body = (
      <WebhookSections
        entries={entries}
        kind={shownKind}
        query={query.trim()}
        now={now}
        busyKey={busyKey}
        onSwitch={(entry, on) => void setEnabled(entry, on)}
        onRevoke={(entry) => setRevoking(entry)}
      />
    );
  }

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={Webhook}
          title="Webhooks"
          titleAction={
            <AssistExplainButton
              prompt="Explain webhooks: what an inbound webhook is for, what happens when one fires, and how I keep it from being triggered by anyone."
              title="Help with webhooks"
            />
          }
          description={WEBHOOKS_DESCRIPTION}
          actions={<PageRefreshButton refreshing={loading} onRefresh={() => void refresh()} />}
        />
      }
    >
      <div className="space-y-8" data-communications-page="webhooks" data-assist-surface="Admin › Webhooks">
        {switchedOff || refreshFailed || receivingAt ? (
          <div className="space-y-3">
            {switchedOff ? (
              <Notice tone="warning" accent>
                <AlertCircle aria-hidden="true" />
                <NoticeTitle>Webhooks are switched off on this instance</NoticeTitle>
                {caps?.webhooks.reason ? <NoticeText>{caps.webhooks.reason}</NoticeText> : null}
              </Notice>
            ) : null}
            {refreshFailed ? (
              <Notice tone="warning" accent role="alert">
                <AlertCircle aria-hidden="true" />
                <NoticeText>Couldn’t refresh, so this is the last list the runtime gave: {error}</NoticeText>
              </Notice>
            ) : null}
            {receivingAt ? (
              <p className="text-sm text-muted-foreground">
                Each webhook answers at{" "}
                <code className="break-all font-mono text-xs text-foreground" translate="no">
                  {receivingAt}/webhooks/&lt;name&gt;
                </code>
              </p>
            ) : null}
          </div>
        ) : null}

        {kindOptions.length > 2 && data !== null ? (
          // Wider than a phone when every kind is present, so the track scrolls inside its own row.
          <div className="-mx-1 overflow-x-auto px-1 py-0.5 scrollbar-none">
            <div className="w-max">
              <SegmentedFilter<"all" | WebhookKind> label="Show webhooks of one kind" value={shownKind} onChange={setKind} options={kindOptions} />
            </div>
          </div>
        ) : null}

        {body}
      </div>

      <RevokeWebhookDialog
        entry={revoking}
        busy={revoking !== null && busyKey === webhookKey(revoking)}
        onCancel={() => setRevoking(null)}
        onConfirm={(entry) => void revoke(entry)}
      />
    </PageShell>
  );
}
