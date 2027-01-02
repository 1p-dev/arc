/**
 * A permission request's card (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9): an agent asks the operator for more access, for itself or for
 * another agent, and the operator answers here.
 *
 *   [mode icon]  Nova asks to let Helper use Everything
 *                Helper builds the site and keeps being asked about npm
 *                [Zap] Everything
 *                [Approve] [No]
 *                [mode icon] Change what Helper can run ->
 *
 * Drawn like the approval card (components/chat/ExecApprovalCard.tsx): the
 * same size, buttons and link, no countdown, a grey "Expires soon" in the last
 * minute, and one line once answered. Approve applies the whole change at once
 * on the gateway; when it cannot (a tool policy the Tools tab owns, say), the
 * card says why and stays open. A request to change one of the instance's
 * model defaults shows the provider's logo, the model and the setting, and no
 * Permissions link: it is about the instance, not an agent. Nor does a `share`
 * request (private-repo/1p/plans/shared-documents/ D7), whose reading and drawing live in
 * `components/sharing/share-permission-change.tsx`. A request to empty chats from
 * the Trash (the `trash` tool's purge) says Delete and No, with no Permissions
 * link: the question names the scope and the count. A request to change a
 * shared instruction file (ALL-AGENTS.md, HARNESS-AGENTS.md, a project's
 * PROJECT-AGENTS.md; the `instructions` tool's edit) shows the whole new file,
 * since what the card shows is exactly what is written, with no Permissions
 * link. Any card raised in a turn a share member's words started names that
 * member under the Foreign agent label (finding 5).
 */

import {
  ArrowRight,
  Check,
  Clock,
  FileText,
  FolderOpen,
  KeyRound,
  Layers,
  Shield,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { PermissionModeBadge, PermissionModeIcon } from "@/components/permissions/PermissionModeBadge";
import { resolveProviderFamily } from "@/components/modelProviders";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { ACCOUNT_KINDS, type AccountKind } from "@/lib/accountKind";
import { ProviderLogo } from "@/components/ProviderLogo";
import {
  MODEL_DEFAULT_SETTING_LABELS,
  PermissionRequestStaleError,
  resolvePermissionRequest,
  type PermissionRequestDecision,
  type PermissionRequestResolvedStatus,
  type PermissionRequestStaleWhat,
} from "@/gateway/permissionRequests";
import { useGateway } from "@/gateway/hooks";
import { GatewayRequestError } from "@/gateway/requestError";
import { AGENT_TYPE_CHANGE_COPY, type ChangeableAgentType, isChangeableAgentType } from "@/lib/agentTypeChange";
import { isPermissionMode, permissionTabPath, type PermissionMode } from "@/lib/permissionModes";
import { providerDisplayName } from "@/lib/provider-display";
import { cn } from "@/lib/utils";
import { noticeClassName } from "@/components/ui/notice";
import { readPromptedBy, shareLinkFromEntryCopy } from "@/components/sharing/permission-entry-share";
import { PromptedByLine } from "@/components/sharing/PromptedByLine";
import { ShareCopyBox } from "@/components/sharing/ShareCopyBox";
import { ShareChangeDetail, ShareChangeIcon, ShareChangeWhat } from "@/components/sharing/share-permission-change";
import { readShareChange, type ShareChange } from "@/components/sharing/share-permission-change-read";
import { AccountPlaceTerms, readAccountPlaceChange, type AccountPlaceChange } from "./AccountPlaceTerms";
import { asksForPlan, planOutcome, usesWithAnswer } from "./account-plan-change";
import { AccountPlanTerms } from "./AccountPlanTerms";
import {
  harnessPoolChangeBiller,
  harnessPoolChangeLogoId,
  readHarnessPoolChange,
  type HarnessPoolChange,
} from "./harness-pool-change";
import { HarnessPoolTerms } from "./HarnessPoolTerms";
import { readPoolAssignChange, type PoolAssignChange } from "./pool-assign-change";
import { PoolAssignTerms } from "./PoolAssignTerms";
import { InstructionsEditText } from "./InstructionsEditText";

/** The last stretch of the window, when the card says it will not wait much longer. */
const EXPIRES_SOON_MS = 60 * 1000;

type Data = Record<string, unknown> | undefined;

const text = (data: Data, key: string): string | undefined => {
  const value = data?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};
const num = (data: Data, key: string): number | undefined => {
  const value = data?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};
const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];

