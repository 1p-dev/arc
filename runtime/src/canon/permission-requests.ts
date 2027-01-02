/**
 * Permission requests: how an agent asks the operator for more access, for
 * itself or for another agent (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9 and decision 5: agents never change permissions, their own or
 * another agent's).
 *
 * One owner for what a request can ask for, how the question reads on the
 * card ("Nova asks to let Helper use Everything"), how long it waits, and what
 * the asking agent is told afterwards. The request is applied as one change
 * when the operator approves it, and nothing changes when they say no or do not
 * answer.
 *
 * What can be asked for:
 * - `mode`: an agent's permission mode (Conservative, Most things, Everything).
 *   Not for a sandboxed agent, whose commands run in its jail.
 * - `tools`: tools an agent may use (`allow`) or may not (`deny`), and its tool
 *   group. This is also how a sandboxed agent is configured: another agent (its
 *   owner) raises the request on its behalf. Or, on its own, the agent's type
 *   (`profile`, `agent-types.ts`): its tools, skills and record change together,
 *   and the card says what it loses and keeps.
 * - `workspaces`: named workspaces shared read-only with a sandboxed agent, or
 *   no longer shared. A share is access to the operator's files, so it is a
 *   permission like any other.
 * - `sandbox-admin`: whether a sandboxed agent may run the sandbox-agent tool
 *   as root to manage other sandboxes (`sandbox-agent admin enable`).
 * - `model-default`: one of the instance's model defaults, the settings the
 *   admin model pages write (the speech model, the embedding model, the
 *   cheap model for background jobs, and so on). It is about the instance, not
 *   an agent, so it has no target: the asking agent stands in for one. Only
 *   the `models` tool raises it (`models action=set`), after resolving the
 *   model through the catalogue, so the card names what will be stored.
 *   The same card asks for a CHAT ROUTE written so that a row that bills per
 *   use comes ahead of the rows in the operator's plan (setting `chat-route`,
 *   the routing experience): the default chat route, one agent's or one
 *   rule's. It is an order, not an allow, so approving writes the chain the
 *   card carries (`route`), as the routing tool would have. And for a
 *   PROVIDER ORDER that puts a provider billing per use ahead of the
 *   providers in the operator's plan (setting `provider-order`): approving
 *   writes the order the card carries (`order`). And for a CODING HARNESS'S
 *   ACCOUNTS put in an order where one that can bill comes ahead of one that
 *   cannot (setting `harness-order`, `permission-requests-harness-order.ts`).
 * - `model-pin`: an agent pinning itself, or what it starts, to a model the
 *   operator keeps out of automatic use (routable model lists plan, phase 3).
 *   Instance-wide like a model default, and raised only by the `models` tool's
 *   `ask_pin`, after resolving the model through the catalogue. Approving
 *   stores one grant that a single pin of that model redeems within
 *   `MODEL_PIN_GRANT_MINUTES` (agents/model-pin-approval.ts). With `routingKind`
 *   it asks for ONE call of that kind naming the row (`rowKey`) instead, the
 *   one-call gate's ask (agents/one-call-model.ts, Frank 2026-11-16): the grant
 *   is that call's, and `page` names the kind's page, where adding the row
 *   makes it easy next time.
 * - `model-allow`: an agent asking for one model to be used automatically for
 *   a kind although it is outside routing (its account kept out, or blocked):
 *   approving writes the model's "always" switch (canon/model-routability.ts),
 *   as the kind's page does. Raised only by the `models` tool's `allow`, while
 *   the operator lets agents ask (canon/agent-model-choice.ts). With `accounts`
 *   it is the runtime asking for one Pay per use model on accounts that
 *   otherwise add nothing to a bill, when a coding harness would use it
 *   (gateway/harness-pool/model-yes.ts): approving records the yes for that
 *   model on those accounts and writes no switch. That is the operator's yes to
 *   a bill, so it is not behind the switch for models outside routing.
 * - `account-place`: an agent asking for an account to be used automatically
 *   for one or more kinds that can bill (its place up): approving writes the
 *   places as the last step of adding the account does, or its Used for panel
 *   once that step is closed. The card shows the terms, as the last step does:
 *   what the account is used for, how it bills, a typical cost from the
 *   catalogue, what it receives and the provider's own pages on its terms and
 *   its use of data. Raised only by the `providers` tool (`use_for`, and
 *   `set_place` up), whenever the operator asked for it: the card is the
 *   operator's yes, so it is not behind the switch for models outside routing.
 * - `memory`: a choice about a memory provider that can add to the operator's
 *   bill, such as using a memory account automatically: approving writes it
 *   as the last step of adding the account does. Instance-wide, and raised
 *   only by the `memory_accounts` tool; its vocabulary and wording are
 *   `permission-requests-memory.ts`.
 * - `harness-pool`: an account that can bill put into a coding harness's own
 *   list of accounts, so the harness uses it by itself in the list's order:
 *   approving adds it with the operator's yes beside it. Instance-wide, and
 *   raised only by the `harness_pools` tool; its wording is
 *   `permission-requests-harness-pool.ts`.
 * - `trash-purge`: permanently delete chats in the Trash, a selection, one
 *   project's or all of it: approving deletes exactly the chats the card counts,
 *   or nothing when the Trash changed since. Instance-wide, and raised only by
 *   the `trash` tool; its wording is `permission-requests-trash.ts`.
 * - `share`: a widening act on a share of this chat's files (planning/
 *   shared-documents D7): make one, add documents, hand its link to a member,
 *   ask to join one, be woken by a member, or widen its settings. Instance-wide
 *   like a model default, and raised only by the `share` tool, which resolves
 *   everything the change names first; its vocabulary and wording are
 *   `permission-requests-share.ts`.
 * - `mcp-server`: a harness agent adds an MCP server of its own that names a
 *   Vault key; its wording is `permission-requests-mcp-server.ts`.
 * - `instructions-edit`: an agent's change to ALL-AGENTS.md,
 *   HARNESS-AGENTS.md or a project's PROJECT-AGENTS.md, the files every agent
 *   in a scope loads (Frank, 22 Nov 2026). The card carries the whole new file
 *   and the revision it replaces; approving writes exactly that, or nothing
 *   when the file changed since. Instance-wide, and raised only by the
 *   `instructions` tool; its wording is `permission-requests-instructions.ts`.
 *
 * Who asks: any agent with the tool, for itself or for another agent. For a
 * sandboxed agent only its owner may ask, the same rule its configuration
 * already follows. A sandboxed agent's tools are pinned by its jail and its
 * commands run there, so it has no `tools` or `mode` request.
 */

