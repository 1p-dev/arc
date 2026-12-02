import { useCallback, useEffect, useMemo, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import { useTabRoute } from "@/lib/tab-routes";
import { canTestOperatorChannel } from "@/lib/operator-test-channels";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { useGateway } from "@/gateway/hooks";
import { useOperatorRequests, type OperatorRequest } from "@/gateway/jobsApi";
import { isUrgentNotificationLevel } from "@/lib/notification-level";
import { QuestionContext, QuestionTitle } from "@/components/operator/QuestionText";
import { WaitingOnOthersList } from "@/components/operator/WaitingOnOthersList";
import { questionPlain } from "@/lib/question-text";
import { operatorAnswerSource } from "@/lib/operator-answer";
import {
  Bell,
  Check,
  ChevronDown,
  MessageCircle,
  Send,
  AlertTriangle,
  Power,
  Inbox,
  History,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Notice, NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";

// ---------------------------------------------------------------------------
// Official brand marks. Paths are the single-path simple-icons SVGs (mirror
// of each company's press-kit mark); colours are each platform's published
// primary brand colour:
//   Telegram #2AABEE · Slack Aubergine #4A154B · WhatsApp #25D366 ·
//   Signal #3A76F0 · Discord Blurple #5865F2 · LINE Green #06C755
// Inlined as React so `fill` paints the brand colour directly -- an <img>
// can't inherit currentColor, which is why a server-served SVG renders grey.
// ---------------------------------------------------------------------------
const BRAND_LOGOS: Record<string, { color: string; path: string }> = {
  telegram: {
    color: "#2AABEE",
    path: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  },
  slack: {
    color: "#4A154B",
    path: "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z",
  },
  whatsapp: {
    color: "#25D366",
    path: "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z",
  },
  signal: {
    color: "#3A76F0",
    path: "M12 0q-.934 0-1.83.139l.17 1.111a11 11 0 0 1 3.32 0l.172-1.111A12 12 0 0 0 12 0M9.152.34A12 12 0 0 0 5.77 1.742l.584.961a10.8 10.8 0 0 1 3.066-1.27zm5.696 0-.268 1.094a10.8 10.8 0 0 1 3.066 1.27l.584-.962A12 12 0 0 0 14.848.34M12 2.25a9.75 9.75 0 0 0-8.539 14.459c.074.134.1.292.064.441l-1.013 4.338 4.338-1.013a.62.62 0 0 1 .441.064A9.7 9.7 0 0 0 12 21.75c5.385 0 9.75-4.365 9.75-9.75S17.385 2.25 12 2.25m-7.092.068a12 12 0 0 0-2.59 2.59l.909.664a11 11 0 0 1 2.345-2.345zm14.184 0-.664.909a11 11 0 0 1 2.345 2.345l.909-.664a12 12 0 0 0-2.59-2.59M1.742 5.77A12 12 0 0 0 .34 9.152l1.094.268a10.8 10.8 0 0 1 1.269-3.066zm20.516 0-.961.584a10.8 10.8 0 0 1 1.27 3.066l1.093-.268a12 12 0 0 0-1.402-3.383M.138 10.168A12 12 0 0 0 0 12q0 .934.139 1.83l1.111-.17A11 11 0 0 1 1.125 12q0-.848.125-1.66zm23.723.002-1.111.17q.125.812.125 1.66c0 .848-.042 1.12-.125 1.66l1.111.172a12.1 12.1 0 0 0 0-3.662M1.434 14.58l-1.094.268a12 12 0 0 0 .96 2.591l-.265 1.14 1.096.255.36-1.539-.188-.365a10.8 10.8 0 0 1-.87-2.35m21.133 0a10.8 10.8 0 0 1-1.27 3.067l.962.584a12 12 0 0 0 1.402-3.383zm-1.793 3.848a11 11 0 0 1-2.345 2.345l.664.909a12 12 0 0 0 2.59-2.59zm-19.959 1.1L.357 21.48a1.8 1.8 0 0 0 2.162 2.161l1.954-.455-.256-1.095-1.953.455a.675.675 0 0 1-.81-.81l.454-1.954zm16.832 1.769a10.8 10.8 0 0 1-3.066 1.27l.268 1.093a12 12 0 0 0 3.382-1.402zm-10.94.213-1.54.36.256 1.095 1.139-.266c.814.415 1.683.74 2.591.961l.268-1.094a10.8 10.8 0 0 1-2.35-.869zm3.634 1.24-.172 1.111a12.1 12.1 0 0 0 3.662 0l-.17-1.111q-.812.125-1.66.125a11 11 0 0 1-1.66-.125",
  },
  discord: {
    color: "#5865F2",
    path: "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
  },
  line: {
    color: "#06C755",
    path: "M19.365 9.863c.349 0 .63.285.63.631 0 .345-.281.63-.63.63H17.61v1.125h1.755c.349 0 .63.283.63.63 0 .344-.281.629-.63.629h-2.386c-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63h2.386c.346 0 .627.285.627.63 0 .349-.281.63-.63.63H17.61v1.125h1.755zm-3.855 3.016c0 .27-.174.51-.432.596-.064.021-.133.031-.199.031-.211 0-.391-.09-.51-.25l-2.443-3.317v2.94c0 .344-.279.629-.631.629-.346 0-.626-.285-.626-.629V8.108c0-.27.173-.51.43-.595.06-.023.136-.033.194-.033.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63.345 0 .63.285.63.63v4.771zm-5.741 0c0 .344-.282.629-.631.629-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63.346 0 .628.285.628.63v4.771zm-2.466.629H4.917c-.345 0-.63-.285-.63-.629V8.108c0-.345.285-.63.63-.63.348 0 .63.285.63.63v4.141h1.756c.348 0 .629.283.629.63 0 .344-.282.629-.629.629M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608.391.082.923.258 1.058.59.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645 1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314",
  },
};

function BrandIcon({ id, enabled }: { id: string; enabled: boolean }) {
  const brand = BRAND_LOGOS[id];
  if (!brand) return null;
  // Always paint in brand colour -- desaturating on disabled hides the
  // brand identity and just reads as "grey icon". Opacity alone gives a
  // visible "off" cue while keeping the logo recognisable.
  return (
    <svg
      role="img"
      viewBox="0 0 24 24"
      aria-hidden
      className="w-5 h-5 sm:w-6 sm:h-6"
      style={{ fill: brand.color, opacity: enabled ? 1 : 0.55 }}
    >
      <path d={brand.path} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Channel catalogue -- what we know about each supported channel, with the
// fields to collect and a human label. Keys match channel plugin ids in
// Player One and the `operator.channels.<id>` config shape.
// ---------------------------------------------------------------------------

type ChannelSpec = {
  id: string;
  label: string;
  /** One-line description shown on the card. */
  blurb: string;
  /** Fields to collect. The first field is shown as the "target" summary. */
  fields: Array<{ key: string; label: string; placeholder: string; optional?: boolean }>;
};

// Channels listed here are supported by the Player One plugin runtime shipped
// with this runtime build. To add a new channel, verify the runtime exposes
// `api.runtime.channel.<id>.sendMessage<Channel>(to, text, opts?)` and add
// both here and to CHANNEL_SEND_FN in plugin/index.ts.
const CHANNEL_CATALOGUE: ChannelSpec[] = [
  { id: "in-app",    label: "In-app bell", blurb: "The inbox always records every item on this page; the active mode picks when the browser bell alerts.", fields: [] },
  { id: "telegram",  label: "Telegram",    blurb: "DM the operator on Telegram. Needs their chat id.",                        fields: [{ key: "chat_id", label: "Chat ID",        placeholder: "e.g. 123456789 (ask @userinfobot on Telegram)" }, { key: "account", label: "Bot account",      placeholder: "optional — which bot to send from", optional: true }] },
  { id: "slack",     label: "Slack",       blurb: "DM via a configured Slack workspace.",                                     fields: [{ key: "user_id", label: "Slack user ID",  placeholder: "e.g. U01ABC" },                                 { key: "account", label: "Workspace",       placeholder: "optional — which Slack account", optional: true }] },
  { id: "whatsapp",  label: "WhatsApp",    blurb: "DM over WhatsApp. Run the whatsapp-connect skill first.",                  fields: [{ key: "jid",     label: "JID",             placeholder: "e.g. 447700900456@c.us" },                       { key: "account", label: "Account",         placeholder: "optional", optional: true }] },
  { id: "signal",    label: "Signal",      blurb: "DM over Signal.",                                                          fields: [{ key: "to",      label: "Phone or UUID",   placeholder: "e.g. +447700900456" }] },
  { id: "discord",   label: "Discord",     blurb: "DM over Discord.",                                                         fields: [{ key: "user_id", label: "Discord user ID", placeholder: "e.g. 123456789012345678" },                      { key: "account", label: "Account",         placeholder: "optional", optional: true }] },
  { id: "line",      label: "LINE",        blurb: "DM over LINE.",                                                            fields: [{ key: "user_id", label: "LINE user ID",    placeholder: "User id" }] },
];

const CATALOGUE_BY_ID: Record<string, ChannelSpec> = Object.fromEntries(CHANNEL_CATALOGUE.map((c) => [c.id, c]));

// ---------------------------------------------------------------------------
// Urgency tiers -- plain-language labels, backed by the config tier keys.
// ---------------------------------------------------------------------------

type Tier = { key: "urgent" | "normal" | "low"; legacyKey?: "critical" | "fyi"; label: string; blurb: string };

const TIERS: Tier[] = [
  { key: "urgent", legacyKey: "critical", label: "Urgent", blurb: "Wake me up. Use every channel I have toggled on here." },
  { key: "normal",                        label: "Normal", blurb: "Work-hours visibility. Most asks land here." },
  { key: "low",    legacyKey: "fyi",      label: "Low",    blurb: "Low priority. Usually just the in-app bell." },
];

// ---------------------------------------------------------------------------

type ChannelTarget = Record<string, string>;
/**
 * Canonical shape: each channel id maps to an ARRAY of targets. In-app has an
 * empty array (no target fields). Legacy single-object configs arrive
 * normalised from the runtime.
 */
type ChannelTargets = Record<string, ChannelTarget[]>;
type Routing = Partial<Record<"default" | Tier["key"] | NonNullable<Tier["legacyKey"]>, string[]>>;
type UnverifiedOperatorChannel = {
  id?: string;
  channel: string;
  address: string;
  account?: string | null;
  label?: string | null;
  verified?: boolean;
  verifiedBy?: string | null;
  carriesRouting?: boolean;
};

function readTierChannels(routing: Routing, tier: Tier): string[] {
  const canonical = routing[tier.key];
  if (canonical !== undefined) return canonical;
  if (tier.legacyKey && routing[tier.legacyKey] !== undefined) return routing[tier.legacyKey] ?? [];
  return [];
}

function stripChannelFromRouting(routing: Routing, channelId: string): Routing {
  const next: Routing = {};
  for (const tier of TIERS) {
    const existing = routing[tier.key] ?? (tier.legacyKey ? routing[tier.legacyKey] : undefined);
    if (Array.isArray(existing)) {
      next[tier.key] = existing.filter((c) => c !== channelId);
    }
  }
  if (Array.isArray(routing.default)) {
    next.default = routing.default.filter((c) => c !== channelId);
  }
  return next;
}

const ALERTS_ASSIST_DEF = defineAssist({
  id: "manage-alerts",
  title: "Alerts",
  coverage: {
    level: "info",
    notes:
      "Alert routing is configured through operator-notification settings; this page lists the rules and " +
      "recent operator requests.",
  },
  summary:
    "The Alerts page: the rules for how the platform reaches the operator, plus recent operator requests " +
    "and notifications. It governs when and where the platform sends the operator alerts.",
  context:
    "This page is about how the PLATFORM notifies the OPERATOR (not inbound chat). The `communication` " +
    "skill covers setting up or changing where alerts go -- the `operator_notify` tool (one-way alerts) " +
    "and the `operator_channel_config` tool (managing the operator's alert channels). The page itself " +
    "mostly lists rules and recent requests. In the history, `Via` is where each answer came from; an answer " +
    "a connected coding tool gave on the operator's behalf reads `MCP · <its name>`.",
  panel: {
    autoOpen: true,
    title: "Alerts",
    placeholder: "Ask about alerts…",
  },
});

type AlertsTab = "routing" | "channels" | "history" | "others";
const ALERTS_TABS: readonly AlertsTab[] = ["routing", "channels", "history", "others"];

export default function Alerts() {
  useAssistDefinition(ALERTS_ASSIST_DEF, "page");
  const gw = useGateway();
  const [channels, setChannels] = useState<ChannelTargets>({});
  const [routing, setRouting] = useState<Routing>({});
  const [unverifiedChannels, setUnverifiedChannels] = useState<UnverifiedOperatorChannel[]>([]);
  const [loading, setLoading] = useState(true);

  // UI state
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [testState, setTestState] = useState<Record<string, "testing" | "ok" | "fail">>({});
  const [testError, setTestError] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  // Each tab is a route: /admin/alerts/<tab>, with Routing at the bare path.
  const { tab: activeTab, setTab: setActiveTab } = useTabRoute<AlertsTab>({
    basePath: "/admin/alerts",
    tabs: ALERTS_TABS,
    defaultTab: "routing",
  });

  const { requests: pendingRequests, respond: respondToRequest, cancel: cancelRequest } = useOperatorRequests({ status: "pending", limit: 50 });
  const [history, setHistory] = useState<OperatorRequest[]>([]);
  const [waitingOnOthers, setWaitingOnOthers] = useState<OperatorRequest[]>([]);

  const refreshConfig = useCallback(async () => {
    const res = await gw.request("operator.getConfig");
    if (res.ok && res.payload) {
      const payload = res.payload as {
        channels?: ChannelTargets;
        routing?: Routing;
        unverifiedChannels?: UnverifiedOperatorChannel[];
      };
      setChannels(payload.channels ?? {});
      setRouting(payload.routing ?? {});
      setUnverifiedChannels(Array.isArray(payload.unverifiedChannels) ? payload.unverifiedChannels : []);
    }
    setLoading(false);
  }, [gw]);

  const refreshHistory = useCallback(async () => {
    const res = await gw.request("operator.listRequests", { limit: 50 });
    if (res.ok && res.payload) {
      setHistory(((res.payload as { requests?: OperatorRequest[] }).requests ?? []).filter((r) => r.status !== "pending"));
    }
  }, [gw]);

  const refreshWaitingOnOthers = useCallback(async () => {
    const res = await gw.request("operator.listRequests", { recipient: "others", limit: 50 });
    if (res.ok && res.payload) {
      setWaitingOnOthers((res.payload as { requests?: OperatorRequest[] }).requests ?? []);
    }
  }, [gw]);

  useEffect(() => {
    void refreshConfig();
    void refreshHistory();
    void refreshWaitingOnOthers();
  }, [refreshConfig, refreshHistory, refreshWaitingOnOthers]);

  const saveConfig = useCallback(async (patch: { channels?: ChannelTargets | Record<string, null>; routing?: Routing }) => {
    setSaveError(null);
    const res = await gw.request("operator.setConfig", patch);
    if (res.ok && res.payload) {
      const payload = res.payload as {
        channels?: ChannelTargets;
        routing?: Routing;
        unverifiedChannels?: UnverifiedOperatorChannel[];
      };
      setChannels(payload.channels ?? {});
      setRouting(payload.routing ?? {});
      if (Array.isArray(payload.unverifiedChannels)) {
        setUnverifiedChannels(payload.unverifiedChannels);
      } else if ("unverifiedChannels" in payload) {
        setUnverifiedChannels([]);
      }
      return true;
    }
    const errPayload = (res.payload ?? {}) as { error?: string; message?: string };
    const errMsg = errPayload.message
      ?? errPayload.error
      ?? (res.error as { message?: string } | undefined)?.message
      ?? "Save failed. The runtime may not have the operator.setConfig method -- try restarting it after rebuilding the plugin.";
    setSaveError(errMsg);
    return false;
  }, [gw]);

  const isEnabled = useCallback(
    (id: string) => id === "in-app" || (channels[id]?.length ?? 0) > 0,
    [channels],
  );

  const draftFor = useCallback(
    (id: string) => drafts[id] ?? {},
    [drafts],
  );

  const updateDraft = useCallback((id: string, key: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), [key]: value } }));
  }, []);

  /**
   * Turn the in-flight draft into a target and append it to the channel's
   * target array. Works for both "first target" (channel was off) and
   * "add another" (channel already on).
   */
  const addTarget = useCallback(async (spec: ChannelSpec) => {
    if (spec.id === "in-app") return false;
    const draft = draftFor(spec.id);
    const next: ChannelTarget = {};
    for (const f of spec.fields) {
      const v = (draft[f.key] ?? "").trim();
      if (v) next[f.key] = v;
    }
    const requiredField = spec.fields.find((f) => !f.optional);
    if (requiredField && !next[requiredField.key]) return false;

    const currentTargets = channels[spec.id] ?? [];
    const ok = await saveConfig({ channels: { [spec.id]: [...currentTargets, next] } });
    if (ok) {
      setDrafts((prev) => { const n = { ...prev }; delete n[spec.id]; return n; });
      setExpandedId(null);
    }
    return ok;
  }, [channels, draftFor, saveConfig]);

  const removeTarget = useCallback(async (channelId: string, index: number) => {
    if (channelId === "in-app") return;
    const current = channels[channelId] ?? [];
    const next = current.filter((_, i) => i !== index);
    if (next.length === 0) {
      // Channel now has no targets -- disable it fully and strip from routing.
      await saveConfig({ channels: { [channelId]: null } as Record<string, null> });
      const nextRouting = stripChannelFromRouting(routing, channelId);
      if (Object.keys(nextRouting).length > 0) await saveConfig({ routing: nextRouting });
    } else {
      await saveConfig({ channels: { [channelId]: next } });
    }
  }, [channels, routing, saveConfig]);

  const disableChannel = useCallback(async (id: string) => {
    if (id === "in-app") return;
    await saveConfig({ channels: { [id]: null } as Record<string, null> });
    const nextRouting = stripChannelFromRouting(routing, id);
    if (Object.keys(nextRouting).length > 0) await saveConfig({ routing: nextRouting });
  }, [routing, saveConfig]);

  const toggleTier = useCallback(async (tier: Tier, channelId: string) => {
    const current = new Set(readTierChannels(routing, tier));
    if (current.has(channelId)) current.delete(channelId);
    else current.add(channelId);
    await saveConfig({ routing: { [tier.key]: Array.from(current) } });
  }, [routing, saveConfig]);

  /**
   * Tests every target on a channel. The backend returns per-target failures
   * tagged as `channel[label]` or `channel[#index]`, which we parse into a
   * per-target error map keyed by the same tag the UI displays.
   */
  const [targetErrors, setTargetErrors] = useState<Record<string, Record<string, string>>>({});

  const testChannel = useCallback(async (channelId: string) => {
    setTestState((s) => ({ ...s, [channelId]: "testing" }));
    setTestError((s) => { const n = { ...s }; delete n[channelId]; return n; });
    setTargetErrors((s) => { const n = { ...s }; delete n[channelId]; return n; });
    const res = await gw.request("operator.testChannel", { channel: channelId });
    const payload = (res.payload ?? {}) as { ok?: boolean; error?: string; failed?: Array<{ channel: string; error: string }> };

    // Parse per-target failures. Tag format: "channelId[label]" or "channelId[#N]" or bare "channelId".
    const perTarget: Record<string, string> = {};
    for (const f of payload.failed ?? []) {
      const m = f.channel.match(/^[^[]+\[(.+)\]$/);
      const key = m ? m[1] : "*"; // "*" = channel-level failure with no target tag
      perTarget[key] = f.error;
    }
    setTargetErrors((s) => ({ ...s, [channelId]: perTarget }));

    if (res.ok && payload.ok) {
      setTestState((s) => ({ ...s, [channelId]: "ok" }));
    } else {
      setTestState((s) => ({ ...s, [channelId]: "fail" }));
      setTestError((s) => ({ ...s, [channelId]: payload.error ?? "send_failed" }));
    }
  }, [gw]);

  /** Human label for a target: the user-supplied label, or a fallback summary. */
  const targetLabel = useCallback((spec: ChannelSpec, t: ChannelTarget, index: number): { label: string; key: string } => {
    const label = typeof t.label === "string" && t.label.trim() ? t.label.trim() : "";
    const primary = spec.fields[0] ? t[spec.fields[0].key] : undefined;
    if (label) return { label, key: label };
    if (primary) return { label: primary, key: `#${index}` };
    return { label: `target ${index + 1}`, key: `#${index}` };
  }, []);

  const enabledChannelIds = useMemo(
    () => CHANNEL_CATALOGUE.filter((c) => isEnabled(c.id)).map((c) => c.id),
    [isEnabled],
  );

  const pendingWaitingOnOthersCount = useMemo(
    () => waitingOnOthers.filter((req) => req.status === "pending").length,
    [waitingOnOthers],
  );

  // Short labels swap in on mobile so the long ones stay one line.
  // "Waiting on others" stays hidden on single-person installs with no third-party items (zero clutter).
  const showOthersTab = waitingOnOthers.length > 0 || activeTab === "others";
  const ALERT_TABS = useMemo(() => {
    const base: Array<{ key: AlertsTab; label: string; short: string; count?: number }> = [
      { key: "routing", label: "What to send where", short: "Routing" },
      { key: "channels", label: "Where to reach you", short: "Channels" },
      { key: "history", label: "Recent messages", short: "History" },
    ];
    if (showOthersTab) {
      base.push({
        key: "others",
        label: "Waiting on others",
        short: "Others",
        count: pendingWaitingOnOthersCount,
      });
    }
    return base;
  }, [showOthersTab, pendingWaitingOnOthersCount]);

  const ALERT_TAB_HEADERS = {
    routing: {
      title: "What to send where",
      description: "Which kinds of message reach you, and on which channel. Anything an agent or flow needs to ask you goes through here.",
      prompt: "Explain alert routing: what kinds of thing my agents will interrupt me about, and how I choose where each one arrives.",
    },
    channels: {
      title: "Where to reach you",
      description: "The ways we can reach you, and the addresses we use. Turn one on to start receiving there, and send a test to check it works.",
      prompt: "Explain alert channels: how I add a way to be reached, how to test one, and what happens if none of them are working.",
    },
    history: {
      title: "Recent messages",
      description: "What has been sent to you recently, and how you answered. Replies on any channel come straight back to the agent that asked.",
      prompt: "Explain this alert history: what is recorded here, and what happens to an ask I never replied to.",
    },
    others: {
      title: "Waiting on others",
      description: "Pending and recent questions or notices addressed to teammates and customers, with channel, level, age, and reply status.",
      prompt: "Explain Waiting on others: which items appear here and how replies from teammates or customers are tracked.",
    },
  } as const;
  const alertHeader = ALERT_TAB_HEADERS[activeTab];

  const stickyHeader = (
    <ResponsiveTabHeader>
      {ALERT_TABS.map((tab) => (
        <ResponsiveTab
          key={tab.key}
          active={activeTab === tab.key}
          onClick={() => {
            setActiveTab(tab.key);
            if (tab.key === "history") void refreshHistory();
            if (tab.key === "others") void refreshWaitingOnOthers();
          }}
        >
          <span className="hidden sm:inline">{tab.label}</span>
          <span className="sm:hidden">{tab.short}</span>
          {tab.count && tab.count > 0 ? (
            <span className="ml-1.5 inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-muted-foreground">
              {tab.count}
            </span>
          ) : null}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-6"
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Bell}
          title={alertHeader.title}
          titleAction={(
            <AssistExplainButton
              prompt={alertHeader.prompt}
              title="Help with alerts"
            />
          )}
          description={alertHeader.description}
        />
      )}
    >
      <div className="space-y-6">

      {saveError && (
        <Notice tone="danger" accent>
          <NoticeTitle>Couldn&rsquo;t save</NoticeTitle>
          <NoticeText>{saveError}</NoticeText>
        </Notice>
      )}

      {unverifiedChannels.length > 0 && (
        <Notice tone="warning" accent>
          <NoticeTitle>Not verified: alerts to you don&rsquo;t go here until you verify it.</NoticeTitle>
          <NoticeText>
            These channel rows on your contact card are not verified as yours yet, so alerts and flows to you will skip them until verified:
          </NoticeText>
          <ul className="mt-2 space-y-1 text-xs text-foreground">
            {unverifiedChannels.map((row) => {
              const label = CATALOGUE_BY_ID[row.channel]?.label ?? row.channel;
              return (
                <li key={row.id ?? `${row.channel}:${row.address}`}>
                  <span className="font-semibold">{label}</span>: <span className="font-mono">{row.address}</span>
                  {row.label ? <span className="text-muted-foreground"> ({row.label})</span> : null}
                </li>
              );
            })}
          </ul>
        </Notice>
      )}

      {/* Waiting for you -- only renders when non-empty */}
      {pendingRequests.length > 0 && (
        <Notice tone="warning" accent>
          <div className="flex items-center gap-2 mb-4">
            <Inbox className="w-4 h-4 text-[hsl(var(--notice-icon))]" />
            <h2 className="text-sm font-bold text-foreground">Waiting for you</h2>
            <span className="text-xs text-muted-foreground">{pendingRequests.length} pending</span>
          </div>
          <div className="space-y-4">
            {pendingRequests.map((req) => (
              <PendingRow
                key={req.id}
                request={req}
                onRespond={async (answer) => { await respondToRequest(req.id, answer); await refreshHistory(); }}
                onCancel={async () => { await cancelRequest(req.id); await refreshHistory(); }}
              />
            ))}
          </div>
        </Notice>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          {/* Tab 1: routing */}
          {activeTab === "routing" && (
            <section className="!mt-6">
              <p className="text-sm text-muted-foreground mb-6 max-w-2xl">
                Pick which channels get which kinds of notification in Current mode. The inbox always records every item; whether the browser bell alerts depends on your active mode.
              </p>
              <div className="space-y-3">
                {TIERS.map((tier) => {
                  const selected = new Set(readTierChannels(routing, tier));
                  return (
                    <div key={tier.key} className="rounded-lg bg-card shadow-surface p-5">
                      <div className="mb-4">
                        <div className="text-sm font-bold text-foreground">{tier.label}</div>
                        <div className="text-xs text-muted-foreground mt-0.5">{tier.blurb}</div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {enabledChannelIds.map((id) => {
                          const spec = CATALOGUE_BY_ID[id];
                          const active = id === "in-app" || selected.has(id);
                          const forced = id === "in-app";
                          return (
                            <button
                              key={id}
                              onClick={() => { if (!forced) void toggleTier(tier, id); }}
                              disabled={forced}
                              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                                active
                                  ? "bg-[color-mix(in_srgb,hsl(var(--brand-icon))_12%,hsl(var(--card)))] text-brand-icon"
                                  : "bg-card shadow-surface text-muted-foreground hover:bg-accent"
                              } ${forced ? "cursor-default" : "cursor-pointer"}`}
                              title={forced ? "Included in Current mode" : active ? "Click to remove" : "Click to add"}
                            >
                              {active && <Check className="w-3 h-3" />}
                              {spec?.label ?? id}
                            </button>
                          );
                        })}
                        <button
                          onClick={() => setActiveTab("channels")}
                          className="inline-flex items-center gap-1 rounded-full border border-dashed border-border bg-card px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer transition-colors"
                          title="Add another channel"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Tab 2: channels */}
          {activeTab === "channels" && (
            <section className="!mt-6">
              <p className="text-sm text-muted-foreground mb-6 max-w-2xl">
                Toggle on every place you want to receive messages. Each channel can have several contacts (e.g. two Telegram chats, or work &amp; personal email). The inbox always records every item.
              </p>
              <div className="grid gap-4">
              {CHANNEL_CATALOGUE.map((spec) => {
                const enabled = isEnabled(spec.id);
                const state = testState[spec.id];
                const targets = channels[spec.id] ?? [];
                const isExpanded = expandedId === spec.id;
                const perTarget = targetErrors[spec.id] ?? {};
                const unverifiedForChannel = unverifiedChannels.filter((row) => row.channel === spec.id);

                return (
                  <div
                    key={spec.id}
                    className={`rounded-lg transition-shadow overflow-hidden ${
                      enabled
                        ? "bg-card shadow-surface"
                        : "bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))]"
                    }`}
                  >
                    {/* Row layout: on phones we stack so the buttons get their own
                        line below the description — the inline arrangement was
                        running the primary button off the right edge once you
                        added the icon, label, description, Test, and On/Off
                        chips together. From sm: up the inline layout returns. */}
                    {/* Single tight row on every breakpoint: icon · (title +
                        single-line blurb) · action buttons. items-center keeps
                        the button vertically centered with the title so the
                        card feels balanced; truncate stops the blurb wrapping
                        and pushing the height. */}
                    <div className="flex items-center gap-2 sm:gap-3 px-2 sm:px-5 py-2.5 sm:py-4 min-w-0">
                      <div className={`shrink-0 flex items-center justify-center w-8 h-8 sm:w-10 sm:h-10 rounded-xl ${spec.id === "in-app" ? (enabled ? "bg-brand-icon/10 text-brand-icon" : "bg-muted text-muted-foreground") : "bg-muted/40"}`}>
                        {spec.id === "in-app"
                          ? <Bell className="w-4 h-4" />
                          : BRAND_LOGOS[spec.id]
                            ? <BrandIcon id={spec.id} enabled={enabled} />
                            : <MessageCircle className={`w-4 h-4 ${enabled ? "text-brand-icon" : "text-muted-foreground"}`} />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-bold text-foreground">{spec.label}</span>
                          {enabled && spec.id !== "in-app" && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]">
                              <Check className="w-2.5 h-2.5" /> on
                              {targets.length > 1 && <span className="ml-0.5">· {targets.length}</span>}
                            </span>
                          )}
                          {spec.id === "in-app" && (
                            <span className="text-[11px] text-muted-foreground">inbox always records</span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-snug truncate">
                          {enabled && targets.length === 0 ? "" : spec.blurb}
                        </p>
                        {unverifiedForChannel.length > 0 && (
                          <p className="text-xs text-[hsl(var(--notice-icon))] mt-1 leading-snug">
                            Not verified: alerts to you don&rsquo;t go here until you verify it (
                            {unverifiedForChannel.map((row) => row.address).join(", ")}).
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
                        {/* Messaging offers the same button on the same
                            channels, so both pages read one list. */}
                        {enabled && canTestOperatorChannel(spec.id) && (
                          <button
                            onClick={() => void testChannel(spec.id)}
                            disabled={state === "testing"}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer transition-colors"
                            title="Send a test notification to all configured targets"
                          >
                            {state === "ok" ? <Check className="w-3 h-3 text-[hsl(var(--status-done))]" /> :
                             state === "fail" ? <AlertTriangle className="w-3 h-3 text-destructive" /> :
                             <Send className="w-3 h-3" />}
                            <span className="hidden sm:inline">{state === "testing" ? "Testing…" : state === "ok" ? "Test sent" : state === "fail" ? "Failed" : "Test"}</span>
                          </button>
                        )}
                        {spec.id !== "in-app" && (
                          enabled ? (
                            <button
                              onClick={() => void disableChannel(spec.id)}
                              className="inline-flex items-center gap-1 rounded-full border border-border px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-muted-foreground hover:text-destructive hover:border-destructive/40 cursor-pointer transition-colors"
                              title="Turn off -- removes all targets for this channel"
                            >
                              <Power className="w-3 h-3" />
                              Off
                            </button>
                          ) : (
                            <button
                              onClick={() => setExpandedId(isExpanded ? null : spec.id)}
                              className="inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold hover:bg-primary/90 cursor-pointer transition-colors"
                            >
                              Turn on
                              <ChevronDown className={`w-3 h-3 transition-transform ${isExpanded ? "rotate-180" : ""}`} />
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {/* Channel-level test error (no target tag) */}
                    {enabled && state === "fail" && testError[spec.id] && !Object.keys(perTarget).length && (
                      <p className="px-5 pb-4 text-[11px] text-destructive">{testError[spec.id]}</p>
                    )}

                    {/* Target rows -- listed when the channel is enabled */}
                    {enabled && spec.id !== "in-app" && targets.length > 0 && (
                      <div className="px-5 pb-4 space-y-1.5">
                        {targets.map((t, i) => {
                          const { label, key } = targetLabel(spec, t, i);
                          const err = perTarget[key];
                          const primary = spec.fields[0] ? t[spec.fields[0].key] : undefined;
                          return (
                            <div
                              key={`${spec.id}-${i}-${label}`}
                              className={`flex items-center gap-2 rounded-xl px-3 py-2 text-xs ${
                                err
                                  ? "bg-[color-mix(in_srgb,hsl(var(--destructive))_10%,hsl(var(--card)))]"
                                  : "bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))]"
                              }`}
                            >
                              <span className="font-semibold text-foreground">{label}</span>
                              {primary && primary !== label && (
                                <span className="font-mono text-[11px] text-muted-foreground truncate">{primary}</span>
                              )}
                              {err && (
                                <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-destructive">
                                  <AlertTriangle className="w-3 h-3" />
                                  {err}
                                </span>
                              )}
                              <span className="flex-1" />
                              <button
                                onClick={() => void removeTarget(spec.id, i)}
                                className="text-[11px] text-muted-foreground hover:text-destructive cursor-pointer"
                                title="Remove this target"
                              >
                                Remove
                              </button>
                            </div>
                          );
                        })}
                        <button
                          onClick={() => setExpandedId(isExpanded ? null : spec.id)}
                          className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer transition-colors"
                        >
                          + Add another {spec.label.toLowerCase()}
                        </button>
                      </div>
                    )}

                    {/* Add-target form -- shown when "Turn on" (disabled channel) OR "Add another" (enabled) */}
                    {isExpanded && spec.id !== "in-app" && (
                      <div className="px-5 pb-4 pt-3 border-t border-border space-y-3">
                        {spec.id === "whatsapp" && (
                          <p className="text-xs text-[hsl(var(--status-warn))]">
                            WhatsApp needs the channel connected first. Ask an agent to run the <span className="font-mono">whatsapp-connect</span> skill, then come back here to set your JID.
                          </p>
                        )}
                        {spec.fields.map((f) => (
                          <div key={f.key}>
                            <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                              {f.label}
                              {f.optional && <span className="ml-1 opacity-60 normal-case">(optional)</span>}
                            </label>
                            <input
                              type="text"
                              placeholder={f.placeholder}
                              value={draftFor(spec.id)[f.key] ?? ""}
                              onChange={(e) => updateDraft(spec.id, f.key, e.target.value)}
                              className="w-full mt-1.5 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
                            />
                          </div>
                        ))}
                        {/* Optional label so the operator can tell multiple targets apart */}
                        {enabled && (
                          <div>
                            <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                              Label <span className="ml-1 opacity-60 normal-case">(optional: e.g. &ldquo;personal&rdquo;, &ldquo;work&rdquo;)</span>
                            </label>
                            <input
                              type="text"
                              placeholder="e.g. personal"
                              value={draftFor(spec.id).label ?? ""}
                              onChange={(e) => updateDraft(spec.id, "label", e.target.value)}
                              className="w-full mt-1.5 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
                            />
                          </div>
                        )}
                        <div className="flex items-center justify-end gap-2 pt-1">
                          <button
                            onClick={() => { setExpandedId(null); setDrafts((p) => { const n = { ...p }; delete n[spec.id]; return n; }); }}
                            className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer px-3 py-1.5"
                          >
                            Cancel
                          </button>
                          <button
                            onClick={() => void addTarget(spec)}
                            className="inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground px-4 py-2 text-xs font-semibold hover:bg-primary/90 cursor-pointer transition-colors"
                          >
                            {enabled ? "Add" : "Save and turn on"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </section>
          )}

          {/* Tab 3: history */}
          {activeTab === "history" && (
            <section className="!mt-6">
              <div className="flex items-center justify-between mb-6">
                <p className="text-sm text-muted-foreground max-w-2xl">Last 50 asks the operator has received.</p>
                <button onClick={() => void refreshHistory()} className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer">Refresh</button>
              </div>
              {history.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-card">
                  <EmptyState
                    icon={History}
                    title="No alerts yet"
                    description="Operator asks will show up here once your agents or flows need something from you."
                  />
                </div>
              ) : (
                <div className="rounded-lg bg-card shadow-surface overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-[color-mix(in_srgb,hsl(var(--muted))_50%,hsl(var(--card)))]">
                      <tr>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">When</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Question</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Result</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Via</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.slice(0, 50).map((r) => (
                        <tr key={r.id} className="border-t border-border hover:bg-muted/30 transition-colors">
                          <td className="px-4 py-3 text-muted-foreground whitespace-nowrap text-xs">{new Date(r.createdAt).toLocaleString()}</td>
                          <td className="px-4 py-3 text-foreground max-w-[24rem] text-xs">
                            <div className="truncate" title={questionPlain(r.question)}>{questionPlain(r.question)}</div>
                            {isUrgentNotificationLevel(r.urgency) && r.reason?.trim() ? (
                              <div data-testid="alert-history-reason" className="truncate text-[11px] font-medium text-destructive mt-0.5" title={r.reason.trim()}>
                                Urgent: {r.reason.trim()}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-4 py-3">
                            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                              r.status === "answered" ? "bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]" :
                              r.status === "timed_out" ? "bg-[hsl(var(--status-warn))/0.12] text-[hsl(var(--status-warn))]" :
                              "bg-muted text-muted-foreground"
                            }`}>
                              {r.status === "answered" ? "replied" : r.status === "timed_out" ? "timed out" : r.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-muted-foreground text-xs">{operatorAnswerSource(r)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
          {/* Tab 4: waiting on others */}
          {activeTab === "others" && (
            <section className="!mt-6">
              <div className="flex items-center justify-between mb-6">
                <p className="text-sm text-muted-foreground max-w-2xl">
                  Pending and recent items addressed to teammates or customers.
                </p>
                <button
                  onClick={() => void refreshWaitingOnOthers()}
                  className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  Refresh
                </button>
              </div>
              <WaitingOnOthersList requests={waitingOnOthers} />
            </section>
          )}
        </>
      )}
      </div>
    </PageShell>
  );
}

function PendingRow({
  request,
  onRespond,
  onCancel,
}: {
  request: OperatorRequest;
  onRespond: (answer: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onRespond(text);
      setDraft("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={cn(noticeClassName({}, false), "px-[14px] py-3")}>
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          {isUrgentNotificationLevel(request.urgency) && request.reason?.trim() ? (
            <p data-testid="alert-request-reason" className="text-xs font-medium text-destructive mb-1 break-words">
              Urgent: {request.reason.trim()}
            </p>
          ) : null}
          <p className="text-sm text-foreground whitespace-pre-wrap break-words leading-relaxed">
            <QuestionTitle text={request.question} />
          </p>
          {request.context?.trim() ? (
            <QuestionContext testId="alert-request-context" text={request.context} className="mt-1 text-sm leading-relaxed text-foreground/80" />
          ) : null}
          <p className="text-[11px] text-muted-foreground mt-1.5">
            from {request.source.kind} · {new Date(request.createdAt).toLocaleString()}
          </p>
        </div>
        <button
          onClick={() => void onCancel()}
          className="shrink-0 text-xs font-semibold text-muted-foreground hover:text-destructive cursor-pointer"
        >
          Dismiss
        </button>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }}
          placeholder="Type your reply…"
          className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
          disabled={sending}
        />
        <button
          onClick={() => void submit()}
          disabled={sending || !draft.trim()}
          className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-primary text-primary-foreground px-4 py-2 text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 cursor-pointer transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
          Reply
        </button>
      </div>
    </div>
  );
}