type Change =
  | { kind: "mode"; mode: PermissionMode }
  | { kind: "tools"; group?: string; allow: string[]; deny: string[] }
  /** The agent's type, changed whole: its tools, skills and record. */
  | { kind: "agent-type"; to: ChangeableAgentType }
  | { kind: "workspaces"; share: string[]; unshare: string[] }
  | { kind: "sandbox-admin"; enabled: boolean }
  | {
      kind: "model-default";
      setting: string;
      provider: string;
      model: string;
      label: string;
      effort?: string;
      accountKind?: AccountKind;
    }
  | {
      kind: "model-pin";
      provider: string;
      model: string;
      label: string;
      accountKind?: AccountKind;
      /** One call of another kind, not a pin (the runtime's one-call gate), and that kind's page. */
      once?: true;
      page?: string;
    }
  | { kind: "share"; share: ShareChange }
  | AccountPlaceChange
  | HarnessPoolChange
  /** An agent's ask to use or assign an account pool outside its project's allowed pools (`pool-assign`). */
  | PoolAssignChange
  /** A `pool-assign` card whose payload failed validation: draw a plain unreadable card without Approve. */
  | { kind: "pool-assign-malformed" }
  /** Chats deleted for good from the Trash; the question names the scope and the exact count. */
  | { kind: "trash-purge"; count: number }
  /**
   * How a router or custom connection bills, set so it stops counting as able to bill (runtime
   * canon/permission-requests-billing.ts); the question names the account, the model and the change.
   */
  | { kind: "account-billing"; provider: string; mode?: string; clearModelOverrides?: true }
  /** A shared instruction file's whole new text; the question names the file and who reads it. */
  | { kind: "instructions-edit"; content: string }
  /** Per-agent outsideRelayTargets: canonical :subagent: keys outside turns may message, or null to clear. */
  | { kind: "outside-relay-targets"; targets: string[] | null; inheritedDefaults?: string[] }
  /** Per-agent trustedRelayHooks: webhook/mapping IDs whose relays wake an approved target with its own rights. */
  | { kind: "trusted-relay-hooks"; hooks: string[] | null; hookLabels?: Record<string, string> }
  | { kind: "unknown" };

function readChange(value: unknown): Change {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  switch (raw.kind) {
    case "mode":
      return isPermissionMode(raw.mode) ? { kind: "mode", mode: raw.mode } : { kind: "unknown" };
    case "tools":
      if (raw.profile !== undefined) {
        return isChangeableAgentType(raw.profile) ? { kind: "agent-type", to: raw.profile } : { kind: "unknown" };
      }
      return {
        kind: "tools",
        ...(typeof raw.group === "string" && raw.group ? { group: raw.group } : {}),
        allow: names(raw.allow),
        deny: names(raw.deny),
      };
    case "workspaces":
      return { kind: "workspaces", share: names(raw.share), unshare: names(raw.unshare) };
    case "sandbox-admin":
      return { kind: "sandbox-admin", enabled: raw.enabled === true };
    case "model-default": {
      const field = (key: string): string | undefined => {
        const value = raw[key];
        return typeof value === "string" && value ? value : undefined;
      };
      const setting = field("setting");
      const provider = field("provider");
      const model = field("model");
      const label = field("label");
      const effort = field("effort");
      const accountKind = ACCOUNT_KINDS.find((kind) => kind === raw.accountKind);
      return setting && provider && model && label
        ? {
            kind: "model-default",
            setting,
            provider,
            model,
            label,
            ...(effort ? { effort } : {}),
            ...(accountKind ? { accountKind } : {}),
          }
        : { kind: "unknown" };
    }
    case "model-pin": {
      const field = (key: string): string | undefined => {
        const value = raw[key];
        return typeof value === "string" && value ? value : undefined;
      };
      const provider = field("provider");
      const model = field("model");
      const label = field("label");
      const accountKind = ACCOUNT_KINDS.find((kind) => kind === raw.accountKind);
      const once = field("routingKind") !== undefined;
      const page = once ? field("page") : undefined;
      return provider && model && label
        ? {
            kind: "model-pin",
            provider,
            model,
            label,
            ...(accountKind ? { accountKind } : {}),
            ...(once ? { once: true as const } : {}),
            ...(page ? { page } : {}),
          }
        : { kind: "unknown" };
    }
    case "share": {
      const share = readShareChange(raw);
      return share ? { kind: "share", share } : { kind: "unknown" };
    }
    case "account-place":
      return readAccountPlaceChange(raw) ?? { kind: "unknown" };
    case "harness-pool":
      return readHarnessPoolChange(raw) ?? { kind: "unknown" };
    case "pool-assign":
      return readPoolAssignChange(raw) ?? { kind: "pool-assign-malformed" };
    case "account-billing":
      return typeof raw.provider === "string" && raw.provider
        ? {
            kind: "account-billing",
            provider: raw.provider,
            ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
            ...(raw.clearModelOverrides === true ? { clearModelOverrides: true as const } : {}),
          }
        : { kind: "unknown" };
    case "trash-purge":
      return typeof raw.count === "number" && Number.isInteger(raw.count) && raw.count > 0
        ? { kind: "trash-purge", count: raw.count }
        : { kind: "unknown" };
    case "instructions-edit":
      return typeof raw.content === "string" ? { kind: "instructions-edit", content: raw.content } : { kind: "unknown" };
    case "outside-relay-targets": {
      const targets = raw.targets === null ? null : Array.isArray(raw.targets) ? names(raw.targets) : undefined;
      if (targets === undefined) return { kind: "unknown" };
      const inheritedDefaults = Array.isArray(raw.inheritedDefaults) ? names(raw.inheritedDefaults) : undefined;
      return {
        kind: "outside-relay-targets",
        targets,
        ...(inheritedDefaults && inheritedDefaults.length > 0 ? { inheritedDefaults } : {}),
      };
    }
    case "trusted-relay-hooks": {
      const hooks = raw.hooks === null ? null : Array.isArray(raw.hooks) ? names(raw.hooks) : undefined;
      if (hooks === undefined) return { kind: "unknown" };
      const rawLabels =
        raw.hookLabels && typeof raw.hookLabels === "object" && !Array.isArray(raw.hookLabels)
          ? (raw.hookLabels as Record<string, unknown>)
          : undefined;
      let hookLabels: Record<string, string> | undefined;
      if (rawLabels) {
        const cleaned: Record<string, string> = {};
        for (const [key, value] of Object.entries(rawLabels)) {
          if (typeof value === "string" && value.trim()) {
            cleaned[key] = value.trim();
          }
        }
        if (Object.keys(cleaned).length > 0) {
          hookLabels = cleaned;
        }
      }
      return {
        kind: "trusted-relay-hooks",
        hooks,
        ...(hookLabels ? { hookLabels } : {}),
      };
    }
    default:
      return { kind: "unknown" };
  }
}