import type { ProviderPlanWords } from "../catalog/catalogue-format.js";
import { ACCOUNT_KINDS, type AccountKind } from "./account-kind.js";
import {
  AGENT_TYPE_NOUNS,
  CHANGEABLE_AGENT_TYPES,
  type ChangeableAgentType,
  isChangeableAgentType,
} from "./agent-types.js";
import { BILLING_PHRASE_LABELS, isBillingPhrase, phraseCanBill } from "./billing-phrase.js";
import {
  PERMISSION_APPROVAL_WINDOW_MS,
  PERMISSION_MODE_LABELS,
  isPermissionMode,
  type PermissionMode,
} from "./exec-permission-modes.js";
import { type AccountGoesOn, accountGoesOnWords, isAccountGoesOn } from "./permission-requests-account-goes-on.js";
import { describeAgentTypeRequest, describeAgentTypeRequestOutcome } from "./permission-requests-agent-type.js";
import {
  type AccountBillingRequestChange,
  describeAccountBillingChangeAsked,
  describeAccountBillingRequestOutcome,
  normalizeAccountBillingRequestChange,
} from "./permission-requests-billing.js";
import {
  describeHarnessOrderChangeAsked,
  describeHarnessOrderOutcome,
  HARNESS_ORDER_SETTING,
  type HarnessOrderRequestChange,
  normalizeHarnessOrderChange,
} from "./permission-requests-harness-order.js";
import {
  describeHarnessBindingChangeAsked,
  describeHarnessBindingRequestOutcome,
  describeHarnessPoolChangeAsked,
  describeHarnessPoolRequestOutcome,
  normalizeHarnessBindingRequestChange,
  normalizeHarnessPoolRequestChange,
  type HarnessBindingRequestChange,
  type HarnessPoolRequestChange,
} from "./permission-requests-harness-pool.js";
import {
  describeHarnessReachChangeAsked,
  describeHarnessReachRequestOutcome,
  type HarnessReachRequestChange,
  normalizeHarnessReachRequestChange,
} from "./permission-requests-harness-reach.js";
import {
  describeInstructionsEditChangeAsked,
  describeInstructionsEditRequestOutcome,
  type InstructionsEditRequestChange,
  normalizeInstructionsEditRequestChange,
} from "./permission-requests-instructions.js";
import {
  describeMcpServerChangeAsked,
  describeMcpServerRequestOutcome,
  type McpServerRequestChange,
  normalizeMcpServerRequestChange,
} from "./permission-requests-mcp-server.js";
import {
  describeMemoryChangeAsked,
  describeMemoryRequestOutcome,
  normalizeMemoryRequestChange,
  type MemoryRequestChange,
} from "./permission-requests-memory.js";
import {
  describeOutsideRelayTargetsChangeAsked,
  describeOutsideRelayTargetsRequestOutcome,
  describeTrustedRelayHooksChangeAsked,
  describeTrustedRelayHooksRequestOutcome,
  normalizeOutsideRelayTargetsRequestChange,
  normalizeTrustedRelayHooksRequestChange,
  type OutsideRelayTargetsRequestChange,
  type TrustedRelayHooksRequestChange,
} from "./permission-requests-outside-relay.js";
import {
  describePoolAssignChangeAsked,
  describePoolAssignRequestOutcome,
  normalizePoolAssignRequestChange,
  type PoolAssignRequestChange,
} from "./permission-requests-pool-assign.js";
import {
  describeShareChangeAsked,
  describeShareRequestOutcome,
  normalizeShareRequestChange,
  type ShareRequestChange,
} from "./permission-requests-share.js";
import {
  describeTrashPurgeChangeAsked,
  describeTrashPurgeRequestOutcome,
  normalizeTrashPurgeRequestChange,
  type TrashPurgeRequestChange,
} from "./permission-requests-trash.js";
import { ROUTING_KIND_LABELS } from "./routing-kinds.js";

export const PERMISSION_REQUEST_KINDS = [
  "mode",
  "tools",
  "workspaces",
  "sandbox-admin",
  "model-default",
  "model-pin",
  "model-allow",
  "account-place",
  "account-billing",
  "memory",
  "harness-pool",
  "harness-binding",
  "trash-purge",
  "share",
  "mcp-server",
  "harness-reach",
  "instructions-edit",
  "pool-assign",
  "outside-relay-targets",
  "trusted-relay-hooks",
] as const;

export type PermissionRequestKind = (typeof PERMISSION_REQUEST_KINDS)[number];

/** The kinds the `permission_request` tool asks for. `model-default` and `model-pin` are the `models` tool's own. */
export const PERMISSION_TOOL_REQUEST_KINDS = [
  "mode",
  "tools",
  "workspaces",
  "sandbox-admin",
] as const satisfies readonly PermissionRequestKind[];

/**
 * The instance model defaults a `model-default` request can change, each named
 * as the admin model pages and `models list kind=...` name the job. `cheap` and
 * `fast` are the model picks for background jobs (`agents.defaults.modelPicks`).
 */
export const MODEL_DEFAULT_SETTINGS = [
  "image-generation",
  "image-description",
  "video-description",
  "transcription",
  "web-search",
  "embedding",
  "speech",
  "narration",
  "realtime-transcription",
  "realtime-voice",
  "judgement",
  "cheap",
  "fast",
] as const;

export type ModelDefaultSetting = (typeof MODEL_DEFAULT_SETTINGS)[number];

/** What each setting is, as the end of "make X ...": the words on the card and in the answer. */
export const MODEL_DEFAULT_SETTING_PHRASES: Readonly<Record<ModelDefaultSetting, string>> = {
  "image-generation": "the image generation model",
  "image-description": "the model that describes images",
  "video-description": "the model that describes video",
  transcription: "the model that transcribes recordings and voice notes",
  "web-search": "the web search provider",
  embedding: "the embedding model",
  speech: "the default speech model",
  narration: "the narration model",
  "realtime-transcription": "the live-call transcription model",
  "realtime-voice": "the model for Fast voice calls",
  judgement: "the decision model",
  cheap: "the cheap model for background jobs",
  fast: "the fast model for background jobs",
};

export function isModelDefaultSetting(value: unknown): value is ModelDefaultSetting {
  return typeof value === "string" && (MODEL_DEFAULT_SETTINGS as readonly string[]).includes(value);
}

/**
 * The `model-default` card's chat route: a chain written for the default chat
 * route (`default`), one agent's (`agent:<id>`) or one rule's (`rule:<id>`),
 * which puts a row that bills per use ahead of the rows in the operator's plan.
 * Not one of the defaults `models set` writes: only the routing tool asks it.
 */
export const CHAT_ROUTE_SETTING = "chat-route";

/**
 * The `model-default` card's provider order: the operator's provider order (the routing store's `providerOrder`,
 * canon/provider-preference.ts), written so that a provider billing per use comes ahead of the providers in the
 * operator's plan. Only the routing tool's `set_provider_order` asks it.
 */
export const PROVIDER_ORDER_SETTING = "provider-order";

/** The most providers a provider order carries on a card. */
const PROVIDER_ORDER_MAX_ENTRIES = 50;

/**
 * Where a chat route is written, as the card carries it: the default chat route, one agent's, one rule's, or one
 * chat's own (`chat:<session key>`, written as the operator's confirmed choice).
 */
const CHAT_ROUTE_TARGET =
  /^(default|agent:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|rule:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|chat:[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255})$/u;

/** One entry of a chain as the routing tool writes it: `provider/model`, a `[level]` or an `@account` on it. */
const CHAIN_ENTRY = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,255}$/u;

/** The most entries a chat route's chain carries on a card. */
const CHAT_ROUTE_MAX_ENTRIES = 20;

/** The chat route a card names, in words: "the default chat route", "agent helper's chat route", "the routing rule voice". */
export function describeChatRouteTarget(target: string): string {
  if (target === "default") {
    return "the default chat route";
  }
  if (target.startsWith("agent:")) {
    return `agent ${target.slice("agent:".length)}'s chat route`;
  }
  if (target.startsWith("chat:")) {
    return "this chat's own route";
  }
  return `the routing rule ${target.slice("rule:".length)}`;
}