/** Re-renders at the given instants and at no other time, and says what the time is. */
/**
 * The longest delay a timer keeps: a browser (and Node) runs a longer one at
 * once. A share's join request lives as long as the share, 30 days by default,
 * so its card scheduled its expiry 30 days out, the timer fired at once, and the
 * card read "Nobody answered" the moment it appeared (mai, 2026-10-27).
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function useNowAt(instants: ReadonlyArray<number | undefined>): number {
  const [now, setNow] = useState(() => Date.now());
  const next = instants
    .filter((at): at is number => at !== undefined && at > now)
    .reduce<number | undefined>((soonest, at) => (soonest === undefined || at < soonest ? at : soonest), undefined);
  useEffect(() => {
    if (next === undefined) return;
    const delay = Math.max(0, next - Date.now());
    // Beyond the longest delay, wake at it and read the clock again: `now` moves, and the effect sets the rest.
    const timer =
      delay > MAX_TIMER_DELAY_MS
        ? window.setTimeout(() => setNow(Date.now()), MAX_TIMER_DELAY_MS)
        : window.setTimeout(() => setNow(Math.max(Date.now(), next)), delay);
    return () => window.clearTimeout(timer);
  }, [next, now]);
  return now;
}

function ChangeIcon({ change }: { change: Change }) {
  if (change.kind === "mode") {
    return <PermissionModeIcon mode={change.mode} />;
  }
  if (change.kind === "share") {
    return <ShareChangeIcon />;
  }
  if (change.kind === "harness-pool") {
    const logoId = harnessPoolChangeLogoId(change);
    return (
      <ProviderLogo
        providerId={logoId}
        name={harnessPoolChangeBiller(change)}
        className="h-5 w-5 rounded-md text-[9px]"
      />
    );
  }
  if (
    change.kind === "model-default" ||
    change.kind === "model-pin" ||
    change.kind === "account-place" ||
    change.kind === "account-billing"
  ) {
    return <ProviderLogo
        providerId={change.provider}
        name={resolveProviderFamily(change.provider).label}
        className="h-5 w-5 rounded-md text-[9px]"
      />;
  }
  const Icon: LucideIcon =
    change.kind === "tools" || change.kind === "agent-type"
      ? Wrench
      : change.kind === "workspaces"
        ? FolderOpen
        : change.kind === "sandbox-admin"
          ? KeyRound
          : change.kind === "trash-purge"
            ? Trash2
            : change.kind === "instructions-edit"
              ? FileText
              : change.kind === "pool-assign" || change.kind === "pool-assign-malformed"
                ? Layers
                : Shield;
  return <Icon aria-hidden className="h-4 w-4 shrink-0" />;
}

function NameChips({ items, sign, attribute }: { items: string[]; sign: "+" | "−"; attribute: string }) {
  return (
    <>
      {items.map((item) => (
        <span
          key={`${sign}${item}`}
          {...{ [attribute]: item }}
          className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/75"
        >
          {sign} {item}
        </span>
      ))}
    </>
  );
}

/** What the request changes, drawn: the mode's badge, or the names it adds and takes away. */
function ChangeDetail({ change }: { change: Change }) {
  if (change.kind === "share") {
    return <ShareChangeDetail change={change.share} />;
  }
  if (change.kind === "agent-type") {
    const copy = AGENT_TYPE_CHANGE_COPY[change.to];
    return (
      <div data-permission-request-agent-type={change.to} className="mt-1.5 space-y-1 text-[11px] text-muted-foreground">
        <p>
          <span className="font-medium text-foreground/80">{copy.difference.heading}:</span> {copy.difference.text}
        </p>
        <p>
          <span className="font-medium text-foreground/80">It keeps:</span> {copy.keeps}
        </p>
      </div>
    );
  }
  if (change.kind === "account-place") {
    return <AccountPlaceTerms change={change} biller={resolveProviderFamily(change.provider).label} />;
  }
  if (change.kind === "harness-pool") {
    // Named as Accounts names the provider (or "<Service> via <Router>" for router-derived accounts), matching the dialog.
    return <HarnessPoolTerms change={change} biller={harnessPoolChangeBiller(change)} />;
  }
  if (change.kind === "pool-assign") {
    return <PoolAssignTerms change={change} />;
  }
  if (change.kind === "account-billing") {
    return (
      <p data-permission-request-billing-note className="mt-1 text-[11px] text-muted-foreground">
        {change.mode === "free"
          ? "Free: no approval cards or billing holds for it, and its recorded cost reads zero."
          : change.mode === "flat_rate"
            ? "Flat rate reads In your plan: no approval cards or billing holds for it, and its recorded cost reads zero."
            : "Those models then bill as the connection does: no approval cards or billing holds for them."}{" "}
        Nothing is written if its billing changes before you answer.
      </p>
    );
  }
  if (change.kind === "trash-purge") {
    return (
      <p data-permission-request-trash-note className="mt-1 text-[11px] text-muted-foreground">
        Nothing is deleted if the Trash changes before you answer.
      </p>
    );
  }
  if (change.kind === "instructions-edit") {
    // The whole file, as it will be written: the card is the operator's one look at it before every agent in scope
    // reads it on every turn.
    return (
      <>
        {change.content.trim() ? (
          <pre
            data-permission-request-instructions-content
            tabIndex={0}
            className="mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] text-foreground/85"
          >
            <InstructionsEditText text={change.content} />
          </pre>
        ) : null}
        <p data-permission-request-instructions-note className="mt-1 text-[11px] text-muted-foreground">
          {change.content.trim()
            ? "Approving writes exactly this text, once. Nothing is written if the file changes before you answer."
            : "Approving empties the file, once. Nothing is written if the file changes before you answer."}
        </p>
      </>
    );
  }
  if (change.kind === "mode") {
    return (
      <div className="mt-1.5">
        <PermissionModeBadge mode={change.mode} variant="chip" className="text-[11px] text-foreground" />
      </div>
    );
  }
  if (change.kind === "model-default") {
    return (
      <div className="mt-1.5 flex flex-wrap gap-1">
        <span
          data-permission-request-model={`${change.provider}/${change.model}`}
          className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
        >
          {change.effort ? `${change.label} at ${change.effort}` : change.label}
        </span>
        <span
          data-permission-request-provider={change.provider}
          className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
        >
          {resolveProviderFamily(change.provider).label}
        </span>
        <AccountKindLabel kind={change.accountKind} className="self-center" />
        <span
          data-permission-request-setting={change.setting}
          className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
        >
          {MODEL_DEFAULT_SETTING_LABELS[change.setting] ?? change.setting}
        </span>
      </div>
    );
  }
  if (change.kind === "model-pin") {
    return (
      <>
        <div className="mt-1.5 flex flex-wrap gap-1">
          <span
            data-permission-request-model={`${change.provider}/${change.model}`}
            className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
          >
            {change.label}
          </span>
          <span
            data-permission-request-provider={change.provider}
            className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
          >
            {resolveProviderFamily(change.provider).label}
          </span>
          <AccountKindLabel kind={change.accountKind} className="self-center" />
        </div>
        <p data-permission-request-pin-note className="mt-1 text-[11px] text-muted-foreground">
          {change.once
            ? "Kept out of automatic use for this. Approving lets the agent use it for one call, within 30 minutes. Nothing else changes."
            : "Kept out of automatic use. Approving lets the agent use it once, within 30 minutes. Nothing else changes."}
          {change.page ? ` To have it used without asking, add it to the list on ${change.page}.` : null}
        </p>
      </>
    );
  }
  if (change.kind === "outside-relay-targets") {
    const shownTargets = change.targets ?? change.inheritedDefaults ?? [];
    const starters =
      "a webhook, an email, a contact, another person's phone call, another Arc instance, or a scheduled job that one of them set or whose maker isn't recorded";
    const note =
      change.targets === null
        ? change.inheritedDefaults && change.inheritedDefaults.length > 0
          ? `Clears this agent's own list. It will use the site default chats above when it is started by ${starters}. Nothing is written if the list changes before you answer.`
          : `Clears this agent's list of chats that outside messages can reach. It will no longer be able to message extra chats when it is started by ${starters}. Nothing is written if the list changes before you answer.`
        : change.targets.length === 0
          ? `This agent will not be able to message any chat on its list or on the site default list when it is started by ${starters}. Nothing is written if the list changes before you answer.`
          : `This agent will be able to message these chats when it is started by ${starters}. Nothing is written if the list changes before you answer.`;
    return (
      <>
        {shownTargets.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {shownTargets.map((target) => (
              <span
                key={target}
                data-permission-request-relay-target={target}
                className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/75"
              >
                {target}
              </span>
            ))}
          </div>
        ) : null}
        <p data-permission-request-relay-note className="mt-1 text-[11px] text-muted-foreground">
          {note}
        </p>
      </>
    );
  }
  if (change.kind === "trusted-relay-hooks") {
    const shownHooks = change.hooks ?? [];
    const note =
      change.hooks === null
        ? "Clears this agent's trusted relay hooks; webhook relays will wake relay targets as outside turns only. Nothing is written if the list changes before you answer."
        : change.hooks.length === 0
          ? "Sets trusted relay hooks to empty; webhook relays will wake relay targets as outside turns only. Nothing is written if the list changes before you answer."
          : "Relays from these hooks wake an approved operator relay target with its own rights (such as exec, timer, and teammate_send). Hooks carrying email cannot be named here (Gmail and mail-carrying mappings are refused, and custom mappings that forward email cannot always be detected automatically — only approve hooks you control that do not forward email or outsiders' text). Relayed alert text stays fenced as external content, which is a soft framing boundary. Nothing is written if the list changes before you answer.";
    return (
      <>
        {shownHooks.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {shownHooks.map((hook) => {
              const label = change.hookLabels?.[hook];
              return (
                <span
                  key={hook}
                  data-permission-request-trusted-hook={hook}
                  className="inline-flex flex-wrap items-center gap-1 break-all rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75"
                >
                  <span className="font-mono">{hook}</span>
                  {label ? <span className="text-muted-foreground">({label})</span> : null}
                </span>
              );
            })}
          </div>
        ) : null}
        <p data-permission-request-trusted-hooks-note className="mt-1 text-[11px] text-muted-foreground">
          {note}
        </p>
      </>
    );
  }
  if (change.kind === "tools" || change.kind === "workspaces") {
    const added = change.kind === "tools" ? change.allow : change.share;
    const removed = change.kind === "tools" ? change.deny : change.unshare;
    const attribute = change.kind === "tools" ? "data-permission-request" : "data-permission-request-workspace";
    return (
      <div className="mt-1.5 flex flex-wrap gap-1">
        <NameChips items={added} sign="+" attribute={`${attribute}-allow`} />
        <NameChips items={removed} sign="−" attribute={`${attribute}-deny`} />
        {change.kind === "tools" && change.group ? (
          <span className="inline-flex items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75">
            Group: {change.group}
          </span>
        ) : null}
      </div>
    );
  }
  return null;
}