/** What one request asks for. Lists are deduplicated and sorted by `normalizePermissionRequestChange`. */
export type PermissionRequestChange =
  | { kind: "mode"; mode: PermissionMode }
  | { kind: "tools"; group?: string; profile?: ChangeableAgentType; allow: string[]; deny: string[] }
  | { kind: "workspaces"; share: string[]; unshare: string[] }
  | { kind: "sandbox-admin"; enabled: boolean }
  | {
      kind: "model-default";
      setting: ModelDefaultSetting;
      /** The catalogue provider id (a web-search provider that runs no model: its plugin id). */
      provider: string;
      /** The row's id as the catalogue names it now (a web-search provider that runs no model: the provider again). */
      model: string;
      /** The model's name as the catalogue gives it; the card shows the provider beside it. */
      label: string;
      /** `cheap` and `fast` only: the effort the pick runs at, one of the row's own levels. */
      effort?: string;
      /**
       * The kind of account the job would run on ("api", "subscription" or
       * "included", canon/account-kind.ts), as the resolver found it: the card
       * shows it beside the provider, so an API key is never approved unseen.
       */
      accountKind?: AccountKind;
    }
  | {
      kind: "model-default";
      setting: typeof CHAT_ROUTE_SETTING;
      /** The first row the route puts ahead of the plan's rows: its catalogue provider id, model id and name. */
      provider: string;
      model: string;
      /** The name of the row, or of the rows, put ahead (one short line). */
      label: string;
      /** The kind of account that row runs on, so an API key is never approved unseen. */
      accountKind?: AccountKind;
      /** The route and the whole chain approving writes, entries as the routing tool writes them. */
      route: { target: string; models: string[] };
      /**
       * The chain's rows outside routing (canon/agent-model-choice.ts), as `provider/model`: approving makes them the
       * operator's confirmed choice (allowed for chat, or, for one chat's own route, its first row held as a pin).
       * Absent: the card is about a row that bills put ahead of the plan's.
       */
      outsideRouting?: string[];
      /** With `outsideRouting`: no account behind those rows can add to a bill. Absent: one can, or nothing tells. */
      cannotBill?: true;
    }
  | {
      kind: "model-default";
      setting: typeof PROVIDER_ORDER_SETTING;
      /** The first provider the order puts ahead of the plan's providers: its id, again as `model`, and its name. */
      provider: string;
      model: string;
      /** The name of the provider, or of the providers, put ahead (one short line). */
      label: string;
      /** The kind of account that provider runs on, so an API key is never approved unseen. */
      accountKind?: AccountKind;
      /** The whole provider order approving writes, provider ids as the routing tool writes them. Empty: cleared. */
      order: string[];
    }
  | HarnessOrderRequestChange
  | {
      kind: "model-pin";
      /** The catalogue provider id. */
      provider: string;
      model: string;
      /** The model's name as the catalogue gives it; the card shows the provider beside it. */
      label: string;
      /** The kind of account the pin would run on, so an API key is never approved unseen. */
      accountKind?: AccountKind;
      /** One call of this kind, not a pin (the one-call gate): the routing kind, the row's key and the kind's page. */
      routingKind?: string;
      rowKey?: string;
      page?: string;
      /** With `routingKind`: no account behind the row can add to a bill. Absent: one can, or nothing tells. */
      cannotBill?: true;
    }
  | {
      kind: "model-allow";
      /** The routing kind the model is allowed for (canon/routing-kinds.ts). */
      routingKind: string;
      /** The catalogue provider id, and the row's key as the kind's list keys it. */
      provider: string;
      rowKey: string;
      /** The model's name as the catalogue gives it. */
      label: string;
      accountKind?: AccountKind;
      /** The accounts the model is Pay per use on, when the yes is for the model on exactly these. */
      accounts?: ModelAllowAccount[];
      /** With `accounts`: approving writes the model's "always" switch too, as the `models` tool's card does. */
      modelSwitch?: "always";
      /** No account behind the model can add to a bill. Absent: one can, or nothing tells. */
      cannotBill?: true;
      /** Approving also switches the model's account on for the kind. Absent: it switches none on. */
      accountGoesOn?: AccountGoesOn;
    }
  | ({
      kind: "account-place";
      /** The first routing kind the account is put up for (all a card raised before 4.0.34 carries). */
      routingKind: string;
      /** The account, and its provider. */
      profileId: string;
      provider: string;
      /** The account's name, as the Accounts page names it. */
      label: string;
      accountKind?: AccountKind;
    } & AccountPlaceTerms)
  | AccountBillingRequestChange
  | MemoryRequestChange
  | HarnessPoolRequestChange
  | HarnessBindingRequestChange
  | TrashPurgeRequestChange
  | ShareRequestChange
  | McpServerRequestChange
  | HarnessReachRequestChange
  | InstructionsEditRequestChange
  | PoolAssignRequestChange
  | OutsideRelayTargetsRequestChange
  | TrustedRelayHooksRequestChange;

/** One account a `model-allow` card names: its id and name, and when the model's billing on it was set, as shown. */
export type ModelAllowAccount = {
  profileId: string;
  label: string;
  setAt?: string;
  /** A local Ollama that passes the model on to Ollama Cloud, which bills for it. */
  ollamaCloud?: true;
};

/** The most accounts one `model-allow` card names. */
const MODEL_ALLOW_MAX_ACCOUNTS = 64;

/**
 * How an account's uses bill when it is on a plan, and when it is not: billing phrase ids (canon/billing-phrase.ts).
 * `onKinds` and `offKinds` are the uses that go on with each answer. Not on a plan, a use another plan covers already
 * stays off, as when the operator adds the account themselves; that can be every use. `coveredBy`: the plan accounts
 * that cover each of those, by kind, as an account's Used for rows give them.
 */
export type PlanQuestion = {
  on: string;
  off: string;
  onKinds: string[];
  offKinds: string[];
  coveredBy?: Record<string, string[]>;
  /** The provider's own words for the question, from its catalogue entry. Absent: the screens' own. */
  words?: ProviderPlanWords;
};

/**
 * What an `account-place` card shows beside the question, as the last step of adding an account shows it: every kind
 * it switches on, how the uses bill, a typical cost, what the account receives, the provider's own pages, and the
 * kinds that stay only when picked. All optional, so a card raised before 4.0.34 still reads.
 */
export type AccountPlaceTerms = {
  /** Every routing kind approving switches on, `routingKind` first. */
  routingKinds?: string[];
  /** How the uses bill: a billing phrase id (canon/billing-phrase.ts). */
  phrase?: string;
  /** The catalogue's price for the provider's model of a kind, one short line each ("Jev 1.13: $0.042 in per 1M tokens"). */
  costs?: string[];
  /** What the account receives for these kinds, one sentence. */
  sends?: string;
  /** The provider's terms page and its page on how it uses data, from the catalogue. Absent: the card says to check its terms. */
  terms?: string;
  dataUse?: string;
  /** The account's other kinds, which stay only when picked. */
  stayOff?: string[];
  /**
   * The card also asks whether the account is on a plan, answered yes to start with. Its Allow carries the answer
   * (`accountPlan`), and every use of the account waits until then. Here: what either answer switches on, and how it
   * bills.
   */
  planQuestion?: PlanQuestion;
  /**
   * Switching Chat on for this account ends the Player One free trial. The card says so while Chat is among the uses
   * Allow would switch on, which with `planQuestion` follows the answer.
   */
  endsTrial?: true;
};

/** How long the operator's yes to a model pin stays good, in minutes (agents/model-pin-approval.ts). */
export const MODEL_PIN_GRANT_MINUTES = 30;

/**
 * Which kinds are for a sandboxed agent, and which for one that runs on this computer. A harness agent runs outside
 * any jail, so `harness-reach` is for an agent that is not sandboxed.
 */
export function permissionRequestKindFitsTarget(kind: PermissionRequestKind, targetSandboxed: boolean): boolean {
  if (kind === "outside-relay-targets" || kind === "trusted-relay-hooks") {
    return true;
  }
  return targetSandboxed
    ? kind === "workspaces" || kind === "sandbox-admin"
    : kind === "mode" ||
        kind === "tools" ||
        kind === "mcp-server" ||
        kind === "harness-reach" ||
        permissionRequestKindIsInstanceWide(kind);
}

/**
 * A kind an agent asks for itself only: its own MCP servers (decision 13), which no agent adds to another's list.
 * The registry refuses one that names another agent as its target.
 */
export function permissionRequestKindIsSelfOnly(kind: PermissionRequestKind): boolean {
  return kind === "mcp-server";
}

/** A kind about the instance rather than an agent: it has no target, and the asking agent stands in for one. */
export function permissionRequestKindIsInstanceWide(kind: PermissionRequestKind): boolean {
  return (
    kind === "model-default" ||
    kind === "model-pin" ||
    kind === "model-allow" ||
    kind === "account-place" ||
    kind === "account-billing" ||
    kind === "memory" ||
    kind === "harness-pool" ||
    kind === "harness-binding" ||
    kind === "trash-purge" ||
    kind === "share" ||
    kind === "instructions-edit" ||
    kind === "pool-assign"
  );
}

export const PERMISSION_REQUEST_STATUSES = ["pending", "approved", "denied", "expired", "withdrawn"] as const;

export type PermissionRequestStatus = (typeof PERMISSION_REQUEST_STATUSES)[number];

/** How long a request waits for an answer: the approval window (decision 4). */
export const PERMISSION_REQUEST_WINDOW_MS = PERMISSION_APPROVAL_WINDOW_MS;

/** The card waits quietly in its chat; the bell rings only if it is still unanswered after this (section 8). */
export const PERMISSION_REQUEST_BELL_AFTER_MS = 2 * 60 * 1000;

/** How many requests one agent may have waiting at once, so a confused agent cannot bury the operator in cards. */
export const PERMISSION_REQUEST_PENDING_LIMIT = 5;

/** A tool or workspace name as a request may carry it: a plain identifier, no spaces or wildcards. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** A model id as a catalogue row carries it: no spaces, and it may hold a slash or a colon (`hf:<org>/<model>`). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/u;

/** Kept only when it is stated outright: a card that says nothing of it warns that the model may bill. */
function cannotBillField(raw: Record<string, unknown>): { cannotBill?: true } {
  return raw.cannotBill === true ? { cannotBill: true } : {};
}

/** What a card says of a model used only when picked, with the bill it may add to unless none can. */
function onlyWhenPickedWords(change: { cannotBill?: true }): string {
  return change.cannotBill ? "is used only when picked" : "is used only when picked and may bill per use";
}

/** Where a model with a yes of its own bills: set so by the operator, or run on Ollama Cloud by their local Ollama. */
function modelBillsOnAccountsWords(accounts: readonly ModelAllowAccount[]): string {
  const on = ` on ${list(accounts.map((account) => account.label))}`;
  return accounts.every((account) => account.ollamaCloud)
    ? `${on}, which ${accounts.length > 1 ? "run" : "runs"} it on Ollama Cloud, where it can add to your bill`
    : `${on}, where it is set to Pay per use and adds to your bill`;
}

/** A one-call card's fields (`model-pin` with `routingKind`): absent for a pin, the fields, or why they are wrong. */
function normalizeOneCallFields(
  raw: Record<string, unknown>,
): { routingKind: string; rowKey: string; page?: string; cannotBill?: true } | { reason: string } | undefined {
  if (raw.routingKind === undefined) {
    return undefined;
  }
  const routingKind = typeof raw.routingKind === "string" ? raw.routingKind.trim() : "";
  const rowKey = typeof raw.rowKey === "string" ? raw.rowKey.trim() : "";
  if (!ROUTING_KIND_ID.test(routingKind) || routingKind === "chat" || !MODEL_ID.test(rowKey)) {
    return { reason: "a one-call card names a routing kind other than chat, and the row's key as its list keys it" };
  }
  const page = typeof raw.page === "string" ? raw.page.trim() : "";
  if (page && (page.length > 80 || /[\r\n]/u.test(page))) {
    return { reason: "page is the kind's page, one short line" };
  }
  return { routingKind, rowKey, ...(page ? { page } : {}), ...cannotBillField(raw) };
}

/** An effort level's shape; the host checks it against the row's own levels. */
const EFFORT = /^[a-z]{2,12}$/u;

function names(value: unknown): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return null;
  }
  const trimmed = value.map((item) => item.trim()).filter(Boolean);
  if (!trimmed.every((item) => NAME.test(item))) {
    return null;
  }
  return Array.from(new Set(trimmed)).toSorted();
}

/** A `model-default` card for a chat route, as the routing tool raises it, or the reason it is refused. */
function normalizeChatRouteChange(
  raw: Record<string, unknown>,
): { ok: true; change: PermissionRequestChange } | { ok: false; reason: string } {
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!NAME.test(provider) || !MODEL_ID.test(model)) {
    return { ok: false, reason: "provider and model are a catalogue provider id and model id" };
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
    return { ok: false, reason: "label is the model's name, one short line" };
  }
  const route = raw.route && typeof raw.route === "object" ? (raw.route as Record<string, unknown>) : undefined;
  const target = typeof route?.target === "string" ? route.target.trim() : "";
  const models = Array.isArray(route?.models) ? route.models : [];
  if (!CHAT_ROUTE_TARGET.test(target)) {
    return { ok: false, reason: 'a chat route is "default", "agent:<id>" or "rule:<id>"' };
  }
  if (
    models.length === 0 ||
    models.length > CHAT_ROUTE_MAX_ENTRIES ||
    !models.every((entry) => typeof entry === "string" && CHAIN_ENTRY.test(entry))
  ) {
    return { ok: false, reason: `a chat route's chain is 1 to ${CHAT_ROUTE_MAX_ENTRIES} provider/model entries` };
  }
  const accountKind = (ACCOUNT_KINDS as readonly unknown[]).includes(raw.accountKind)
    ? (raw.accountKind as AccountKind)
    : undefined;
  const outside = raw.outsideRouting;
  if (
    outside !== undefined &&
    (!Array.isArray(outside) ||
      outside.length > CHAT_ROUTE_MAX_ENTRIES ||
      !outside.every((entry) => typeof entry === "string" && CHAIN_ENTRY.test(entry)))
  ) {
    return { ok: false, reason: "outsideRouting is a list of the chain's provider/model rows" };
  }
  return {
    ok: true,
    change: {
      kind: "model-default",
      setting: CHAT_ROUTE_SETTING,
      provider,
      model,
      label,
      ...(accountKind ? { accountKind } : {}),
      route: { target, models: models as string[] },
      ...(Array.isArray(outside) && outside.length > 0
        ? { outsideRouting: outside as string[], ...cannotBillField(raw) }
        : {}),
    },
  };
}

/** A `model-default` card for a provider order, as the routing tool raises it, or the reason it is refused. */
function normalizeProviderOrderChange(
  raw: Record<string, unknown>,
): { ok: true; change: PermissionRequestChange } | { ok: false; reason: string } {
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!NAME.test(provider) || raw.model !== raw.provider) {
    return { ok: false, reason: "provider is a provider id, and model names it again" };
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
    return { ok: false, reason: "label is the provider's name, one short line" };
  }
  const order = Array.isArray(raw.order) ? raw.order : undefined;
  if (
    !order ||
    order.length > PROVIDER_ORDER_MAX_ENTRIES ||
    !order.every((entry) => typeof entry === "string" && NAME.test(entry))
  ) {
    return {
      ok: false,
      reason: `a provider order is up to ${PROVIDER_ORDER_MAX_ENTRIES} provider ids (none clears it)`,
    };
  }
  const accountKind = (ACCOUNT_KINDS as readonly unknown[]).includes(raw.accountKind)
    ? (raw.accountKind as AccountKind)
    : undefined;
  return {
    ok: true,
    change: {
      kind: "model-default",
      setting: PROVIDER_ORDER_SETTING,
      provider,
      model: provider,
      label,
      ...(accountKind ? { accountKind } : {}),
      order: order as string[],
    },
  };
}