/** The approval card's button, in its size and colours. */
export function DecisionButton({
  icon: Icon,
  label,
  title,
  primary = false,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  /** A node, so a peer's name inside it is drawn in `<bdi>`. */
  label: ReactNode;
  title: string;
  primary?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        primary
          ? "bg-primary text-primary-foreground hover:bg-primary/90"
          : "border border-border bg-card text-foreground hover:bg-accent",
      )}
    >
      <Icon aria-hidden className="h-3 w-3" />
      {label}
    </button>
  );
}

/** One line once a request is answered; `stateAttribute` names the data attribute a card's tests read. */
export function AnsweredLine({
  state,
  asked,
  stateAttribute = "data-permission-request-state",
  sentence,
}: {
  state: PermissionRequestResolvedStatus;
  asked: ReactNode;
  stateAttribute?: string;
  /** A whole sentence in place of "<label>: <asked>", for a card whose short form would not say what happened. */
  sentence?: ReactNode;
}) {
  const [Icon, label, tone] =
    state === "approved"
      ? ([Check, "Approved", "text-[hsl(var(--tone-success-fg))]"] as const)
      : state === "denied"
        ? ([X, "No", "text-muted-foreground"] as const)
        : state === "withdrawn"
          ? ([X, "Withdrawn", "text-muted-foreground"] as const)
          : ([Clock, "Nobody answered", "text-muted-foreground"] as const);
  return (
    <p
      role="status"
      {...{ [stateAttribute]: state }}
      className="my-1.5 flex items-center gap-1.5 text-xs text-muted-foreground"
    >
      <Icon aria-hidden className={cn("h-3.5 w-3.5 shrink-0", tone)} />
      <span className="min-w-0 truncate">
        {sentence ?? (
          <>
            <span className="font-medium text-foreground/80">{label}:</span> {asked}
          </>
        )}
      </span>
    </p>
  );
}