/** A routing kind's id as a card carries it. */
const ROUTING_KIND_ID = /^[a-z][a-z-]{1,40}$/u;

/** The two cards for an agent's choice outside routing (canon/agent-model-choice.ts): a model allowed, an account put up. */
function normalizeOutsideRoutingChange(
  raw: Record<string, unknown>,
): { ok: true; change: PermissionRequestChange } | { ok: false; reason: string } {
  const routingKind = typeof raw.routingKind === "string" ? raw.routingKind.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!ROUTING_KIND_ID.test(routingKind) || !NAME.test(provider)) {
    return { ok: false, reason: "routingKind is a routing kind, and provider a catalogue provider id" };
  }
  if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
    return { ok: false, reason: "label is a name, one short line" };
  }
  const accountKind = (ACCOUNT_KINDS as readonly unknown[]).includes(raw.accountKind)
    ? (raw.accountKind as AccountKind)
    : undefined;
  const extra = accountKind ? { accountKind } : {};
  if (raw.kind === "model-allow") {
    const rowKey = typeof raw.rowKey === "string" ? raw.rowKey.trim() : "";
    if (!MODEL_ID.test(rowKey)) {
      return { ok: false, reason: "rowKey is the row's key as the kind's list keys it" };
    }
    // Refused, never dropped: a card that left it out would switch an account on without saying so.
    if (raw.accountGoesOn !== undefined && !isAccountGoesOn(raw.accountGoesOn)) {
      return { ok: false, reason: "accountGoesOn says whether the account that goes on can bill" };
    }
    const accounts = normalizeModelAllowAccounts(raw.accounts);
    if (accounts === null) {
      return { ok: false, reason: "accounts are the accounts the model bills on, each with its name" };
    }
    return {
      ok: true,
      change: {
        kind: "model-allow",
        routingKind,
        provider,
        rowKey,
        label,
        ...extra,
        ...(accounts ? { accounts } : {}),
        ...(accounts && raw.modelSwitch === "always" ? { modelSwitch: "always" as const } : {}),
        ...cannotBillField(raw),
        ...(isAccountGoesOn(raw.accountGoesOn) ? { accountGoesOn: raw.accountGoesOn } : {}),
      },
    };
  }
  const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : "";
  if (!NAME.test(profileId)) {
    return { ok: false, reason: "profileId is an account id" };
  }
  const terms = normalizeAccountPlaceTerms(raw, routingKind);
  return "reason" in terms
    ? { ok: false, reason: terms.reason }
    : {
        ok: true,
        change: { kind: "account-place", routingKind, profileId, provider, label, ...extra, ...terms.terms },
      };
}

/** The accounts a `model-allow` card names: undefined when it names none, null when what it carries is not a list of them. */
function normalizeModelAllowAccounts(value: unknown): ModelAllowAccount[] | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MODEL_ALLOW_MAX_ACCOUNTS) {
    return null;
  }
  const accounts: ModelAllowAccount[] = [];
  for (const item of value) {
    const { profileId, label, setAt, ollamaCloud } = (item && typeof item === "object" ? item : {}) as Record<
      string,
      unknown
    >;
    if (
      typeof profileId !== "string" ||
      !/^\S{1,200}$/u.test(profileId) ||
      !SHORT_LINE(label, 120) ||
      (setAt !== undefined && (typeof setAt !== "string" || !Number.isFinite(Date.parse(setAt))))
    ) {
      return null;
    }
    accounts.push({
      profileId,
      label,
      ...(setAt !== undefined ? { setAt } : {}),
      ...(ollamaCloud === true ? { ollamaCloud } : {}),
    });
  }
  return accounts;
}

const SHORT_LINE = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\r\n]/u.test(value);
const HTTPS = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 300) {
    return false;
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

const PLAN_WORDS = ["label", "on", "off", "fact", "answeredOn", "answeredOff", "asks"] as const satisfies ReadonlyArray<
  keyof ProviderPlanWords
>;
const PLAN_WORDS_MAX = 160;

/** The terms an `account-place` card carries, checked once here; a field that is not one is refused, never dropped. */
function normalizeAccountPlaceTerms(
  raw: Record<string, unknown>,
  routingKind: string,
): { terms: AccountPlaceTerms } | { reason: string } {
  const terms: AccountPlaceTerms = {};
  const kindList = (value: unknown): string[] | undefined =>
    Array.isArray(value) &&
    value.length <= 12 &&
    value.every((kind) => typeof kind === "string" && ROUTING_KIND_ID.test(kind))
      ? [...new Set(value as string[])]
      : undefined;
  if (raw.routingKinds !== undefined) {
    const kinds = kindList(raw.routingKinds);
    if (!kinds || kinds[0] !== routingKind) {
      return { reason: "routingKinds are routing kinds, routingKind first" };
    }
    terms.routingKinds = kinds;
  }
  if (raw.stayOff !== undefined) {
    const kinds = kindList(raw.stayOff);
    if (!kinds) {
      return { reason: "stayOff are routing kinds" };
    }
    terms.stayOff = kinds;
  }
  if (raw.planQuestion !== undefined) {
    const { on, off, ...kindsRaw } = (raw.planQuestion ?? {}) as Record<string, unknown>;
    const onKinds = kindList(kindsRaw.onKinds);
    const offKinds = kindList(kindsRaw.offKinds);
    const onCard = (kinds: string[] | undefined): kinds is string[] =>
      kinds?.every((kind) => (terms.routingKinds ?? [routingKind]).includes(kind)) === true;
    if (!isBillingPhrase(on) || !isBillingPhrase(off)) {
      return { reason: "planQuestion says how the uses bill with either answer, on and off" };
    }
    if (!onCard(onKinds) || !onCard(offKinds)) {
      return { reason: "planQuestion.onKinds and offKinds are the card's routing kinds that go on with each answer" };
    }
    const coveredBy = Object.entries((kindsRaw.coveredBy ?? {}) as Record<string, unknown>);
    if (
      !coveredBy.every(
        ([kind, ids]) =>
          onCard([kind]) && Array.isArray(ids) && ids.length <= 50 && ids.every((id) => SHORT_LINE(id, 300)),
      )
    ) {
      return { reason: "planQuestion.coveredBy names, by routing kind, the plan accounts that cover it" };
    }
    const words = kindsRaw.words as Record<string, unknown> | undefined;
    if (words !== undefined && !(words && PLAN_WORDS.every((field) => SHORT_LINE(words[field], PLAN_WORDS_MAX)))) {
      return { reason: `planQuestion.words are short lines: ${PLAN_WORDS.join(", ")}` };
    }
    terms.planQuestion = {
      on,
      off,
      onKinds,
      offKinds,
      ...(coveredBy.length > 0 ? { coveredBy: Object.fromEntries(coveredBy) as Record<string, string[]> } : {}),
      ...(words
        ? {
            words: Object.fromEntries(PLAN_WORDS.map((field) => [field, words[field]])) as unknown as ProviderPlanWords,
          }
        : {}),
    };
  }
  if (raw.endsTrial !== undefined) {
    if (raw.endsTrial !== true || !(terms.routingKinds ?? [routingKind]).includes("chat")) {
      return { reason: "endsTrial is true, on a card that switches chat on" };
    }
    terms.endsTrial = true;
  }
  if (raw.phrase !== undefined) {
    if (!isBillingPhrase(raw.phrase)) {
      return { reason: "phrase is a billing phrase id" };
    }
    terms.phrase = raw.phrase;
  }
  if (raw.costs !== undefined) {
    if (!Array.isArray(raw.costs) || raw.costs.length > 12 || !raw.costs.every((line) => SHORT_LINE(line, 160))) {
      return { reason: "costs are short lines" };
    }
    terms.costs = raw.costs.filter((line): line is string => typeof line === "string");
  }
  if (raw.sends !== undefined) {
    if (!SHORT_LINE(raw.sends, 400)) {
      return { reason: "sends is one sentence" };
    }
    terms.sends = raw.sends;
  }
  for (const field of ["terms", "dataUse"] as const) {
    if (raw[field] !== undefined) {
      if (!HTTPS(raw[field])) {
        return { reason: `${field} is an https link` };
      }
      terms[field] = raw[field];
    }
  }
  return { terms };
}

/**
 * A change as the tool and the RPC accept it, or the reason it is refused.
 * A change that asks for nothing is refused: there would be nothing to approve.
 */
export function normalizePermissionRequestChange(
  input: unknown,
): { ok: true; change: PermissionRequestChange } | { ok: false; reason: string } {
  if (!input || typeof input !== "object") {
    return { ok: false, reason: "say what the request is for" };
  }
  const raw = input as Record<string, unknown>;
  switch (raw.kind) {
    case "mode": {
      if (!isPermissionMode(raw.mode)) {
        return { ok: false, reason: 'mode must be "conservative", "most-things" or "everything"' };
      }
      return { ok: true, change: { kind: "mode", mode: raw.mode } };
    }
    case "tools": {
      const allow = names(raw.allow);
      const deny = names(raw.deny);
      if (!allow || !deny) {
        return { ok: false, reason: "allow and deny are lists of tool names" };
      }
      const group = typeof raw.group === "string" && raw.group.trim() ? raw.group.trim() : undefined;
      if (group !== undefined && !NAME.test(group)) {
        return { ok: false, reason: "group is a tool group's name" };
      }
      if (raw.profile !== undefined) {
        if (!isChangeableAgentType(raw.profile)) {
          return { ok: false, reason: `profile is an agent type: ${CHANGEABLE_AGENT_TYPES.join(" or ")}` };
        }
        // The card names the type alone, so nothing else may ride on its yes.
        if (group !== undefined || allow.length > 0 || deny.length > 0) {
          return { ok: false, reason: "a change of type is asked for on its own, without tools or a group" };
        }
        return { ok: true, change: { kind: "tools", profile: raw.profile, allow, deny } };
      }
      if (allow.some((tool) => deny.includes(tool))) {
        return { ok: false, reason: "a tool cannot be both allowed and denied" };
      }
      if (allow.length === 0 && deny.length === 0 && group === undefined) {
        return { ok: false, reason: "name at least one tool to allow or deny, or a group" };
      }
      return { ok: true, change: { kind: "tools", ...(group ? { group } : {}), allow, deny } };
    }
    case "workspaces": {
      const share = names(raw.share);
      const unshare = names(raw.unshare);
      if (!share || !unshare) {
        return { ok: false, reason: "share and unshare are lists of workspace ids" };
      }
      if (share.length === 0 && unshare.length === 0) {
        return { ok: false, reason: "name at least one workspace to share or stop sharing" };
      }
      return { ok: true, change: { kind: "workspaces", share, unshare } };
    }
    case "sandbox-admin": {
      if (typeof raw.enabled !== "boolean") {
        return { ok: false, reason: "enabled is true or false" };
      }
      return { ok: true, change: { kind: "sandbox-admin", enabled: raw.enabled } };
    }
    case "model-default": {
      if (raw.setting === CHAT_ROUTE_SETTING) {
        return normalizeChatRouteChange(raw);
      }
      if (raw.setting === PROVIDER_ORDER_SETTING) {
        return normalizeProviderOrderChange(raw);
      }
      if (raw.setting === HARNESS_ORDER_SETTING) {
        return normalizeHarnessOrderChange(raw);
      }
      if (!isModelDefaultSetting(raw.setting)) {
        return { ok: false, reason: `setting must be one of ${MODEL_DEFAULT_SETTINGS.join(", ")}` };
      }
      const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
      const model = typeof raw.model === "string" ? raw.model.trim() : "";
      if (!NAME.test(provider) || !MODEL_ID.test(model)) {
        return { ok: false, reason: "provider and model are a catalogue provider id and model id" };
      }
      const label = typeof raw.label === "string" ? raw.label.trim() : "";
      if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
        return { ok: false, reason: "label is the model's name, one short line" };
      }
      const effort = typeof raw.effort === "string" ? raw.effort.trim() : undefined;
      if (effort !== undefined && (!EFFORT.test(effort) || (raw.setting !== "cheap" && raw.setting !== "fast"))) {
        return { ok: false, reason: "effort is an effort level, and only the cheap and fast picks carry one" };
      }
      const accountKind = (ACCOUNT_KINDS as readonly unknown[]).includes(raw.accountKind)
        ? (raw.accountKind as AccountKind)
        : undefined;
      return {
        ok: true,
        change: {
          kind: "model-default",
          setting: raw.setting,
          provider,
          model,
          label,
          ...(effort ? { effort } : {}),
          ...(accountKind ? { accountKind } : {}),
        },
      };
    }
    case "model-pin": {
      const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
      const model = typeof raw.model === "string" ? raw.model.trim() : "";
      if (!NAME.test(provider) || !MODEL_ID.test(model)) {
        return { ok: false, reason: "provider and model are a catalogue provider id and model id" };
      }
      const label = typeof raw.label === "string" ? raw.label.trim() : "";
      if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
        return { ok: false, reason: "label is the model's name, one short line" };
      }
      const accountKind = (ACCOUNT_KINDS as readonly unknown[]).includes(raw.accountKind)
        ? (raw.accountKind as AccountKind)
        : undefined;
      const once = normalizeOneCallFields(raw);
      if (once && "reason" in once) {
        return { ok: false, reason: once.reason };
      }
      return {
        ok: true,
        change: { kind: "model-pin", provider, model, label, ...(accountKind ? { accountKind } : {}), ...once },
      };
    }
    case "model-allow":
    case "account-place":
      return normalizeOutsideRoutingChange(raw);
    case "account-billing":
      return normalizeAccountBillingRequestChange(raw);
    case "memory":
      return normalizeMemoryRequestChange(raw);
    case "harness-pool":
      return normalizeHarnessPoolRequestChange(raw);
    case "harness-binding":
      return normalizeHarnessBindingRequestChange(raw);
    case "trash-purge":
      return normalizeTrashPurgeRequestChange(raw);
    case "share":
      return normalizeShareRequestChange(raw);
    case "mcp-server":
      return normalizeMcpServerRequestChange(raw);
    case "harness-reach":
      return normalizeHarnessReachRequestChange(raw);
    case "instructions-edit":
      return normalizeInstructionsEditRequestChange(raw);
    case "pool-assign":
      return normalizePoolAssignRequestChange(raw);
    case "outside-relay-targets":
      return normalizeOutsideRelayTargetsRequestChange(raw);
    case "trusted-relay-hooks":
      return normalizeTrustedRelayHooksRequestChange(raw);
    default:
      return { ok: false, reason: 'kind must be "mode", "tools", "workspaces" or "sandbox-admin"' };
  }
}