const NO_PINNED_PERMISSIONS: { ids: ReadonlySet<string>; resolved: ReadonlyMap<string, PermissionRequestResolvedStatus> } = {
  ids: new Set(),
  resolved: new Map(),
};

/** Request ids currently shown above the composer (and recently settled outcomes) so transcript copies stand down while waiting. */
export const PinnedPermissionsContext = createContext(NO_PINNED_PERMISSIONS);

export function PermissionRequestNoticeCard({
  system,
  pinned = false,
  onResolved,
}: {
  system: { data?: Record<string, unknown> };
  pinned?: boolean;
  onResolved?: (id: string, status: "approved" | "denied") => void;
}) {
  const gateway = useGateway();
  const pinnedState = useContext(PinnedPermissionsContext);
  const data = system.data;
  const event = text(data, "event") ?? "";
  const requestId = text(data, "requestId") ?? "";
  const resolvedRemotely = !pinned && requestId ? pinnedState.resolved.get(requestId) : undefined;
  const question = text(data, "question") ?? "An agent asks for more access";
  const asked = text(data, "asked") ?? question;
  const reason = text(data, "reason");
  const targetId = text(data, "targetId");
  const targetName = text(data, "targetName") ?? targetId ?? "this agent";
  const requesterLabel = text(data, "requesterName") ?? text(data, "requesterId") ?? text(data, "targetName");
  const change = readChange(data?.change);
  // What approving switches on besides the model stands under the question, in ordinary weight.
  const alsoAt = question.indexOf(". This also switches the account on for ");
  const expiresAtMs = num(data, "expiresAtMs");
  const promptedBy = readPromptedBy(data);
  // The link an approved share `create` made, shown once under its answered line (D7).
  const shareLink =
    event === "approved" && change.kind === "share" && change.share.action === "create"
      ? shareLinkFromEntryCopy(data?.copy)
      : null;

  const [answered, setAnswered] = useState<"approved" | "denied" | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // The plan switch of a card that asks whether the account is on a plan: on until the operator moves it.
  const [onPlan, setOnPlan] = useState(true);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  // Allow/Approve refused because what the card shows no longer holds (billing, uses, or pool changed since it was asked):
  // Approve/Allow goes, and the card says so where the buttons were (A-1201).
  const [stale, setStale] = useState<{ what: PermissionRequestStaleWhat; message: string } | undefined>(undefined);

  const live = event === "requested" && answered === undefined && resolvedRemotely === undefined;
  const now = useNowAt(live && expiresAtMs !== undefined ? [expiresAtMs - EXPIRES_SOON_MS, expiresAtMs] : []);
  const timedOut = live && expiresAtMs !== undefined && now >= expiresAtMs;

  const decide = async (decision: PermissionRequestDecision) => {
    if (!requestId || busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const answer = decision === "approve" && asksForPlan(change) ? { accountPlan: onPlan } : undefined;
      await resolvePermissionRequest(gateway, requestId, decision, answer);
      const outcome = decision === "approve" ? "approved" : "denied";
      setAnswered(outcome);
      onResolved?.(requestId, outcome);
    } catch (error) {
      if (error instanceof PermissionRequestStaleError) {
        setStale({ what: error.what, message: error.message });
        return;
      }
      // No answer in time is not a no: the change may still be running (a long purge), and the card follows it.
      setFailure(
        error instanceof GatewayRequestError && error.reason === "timeout"
          ? "Still working on it. This card updates when it is done; answer again in a moment to see how it went."
          : error instanceof Error
            ? error.message
            : "This answer could not be saved. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  // A share card speaks in sentences built from its change (operator, 2026-10-27): the runtime's question
  // lists every path in full, which the file list under it already does.
  const shareWhat = change.kind === "share" ? <ShareChangeWhat change={change.share} /> : null;
  const agentName = targetName === "this agent" ? "Your agent" : targetName;
  // What was answered is on the settled entry; until it arrives, it is what this card just sent.
  const savedPlan = typeof data?.accountPlan === "boolean" ? data.accountPlan : answered ? onPlan : undefined;
  const planLine = asksForPlan(change) && savedPlan !== undefined ? planOutcome(change, savedPlan) : undefined;
  const answeredSentence = (state: PermissionRequestResolvedStatus): ReactNode =>
    planLine && state === "approved" ? (
      <>
        <span className="font-medium text-foreground/80">{planLine.label}:</span> {planLine.what}
      </>
    ) : shareWhat === null ? undefined : state === "approved" ? (
      <>
        You approved {agentName}&apos;s request to {shareWhat}.
      </>
    ) : state === "denied" ? (
      <>
        You turned down {agentName}&apos;s request to {shareWhat}. Nothing changed.
      </>
    ) : state === "withdrawn" ? (
      <>
        {agentName} withdrew the request to {shareWhat}. Nothing changed.
      </>
    ) : (
      <>
        {agentName}&apos;s request to {shareWhat} expired before anyone answered it. Nothing changed.
      </>
    );
  const line = (state: PermissionRequestResolvedStatus) => (
    <AnsweredLine state={state} asked={asked} sentence={answeredSentence(state)} />
  );

  // An approved create shows what it made as a card, its link at a readable size with a real Copy
  // button (operator, 2026-10-27), in place of the answered line.
  if (shareLink && change.kind === "share" && change.share.action === "create") {
    return <ShareCopyBox change={change.share} link={shareLink} />;
  }
  if (answered) {
    return line(answered);
  }
  if (event === "approved" || event === "denied" || event === "expired" || event === "withdrawn") {
    return line(event);
  }
  if (!pinned && resolvedRemotely) return line(resolvedRemotely);
  if (timedOut) {
    return line("expired");
  }
  if (!pinned && requestId && pinnedState.ids.has(requestId)) return null;

  const soon = expiresAtMs !== undefined && now >= expiresAtMs - EXPIRES_SOON_MS;
  // A card that asks for a yes on terms (an account that bills) says Allow and Not now; the rest, Approve and No.
  const asksForYes =
    change.kind === "account-place" || change.kind === "account-billing" || change.kind === "harness-pool";
  const deletes = change.kind === "trash-purge";
  const malformedPoolAssign = change.kind === "pool-assign-malformed";
  // The uses Allow would switch on. With none of them going on, the button only saves the answer about the plan.
  const goesOn =
    change.kind !== "account-place" ? [] : asksForPlan(change) ? usesWithAnswer(change, onPlan) : change.kinds;
  const endsTrial = change.kind === "account-place" && change.endsTrial === true && goesOn.includes("chat");
  const savesOnly = asksForPlan(change) && goesOn.length === 0;

  const cardBody = (
    <div className="flex items-start gap-2">
      <span className="mt-0.5 flex shrink-0 items-center text-muted-foreground">
        <ChangeIcon change={change} />
      </span>
      <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">
            {malformedPoolAssign ? (
              "Arc can't read this request."
            ) : shareWhat === null ? (
              alsoAt < 0 ? question : question.slice(0, alsoAt)
            ) : (
              <>
                {agentName} wants to {shareWhat}.
              </>
            )}
          </p>
          {alsoAt < 0 ? null : <p className="mt-0.5 text-foreground">{question.slice(alsoAt + 2)}.</p>}
          {malformedPoolAssign ? (
            <p
              data-permission-request-malformed="pool-assign"
              className="mt-0.5 text-xs text-muted-foreground"
            >
              {requesterLabel ? `From ${requesterLabel}. Nothing has changed.` : "Nothing has changed."}
            </p>
          ) : null}
          {promptedBy ? <PromptedByLine promptedBy={promptedBy} /> : null}
          {!malformedPoolAssign && reason ? <p className="mt-0.5 text-[11px] text-muted-foreground">{reason}</p> : null}
          {asksForPlan(change) ? (
            <AccountPlanTerms
              change={change}
              biller={resolveProviderFamily(change.provider).label}
              onPlan={onPlan}
              onChange={setOnPlan}
              disabled={busy || stale !== undefined}
            />
          ) : (
            <ChangeDetail change={change} />
          )}
      </div>
    </div>
  );

  const cardActions = (
    <>
          {stale ? (
            <p
              role="alert"
              data-permission-request-stale
              data-permission-request-stale-what={stale.what}
              className="mt-2 text-xs font-medium text-foreground"
            >
              {stale.what === "billing"
                ? "Billing changed since this was asked. Tell the agent to ask again."
                : stale.what === "pool-changed"
                  ? stale.message || "Nothing was changed: this pool changed since it was asked. Ask again."
                  : stale.message}
            </p>
          ) : null}
          {endsTrial && !stale ? (
            <p data-permission-request-ends-trial className="mt-2 text-[11px] font-medium text-foreground">
              Allowing this ends your free Player One AI.
            </p>
          ) : null}
          <div className={cn("flex flex-wrap items-center gap-1.5", !pinned && "mt-2")}>
            {stale || malformedPoolAssign ? null : (
            <DecisionButton
              icon={deletes ? Trash2 : Check}
              label={deletes ? "Delete" : savesOnly ? "Save" : asksForYes ? "Allow" : "Approve"}
              title={
                deletes
                  ? "Delete these chats for good, now"
                  : change.kind === "instructions-edit"
                  ? "Write this text to the file now"
                  : change.kind === "model-pin"
                  ? "Let the agent use this model once"
                  : savesOnly
                    ? "Save the answer: Arc uses it only when you pick it"
                  : change.kind === "account-place"
                    ? "Use it automatically for these, on these terms"
                  : change.kind === "account-billing"
                    ? "Set how it bills, as asked"
                    : change.kind === "harness-pool"
                      ? `Add it to ${change.harnessLabel}'s accounts, on these terms`
                      : "Make this change now"
              }
              primary
              disabled={busy}
              onClick={() => void decide("approve")}
            />
            )}
            <DecisionButton
              icon={X}
              label={asksForYes ? "Not now" : "No"}
              title={
                malformedPoolAssign
                  ? "Dismiss without changing anything"
                  : deletes
                    ? "Delete nothing"
                    : "Change nothing"
              }
              disabled={busy}
              onClick={() => void decide("deny")}
            />
            {soon ? (
              <span className="ml-auto text-[11px] text-muted-foreground" data-permission-request-expires-soon>
                Expires soon
              </span>
            ) : null}
          </div>
          {failure ? (
            <p role="alert" className="mt-1 text-[11px] text-destructive">
              {failure}
            </p>
          ) : null}
          {targetId &&
          change.kind !== "model-default" &&
          change.kind !== "model-pin" &&
          change.kind !== "share" &&
          change.kind !== "instructions-edit" &&
          change.kind !== "pool-assign" &&
          change.kind !== "pool-assign-malformed" &&
          !deletes &&
          !asksForYes ? (
            <Link
              to={permissionTabPath(targetId)}
              data-permission-request-permissions-link
              className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <Shield aria-hidden className="h-3.5 w-3.5" />
              Change what {targetName} can run
              <ArrowRight aria-hidden className="h-3 w-3" />
            </Link>
          ) : null}
    </>
  );

  return (
    <div
      role="group"
      aria-label={malformedPoolAssign ? "Arc can't read this request." : question}
      data-permission-request-state={busy ? "running" : "requested"}
      {...(pinned ? { "data-permission-request-pinned": "true" } : {})}
      className={
        pinned
          ? cn(noticeClassName({ thread: false }, false), "flex max-h-[38dvh] flex-col overflow-hidden")
          : noticeClassName({ thread: true })
      }
    >
      <div
        {...(pinned ? { "data-permission-request-scroll-body": "" } : {})}
        className={pinned ? "min-h-0 flex-1 overflow-y-auto px-3.5 pb-2 pt-3" : undefined}
      >
        {cardBody}
      </div>
      <div
        {...(pinned ? { "data-permission-request-actions": "" } : {})}
        className={pinned ? "shrink-0 pb-3 pl-[calc(0.875rem+1.375rem)] pr-3.5 pt-1.5" : "pl-[1.375rem]"}
      >
        {cardActions}
      </div>
    </div>
  );
}