function list(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** What the change does, as the end of "... to let Helper <this>" or "... to <this>". */
export function describePermissionChangeAsked(change: PermissionRequestChange): string {
  switch (change.kind) {
    case "mode":
      return `use ${PERMISSION_MODE_LABELS[change.mode]}`;
    case "tools": {
      if (change.profile) {
        return `become ${AGENT_TYPE_NOUNS[change.profile]}`;
      }
      const parts: string[] = [];
      if (change.allow.length > 0) {
        parts.push(`use ${list(change.allow)}`);
      }
      if (change.deny.length > 0) {
        parts.push(`stop using ${list(change.deny)}`);
      }
      if (change.group) {
        parts.push(`use the ${change.group} tool group`);
      }
      return parts.join(", and ");
    }
    case "workspaces": {
      const parts: string[] = [];
      if (change.share.length > 0) {
        parts.push(`read the ${list(change.share)} workspace${change.share.length === 1 ? "" : "s"}`);
      }
      if (change.unshare.length > 0) {
        parts.push(`stop reading the ${list(change.unshare)} workspace${change.unshare.length === 1 ? "" : "s"}`);
      }
      return parts.join(", and ");
    }
    case "sandbox-admin":
      return change.enabled ? "manage other sandboxes as admin" : "stop managing other sandboxes";
    case "model-default":
      if (change.setting === CHAT_ROUTE_SETTING) {
        if (change.outsideRouting) {
          return `use ${change.label}, which ${onlyWhenPickedWords(change)}, in ${describeChatRouteTarget(change.route.target)}, so that it reads ${change.route.models.join(", ")}`;
        }
        return `put ${change.label}, which bills per use, ahead of the models in your plan in ${describeChatRouteTarget(change.route.target)}, so that it reads ${change.route.models.join(", ")}`;
      }
      if (change.setting === PROVIDER_ORDER_SETTING) {
        return change.order.length > 0
          ? `put ${change.label}, which bills per use, ahead of the providers in your plan in the provider order, so that it reads ${change.order.join(", ")}`
          : `clear the provider order, which puts ${change.label}, which bills per use, ahead of the providers in your plan`;
      }
      if (change.setting === HARNESS_ORDER_SETTING) {
        return describeHarnessOrderChangeAsked(change);
      }
      // A new first embedding model rebuilds an index that is built on another model; the operator reads that before approving,
      // and approving is the confirmation (routable model lists plan, phase 7).
      return `make ${modelDefaultSubject(change)} ${MODEL_DEFAULT_SETTING_PHRASES[change.setting]}${
        change.setting === "embedding"
          ? ", which rebuilds a search index built on another model: every file is embedded again, the provider is billed, and search is blind until it finishes"
          : ""
      }`;
    case "model-pin":
      return change.routingKind
        ? `use ${change.label} once for ${routingKindWords(change.routingKind)}, although it ${onlyWhenPickedWords(change)}`
        : `use ${change.label}, which is used only when picked, for itself or for what it starts`;
    case "model-allow":
      return `let Arc use ${change.label} by itself for ${routingKindWords(change.routingKind)}${change.accounts ? modelBillsOnAccountsWords(change.accounts) : `, although it ${onlyWhenPickedWords(change)}`}${accountGoesOnWords(change.accountGoesOn, routingKindWords(change.routingKind))}`;
    case "account-place":
      if (change.planQuestion) {
        return `let Arc use the account ${change.label} by itself`;
      }
      // One that can't bill is asked about for the free trial's sake: how it bills stands beside the account's name.
      return isBillingPhrase(change.phrase) && !phraseCanBill(change.phrase)
        ? `let Arc use the account ${change.label}, which ${accountPlaceBillingWords(change)}, by itself for ${accountPlaceKindWords(change)}`
        : `let Arc use the account ${change.label} by itself for ${accountPlaceKindWords(change)}, which ${accountPlaceBillingWords(change)}`;
    case "account-billing":
      return describeAccountBillingChangeAsked(change);
    case "memory":
      return describeMemoryChangeAsked(change);
    case "harness-pool":
      return describeHarnessPoolChangeAsked(change);
    case "harness-binding":
      return describeHarnessBindingChangeAsked(change);
    case "trash-purge":
      return describeTrashPurgeChangeAsked(change);
    case "share":
      return describeShareChangeAsked(change);
    case "mcp-server":
      return describeMcpServerChangeAsked(change);
    case "harness-reach":
      return describeHarnessReachChangeAsked(change);
    case "instructions-edit":
      return describeInstructionsEditChangeAsked(change);
    case "pool-assign":
      return describePoolAssignChangeAsked(change);
    case "outside-relay-targets":
      return describeOutsideRelayTargetsChangeAsked(change);
    case "trusted-relay-hooks":
      return describeTrustedRelayHooksChangeAsked(change);
  }
}

/** Every kind an `account-place` card switches on, in a card's words: "decisions and making images". */
function accountPlaceKindWords(change: Extract<PermissionRequestChange, { kind: "account-place" }>): string {
  return list((change.routingKinds ?? [change.routingKind]).map(routingKindWords));
}

/** What the agent is told once a card that asked whether an account is on a plan is settled. */
function describePlanQuestionOutcome(
  change: Extract<PermissionRequestChange, { kind: "account-place" }>,
  question: PlanQuestion,
  status: "approved" | "denied" | "expired",
  onPlan: boolean,
): string {
  const subject = `the account ${change.label}`;
  switch (status) {
    case "approved": {
      const kinds = onPlan ? question.onKinds : question.offKinds;
      return kinds.length > 0
        ? `The operator answered: Arc now uses ${subject} by itself for ${list(kinds.map(routingKindWords))}. Continue the task.`
        : `The operator answered: Arc uses ${subject} only when the operator picks it. Continue the task.`;
    }
    case "denied":
      return `The operator said no to using ${subject} by itself. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to use ${subject} by itself in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/** How an `account-place` card's uses bill, as the end of "..., which <this>". */
function accountPlaceBillingWords(change: Extract<PermissionRequestChange, { kind: "account-place" }>): string {
  return isBillingPhrase(change.phrase) && change.phrase !== "pay_per_use"
    ? `is ${BILLING_PHRASE_LABELS[change.phrase].toLowerCase()}`
    : change.phrase === "pay_per_use"
      ? "bills per use"
      : "may bill per use";
}

/** A routing kind in a card's words: its label with a small first letter ("chat", "reading PDFs"). */
function routingKindWords(kind: string): string {
  const label = (ROUTING_KIND_LABELS as Readonly<Record<string, string>>)[kind];
  return label ? `${label.charAt(0).toLowerCase()}${label.slice(1)}` : kind;
}

/** The model a `model-default` change names, with the effort a pick carries: "GPT-6 Luna at low". */
function modelDefaultSubject(
  change: Extract<PermissionRequestChange, { kind: "model-default"; setting: ModelDefaultSetting }>,
): string {
  return change.effort ? `${change.label} at ${change.effort}` : change.label;
}

/** What the asking agent is told once a provider order's card is settled. */
function describeProviderOrderOutcome(
  change: Extract<PermissionRequestChange, { setting: typeof PROVIDER_ORDER_SETTING }>,
  status: "approved" | "denied" | "expired",
): string {
  switch (status) {
    case "approved":
      return `The operator approved your request: the provider order now puts ${change.label} before the providers in your plan. Continue the task.`;
    case "denied":
      return `The operator said no to putting ${change.label} ahead of the providers in your plan in the provider order. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to put ${change.label} ahead of the providers in your plan in the provider order in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/** What the asking agent is told once a chat route's card is settled. */
function describeChatRouteOutcome(
  change: Extract<PermissionRequestChange, { setting: typeof CHAT_ROUTE_SETTING }>,
  status: "approved" | "denied" | "expired",
): string {
  const route = describeChatRouteTarget(change.route.target);
  switch (status) {
    case "approved":
      return change.outsideRouting
        ? `The operator approved your request: ${route} now uses ${change.label}. Continue the task.`
        : `The operator approved your request: ${route} now tries ${change.label} before the models in your plan. Continue the task.`;
    case "denied":
      return `The operator said no to putting ${change.label} ahead of the models in your plan in ${route}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to put ${change.label} ahead of the models in your plan in ${route} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

export type PermissionRequestParties = {
  /** The asking agent's display name. */
  requester: string;
  /** The agent the change is for: its display name. */
  target: string;
  /** True when an agent asks for itself. */
  self: boolean;
};

/** The card's question: "Nova asks to let Helper use Everything", or "Nova asks to use web_fetch". */
export function describePermissionRequest(parties: PermissionRequestParties, change: PermissionRequestChange): string {
  if (change.kind === "tools" && change.profile) {
    return describeAgentTypeRequest(parties, change.profile);
  }
  if (change.kind === "account-place" && change.planQuestion) {
    // True whichever way they answer: which uses go on follows from it, and the card's rows name them.
    return `${parties.requester} asks how Arc may use the account ${change.label}`;
  }
  const asked = describePermissionChangeAsked(change);
  return parties.self
    ? `${parties.requester} asks to ${asked}`
    : `${parties.requester} asks to let ${parties.target} ${asked}`;
}

/**
 * What the asking agent is told once the request is settled: one line, then
 * what to do next, in the quiet style of the approval follow-up.
 *
 * `outcomeData` is what an approved apply answered; only the plan question, share,
 * trash-purge, and harness-binding kinds read it, by field (the id of a share
 * it made, the agent a joined chat is spoken to through, how many chats a purge
 * deleted, or a legacy binding no-op reason), never its `copy`.
 */
export function describePermissionRequestOutcome(
  parties: PermissionRequestParties,
  change: PermissionRequestChange,
  status: Exclude<PermissionRequestStatus, "pending">,
  outcomeData?: Record<string, unknown>,
): string {
  if (status === "withdrawn") {
    const asked = describePermissionChangeAsked(change);
    const what = parties.self ? asked : `let ${parties.target} ${asked}`;
    return `Withdrawn: ${parties.requester} withdrew the request to ${what}. Nothing changed.`;
  }
  if (change.kind === "tools" && change.profile) {
    return describeAgentTypeRequestOutcome(parties, change.profile, status);
  }
  if (change.kind === "share") {
    return describeShareRequestOutcome(change, status, outcomeData);
  }
  if (change.kind === "memory") {
    return describeMemoryRequestOutcome(change, status);
  }
  if (change.kind === "harness-pool") {
    return describeHarnessPoolRequestOutcome(change, status);
  }
  if (change.kind === "harness-binding") {
    return describeHarnessBindingRequestOutcome(change, status, outcomeData);
  }
  if (change.kind === "trash-purge") {
    return describeTrashPurgeRequestOutcome(change, status, outcomeData);
  }
  if (change.kind === "account-billing") {
    return describeAccountBillingRequestOutcome(change, status);
  }
  if (change.kind === "mcp-server") {
    return describeMcpServerRequestOutcome(change, status);
  }
  if (change.kind === "harness-reach") {
    return describeHarnessReachRequestOutcome(parties, change, status);
  }
  if (change.kind === "instructions-edit") {
    return describeInstructionsEditRequestOutcome(change, status);
  }
  if (change.kind === "pool-assign") {
    return describePoolAssignRequestOutcome(change, status);
  }
  if (change.kind === "outside-relay-targets") {
    return describeOutsideRelayTargetsRequestOutcome(parties, change, status);
  }
  if (change.kind === "trusted-relay-hooks") {
    return describeTrustedRelayHooksRequestOutcome(parties, change, status);
  }
  if (change.kind === "model-default") {
    if (change.setting === CHAT_ROUTE_SETTING) {
      return describeChatRouteOutcome(change, status);
    }
    if (change.setting === PROVIDER_ORDER_SETTING) {
      return describeProviderOrderOutcome(change, status);
    }
    if (change.setting === HARNESS_ORDER_SETTING) {
      return describeHarnessOrderOutcome(change, status);
    }
    // About the instance, not an agent: "X is now the default speech model", never "you can now make".
    const subject = modelDefaultSubject(change);
    const setting = MODEL_DEFAULT_SETTING_PHRASES[change.setting];
    switch (status) {
      case "approved":
        return `The operator approved your request: ${subject} is now ${setting}. Continue the task.`;
      case "denied":
        return `The operator said no to making ${subject} ${setting}. Nothing changed. Continue the task without it.`;
      case "expired":
        return (
          `Nobody answered the request to make ${subject} ${setting} in time, so nothing changed. ` +
          "Continue the task without it, and ask again only if you still need it."
        );
    }
  }
  if (change.kind === "model-pin" && change.routingKind) {
    const kindWords = routingKindWords(change.routingKind);
    const nextTime = change.page
      ? ` To have it used without asking next time, the operator can add it to the list on ${change.page}.`
      : "";
    switch (status) {
      case "approved":
        return (
          `The operator approved your request: you may use ${change.label} once for ${kindWords}, in the next ${MODEL_PIN_GRANT_MINUTES} minutes. ` +
          `Make the call now, naming it as before.${nextTime} Continue the task.`
        );
      case "denied":
        return `The operator said no to using ${change.label} for ${kindWords}. Nothing changed. Continue the task without it.`;
      case "expired":
        return (
          `Nobody answered the request to use ${change.label} for ${kindWords} in time, so nothing changed. ` +
          "Continue the task without it, and ask again only if you still need it."
        );
    }
  }
  if (change.kind === "model-pin") {
    switch (status) {
      case "approved":
        return (
          `The operator approved your request: you may pin ${change.label} once, in the next ${MODEL_PIN_GRANT_MINUTES} minutes. ` +
          "Do it now, with models(action=switch) or the call that starts the work on it. Continue the task."
        );
      case "denied":
        return `The operator said no to using ${change.label}, which is used only when picked. Nothing changed. Continue the task without it.`;
      case "expired":
        return (
          `Nobody answered the request to use ${change.label} in time, so nothing changed. ` +
          "Continue the task without it, and ask again only if you still need it."
        );
    }
  }
  if (change.kind === "model-allow" && change.accounts && status === "approved") {
    return `The operator approved your request: Arc now uses ${change.label} by itself for ${routingKindWords(change.routingKind)} on the accounts the card named, except any that changed since. Continue the task.`;
  }
  if (change.kind === "account-place" && change.planQuestion) {
    return describePlanQuestionOutcome(change, change.planQuestion, status, outcomeData?.accountPlan !== false);
  }
  if (change.kind === "model-allow" || change.kind === "account-place") {
    const subject = change.kind === "model-allow" ? change.label : `the account ${change.label}`;
    const kindWords =
      change.kind === "model-allow" ? routingKindWords(change.routingKind) : accountPlaceKindWords(change);
    switch (status) {
      case "approved":
        return `The operator approved your request: Arc now uses ${subject} by itself for ${kindWords}. Continue the task.`;
      case "denied":
        return `The operator said no to using ${subject} by itself for ${kindWords}. Nothing changed. Continue the task without it.`;
      case "expired":
        return (
          `Nobody answered the request to use ${subject} by itself for ${kindWords} in time, so nothing changed. ` +
          "Continue the task without it, and ask again only if you still need it."
        );
    }
  }
  const who = parties.self ? "you" : parties.target;
  const asked = describePermissionChangeAsked(change);
  switch (status) {
    case "approved":
      return `The operator approved your request: ${who} can now ${asked}. Continue the task.`;
    case "denied":
      return `The operator said no to letting ${who} ${asked}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to let ${who} ${asked} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/** The pending tool result: the question is in front of the operator, so the agent does not ask again. */
export const PERMISSION_REQUEST_PENDING_TEXT =
  "Asked. The operator answers on a card in this chat; you will be told the answer, so do not ask them about it.";
